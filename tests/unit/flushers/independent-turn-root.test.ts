// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import { buildAgentActivityEntry, CODEX_SYNTHETIC_PARENT, projectLogEntry } from '../../../src/normalization/entry-builder.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const traceId = 'a'.repeat(32);
const upstream = '0123456789abcdef';
function turn(agent: string, parent?: string) {
  const codex = agent === 'codex';
  const boundary = parent ? { parent_span_id: parent } : codex ? CODEX_SYNTHETIC_PARENT : {};
  const start = Date.now() - 5000;
  const event = (name: string, ms: number, extra: object) => buildAgentActivityEntry({
    'event.name': name, 'event.id': `e${ms}`, timestamp: start + ms, trace_id: traceId,
    'user.id': 'u', 'gen_ai.agent.type': agent, 'gen_ai.session.id': 's', 'gen_ai.turn.id': 't',
    'gen_ai.provider.name': 'openai', ...(codex ? { 'agent.codex.transcript_turn_id': 't' } : {}), ...extra,
  });
  const pair = { 'gen_ai.step.id': 'step', 'gen_ai.response.id': 'r', parent_span_id: 'b'.repeat(16) };
  return [
    event('other', 0, { ...boundary,
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'hello' }] }] }),
    event('llm.request', 1, { ...pair, 'gen_ai.request.model': 'model' }),
    event('llm.response', 2, { ...pair, 'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'ok' }] }] }),
    ...(codex ? [event('other', 3, { ...boundary, 'gen_ai.turn.end': true, 'agent.codex.turn_status': 'completed' })] : []),
  ];
}

async function flush(records: AgentActivityEntry[]) {
  const exporter = new InMemorySpanExporter();
  const f = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'root-test',
    endpoints: [{ endpoint: 'http://unused:4318', headers: {} }] }, undefined, () => exporter);
  try {
    await f.sendBatch(records);
    await f.flush();
    return [...exporter.getFinishedSpans()];
  } finally { await f.shutdown(); }
}

describe.each(['codex', 'claude-code'])('%s ENTRY', agent => {
  it.each(['stream', 'batch'])('keeps the original trace id and a single connected root in %s conversion', async mode => {
    const records = turn(agent);
    if (mode === 'batch') for (const record of records) delete record['gen_ai.step.id'];
    const spans = await flush(records);
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.parentSpanId).toBeUndefined();
    expect(spans.length).toBeGreaterThan(1);
    const ids = new Set(spans.map(s => s.spanContext().spanId));
    for (const s of spans) {
      expect(s.spanContext().traceId).toBe(traceId);
      if (s !== entry) expect(ids.has(s.parentSpanId!)).toBe(true);
      expect(s.attributes['agent.codex.synthetic_parent']).toBeUndefined();
    }
    if (agent === 'codex') {
      expect(records[0]).toMatchObject(CODEX_SYNTHETIC_PARENT);
      const log = projectLogEntry(records[0]);
      expect(log.parent_span_id).toBe('0000000000000001');
      expect(log['agent.codex.synthetic_parent']).toBeUndefined();
    }
  });

  it('keeps a real parent on a prompt without its own trace id', async () => {
    const records = turn(agent);
    delete records[0].trace_id;
    delete records[0]['agent.codex.synthetic_parent'];
    records[0].parent_span_id = '0000000000000001';
    const spans = await flush(records);
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.spanContext().traceId).toBe(traceId);
    expect(entry.parentSpanId).toBe('0000000000000001');
  });

  it.each([upstream, '0000000000000001'])('retains explicit upstream %s', async parent => {
    const spans = await flush(turn(agent, parent));
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.spanContext().traceId).toBe(traceId);
    expect(entry.parentSpanId).toBe(parent);
  });
});

it.each([true, false])('keeps a native Claude parent on the final response (prompt marker %s)', async withPrompt => {
  const records = turn('claude-code');
  Object.assign(records[2], { 'gen_ai.turn.end': true, 'agent.claude-code.native_trace': true,
    'agent.claude-code.upstream_parent': upstream });
  const spans = await flush(withPrompt ? records : records.slice(1));
  expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!.parentSpanId).toBe(upstream);
  expect(records[0].parent_span_id).toBeUndefined();
});
