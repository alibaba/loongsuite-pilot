// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendRawJsonl } from '../../../../assets/plugins/shared/raw-jsonl-writer.mjs';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { DshLogInput } from '../../../../src/inputs/dsh-log/dsh-log-input.js';
import { applyAgentContentPolicy } from '../../../../src/normalization/agent-content-policy.js';
import { TurnBoundaryProcessor } from '../../../../src/normalization/turn-boundary-processor.js';

vi.mock('node:fs/promises', async original => ({ ...await original<typeof fs>() }));

class Input extends DshLogInput {
  poll() { return this.collect(); }
}

// Real @deepseek-ai/dsh-agent-loop + in-process subagent packages 0.4.0-rc.1,
// local stub LlmAdapter. IDs and times normalized, message bodies omitted
// except for the stub send_message arguments. The reuse fixture includes
// the plugin's subagent/start records on both sides.
async function fixture(name = 'subagent') {
  const file = await fs.readFile(`tests/fixtures/dsh/${name}-0.4.0-rc.1.jsonl`, 'utf8');
  return file.trim().split('\n').map(line => JSON.parse(line));
}

describe('DSH subagent correlation', () => {
  let dir: string;
  let spans: ReadableSpan[];
  let flusher: OtlpTraceFlusher;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-delegation-'));
    spans = [];
    flusher = new OtlpTraceFlusher({
      enabled: true, captureMessageContent: false, protocol: 'http/protobuf', serviceName: 'dsh-test',
      endpoints: [{ name: 'test', endpoint: 'http://localhost:4318/v1/traces', headers: {} }],
    }, undefined, () => ({
      export(batch, done) { spans.push(...batch); done({ code: ExportResultCode.SUCCESS }); },
      async shutdown() {},
    }));
  });

  afterEach(async () => {
    await flusher.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function poll(records: Awaited<ReturnType<typeof fixture>>) {
    for (const record of records) {
      await fs.appendFile(path.join(dir, `dsh-${record.sid}.jsonl`), JSON.stringify(record) + '\n');
    }
    const stateStore = new StateStore(path.join(dir, 'state.json'));
    await stateStore.load();
    const entries = (await new Input({ stateStore, sessionDir: dir }).poll())
      .map(e => applyAgentContentPolicy(e, { dsh: { captureMessageContent: false } }));
    new TurnBoundaryProcessor().enrich(entries);
    await stateStore.save();
    await flusher.sendBatch(entries);
    return entries;
  }

  it('keeps parallel children on their own TOOL across restarts, interruption and late delivery', async () => {
    const records = await fixture();
    const parent = records.filter(r => r.sid === 'parent');
    const calls = await poll(parent.filter(r => r.seq <= 13));
    const toolsOnly = await poll(parent.filter(r => r.seq >= 14 && r.seq <= 16));
    expect(toolsOnly.map(e => e['event.name'])).toEqual(['tool.result', 'tool.result']);
    const results = await poll(parent.filter(r => r.seq > 16 && r.seq <= 21));
    const invokes = results.filter(e => e['event.name'] === 'gen_ai.agent.invoke');
    expect(invokes).toHaveLength(2);
    expect(results.some(e => e['event.name'] === 'gen_ai.agent.result')).toBe(false);
    const children = await poll(records.filter(r => r.sid !== 'parent'));
    const deliveries = await poll(parent.filter(r => r.seq > 21));
    expect(await poll([])).toEqual([]);
    await flusher.flush();
    const agents = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT');
    const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(agents).toHaveLength(5);
    expect(tools).toHaveLength(2);
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM' && !s.attributes['error.type'])).toHaveLength(5);
    expect(agents.find(s => s.attributes['gen_ai.turn.id'] === 'parent:1')?.attributes['gen_ai.usage.input_tokens']).toBe(31);
    for (const [name, turn] of [['alpha', 2], ['beta', 3]] as const) {
      const child = `child-${name}`;
      const call = calls.find(e => e['gen_ai.tool.call.id'] === `dispatch-${name}`)!;
      const invoke = invokes.find(e => e['gen_ai.agent.peer.id'] === child)!;
      const invocation = invoke['gen_ai.agent.invocation.id'];
      expect(invocation).toBeTruthy();
      expect(invoke['gen_ai.tool.call.id']).toBe(call['gen_ai.tool.call.id']);
      const tool = tools.find(s => s.spanContext().spanId === call.span_id)!;
      expect(tool.attributes['gen_ai.agent.invocation.id']).toBe(invocation);
      expect(tool.attributes['gen_ai.tool.call.id']).toBe(call['gen_ai.tool.call.id']);
      expect(tool.attributes['gen_ai.tool.call.arguments']).toBeUndefined();
      expect(tool.duration).toEqual([0, 10_000_000]);
      expect(children.find(e => e['gen_ai.session.id'] === child)).toMatchObject({
        'gen_ai.agent.parent.id': 'parent', 'gen_ai.agent.parent.invocation.id': invocation,
        'gen_ai.turn.id': `${child}:1`, parent_span_id: call.span_id,
      });
      const agent = agents.find(s => s.attributes['gen_ai.turn.id'] === `${child}:1`)!;
      expect(agent.spanContext().traceId).toBe(tool.spanContext().traceId);
      expect(agent.parentSpanId).toBe(call.span_id);
      expect(agent.attributes['gen_ai.session.id']).toBe(child);
      expect(agent.attributes['gen_ai.agent.parent.invocation.id']).toBe(invocation);
      if (name === 'alpha') expect(agent.attributes['error.type']).toBe('dsh.aborted');
      else expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(10);
      expect(deliveries.find(e => e['gen_ai.agent.peer.id'] === child)).toMatchObject({
        'event.name': 'gen_ai.agent.result', 'gen_ai.turn.id': `parent:${turn}`,
        'gen_ai.agent.invocation.id': invocation, 'agent.pilot.parent.turn.id': 'parent:1',
      });
    }
  });

  function interruptRead(prior: string, failure: string) {
    const stat = fs.stat;
    const spy = vi.spyOn(fs, 'stat').mockImplementation(async (file, opts) => {
      if (file !== prior) return stat(file, opts);
      spy.mockRestore();
      if (failure === 'active') throw Object.assign(new Error('busy'), { code: 'EIO' });
      const info = failure === 'open' ? await stat(file, opts) : undefined;
      await fs.rename(prior, prior + '.held');
      return info ?? stat(file, opts);
    });
  }

  it.each([
    'single poll', 'restart', 'parent', 'child-alpha', 'both',
    'fresh:active', 'shared:active', 'parent:cold', 'parent:active',
    'parent:stat', 'parent:open', 'child-alpha:stat', 'parent:retention', 'both:retention',
  ])('links a resumed child to send_message (%s)', async scenario => {
    const [mode, failure] = scenario.split(':');
    const parentFile = mode === 'shared' ? 'dsh-parent-uid42.jsonl' : 'dsh-parent.jsonl';
    const records = await fixture('subagent-reuse');
    const entries = [];
    if (mode === 'restart') {
      // Restart before the send result and again after dispatch, replaying the first notice.
      const cut = records.findIndex(r => r.sid === 'parent' && r.seq === 26);
      entries.push(...await poll(records.splice(0, cut)));
      const after = records.findIndex(r => r.sid === 'parent' && r.seq === 31);
      entries.push(...await poll(records.splice(0, after)));
    } else if (mode !== 'single poll') {
      // Restart at a single rotation, or read both sessions cold after rotation.
      const headers = new Map<string, string>();
      if (mode === 'both' && failure) {
        // Checkpoint both writers before retention reclaims the child's first segment.
        const first = ['child-alpha', 'parent'].flatMap(sid => {
          const start = records.findIndex(r => r.sid === sid);
          const end = records.findIndex(r => r.sid === sid && r.type === 'turn/start' && r.data.turn === 2);
          return records.splice(start, end - start);
        });
        entries.push(...await poll(first));
        for (const r of first) if (r.type === 'request/header') headers.set(r.sid, JSON.stringify(r) + '\n');
      }
      for (const record of records.splice(0)) {
        const { sid, type, data } = record;
        const file = path.join(dir, sid === 'parent' ? parentFile : `dsh-${sid}.jsonl`);
        const line = JSON.stringify(record) + '\n';
        if (type === 'request/header') headers.set(sid, line);
        const rotate = type === 'turn/start' && data.turn === 2 && (mode === 'both' || mode === sid);
        if (rotate && mode !== 'both' && failure !== 'cold') entries.push(...await poll([]));
        const split = rotate && failure !== 'active';
        const target = appendRawJsonl(file, line, split ? 1 : undefined, { prefix: headers.get(sid) });
        if (split) expect(target).not.toBe(file);
      }
    }
    if (failure) {
      // Fail after discovery, before stat or while opening the cached header.
      if (mode === 'both') await fs.unlink(path.join(dir, 'dsh-child-alpha.jsonl'));
      const prior = path.join(dir, mode === 'child-alpha' ? 'dsh-child-alpha.jsonl' : parentFile);
      interruptRead(prior, failure);
      const independent = (await fixture()).filter(r => r.sid === 'parent' && r.seq <= 10)
        .map(r => ({ ...r, sid: 'independent' }));
      independent[0].parentSession = 'other';
      const during = await poll(independent);
      expect(during.some(e => e['gen_ai.session.id'] === 'independent')).toBe(true);
      expect(during.some(e => e['gen_ai.session.id'] === 'child-alpha')).toBe(false);
      entries.push(...during);
      const store = new StateStore(path.join(dir, 'state.json'));
      await store.load();
      if (mode === 'fresh' || mode === 'shared') {
        expect(store.getOffset('dsh-log:' + path.join(dir, 'dsh-child-alpha.jsonl'))).toBe(0);
      }
      for (const name of (await fs.readdir(dir)).filter(name => name.includes('.segment-'))) {
        expect(store.getOffset('dsh-log:' + path.join(dir, name))).toBe(0);
      }
      if (failure !== 'retention' && failure !== 'active') await fs.rename(prior + '.held', prior);
    }
    entries.push(...await poll(records));
    expect(await poll([])).toEqual([]);
    await flusher.flush();
    const invokes = entries.filter(e => e['event.name'] === 'gen_ai.agent.invoke');
    const results = entries.filter(e => e['event.name'] === 'gen_ai.agent.result');
    expect(invokes).toHaveLength(2);
    expect(results).toHaveLength(2);
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT'
      && s.attributes['gen_ai.session.id'] === 'child-alpha')).toHaveLength(2);
    expect(new Set(invokes.map(e => e['gen_ai.agent.invocation.id'])).size).toBe(2);
    const steering = spans.find(s => s.attributes['gen_ai.tool.call.id'] === 'next-alpha1')!;
    expect(steering.attributes['gen_ai.agent.invocation.id']).toBeUndefined();
    for (const [i, call] of ['dispatch-alpha0', 'next-alpha0'].entries()) {
      const invocation = invokes[i]['gen_ai.agent.invocation.id'];
      expect(invocation).toBeTruthy();
      expect(invokes[i]['gen_ai.tool.call.id']).toBe(call);
      expect(results[i]).toMatchObject({
        'gen_ai.turn.id': `parent:${i + 2}`, 'gen_ai.agent.invocation.id': invocation,
        'agent.pilot.parent.turn.id': `parent:${i + 1}`,
      });
      const tool = spans.find(s => s.attributes['gen_ai.tool.call.id'] === call)!;
      expect(tool.attributes['gen_ai.agent.invocation.id']).toBe(invocation);
      expect(tool.attributes['gen_ai.agent.peer.id']).toBe('child-alpha');
      const child = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT'
        && s.attributes['gen_ai.turn.id'] === `child-alpha:${i + 1}`)!;
      expect(child.attributes['gen_ai.agent.parent.invocation.id']).toBe(invocation);
      expect(child.parentSpanId).toBe(tool.spanContext().spanId);
      expect(child.spanContext().traceId).toBe(tool.spanContext().traceId);
    }
    const state = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    expect(state).not.toContain('second');
    const checkpoints = JSON.parse(state);
    for (const name of (await fs.readdir(dir)).filter(name => name.endsWith('.jsonl'))) {
      const file = path.join(dir, name);
      expect(checkpoints[`dsh-log:${file}`].lastOffset).toBe((await fs.stat(file)).size);
    }
  });

  it('waits for the writer to publish a new segment before consuming its header', async () => {
    const parent = (await fixture('subagent-reuse')).filter(r => r.sid === 'parent');
    const base = path.join(dir, 'dsh-parent.jsonl');
    const next = path.join(dir, `dsh-parent.segment-000000000001-${'a'.repeat(32)}.jsonl`);
    const header = parent.find(r => r.type === 'request/header');
    await fs.writeFile(next, JSON.stringify(header) + '\n');
    const first = await poll(parent.splice(0, parent.findIndex(r => r.seq === 20)));
    const invoke = first.find(e => e['event.name'] === 'gen_ai.agent.invoke')!;

    await fs.writeFile(base + '.active', path.basename(next));
    await fs.unlink(base); // Retention can reclaim the consumed segment between polls.
    await fs.appendFile(next, parent.map(r => JSON.stringify(r) + '\n').join(''));
    const result = (await poll([])).find(e => e['event.name'] === 'gen_ai.agent.result');
    expect(result?.['gen_ai.agent.invocation.id']).toBe(invoke['gen_ai.agent.invocation.id']);
  });

  it('defers children when the active parent file exceeds the poll budget', async () => {
    const records = await fixture();
    const first = JSON.stringify(records.shift()).padEnd(8 * 1024 * 1024 - 1);
    await fs.writeFile(path.join(dir, 'dsh-parent.jsonl'), first + '\n');
    expect(await poll(records)).toEqual([]);

    const resumed = await poll([]);
    const invoke = resumed.find(e => e['event.name'] === 'gen_ai.agent.invoke' && e['gen_ai.agent.peer.id'] === 'child-alpha')!;
    expect(resumed.find(e => e['gen_ai.session.id'] === 'child-alpha')).toMatchObject({
      trace_id: invoke.trace_id, parent_span_id: invoke.span_id,
      'gen_ai.agent.parent.invocation.id': invoke['gen_ai.agent.invocation.id'],
    });
    expect(await poll([])).toEqual([]);
  });

  it('drains a backlogged parent segment before reading the next turn', async () => {
    const parent = (await fixture('subagent-reuse')).filter(r => r.sid === 'parent');
    const base = path.join(dir, 'dsh-parent.jsonl');
    const header = parent.find(r => r.type === 'request/header');
    const lines = parent.map(r => JSON.stringify(r) + '\n');
    const cut = parent.findIndex(r => r.seq === 20);
    await fs.writeFile(base, ' '.repeat(8 * 1024 * 1024 - 1) + '\n' + lines.slice(0, cut).join(''));
    appendRawJsonl(base, lines.slice(cut).join(''), 1, { prefix: JSON.stringify(header) + '\n' });
    expect(await poll([])).toEqual([]);
    const resumed = await poll([]);
    expect(resumed.filter(e => e['event.name'] === 'gen_ai.agent.result')).toHaveLength(2);
  });

  it('keeps unrelated writers with the same session ID ambiguous', async () => {
    const records = await fixture('subagent-reuse');
    const header = records.find(r => r.sid === 'parent' && r.type === 'request/header');
    await fs.writeFile(path.join(dir, 'dsh-parent-uid42.jsonl'), JSON.stringify(header) + '\n');
    const entries = await poll(records);
    const child = entries.find(e => e['gen_ai.turn.id'] === 'child-alpha:2')!;
    expect(child['gen_ai.agent.parent.invocation.id']).toBeUndefined();
  });

  it.each([false, true])('keeps a late grandchild on the original trace after its parent resumes (retry=%s)', async retry => {
    const records = await fixture('subagent-reuse');
    const parallel = await fixture();
    const nested = parallel.filter(r => r.sid === 'parent' && [12, 15, 16].includes(r.seq));
    for (const record of nested) record.sid = 'child-alpha';
    nested[2].data.meta.name = 'alpha/beta';
    records.splice(records.findIndex(r => r.sid === 'child-alpha' && r.seq === 14), 0, ...nested);
    // The inserted call must follow the child's assistant message in its own sequence.
    let seq = 0;
    for (const r of records) if (r.sid === 'child-alpha' && r.seq !== undefined) r.seq = seq++;
    const child = parallel.filter(r => r.sid === 'child-beta');
    child[0].parentSession = 'child-alpha';
    child.find(r => r.type === 'user/message').data.source.senderSessionId = 'child-alpha';
    const parent = records.filter(r => r.sid === 'parent');
    const middle = records.filter(r => r.sid === 'child-alpha');
    const cut = parent.findIndex(r => r.seq === 20);
    const first = middle.findIndex(r => r.type === 'turn/end') + 1;
    const entries = await poll(retry ? [...parent.slice(0, cut), ...middle.slice(0, first)] : records);
    const dispatch = entries.find(e => e['event.name'] === 'gen_ai.agent.invoke' && e['gen_ai.agent.peer.id'] === 'child-beta')!;
    if (retry) {
      const file = path.join(dir, 'dsh-parent.jsonl');
      const prefix = JSON.stringify(parent.find(r => r.type === 'request/header')) + '\n';
      appendRawJsonl(file, parent.slice(cut).map(r => JSON.stringify(r) + '\n').join(''), 1, { prefix });
      interruptRead(file, 'active');
      expect(await poll([...middle.slice(first), ...child])).toEqual([]);
    }
    const recovered = await poll(retry ? [] : child);
    expect(recovered.find(e => e['gen_ai.session.id'] === 'child-beta')).toMatchObject({
      trace_id: dispatch.trace_id, parent_span_id: dispatch.span_id,
      'gen_ai.agent.parent.invocation.id': dispatch['gen_ai.agent.invocation.id'],
    });
  });

  it.each(['no start', 'failed send', 'wrong address', 'unsettled'])('does not infer a new dispatch from a message alone (%s)', async condition => {
    const records = await fixture('subagent-reuse');
    if (condition === 'no start') records.splice(records.findIndex(r => r.type === 'subagent/start' && r.data.runId === 'id-2'), 1);
    if (condition === 'failed send') records.find(r => r.sid === 'parent' && r.seq === 26).data.message.isError = true;
    if (condition === 'wrong address') records.find(r => r.sid === 'parent' && r.seq === 25).data.arguments = '{"agent":"other/alpha"}';
    if (condition === 'unsettled') records.splice(records.findIndex(r => r.sid === 'parent' && r.seq === 23), 1);
    const entries = await poll(records);
    expect(entries.filter(e => e['event.name'] === 'gen_ai.agent.invoke')).toHaveLength(1);
    if (condition === 'unsettled') expect(entries.some(e => e['event.name'] === 'gen_ai.agent.result')).toBe(false);
    expect(entries.find(e => e['gen_ai.turn.id'] === 'child-alpha:2')!['gen_ai.agent.parent.invocation.id']).toBeUndefined();
  });

  async function parentCheckpoint() {
    const file = path.join(dir, 'state.json');
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    const saved = state[`dsh-log:${path.join(dir, 'dsh-parent.jsonl')}`].extra.dshDelegations;
    return { saved, save: () => fs.writeFile(file, JSON.stringify(state)) };
  }

  it('keeps a settled child resumable when another child fills the dispatch history', async () => {
    const records = await fixture('subagent-reuse');
    const cut = records.findIndex(r => r.sid === 'parent' && r.seq === 24);
    await poll(records.splice(0, cut));
    const { saved, save } = await parentCheckpoint();
    const [alpha] = saved.dispatches;
    saved.dispatches.push(...Array.from({ length: 1023 }, (_, i) => ({
      ...alpha, address: 'gamma', child: 'child-gamma', invocation: `gamma-${i}`, run: `run-${i}`,
    })));
    await save();

    // Insert a step that starts beta and forces eviction before alpha resumes.
    const beta = (await fixture()).filter(r => r.sid === 'parent' && [12, 15, 16, 18].includes(r.seq));
    const parent = records.filter(r => r.sid === 'parent');
    for (const r of parent) if (r.data.turn === 2 && r.data.step) r.data.step++;
    for (const r of beta) {
      r.time = parent[0].time;
      if (r.data.turn) r.data.turn = 2;
    }
    let seq = parent[0].seq;
    for (const r of [...beta, ...parent]) if (r.seq !== undefined) r.seq = seq++;
    const started = await poll(beta);
    expect(started.find(e => e['event.name'] === 'gen_ai.agent.invoke')?.['gen_ai.agent.peer.id']).toBe('child-beta');
    expect((await parentCheckpoint()).saved.dispatches).toHaveLength(1024);

    const resumed = await poll(records);
    const invoke = resumed.find(e => e['event.name'] === 'gen_ai.agent.invoke')!;
    expect(invoke).toMatchObject({ 'gen_ai.agent.peer.id': 'child-alpha', 'gen_ai.tool.call.id': 'next-alpha0' });
    const id = invoke['gen_ai.agent.invocation.id'];
    expect(id).toBeTruthy();
    expect(resumed.find(e => e['event.name'] === 'gen_ai.agent.result')).toMatchObject({
      'gen_ai.agent.invocation.id': id, 'gen_ai.turn.id': 'parent:3',
    });
    expect(resumed.find(e => e['gen_ai.turn.id'] === 'child-alpha:2')?.['gen_ai.agent.parent.invocation.id']).toBe(id);
  });

  it('makes room for new work at capacity without evicting an outstanding dispatch', async () => {
    const records = await fixture();
    const parent = records.filter(r => r.sid === 'parent');
    await poll(parent.filter(r => r.seq <= 21));
    const { saved, save } = await parentCheckpoint();
    const [active, settled] = saved.dispatches;
    saved.dispatches = [active, ...Array.from({ length: 1023 }, (_, i) => ({
      ...settled, child: `old-${i}`, invocation: `old-${i}`, settlement: 'received',
    }))];
    await save();
    const next = parent.filter(r => r.seq <= 21 && ![11, 13, 14].includes(r.seq));
    for (const r of next) if (r.data.turn) r.data.turn = 2;
    const delivery = parent.filter(r => r.seq > 21);
    for (const r of delivery) if (r.data.turn) r.data.turn++;
    const entries = await poll([...next, ...delivery]);
    expect(entries.find(e => e['event.name'] === 'gen_ai.agent.invoke')).toMatchObject({
      'gen_ai.agent.peer.id': 'child-beta', 'gen_ai.turn.id': 'parent:2',
    });
    expect(entries.find(e => e['event.name'] === 'gen_ai.agent.result')!['gen_ai.agent.invocation.id']).toBe(active.invocation);
  });

  it.each(['catalog', 'activation', 'failed result', 'missing call'])('rejects ambiguous or missing dispatch evidence (%s)', async condition => {
    const records = await fixture();
    const index = records.findIndex(r => r.type === 'subagent/catalog' && r.data.name === 'beta');
    const beta = records[index];
    if (condition === 'catalog') records.splice(index + 2, 0, { ...beta, data: { ...beta.data, childId: 'another-child' } });
    if (condition === 'activation') records.find(r => r.sid === 'parent' && r.seq === 14).data.meta.name = 'beta';
    if (condition === 'failed result') records[index + 1].data.message.isError = true;
    if (condition === 'missing call') records.splice(records.findIndex(r => r.type === 'tool/call' && r.data.callId === 'dispatch-beta'), 1);
    const entries = await poll(records);
    const child = entries.find(e => e['gen_ai.session.id'] === 'child-beta')!;
    expect(child['gen_ai.agent.parent.id']).toBe('parent');
    expect(child.parent_span_id).toBeUndefined();
    expect(child['gen_ai.agent.parent.invocation.id']).toBeUndefined();
    expect(entries.some(e => e['gen_ai.agent.peer.id'] === 'child-beta')).toBe(false);
  });

  it('keeps the same independent trace if the parent step is still open at first export', async () => {
    const records = await fixture();
    const before = await poll(records.filter(r => (r.sid === 'parent' && r.seq <= 16)
      || (r.sid === 'child-beta' && r.type !== 'turn/end')));
    const after = await poll(records.filter(r => (r.sid === 'parent' && r.seq > 16)
      || (r.sid === 'child-beta' && r.type === 'turn/end')));
    const start = before.find(e => e['gen_ai.session.id'] === 'child-beta')!;
    const end = after.find(e => e['gen_ai.session.id'] === 'child-beta')!;
    expect(end.trace_id).toBe(start.trace_id);
    expect(end.parent_span_id).toBeUndefined();
    expect(spans.filter(s => s.attributes['gen_ai.turn.id'] === 'child-beta:1'
      && s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(1);
  });

  it('preserves both tool calls without assigning a child when a step repeats a call id', async () => {
    const records = await fixture();
    const call = records.find(r => r.sid === 'parent' && r.seq === 12).data;
    const result = records.find(r => r.sid === 'parent' && r.seq === 16).data.message;
    call.callId = result.source.callId = result.toolCallId = 'dispatch-alpha';
    const entries = await poll(records);
    expect(entries.some(e => e['event.name'] === 'gen_ai.agent.invoke')).toBe(false);
    const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(tools).toHaveLength(2);
    for (const tool of tools) expect(tool.attributes['gen_ai.tool.call.id']).toBe('dispatch-alpha');
  });

  it('isolates a reused native call id by step without changing the exported id', async () => {
    const records = await fixture();
    const beta = records.splice(records.findIndex(r => r.sid === 'parent' && r.seq === 12), 1)[0];
    const index = records.findIndex(r => r.sid === 'parent' && r.seq === 15);
    beta.data.step = 2;
    beta.data.callId = 'dispatch-alpha';
    beta.time = records[index].time;
    const result = records[index + 1].data;
    result.step = 2;
    result.message.source.callId = result.message.toolCallId = beta.data.callId;
    records.splice(index, 0, { ...beta, type: 'step/start', data: { turn: 1, step: 2 } }, beta);
    const entries = await poll(records);
    const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(tools).toHaveLength(2);
    for (const child of ['child-alpha', 'child-beta']) {
      const entry = entries.find(e => e['gen_ai.session.id'] === child)!;
      const tool = tools.find(t => t.spanContext().spanId === entry.parent_span_id)!;
      expect(tool.attributes['gen_ai.tool.call.id']).toBe('dispatch-alpha');
      expect(tool.attributes['gen_ai.agent.peer.id']).toBe(child);
    }
  });
});
