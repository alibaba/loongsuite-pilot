// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { DshLogInput } from '../../../../src/inputs/dsh-log/dsh-log-input.js';
import { applyAgentContentPolicy } from '../../../../src/normalization/agent-content-policy.js';
import { TurnBoundaryProcessor } from '../../../../src/normalization/turn-boundary-processor.js';

class Input extends DshLogInput {
  poll() { return this.collect(); }
}

// Real @deepseek-ai/dsh-agent-loop + in-process subagent packages 0.4.0-rc.1,
// local stub LlmAdapter. IDs normalized, time shifted, content removed. The
// session/created fields are from the same run's native header callbacks.
async function fixture() {
  const file = await fs.readFile('tests/fixtures/dsh/subagent-0.4.0-rc.1.jsonl', 'utf8');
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
