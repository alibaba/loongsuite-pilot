import * as crypto from 'node:crypto';
import { responseContextFields } from '../../../assets/plugins/shared/context-occupancy.mjs';
import { compressionSummaryFields } from '../../../assets/plugins/shared/context-compression.mjs';
import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { buildAgentActivityEntry, toJsonValue } from '../../normalization/entry-builder.js';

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
  tools?: unknown[];
}

interface DshContextVersion {
  id: string;
  previousVersion?: string;
  replacementPending: boolean;
}

export interface DshEventAggregatorState {
  compressionStarts: Map<string, { time: number; common: Record<string, unknown>; before?: CompressionMeter }>;
  // DSH writes one summary before installing a checkpoint. Bound retained
  // content to that single candidate even if a session has unclosed starts.
  pendingSummary?: { id: string; fields: ReturnType<typeof compressionSummaryFields> };
  /** stepKey → finish reason.kind from `assistant/chunk type=finish`. */
  pendingFinish: Map<string, string>;
  /** Most recent turn number from `turn/start` (used for events that
   * don't carry their own turn, e.g. `user/message`). */
  currentTurn: number | undefined;
  /** Most recent step number from `step/start` (for synthesis of
   * llm.request when the dsh stream only emits `request/header`
   * once per turn). */
  currentStep: number | undefined;
  /** Header seen in the current turn. */
  currentTurnHeader: DshRequestHeader | undefined;
  /** Most recent header in this session file. DSH may omit request/header
   * when a later turn reuses an existing model client. */
  lastKnownHeader: DshRequestHeader | undefined;
  /** stepKey set for which an llm.request has already been emitted,
   * so request/header arrival + step/start arrival don't double-emit. */
  emittedRequest: Set<string>;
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
  /** Number of accumulated messages already represented by the previous
   * llm.request. The accumulator only appends within one turn, so slicing from
   * this position yields the exact request-level messages_delta. */
  lastRequestInputMessageCount: number;
  /** Once true, omit input.messages instead of presenting a truncated history. */
  inputMessagesOverflowed: boolean;
  contextVersion?: DshContextVersion;
  requestContext?: { key: string; messages: JsonValue };
}

export function newState(): DshEventAggregatorState {
  return {
    compressionStarts: new Map(),
    pendingFinish: new Map(),
    currentTurn: undefined,
    currentStep: undefined,
    currentTurnHeader: undefined,
    lastKnownHeader: undefined,
    emittedRequest: new Set(),
    requestStartTimes: new Map(),
    firstOutputTimes: new Map(),
    toolNames: new Map(),
    inputMessages: [],
    lastRequestInputMessageCount: 0,
    inputMessagesOverflowed: false,
  };
}

function resetTurnState(state: DshEventAggregatorState): void {
  state.pendingFinish.clear();
  state.currentTurn = undefined;
  state.currentStep = undefined;
  state.currentTurnHeader = undefined;
  state.emittedRequest.clear();
  state.requestStartTimes.clear();
  state.firstOutputTimes.clear();
  state.toolNames.clear();
  state.inputMessages = [];
  state.lastRequestInputMessageCount = 0;
  state.inputMessagesOverflowed = state.contextVersion !== undefined;
  state.requestContext = undefined;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_TURN_CORRELATIONS) return;
  map.set(key, value);
}

function addInputMessage(state: DshEventAggregatorState, message: unknown): void {
  if (state.inputMessagesOverflowed) return;
  if (state.inputMessages.length >= MAX_INPUT_MESSAGES) {
    state.inputMessages = [];
    state.inputMessagesOverflowed = true;
    return;
  }
  state.inputMessages.push(message);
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

function isStreamedOutputDelta(chunkType: string | undefined): boolean {
  return chunkType === 'reasoning-delta'
    || chunkType === 'text-delta'
    || chunkType === 'tool-call-delta';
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

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

function asArray(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

type CompressionMeter = NonNullable<ReturnType<typeof compressionMeter>>;

function compressionMeter(value: unknown) {
  const meter = asObject(value);
  const tokens = asNumber(meter?.tokensUsed);
  const window = asNumber(meter?.windowSize);
  const model = asString(meter?.model);
  const provider = asString(meter?.provider);
  if (!model || !provider || tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 0) return;
  return { tokens, model, provider, estimated: meter?.method !== 'native_usage',
    window: window && window > 0 && Number.isSafeInteger(window) ? window : undefined };
}

function compressionCounts(before?: CompressionMeter, after?: CompressionMeter) {
  if (!before && !after) return {};
  const window = after?.window ?? before?.window;
  const sameRoute = before && after && before.model === after.model && before.provider === after.provider
    && (!before.window || !after.window || before.window === after.window);
  return {
    'gen_ai.context.counting.scope': 'active_context',
    'gen_ai.context.counting.method': before?.estimated || after?.estimated ? 'native_estimate' : 'native_usage',
    ...(window ? { 'gen_ai.context.window_size': window } : {}),
    ...(before ? { 'gen_ai.context.tokens_before': before.tokens } : {}),
    ...(after ? { 'gen_ai.context.tokens_after': after.tokens } : {}),
    ...(sameRoute && before.tokens > 0 ? { 'gen_ai.context.compression_ratio': after.tokens / before.tokens } : {}),
  };
}

/** Plugin-stamped allowlist only. The collector never reads its own environment. */
function agentTeamsFields(record: Record<string, unknown>): Record<string, unknown> {
  const raw = asObject(record.resourceAttributes);
  if (!raw) return {};
  const resourceAttributes: Record<string, string> = {};
  for (const key of AGENTTEAMS_RESOURCE_KEYS) {
    const value = asString(raw[key])?.trim();
    if (!value || value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) continue;
    resourceAttributes[key] = value;
  }
  if (Object.keys(resourceAttributes).length === 0) return {};
  const workerName = resourceAttributes['agentteams.worker.name'];
  return {
    ...(workerName ? { 'gen_ai.agent.name': workerName } : {}),
    resourceAttributes,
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
    tools: asArray(header.tools),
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

function normalizeUserParts(content: unknown): Record<string, unknown>[] {
  const arr = asArray(content);
  if (!arr) return [];
  return arr.map((part): Record<string, unknown> => {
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

function contextVersion(sessionId: string, compactionId?: string): string {
  return compactionId ? `${sessionId}:compaction:${compactionId}` : `${sessionId}:initial`;
}

function contextMessages(value: unknown): JsonValue | undefined {
  const messages = asArray(value);
  if (!messages || messages.length > MAX_INPUT_MESSAGES) return undefined;
  return toJsonValue(messages.flatMap((value) => {
    const message = asObject(value);
    const role = asString(message?.role);
    if (!message || !role) return [];
    const source = asObject(message.source);
    const compactionId = asString(source?.compactionId);
    if (role === 'user' && source?.kind === 'compact-checkpoint' && compactionId) {
      const content = normalizeUserParts(message.content)
        .flatMap(part => typeof part.content === 'string' ? [part.content] : []).join('');
      return [{ role, parts: [{ type: 'compaction', id: compactionId, content }] }];
    }
    if (role === 'assistant') return [{ role, parts: normalizeAssistantParts(message.content) }];
    if (role === 'tool') {
      const callId = asString(message.toolCallId) ?? asString(source?.callId);
      const content = normalizeToolResultParts(message.content);
      return [{ role, parts: callId
        ? [{ type: 'tool_call_response', id: callId, response: content }]
        : content }];
    }
    return [{ role, parts: normalizeUserParts(message.content) }];
  }));
}

function contextFields(sessionId: string, context: DshContextVersion, available: boolean) {
  return {
    'gen_ai.context.version': contextVersion(sessionId, context.id),
    'gen_ai.context.compress.id': context.id,
    'gen_ai.context.content.availability': available ? 'plaintext' : 'unavailable',
  };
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

interface EmbeddedStreamFacts {
  firstChunkTime?: number;
  firstOutputTime?: number;
  finishKind?: string;
}

/** DSH AssistantStreamRecord: packed delta runs plus timestamped raw chunks. */
function readEmbeddedStream(value: unknown): EmbeddedStreamFacts | undefined {
  const stream = asArray(value);
  if (!stream) return undefined;
  const facts: EmbeddedStreamFacts = {};
  for (const candidate of stream) {
    const record = asObject(candidate);
    if (!record) continue;
    const type = asString(record.type);
    if (type === 'chunk') {
      const chunk = asObject(record.chunk);
      const time = asNumber(record.time);
      if (time !== undefined && Number.isSafeInteger(time) && chunk) {
        facts.firstChunkTime ??= time;
        if (isStreamedOutputDelta(asString(chunk.type))) facts.firstOutputTime ??= time;
      }
      if (chunk?.type === 'finish') {
        facts.finishKind = asString(asObject(chunk.reason)?.kind);
      }
    } else if (type === 'text-chunks' || type === 'reasoning-chunks' || type === 'tool-call-chunks') {
      const time = asNumber(record.time0);
      const members = asArray(type === 'tool-call-chunks' ? record.args : record.texts);
      if (time !== undefined && Number.isSafeInteger(time) && members && members.length > 0) {
        facts.firstChunkTime ??= time;
        facts.firstOutputTime ??= time;
      }
    }
  }
  return facts;
}

function recordContext(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState,
) {
  const type = asString(record.type);
  if (!type) return null;
  const sid = asString(record.sid) ?? '';
  const time = asNumber(record.time);
  if (time === undefined) return null;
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
    ...agentTeamsFields(record),
  };
  const key = sid && turn !== undefined && step !== undefined ? stepKey(sid, turn, step) : undefined;
  return { type, sid, time, data, turn, step, key, common };
}

function emitRequest(
  common: NonNullable<ReturnType<typeof recordContext>>['common'],
  key: string,
  fallbackTime: number,
  state: DshEventAggregatorState,
): AgentActivityEntry | null {
  if (state.emittedRequest.has(key) || state.emittedRequest.size >= MAX_TURN_CORRELATIONS) return null;
  state.emittedRequest.add(key);
  const context = state.contextVersion;
  const compactedMessages = state.requestContext?.key === key ? state.requestContext.messages : undefined;
  if (state.requestContext?.key === key) state.requestContext = undefined;
  const inputSnapshot = state.inputMessages.slice();
  const inputDelta = inputSnapshot.slice(state.lastRequestInputMessageCount);
  const header = state.currentTurnHeader ?? state.lastKnownHeader;
  const tools = header?.tools;
  const requestTime = state.requestStartTimes.get(key) ?? fallbackTime;
  const entry = buildAgentActivityEntry({
    ...common,
    'time_unix_nano': msToNano(requestTime),
    'event.name': 'llm.request',
    'gen_ai.provider.name': header?.provider,
    'gen_ai.request.model': header?.model,
    'gen_ai.system_instructions': normalizeSystemInstructions(header?.system),
    'gen_ai.tool.definitions': tools && tools.length > 0 ? toJsonValue(tools) : undefined,
    'gen_ai.input.messages': context ? compactedMessages
      : !state.inputMessagesOverflowed && inputSnapshot.length > 0 ? toJsonValue(inputSnapshot) : undefined,
    'gen_ai.input.messages_delta': !context && !state.inputMessagesOverflowed && inputSnapshot.length > 0
      ? toJsonValue(inputDelta) : undefined,
    ...(context ? {
      ...contextFields(common['gen_ai.session.id'], context, compactedMessages !== undefined),
      'gen_ai.conversation.compacted': true,
      ...(context.replacementPending ? {
        'gen_ai.context.previous_version': context.previousVersion,
        'gen_ai.context.replacement.boundary': 'replace',
      } : {}),
    } : { 'gen_ai.context.version': contextVersion(common['gen_ai.session.id']) }),
  });
  state.lastRequestInputMessageCount = inputSnapshot.length;
  if (context) context.replacementPending = false;
  return entry;
}

/** One v2+ message may emit a request/response pair. Replay discards both. */
export function transformDshRecordEntries(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState,
): AgentActivityEntry[] {
  const entries: AgentActivityEntry[] = [];
  const context = record.type === 'assistant/message' ? recordContext(record, agentType, state) : null;
  if (context?.type === 'assistant/message' && context.key) {
    const stream = readEmbeddedStream(context.data.stream);
    const requestTime = state.requestStartTimes.get(context.key) ?? stream?.firstChunkTime;
    if (stream && requestTime !== undefined && requestTime <= context.time) {
      // Snapshot before the response is added to the conversation. New DSH
      // emits no top-level chunks, so waiting for one would orphan every response.
      const request = emitRequest(context.common, context.key, requestTime, state);
      if (request) entries.push(request);
    }
  }
  const entry = transformDshRecord(record, agentType, state);
  if (entry) entries.push(entry);
  return entries;
}

export function transformDshRecord(
  record: Record<string, unknown>,
  agentType: ClientType,
  state: DshEventAggregatorState = newState(),
): AgentActivityEntry | null {
  const context = recordContext(record, agentType, state);
  if (!context) return null;
  const { type, sid, time, data, turn, step, key, common } = context;

  switch (type) {
    case 'compaction/start': {
      const id = asString(data.compactionId);
      if (!id) return null;
      const standalone = data.turn === null;
      const fields = { ...common, 'gen_ai.context.compress.id': id,
        'gen_ai.context.compress.standalone': standalone,
        ...(standalone ? { 'gen_ai.turn.id': `${sid}:compression:${id}`,
          trace_id: crypto.createHash('sha256').update(`${sid}:compression:${id}`).digest('hex').slice(0, 32),
          'gen_ai.step.id': undefined } : {}) };
      state.pendingSummary = undefined;
      setBounded(state.compressionStarts, id, { time, common: fields, before: compressionMeter(record.compressionContext) });
      return buildAgentActivityEntry({ ...fields, 'event.id': `${sid}:${id}:start`,
        'event.name': 'gen_ai.context.compress.start' });
    }
    case 'compaction/summary': {
      const id = asString(data.compactionId);
      if (!id || !state.compressionStarts.has(id)) return null;
      const text = asArray(data.summary)?.flatMap(value => {
        const block = asObject(value);
        return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
      }).join('');
      state.pendingSummary = { id, fields: compressionSummaryFields(text) };
      return null;
    }
    case 'compaction/end': {
      const id = asString(data.compactionId);
      if (!id) return null;
      const start = state.compressionStarts.get(id);
      state.compressionStarts.delete(id);
      const summary = state.pendingSummary?.id === id ? state.pendingSummary.fields : undefined;
      if (summary) state.pendingSummary = undefined;
      const installed = state.contextVersion?.id === id && !data.error ? state.contextVersion : undefined;
      // turn:null must never borrow the previous numbered turn on recovery.
      const standalone = data.turn === null;
      return buildAgentActivityEntry({ ...(start?.common ?? common), time_unix_nano: msToNano(time),
        ...(standalone ? { 'gen_ai.turn.id': `${sid}:compression:${id}`,
          trace_id: crypto.createHash('sha256').update(`${sid}:compression:${id}`).digest('hex').slice(0, 32),
          'gen_ai.step.id': undefined } : {}),
        'event.id': `${sid}:${id}:end`, 'event.name': 'gen_ai.context.compress',
        'gen_ai.context.compress.id': id, 'gen_ai.context.compress.standalone': standalone,
        'gen_ai.context.compress.status': data.error ? 'error' : 'success',
        ...compressionCounts(start?.before, installed ? compressionMeter(record.compressionContext) : undefined),
        ...(installed ? {
          ...summary,
          ...contextFields(sid, installed, true),
          'gen_ai.context.previous_version': installed.previousVersion,
          'gen_ai.context.replacement.boundary': 'replace',
        } : {}),
        ...(start && time >= start.time ? {
          'gen_ai.context.compress.start_time_unix_nano': msToNano(start.time),
          'gen_ai.context.compress.duration': (time - start.time) / 1000,
        } : {}),
      });
    }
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
      state.currentTurn = turn;
      return null;

    case 'turn/end':
      resetTurnState(state);
      return null;

    case 'step/start':
      state.currentStep = step;
      if (sid && turn !== undefined && step !== undefined) {
        setBounded(state.requestStartTimes, stepKey(sid, turn, step), time);
      }
      return null;

    case 'request/header': {
      const header = parseDshRequestHeader(record);
      if (!header) return null;
      state.currentTurnHeader = header;
      state.lastKnownHeader = header;
      if (sid && turn !== undefined && step !== undefined) {
        setBounded(state.requestStartTimes, stepKey(sid, turn, step), time);
      }
      return null;
    }

    case 'loongsuite-pilot/request-context': {
      const id = asString(data.compactionId);
      if (!sid || !key || !id || state.emittedRequest.has(key)) return null;
      if (state.contextVersion?.id !== id) {
        state.contextVersion = { id, replacementPending: false };
      }
      const messages = contextMessages(data.messages);
      state.requestContext = messages === undefined ? undefined : { key, messages };
      return null;
    }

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
      if (key && isStreamedOutputDelta(chunkType) && !state.firstOutputTimes.has(key)) {
        setBounded(state.firstOutputTimes, key, time);
      }

      if (chunkType === 'finish' && key) {
        const reason = asObject(chunk.reason) ?? {};
        const kind = asString(reason.kind);
        if (kind) setBounded(state.pendingFinish, key, kind);
      }

      // Emit llm.request on the first chunk of a step (any subtype) — at
      // this point all input for the step has landed (user/message for
      // step 1, prior step's assistant/message + tool/result for steps
      // 2+). The accumulator snapshot is the LLM's input context.
      return key ? emitRequest(common, key, time, state) : null;
    }

    case 'user/message': {
      const source = asObject(data.source);
      const sourceKind = asString(source?.kind);
      const id = sourceKind === 'compact-checkpoint' ? asString(source?.compactionId) : undefined;
      if (id && state.contextVersion?.id !== id) {
        state.contextVersion = {
          id,
          previousVersion: contextVersion(sid, state.contextVersion?.id),
          replacementPending: true,
        };
      }
      if (id || asObject(record.surfaceOp)?.op === 'replace') {
        // The current-turn append accumulator cannot reconstruct arbitrary
        // retained ranges after a native rewrite. Omit stale full context
        // until a new turn instead of adding the summary to old messages.
        state.inputMessages = [];
        state.lastRequestInputMessageCount = 0;
        state.inputMessagesOverflowed = true;
      }
      const content = data.content;
      const msgId = asString((asObject(data) ?? {}).id);
      const userParts = normalizeUserParts(content);

      // Every user-role message is part of the model-visible conversation,
      // including context injected by plugins. Only a native human prompt,
      // however, is a top-level ENTRY/AGENT input. Source-less records retain
      // the legacy behavior for JSONL captured before DSH exposed `source`.
      addInputMessage(state, { role: 'user', parts: userParts });
      if (data.source !== undefined && sourceKind !== 'user') return null;

      return buildAgentActivityEntry({
        ...common,
        'event.name': 'other',
        'event.id': msgId,
        'gen_ai.input.messages_delta': toJsonValue([{
          role: 'user',
          parts: userParts,
        }]),
      });
    }

    case 'assistant/message': {
      const message = asObject(data.message) ?? {};
      const source = asObject(message.source) ?? {};
      const model = asString(source.model);
      const provider = asString(source.provider);
      const responseId = asString(message.id);
      const content = message.content;
      const usage = asObject(data.usage) ?? {};
      const uncachedInputTokens = asNumber(usage.inputTokens);
      const outputTokens = asNumber(usage.outputTokens);
      const cacheRead = asNumber(usage.cacheReadTokens);
      const cacheWrite = asNumber(usage.cacheWriteTokens);

      // DSH reports disjoint input buckets, while Pilot's public schema defines
      // cache-read and cache-creation tokens as subsets of input_tokens.
      const inputTokens = uncachedInputTokens === undefined
        ? undefined
        : uncachedInputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0);

      const stream = readEmbeddedStream(data.stream);
      let finishKind = stream?.finishKind;
      let timeToFirstToken: number | undefined;
      if (sid && turn !== undefined && step !== undefined) {
        const key = stepKey(sid, turn, step);
        if (!stream) finishKind = state.pendingFinish.get(key);
        state.pendingFinish.delete(key);

        const requestStart = state.requestStartTimes.get(key);
        const firstOutput = stream ? stream.firstOutputTime : state.firstOutputTimes.get(key);
        state.requestStartTimes.delete(key);
        state.firstOutputTimes.delete(key);
        if (requestStart !== undefined && firstOutput !== undefined && firstOutput >= requestStart && firstOutput <= time) {
          timeToFirstToken = Math.round((firstOutput - requestStart) * 1_000_000);
        }
      }
      // A native cancelled-prefix settlement may have no terminal chunk.
      const finishReason = data.interrupted === true ? 'cancelled'
        : finishKind && Object.prototype.hasOwnProperty.call(FINISH_REASON_MAP, finishKind)
          ? FINISH_REASON_MAP[finishKind] : undefined;

      const assistantParts = normalizeAssistantParts(content);
      const measurement = asObject(record.responseContext);
      rememberToolNames(content, state);

      // Push the assistant message to the input accumulator so the next
      // step's llm.request sees it as part of the input context.
      addInputMessage(state, { role: 'assistant', parts: assistantParts });

      return buildAgentActivityEntry({
        ...common,
        'event.name': 'llm.response',
        'event.id': responseId,
        ...(measurement && finishReason !== 'error' && finishReason !== 'cancelled' ? {
          ...responseContextFields(measurement),
          ...(measurement.method === 'native_estimate' || measurement.method === 'native_usage'
            ? { 'gen_ai.context.counting.method': measurement.method } : {}),
        } : {}),
        'gen_ai.provider.name': provider,
        'gen_ai.response.id': responseId,
        'gen_ai.response.model': model,
        'gen_ai.response.finish_reasons': finishReason ? [finishReason] : undefined,
        'gen_ai.response.time_to_first_token': timeToFirstToken,
        'gen_ai.usage.input_tokens': inputTokens,
        // DSH outputTokens already includes its optional reasoningTokens
        // breakdown, so forwarding the total avoids counting reasoning twice.
        'gen_ai.usage.output_tokens': outputTokens,
        'gen_ai.usage.cache_read.input_tokens': cacheRead,
        'gen_ai.usage.cache_creation.input_tokens': cacheWrite,
        'gen_ai.output.messages': toJsonValue([{
          role: 'assistant',
          parts: assistantParts,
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
      return buildAgentActivityEntry({
        ...common,
        'event.name': 'tool.call',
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
      return buildAgentActivityEntry({
        ...common,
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
