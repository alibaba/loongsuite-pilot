import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { expect, it } from 'vitest';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { buildCodeBuddyEvents } from '../../src/inputs/codebuddy-ide/codebuddy-events.js';
import type { NativeEvidence, NativeMessage, NativeTurn } from '../../src/inputs/codebuddy-ide/codebuddy-source.js';
import { applyAgentContentPolicy } from '../../src/normalization/agent-content-policy.js';

const T = Date.parse('2026-06-01T09:30:00.000Z');
const messages: NativeMessage[] = [
  { id: 'u', at: T, role: 'user', helper: false, model: 'fixture-flash', parts: [{ type: 'text', content: 'test prompt' }] },
  { id: 'a1', at: T + 170, role: 'assistant', helper: false, model: 'fixture-flash',
    parts: [{ type: 'tool_call', id: 'native-read', name: 'read_file', arguments: { file: 'fixture.txt', line: 3 } }] },
  { id: 't', at: T + 400, role: 'tool', helper: false,
    parts: [{ type: 'tool_call_response', id: 'native-read', name: 'read_file', response: { text: 'test tool result' }, isError: true }] },
  { id: 'a2', at: T + 700, role: 'assistant', helper: false, model: 'fixture-flash', parts: [{ type: 'text', content: 'test answer' }] },
];

it.each([true, false])('exports one real Pilot tree only after the native turn boundary (content=%s)', async captureMessageContent => {
  const turn: NativeTurn = { id: 'turn', state: captureMessageContent ? 'complete' : 'cancelled', startedAt: T, messages: messages.map(m => m.id) };
  const source: NativeEvidence = {
    steps: new Map([
      ['a1', { startedAt: T + 8, firstOutputAt: T + 123, finish: 'tool_call', usage: { inputTokens: 70, outputTokens: 4 } }],
      ['a2', { startedAt: T + 410, firstOutputAt: T + 580, finish: 'stop', usage: { inputTokens: 80, outputTokens: 5 } }],
    ]),
    tools: new Map([['native-read', { startedAt: T + 210, endedAt: T + 390 }]]),
  };
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'codebuddy-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318/v1/traces' }], captureMessageContent,
  }, undefined, () => ({
    export(batch, done) { spans.push(...batch); done({ code: ExportResultCode.SUCCESS }); },
    shutdown: async () => {},
  }));
  const records = buildCodeBuddyEvents('session', 'fixture', turn, messages, source, T + 2000)
    .map(record => applyAgentContentPolicy(record, { 'codebuddy-ide': { enabled: true, captureMessageContent } }));
  try {
    await flusher.sendBatch(records.slice(0, -1));
    expect(spans).toHaveLength(0);
    await flusher.sendBatch(records.slice(-1));
    const kind = (name: string) => spans.filter(span => span.attributes['gen_ai.span.kind'] === name);
    const entry = kind('ENTRY')[0];
    const agent = kind('AGENT')[0];
    const llms = kind('LLM');
    const tool = kind('TOOL')[0];
    const steps = kind('STEP');
    expect(spans).toHaveLength(7);
    expect(entry.parentSpanId).toBeUndefined();
    expect(agent.parentSpanId).toBe(entry.spanContext().spanId);
    expect(steps.map(s => s.parentSpanId)).toEqual([agent.spanContext().spanId, agent.spanContext().spanId]);
    expect(tool.parentSpanId).toBe(llms.find(s => s.attributes['gen_ai.usage.input_tokens'] === 70)?.parentSpanId);
    expect(steps.map(s => s.spanContext().spanId)).toContain(tool.parentSpanId);
    expect(tool.duration[0] * 1000 + tool.duration[1] / 1e6).toBe(180);
    expect(tool.status.code).toBe(2);
    expect(tool.attributes['tool.result.status']).toBe('failure');
    expect(tool.attributes['error.type']).toBe('codebuddy.tool_failed');
    expect(llms.map(s => s.attributes['gen_ai.usage.input_tokens']).sort()).toEqual([70, 80]);
    expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(150);
    if (captureMessageContent) {
      expect(String(entry.attributes['gen_ai.output.messages'])).toContain('test answer');
      expect(String(tool.attributes['gen_ai.tool.call.result'])).toContain('test tool result');
      expect(String(llms.find(s => s.attributes['gen_ai.usage.input_tokens'] === 80)?.attributes['gen_ai.input.messages'])).toContain('test tool result');
    } else {
      expect(agent.status.code).toBe(2);
      expect(agent.attributes['error.type']).toBe('codebuddy.request_cancelled');
      expect(JSON.stringify(spans.map(s => s.attributes))).not.toMatch(/test answer|test prompt|test tool result|fixture\.txt/);
    }
    await flusher.sendBatch(records);
    expect(spans).toHaveLength(7);
  } finally { await flusher.shutdown(); }
});
