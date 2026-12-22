import { describe, expect, it } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { convertEventLogToReadableSpans, ExtendedTelemetryHandler, type EventLogRecord } from '@loongsuite/otel-util-genai';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import { convertQoderTurn, QODER_TRANSCRIPT_AGENT_TYPES } from '../../../src/flushers/qoder-turn-converter.js';
import { ReservedSpanIdGenerator } from '../../../src/flushers/span-id-reservation.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const TRACE = '1234567890abcdef1234567890abcdef';
const UPSTREAM = 'abcdef1234567890';
const START = BigInt(Date.now() - 60_000) * 1_000_000n;
function records(agentType: string, parent?: string): AgentActivityEntry[] {
  const base = { trace_id: TRACE, 'gen_ai.agent.type': agentType, 'gen_ai.provider.name': 'qoder',
    'gen_ai.session.id': 'root-test-session', 'gen_ai.turn.id': 'root-test-turn', 'user.id': 'test-user' };
  const event = (name: string, ms: number, extra = {}) => ({ ...base, 'event.id': `${name}-${ms}`,
    'event.name': name, time_unix_nano: String(START + BigInt(ms) * 1_000_000n), ...extra });
  return [
    event('other', 0, { ...(parent ? { parent_span_id: parent } : {}),
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'Read the demo' }] }] }),
    event('llm.request', 10, { 'gen_ai.step.id': 's1', 'gen_ai.response.id': 'r1', 'gen_ai.request.model': 'test-model' }),
    event('llm.response', 20, { 'gen_ai.step.id': 's1', 'gen_ai.response.id': 'r1', 'gen_ai.request.model': 'test-model',
      'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 2, 'gen_ai.usage.cache_read.input_tokens': 4,
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'tool_call', id: 't1', name: 'Read', arguments: { path: 'demo.txt' } }] }],
      'gen_ai.response.finish_reasons': ['tool_use'] }),
    event('tool.call', 21, { 'gen_ai.step.id': 's1', 'gen_ai.tool.call.id': 't1', 'gen_ai.tool.name': 'Read',
      span_id: 'aaaaaaaaaaaaaaaa', 'gen_ai.tool.call.arguments': { path: 'demo.txt' } }),
    event('tool.result', 30, { 'gen_ai.step.id': 's1', 'gen_ai.tool.call.id': 't1', 'gen_ai.tool.name': 'Read',
      span_id: 'aaaaaaaaaaaaaaaa', 'gen_ai.tool.call.result': 'demo content' }),
    event('llm.request', 31, { 'gen_ai.step.id': 's2', 'gen_ai.response.id': 'r2', 'gen_ai.request.model': 'test-model',
      parent_span_id: 'bbbbbbbbbbbbbbbb' }),
    event('llm.response', 40, { 'gen_ai.step.id': 's2', 'gen_ai.response.id': 'r2', 'gen_ai.request.model': 'test-model',
      'gen_ai.usage.input_tokens': 20, 'gen_ai.usage.output_tokens': 3, 'gen_ai.usage.cache_read.input_tokens': 5,
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'demo read' }] }],
      'gen_ai.response.finish_reasons': ['stop'], 'gen_ai.turn.end': true }),
  ] as unknown as AgentActivityEntry[];
}

async function flush(input: AgentActivityEntry[]) {
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'qoder-root-test',
    endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf',
  }, undefined, () => ({
    export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); },
    shutdown: async () => {},
  }));
  try {
    await flusher.sendBatch(input);
    await flusher.flush();
    return spans;
  } finally { await flusher.shutdown(); }
}

describe.each([...QODER_TRANSCRIPT_AGENT_TYPES])('%s roots through the real flusher and SDK', agentType => {
  it.each(['other', 'llm.response'])('exports the turn debit from %s only on ENTRY', async eventName => {
    const input = records(agentType);
    input[0]!['gen_ai.turn.start'] = true;
    const carrier = eventName === 'other' ? input[0] : input.at(-1);
    Object.assign(carrier!, { 'gen_ai.usage.credits.amount': 0.31,
      'gen_ai.usage.credits.billable': true,
      ...(eventName === 'llm.response' ? { 'gen_ai.usage.credits.scope': 'turn' } : {}) });
    const spans = await flush(input);
    const billed = spans.filter(span => span.attributes['gen_ai.usage.credits.amount'] !== undefined
      || span.attributes['gen_ai.usage.credits.billable'] !== undefined);
    expect(billed.map(span => span.attributes['gen_ai.span.kind'])).toEqual(['ENTRY']);
    expect(billed[0]!.attributes['gen_ai.usage.credits.amount']).toBe(0.31);
    expect(billed[0]!.attributes['gen_ai.usage.credits.billable']).toBe(true);
    expect(spans.every(span => span.attributes['gen_ai.usage.credits.scope'] === undefined)).toBe(true);
  });

  it('exports operation Credits only on each paired LLM, including false and zero', async () => {
    const input = records(agentType);
    input[0]!['gen_ai.turn.start'] = true;
    const [first, second] = input.filter(row => row['event.name'] === 'llm.response');
    Object.assign(first!, { 'gen_ai.usage.credits.amount': 0.125, 'gen_ai.usage.credits.billable': false });
    second!['gen_ai.usage.credits.amount'] = 0;
    const spans = await flush(input);
    const charged = spans.filter(span => span.attributes['gen_ai.usage.credits.amount'] !== undefined
      || span.attributes['gen_ai.usage.credits.billable'] !== undefined);
    expect(charged.map(({ attributes: a }) => [a['gen_ai.span.kind'], a['gen_ai.step.id'],
      a['gen_ai.usage.credits.amount'], a['gen_ai.usage.credits.billable'], a['gen_ai.usage.input_tokens']]))
      .toEqual([['LLM', 's1', 0.125, false, 10], ['LLM', 's2', 0, undefined, 20]]);
    expect(spans.every(s => s.attributes['agent.qoder.operation_credits'] === undefined)).toBe(true);
  });

  it('exports a complete root without changing source trace, messages, tools or per-LLM tokens', async () => {
    const input = records(agentType);
    const before = structuredClone(input);
    const spans = await flush(input);
    const entry = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(entry).toHaveLength(1);
    expect(entry[0].parentSpanId).toBeUndefined();
    expect(spans.every(s => s.spanContext().traceId === TRACE)).toBe(true);
    for (const span of spans) expect(span.resource.attributes).toMatchObject({
      'gen_ai.agent.type': agentType,
      'gen_ai.framework': agentType,
      'gen_ai.agent.system': agentType === 'qoder-app' ? 'qoder-app' : agentType === 'qoder' ? 'qoder-ide' : 'qoder',
    });
    const ids = new Set(spans.map(s => s.spanContext().spanId));
    expect(ids.size).toBe(spans.length);
    for (const span of spans.filter(s => s !== entry[0])) expect(ids.has(span.parentSpanId!)).toBe(true);
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT')).toHaveLength(1);
    const llms = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(2);
    expect(llms.map(s => s.attributes['gen_ai.usage.input_tokens']).sort()).toEqual([10, 20]);
    expect(llms.map(s => s.attributes['gen_ai.usage.output_tokens']).sort()).toEqual([2, 3]);
    expect(llms.map(s => s.attributes['gen_ai.usage.cache_read.input_tokens']).sort()).toEqual([4, 5]);
    const agent = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT')!;
    expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(30);
    expect(agent.attributes['gen_ai.usage.output_tokens']).toBe(5);
    const tool = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(tool).toHaveLength(1);
    expect(tool[0].spanContext().spanId).toBe('aaaaaaaaaaaaaaaa');
    expect(tool[0].attributes['gen_ai.tool.call.result']).toBe('demo content');
    expect(entry[0].attributes['gen_ai.input.messages']).toContain('Read the demo');
    expect(entry[0].attributes['gen_ai.output.messages']).toContain('demo read');
    expect(input).toEqual(before);
  });

  it.each([UPSTREAM, '0000000000000001'])('keeps an explicit upstream parent %s', async parent => {
    const spans = await flush(records(agentType, parent));
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.parentSpanId).toBe(parent);
    expect(entry.spanContext().traceId).toBe(TRACE);
  });

  it('exports an explicit incomplete marker without changing tool or token values', async () => {
    const input = records(agentType).map(record => ({ ...record, 'agent.transcript_incomplete': true }));
    const spans = await flush(input);
    expect(spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY')!.attributes['agent.transcript_incomplete']).toBe(true);
    expect(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM')
      .map(span => span.attributes['gen_ai.usage.input_tokens']).sort()).toEqual([10, 20]);
    expect(spans.find(span => span.attributes['gen_ai.span.kind'] === 'TOOL')!.attributes['gen_ai.tool.call.result']).toBe('demo content');
  });

  it('keeps an upstream marker whose trace id arrives on a later record', async () => {
    const input = records(agentType, UPSTREAM);
    delete input[0].trace_id;
    const spans = await flush(input);
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!.parentSpanId).toBe(UPSTREAM);
  });
});

describe('Qoder root converter compatibility', () => {
  it.each(['other', 'llm.response'])('preserves a known ENTRY billing status from %s without the amount', async eventName => {
    const input = records('qoder-cn');
    input[0]!['gen_ai.turn.start'] = true;
    const carrier = eventName === 'other' ? input[0] : input.at(-1);
    Object.assign(carrier!, { 'gen_ai.usage.credits.billable': false,
      ...(eventName === 'llm.response' ? { 'gen_ai.usage.credits.scope': 'turn' } : {}) });
    const spans = await flush(input);
    const flagged = spans.filter(span => span.attributes['gen_ai.usage.credits.billable'] !== undefined);
    expect(flagged.map(span => span.attributes['gen_ai.span.kind'])).toEqual(['ENTRY']);
    expect(flagged[0]!.attributes['gen_ai.usage.credits.billable']).toBe(false);
    expect(spans.every(span => span.attributes['gen_ai.usage.credits.amount'] === undefined)).toBe(true);
  });

  it('does not promote unscoped or non-final response Credits to ENTRY', async () => {
    const input = records('qoder-cn');
    input[0]!['gen_ai.turn.start'] = true;
    const [first, final] = input.filter(row => row['event.name'] === 'llm.response');
    Object.assign(first, { 'gen_ai.usage.credits.amount': 2, 'gen_ai.usage.credits.scope': 'turn' });
    final['gen_ai.usage.credits.amount'] = 0.16;
    const entry = (await flush(input)).find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(entry).toBeDefined();
    expect(entry!.attributes['gen_ai.usage.credits.amount']).toBeUndefined();
  });

  it('preserves response model evidence across fragments and leaves unreported models absent', async () => {
    const events = records('qoder-app');
    const responses = events.filter(row => row['event.name'] === 'llm.response');
    events.push({ ...responses[1], 'event.id': 'response-fragment', 'gen_ai.response.model': 'routed-model',
      time_unix_nano: String(BigInt(responses[1].time_unix_nano!) + 1_000_000n) });
    const spans = await flush(events);
    const models = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(models.map(span => span.attributes['gen_ai.request.model'])).toEqual(['test-model', 'test-model']);
    expect(models.map(span => span.attributes['gen_ai.response.model'])).toEqual([undefined, 'routed-model']);
    expect(spans.every(span => !('agent.qoder.response_model_recorded' in span.attributes))).toBe(true);
  });

  it.each(['shared', 'missing'])('keeps response-only LLM IDs unique and replay-stable with %s step identity', async shape => {
    const input = records('qoder-cn').filter(record => record['event.name'] === 'llm.response').map(record => {
      const row = { ...record, 'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'response' }] }] };
      if (shape === 'missing') delete row['gen_ai.step.id'];
      else row['gen_ai.step.id'] = 'shared-step';
      return row;
    });
    const spans = await flush(input);
    const llms = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(2);
    expect(llms.map(span => span.attributes['gen_ai.usage.input_tokens']).sort()).toEqual([10, 20]);
    expect(new Set(spans.map(span => span.spanContext().spanId)).size).toBe(spans.length);
    const identity = (batch: ReadableSpan[]) => batch.map(span => [span.name, span.spanContext().spanId, span.parentSpanId]).sort();
    expect(identity(await flush(input))).toEqual(identity(spans));
  });

  it('reproduces the beta.13 synthetic parent separately from the patched production path', async () => {
    const result = await convertEventLogToReadableSpans(records('qoder-cli') as unknown as EventLogRecord[]);
    expect(result.spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!.parentSpanId).toBe('0000000000000001');
  });

  it('does not change another Agent converter', async () => {
    const spans = await flush(records('claude-code'));
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!.parentSpanId).toBe('0000000000000001');
  });

  it('restores the handler and consumes no reserved trace id after an SDK exception', async () => {
    const idGenerator = new ReservedSpanIdGenerator();
    const provider = new BasicTracerProvider({ idGenerator });
    const handler = new ExtendedTelemetryHandler({ tracerProvider: provider });
    const fail = () => { throw new Error('test startEntry failure'); };
    handler.startEntry = fail;
    try {
      expect(() => convertQoderTurn(records('qoder') as unknown as EventLogRecord[], { handler, idGenerator })).toThrow('test startEntry failure');
      expect(handler.startEntry).toBe(fail);
      expect(idGenerator.generateTraceId()).not.toBe(TRACE);
    } finally { await provider.shutdown(); }
  });
});
