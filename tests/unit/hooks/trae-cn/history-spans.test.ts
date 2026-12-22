import { readFile } from 'node:fs/promises';
import { buildTraces, validateTime } from '../../../../scripts/validate-trace.mjs';
import { expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import { expandTraeHistory, omitEmptyTraeModelSpans } from '../../../../src/flushers/trae-cn-history-spans.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';

it('exports the task ID and title on native history steps and model spans', async () => {
  const fixture = new URL('../../flushers/otlp-trace-flusher/fixtures/span-tree-4span.jsonl', import.meta.url);
  const task = { 'gen_ai.task.id': 'task-42', 'gen_ai.task.name': 'Review fix' };
  const entries: AgentActivityEntry[] = (await readFile(fixture, 'utf8')).trim().split('\n')
    .map(line => ({ ...JSON.parse(line), ...task }));
  const response = entries.find(r => r['event.name'] === 'llm.response')!;
  response['loongsuite.trae_cn.model_responses'] = [
    { id: 'a'.repeat(24), at: response.time_unix_nano, initial: true, terminal: true },
  ];
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({
    enabled: true, protocol: 'http/protobuf', serviceName: 'pilot-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
  }, undefined, () => ({
    export(batch, done) { spans.push(...batch); done({ code: 0 }); },
    shutdown: async () => {},
  }));
  try {
    await flusher.sendBatch(entries);
    await flusher.flush();
  } finally { await flusher.shutdown(); }
  const expanded = spans.filter(s => s.attributes['loongsuite.trae_cn.observation'] === 'response_recorded');
  expect(expanded.map(s => s.attributes['gen_ai.span.kind'])).toEqual(['STEP', 'LLM']);
  for (const span of spans) expect.soft(span.attributes).toMatchObject(task);
});

it('keeps response identities distinct and turn-level data on the agent', () => {
  const span = (kind: string, id: string, parent?: string): ReadableSpan => ({
    spanContext: () => ({ spanId: id, traceId: 'a'.repeat(32) }), parentSpanId: parent,
    startTime: [1700000000, 0], endTime: [1700000021, 0],
    attributes: { 'gen_ai.span.kind': kind }, name: kind,
  }) as ReadableSpan;
  const agent = span('AGENT', '1'), step = span('STEP', '2', '1');
  const llm = span('LLM', '3', '2'), tool = span('TOOL', '4', '2');
  Object.assign(tool, { startTime: [1700000010, 0], endTime: [1700000011, 5] });
  tool.attributes['gen_ai.tool.call.id'] = 'call_a';
  llm.attributes['gen_ai.usage.total_tokens'] = 51;
  llm.attributes['gen_ai.input.messages'] = 'user prompt';
  llm.attributes['gen_ai.output.messages'] = JSON.stringify([{ role: 'assistant', parts: [
    { type: 'tool_call', id: 'call_a' }, { type: 'text', content: 'final answer' },
  ] }]);
  tool.attributes['gen_ai.tool.call.result'] = 'tool result';
  const rounds = ['a', 'b', 'c'].map((c, i) => ({ id: c.repeat(24), initial: i === 0, terminal: i === 2, request: c, continuation: i === 2 ? 'b' : undefined, ...(i === 1 ? { headersAt: '1700000009000000000', toolIds: ['call_a'], input: 30, output: 2, cached: 10 } : {}), at: String(1700000000000000100n + BigInt(i) * 10000000000n) }));
  const records = [{ 'event.name': 'llm.response', span_id: '3', 'loongsuite.trae_cn.model_responses': rounds }] as unknown as AgentActivityEntry[];
  const result = expandTraeHistory(records, [agent, step, llm, tool]);
  const models = result.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
  expect(models.map(s => s.attributes['gen_ai.response.id'])).toEqual(rounds.map(r => r.id));
  expect(new Set(models.map(s => s.parentSpanId)).size).toBe(3);
  expect(models.map(s => s.attributes['gen_ai.usage.total_tokens'])).toEqual([undefined, 32, undefined]);
  expect(agent.attributes['gen_ai.usage.total_tokens']).toBe(51);
  expect(tool.parentSpanId).toBe(models[1].parentSpanId);
  expect(models[1].startTime).toEqual([1700000009, 0]);
  expect(models[1].endTime).toEqual([1700000010, 100]);
  expect(tool.startTime).toEqual([1700000010, 0]);
  const owner = result.find(s => s.spanContext().spanId === tool.parentSpanId);
  expect(owner?.startTime).toEqual(models[1].startTime);
  expect(owner?.endTime).toEqual(tool.endTime);
  expect(owner?.duration).toEqual([2, 5]);
  expect(models.map(s => s.attributes['gen_ai.input.messages'])).toEqual(['user prompt', undefined,
    JSON.stringify([{ role: 'tool', parts: [{ type: 'tool_call_response', id: 'call_a', response: 'tool result' }] }])]);
  expect(models.map(s => s.attributes['gen_ai.output.messages'])).toEqual([undefined,
    JSON.stringify([{ role: 'assistant', parts: [{ type: 'tool_call', id: 'call_a' }] }]),
    JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'final answer' }] }])]);
  expect(result).toHaveLength(8);
});

it('retains shared input, observed usage and tool ownership once per response stream', () => {
  const span = (kind: string, id: string, parent?: string) => ({
    spanContext: () => ({ spanId: id, traceId: 'a'.repeat(32) }), parentSpanId: parent,
    startTime: [1, 0], endTime: [4, 0], attributes: { 'gen_ai.span.kind': kind },
  }) as unknown as ReadableSpan;
  const agent = span('AGENT', '1'), step = span('STEP', '2', '1');
  const llm = span('LLM', '3', '2'), tool = span('TOOL', '4', '2');
  Object.assign(tool, { startTime: [3, 0] });
  llm.attributes['gen_ai.input.messages'] = 'shared prompt';
  Object.assign(llm.attributes, { 'agent.trae-cn.hub.complete': false, 'agent.trae-cn.hub.total_tokens_observed': 30,
    'agent.trae-cn.hub.input_tokens_observed': 25, 'agent.trae-cn.hub.output_tokens_observed': 5,
    'agent.trae-cn.hub.cached_tokens_observed': 20 });
  tool.attributes['gen_ai.tool.call.id'] = 'call_one';
  const rounds = ['a', 'b'].map((c, i) => ({ id: c.repeat(24), at: String((i + 2) * 1e9),
    shared: true, initial: true, requestStartMs: 1100, firstTokenMs: 1500, request: 'stream', toolIds: ['call_one'], streamReceived: 2,
    streamExpected: 2, streamTokens: 30 }));
  const records = [{ 'event.name': 'llm.response', span_id: '3', 'loongsuite.trae_cn.model_responses': rounds }] as unknown as AgentActivityEntry[];
  const spans = expandTraeHistory(records, [agent, step, llm, tool]);
  const steps = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'STEP');
  expect(steps).toHaveLength(3);
  expect(agent.attributes['gen_ai.usage.total_tokens']).toBe(30);
  expect(agent.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(20);
  expect(steps[0].startTime).toEqual([1, 100000000]);
  expect(steps[0].attributes['loongsuite.trae_cn.request_to_first_token_ns']).toBe(400000000);
  expect(agent.attributes['gen_ai.response.time_to_first_token']).toBe(500000000);
  expect(steps[0].attributes['gen_ai.input.messages']).toBe('shared prompt');
  expect(steps[0].attributes['agent.trae-cn.hub.total_tokens_observed']).toBe(30);
  const models = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
  expect(models.map(m => m.attributes['gen_ai.response.id'])).toEqual(rounds.map(r => r.id));
  expect(tool.parentSpanId).toBe(steps[0].spanContext().spanId);
  expect(tool.attributes['loongsuite.trae_cn.stream_request_id']).toBe('stream');
  expect(tool.attributes['loongsuite.trae_cn.history_id']).toBeUndefined();
  for (const [i, model] of models.entries()) {
    const round = steps[i + 1];
    expect(round.parentSpanId).toBe(agent.spanContext().spanId);
    expect(round.attributes['gen_ai.step.id']).toBe(rounds[i].id);
    expect(model.attributes['gen_ai.step.id']).toBe(rounds[i].id);
    expect(model.parentSpanId).toBe(round.spanContext().spanId);
    expect(model.attributes['gen_ai.input.messages']).toBeUndefined();
  }
  expect(models.every(s => s.attributes['gen_ai.usage.total_tokens'] === undefined)).toBe(true);
});

it('exports only model spans with both messages and keeps observable tools', () => {
  const message = (part: object) => JSON.stringify([{ role: 'assistant', parts: [part] }]);
  const span = (kind: string, id: string, parentSpanId?: string, input?: string, output?: string) => ({
    spanContext: () => ({ spanId: id }), parentSpanId, attributes: { 'gen_ai.span.kind': kind,
      'gen_ai.input.messages': input, 'gen_ai.output.messages': output },
  }) as unknown as ReadableSpan;
  const text = message({ type: 'text', content: 'prompt' });
  const steps = ['1', '2', '3'].map(id => span('STEP', id, 'agent'));
  const models = [span('LLM', 'a', '1', text, message({ type: 'text', content: '  ' })),
    span('LLM', 'b', '2', '[]', text), span('LLM', 'c', '3', text, message({ type: 'tool_call', name: 'Read' }))];
  const tool = span('TOOL', 'tool', '2');
  const stream = span('STEP', 'stream', 'agent');
  expect(omitEmptyTraeModelSpans([stream, steps[2], models[2]])).toEqual([steps[2], models[2]]);
  expect(omitEmptyTraeModelSpans([...steps, ...models, stream, tool])).toEqual([steps[1], steps[2], models[2], tool]);
});

it('retains one complete turn when shared history cannot supply a complete model span', () => {
  const span = (kind: string, id: string, parentSpanId?: string) => ({
    name: kind, spanContext: () => ({ spanId: id, traceId: 'a'.repeat(32) }), parentSpanId,
    startTime: [1, 0], endTime: [4, 0], attributes: { 'gen_ai.span.kind': kind },
  }) as unknown as ReadableSpan;
  const agent = span('AGENT', 'agent'), step = span('STEP', 'step', 'agent');
  const llm = span('LLM', 'model', 'step'), tool = span('TOOL', 'tool', 'step');
  tool.attributes['gen_ai.tool.call.id'] = 'call_one';
  const body = (role: string, content: string) => JSON.stringify([{ role, parts: [{ type: 'text', content }] }]);
  llm.attributes['gen_ai.input.messages'] = body('user', 'build a report');
  llm.attributes['gen_ai.output.messages'] = body('assistant', 'report built');
  const rounds = ['a', 'b'].map(c => ({ id: c.repeat(24), at: '2000000000', request: 'stream',
    initial: true, shared: true, toolIds: ['call_one'] }));
  const records = [{ 'event.name': 'llm.response', span_id: 'model',
    'loongsuite.trae_cn.model_responses': rounds }] as unknown as AgentActivityEntry[];
  const result = omitEmptyTraeModelSpans(expandTraeHistory(records, [agent, step, llm, tool]));
  expect(result.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toEqual([]);
  expect(agent.attributes['gen_ai.output.messages']).toBe(body('assistant', 'report built'));
  expect(result.find(s => s.spanContext().spanId === tool.parentSpanId)?.attributes['loongsuite.trae_cn.stream_request_id']).toBe('stream');
});

it.each([
  { scenario: 'a shared terminal stream', shared: true },
  { scenario: 'a uniquely matched terminal stream', shared: false },
  { scenario: 'a terminal stream with an early header', shared: false, headersAt: '500000000' },
])('exports the final answer once when an attributable tool round precedes $scenario', ({ shared, headersAt }) => {
  const span = (kind: string, id: string, parentSpanId?: string) => ({
    name: kind, spanContext: () => ({ spanId: id, traceId: 'a'.repeat(32) }), parentSpanId,
    startTime: [1, 0], endTime: [4, 0], attributes: { 'gen_ai.span.kind': kind, 'gen_ai.agent.name': 'trae-cn' },
  }) as unknown as ReadableSpan;
  const agent = span('AGENT', 'agent'), step = span('STEP', 'step', 'agent');
  const llm = span('LLM', 'model', 'step'), tool = span('TOOL', 'tool', 'step');
  Object.assign(tool, { startTime: [2, 100], endTime: [2, 500000000] });
  tool.attributes['gen_ai.tool.call.id'] = 'call_one';
  tool.attributes['gen_ai.tool.call.result'] = 'source found';
  llm.attributes['gen_ai.input.messages'] = JSON.stringify([{ role: 'user', parts: [
    { type: 'text', content: 'build a report' },
  ] }]);
  llm.attributes['gen_ai.output.messages'] = JSON.stringify([{ role: 'assistant', parts: [
    { type: 'tool_call', name: 'Read', id: 'call_one' }, { type: 'text', content: 'report built' },
  ] }]);
  Object.assign(llm.attributes, {
    'gen_ai.usage.input_tokens': 20,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.usage.total_tokens': 25,
    'agent.trae-cn.hub.total_tokens_observed': 25,
  });
  const firstRound = {
    id: 'a'.repeat(24), at: '2000000000', headersAt, request: 'unique', initial: true, toolIds: ['call_one'],
    input: 12, output: 3,
  };
  const terminalRounds = (shared ? ['b', 'c'] : ['b']).map(c => ({
    id: c.repeat(24), at: '3000000000', request: 'terminal', shared, continuation: 'unique', terminal: true, toolIds: [],
  }));
  const records = [{ 'event.name': 'llm.response', span_id: 'model',
    'loongsuite.trae_cn.model_responses': [firstRound, ...terminalRounds] }] as unknown as AgentActivityEntry[];

  const result = omitEmptyTraeModelSpans(expandTraeHistory(records, [agent, step, llm, tool]));
  const nanos = ([seconds, ns]: [number, number]) => String(BigInt(seconds) * 1_000_000_000n + BigInt(ns));
  const [trace] = buildTraces(result.map(s => ({
    ...s.spanContext(), parentSpanId: s.parentSpanId, name: s.name, attributes: s.attributes,
    startTimeUnixNano: nanos(s.startTime), endTimeUnixNano: nanos(s.endTime),
  })));
  expect(validateTime(trace, { timeRules: [] }).filter((check: { status: string }) => check.status === 'error')).toEqual([]);
  const models = result.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
  const finalModels = models.filter(s => String(s.attributes['gen_ai.output.messages']).includes('report built'));
  expect(finalModels).toHaveLength(shared ? 0 : 1);
  if (shared) {
    expect(agent.attributes['gen_ai.output.messages']).toBe(llm.attributes['gen_ai.output.messages']);
    expect(models).not.toContain(llm);
  } else {
    expect(models).not.toContain(llm);
    expect(finalModels[0].attributes['gen_ai.response.id']).toBe(terminalRounds[0].id);
  }
  const firstModel = models.find(s => s.attributes['gen_ai.response.id'] === firstRound.id);
  expect(firstModel?.parentSpanId).toBe(tool.parentSpanId);
  expect(firstModel?.startTime).toEqual([2, 0]);
  expect(firstModel?.attributes['loongsuite.trae_cn.timing_source']).toBeUndefined();
  expect(firstModel?.attributes['gen_ai.usage.total_tokens']).toBe(15);
  expect(agent.attributes['gen_ai.usage.total_tokens']).toBe(25);
  expect(agent.attributes['agent.trae-cn.hub.total_tokens_observed']).toBe(25);
  expect(models.every(s => s.parentSpanId !== undefined &&
    result.some(parent => parent.spanContext().spanId === s.parentSpanId))).toBe(true);
});
