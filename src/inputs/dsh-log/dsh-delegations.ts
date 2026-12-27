// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { ClientType, type AgentActivityEntry } from '../../types/index.js';
import { recordContext, type DshEventAggregatorState } from '../dsh/dsh-event-transform.js';

const LIMIT = 1_024;
const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512;
const object = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

interface PendingCall {
  step: string;
  span: string;
  activation?: string;
  audit: AgentActivityEntry;
}

interface Dispatch {
  child: string;
  turn: string;
  trace: string;
  call: string;
  span: string;
  invocation: string;
  received?: boolean;
}

function validDispatch(value: unknown): value is Dispatch {
  const d = object(value);
  return identifier(d.child) && identifier(d.turn) && identifier(d.call)
    && identifier(d.span) && /^[0-9a-f]{16}$/.test(d.span)
    && identifier(d.trace) && /^[0-9a-f]{32}$/.test(d.trace) && identifier(d.invocation);
}

interface Checkpoint {
  parent?: string;
  depth?: number;
  descriptor?: boolean;
  firstTurn?: string;
  link?: Dispatch | null;
  relay?: boolean;
  dispatches?: Dispatch[];
}

/** Per-session evidence. Active calls/catalog entries are rebuilt by the
 * input's turn replay. Only identifiers needed across turns are checkpointed. */
export class DshDelegations {
  private readonly calls = new Map<string, PendingCall | null>();
  private readonly catalog = new Map<string, string | null>();
  readonly state: Checkpoint;

  constructor(saved?: unknown) {
    const checkpoint = object(saved);
    this.state = structuredClone(checkpoint);
    const dispatches = checkpoint.dispatches;
    if (!Array.isArray(dispatches) || dispatches.length > LIMIT || !dispatches.every(validDispatch)) {
      delete this.state.dispatches;
    }
    if (this.state.link && !validDispatch(this.state.link)) this.state.link = null;
  }

  observe(record: Record<string, unknown>, state: DshEventAggregatorState, entries: AgentActivityEntry[]): void {
    const { type, sid } = record;
    if (!identifier(sid)) return;
    const data = object(record.data);
    const saved = this.state;
    if (type === 'session/created' && identifier(record.parentSession) && record.parentSession !== sid) {
      saved.parent = record.parentSession;
      const depth = record.delegationDepth;
      if (typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0) saved.depth = depth;
    }
    // The same session header and relay recur on resume. Only an initial
    // spawn descriptor establishes which turn belongs to the activation.
    if (type === 'subagent/descriptor' && data.version === 3 && data.provider === 'spawn') saved.descriptor = true;
    if (type === 'turn/start') {
      this.calls.clear();
      this.catalog.clear();
      if (saved.parent && saved.descriptor && state.currentTurn !== undefined) saved.firstTurn ??= `${sid}:${state.currentTurn}`;
      return;
    }
    if (type === 'subagent/catalog' && data.version === 3 && identifier(data.name) && identifier(data.childId)) {
      if (this.catalog.size >= LIMIT && !this.catalog.has(data.name)) return;
      const prior = this.catalog.get(data.name);
      this.catalog.set(data.name, prior === undefined || prior === data.childId ? data.childId : null);
      return;
    }
    const tool = entries[0];
    if (type === 'tool/call' && tool?.['gen_ai.tool.name'] === 'subagent' && identifier(data.callId)
      && tool['gen_ai.turn.id'] && tool['gen_ai.step.id']) {
      const call = data.callId;
      if (this.calls.has(call)) {
        this.calls.set(call, null);
        return;
      }
      if (this.calls.size >= LIMIT) return;
      const span = hash('dsh-tool', tool['gen_ai.step.id'], call).slice(0, 16);
      tool.span_id = span;
      const audit = { ...tool };
      delete audit['gen_ai.tool.call.arguments'];
      this.calls.set(call, { step: tool['gen_ai.step.id'], span, audit });
      return;
    }
    if (type === 'tool/result' && this.calls.size) {
      const message = object(data.message);
      const meta = object(data.meta);
      const source = object(message.source);
      if (!identifier(source.callId)) return;
      const call = this.calls.get(source.callId);
      if (!call) return;
      if (tool?.['gen_ai.tool.name'] !== 'subagent' || call.step !== tool['gen_ai.step.id']) {
        this.calls.set(source.callId, null);
        return;
      }
      tool.span_id = call.span;
      // DSH v3 names are unique within the issuing catalog. Nested activations
      // return a full address, e.g. "alpha/gamma" for the local name "gamma".
      const address = identifier(meta.name) ? meta.name.split('/') : [];
      if (message.isError !== false || message.toolCallId !== source.callId || source.kind !== 'tool'
        || meta.kind !== 'activation' || !address.length || call.activation
        || !address.every(part => /^[a-z][a-z0-9-]{0,31}$/.test(part))) {
        this.calls.set(source.callId, null);
        return;
      }
      call.activation = address.at(-1);
      return;
    }
    if (this.calls.size && (type === 'step/end' || type === 'step/start' || type === 'turn/end')) {
      this.settle(entries);
    }
    if (type === 'turn/end' && saved.parent) {
      const ctx = recordContext(record, ClientType.Dsh, state);
      if (!ctx || ctx.turn === undefined) return;
      const reason = object(data.reason).kind;
      let end = entries.find(entry => entry['gen_ai.turn.end']);
      if (!end) {
        end = ctx.buildEntry({
          'event.name': 'other', 'event.id': hash('dsh-end', sid, String(ctx.turn)), 'gen_ai.turn.end': true,
        });
        entries.push(end);
      }
      if (reason === 'aborted' || reason === 'error') {
        if (reason === 'aborted' || !end['error.type']) end['error.type'] = `dsh.${reason}`;
        end['gen_ai.response.finish_reasons'] = [reason === 'aborted' ? 'cancelled' : 'error'];
      }
      return;
    }
    if (type !== 'user/message' || state.currentTurn === undefined) return;
    const source = object(data.source);
    if (source.kind === 'agent-message' && source.form === 'relay' && saved.firstTurn === `${sid}:${state.currentTurn}`
      && saved.parent === source.senderSessionId) saved.relay = true;
    if (source.kind !== 'subagent-settled' || source.form !== 'notice') return;
    const work = saved.dispatches?.find(d => d.child === source.senderSessionId && !d.received);
    if (!work) return;
    const ctx = recordContext(record, ClientType.Dsh, state);
    if (!ctx) return;
    work.received = true;
    entries.push(ctx.buildEntry({
      'event.name': 'gen_ai.agent.result', 'event.id': hash('dsh-result', work.invocation),
      'gen_ai.agent.id': sid, 'gen_ai.agent.peer.id': work.child,
      'gen_ai.agent.invocation.id': work.invocation,
      ...(!saved.parent ? { 'agent.pilot.parent.turn.id': work.turn } : {}),
    }));
  }

  // Resolve the entire parallel batch at once. The first successful activation
  // is insufficient if another call also claims that child.
  private settle(entries: AgentActivityEntry[]): void {
    const candidates = new Map<string, Dispatch | null>();
    for (const [call, pending] of this.calls) {
      if (!pending?.activation) continue;
      const child = this.catalog.get(pending.activation);
      const { audit, span } = pending;
      const turn = audit['gen_ai.turn.id'];
      const trace = audit.trace_id;
      if (!child || child === audit['gen_ai.session.id'] || !trace || !turn) continue;
      candidates.set(child, candidates.has(child) ? null
        : { child, turn, trace, call, span, invocation: hash('dsh-invoke', span, child) });
    }
    for (const work of candidates.values()) {
      if (!work) continue;
      const dispatches = this.state.dispatches ??= [];
      if (dispatches.length >= LIMIT || dispatches.some(d => d.child === work.child)) continue;
      dispatches.push(work);
      const { audit } = this.calls.get(work.call)!;
      entries.push({
        ...audit, 'event.name': 'gen_ai.agent.invoke', 'event.id': hash('dsh-invoke', work.invocation),
        'gen_ai.agent.peer.id': work.child, 'gen_ai.agent.invocation.id': work.invocation,
      });
    }
    this.calls.clear();
    this.catalog.clear();
  }
}

/** Join after scanning all files. File ordering and child completion order
 * carry no dispatch information. A nested child inherits the root trace but
 * always points at the immediate parent's own reserved TOOL span. */
export function linkDshDelegations(
  entries: AgentActivityEntry[],
  files: Map<string, { boundSessionId?: string; delegations: DshDelegations }>,
  persist: (file: string, state: Checkpoint) => void,
): void {
  if (!entries.length) return;
  const sessions = new Map<string, { file: string; state: Checkpoint } | undefined>();
  for (const [file, { boundSessionId: sid, delegations }] of files) {
    if (sid) sessions.set(sid, sessions.has(sid) ? undefined : { file, state: delegations.state });
  }
  function resolve(sid: string, turn: string): Dispatch | null {
    const session = sessions.get(sid);
    if (!session?.state.parent || session.state.firstTurn !== turn) return null;
    const { state, file } = session;
    if (state.link !== undefined) return state.link;
    // Freeze even an independent decision on first emission. Later proof must
    // never split one child turn across different traces after a poll/restart.
    const parent = session.state.parent;
    const seen = new Set([sid]);
    let ancestor: string | undefined = parent;
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      ancestor = sessions.get(ancestor)?.state.parent;
    }
    const work = !ancestor && state.relay && sessions.get(parent)?.state.dispatches?.find(d => d.child === sid);
    state.link = work ? { ...work, trace: resolve(parent, work.turn)?.trace ?? work.trace } : null;
    persist(file, state);
    return state.link;
  }
  for (const entry of entries) {
    const sid = entry['gen_ai.session.id'];
    const turn = entry['gen_ai.turn.id'];
    const session = sessions.get(sid)?.state;
    if (!session || !turn) continue;
    if (session.dispatches || session.parent) entry['gen_ai.agent.id'] = sid;
    if (entry.span_id && (entry['event.name'] === 'tool.call' || entry['event.name'] === 'tool.result')) {
      const work = session.dispatches?.find(d => d.span === entry.span_id && d.turn === turn);
      if (work) {
        entry['gen_ai.agent.invocation.id'] = work.invocation;
        entry['gen_ai.agent.peer.id'] = work.child;
      }
    }
    if (!session.parent) continue;
    entry['gen_ai.agent.parent.id'] = session.parent;
    if (session.depth) entry['gen_ai.agent.depth'] = session.depth;
    const work = resolve(sid, turn);
    if (!work) continue;
    entry.trace_id = work.trace;
    entry.parent_span_id = work.span;
    entry['gen_ai.agent.scope'] = 'subagent';
    entry['gen_ai.agent.parent.invocation.id'] = work.invocation;
    entry['gen_ai.subagent.parent_tool_call.id'] = work.call;
    entry['agent.pilot.parent.turn.id'] = work.turn;
  }
}
