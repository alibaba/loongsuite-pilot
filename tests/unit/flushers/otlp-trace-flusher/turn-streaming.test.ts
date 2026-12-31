import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexTurnJournal } from '../../../../src/flushers/codex-turn-journal.js';
import { projectLogEntry } from '../../../../src/normalization/entry-builder.js';
import { INVOCATION_SPAN_KEYS } from '../../../../src/normalization/invocation-span-attributes.js';
import { SpanKind } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import * as stream from '../../../../src/flushers/turn-stream.js';
import { CURSOR_SESSION_TOOLS, type AgentActivityEntry } from '../../../../src/types/index.js';

function turn(count = 40, delegated = false, agent = 'openclaw'): AgentActivityEntry[] {
  const base = { trace_id: '1234567890abcdef1234567890abcdef', 'gen_ai.turn.id': 'long-turn',
    'gen_ai.agent.type': agent, 'gen_ai.agent.id': 'main', 'gen_ai.agent.name': 'test-agent',
    'gen_ai.session.id': 'session', 'user.id': 'test-user', 'gen_ai.provider.name': 'test',
    ...(delegated ? { 'gen_ai.agent.scope': 'subagent', parent_span_id: '1111111111111111' } : {}) };
  const event = (name: string, time: number, fields = {}) => ({ ...base, 'event.name': name,
    'event.id': `event-${time}`, time_unix_nano: `${1700000000000 + time}000000`, ...fields } as AgentActivityEntry);
  const message = (role: string, text: string) => [{ role, parts: [{ type: 'text', content: text }] }];
  const records = [event('other', 0, { 'agent.openclaw.hook': 'before_agent_run',
    'gen_ai.input.messages_delta': message('user', 'task') })];
  for (let i = 0; i < count; i++) {
    const common = { 'gen_ai.step.id': `step_${i}`, 'gen_ai.response.id': `response-${i}` };
    records.push(event('llm.request', i * 100 + 1, { ...common, span_id: (i + 1).toString(16).padStart(16, '0'),
      'gen_ai.request.model': 'test-model', 'gen_ai.react.round': i,
      'gen_ai.input.messages_delta': message('user', `delta-${i}`),
      ...(i === 0 || i === 20 ? { 'gen_ai.input.messages': message('user', `anchor-${i}`) } : {}),
      ...(i === count - 1 ? { 'test.late': 'available-at-conversion' } : {}),
      ...(i === 10 ? { 'gen_ai.system_instructions': [{ type: 'text', content: 'late-system' }],
        'gen_ai.tool.definitions': [{ type: 'function', name: 'read', description: 'read data' }] } : {}),
    }), event('llm.response', i * 100 + 2, { ...common, span_id: (i + 1).toString(16).padStart(16, '0'),
      'gen_ai.response.model': 'test-model', 'gen_ai.response.finish_reasons': ['tool_calls'],
      'gen_ai.output.messages': message('assistant', `output-${i}`),
      'gen_ai.usage.input_tokens': 100 + i, 'gen_ai.usage.output_tokens': 10 + i,
      'gen_ai.usage.total_tokens': 110 + 2 * i, 'gen_ai.usage.reasoning_tokens': i,
      'gen_ai.usage.cache_read.input_tokens': 1, 'gen_ai.usage.cache_creation.input_tokens': 2,
    }), event('tool.call', i * 100 + 3, { ...common, span_id: (i + 10000).toString(16).padStart(16, '0'),
      'gen_ai.tool.name': 'read', 'gen_ai.tool.call.id': `tool-${i}`, 'gen_ai.tool.call.arguments': { path: `file-${i}` },
      'gen_ai.skill.name': 'reader',
    }), event('tool.result', i * 100 + 4, { ...common, span_id: (i + 10000).toString(16).padStart(16, '0'),
      'gen_ai.tool.name': 'read', 'gen_ai.tool.call.id': `tool-${i}`, 'gen_ai.tool.call.result': { text: `result-${i}` },
      'tool.result.status': i === 5 ? 'failure' : 'success', ...(i === 5 ? { 'error.type': 'TestToolFailure' } : {}),
    }));
  }
  // A tool result beyond the stream grace window must remain with its real step.
  const late = records.splice(4, 1)[0];
  late['test.precedence'] = 'late-tool-result';
  records[4]['test.precedence'] = 'earlier-source-record';
  records.push(late, event('other', count * 100 + 5, { 'agent.openclaw.hook': 'llm_output', 'gen_ai.turn.end': true }));
  return records;
}

async function collect(records: AgentActivityEntry[], batch = false, maxExportBatchBytes = 5000, prefixes = ['test.'],
  journal?: CodexTurnJournal, captureMessageContent?: boolean, captureToolDefinitions = true) {
  const spans: ReadableSpan[][] = [];
  if (batch) vi.spyOn(stream, 'planTurnStream').mockReturnValueOnce(undefined);
  const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'stream-test',
    maxExportBatchBytes, captureMessageContent,
    agents: { cursor: { captureMessageContent: true, captureToolDefinitions } },
    spanAttributePassthroughPrefixes: prefixes, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }] },
    undefined, () => ({ export(batch, callback) { spans.push([...batch]); callback({ code: 0 }); }, shutdown: async () => {} }), journal);
  try { await flusher.sendBatch(records); } finally { await flusher.shutdown(); }
  return spans;
}

function snapshot(spans: ReadableSpan[]) {
  const byId = new Map(spans.map(s => [s.spanContext().spanId, s]));
  const key = (s: ReadableSpan) => `${s.attributes['gen_ai.span.kind']}:${s.attributes['gen_ai.response.id'] ?? s.attributes['gen_ai.tool.call.id'] ?? s.attributes['gen_ai.react.round'] ?? ''}`;
  return spans.map(s => ({ key: key(s), name: s.name, trace: s.spanContext().traceId,
    parent: byId.has(s.parentSpanId!) ? key(byId.get(s.parentSpanId!)!) : s.parentSpanId,
    kind: s.kind, start: s.startTime, end: s.endTime, status: s.status,
    resource: Object.fromEntries(Object.entries(s.resource.attributes).filter(([key]) => key !== 'service.instance.id').sort(([a], [b]) => a.localeCompare(b))),
    scope: s.instrumentationLibrary,
    attributes: Object.fromEntries(Object.entries(s.attributes).sort(([a], [b]) => a.localeCompare(b))),
  })).sort((a, b) => a.key.localeCompare(b.key));
}

afterEach(() => vi.restoreAllMocks());

describe('Invocation attributes', () => {
  it.each([false, true])('exports explicit attributes without matching prefixes (batch=%s)', async batch => {
    const attrs = {
      'agentcore.task_id': 'T1', 'example.team': 'a, b', 'example.labels': '["a,b","c"]',
      'request.model': 'caller-model', 'provider.name': 'caller-provider',
    };
    const records = turn(3).map(record => ({
      ...record, ...attrs, 'native.extra': 'optional', 'native.unselected': 'hidden',
      [INVOCATION_SPAN_KEYS]: [...Object.keys(attrs), 'span_id', 'gen_ai.unapproved', 'bad.token', 'missing'],
      'gen_ai.unapproved': 'private', 'bad.token': 'private',
    }));
    const log = projectLogEntry(records[0]);
    expect(log).toMatchObject(attrs);
    expect(log[INVOCATION_SPAN_KEYS]).toBeUndefined();
    for (const prefixes of [[], ['native.extra']]) {
      const spans = (await collect(records, batch, 4096, prefixes)).flat();
      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) {
        expect(span.attributes).toMatchObject(attrs);
        if (span.attributes['gen_ai.span.kind'] === 'LLM') {
          expect(span.attributes['gen_ai.request.model']).toBe('test-model');
          expect(span.attributes['gen_ai.provider.name']).toBe('test');
        }
        expect(span.attributes['native.extra']).toBe(prefixes.length ? 'optional' : undefined);
        for (const key of [INVOCATION_SPAN_KEYS, 'native.unselected', 'span_id', 'gen_ai.unapproved', 'bad.token']) {
          expect(span.attributes[key]).toBeUndefined();
        }
      }
    }
  });

  it('keeps unmarked native and legacy keys opt-in', async () => {
    const records = turn(3).map(record => ({ ...record, 'agentcore.task_id': 'legacy', 'opencode.message.id': 'msg' }));
    const spans = (await collect(records, false, 4096, [])).flat();
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.attributes['agentcore.task_id']).toBeUndefined();
      expect(span.attributes['opencode.message.id']).toBeUndefined();
    }
  });

  it.each([false, true])('preserves task fields and native span kinds (batch=%s)', async batch => {
    const task = {
      'agentcore.task_id': 'main-1',
      'agentcore.subtask_id': 'task-1',
      'agentcore.task_name': 'Review, test = done',
      'agentcore.subtask_depends_on': '["B1","B2"]',
    };
    const records = turn(3).map(record => ({ ...record, ...task }));
    const spans = (await collect(records, batch, 4096, ['agentcore.', 'gen_ai.'])).flat();
    const agent = spans.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
    expect(agent?.kind).toBe(SpanKind.CLIENT);
    expect(agent?.attributes).toMatchObject(task);
    expect(spans.every(span => span.attributes['gen_ai.task.id'] === undefined)).toBe(true);

    const explicit = records.map(record => ({ ...record, 'gen_ai.task.id': 'multica-1' }));
    const combined = (await collect(explicit, batch, 4096, ['agentcore.'])).flat();
    expect(combined.length).toBe(spans.length);
    for (const span of combined) {
      expect(span.attributes).toMatchObject({ ...task, 'gen_ai.task.id': 'multica-1' });
    }
  });
});

describe('Shared completed-turn streaming', () => {
  it.each([false, true])('preserves batch spans, complete inputs and token aggregates (delegated=%s)', async delegated => {
    const records = turn(40, delegated);
    const before = JSON.stringify(records);
    const expected = (await collect(records, true)).flat();
    const batches = await collect(records);
    const actual = batches.flat();
    expect(snapshot(actual)).toEqual(snapshot(expected));
    expect(JSON.stringify(records)).toBe(before);
    expect(actual).toHaveLength(delegated ? 121 : 122);
    expect(batches.length).toBeGreaterThan(1);
    expect(new Set(actual.map(s => s.spanContext().spanId)).size).toBe(actual.length);
    const agent = actual.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT')!;
    expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(4780);
    expect(agent.attributes['gen_ai.usage.output_tokens']).toBe(1180);
    expect(agent.attributes['gen_ai.usage.reasoning_tokens']).toBe(780);
    expect(agent.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(40);
    expect(agent.attributes['gen_ai.usage.cache_creation.input_tokens']).toBe(80);
  });

  it.each(['claude-code', 'opencode', 'hermes', 'codex', 'qoder', 'qoder-cn', 'qwen-code-cli', 'grok-build', 'copilot', 'dsh', 'cursor'])(
    'preserves the %s adapter under bounded export batches', async agent => {
      const records = turn(40, false, agent);
      const before = JSON.stringify(records);
      const expected = (await collect(records, true)).flat();
      const planner = vi.spyOn(stream, 'planTurnStream');
      const actual = (await collect(records)).flat();
      expect(planner.mock.results.some(result => typeof result.value === 'function')).toBe(true);
      expect(snapshot(actual)).toEqual(snapshot(expected));
      expect(JSON.stringify(records)).toBe(before);
      expect(actual.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(40);
    },
  );

  it.each([false, true])('preserves native Codex IDs and delegation on replay (delegated=%s)', async delegated => {
    const records = turn(40, delegated, 'codex').map(record => ({ ...record,
      'agent.codex.transcript_turn_id': 'native-turn',
      ...(delegated ? { 'agent.codex.delegated': true, 'agent.codex.parent_span_id': '1111111111111111' } : {}),
    }));
    const expected = (await collect(records, true)).flat();
    const actual = (await collect(records)).flat();
    expect(actual.map(span => span.spanContext().spanId).sort()).toEqual(expected.map(span => span.spanContext().spanId).sort());
    expect(snapshot(actual)).toEqual(snapshot(expected));
  });

  it.each(['batch', 'stream', 'private'])('keeps the available Codex tools local to their request (%s)', async mode => {
    const records = turn(5, false, 'codex');
    const requests = records.filter(r => r['event.name'] === 'llm.request');
    const tools = 'gen_ai.tool.definitions';
    const source = 'agent.codex.tool_definitions_source';
    const schemas = [[{ name: 'read' }], [{ name: 'search' }], [], undefined, [{ name: 'fallback' }]];
    const sources = ['request', 'rollout', 'request', undefined, undefined];
    requests.forEach((r, i) => Object.assign(r, { [tools]: schemas[i], [source]: sources[i] }));
    const before = JSON.stringify(records);
    const spans = (await collect(records, mode === 'batch', 1024, ['agent.codex.'], undefined, mode !== 'private')).flat();
    expect(JSON.stringify(records)).toBe(before);
    const llms = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(requests.length);
    for (const span of spans) {
      const index = mode === 'private' || !llms.includes(span) ? -1
        : requests.findIndex(r => r['gen_ai.response.id'] === span.attributes['gen_ai.response.id']);
      expect(span.attributes[tools]).toBe(JSON.stringify(schemas[index]));
      expect(span.attributes[source]).toBe(sources[index]);
    }
  });

  it('omits ambiguous Codex catalogs when two steps reuse a response ID', async () => {
    const records = turn(2, false, 'codex');
    for (const record of records) {
      if (record['gen_ai.response.id']) record['gen_ai.response.id'] = 'shared';
      if (record['event.name'] === 'llm.request') Object.assign(record, {
        'gen_ai.tool.definitions': [{ name: 'private' }], 'agent.codex.tool_definitions_source': 'request',
      });
    }
    const spans = (await collect(records)).flat();
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(2);
    expect(spans.some(s => s.attributes['gen_ai.tool.definitions'] != null)).toBe(false);
  });

  it('batches a short compatible turn once while draining SDK callbacks', async () => {
    const batches = await collect(turn(2, false, 'claude-code'), false, 1024 * 1024);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(8);
  });

  it('awaits each export without retaining completed steps behind a slow backend', async () => {
    let active = 0, peak = 0, count = 0;
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'slow-stream',
      maxExportBatchBytes: 5000,
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }] }, undefined,
      () => ({ export(spans, callback) {
        active++; peak = Math.max(peak, active); count += spans.length;
        setTimeout(() => { active--; callback({ code: 0 }); }, 1);
      }, shutdown: async () => {} }));
    try { await flusher.sendBatch(turn()); } finally { await flusher.shutdown(); }
    expect(peak).toBe(1);
    expect(count).toBe(122);
  });

  it('drains SDK completion callbacks even when the remote exporter completes synchronously', async () => {
    let pending = 0, peak = 0;
    const original = InMemorySpanExporter.prototype.export;
    vi.spyOn(InMemorySpanExporter.prototype, 'export').mockImplementation(function(spans, callback) {
      pending++; peak = Math.max(peak, pending);
      original.call(this, spans, result => { pending--; callback(result); });
    });
    await collect(turn(80));
    expect(peak).toBeLessThanOrEqual(8);
    expect(pending).toBe(0);
  });

  it('keeps batch handling for inline children and response order that the stream cannot preserve', async () => {
    const records = turn();
    const handler = {} as any;
    const response = records.splice(2, 1)[0];
    records.splice(records.length - 1, 0, response);
    expect(stream.planTurnStream(records, { handler, passthroughKeys: [] })).toBeUndefined();
    const inline = turn();
    inline[2] = { ...inline[2], 'gen_ai.agent.scope': 'subagent', 'gen_ai.subagent.parent_tool_call.id': 'tool-0' };
    expect(stream.planTurnStream(inline, { handler, passthroughKeys: [] })).toBeUndefined();
  });

  it.each([
    { tied: false, anchored: false, ordered: false },
    { tied: true, anchored: false, ordered: false },
    { tied: true, anchored: true, ordered: false },
    { tied: false, anchored: false, ordered: true },
    { tied: true, anchored: false, ordered: true },
  ])('preserves source request order with an early tool event (%j)', async ({ tied, anchored, ordered }) => {
    const common = { trace_id: '1234567890abcdef1234567890abcdef', 'gen_ai.agent.type': 'qoder',
      'gen_ai.agent.name': 'test-agent', 'gen_ai.session.id': 'session', 'gen_ai.turn.id': 'request-order',
      'user.id': 'test-user', 'gen_ai.provider.name': 'test' };
    const start = BigInt(Date.now() - 10_000) * 1_000_000n;
    const message = (role: string, content: string) => [{ role, parts: [{ type: 'text', content }] }];
    const event = (name: string, time: number, fields: Record<string, unknown> = {}) => ({ ...common,
      'event.name': name, 'event.id': `${name}-${time}-${fields['gen_ai.step.id'] ?? 'control'}`,
      ...(fields['gen_ai.step.id'] ? { 'gen_ai.react.round': fields['gen_ai.step.id'] === 'A' ? 0 : 1 } : {}),
      time_unix_nano: String(start + BigInt(time) * 1_000_000n), ...fields } as AgentActivityEntry);
    const request = (step: string, time: number) => event('llm.request', time, { 'gen_ai.step.id': step,
      'gen_ai.response.id': `response-${step}`, 'gen_ai.request.model': 'test-model',
      'gen_ai.input.messages_delta': message('user', step) });
    const a = request('A', 5), b = request('B', tied ? 5 : 10);
    const records = [
      ...(anchored ? [event('other', 0, { 'gen_ai.input.messages_delta': message('user', 'task') })] : []),
      // Arrival order can differ from source time; opening A does not make its request first.
      event('tool.call', 21, { 'gen_ai.step.id': 'A', 'gen_ai.tool.call.id': 'tool-A',
        'gen_ai.tool.name': 'read', 'gen_ai.tool.call.arguments': { path: 'test.txt' } }),
      ...(ordered ? [a, b] : [b, a]),
      event('llm.response', 20, { 'gen_ai.step.id': 'A', 'gen_ai.response.id': 'response-A',
        'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'tool_call', id: 'tool-A',
          name: 'read', arguments: { path: 'test.txt' } }] }],
        'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 10 }),
      event('tool.result', 22, { 'gen_ai.step.id': 'A', 'gen_ai.tool.call.id': 'tool-A',
        'gen_ai.tool.name': 'read', 'gen_ai.tool.call.result': { text: 'result' } }),
      event('llm.response', 30, { 'gen_ai.step.id': 'B', 'gen_ai.response.id': 'response-B',
        'gen_ai.output.messages': message('assistant', 'done'),
        'gen_ai.usage.input_tokens': 200, 'gen_ai.usage.output_tokens': 20 }),
      event('other', 40, { 'gen_ai.turn.end': true }),
    ];
    const before = JSON.stringify(records);
    const expected = (await collect(records, true)).flat();
    const actual = (await collect(records)).flat();
    // Compare the full output before checking the planner so a regression exposes changed data.
    expect(snapshot(actual)).toEqual(snapshot(expected));
    expect(typeof stream.planTurnStream(records, { handler: {} as any, passthroughKeys: [] })).toBe(ordered ? 'function' : 'undefined');
    const inputs = (span: ReadableSpan) => JSON.parse(span.attributes['gen_ai.input.messages'] as string);
    for (const span of actual.filter(s => ['ENTRY', 'AGENT'].includes(String(s.attributes['gen_ai.span.kind'])))) {
      expect(inputs(span)).toEqual(message('user', anchored ? 'task' : ordered ? 'A' : 'B'));
    }
    const llms = new Map(actual.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM').map(s => [s.attributes['gen_ai.response.id'], s]));
    expect(inputs(llms.get('response-A')!)).toEqual(tied && !ordered ? [...message('user', 'B'), ...message('user', 'A')] : message('user', 'A'));
    expect(inputs(llms.get('response-B')!)).toEqual(tied && !ordered ? message('user', 'B') : [...message('user', 'A'), ...message('user', 'B')]);
    expect(JSON.stringify(records)).toBe(before);
  });

  it('preflights missing steps, legacy multi-request steps and late parent metadata before emission', async () => {
    const missing = turn(); delete missing[1]['gen_ai.step.id'];
    const merged = turn();
    for (const record of merged) if (record['gen_ai.step.id'] === 'step_1') record['gen_ai.step.id'] = 'step_0';
    const lateIdentity = turn();
    for (const record of lateIdentity) if (record['gen_ai.step.id'] === 'step_0' || record['event.name'] === 'other') delete record['user.id'];
    const handler = {} as any;
    for (const records of [missing, merged, lateIdentity]) {
      expect(stream.planTurnStream(records, { handler, passthroughKeys: [] })).toBeUndefined();
      expect(snapshot((await collect(records)).flat())).toEqual(snapshot((await collect(records, true)).flat()));
    }
  });

  it.each(['openclaw', 'qoder'])('isolates a failed streamed batch and the following %s turn on every endpoint', async agentType => {
    const received = new Map<string, ReadableSpan[]>();
    let attempts = 0;
    let failedSpans = 0;
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'fanout-stream',
      maxExportBatchBytes: 5000,
      endpoints: [{ name: 'a', endpoint: 'http://127.0.0.1:4318' }, { name: 'b', endpoint: 'http://127.0.0.1:4319' }] }, undefined,
      ({ name }) => ({ export(spans, callback) {
        received.set(name, [...received.get(name) ?? [], ...spans]);
        const fail = name === 'a' && ++attempts === 4;
        if (fail) failedSpans += spans.length;
        callback(fail ? { code: 1, error: new Error('synthetic rejection') } : { code: 0 });
      }, shutdown: async () => {} }));
    const failed = vi.spyOn(flusher as any, 'writeFailedLog').mockResolvedValue(undefined);
    const next = turn(2, false, agentType).map(r => ({ ...r, trace_id: 'abcdef1234567890abcdef1234567890', 'gen_ai.turn.id': 'next-turn' }));
    try {
      await flusher.sendBatch(turn(40, false, agentType));
      await flusher.sendBatch(next);
    } finally { await flusher.shutdown(); }
    expect(failed).toHaveBeenCalledTimes(1);
    for (const spans of received.values()) {
      expect(spans).toHaveLength(130);
      expect(new Set(spans.map(s => `${s.spanContext().traceId}:${s.spanContext().spanId}`)).size).toBe(130);
      const agent = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT'
        && s.spanContext().traceId === 'abcdef1234567890abcdef1234567890')!;
      expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(201);
      expect(agent.attributes['gen_ai.usage.reasoning_tokens']).toBe(agentType === 'openclaw' ? 1 : undefined);
    }
    expect(failedSpans).toBeGreaterThan(0);
    expect(flusher.getEndpointCounters().get('a')?.outFailed).toBe(failedSpans);
    expect(flusher.getEndpointCounters().get('b')?.outFailed).toBe(0);
  });

  it('backpressures repeated export failures through failed-log persistence', async () => {
    let active = 0, peak = 0, persisted = 0;
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'failed-stream',
      maxExportBatchBytes: 5000, endpoints: [{ name: 'failed', endpoint: 'http://127.0.0.1:4318' }] }, undefined,
      () => ({ export(_spans, callback) { callback({ code: 1, error: new Error('synthetic unavailable') }); }, shutdown: async () => {} }));
    vi.spyOn(flusher as any, 'writeFailedLog').mockImplementation(async (...args: any[]) => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      persisted += args[2].length;
      active--;
    });
    try { await flusher.sendBatch(turn(40, false, 'claude-code')); } finally { await flusher.shutdown(); }
    expect(peak).toBe(1);
    expect(active).toBe(0);
    expect(persisted).toBe(122);
  });

  it('flush waits for a completed turn already exporting through sendBatch', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const received: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'flush-stream',
      endpoints: [{ endpoint: 'http://127.0.0.1:4318' }] }, undefined, () => ({
      export(spans, callback) {
        entered();
        void barrier.then(() => { received.push(...spans); callback({ code: 0 }); });
      }, shutdown: async () => {},
    }));
    const sending = flusher.sendBatch(turn(2));
    await started;
    let flushed = false;
    const flushing = flusher.flush().then(() => { flushed = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(flushed).toBe(false);
    release();
    await Promise.all([sending, flushing]);
    expect(received).toHaveLength(8);
    await flusher.shutdown();
  });
});

it.each([false, true])('exports Cursor session tools without metadata (batch=%s)', async batch => {
  const records = turn(3, false, 'cursor-cli');
  Object.assign(records.find(r => r['event.name'] === 'llm.request')!, {
    'gen_ai.tool.definitions': [{ type: 'function', name: 'docs.lookup' }],
    [CURSOR_SESSION_TOOLS]: true,
  });
  const spans = (await collect(records, batch, 65536, ['agent.cursor.'])).flat();
  expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(3);
  for (const { attributes } of spans) {
    if (attributes['gen_ai.span.kind'] === 'LLM') expect(attributes['gen_ai.tool.definitions']).toContain('docs.lookup');
    expect(Object.keys(attributes).join(' ')).not.toContain('agent.cursor.tool_definitions_');
  }
});

describe('Spilled Codex turns', () => {
  it.each(['completed', 'interrupted'])('pages complete steps and preserves late results and usage (%s)', async status => {
    const root = await mkdtemp(join(tmpdir(), 'codex-pages-'));
    const journal = new CodexTurnJournal(root);
    const records = turn(36, false, 'codex');
    Object.assign(records[1], { 'gen_ai.tool.definitions': [], 'agent.codex.tool_definitions_source': 'request' });
    records.at(-1)!['agent.codex.turn_status'] = status;
    const instructions = [{ type: 'text', content: '共享'.repeat(3072) }];
    for (const r of records) {
      if (r['event.name'] !== 'llm.request') continue;
      r['gen_ai.system_instructions'] = instructions;
      // Always cross the spill threshold. Exercise both explicit and
      // delta-only requests, including a late tool result in the final batch.
      if (status === 'completed') r['gen_ai.input.messages'] = r['gen_ai.input.messages_delta'];
      r['gen_ai.input.messages_delta'] = [{ role: 'user', parts: [{ type: 'text', content: 'd'.repeat(300) }] }];
    }
    for (const r of records) {
      if (r['event.name'] === 'tool.result') r['gen_ai.tool.call.result'] = { text: '界'.repeat(80 * 1024) };
    }
    const factory = vi.spyOn(journal, 'turnReader');
    try {
      const expected = (await collect(records, false, 1024 * 1024)).flat();
      const actual = (await collect(records, false, 1024 * 1024, ['test.'], journal)).flat();
      expect(snapshot(actual)).toEqual(snapshot(expected));
      expect(actual).toHaveLength(110);
      const marked = actual.filter(s => s.attributes['agent.codex.turn_status'] === 'interrupted');
      expect(marked.map(s => s.attributes['gen_ai.span.kind']).sort()).toEqual(status === 'interrupted' ? ['AGENT', 'ENTRY'] : []);
      expect(actual.filter(s => s.attributes['agent.codex.tool_definitions_source'])
        .map(s => s.attributes['gen_ai.tool.definitions'])).toEqual(['[]']);
      expect(factory).toHaveBeenCalledOnce();
      const reader = factory.mock.results[0].value;
      expect(reader.deferredBytes).toBeGreaterThan(8 * 1024 * 1024);
      expect(reader.maxStepBytes).toBeGreaterThan(200 * 1024);
      expect(reader.maxStepBytes).toBeLessThan(512 * 1024);
      expect(await journal.isAcknowledged(records[0])).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe('Cursor observed tools', () => {
  function calls(agent: string) {
    const records = turn(3, false, agent);
    let step = 0;
    for (const r of records) {
      if (r['gen_ai.tool.call.id'] === 'tool-1') r['gen_ai.tool.name'] = 'search';
      if (r['event.name'] !== 'llm.response') continue;
      if (step === 2) continue;
      const name = step === 1 ? 'search' : 'read';
      r['gen_ai.output.messages'] = [{ role: 'assistant', parts: [
        { type: 'tool_call', name, id: 'tool-' + step++, arguments: {} },
        { type: 'tool_call', name: 'unmatched', id: 'missing', arguments: {} },
      ] }];
    }
    return records;
  }

  function discoveryTurn() {
    const records = calls('cursor-cli');
    Object.assign(records[1], {
      'gen_ai.tool.definitions': [{ type: 'function', name: 'Read' }],
      [CURSOR_SESSION_TOOLS]: true,
    });
    const tool = { tool: 'Read', description: 'Open a file', inputSchema: { type: 'object' } };
    const response = { mode: 'namespace', namespace: 'cursor', tools: [tool] };
    const call = { type: 'tool_call', id: 'lookup', name: 'GetDynamicTools', arguments: { namespace: 'cursor' } };
    const result = { type: 'tool_call_response', id: 'lookup', response };
    const request = records.filter(r => r['event.name'] === 'llm.request')[1];
    request['gen_ai.input.messages'] = [
      { role: 'assistant', parts: [call] }, { role: 'tool', parts: [result] },
    ];
    return { records, call, result };
  }

  it.each([true, false])('enriches names only after matching discovery (batch=%s)', async batch => {
    const { records, result } = discoveryTurn();
    if (batch) Object.assign(result, { response: JSON.stringify(result.response) });
    const spans = (await collect(records, batch)).flat().filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    const tools = spans.map(s => JSON.parse(String(s.attributes['gen_ai.tool.definitions'])).filter(
      (t: { name: string }) => t.name === 'Read'));
    const name = { name: 'Read', type: 'function' };
    const full = { ...name, description: 'Open a file', parameters: { type: 'object' } };
    expect(tools).toEqual([[name], [full], [full]]);
  });

  it.each([true, false])('matches a named lookup without dropping earlier definitions (batch=%s)', async batch => {
    const { records, call, result } = discoveryTurn();
    const tool = { tool: 'ReadLints', description: 'Diagnostics', inputSchema: { type: 'object' } };
    const next = records.filter(r => r['event.name'] === 'llm.request')[2];
    next['gen_ai.input.messages'] = [
      { role: 'assistant', parts: [{ ...call, id: 'second', arguments: { namespace: 'cursor', toolName: tool.tool } }] },
      { role: 'tool', parts: [{ ...result, id: 'second', response: tool }] },
    ];
    const spans = (await collect(records, batch)).flat().filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    const definitions = spans.map(s => JSON.parse(String(s.attributes['gen_ai.tool.definitions'])));
    expect(JSON.stringify(definitions.slice(0, 2))).not.toContain('Diagnostics');
    expect(definitions[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Read', description: 'Open a file' }),
      { type: 'function', name: 'ReadLints', description: tool.description, parameters: tool.inputSchema },
    ]));
  });

  it.each(['namespace', 'named'])('respects capture policy for a %s lookup in visible history', async mode => {
    const { records, call, result } = discoveryTurn();
    if (mode === 'named') {
      const tool = result.response.tools[0];
      Object.assign(call.arguments, { toolName: tool.tool });
      Object.assign(result, { response: tool });
    }
    const [first, followup] = records.filter(r => r['event.name'] === 'llm.request');
    const user = { role: 'user', parts: [{ type: 'text', content: 'task' }] };
    first['gen_ai.input.messages'] = [user, ...followup['gen_ai.input.messages'] as unknown[], user];
    const spans = (await collect(records)).flat();
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'LLM')?.attributes['gen_ai.tool.definitions'])
      .toContain('Open a file');
    const disabled = (await collect(records, false, 5000, [], undefined, true, false)).flat();
    expect(disabled.map(s => s.attributes['gen_ai.tool.definitions']).join()).not.toContain('Open a file');
  });

  it('rejects unmatched, external and ambiguous discoveries', async () => {
    for (const change of [
      ({ result }) => { result.id = 'another'; },
      ({ call, result }) => {
        Object.assign(call.arguments, { toolName: 'Other' });
        Object.assign(result, { response: result.response.tools[0] });
      },
      ({ call }) => { call.arguments.namespace = 'external'; },
      ({ result }) => { result.response.tools.push(result.response.tools[0]); },
    ] as Array<(sample: ReturnType<typeof discoveryTurn>) => void>) {
      const sample = discoveryTurn();
      change(sample);
      const spans = (await collect(sample.records)).flat();
      expect(spans.map(s => s.attributes['gen_ai.tool.definitions']).join()).not.toContain('Open a file');
    }
  });

  it.each([false, true])('merges only missing calls into partial session namespaces (batch=%s)', async batch => {
    const records = calls('cursor-cli');
    Object.assign(records.find(r => r['event.name'] === 'llm.request')!, {
      'gen_ai.tool.definitions': [{ type: 'function', name: 'read' }, { type: 'function', name: 'docs.lookup' }],
      [CURSOR_SESSION_TOOLS]: true,
    });
    const spans = (await collect(records, batch, 65536, ['agent.cursor.'])).flat();
    for (const span of spans) expect(Object.keys(span.attributes).join(' ')).not.toContain('agent.cursor.tool_definitions_');
    const models = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    const names = ['read', 'docs.lookup'];
    expect(models.map(s => JSON.parse(String(s.attributes['gen_ai.tool.definitions'])).map((t: { name: string }) => t.name)))
      .toEqual([names, [...names, 'search'], [...names, 'search']]);
  });

  it.each(['cursor', 'cursor-cli'])('reports only observed names at each %s step in both conversion paths', async agent => {
    for (const batch of [false, true]) {
      const spans = (await collect(calls(agent), batch)).flat();
      const models = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
      const read = { type: 'function', name: 'read' };
      const search = { type: 'function', name: 'search' };
      expect(models.map(s => JSON.parse(String(s.attributes['gen_ai.tool.definitions']))))
        .toEqual([[read], [read, search], [read, search]]);
      for (const span of models) expect(Object.keys(span.attributes).join(' ')).not.toContain('agent.cursor.tool_definitions_');
      for (const span of spans.filter(s => !models.includes(s))) {
        expect(span.attributes['gen_ai.tool.definitions']).toBeUndefined();
      }
    }
  });

  it.each([true, false])('takes completed built-ins from visible history only (batch=%s)', async batch => {
    const records = calls('cursor-cli').filter(r => !r['event.name'].startsWith('tool.'));
    const call = (id: string, name: string) => ({ type: 'tool_call', id, name, arguments: {} });
    const result = (id: string) => ({ type: 'tool_call_response', id, response: 'ok' });
    const user = { role: 'user', parts: [{ type: 'text', content: 'task' }] };
    records[1]['gen_ai.input.messages'] = [
      user,
      { role: 'tool', parts: [result('g')] },
      { role: 'assistant', parts: [call('a', 'Read'), call('b', 'Glob'), call('c', 'server.lookup'),
        call('d', 'Shell'), call('e', 'Delete'), call('e', 'Grep'), call('f', 'Write'),
        call('g', 'WebSearch'), call(' ', 'StrReplace')] },
      { role: 'tool', parts: [result('b'), result('a'), result('c'), result('e'), result('f'), result('f'), result('g'), result(' ')] },
      user,
    ];
    const spans = (await collect(records, batch)).flat().filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    expect(spans).toHaveLength(3);
    for (const span of spans) {
      expect(JSON.parse(String(span.attributes['gen_ai.tool.definitions']))).toEqual([
        { type: 'function', name: 'Read' }, { type: 'function', name: 'Glob' },
      ]);
    }
  });

  it('skips mixed scopes and ambiguous call IDs', async () => {
    const records = calls('cursor');
    const call = records.find(r => r['event.name'] === 'tool.call')!;
    const conflict = { ...call, 'gen_ai.tool.name': 'another' };
    records.splice(records.indexOf(call), 0, conflict);
    const spans = (await collect(records)).flat();
    const first = spans.find(s => s.attributes['gen_ai.span.kind'] === 'LLM')!;
    expect(first.attributes['gen_ai.tool.definitions']).toBeUndefined();
    const mixed = calls('cursor');
    mixed.find(r => r['event.name'] === 'tool.call')!['gen_ai.agent.scope'] = 'subagent';
    expect((await collect(mixed)).flat().some(s => s.attributes['gen_ai.tool.definitions'])).toBe(false);
  });

  it('honors capture settings and preserves explicit definitions', async () => {
    for (const [content, tools] of [[false, true], [true, false]]) {
      const spans = await collect(calls('cursor-cli'), false, 5000, [], undefined, content, tools);
      expect(spans.flat().some(s => s.attributes['gen_ai.tool.definitions'] != null)).toBe(false);
    }
    const records = calls('cursor');
    const defs = [{ type: 'function', name: 'registered' }];
    records[1]['gen_ai.tool.definitions'] = defs;
    for (const span of (await collect(records)).flat().filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')) {
      expect(JSON.parse(String(span.attributes['gen_ai.tool.definitions']))).toEqual(defs);
    }
  });
});
