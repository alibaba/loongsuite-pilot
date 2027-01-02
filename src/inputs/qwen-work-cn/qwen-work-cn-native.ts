import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { buildAgentActivityEntry } from '../../normalization/entry-builder.js';
import { PROMPT_CORRELATION_FIELD, promptHash, promptLookupFromEntry } from '../../interceptor/prompt-verdict.js';
import { ClientType, type AgentActivityEntry, type JsonValue } from '../../types/index.js';
import { queryReadonly } from '../../utils/node-sqlite.js';
import { fileIdentity, matchesFileIdentity } from '../../utils/file-identity.js';
import type { SqliteIdlePoll } from '../base/sqlite-idle-poll.js';
import type { QwenWorkCNFlashSource } from './qwen-work-cn-flash-usage.js';

const PAGE_SIZE = 64;
const MAX_PENDING = 256;
const MAX_MESSAGES = 128;
const MAX_PARTS = 2048;
const MAX_BYTES = 4 * 1024 * 1024;
const HOOK_GRACE_MS = 10_000;
const PROMPT_TOLERANCE_MS = 5000;
const MAX_CLAIMS = 4096;
const MAX_TURNS_PER_CYCLE = 16;
const RESERVED_NEW_TURNS = 8;
const MAX_RETRIES = 4096;
const RETRY_DELAY_MS = 60_000;

class TurnLimitError extends Error {}

interface NativeUser {
  id: string;
  sessionId: string;
  created: number;
}

interface HookPrompt {
  sessionId: string;
  at: number;
  hash: string;
}

export interface QwenWorkCNNativeState {
  since: number;
  cursorTime: number;
  cursorId: string;
  source: string;
  identity?: string;
  pending: NativeUser[];
  retries?: Array<NativeUser & { retryAt: number }>;
  excludedHookTurns?: string[];
  claims: Array<{ key: string; owner: 'hook' | 'native' }>;
  hookPrompts?: HookPrompt[];
}

interface NativeRow extends NativeUser {
  data: string;
  updated: number;
}

interface PartRow {
  id: string;
  messageId: string;
  created: number;
  updated: number;
  data: string;
}

interface BindingRow {
  id: string;
  sessionId: string;
  ext: string;
}

interface Binding {
  sessionId: string;
  cwd: string;
}

export function nativeStartupState(source: string, since = Date.now()): QwenWorkCNNativeState {
  return { since, cursorTime: since, cursorId: '', source, pending: [], claims: [] };
}

function hookTurnKey(entry: AgentActivityEntry): string {
  return turnKey(entry['gen_ai.session.id'], entry['gen_ai.turn.id'] ?? '');
}

function groupById<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}

function hookPrompts(hooks: AgentActivityEntry[]) {
  const prompts = new Map<string, NonNullable<ReturnType<typeof promptLookupFromEntry>>>();
  const explicit = new Set<string>();
  for (const entry of hooks) {
    const key = hookTurnKey(entry);
    if (explicit.has(key)) continue;
    const prompt = promptLookupFromEntry(entry);
    if (!prompt) continue;
    const meta = object(entry[PROMPT_CORRELATION_FIELD]);
    if (meta.hash === prompt.promptHash && meta.at === prompt.at) explicit.add(key);
    else if (prompts.has(key)) continue;
    prompts.set(key, prompt);
  }
  return prompts;
}

function rememberPrompts(state: QwenWorkCNNativeState, lookups: ReturnType<typeof hookPrompts>): QwenWorkCNNativeState {
  if (!lookups.size) return state;
  const prompts = [...(state.hookPrompts ?? [])];
  for (const prompt of lookups.values()) {
    if (prompt.at >= state.since) prompts.push({ sessionId: prompt.sessionId, at: prompt.at, hash: prompt.promptHash });
  }
  return { ...state, hookPrompts: [...new Map(prompts.map(prompt => [digest([prompt.sessionId, String(prompt.at), prompt.hash]), prompt])).values()].slice(-MAX_CLAIMS) };
}

export function retainQwenWorkCNHooks(state: QwenWorkCNNativeState, hooks: AgentActivityEntry[]) {
  if (!hooks.length) return { state, entries: [], hooks };
  const excluded = new Set(state.excludedHookTurns);
  const retained = hooks.filter(entry => !excluded.has(hookTurnKey(entry)));
  return { state: rememberPrompts(state, hookPrompts(retained)), entries: [], hooks: retained };
}

async function nextUsers(state: QwenWorkCNNativeState, now: number): Promise<NativeUser[]> {
  const work: NativeUser[] = [];
  const retries = state.retries ??= [];
  while (retries.length && retries[0].retryAt <= now && work.length < 2) {
    const { retryAt, ...user } = retries.shift()!;
    work.push(user);
  }
  const pageSize = Math.min(PAGE_SIZE, Math.max(RESERVED_NEW_TURNS, MAX_PENDING - state.pending.length));
  const users = await queryReadonly<NativeUser>(state.source, `
    SELECT m.id, m.session_id AS sessionId, m.time_created AS created
    FROM message m JOIN session s ON s.id = m.session_id
    WHERE (m.time_created, m.id) > (?, ?)
      AND s.parent_id IS NULL AND json_valid(m.data) AND json_extract(m.data, '$.role') = 'user'
    ORDER BY m.time_created, m.id LIMIT ?
  `, [state.cursorTime, state.cursorId, pageSize]);
  const last = users.at(-1);
  if (last) {
    state.cursorTime = last.created;
    state.cursorId = last.id;
  }
  work.push(...users.splice(0, RESERVED_NEW_TURNS));
  state.pending.push(...users);
  work.push(...state.pending.splice(0, MAX_TURNS_PER_CYCLE - work.length));
  return work;
}

export async function collectQwenWorkCNNative(
  source: QwenWorkCNFlashSource,
  previous: QwenWorkCNNativeState,
  hooks: AgentActivityEntry[],
  warn?: (message: string) => void,
  waiting: ReadonlyArray<Pick<HookPrompt, 'sessionId' | 'at'>> = [],
  idle?: SqliteIdlePoll,
): Promise<{ state: QwenWorkCNNativeState; entries: AgentActivityEntry[]; hooks: AgentActivityEntry[] }> {
  const stat = await fs.stat(source.flashDb).catch(() => undefined);
  if (!stat?.isFile()) {
    idle?.reset();
    return retainQwenWorkCNHooks(previous, hooks);
  }
  if (previous.source !== source.flashDb || (previous.identity && !matchesFileIdentity(previous.identity, stat))) {
    previous = nativeStartupState(source.flashDb);
  }
  const now = Date.now();
  // Hook ownership, split lines and retry deadlines can change without a DB write.
  const forced = hooks.length > 0 || waiting.length > 0 || (previous.retries?.[0]?.retryAt ?? Infinity) <= now;
  if (forced) idle?.reset();
  const poll = forced ? undefined : await idle?.probe(source.flashDb, previous, {
    stat, pending: previous.pending.length, relatedDb: previous.pending.length ? source.desktopDb : undefined,
  });
  if (poll?.skip) return { state: previous, entries: [], hooks };
  const excludedTurns = new Set(previous.excludedHookTurns);
  hooks = hooks.filter(entry => !excludedTurns.has(hookTurnKey(entry)));
  const lookups = hookPrompts(hooks);
  const retries = [...(previous.retries ?? [])];
  const state = { ...rememberPrompts(previous, lookups), identity: fileIdentity(stat), pending: [...previous.pending], retries };
  const work = await nextUsers(state, now);
  if (!work.length && !hooks.length) {
    const next = previous.identity === state.identity ? previous : state;
    poll?.markIdle(next);
    return { state: next, entries: [], hooks };
  }
  const nativeIds = [...new Set(work.map(user => user.sessionId))];
  const hostIds = [...new Set([...lookups.values()].map(prompt => prompt.sessionId))];
  const bindings = await readBindings(source, nativeIds, hostIds);
  const claims = new Map(state.claims.map(claim => [claim.key, claim.owner]));
  const matches = new Map<string, Awaited<ReturnType<typeof readPromptOwners>>>();
  const lookup = async (id: string, at: number, hash: string) => {
    const key = digest([id, String(at), hash]);
    if (!matches.has(key)) matches.set(key, await readPromptOwners(source.flashDb, id, at, hash));
    return matches.get(key);
  };
  const byHost = lookups.size ? groupById([...bindings], ([, binding]) => binding.sessionId) : undefined;
  for (const [key, prompt] of lookups) {
    const owners = byHost?.get(prompt.sessionId);
    if (owners?.length !== 1) continue;
    const [nativeSessionId] = owners[0]!;
    const match = await lookup(nativeSessionId, prompt.at, prompt.promptHash);
    if (!match || match.incomplete || match.owners.length !== 1) continue;
    const candidate = match.owners[0]!;
    const claimKey = turnKey(nativeSessionId, candidate.id);
    if (claims.get(claimKey) === 'native') excludedTurns.add(key);
    else if (candidate.created >= state.since) claims.set(claimKey, 'hook');
  }
  const entries: AgentActivityEntry[] = [];
  const prompts = state.hookPrompts ?? [];
  const promptsByHost = work.length > 1 ? groupById(prompts, prompt => prompt.sessionId) : undefined;
  let awaitingGrace = false;
  for (const user of work) {
    const key = turnKey(user.sessionId, user.id);
    if (claims.has(key)) continue;
    const binding = bindings.get(user.sessionId);
    const nearby = (prompt: Pick<HookPrompt, 'sessionId' | 'at'>) =>
      prompt.sessionId === binding?.sessionId && Math.abs(prompt.at - user.created) <= PROMPT_TOLERANCE_MS;
    if (binding && !waiting.some(nearby)) {
      let uncertain = false;
      for (const prompt of promptsByHost ? promptsByHost.get(binding.sessionId) ?? [] : prompts) {
        if (!nearby(prompt)) continue;
        const match = await lookup(user.sessionId, prompt.at, prompt.hash);
        if (!match) {
          uncertain = true;
          continue;
        }
        if (!match.owners.some(owner => owner.id === user.id)) continue;
        if (match.incomplete || match.owners.length > 1) {
          uncertain = true;
          continue;
        }
        claims.set(key, 'hook');
        break;
      }
      if (claims.has(key)) continue;
      try {
        const turn = uncertain ? null : await readTurn(source.flashDb, user, binding);
        if (turn && now - turn.completed >= HOOK_GRACE_MS) {
          entries.push(...turn.entries);
          claims.set(key, 'native');
          continue;
        }
        if (turn) awaitingGrace = true;
      } catch (error) {
        if (!(error instanceof TurnLimitError)) throw error;
        warn?.(error.message);
        retries.push({ ...user, retryAt: now + RETRY_DELAY_MS });
        continue;
      }
    }
    if (state.pending.length < MAX_PENDING) state.pending.push(user);
    else retries.push({ ...user, retryAt: now + RETRY_DELAY_MS });
  }
  // No new user page, retry, claim, or time-dependent completion. The only
  // possible change is rotating stalled users from the head to the tail.
  if (poll && !entries.length && !awaitingGrace && previous.identity === state.identity
    && state.cursorTime === previous.cursorTime && state.cursorId === previous.cursorId
    && state.pending.length === previous.pending.length) {
    const next = work.length === previous.pending.length ? previous : { ...previous, pending: state.pending };
    poll.markIdle(next, work.length);
    return { state: next, entries, hooks };
  }
  if (retries.length > MAX_RETRIES) warn?.('QwenWorkCN retry capacity exceeded; dropping oldest deferred turns');
  else if (retries.length) warn?.('QwenWorkCN native turns deferred for retry');
  state.retries = retries.slice(-MAX_RETRIES);
  state.claims = [...claims].slice(-MAX_CLAIMS).map(([key, owner]) => ({ key, owner }));
  state.excludedHookTurns = [...excludedTurns].slice(-MAX_CLAIMS);
  return { state, entries, hooks: hooks.filter(entry => !excludedTurns.has(hookTurnKey(entry))) };
}

async function readBindings(source: QwenWorkCNFlashSource, nativeIds: string[], hostIds: string[]): Promise<Map<string, Binding>> {
  // Both directions need the same candidates to detect ambiguous ownership.
  // Materialize only their keys. More than the limit already implies overflow
  // in the outer query, since each candidate matches its own native ID.
  const rows = await queryReadonly<BindingRow>(source.desktopDb, `
    WITH eligible AS (
      SELECT id, session_id, ext, json_extract(ext, '$.engineSessionBindingV1.nativeSessionId') AS native_id
      FROM sub_chats WHERE json_valid(ext)
        AND json_extract(ext, '$.engineSessionBindingV1.engineId') = 'opencode'
        AND json_type(ext, '$.engineSessionBindingV1.nativeSessionId') = 'text'
    ), candidates AS MATERIALIZED (
      SELECT session_id, native_id FROM eligible
      WHERE native_id IN (SELECT value FROM json_each(?)) OR session_id IN (SELECT value FROM json_each(?))
      LIMIT ${MAX_PENDING * 2 + 1}
    )
    SELECT id, session_id AS sessionId, ext FROM eligible
    WHERE session_id IN (SELECT session_id FROM candidates) OR native_id IN (SELECT native_id FROM candidates)
    LIMIT ?
  `, [JSON.stringify(nativeIds), JSON.stringify(hostIds), MAX_PENDING * 2 + 1]);
  const bindings = new Map<string, Binding>();
  const ambiguous = new Set<string>();
  if (rows.length > MAX_PENDING * 2) {
    if (nativeIds.length + hostIds.length === 1) return bindings;
    const mid = Math.ceil((nativeIds.length + hostIds.length) / 2);
    const splitHost = Math.max(0, mid - nativeIds.length);
    const left = await readBindings(source, nativeIds.slice(0, mid), hostIds.slice(0, splitHost));
    const right = await readBindings(source, nativeIds.slice(mid), hostIds.slice(splitHost));
    return new Map([...left, ...right]);
  }
  const hostOwners = new Map<string, string>();
  for (const row of rows) {
    const binding = object(object(JSON.parse(row.ext)).engineSessionBindingV1);
    const nativeId = text(binding.nativeSessionId);
    const namespace = text(binding.storageNamespace);
    const cwd = text(binding.workingDirectory);
    if (!nativeId || binding.engineId !== 'opencode' || binding.hostSessionId !== row.sessionId
      || binding.subChatId !== row.id || !path.isAbsolute(namespace)
      || path.normalize(namespace) !== source.flashDb || !path.isAbsolute(cwd)) continue;
    if (bindings.has(nativeId)) ambiguous.add(nativeId);
    const other = hostOwners.get(row.sessionId);
    if (other && other !== nativeId) {
      ambiguous.add(other);
      ambiguous.add(nativeId);
    }
    hostOwners.set(row.sessionId, nativeId);
    bindings.set(nativeId, { sessionId: row.sessionId, cwd });
  }
  const wantedNative = new Set(nativeIds);
  const wantedHosts = new Set(hostIds);
  for (const [id, binding] of bindings) {
    if (ambiguous.has(id) || (!wantedNative.has(id) && !wantedHosts.has(binding.sessionId))) bindings.delete(id);
  }
  return bindings;
}

async function readPromptOwners(db: string, sessionId: string, at: number, hash: string) {
  const rows = await queryReadonly<NativeUser>(db, `
    SELECT id, session_id AS sessionId, time_created AS created FROM message
    WHERE session_id = ? AND time_created BETWEEN ? AND ? AND json_valid(data)
      AND json_extract(data, '$.role') = 'user' ORDER BY time_created, id LIMIT 33
  `, [sessionId, at - PROMPT_TOLERANCE_MS, at + PROMPT_TOLERANCE_MS]);
  if (rows.length > 32) return undefined;
  const owners: NativeUser[] = [];
  let incomplete = false;
  for (const row of rows) {
    let parts: PartRow[];
    try {
      parts = await readParts(db, [row.id]);
    } catch (error) {
      if (!(error instanceof TurnLimitError)) throw error;
      incomplete = true;
      continue;
    }
    const prompt = parts.map(part => object(JSON.parse(part.data))).filter(part => part.type === 'text' && !part.synthetic)
      .map(part => text(part.text)).join('\n');
    const submitted = prompt.startsWith('<host_context>') ? prompt.replace(/^<host_context>[\s\S]*?<\/host_context>\s*/, '') : prompt;
    if (promptHash(prompt) === hash || promptHash(submitted) === hash) owners.push(row);
  }
  return { owners, incomplete };
}

async function readParts(db: string, ids: string[]): Promise<PartRow[]> {
  const [size] = await queryReadonly<{ count: number; bytes: number }>(db, `
    SELECT count(*) AS count, coalesce(sum(length(CAST(data AS BLOB))), 0) AS bytes
    FROM part WHERE message_id IN (SELECT value FROM json_each(?))
  `, [JSON.stringify(ids)]);
  if (!size || size.count > MAX_PARTS || size.bytes > MAX_BYTES) throw new TurnLimitError('QwenWorkCN native turn part limit exceeded');
  const rows = await queryReadonly<PartRow>(db, `
    SELECT id, message_id AS messageId, time_created AS created, time_updated AS updated,
      CASE WHEN length(CAST(data AS BLOB)) <= ? THEN data ELSE NULL END AS data
    FROM part WHERE message_id IN (SELECT value FROM json_each(?))
    ORDER BY time_created, id LIMIT ?
  `, [MAX_BYTES, JSON.stringify(ids), MAX_PARTS + 1]);
  if (rows.length > MAX_PARTS || rows.some(row => !row.data)
    || rows.reduce((size, row) => size + Buffer.byteLength(row.data), 0) > MAX_BYTES) {
    throw new TurnLimitError('QwenWorkCN native turn part limit exceeded');
  }
  return rows;
}

async function readTurn(db: string, user: NativeUser, binding: Binding): Promise<{ entries: AgentActivityEntry[]; completed: number } | null> {
  const rows = await queryReadonly<NativeRow>(db, `
    SELECT id, session_id AS sessionId, time_created AS created, time_updated AS updated,
      CASE WHEN length(CAST(data AS BLOB)) <= ? THEN data ELSE NULL END AS data
    FROM message WHERE session_id = ? AND json_valid(data)
      AND (id = ? OR (json_extract(data, '$.role') = 'assistant' AND json_extract(data, '$.parentID') = ?))
    ORDER BY time_created, id LIMIT ?
  `, [MAX_BYTES, user.sessionId, user.id, user.id, MAX_MESSAGES + 1]);
  if (rows.length > MAX_MESSAGES || rows.some(row => !row.data)
    || rows.reduce((bytes, row) => bytes + Buffer.byteLength(row.data), 0) > MAX_BYTES) throw new TurnLimitError('QwenWorkCN native turn message limit exceeded');
  const assistants = rows.filter(row => object(JSON.parse(row.data)).role === 'assistant');
  const last = assistants.at(-1);
  if (!last) return null;
  const lastData = object(JSON.parse(last.data));
  const completed = number(object(lastData.time).completed);
  if (!completed || (!lastData.error && (!lastData.finish || lastData.finish === 'tool-calls'))) return null;
  const parts = await readParts(db, rows.map(row => row.id));
  const decoded = parts.map(row => ({ ...row, value: object(JSON.parse(row.data)) }));
  if (decoded.some(part => part.value.type === 'tool' && !['completed', 'error'].includes(text(object(part.value.state).status)))) return null;
  const partsByMessage = groupById(decoded, part => part.messageId);
  const userParts = (partsByMessage.get(user.id) ?? []).filter(part => !part.value.synthetic);
  const input = userParts.filter(part => part.value.type === 'text').map(part => ({ type: 'text', content: text(part.value.text) }));
  if (!input.length) return null;
  const base = {
    'gen_ai.agent.type': ClientType.QwenWorkCN,
    'gen_ai.session.id': binding.sessionId,
    'gen_ai.turn.id': user.id,
    'agent.qwenworkcn.cwd': binding.cwd,
    'workspace.path': binding.cwd,
    'agent.qwenworkcn.source': 'flash-native',
    'agent.source': 'qwen-work-cn-native',
  };
  const create = (kind: string, timestamp: number, fields: Partial<AgentActivityEntry>): AgentActivityEntry => buildAgentActivityEntry({
    ...base, timestamp, ...fields,
    'event.id': digest([user.sessionId, user.id, kind]),
  });
  const entries: AgentActivityEntry[] = [create('prompt', user.created, {
    'event.name': 'other', 'event.kind': 'user_prompt',
    'gen_ai.input.messages_delta': [{ role: 'user', parts: input }],
  })];
  let delta: JsonValue = [{ role: 'user', parts: input }];
  for (const assistant of assistants) {
    const data = object(JSON.parse(assistant.data));
    const ownParts = partsByMessage.get(assistant.id) ?? [];
    const groups: typeof ownParts[] = [];
    let group: typeof ownParts = [];
    for (const part of ownParts) {
      group.push(part);
      if (part.value.type === 'step-finish') {
        groups.push(group);
        group = [];
      }
    }
    if (group.length && data.error) groups.push(group);
    if (!groups.length && data.error) groups.push([]);
    if (!groups.length || (group.length && !data.error)) return null;
    for (const [index, call] of groups.entries()) {
      const finish = call.find(part => part.value.type === 'step-finish');
      const start = index === 0 ? number(object(data.time).created) || assistant.created : call[0]!.created;
      const end = index === groups.length - 1 ? number(object(data.time).completed) || finish?.updated : finish?.updated;
      if (!end || end < start) return null;
      const stepId = `${assistant.id}:${index + 1}`;
      const common = {
        'gen_ai.step.id': stepId,
        'gen_ai.request.id': `${stepId}:request`,
        'gen_ai.request.model': text(data.modelID) || undefined,
        'gen_ai.provider.name': text(data.providerID) || undefined,
      };
      entries.push(create(`${stepId}:request`, start, { ...common, 'event.name': 'llm.request', 'gen_ai.input.messages_delta': delta }));
      const output: JsonValue[] = [];
      const results: JsonValue[] = [];
      for (const part of call) {
        const value = part.value;
        if (value.type === 'text' || value.type === 'reasoning') output.push({ type: value.type === 'text' ? 'text' : 'reasoning', content: text(value.text) });
        if (value.type !== 'tool') continue;
        const tool = object(value.state);
        const toolTime = object(tool.time);
        const callId = text(value.callID);
        const toolName = text(value.tool);
        const toolStart = number(toolTime.start);
        const toolEnd = number(toolTime.end);
        if (!callId || !toolName || !toolStart || !toolEnd || toolEnd < toolStart) return null;
        const args = json(tool.input);
        const result = tool.status === 'error' ? json(tool.error) : json(tool.output);
        output.push({ type: 'tool_call', id: callId, name: toolName, arguments: args ?? {} });
        const toolCommon = { ...common, 'gen_ai.tool.call.id': callId, 'gen_ai.tool.call.exec.id': callId, 'gen_ai.tool.name': toolName };
        entries.push(create(`${stepId}:call:${callId}`, toolStart, { ...toolCommon, 'event.name': 'tool.call', 'gen_ai.tool.call.arguments': args }));
        entries.push(create(`${stepId}:result:${callId}`, toolEnd, {
          ...toolCommon, 'event.name': 'tool.result', 'gen_ai.tool.call.result': result,
          'tool.result.status': tool.status === 'error' ? 'failure' : 'success',
          'gen_ai.tool.call.duration': (toolEnd - toolStart) / 1000,
          'error.message': tool.status === 'error' ? text(tool.error) || undefined : undefined,
        }));
        results.push({ type: 'tool_call_response', id: callId, response: result ?? null });
      }
      const response = create(`${stepId}:response`, end, {
        ...common, 'event.name': 'llm.response', 'gen_ai.response.id': stepId,
        'gen_ai.response.finish_reasons': [(text(finish?.value.reason) || text(data.finish) || 'error').replace('tool-calls', 'tool_calls')],
        'gen_ai.output.messages': output.length ? [{ role: 'assistant', parts: output }] : undefined,
        ...(data.error ? { 'error.type': text(object(data.error).name) || 'Error', 'error.message': text(object(object(data.error).data).message) || undefined } : {}),
      });
      applyUsage(response, object(finish?.value.tokens));
      entries.push(response);
      delta = results.length ? [{ role: 'assistant', parts: output.filter(part => object(part).type === 'tool_call') }, { role: 'tool', parts: results }] : [];
    }
  }
  return { entries, completed };
}

function applyUsage(entry: AgentActivityEntry, tokens: Record<string, unknown>): void {
  const values = [tokens.input, tokens.output, tokens.reasoning, object(tokens.cache).read, object(tokens.cache).write];
  if (!values.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return;
  const [uncached, textOutput, reasoning, read, write] = values as number[];
  const input = uncached! + read! + write!;
  const output = textOutput! + reasoning!;
  if (!Number.isSafeInteger(input + output) || input + output === 0) return;
  entry['gen_ai.usage.input_tokens'] = input;
  entry['gen_ai.usage.output_tokens'] = output;
  entry['gen_ai.usage.total_tokens'] = input + output;
  if (read) entry['gen_ai.usage.cache_read.input_tokens'] = read;
  if (write) entry['gen_ai.usage.cache_creation.input_tokens'] = write;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function number(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0; }
function json(value: unknown): JsonValue | undefined {
  if (typeof value === 'string' && /^\s*[\[{]/.test(value)) {
    try { return JSON.parse(value) as JsonValue; } catch { return value; }
  }
  return value as JsonValue | undefined;
}
function turnKey(sessionId: string, turnId: string): string { return digest([sessionId, turnId]); }
function digest(values: string[]): string { return createHash('sha256').update(JSON.stringify(values)).digest('hex'); }
