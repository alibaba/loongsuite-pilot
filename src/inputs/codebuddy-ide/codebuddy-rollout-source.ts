import path from 'node:path';
import { atom, dict, epochMs, NATIVE_FILE_ID, type NativeEvidence, type NativeMessage, type NativeTurn, type Part } from './codebuddy-source.js';
import type { JsonValue } from '../../types/index.js';

type Obj = NonNullable<ReturnType<typeof dict>>;
export interface CodeBuddyDelegation {
  fileId: string;
  callId: string;
  childRequest: string;
  lastId: string;
  trace: string;
  startAt: number;
  endAt: number;
  name?: string;
}

export interface CodeBuddyRollout {
  session: string;
  nativeTrace?: string;
  turn: NativeTurn;
  messages: NativeMessage[];
  evidence: NativeEvidence;
  delegations: CodeBuddyDelegation[];
}

const NATIVE_TRACE = /^00-([a-f0-9]{32})-[a-f0-9]{16}-[a-f0-9]{2}$/;
const CHILD_FILE = /^agent-[A-Za-z0-9_-]{1,112}$/;
const IDE_REMINDER = /^\s*<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder>\s*$/;
const MAX_RECORDS = 4096;
const nativeId = (v: unknown) => typeof v === 'string' && NATIVE_FILE_ID.test(v) ? v : undefined;

function traceFrom(row: Obj): string | undefined {
  const value = dict(row._meta)?.traceparent;
  return typeof value === 'string' ? NATIVE_TRACE.exec(value)?.[1] : undefined;
}

function textParts(value: JsonValue | undefined, type: 'text' | 'reasoning', user = false): Part[] {
  const items = typeof value === 'string' ? [{ type, text: value }] : value;
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const p = dict(item);
    const nativeType = user ? 'input_text' : type === 'text' ? 'output_text' : 'reasoning_text';
    if (!p || (p.type !== type && p.type !== 'text' && p.type !== nativeType)
      || typeof p.text !== 'string' || !p.text.length) return [];
    // Modern ACP transcripts store IDE-injected instructions as their own
    // blocks. Do not copy session summaries/provider data into the prompt.
    if (user && IDE_REMINDER.test(p.text)) return [];
    return [{ type, content: p.text }];
  });
}

function tryJson(value: JsonValue): JsonValue {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as JsonValue; } catch { return value; }
}

function usageFrom(provider: Obj): Obj | undefined {
  const u = dict(provider.usage);
  if (!u) return undefined;
  const usage: Obj = {};
  const set = (name: string, val: JsonValue | undefined) => {
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) usage[name] = val;
  };
  for (const k of ['inputTokens', 'outputTokens', 'totalTokens']) set(k, u[k]);
  const details = Array.isArray(u.inputTokensDetails) ? u.inputTokensDetails : [];
  const cached = details.map(dict).filter(d => d?.cached_tokens !== undefined);
  const writes = details.map(dict).filter(d => d?.cache_creation_input_tokens !== undefined);
  // The native sample contains one count per kind, not a sum across steps.
  if (cached.length === 1) set('cacheTokens', cached[0]!.cached_tokens);
  if (writes.length === 1) set('cachedWriteTokens', writes[0]!.cache_creation_input_tokens);
  if (usage.inputTokens === 0 && usage.outputTokens === 0 && usage.totalTokens === 0) return undefined;
  return Object.keys(usage).length ? usage : undefined;
}

function toolResultStatus(row: Obj, provider: Obj): string | undefined {
  if (row.status === 'completed') return 'success';
  if (row.status === 'cancelled' || row.status === 'canceled') return 'cancelled';
  if (row.status === 'failed' || row.status === 'error' || (row.status === 'incomplete' && dict(provider.toolResult)?.error)) return 'error';
  return undefined;
}

function toolOutput(row: Obj, provider: Obj): JsonValue | undefined {
  const output = dict(row.output);
  const produced = dict(provider.toolResult)?.content;
  const transcript = output?.text;
  // The IDE appends reminders to the provider-facing tool output, e.g.
  // instructions after a Read. Only remove the added suffix when the native
  // tool's own content proves exactly where it starts.
  if (output?.type === 'text' && typeof produced === 'string' && typeof transcript === 'string'
    && transcript.startsWith(produced) && IDE_REMINDER.test(transcript.slice(produced.length))) {
    return { ...output, text: produced };
  }
  return row.output;
}

function attachedDelegation(row: Obj, provider: Obj, call: string, session: string, request: string,
  nativeTrace: string | undefined, at: number): CodeBuddyDelegation | undefined {
  if (row.name !== 'Agent' || row.status !== 'completed' || !nativeTrace) return undefined;
  const ref = dict(dict(provider.toolResult)?.subAgent);
  const d = dict(ref?.descriptor);
  const fileId = nativeId(ref?.sessionId);
  const childRequest = nativeId(d?.conversationRequestId);
  const lastId = nativeId(ref?.lastId);
  const startAt = epochMs(d?.createdAt);
  const endAt = epochMs(d?.updatedAt);
  if (!d || d.version !== 1 || d.status !== 'completed' || d.mode !== 'attached'
    || !fileId || !CHILD_FILE.test(fileId) || d.sessionId !== fileId || d.rootSessionId !== session || d.parentSessionId !== session
    || d.parentToolCallId !== call || d.rootRequestId !== request || d.traceId !== nativeTrace
    || !childRequest || childRequest === request || !lastId || startAt === undefined || endAt === undefined
    || startAt > endAt || endAt > at) return undefined;
  return { fileId, callId: call, childRequest, lastId, trace: nativeTrace, startAt, endAt, name: atom(d.role) };
}

interface Wave {
  message: NativeMessage;
  usage?: Obj;
  conflicted: boolean;
  toolResults: NativeMessage[];
  calls: number;
}

/** Parse one authenticated native ACP request from a bounded, complete-line snapshot. */
export function parseCodeBuddyRollout(text: string, request: string, expectedSession?: string,
  child?: CodeBuddyDelegation, rootRequest?: string): CodeBuddyRollout | undefined {
  let input: NativeMessage | undefined;
  let session: string | undefined;
  let workspace: string | undefined;
  let nativeTrace: string | undefined;
  let terminal: NativeEvidence['terminal'];
  let finish: string | undefined;
  let lastAssistant: string | undefined;
  let rowCount = 0;
  const waves = new Map<string, Wave>();
  const calls = new Map<string, { wave: Wave; at: number; name: string }>();
  const tools: NativeEvidence['tools'] = new Map();
  const results = new Set<string>();
  const duplicates = new Map<string, string>();
  const delegations: CodeBuddyDelegation[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Obj | undefined;
    try { row = dict(JSON.parse(line)); } catch { return undefined; }
    if (!row) continue;
    const provider = dict(row.providerData) ?? {};
    const isTerminal = row.type === 'acp-terminal-state' && provider.acpTerminalState === true;
    if (isTerminal ? row.requestId !== request : provider.conversationRequestId !== request) continue;
    if (++rowCount > MAX_RECORDS) return undefined;
    const id = nativeId(row.id);
    const at = epochMs(row.timestamp);
    if (!id || at === undefined) return undefined;
    const prior = duplicates.get(id);
    if (prior !== undefined) {
      if (prior !== line) return undefined;
      continue;
    }
    duplicates.set(id, line);
    if (row.type === 'message' && row.role === 'user') {
      if (input) return undefined;
      session = nativeId(row.sessionId);
      if (!session || (expectedSession && session !== expectedSession)) return undefined;
      if ((!child && provider.startsNewUserRequest !== true) || (child && provider.rootRequestId !== rootRequest)) return undefined;
      workspace = typeof row.cwd === 'string' && path.isAbsolute(row.cwd) ? row.cwd : undefined;
      nativeTrace = traceFrom(row);
      if (child && nativeTrace !== child.trace) return undefined;
      input = { id, at, role: 'user', helper: false, parts: textParts(row.content, 'text', true) };
      continue;
    }
    if (!input || at < input.at || (row.sessionId !== undefined && row.sessionId !== session)) return undefined;
    if (isTerminal) {
      if (child || terminal || row.rootRequestId !== request) return undefined;
      const reason = row.stopReason;
      const state = reason === 'cancelled' || reason === 'canceled' ? 'cancelled'
        : reason === 'error' || reason === 'failed' ? 'error'
          : ['end_turn', 'max_tokens', 'max_turns', 'stop_sequence'].includes(String(reason)) ? 'complete' : undefined;
      if (!state) return undefined;
      terminal = { at, state };
      if (state === 'complete') finish = reason === 'max_tokens' || reason === 'max_turns' ? 'length'
        : reason === 'stop_sequence' ? 'stop_sequence' : 'stop';
      continue;
    }
    const messageId = nativeId(provider.messageId);
    // skipRun output is a runtime marker (e.g. cancel before first token),
    // not a model response. Preserve the terminal independently below.
    if (!messageId || provider.skipRun === true) continue;
    if (terminal) return undefined;
    if (row.type !== 'reasoning' && row.type !== 'function_call' && row.type !== 'function_call_result'
      && !(row.type === 'message' && row.role === 'assistant')) continue;
    let wave = waves.get(messageId);
    if (!wave) {
      wave = { message: { id: messageId, at, role: 'assistant', helper: false, parts: [] }, conflicted: false, toolResults: [], calls: 0 };
      waves.set(messageId, wave);
    }
    const m = wave.message;
    m.model ??= atom(provider.model);
    m.requestModel ??= atom(provider.requestModelId);
    const usage = usageFrom(provider);
    if (usage && (row.type === 'message' || row.type === 'function_call')) {
      if (wave.usage && JSON.stringify(wave.usage) !== JSON.stringify(usage)) wave.conflicted = true;
      else wave.usage = usage;
    }
    if (row.type === 'function_call_result') {
      const cid = atom(row.callId), name = atom(row.name);
      const call = cid ? calls.get(cid) : undefined;
      if (!cid || !name || !call || call.wave !== wave || call.name !== name || results.has(cid)) return undefined;
      results.add(cid);
      const status = toolResultStatus(row, provider);
      const content = toolOutput(row, provider);
      wave.toolResults.push({ id, at, role: 'tool', helper: false,
        parts: [{ type: 'tool_call_response', id: cid, name, response: { ...(content === undefined ? {} : { content }), ...(status ? { status } : {}) } }] });
      // Parallel callbacks can complete before the IDE timestamps the
      // serialized function_call. The exact IDs still prove the outcome,
      // but the transcript cannot measure that execution's duration.
      tools.set(cid, at >= call.at ? { startedAt: call.at, endedAt: at } : { observedCompletionAt: at });
      if (!child && session) {
        const link = attachedDelegation(row, provider, cid, session, request, nativeTrace, at);
        if (link) delegations.push(link);
      }
      continue;
    }
    m.at = Math.max(m.at, at);
    if (row.type === 'reasoning') {
      const reasoning = textParts(row.content, 'reasoning');
      m.parts.push(...(reasoning.length ? reasoning : textParts(row.rawContent, 'reasoning')));
    } else if (row.type === 'function_call') {
      const cid = atom(row.callId), name = atom(row.name);
      if (!cid || !name || calls.has(cid)) return undefined;
      calls.set(cid, { at, wave, name });
      wave.calls++;
      m.parts.push({ type: 'tool_call', id: cid, name, ...(row.arguments === undefined ? {} : { arguments: tryJson(row.arguments) }) });
    } else {
      m.parts.push(...textParts(row.content, 'text'));
      if (row.status === 'completed') lastAssistant = id;
    }
  }
  if (!input || !session || !workspace) return undefined;
  const ordered = [...waves.values()];
  if (child) {
    if (lastAssistant !== child.lastId || !ordered.length || child.endAt < ordered.at(-1)!.message.at) return undefined;
    terminal = { at: child.endAt, state: 'complete' };
    finish = 'stop';
  }
  if (!terminal || (terminal.state === 'complete' && (calls.size !== results.size || !ordered.length))) return undefined;
  const evidence: NativeEvidence = { workspace, terminal, steps: new Map(), tools };
  const messages = [input];
  for (const [i, w] of ordered.entries()) {
    const last = i === ordered.length - 1;
    if (last && terminal.state === 'cancelled') w.message.cancelled = true;
    evidence.steps.set(w.message.id, { usage: w.conflicted ? undefined : w.usage,
      finish: w.calls ? 'tool_call' : last ? finish : undefined,
      ...(last && terminal.state === 'error' ? { failedAt: terminal.at } : {}) });
    messages.push(w.message, ...w.toolResults);
  }
  return { session, nativeTrace, turn: { id: request, state: terminal.state, startedAt: input.at, messages: messages.map(x => x.id) },
    messages, evidence, delegations };
}

// The local ACP runtime logs timestamps in the runtime's local timezone.
const LOCAL_COMPLETION = /^\[(\d{1,2})\/(\d{1,2})\/(\d{4}), (\d{1,2}):(\d\d):(\d\d) (AM|PM)\.(\d{3})\] \[(?:Info|Error|Warn)\] \[pid=\d+\] (\{.*\})$/;

/** Use the runtime's elapsed measurement only for the same native execution,
 * model wave and tool ID. Neither raw diagnostic text nor raw errors are exported. */
export function fillCodeBuddyRolloutToolTiming(rollout: CodeBuddyRollout, tails: string[]): void {
  if (!rollout.nativeTrace || !rollout.evidence.terminal) return;
  const stop = rollout.evidence.terminal.at;
  const need = new Map<string, { name: string; step: string }>();
  for (const message of rollout.messages) {
    if (message.role !== 'assistant') continue;
    for (const p of message.parts) {
      if (p.type === 'tool_call' && typeof p.id === 'string' && typeof p.name === 'string'
        && rollout.evidence.tools.get(p.id)?.observedCompletionAt !== undefined) {
        need.set(p.id, { name: p.name, step: message.id });
      }
    }
  }
  if (!need.size) return;
  const candidates = new Map<string, { startedAt: number; endedAt: number } | null>();
  for (const tail of tails) for (const line of tail.split('\n')) {
    if (!line.includes('"event_name":"tool.call.completed"') || !line.includes(rollout.turn.id)) continue;
    const m = LOCAL_COMPLETION.exec(line);
    if (!m || +m[4] < 1 || +m[4] > 12) continue;
    let row: Obj | undefined;
    try { row = dict(JSON.parse(m[9])); } catch { continue; }
    if (row?.event_name !== 'tool.call.completed' || row.conversation_id !== rollout.session
      || row.conversation_request_id !== rollout.turn.id || row.trace_id !== rollout.nativeTrace) continue;
    const callId = row.call_id;
    const owner = typeof callId === 'string' ? need.get(callId) : undefined;
    const elapsed = row.duration_ms;
    if (typeof callId !== 'string' || !owner || row.tool_name !== owner.name || row.conversation_message_id !== owner.step
      || typeof elapsed !== 'number' || !Number.isSafeInteger(elapsed) || elapsed <= 0) continue;
    const endedAt = new Date(+m[3], +m[1] - 1, +m[2], +m[4] % 12 + (m[7] === 'PM' ? 12 : 0), +m[5], +m[6], +m[8]).getTime();
    const startedAt = endedAt - elapsed;
    if (!Number.isFinite(endedAt) || startedAt < rollout.turn.startedAt || endedAt > stop) continue;
    const prior = candidates.get(callId);
    if (prior === null || (prior && (prior.startedAt !== startedAt || prior.endedAt !== endedAt))) candidates.set(callId, null);
    else candidates.set(callId, { startedAt, endedAt });
  }
  for (const [id, timing] of candidates) if (timing) rollout.evidence.tools.set(id, { ...timing, fromRuntimeDiagnostic: true });
}
