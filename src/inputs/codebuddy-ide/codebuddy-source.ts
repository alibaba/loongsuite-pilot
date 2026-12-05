import { createHash } from 'node:crypto';
import path from 'node:path';
import type { JsonValue } from '../../types/index.js';
import { normalizeFinishReason } from '../../normalization/finish-reason.js';

type Dict = Record<string, JsonValue>;
export type Part = Record<string, JsonValue>;

export interface NativeTurn {
  id: string;
  startedAt: number;
  state: 'complete' | 'cancelled' | 'error';
  messages: string[];
  usage?: Dict;
}

export interface NativeMessage {
  id: string;
  at: number;
  role: 'user' | 'assistant' | 'tool';
  traceId?: string;
  model?: string;
  requestModel?: string;
  responseId?: string;
  helper: boolean;
  cancelled?: boolean;
  parts: Part[];
  lastUsage?: Dict;
}

export const NATIVE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const WORKSPACE_ID = /^[a-f0-9]{32}$/;
const ATOM = /^[A-Za-z0-9_.:-]{1,256}$/;

export function dict(value: unknown): Dict | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Dict : undefined;
}

function jsonObject(value: unknown): Dict | undefined {
  if (typeof value !== 'string') return dict(value);
  try { return dict(JSON.parse(value)); } catch { return undefined; }
}

export function atom(value: unknown): string | undefined {
  return typeof value === 'string' && ATOM.test(value) ? value : undefined;
}

export function epochMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value)) return undefined;
  return epochMs(Date.parse(value));
}

export function parseTurns(index: unknown): NativeTurn[] | undefined {
  const requests = dict(index)?.requests;
  if (!Array.isArray(requests)) return undefined;
  const byId = new Map<string, NativeTurn>();
  const allIds = new Set<string>();
  const duplicate = new Set<string>();
  for (const raw of requests) {
    const request = dict(raw);
    if (request?.type !== 'craft' || typeof request.id !== 'string' || !NATIVE_FILE_ID.test(request.id)) continue;
    if (allIds.has(request.id)) duplicate.add(request.id);
    allIds.add(request.id);
    const state = request.state === 'complete' ? 'complete'
      : ['cancelled', 'canceled', 'aborted', 'interrupted'].includes(String(request.state)) ? 'cancelled'
        : ['error', 'failed'].includes(String(request.state)) ? 'error' : undefined;
    const startedAt = epochMs(request.startedAt);
    if (!state || startedAt === undefined || !Array.isArray(request.messages) || !request.messages.length) continue;
    if (!request.messages.every((id): id is string => typeof id === 'string' && NATIVE_FILE_ID.test(id))) continue;
    byId.set(request.id, { id: request.id, startedAt, state, messages: [...new Set(request.messages)], usage: dict(request.usage) });
  }
  return [...byId.values()].filter(turn => !duplicate.has(turn.id));
}

function recordedParts(role: NativeMessage['role'], body: Dict, extra: Dict): Part[] {
  // The expanded model-facing user message contains IDE-added instructions and
  // context. Only the original user blocks (not system reminders) are exported.
  const parts = role === 'user' ? extra.sourceContentBlocks : body.content;
  const normalized: Part[] = [];
  if (!Array.isArray(parts)) return normalized;
  for (const raw of parts) {
    const p = dict(raw);
    if (p?.type === 'text' && role !== 'tool' && typeof p.text === 'string' && p.text.length
      && (role !== 'user' || dict(p._meta)?.displayAsContext !== true)) {
      normalized.push({ type: 'text', content: p.text });
    } else if (p?.type === 'reasoning' && role === 'assistant' && typeof p.text === 'string' && p.text.length) {
      normalized.push({ type: 'reasoning', content: p.text });
    } else if ((p?.type === 'tool-call' && role === 'assistant') || (p?.type === 'tool-result' && role === 'tool')) {
      const id = atom(p.toolCallId);
      const name = atom(p.toolName);
      if (!id || !name) continue;
      if (p.type === 'tool-call') {
        normalized.push({ type: 'tool_call', id, name, ...(p.args === undefined ? {} : { arguments: p.args }) });
      } else {
        normalized.push({ type: 'tool_call_response', id, name,
          ...(p.result === undefined ? {} : { response: p.result }),
          ...(typeof p.isError === 'boolean' ? { isError: p.isError } : {}),
        });
      }
    }
  }
  return normalized;
}

export function parseMessage(value: unknown, id: string, requestId: string): NativeMessage | undefined {
  const record = dict(value);
  const role = record?.role;
  if (record?.id !== id || (role !== 'user' && role !== 'assistant' && role !== 'tool')) return undefined;
  const body = jsonObject(record.message);
  const extra = jsonObject(record.extra);
  const at = timestamp(record.createdAt);
  if (!body || body.role !== role || !extra || extra.requestId !== requestId || at === undefined) return undefined;
  const lastUsage: Dict = {};
  for (const [dst, src] of [['inputTokens', 'lastStepInputTokens'], ['outputTokens', 'lastStepOutputTokens'],
    ['cacheTokens', 'lastStepCachedInputTokens']] as const) {
    if (extra[src] !== undefined) lastUsage[dst] = extra[src];
  }
  return { id, role, at, traceId: atom(extra.traceId), model: atom(extra.modelId), responseId: atom(extra.responseId),
    helper: extra.isHelperMessage === true, cancelled: role === 'assistant' && extra.isCancelled === true,
    parts: recordedParts(role, body, extra), lastUsage };
}

export interface StepEvidence { startedAt?: number; firstOutputAt?: number; usage?: Dict; finish?: string; failedAt?: number }
export interface ToolEvidence { startedAt?: number; endedAt?: number; observedCompletionAt?: number; fromRuntimeDiagnostic?: boolean }
export interface NativeEvidence {
  workspace?: string;
  terminal?: { at: number; state: NativeTurn['state'] };
  steps: Map<string, StepEvidence>;
  tools: Map<string, ToolEvidence>;
}

/** Only known diagnostic records; never emit free-form log content. */
export function parseEvidence(logs: string[], workspaceId: string, sessionId: string,
  turn: NativeTurn, messages: NativeMessage[], snapshotAt?: number): NativeEvidence {
  const assistant = new Map(messages.filter(m => m.role === 'assistant' && !m.helper).map(m => [m.id, m]));
  const callTraces = new Map<string, string | null>();
  for (const m of assistant.values()) {
    for (const part of m.parts) {
      if (part.type !== 'tool_call' || typeof part.id !== 'string') continue;
      callTraces.set(part.id, callTraces.has(part.id) ? null : m.traceId ?? null);
    }
  }
  const result: NativeEvidence = { steps: new Map(), tools: new Map() };
  const toolEnds = new Map<string, number>();
  const stepEnds = new Map<string, string>();
  const reasons = new Map<string, string | null>();
  let nativeCancelAt: number | undefined;
  const through = messages.reduce((latest, m) => Math.max(latest, m.at), Math.max(turn.startedAt, snapshotAt ?? 0)) + 2_000;
  for (const log of logs) {
    for (const line of log.split('\n')) {
      if (line.length > 16_384) continue;
      const history = /\] \[HistoryStorage\] getTranscriptPath called, initialized=true, workspaceId=(.*), uid=[^,]+, conversationId=([\w-]+)\r?$/.exec(line);
      if (history?.[2] === sessionId && path.isAbsolute(history[1]) && workspaceHash(history[1]) === workspaceId) {
        result.workspace = history[1];
      }
      // The workspace log and IDE output channel write the same reporter
      // records with different timestamp prefixes and buffering schedules.
      const time = /^\[(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})\] \[Info\] /.exec(line)
        ?? /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3}) \[info\] /.exec(line);
      if (!time) continue;
      const [, y, mo, d, h, min, sec, ms] = time.map(Number);
      const at = new Date(y, mo - 1, d, h, min, sec, ms).getTime();
      if (at < turn.startedAt || at > through) continue;
      const body = line.slice(time[0].length).trimEnd();
      const step = /^\[BaseAgent:craft\] \[([\w-]+)\]\s+notifyStep(Start|End), step: \d+, requestId: ([\w-]+), messageId: ([\w-]+)(?:, usage: (\{[^}]*\})(.*))?$/.exec(body);
      if (step && step[1] === turn.id && step[3] === turn.id && (step[2] === 'Start' || assistant.has(step[4]))) {
        const r = result.steps.get(step[4]) ?? {};
        if (step[2] === 'Start') r.startedAt = Math.min(r.startedAt ?? at, at);
        else if (step[5]) {
          // Identical records are fine; conflicting counters for one native
          // message are not enough evidence to attribute either value.
          const previous = stepEnds.get(step[4]);
          const raw = step[5] + step[6];
          if (previous === undefined) {
            r.usage = jsonObject(step[5]);
            if (/isMaxTokenLimit: true\b/.test(step[6])) r.finish = 'length';
            else if (/isContentFilter: true\b/.test(step[6])) r.finish = 'content_filter';
            stepEnds.set(step[4], raw);
          } else if (previous !== raw) {
            delete r.usage;
            delete r.finish;
          }
        }
        result.steps.set(step[4], r);
        continue;
      }
      const error = /^\[BaseAgent:craft\] \[([\w-]+)\]\s+notifyStepError, step: \d+, error: .*, messageId: ([\w-]+)$/.exec(body);
      if (error?.[1] === turn.id) {
        const r = result.steps.get(error[2]);
        if (r?.startedAt !== undefined && at >= r.startedAt) r.failedAt = at;
        continue;
      }
      const cancel = /^\[BaseAgent:craft\] \[([\w-]+)\]\s+notifyAgentCancel, error: /.exec(body);
      if (cancel?.[1] === turn.id) {
        nativeCancelAt = at;
        continue;
      }
      const terminal = /^\[AgentReporter\] \[[^\]]+\]\s+onAgentEnd: agent=craft mode=craft conversationId=([\w-]+) requestId=([\w-]+) error=(true|false)$/.exec(body);
      if (terminal?.[1] === sessionId && terminal[2] === turn.id) {
        const state = turn.state !== 'complete' ? turn.state : terminal[3] === 'true' ? 'error' : 'complete';
        result.terminal = { at, state };
        continue;
      }
      const finish = /^\[BaseAgent:craft\]\s+streamText onStepFinish, finishReason: ([\w-]+), msgId: ([\w-]+)$/.exec(body);
      if (finish && assistant.has(finish[2])) {
        const reason = normalizeFinishReason(finish[1].replaceAll('-', '_').replace(/^tool_calls$/, 'tool_call'));
        if (reason) reasons.set(finish[2], reasons.has(finish[2]) && reasons.get(finish[2]) !== reason ? null : reason);
        continue;
      }
      const start = /^\[AgentMessageReporter\] Message started \(messageId: ([\w-]+)\), role: assistant$/.exec(body);
      if (start && assistant.has(start[1])) {
        const r = result.steps.get(start[1]) ?? {};
        r.firstOutputAt = Math.min(r.firstOutputAt ?? at, at);
        result.steps.set(start[1], r);
        continue;
      }
      const tool = /^\[ToolCallReporter\] \[([^\]]+)\]\s+\[ToolCallReporter\] on(Start|End)Execution: ([\w.:-]+), /.exec(body);
      if (tool && callTraces.get(tool[3]) === tool[1]) {
        const r = result.tools.get(tool[3]) ?? {};
        if (tool[2] === 'Start') r.startedAt = Math.min(r.startedAt ?? at, at);
        else toolEnds.set(tool[3], Math.max(toolEnds.get(tool[3]) ?? at, at));
        result.tools.set(tool[3], r);
      }
      const end = /^\[ToolCallReporter\]\s+\[ToolCallReporter\] Emitting tool action to monitor: toolName=[^,]+, toolCallId=([\w.:-]+), conversationId=([\w-]+), requestId=([\w-]+)$/.exec(body);
      if (end && callTraces.has(end[1]) && end[2] === sessionId && end[3] === turn.id) {
        toolEnds.set(end[1], Math.max(toolEnds.get(end[1]) ?? at, at));
        if (!result.tools.has(end[1])) result.tools.set(end[1], {});
      }
    }
  }
  if (nativeCancelAt !== undefined) result.terminal = { at: result.terminal?.at ?? nativeCancelAt, state: 'cancelled' };
  for (const [id, reason] of reasons) {
    const step = result.steps.get(id) ?? {};
    if (reason) step.finish ??= reason;
    result.steps.set(id, step);
  }
  for (const [id, tool] of result.tools) tool.endedAt = toolEnds.get(id);
  return result;
}

export function fillEvidence(primary: NativeEvidence, secondary: NativeEvidence): NativeEvidence {
  primary.workspace ??= secondary.workspace;
  primary.terminal ??= secondary.terminal;
  for (const [id, sample] of secondary.steps) primary.steps.set(id, { ...sample, ...primary.steps.get(id) });
  for (const [id, sample] of secondary.tools) {
    const known = primary.tools.get(id);
    primary.tools.set(id, { startedAt: known?.startedAt ?? sample.startedAt, endedAt: known?.endedAt ?? sample.endedAt });
  }
  return primary;
}

export function workspaceHash(workspace: string): string {
  // Native storage key, not a security primitive.
  return createHash('md5').update(workspace).digest('hex');
}
