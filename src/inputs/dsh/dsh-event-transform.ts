import * as crypto from 'node:crypto';
import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { INVOCATION_USER_ID_FIELD } from '../../normalization/invocation-identity.js';
import { buildAgentActivityEntry, type StandardAgentActivityOptions, toJsonValue } from '../../normalization/entry-builder.js';
import { invocationFields } from '../../normalization/invocation-span-attributes.js';
import { DSH_PRESET, isDshPreset } from '../../normalization/dsh-identity.js';

/**
 * Convert raw dsh session events (one JSONL line per record) into the
 * canonical `AgentActivityEntry` stream consumed by EntryBuilder /
 * MultiFlusher. Stateless per line; cross-line state (pending finish
 * reason per step) is held in `DshEventAggregatorState` so that the
 * legacy `assistant/chunk type=finish` chunk attaches to the eventual
 * `assistant/message` llm.response. Session format v2+ instead embeds the
 * compact timed stream in that message; read it without expanding deltas.
 *
 * Ground-truth event shapes: tests/fixtures/dsh/dsh-probe-events-real.jsonl
 * (155 records, 18 distinct types, captured from a real dsh 3-step /
 * 2-tool ReAct run — see issue AGE-1534 attachment 019ffc45).
 */

const NS_PER_MS = 1_000_000n;
const MAX_TURN_CORRELATIONS = 1_024;
const MAX_INPUT_MESSAGES = 2_048;
const MAX_RESOURCE_FIELD_VALUE_LENGTH = 512;
const AGENTTEAMS_RESOURCE_KEYS = [
  'agentteams.worker.name',
  'agentteams.instance.id',
] as const;

export interface DshRequestHeader {
  model?: string;
  provider?: string;
  system?: string;
  reasoningEffort?: string;
  tools?: unknown[];
}

interface StepAttempts {
  count: number;
  requestEmitted: boolean;
  error?: string;
  seq?: number;
}

export interface DshEventAggregatorState {
  /** Final usage and outcome of a legacy stream awaiting settlement. */
  pendingFinish: Map<string, StreamFacts>;
  /** Most recent turn number from `turn/start` or `step/start` (used for events that
   * don't carry their own turn, e.g. `user/message`). */
  currentTurn: number | undefined;
  /** Most recent step number from `step/start` (for synthesis of
   * llm.request when the dsh stream only emits `request/header`
   * once per turn). */
  currentStep: number | undefined;
  /** DSH can emit system/message just once per session, independently of the header. */
  systemMessage?: string;
  /** Header seen in the current turn. */
  currentTurnHeader: DshRequestHeader | undefined;
  /** Most recent header in this session file. DSH may omit request/header
   * when a later turn reuses an existing model client. */
  lastKnownHeader: DshRequestHeader | undefined;
  /** Keep request deduplication and the last settlement together for each step. */
  attempts: Map<string, StepAttempts>;
  /** stepKey → selected model request boundary in milliseconds. */
  requestStartTimes: Map<string, number>;
  /** stepKey → first native streamed output delta timestamp in milliseconds. */
  firstOutputTimes: Map<string, number>;
  /** Native tool call id → tool name, used to complete tool.result events. */
  toolNames: Map<string, string>;
  /** Accumulated conversation messages for the next llm.request's
   * `gen_ai.input.messages`. Reset on `turn/start`. Pushed by
   * `user/message`, `assistant/message` (post-emit), and `tool/result`
   * (post-emit). Snapshot is taken when the first `assistant/chunk`
   * of a step arrives — at that point all input for the step has
   * landed (user prompt + any prior step's assistant msg + tool result). */
  inputMessages: unknown[];
  /** Only this prefix can be trimmed to make room for the current turn. */
  projectedCount: number;
  /** Skip this many messages when emitting the next request delta. */
  lastRequestInputMessageCount: number;
  /** Omit input.messages if even the current turn alone exceeds the limit. */
  inputMessagesOverflowed: boolean;
}

export function newState(): DshEventAggregatorState {
  return {
    pendingFinish: new Map(),
    currentTurn: undefined,
    currentStep: undefined,
    currentTurnHeader: undefined,
    lastKnownHeader: undefined,
    attempts: new Map(),
    requestStartTimes: new Map(),
    firstOutputTimes: new Map(),
    toolNames: new Map(),
    inputMessages: [],
    projectedCount: 0,
    lastRequestInputMessageCount: 0,
    inputMessagesOverflowed: false,
  };
}

function resetTurnState(state: DshEventAggregatorState): void {
  state.pendingFinish.clear();
  state.currentTurn = undefined;
  state.currentStep = undefined;
  state.currentTurnHeader = undefined;
  state.attempts.clear();
  state.requestStartTimes.clear();
  state.firstOutputTimes.clear();
  state.toolNames.clear();
  state.inputMessages = [];
  state.projectedCount = 0;
  state.lastRequestInputMessageCount = 0;
  state.inputMessagesOverflowed = false;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_TURN_CORRELATIONS) return;
  map.set(key, value);
}

function addInputMessage(state: DshEventAggregatorState, message: unknown): void {
  if (state.inputMessagesOverflowed) return;
  if (state.inputMessages.length >= MAX_INPUT_MESSAGES && state.projectedCount) {
    // Evict a whole exchange so a retained result never loses its call.
    let drop = 1;
    while (drop < state.projectedCount && asObject(state.inputMessages[drop])?.role !== 'user') drop++;
    state.inputMessages.splice(0, drop);
    state.projectedCount -= drop;
    state.lastRequestInputMessageCount -= drop;
  }
  if (state.inputMessages.length >= MAX_INPUT_MESSAGES) {
    state.inputMessages = [];
    state.inputMessagesOverflowed = true;
    return;
  }
  state.inputMessages.push(message);
}

function projectedToolParts(message: Record<string, unknown>): unknown[] {
  const id = asString(asObject(message.source)?.callId);
  if (!id) return normalizeUserParts(message.content);
  const content = asArray(message.content);
  const part = content?.length === 1 ? asObject(content[0]) : undefined;
  const result = part?.type === 'tool-result' ? part : message;
  const output = normalizeUserParts(result.content).map(p => p.content).join('\n');
  const response = typeof result.isError === 'boolean' ? { output, isError: result.isError } : { output };
  return [{ type: 'tool_call_response', id, response }];
}

function loadProjectedHistory(state: DshEventAggregatorState, history: unknown[]): void {
  state.inputMessages = [];
  state.inputMessagesOverflowed = false;
  for (const item of history.length <= MAX_INPUT_MESSAGES ? history : []) {
    const message = asObject(item);
    if (!message) continue;
    const { role, content } = message;
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
    const parts = role === 'assistant' ? normalizeAssistantParts(content)
      : role === 'tool' ? projectedToolParts(message) : normalizeUserParts(content);
    state.inputMessages.push({ role, parts });
  }
  // ENTRY/AGENT fall back to the request delta, never the previous turn.
  state.projectedCount = state.inputMessages.length;
  state.lastRequestInputMessageCount = state.projectedCount;
}

function rememberToolNames(content: unknown, state: DshEventAggregatorState): void {
  for (const part of asArray(content) ?? []) {
    const value = asObject(part);
    if (!value || asString(value.type) !== 'tool-call') continue;
    const callId = asString(value.id);
    const name = asString(value.name);
    if (callId && name) setBounded(state.toolNames, callId, name);
  }
}

function isStreamedOutputDelta(chunk: Record<string, unknown>): boolean {
  if (chunk.type === 'tool-call-delta') return !!(asString(chunk.name) || asString(chunk.argumentsDelta));
  return (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') && !!asString(chunk.text);
}

function stepAttempts(state: DshEventAggregatorState, key: string): StepAttempts {
  const { attempts } = state;
  const current = attempts.get(key);
  if (current) return current;
  // Dropping the new step would reuse attempt zero for every retry.
  if (attempts.size >= MAX_TURN_CORRELATIONS) attempts.delete(attempts.keys().next().value!);
  const step = { count: 0, requestEmitted: false };
  attempts.set(key, step);
  return step;
}

function attemptId(key: string, ordinal: number): string {
  return crypto.createHash('sha256').update(`${key}#attempt${ordinal}`).digest('hex').slice(0, 16);
}

function stepKey(sid: string, turn: number, step: number): string {
  return `${sid}:${turn}:${step}`;
}

function traceIdFor(sid: string, turn: number): string {
  return crypto.createHash('sha256').update(`${sid}#turn${turn}`).digest('hex').slice(0, 32);
}

function msToNano(ms: number): string {
  return `${BigInt(ms) * NS_PER_MS}`;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asTokenCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

function asArray(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

/** Plugin-stamped allowlist only. The collector never reads its own environment. */
function identityFields(record: Record<string, unknown>): Record<string, unknown> {
  const raw = asObject(record.resourceAttributes);
  const resourceAttributes: Record<string, string> = {};
  for (const key of AGENTTEAMS_RESOURCE_KEYS) {
    const value = asString(raw?.[key])?.trim();
    if (!value || value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) continue;
    resourceAttributes[key] = value;
  }
  const version = asString(record['gen_ai.agent.version']);
  const preset = isDshPreset(record[DSH_PRESET]) ? record[DSH_PRESET] : undefined;
  const agentName = resourceAttributes['agentteams.worker.name'] ?? (preset ? `dsh:${preset}` : undefined);
  return {
    ...(version && version.length <= 64 && /^\d+\.\d+\.\d+[-.a-zA-Z0-9+]*$/.test(version) ? { 'gen_ai.agent.version': version } : {}),
    ...(agentName ? { 'gen_ai.agent.name': agentName } : {}),
    ...(preset ? { [DSH_PRESET]: preset } : {}),
    ...(Object.keys(resourceAttributes).length ? { resourceAttributes } : {}),
  };
}

export function parseDshRequestHeader(
  record: Record<string, unknown>,
): DshRequestHeader | undefined {
  if (record.type !== 'request/header') return undefined;
  const data = asObject(record.data);
  if (!data) return undefined;
  const header = asObject(data.header);
  if (!header) return undefined;
  const config = asObject(header.config);
  const parsed: DshRequestHeader = {
    model: asString(config?.model),
    provider: asString(config?.provider),
    system: asString(header.system),
    reasoningEffort: asString(config?.reasoningEffort),
    tools: asArray(header.tools)?.map(tool => {
      const t = asObject(tool);
      return t?.type == null && asString(t?.name) && t?.parameters ? { type: 'function', ...t } : tool;
    }),
  };
  return parsed.model !== undefined
    || parsed.provider !== undefined
    || parsed.system !== undefined
    || parsed.tools !== undefined
    ? parsed
    : undefined;
}

function normalizeSystemInstructions(system: string | undefined): JsonValue | undefined {
  return system === undefined ? undefined : [{ type: 'text', content: system }];
}

/** Map dsh content part array → GenAI parts (nested parts schema). */
function normalizeAssistantParts(content: unknown): unknown[] {
  const arr = asArray(content);
  if (!arr) return [];
  return arr.map((part): Record<string, unknown> => {
    const p = asObject(part) ?? {};
    const t = asString(p.type);
    if (t === 'reasoning') {
      return { type: 'reasoning', content: asString(p.text) ?? '' };
    }
    if (t === 'text') {
      return { type: 'text', content: asString(p.text) ?? '' };
    }
    if (t === 'tool-call') {
      let args: unknown = p.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* keep raw string */ }
      }
      return {
        type: 'tool_call',
        id: asString(p.id) ?? '',
        name: asString(p.name) ?? '',
        arguments: args,
      };
    }
    return { type: 'text', content: JSON.stringify(p) };
  });
}

function normalizeUserParts(content: unknown) {
  const arr = asArray(content);
  if (!arr) return [];
  return arr.map(part => {
    const p = asObject(part) ?? {};
    const t = asString(p.type);
    if (t === 'text') return { type: 'text', content: asString(p.text) ?? '' };
    return { type: 'text', content: JSON.stringify(p) };
  });
}

function normalizeToolResultParts(content: unknown): unknown[] {
  const arr = asArray(content);
  if (!arr) return [];
  return arr.map((part): Record<string, unknown> => {
    const p = asObject(part) ?? {};
    const t = asString(p.type);
    if (t === 'text') return { type: 'text', content: asString(p.text) ?? '' };
    return { type: 'text', content: JSON.stringify(p) };
  });
}

const FINISH_REASON_MAP: Record<string, string> = {
  'stop': 'stop',
  'tool-calls': 'tool_calls',
  'length': 'length',
  'max-tokens': 'length',
  'content-filter': 'content_filter',
  'error': 'error',
  'cancelled': 'cancelled',
  'aborted': 'cancelled',
};

interface StreamFacts {
  firstChunkTime?: number;
  firstOutputTime?: number;
  finishKind?: string;
  finishTime?: number;
  error?: string;
  status?: number;
  usage?: Record<string, unknown>;
}

function readOutcome(facts: StreamFacts, chunk: Record<string, unknown>, time?: number): void {
  if (chunk.type === 'usage') facts.usage = asObject(chunk.usage);
  if (chunk.type !== 'finish') return;
  const reason = asObject(chunk.reason);
  const failure = asObject(reason?.failure);
  facts.finishKind = asString(reason?.kind);
  facts.finishTime = time;
  facts.error = asString(failure?.code);
  const status = asNumber(failure?.status);
  if (status !== undefined && Number.isInteger(status) && status >= 100 && status < 600) facts.status = status;
}

/** DSH AssistantStreamRecord: packed delta runs plus timestamped raw chunks. */
function readEmbeddedStream(value: unknown): StreamFacts | undefined {
  const stream = asArray(value);
  if (!stream) return undefined;
  const facts: StreamFacts = {};
  for (const candidate of stream) {
    const record = asObject(candidate);
    if (!record) continue;
    const type = asString(record.type);
    if (type === 'chunk') {
      const chunk = asObject(record.chunk);
      const time = asNumber(record.time);
      if (time !== undefined && Number.isSafeInteger(time) && chunk) {
        facts.firstChunkTime ??= time;
        if (isStreamedOutputDelta(chunk)) facts.firstOutputTime ??= time;
      }
      if (chunk) readOutcome(facts, chunk, time);
    } else if (type === 'text-chunks' || type === 'reasoning-chunks' || type === 'tool-call-chunks') {
      const time = asNumber(record.time0);
      const members = asArray(type === 'tool-call-chunks' ? record.args : record.texts);
      if (time !== undefined && Number.isSafeInteger(time) && members && members.length > 0) {
        facts.firstChunkTime ??= time;
        // DSH packs gaps between consecutive fragments, including empty ones.
        const dt = asArray(record.dt);
        let at = time;
        for (let i = 0; i < members.length && facts.firstOutputTime === undefined; i++) {
          if (i > 0) {
            const gap = asNumber(dt?.[i - 1]);
            if (gap === undefined || !Number.isSafeInteger(gap)) break;
            at += gap;
            if (!Number.isSafeInteger(at)) break;
          }
          if (asString(members[i]) || (type === 'tool-call-chunks' && asString(record.name))) facts.firstOutputTime = at;
        }
      }
    }
  }
  return facts;
}

export function recordContext(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState,
) {
  const type = asString(record.type);
  if (!type) return null;
  const sid = asString(record.sid) ?? '';
  const time = asNumber(record.time);
  if (time === undefined || !Number.isSafeInteger(time)) return null;
  const data = asObject(record.data) ?? {};

  let turn = asNumber(data.turn);
  if (turn === undefined) turn = state.currentTurn;
  let step = asNumber(data.step);
  if (step === undefined) step = state.currentStep;
  // Native DSH turn numbers restart in every session. Include sid locally so
  // the common OTLP flusher never merges `turn:1` from unrelated sessions.
  const turnId = sid && turn !== undefined ? `${sid}:${turn}` : undefined;
  const stepId = turnId && step !== undefined ? `${turnId}:${step}` : undefined;
  const traceId = sid && turn !== undefined ? traceIdFor(sid, turn) : undefined;

  const common = {
    'time_unix_nano': msToNano(time),
    'gen_ai.session.id': sid,
    'gen_ai.turn.id': turnId,
    'gen_ai.step.id': stepId,
    'trace_id': traceId,
    'user.id': '',
    'gen_ai.agent.type': agentType,
  };
  // Only native DSH fields participate in legacy alias resolution.
  function buildEntry(fields: StandardAgentActivityOptions): AgentActivityEntry {
    const entry = buildAgentActivityEntry({ ...common, ...identityFields(record), ...fields });
    const userId = record[INVOCATION_USER_ID_FIELD];
    if (typeof userId === 'string') entry[INVOCATION_USER_ID_FIELD] = userId;
    return Object.assign(entry, invocationFields(record));
  }
  const key = sid && turn !== undefined && step !== undefined ? stepKey(sid, turn, step) : undefined;
  return { type, sid, time, data, turn, step, key, buildEntry };
}

function emitRequest(
  buildEntry: NonNullable<ReturnType<typeof recordContext>>['buildEntry'],
  key: string,
  fallbackTime: number,
  state: DshEventAggregatorState,
): AgentActivityEntry | null {
  const attempts = stepAttempts(state, key);
  if (attempts.requestEmitted) return null;
  attempts.requestEmitted = true;
  const inputSnapshot = state.inputMessages.slice();
  const inputDelta = inputSnapshot.slice(state.lastRequestInputMessageCount);
  const header = state.currentTurnHeader ?? state.lastKnownHeader;
  const tools = header?.tools;
  const requestTime = state.requestStartTimes.get(key) ?? fallbackTime;
  const id = attemptId(key, attempts.count);
  const entry = buildEntry({
    'event.id': `dsh-request-${id}`,
    span_id: id,
    'time_unix_nano': msToNano(requestTime),
    'event.name': 'llm.request',
    'gen_ai.provider.name': header?.provider,
    'gen_ai.request.model': header?.model,
    'gen_ai.request.reasoning.level': header?.reasoningEffort,
    'gen_ai.system_instructions': normalizeSystemInstructions(state.systemMessage ?? header?.system),
    'gen_ai.tool.definitions': tools && tools.length > 0 ? toJsonValue(tools) : undefined,
    'gen_ai.input.messages': !state.inputMessagesOverflowed && inputSnapshot.length > 0
      ? toJsonValue(inputSnapshot) : undefined,
    'gen_ai.input.messages_delta': !state.inputMessagesOverflowed && inputSnapshot.length > 0
      ? toJsonValue(inputDelta) : undefined,
  });
  state.lastRequestInputMessageCount = inputSnapshot.length;
  return entry;
}

/** One v2+ message may emit a request/response pair. Replay discards both. */
export function transformDshRecordEntries(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState,
): AgentActivityEntry[] {
  const entries: AgentActivityEntry[] = [];
  const context = recordContext(record, agentType, state);
  if (!context) return [];
  const { key, type, time, data } = context;
  if (type !== 'turn/start' && Array.isArray(data.projectedHistory)) {
    // A replacement changes the model-visible context, not the live transcript.
    loadProjectedHistory(state, data.projectedHistory);
    if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') return [];
  }
  const seq = asNumber(record.seq);
  if (key && seq !== undefined && seq <= (state.attempts.get(key)?.seq ?? -1)) return [];
  // In v1 a failed finish can be followed directly by another call or an
  // end marker. Wait for that evidence to avoid double-settling mixed logs.
  const pending = key ? state.pendingFinish.get(key) : undefined;
  if (pending?.finishTime !== undefined && (pending.finishKind === 'error' || pending.finishKind === 'aborted')
    && ['llm/retry', 'llm/retry-started', 'assistant/chunk', 'step/end', 'turn/end'].includes(type)) {
    const response = applyRecord(record, { ...context, type: 'assistant/attempt', time: pending.finishTime }, state, pending);
    if (response) entries.push(response);
  }
  const stream = type === 'assistant/message' || type === 'assistant/attempt' ? readEmbeddedStream(data.stream) : undefined;
  if (key && stream) {
    const requestTime = state.requestStartTimes.get(key) ?? stream.firstChunkTime;
    if (requestTime !== undefined && requestTime <= time) {
      // Snapshot before the response is added to the conversation. New DSH
      // emits no top-level chunks, so waiting for one would orphan every response.
      const request = emitRequest(context.buildEntry, key, requestTime, state);
      if (request) entries.push(request);
    }
  }
  const entry = applyRecord(record, context, state, stream);
  if (entry) entries.push(entry);
  return entries;
}

export function transformDshRecord(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState = newState(),
): AgentActivityEntry | null {
  return transformDshRecordEntries(record, agentType, state).at(-1) ?? null;
}

function applyRecord(
  record: Record<string, unknown>,
  context: NonNullable<ReturnType<typeof recordContext>>,
  state: DshEventAggregatorState,
  stream?: StreamFacts,
): AgentActivityEntry | null {
  const { type, sid, time, data, turn, step, buildEntry } = context;

  switch (type) {
    case 'session/created':
    case 'permission/preset':
    case 'sandbox/mode':
    case 'approval/policy':
    case 'agent/inbox/spliced':
    case 'session/title':
    case 'session/title-llm-request':
    case 'step/end':
      return null;

    case 'turn/start':
      resetTurnState(state);
      if (Array.isArray(data.projectedHistory)) loadProjectedHistory(state, data.projectedHistory);
      state.currentTurn = turn;
      return null;

    case 'turn/end': {
      const failure = context.key && state.attempts.get(context.key)?.error;
      resetTurnState(state);
      return failure ? buildEntry({
        'event.name': 'other', 'gen_ai.turn.end': true, 'error.type': failure,
      }) : null;
    }

    case 'step/start':
      // Collection may resume after turn/start. Bind subsequent unnumbered
      // user messages to this step's native turn, clearing any stale context.
      if (turn !== undefined && turn !== state.currentTurn) {
        resetTurnState(state);
        state.currentTurn = turn;
      }
      state.currentStep = step;
      if (sid && turn !== undefined && step !== undefined) {
        setBounded(state.requestStartTimes, stepKey(sid, turn, step), time);
      }
      return null;

    case 'system/message': {
      if (!sid || (state.currentTurn !== undefined && turn !== state.currentTurn)) return null;
      const content = asObject(data.message)?.content;
      state.systemMessage = asString(content) ?? asArray(content)?.flatMap(part => {
        const p = asObject(part);
        return p?.type === 'text' && typeof p.text === 'string' ? [p.text] : [];
      }).join('\n');
      return null;
    }

    case 'request/header': {
      const header = parseDshRequestHeader(record);
      if (!header) return null;
      if (header.system !== undefined) state.systemMessage = undefined;
      state.currentTurnHeader = header;
      state.lastKnownHeader = header;
      if (sid && turn !== undefined && step !== undefined) {
        setBounded(state.requestStartTimes, stepKey(sid, turn, step), time);
      }
      return null;
    }

    case 'llm/retry-started':
    case 'request/context': {
      if (sid && turn !== undefined && step !== undefined) {
        // request/context is the closest native signal to provider dispatch and
        // intentionally overrides the earlier header / step-start fallback.
        setBounded(state.requestStartTimes, stepKey(sid, turn, step), time);
      }
      return null;
    }

    case 'assistant/chunk': {
      const chunk = asObject(data.chunk) ?? {};
      const chunkType = asString(chunk.type);
      const key = sid && turn !== undefined && step !== undefined
        ? stepKey(sid, turn, step)
        : undefined;

      // DSH exposes native stream deltas for reasoning, text, and tool calls.
      // Keep the first such source timestamp so the eventual llm.response can
      // report TTFT relative to request/context (or the step/start fallback).
      // block-start is intentionally excluded because it is stream metadata,
      // not a generated token. Record this before returning llm.request so a
      // stream whose first record is already a delta does not lose its TTFT.
      if (key && isStreamedOutputDelta(chunk) && !state.firstOutputTimes.has(key)) {
        setBounded(state.firstOutputTimes, key, time);
      }

      if (key && (chunkType === 'usage' || chunkType === 'finish')) {
        const facts = state.pendingFinish.get(key) ?? {};
        readOutcome(facts, chunk, time);
        setBounded(state.pendingFinish, key, facts);
      }

      // Emit llm.request on the first chunk of a step (any subtype) — at
      // this point all input for the step has landed (user/message for
      // step 1, prior step's assistant/message + tool/result for steps
      // 2+). The accumulator snapshot is the LLM's input context.
      return key ? emitRequest(buildEntry, key, time, state) : null;
    }

    case 'user/message': {
      const content = data.content;
      const msgId = asString((asObject(data) ?? {}).id);
      const userParts = normalizeUserParts(content);
      const sourceKind = asString(asObject(data.source)?.kind);

      // Every user-role message is part of the model-visible conversation,
      // including context injected by plugins. Only a native human prompt,
      // however, is a top-level ENTRY/AGENT input. Source-less records retain
      // the legacy behavior for JSONL captured before DSH exposed `source`.
      addInputMessage(state, { role: 'user', parts: userParts });
      if (data.source !== undefined && sourceKind !== 'user') return null;

      return buildEntry({
        'event.name': 'other',
        'event.id': msgId,
        'gen_ai.input.messages_delta': toJsonValue([{
          role: 'user',
          parts: userParts,
        }]),
      });
    }

    case 'assistant/attempt':
    case 'assistant/message': {
      const failed = type === 'assistant/attempt';
      const { key } = context;
      const outcome = stream ?? (key ? state.pendingFinish.get(key) : undefined);
      const error = failed ? outcome?.error ?? 'dsh.model_error' : undefined;
      const message = asObject(data.message) ?? {};
      const source = asObject(message.source) ?? {};
      const model = asString(source.model);
      const provider = asString(source.provider);
      const content = message.content;
      const usage = asObject(data.usage) ?? outcome?.usage ?? {};
      const uncachedInputTokens = asNumber(usage.inputTokens);
      const outputTokens = asNumber(usage.outputTokens);
      const cacheRead = asNumber(usage.cacheReadTokens);
      const cacheWrite = asNumber(usage.cacheWriteTokens);

      // DSH reports disjoint input buckets, while Pilot's public schema defines
      // cache-read and cache-creation tokens as subsets of input_tokens.
      const inputTokens = uncachedInputTokens === undefined
        ? undefined
        : uncachedInputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0);

      const finishKind = outcome?.finishKind;
      let id: string | undefined;
      let timeToFirstToken: number | undefined;
      if (key) {
        const attempts = stepAttempts(state, key);
        id = attemptId(key, attempts.count);
        attempts.count++;
        attempts.error = error;
        attempts.seq = asNumber(record.seq);
        if (failed) attempts.requestEmitted = false;
        state.pendingFinish.delete(key);

        const requestStart = state.requestStartTimes.get(key);
        const firstOutput = stream?.firstOutputTime ?? state.firstOutputTimes.get(key);
        state.requestStartTimes.delete(key);
        state.firstOutputTimes.delete(key);
        if (requestStart !== undefined && firstOutput !== undefined && firstOutput >= requestStart && firstOutput <= time) {
          timeToFirstToken = Math.round((firstOutput - requestStart) * 1_000_000);
        }
      }
      // A native cancelled-prefix settlement may have no terminal chunk.
      const finishReason = data.interrupted === true ? 'cancelled'
        : finishKind && Object.prototype.hasOwnProperty.call(FINISH_REASON_MAP, finishKind)
          ? FINISH_REASON_MAP[finishKind] : failed ? 'error' : undefined;

      const assistantParts = normalizeAssistantParts(content);
      if (!failed) {
        rememberToolNames(content, state);
        addInputMessage(state, { role: 'assistant', parts: assistantParts });
      }

      const responseId = failed && id ? `dsh-attempt-${id}` : asString(message.id);
      return buildEntry({
        'event.name': 'llm.response',
        'time_unix_nano': msToNano(time),
        'event.id': responseId,
        span_id: id,
        'error.type': error,
        'http.response.status_code': failed ? outcome?.status : undefined,
        'gen_ai.provider.name': provider,
        'gen_ai.response.id': responseId,
        'gen_ai.response.model': model,
        'gen_ai.response.finish_reasons': finishReason ? [finishReason] : undefined,
        'gen_ai.response.time_to_first_token': timeToFirstToken,
        'gen_ai.usage.input_tokens': inputTokens,
        // DSH includes reasoning tokens in outputTokens.
        'gen_ai.usage.output_tokens': outputTokens,
        'gen_ai.usage.reasoning.output_tokens': asTokenCount(usage.reasoningTokens),
        'gen_ai.usage.cache_read.input_tokens': cacheRead,
        'gen_ai.usage.cache_creation.input_tokens': cacheWrite,
        'gen_ai.output.messages': failed ? undefined : toJsonValue([{
          role: 'assistant',
          parts: assistantParts,
          ...(finishReason ? { finish_reason: finishReason } : {}),
        }]),
      });
    }

    case 'tool/call': {
      const callId = asString(data.callId);
      const name = asString(data.name);
      if (!callId || !name) return null;
      setBounded(state.toolNames, callId, name);
      let args: unknown = data.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* keep raw string */ }
      }
      const tools = (state.currentTurnHeader ?? state.lastKnownHeader)?.tools;
      const matches = tools?.filter(tool => asObject(tool)?.name === name);
      return buildEntry({
        'event.name': 'tool.call',
        'gen_ai.tool.description': matches?.length === 1 ? asString(asObject(matches[0])?.description) : undefined,
        'gen_ai.tool.name': name,
        'gen_ai.tool.call.id': callId,
        'gen_ai.tool.call.arguments': toJsonValue(args),
      });
    }

    case 'tool/result': {
      const message = asObject(data.message) ?? {};
      const source = asObject(message.source) ?? {};
      const callId = asString(source.callId);
      if (!callId) return null;
      const name = state.toolNames.get(callId);
      state.toolNames.delete(callId);
      const content = message.content;
      const toolParts = normalizeToolResultParts(content);
      // Push the tool result as a `tool` role message so the next step's
      // llm.request input.messages includes the tool_call_response.
      addInputMessage(state, { role: 'tool', parts: toolParts });
      // A nameless tool.result violates the public schema. Preserve the real
      // result in the next LLM input context, but do not emit a false name.
      if (!name) return null;
      return buildEntry({
        'event.name': 'tool.result',
        'gen_ai.tool.name': name,
        'gen_ai.tool.call.id': callId,
        'gen_ai.tool.call.result': toJsonValue([{
          role: 'tool',
          parts: toolParts,
        }]),
      });
    }

    default:
      return null;
  }
}
