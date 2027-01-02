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
  resume?: { child: string; address: string };
  activation?: { address: string; child?: string; run?: string };
  audit: AgentActivityEntry;
}

interface Dispatch {
  child: string;
  turn: string;
  trace: string;
  call: string;
  span: string;
  invocation: string;
  address: string;
  run?: string;
  settlement?: 'received' | 'superseded';
}

function validDispatch(value: unknown): value is Dispatch {
  const d = object(value);
  return identifier(d.address) && (d.run === undefined || identifier(d.run))
    && identifier(d.child) && identifier(d.turn) && identifier(d.call)
    && identifier(d.span) && /^[0-9a-f]{16}$/.test(d.span)
    && identifier(d.trace) && /^[0-9a-f]{32}$/.test(d.trace) && identifier(d.invocation);
}

interface Incoming {
  run?: string;
  turn?: string;
  link?: Dispatch | null;
  relay?: boolean;
}

interface Checkpoint {
  parent?: string;
  depth?: number;
  incoming?: Incoming;
  dispatches?: Dispatch[];
}

/** Per-session evidence. Active calls/catalog entries are rebuilt by the
 * input's turn replay. Only identifiers needed across turns are checkpointed. */
export class DshDelegations {
  private readonly calls = new Map<string, PendingCall | null>();
  private readonly catalog = new Map<string, string | null>();
  private readonly starts = new Map<string, string | null>();
  // Multiple runs can finish in one poll. Keep older evidence until the cross-file join.
  readonly priorTurns = new Map<string, Incoming>();
  readonly evicted: Dispatch[] = [];
  readonly state: Checkpoint;

  constructor(saved?: unknown) {
    const checkpoint = object(saved);
    this.state = structuredClone(checkpoint);
    const dispatches = checkpoint.dispatches;
    if (!Array.isArray(dispatches) || dispatches.length > LIMIT || !dispatches.every(validDispatch)) {
      delete this.state.dispatches;
    }
    const incoming = this.state.incoming;
    if (incoming?.link && !validDispatch(incoming.link)) incoming.link = null;
  }

  observe(
    record: Record<string, unknown>, state: DshEventAggregatorState, entries: AgentActivityEntry[], replay: boolean,
  ): void {
    const { type, sid } = record;
    if (!identifier(sid)) return;
    const data = object(record.data);
    const saved = this.state;
    if (type === 'session/created' && identifier(record.parentSession) && record.parentSession !== sid) {
      saved.parent = record.parentSession;
      const depth = record.delegationDepth;
      if (typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0) saved.depth = depth;
    }
    if (type === 'subagent/descriptor' && data.version === 3 && data.provider === 'spawn') {
      saved.incoming ??= {};
    }
    if (type === 'subagent/start' && identifier(data.runId) && identifier(data.childId)) {
      if (data.parentSessionId === sid) {
        const child = data.childId;
        // Notices identify the child only. A later run makes an unreceived
        // result ambiguous, so it must never settle the earlier dispatch.
        const open = saved.dispatches?.find(d => d.child === child && !d.settlement);
        if (!replay && open && open.run !== data.runId) open.settlement = 'superseded';
        if (!this.calls.size) return;
        if (this.starts.size < LIMIT || this.starts.has(child)) {
          this.starts.set(child, this.starts.has(child) ? null : data.runId);
        }
      } else if (sid === data.childId && saved.parent && saved.parent === data.parentSessionId) {
        const previous = saved.incoming;
        if (previous?.turn) this.priorTurns.set(previous.turn, previous);
        saved.incoming = { run: data.runId };
      }
      return;
    }
    if (type === 'turn/start') {
      this.clearStep();
      if (saved.incoming && state.currentTurn !== undefined) saved.incoming.turn ??= `${sid}:${state.currentTurn}`;
      return;
    }
    if (type === 'subagent/catalog' && data.version === 3 && identifier(data.name) && identifier(data.childId)) {
      if (this.catalog.size >= LIMIT && !this.catalog.has(data.name)) return;
      const prior = this.catalog.get(data.name);
      this.catalog.set(data.name, prior === undefined || prior === data.childId ? data.childId : null);
      return;
    }
    const tool = entries[0];
    const name = tool?.['gen_ai.tool.name'];
    if (type === 'tool/call' && (name === 'subagent' || name === 'send_message') && identifier(data.callId)
      && tool['gen_ai.turn.id'] && tool['gen_ai.step.id']) {
      const call = data.callId;
      if (this.calls.has(call)) {
        this.calls.set(call, null);
        return;
      }
      if (this.calls.size >= LIMIT) return;
      let resume: PendingCall['resume'];
      if (name === 'send_message') {
        const target = object(tool['gen_ai.tool.call.arguments']).agent;
        const prior = saved.dispatches?.filter(d => d.address === target).at(-1);
        if (prior?.settlement !== 'received' || this.starts.has(prior.child)) return;
        resume = { child: prior.child, address: prior.address };
      }
      const span = hash('dsh-tool', tool['gen_ai.step.id'], call).slice(0, 16);
      tool.span_id = span;
      const audit = { ...tool };
      delete audit['gen_ai.tool.call.arguments'];
      this.calls.set(call, { step: tool['gen_ai.step.id'], span, audit, resume });
      return;
    }
    if (type === 'tool/result' && this.calls.size) {
      const message = object(data.message);
      const meta = object(data.meta);
      const source = object(message.source);
      if (!identifier(source.callId)) return;
      const call = this.calls.get(source.callId);
      if (!call) return;
      if (name !== call.audit['gen_ai.tool.name'] || call.step !== tool['gen_ai.step.id']) {
        this.calls.set(source.callId, null);
        return;
      }
      tool.span_id = call.span;
      if (message.isError !== false || message.toolCallId !== source.callId || source.kind !== 'tool' || call.activation) {
        this.calls.set(source.callId, null);
        return;
      }
      if (call.resume) {
        // Only the send that woke the child owns this start. Another send in
        // the same step can steer the now running child.
        const run = this.starts.get(call.resume.child);
        if (run) call.activation = { ...call.resume, run };
        this.starts.delete(call.resume.child);
        return;
      }
      // DSH v3 names are unique within the issuing catalog. Nested activations
      // return a full address, e.g. "alpha/gamma" for the local name "gamma".
      if (meta.kind !== 'activation' || !identifier(meta.name)
        || !meta.name.split('/').every(part => /^[a-z][a-z0-9-]{0,31}$/.test(part))) {
        this.calls.set(source.callId, null);
        return;
      }
      call.activation = { address: meta.name };
      return;
    }
    if (type === 'step/end' || type === 'step/start' || type === 'turn/end') {
      if (!replay && this.calls.size) this.settle(entries);
      this.clearStep();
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
    if (source.kind === 'agent-message' && source.form === 'relay' && saved.incoming?.turn === `${sid}:${state.currentTurn}`
      && saved.parent === source.senderSessionId) saved.incoming.relay = true;
    if (replay || source.kind !== 'subagent-settled' || source.form !== 'notice') return;
    const work = saved.dispatches?.find(d => d.child === source.senderSessionId && !d.settlement);
    if (!work) return;
    const ctx = recordContext(record, ClientType.Dsh, state);
    if (!ctx) return;
    work.settlement = 'received';
    entries.push(ctx.buildEntry({
      'event.name': 'gen_ai.agent.result', 'event.id': hash('dsh-result', work.invocation),
      'gen_ai.agent.id': sid, 'gen_ai.agent.peer.id': work.child,
      'gen_ai.agent.invocation.id': work.invocation,
      ...(!saved.parent ? { 'agent.pilot.parent.turn.id': work.turn } : {}),
    }));
  }

  private clearStep(): void {
    this.calls.clear();
    this.catalog.clear();
    this.starts.clear();
  }

  // Resolve the entire parallel batch at once. The first successful activation
  // is insufficient if another call also claims that child.
  private settle(entries: AgentActivityEntry[]): void {
    const candidates = new Map<string, Dispatch | null>();
    for (const [call, pending] of this.calls) {
      if (!pending?.activation) continue;
      const { address } = pending.activation;
      const child = pending.activation.child ?? this.catalog.get(address.slice(address.lastIndexOf('/') + 1));
      const { audit, span } = pending;
      const turn = audit['gen_ai.turn.id'];
      const trace = audit.trace_id;
      if (!child || child === audit['gen_ai.session.id'] || !trace || !turn) continue;
      const run = pending.activation.run ?? this.starts.get(child);
      if (run === null) continue;
      candidates.set(child, candidates.has(child) ? null
        : { child, address, run, turn, trace, call, span, invocation: hash('dsh-invoke', span, child) });
    }
    for (const work of candidates.values()) {
      if (!work) continue;
      const dispatches = this.state.dispatches ??= [];
      if (dispatches.some(d => d.invocation === work.invocation || (d.child === work.child && !d.settlement))) continue;
      if (dispatches.length >= LIMIT) {
        // Keep each child's latest dispatch for send_message while older runs can be evicted.
        const latest = new Map<string, Dispatch>();
        for (const d of dispatches) latest.set(d.child, d);
        latest.set(work.child, work);
        let index = dispatches.findIndex(d => d.settlement && latest.get(d.child) !== d);
        if (index < 0) index = dispatches.findIndex(d => d.settlement);
        if (index < 0) continue;
        this.evicted.push(...dispatches.splice(index, 1));
      }
      dispatches.push(work);
      const { audit } = this.calls.get(work.call)!;
      entries.push({
        ...audit, 'event.name': 'gen_ai.agent.invoke', 'event.id': hash('dsh-invoke', work.invocation),
        'gen_ai.agent.peer.id': work.child, 'gen_ai.agent.invocation.id': work.invocation,
      });
    }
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
  const sessions = new Map<string, { file: string; delegations: DshDelegations } | undefined>();
  for (const [file, { boundSessionId: sid, delegations }] of files) {
    if (sid) sessions.set(sid, sessions.has(sid) ? undefined : { file, delegations });
  }
  const changed = new Set<string>();
  function resolve(sid: string, turn: string): Dispatch | null {
    const session = sessions.get(sid);
    if (!session) return null;
    const { delegations, file } = session;
    const { state } = delegations;
    const incoming = state.incoming?.turn === turn ? state.incoming : delegations.priorTurns.get(turn);
    if (!state.parent || !incoming) return null;
    if (incoming.link !== undefined) return incoming.link;
    // Freeze even an independent decision on first emission. Later proof must
    // never split one child turn across different traces after a poll/restart.
    const parent = state.parent;
    const seen = new Set([sid]);
    let ancestor: string | undefined = parent;
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      ancestor = sessions.get(ancestor)?.delegations.state.parent;
    }
    const issuer = sessions.get(parent)?.delegations;
    const matches = (d: Dispatch) => d.child === sid && d.run === incoming.run;
    const work = !ancestor && incoming.relay && issuer
      && (issuer.state.dispatches?.find(matches) ?? issuer.evicted.find(matches));
    incoming.link = work ? { ...work, trace: resolve(parent, work.turn)?.trace ?? work.trace } : null;
    if (incoming === state.incoming) changed.add(file);
    return incoming.link;
  }
  for (const entry of entries) {
    const sid = entry['gen_ai.session.id'];
    const turn = entry['gen_ai.turn.id'];
    const current = sessions.get(sid);
    if (!current || !turn) continue;
    const issuer = current.delegations;
    const session = issuer.state;
    if (session.dispatches || session.parent) entry['gen_ai.agent.id'] = sid;
    if (entry.span_id && (entry['event.name'] === 'tool.call' || entry['event.name'] === 'tool.result')) {
      const matches = (d: Dispatch) => d.span === entry.span_id && d.turn === turn;
      const work = session.dispatches?.find(matches) ?? issuer.evicted.find(matches);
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
    // A grandchild can arrive after this session has moved on to a new run.
    if (entry['event.name'] === 'gen_ai.agent.invoke') {
      const child = session.dispatches?.find(d => d.invocation === entry['gen_ai.agent.invocation.id']);
      if (child) {
        child.trace = work.trace;
        changed.add(current.file);
      }
    }
    entry.trace_id = work.trace;
    entry.parent_span_id = work.span;
    entry['gen_ai.agent.scope'] = 'subagent';
    entry['gen_ai.agent.parent.invocation.id'] = work.invocation;
    entry['gen_ai.subagent.parent_tool_call.id'] = work.call;
    entry['agent.pilot.parent.turn.id'] = work.turn;
  }
  for (const [file, { delegations }] of files) {
    if (changed.has(file)) persist(file, delegations.state);
    delegations.priorTurns.clear();
    delegations.evicted.length = 0;
  }
}
