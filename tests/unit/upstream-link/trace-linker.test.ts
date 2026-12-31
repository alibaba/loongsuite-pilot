import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CorrelationStore } from '../../../src/core/upstream-link/correlation-store.js';
import { TraceLinker } from '../../../src/core/upstream-link/trace-linker.js';
import { contentHash } from '../../../src/utils/content-hash.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const SID = 'ses_x';
const UP_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const UP_SPAN = '00f067aa0ba902b7';
const TP = `00-${UP_TRACE}-${UP_SPAN}-01`;
const SESS_TRACE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SESS_SPAN = 'bbbbbbbbbbbbbbbb';
const TP_SESS = `00-${SESS_TRACE}-${SESS_SPAN}-01`;

function otherEvent(turnId: string, text: string, trace = 'localrandomtraceid0000000000000a'): AgentActivityEntry {
  return {
    'event.name': 'other',
    'gen_ai.session.id': SID,
    'gen_ai.turn.id': turnId,
    trace_id: trace,
    span_id: 'aaaaaaaaaaaaaaaa',
    'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: text }] }],
  } as unknown as AgentActivityEntry;
}
function llmEvent(turnId: string, trace = 'localrandomtraceid0000000000000a'): AgentActivityEntry {
  return {
    'event.name': 'llm.request',
    'gen_ai.session.id': SID,
    'gen_ai.turn.id': turnId,
    trace_id: trace,
    span_id: 'cccccccccccccccc',
    parent_span_id: 'dddddddddddddddd',
  } as unknown as AgentActivityEntry;
}

describe('TraceLinker', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-tl-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeTurn(text: string, traceparent: string): void {
    fs.appendFileSync(
      path.join(dir, `${SID}.jsonl`),
      JSON.stringify({ type: 'turn', sessionId: SID, contentHash: contentHash(text), contentPrefix: text.slice(0, 128), traceparent }) + '\n',
    );
  }
  function writeSession(traceparent: string): void {
    fs.appendFileSync(
      path.join(dir, `${SID}.jsonl`),
      JSON.stringify({ type: 'session', sessionId: SID, traceparent }) + '\n',
    );
  }
  const linker = () => new TraceLinker(new CorrelationStore(dir), { retries: 0 });

  it('skips trace-context IO for unlinked Hermes turns and isolates cold lookups from OpenCode', async () => {
    const native = '1'.repeat(32);
    const store = new CorrelationStore(dir);
    store.rememberTraceContext('opencode', native, TP);
    const read = vi.spyOn(store, 'readTraceContext');
    const exists = vi.spyOn(store, 'hasSession');
    const hermes = { 'gen_ai.agent.type': 'hermes', 'agent.hermes.collection': 'realtime-v1' };
    const input = { ...otherEvent('turn', 'hello', native), ...hermes, 'agent.hermes.hook': 'turn_start' };
    const late = { ...llmEvent('turn', native), ...hermes,
      'hermes.auxiliary_task': 'title_generation', 'gen_ai.response.id': 'title:r' };
    await new TraceLinker(store).stamp([input, late]);
    expect(exists).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    await new TraceLinker(store).stamp([late]);
    expect(read).toHaveBeenCalledWith('hermes', native);
    expect(late.trace_id).toBe(native);
  });

  it('keeps a delegated OpenCode TOOL parent when the root is mapped upstream, including on restart', async () => {
    writeSession(TP_SESS);
    const native = '1'.repeat(32);
    const tool = 'c'.repeat(16);
    const root = () => ({ ...otherEvent('opencode-root', 'delegate', native), 'gen_ai.agent.type': 'opencode' });
    const child = () => ({
      ...otherEvent('opencode-child', 'work', native),
      'gen_ai.session.id': 'ses_child',
      'gen_ai.agent.type': 'opencode',
      'gen_ai.agent.scope': 'subagent',
      parent_span_id: tool,
    });
    const before = child();
    const parent = root();
    await linker().stamp([before, parent]); // Input-first resolution, irrespective of batch order.
    expect(parent).toMatchObject({ trace_id: SESS_TRACE, parent_span_id: SESS_SPAN });
    expect(before).toMatchObject({ trace_id: SESS_TRACE, parent_span_id: tool, 'gen_ai.session.id': 'ses_child' });

    const restarted = linker();
    const after = child();
    await restarted.stamp([after]);
    expect(after).toMatchObject({ trace_id: SESS_TRACE, parent_span_id: tool });
    const replay = root();
    await restarted.stamp([replay]);
    expect(replay).toMatchObject({ trace_id: SESS_TRACE, parent_span_id: SESS_SPAN });

    const independent = { ...root(), 'gen_ai.turn.id': 'later', trace_id: '2'.repeat(32) };
    await restarted.stamp([independent]);
    expect(independent.trace_id).toBe('2'.repeat(32));
  });

  it('leaves a pre-publication miss retryable when the record arrives later', async () => {
    const store = new CorrelationStore(dir);
    const tl = new TraceLinker(store, { retries: 0 });
    const hasSession = vi.spyOn(store, 'hasSession');
    await tl.stamp([otherEvent('late', 'late input')], { cacheMisses: false });
    expect(hasSession).toHaveBeenCalledTimes(1);
    writeTurn('late input', TP);
    const final = otherEvent('late', 'late input');
    await tl.stamp([final]);
    expect(final.trace_id).toBe(UP_TRACE);
    expect(final.parent_span_id).toBe(UP_SPAN);
  });

  it('allows an explicit pre-publication retry to replace an earlier cached miss', async () => {
    const tl = linker();
    await tl.stamp([otherEvent('retry', 'retry input')]);
    writeTurn('retry input', TP);
    const probe = otherEvent('retry', 'retry input');
    await tl.stamp([probe], { cacheMisses: false });
    expect(probe.trace_id).toBe(UP_TRACE);
    const llm = llmEvent('retry');
    await tl.stamp([llm]);
    expect(llm.trace_id).toBe(UP_TRACE);
  });

  it('stamps trace_id on all events and parent_span_id on the other event', async () => {
    writeTurn('do X', TP);
    const other = otherEvent('t1', 'do X');
    const llm = llmEvent('t1');
    await linker().stamp([other, llm]);
    expect(other.trace_id).toBe(UP_TRACE);
    expect(other.parent_span_id).toBe(UP_SPAN);
    expect(llm.trace_id).toBe(UP_TRACE);
    expect(llm.parent_span_id).toBe('dddddddddddddddd'); // intra-turn parent unchanged
    expect(other['gen_ai.turn.id']).toBe('t1'); // turn.id preserved
  });

  it('cross-batch: llm arriving in a later batch reuses cached turn context', async () => {
    writeTurn('do X', TP);
    const tl = linker();
    const other = otherEvent('t1', 'do X');
    await tl.stamp([other]); // batch 1
    const llm = llmEvent('t1');
    await tl.stamp([llm]); // batch 2
    expect(llm.trace_id).toBe(UP_TRACE);
  });

  it('keeps repeated prompts on distinct contexts across restart while replay keeps its own context', async () => {
    writeTurn('do X', TP);
    await linker().stamp([otherEvent('t1', 'do X')]);
    writeTurn('do X', TP_SESS);
    const restarted = linker();
    const replay = otherEvent('t1', 'do X');
    await restarted.stamp([replay]);
    expect(replay.trace_id).toBe(UP_TRACE);
    const next = otherEvent('t2', 'do X');
    const llm = llmEvent('t2');
    await restarted.stamp([next, llm]);
    expect(next.trace_id).toBe(SESS_TRACE);
    expect(next.parent_span_id).toBe(SESS_SPAN);
    expect(llm.trace_id).toBe(SESS_TRACE);
  });

  it('links an entire batch when a metadata-only other precedes the user input', async () => {
    writeTurn('do X', TP);
    const metadata = otherEvent('t1', '');
    const llm = llmEvent('t1');
    const input = otherEvent('t1', 'do X');
    await linker().stamp([metadata, llm, input]);
    expect([metadata, llm, input].map(entry => entry.trace_id)).toEqual([
      UP_TRACE, UP_TRACE, UP_TRACE,
    ]);
    expect(metadata.parent_span_id).toBe(UP_SPAN);
    expect(input.parent_span_id).toBe(UP_SPAN);
    expect(llm.parent_span_id).toBe('dddddddddddddddd');
  });

  it('does not cache an empty-text miss before input arrives in a later batch', async () => {
    writeTurn('do X', TP);
    const tl = linker();
    await tl.stamp([otherEvent('t1', '')]);
    const input = otherEvent('t1', 'do X');
    const llm = llmEvent('t1');
    await tl.stamp([input, llm]);
    expect(input.trace_id).toBe(UP_TRACE);
    expect(input.parent_span_id).toBe(UP_SPAN);
    expect(llm.trace_id).toBe(UP_TRACE);
  });

  it('prefers a turn match over the session fallback even with an empty leading event', async () => {
    writeTurn('do X', TP);
    writeSession(TP_SESS);
    const metadata = otherEvent('t1', '');
    const input = otherEvent('t1', 'do X');
    await linker().stamp([metadata, input]);
    expect(metadata.trace_id).toBe(UP_TRACE);
    expect(input.trace_id).toBe(UP_TRACE);
  });

  it('does not consume session fallback on empty metadata in an earlier batch', async () => {
    writeTurn('do X', TP);
    writeSession(TP_SESS);
    const tl = linker();
    const metadata = otherEvent('t1', '');
    await tl.stamp([metadata]);
    expect(metadata.parent_span_id).toBeUndefined();
    expect(fs.existsSync(path.join(dir, `${SID}.session-context.done`))).toBe(false);
    const input = otherEvent('t1', 'do X');
    const llm = llmEvent('t1');
    await tl.stamp([input, llm]);
    expect(input.trace_id).toBe(UP_TRACE);
    expect(input.parent_span_id).toBe(UP_SPAN);
    expect(llm.trace_id).toBe(UP_TRACE);
    expect(new CorrelationStore(dir).resolveSessionFirst(SID)).toBeNull();
  });

  it('matches a pre-truncation hash without requiring a prefix or display text', async () => {
    const prompt = '界'.repeat(33000);
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), JSON.stringify({
      type: 'turn', contentHash: contentHash(prompt), traceparent: TP,
    }) + '\n');
    const input = otherEvent('t1', '');
    input['agent.pilot.correlation.content_hash'] = contentHash(prompt);
    await linker().stamp([input]);
    expect(input.trace_id).toBe(UP_TRACE);
    expect(input.parent_span_id).toBe(UP_SPAN);
    // Stable turn ownership also survives restart with truncated display text.
    const replay = otherEvent('t1', prompt.slice(0, 32768) + '...[truncated]');
    replay['agent.pilot.correlation.content_hash'] = contentHash(prompt);
    await linker().stamp([replay]);
    expect(replay.trace_id).toBe(UP_TRACE);
  });

  it('ignores an invalid producer hash and matches the actual text', async () => {
    writeTurn('do X', TP);
    const input = otherEvent('t1', 'do X');
    input['agent.pilot.correlation.content_hash'] = 'invalid';
    await linker().stamp([input]);
    expect(input.trace_id).toBe(UP_TRACE);
  });

  it('uses source order to identify the first turn when resolving a batch', async () => {
    writeSession(TP_SESS);
    const first = otherEvent('t1', '');
    const second = otherEvent('t2', 'later');
    const tl = linker();
    await tl.stamp([first, second]);
    expect(first.trace_id).not.toBe(SESS_TRACE); // empty metadata cannot claim it
    expect(second.trace_id).not.toBe(SESS_TRACE);
    const firstInput = otherEvent('t1', 'actual first input');
    await tl.stamp([firstInput]);
    expect(firstInput.trace_id).toBe(SESS_TRACE);
  });

  it('turn-level record takes priority over session-level on the first turn', async () => {
    writeTurn('first', TP);
    writeSession(TP_SESS);
    const other = otherEvent('t1', 'first');
    await linker().stamp([other]);
    expect(other.trace_id).toBe(UP_TRACE); // turn wins

    // The lower-priority environment context still expires with the first
    // turn and must not reappear if the collector restarts before turn two.
    const localTrace = 'keeplocaltrace000000000000000000';
    const later = otherEvent('t2', 'later', localTrace);
    await linker().stamp([later]);
    expect(later.trace_id).toBe(localTrace);
  });

  it('falls back to session-level on first turn when no turn record matches', async () => {
    writeSession(TP_SESS);
    const other = otherEvent('t1', 'anything');
    await linker().stamp([other]);
    expect(other.trace_id).toBe(SESS_TRACE);
    expect(other.parent_span_id).toBe(SESS_SPAN);
  });

  it('session-level applies only to the first turn, not later turns', async () => {
    writeSession(TP_SESS);
    const tl = linker();
    const t1 = otherEvent('t1', 'q1');
    const t2 = otherEvent('t2', 'q2', 'keeplocaltrace000000000000000000');
    await tl.stamp([t1]);
    await tl.stamp([t2]);
    expect(t1.trace_id).toBe(SESS_TRACE);
    expect(t2.trace_id).toBe('keeplocaltrace000000000000000000'); // unchanged
  });

  it('does not reapply session-level context after a collector restart', async () => {
    writeSession(TP_SESS);
    const t1 = otherEvent('t1', 'q1');
    await linker().stamp([t1]);
    expect(t1.trace_id).toBe(SESS_TRACE);

    const localTrace = 'keeplocaltrace000000000000000000';
    const t2 = otherEvent('t2', 'q2', localTrace);
    await linker().stamp([t2]);
    expect(t2.trace_id).toBe(localTrace);
    expect(t2.parent_span_id).toBeUndefined();
  });

  it('overrides an existing (native) trace_id on hit', async () => {
    writeTurn('n', TP);
    const other = otherEvent('t1', 'n', 'nativetraceid00000000000000000000'.slice(0, 32));
    await linker().stamp([other]);
    expect(other.trace_id).toBe(UP_TRACE);
  });

  it('leaves records unchanged on miss', async () => {
    const other = otherEvent('t1', 'no record', 'origtrace00000000000000000000000a');
    await linker().stamp([other]);
    expect(other.trace_id).toBe('origtrace00000000000000000000000a');
    expect(other.parent_span_id).toBeUndefined();
  });

  it('is fail-open: entries without session/turn are skipped', async () => {
    writeTurn('x', TP);
    const bad = { 'event.name': 'other' } as unknown as AgentActivityEntry;
    await expect(linker().stamp([bad])).resolves.toBeUndefined();
  });

  it('does not burn the retry budget when the session has no correlation file', async () => {
    // No file written for SID. With retries=3 x 50ms the old code slept ~150ms.
    const tl = new TraceLinker(new CorrelationStore(dir), { retries: 3, retryDelayMs: 50 });
    const other = otherEvent('t1', 'anything', 'origtrace00000000000000000000000a');
    const start = performance.now();
    await tl.stamp([other]);
    const ms = performance.now() - start;
    expect(other.trace_id).toBe('origtrace00000000000000000000000a'); // unchanged
    expect(ms).toBeLessThan(40); // short-circuited, well under one retry delay
  });

  it('does not retry-sleep for an empty other event even when a file exists', async () => {
    writeTurn('something', TP); // file exists, but the other event has no text
    const tl = new TraceLinker(new CorrelationStore(dir), { retries: 3, retryDelayMs: 50 });
    const empty = otherEvent('t1', '', 'origtrace00000000000000000000000a');
    const start = performance.now();
    await tl.stamp([empty]);
    const ms = performance.now() - start;
    expect(empty.trace_id).toBe('origtrace00000000000000000000000a'); // no turn match, no session record
    expect(ms).toBeLessThan(40);
  });

  it('pruneIdle evicts cached state for sessions idle past the cutoff', async () => {
    writeTurn('do X', TP);
    const store = new CorrelationStore(dir);
    const tl = new TraceLinker(store, { retries: 0 });
    const other = otherEvent('t1', 'do X');
    await tl.stamp([other]);
    // A future cutoff means "everything older than now+1s" -> evict all.
    tl.pruneIdle(Date.now() + 1000);
    // Eviction must not make the disk claim reusable for another native turn.
    expect(store.resolveTurn(SID, 'do X')).toBeNull();
  });

  it('pruneIdle keeps sessions accessed within the cutoff', async () => {
    writeTurn('do X', TP);
    const store = new CorrelationStore(dir);
    const tl = new TraceLinker(store, { retries: 0 });
    await tl.stamp([otherEvent('t1', 'do X')]);
    tl.pruneIdle(Date.now() - 60_000); // cutoff in the past -> nothing evicted
    // Store state retained: the record stays consumed, so it does not resolve again.
    expect(store.resolveTurn(SID, 'do X')).toBeNull();
  });
});
