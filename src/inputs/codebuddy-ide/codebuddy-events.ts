import { createHash } from 'node:crypto';
import { ClientType, type AgentActivityEntry, type AgentEventName, type JsonValue } from '../../types/index.js';
import { dict, type NativeEvidence, type NativeMessage, type NativeTurn, type Part } from './codebuddy-source.js';
import { codeBuddyAppName, type CodeBuddyIdeClient } from './codebuddy-edition.js';

function hash(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function nanos(ms: number): string { return (BigInt(ms) * 1_000_000n).toString(); }

const USAGE_FIELDS = [
  ['inputTokens', 'gen_ai.usage.input_tokens'],
  ['outputTokens', 'gen_ai.usage.output_tokens'],
  ['totalTokens', 'gen_ai.usage.total_tokens'],
  ['cacheTokens', 'gen_ai.usage.cache_read.input_tokens'],
  ['cachedWriteTokens', 'gen_ai.usage.cache_creation.input_tokens'],
] as const;

function attachUsage(entry: AgentActivityEntry, ...sources: Array<Record<string, JsonValue> | undefined>): void {
  for (const [native, field] of USAGE_FIELDS) {
    const value = sources.map(source => source?.[native]).find(value =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
    if (typeof value === 'number') entry[field] = value;
  }
}

function toolStatus(part: Part): 'success' | 'failure' | 'cancelled' | undefined {
  const result = dict(part.response);
  if (result?.status === 'cancelled' || result?.status === 'canceled') return 'cancelled';
  if (part.isError === true || result?.success === false || ['error', 'failed', 'failure'].includes(String(result?.status))) {
    return 'failure';
  }
  if (part.isError === false || result?.success === true || result?.status === 'success') return 'success';
  return undefined;
}

export function buildCodeBuddyEvents(
  sessionId: string, sourceScope: string, turn: NativeTurn, rawMessages: NativeMessage[],
  evidence: NativeEvidence, observedAt: number, allowTerminalWithoutModel = false,
  client: CodeBuddyIdeClient = ClientType.CodeBuddyIde,
): AgentActivityEntry[] {
  const messages = rawMessages.filter(m => !m.helper);
  const knownMessages = new Set(messages.map(m => m.id));
  // A failed transport attempt can have native start/error records but no
  // persisted assistant body. Keep its actual message ID and omit content and
  // usage; a later retry is a different model call, not a turn end.
  for (const [id, sample] of evidence.steps) {
    if (knownMessages.has(id) || sample.failedAt === undefined) continue;
    const missing: NativeMessage = { id, at: sample.failedAt, role: 'assistant', helper: false, parts: [] };
    const next = messages.findIndex(m => m.at > missing.at);
    if (next < 0) messages.push(missing);
    else messages.splice(next, 0, missing);
  }
  const steps = messages.filter(m => m.role === 'assistant' && (m.parts.length || evidence.steps.get(m.id)?.failedAt !== undefined));
  const lastStep = steps[steps.length - 1];
  const outcome = messages.some(m => m.cancelled) ? 'cancelled' : evidence.terminal?.state ?? turn.state;
  if (!steps.length && (!allowTerminalWithoutModel || !evidence.terminal || evidence.terminal.state === 'complete'
    || !messages.some(m => m.role === 'user'))) return [];
  const turnKey = [client, sourceScope, sessionId, turn.id];
  const traceId = hash(turnKey).slice(0, 32);
  const events: AgentActivityEntry[] = [];
  const messagePositions = new Map(messages.map((m, i) => [m.id, i]));
  const callCounts = new Map<string, number>();
  const results = new Map<string, { message: NativeMessage; part: Part } | null>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (typeof p.id !== 'string') continue;
      if (p.type === 'tool_call') callCounts.set(p.id, (callCounts.get(p.id) ?? 0) + 1);
      else if (p.type === 'tool_call_response') results.set(p.id, results.has(p.id) ? null : { message: m, part: p });
    }
  }
  const base = (event: AgentEventName, at: number, key: string[], step?: string): AgentActivityEntry => ({
    'event.name': event,
    'event.id': hash([...turnKey, event, ...key]).slice(0, 32),
    time_unix_nano: nanos(at), observed_time_unix_nano: nanos(observedAt),
    trace_id: traceId, 'user.id': '',
    'gen_ai.agent.type': client, 'gen_ai.agent.id': client,
    'gen_ai.agent.name': `${codeBuddyAppName(client)} IDE`, 'gen_ai.provider.name': 'tencent.codebuddy',
    'gen_ai.framework': client, 'gen_ai.agent.system': 'codebuddy',
    'gen_ai.session.id': sessionId, 'gen_ai.turn.id': turn.id,
    ...(step ? { 'gen_ai.step.id': step } : {}),
    ...(evidence.workspace ? { 'workspace.path': evidence.workspace } : {}),
  });

  let previousBoundary = turn.startedAt;
  let turnEnd = messages.reduce((latest, m) => Math.max(latest, m.at), evidence.terminal?.at ?? turn.startedAt);
  let delta: JsonValue[] = [];
  let fallbackModel: string | undefined;
  let first = true;
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'tool') {
      if (m.parts.length) delta.push({ role: m.role, parts: m.parts });
      if (m.role === 'user') fallbackModel = m.model;
      else previousBoundary = Math.max(previousBoundary, m.at);
      continue;
    }
    const sample = evidence.steps.get(m.id);
    if (!m.parts.length && sample?.failedAt === undefined) continue;
    const requestAt = sample?.startedAt ?? (first ? turn.startedAt : Math.min(previousBoundary, m.at));
    const nativeFirstOutput = sample?.firstOutputAt !== undefined && sample.firstOutputAt >= requestAt
      && sample.firstOutputAt <= m.at ? sample.firstOutputAt : undefined;
    const outputAt = Math.max(requestAt, nativeFirstOutput ?? sample?.failedAt ?? m.at);
    const model = m.requestModel ?? m.model ?? fallbackModel;
    const request = base('llm.request', requestAt, [m.id], m.id);
    request['gen_ai.request.id'] = m.id;
    request['gen_ai.request.model'] = model;
    if (first) request['gen_ai.turn.start'] = true;
    if (delta.length) request['gen_ai.input.messages_delta'] = delta;
    delta = [];
    first = false;

    const response = base('llm.response', outputAt, [m.id], m.id);
    response['gen_ai.request.id'] = m.id;
    response['gen_ai.response.id'] = m.responseId ?? m.id;
    response['gen_ai.response.model'] = m.model;
    const calls = m.parts.filter(p => p.type === 'tool_call');
    const cancelled = m.cancelled || (m === lastStep && outcome === 'cancelled' && sample?.failedAt !== undefined);
    const finish = cancelled ? 'cancelled' : sample?.failedAt !== undefined ? 'error' : sample?.finish ?? (calls.length ? 'tool_call' : undefined);
    if (finish) response['gen_ai.response.finish_reasons'] = [finish];
    if (finish === 'error') response['error.type'] = 'codebuddy.model_failed';
    if (finish === 'cancelled') response['error.type'] = 'codebuddy.model_cancelled';
    if (nativeFirstOutput !== undefined && nativeFirstOutput > requestAt && sample?.startedAt !== undefined) {
      response['gen_ai.response.time_to_first_token'] = (nativeFirstOutput - requestAt) * 1_000_000;
    }
    if (m.parts.length) response['gen_ai.output.messages'] = [{ role: 'assistant', parts: m.parts, ...(finish ? { finish_reason: finish } : {}) }];
    // The index usage is for an entire request. It is safe for a single model
    // step only; never put a multi-step total on one child or invent a split.
    if (finish !== 'error') attachUsage(response, sample?.usage, m === lastStep && !cancelled ? m.lastUsage : undefined,
      steps.length === 1 && outcome === 'complete' ? turn.usage : undefined);
    events.push(request, response);
    turnEnd = Math.max(turnEnd, outputAt);
    previousBoundary = Math.max(previousBoundary, outputAt);

    for (const call of calls) {
      const { id: callId, name } = call;
      if (typeof callId !== 'string' || typeof name !== 'string' || callCounts.get(callId) !== 1) continue;
      const result = results.get(callId);
      if (!result || result.part.name !== name || messagePositions.get(result.message.id)! <= messagePositions.get(m.id)!) continue;
      const timing = evidence.tools.get(callId);
      const nativeStart = timing?.startedAt;
      const nativeEnd = timing?.endedAt;
      // The wave can be timestamped by its last serialized call. It is not
      // evidence that another, already matched parallel tool started later.
      const hasNativeBounds = nativeStart !== undefined && nativeEnd !== undefined && nativeStart <= nativeEnd;
      const endAt = hasNativeBounds ? nativeEnd : timing?.observedCompletionAt ?? Math.max(outputAt, nativeEnd ?? result.message.at);
      const startAt = hasNativeBounds ? nativeStart : timing?.observedCompletionAt
        ?? (nativeStart !== undefined && nativeStart >= outputAt && nativeStart <= endAt ? nativeStart : outputAt);
      const withTool = (entry: AgentActivityEntry): AgentActivityEntry => ({ ...entry,
        'gen_ai.tool.call.id': callId, 'gen_ai.tool.name': name, 'gen_ai.tool.type': 'function',
      });
      const start = withTool(base('tool.call', startAt, [m.id, callId], m.id));
      start['gen_ai.tool.call.arguments'] = call.arguments;
      const end = withTool(base('tool.result', endAt, [m.id, callId], m.id));
      end['gen_ai.tool.call.result'] = result.part.response;
      end['tool.result.status'] = toolStatus(result.part);
      if (end['tool.result.status'] === 'failure') end['error.type'] = 'codebuddy.tool_failed';
      if (hasNativeBounds && endAt > startAt) end['gen_ai.tool.call.duration'] = endAt - startAt;
      events.push(start, end);
      turnEnd = Math.max(turnEnd, endAt);
    }
  }

  // A native cancellation can precede any observable provider call. Retain
  // the actual user-turn boundary, but do not turn a control record into an LLM.
  if (!steps.length) {
    const start = base('other', turn.startedAt, ['turn-start']);
    start['gen_ai.turn.start'] = true;
    if (delta.length) start['gen_ai.input.messages_delta'] = delta;
    events.push(start);
  }
  const terminal = base('other', turnEnd, ['turn-end']);
  terminal['gen_ai.turn.end'] = true;
  if (outcome !== 'complete') terminal['gen_ai.response.finish_reasons'] = [outcome];
  if (outcome === 'error') terminal['error.type'] = 'codebuddy.request_failed';
  events.push(terminal);
  return events;
}
