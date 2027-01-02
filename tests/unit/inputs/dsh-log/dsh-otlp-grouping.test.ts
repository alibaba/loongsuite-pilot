import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ExportResultCode } from '@opentelemetry/core';
import { SpanStatusCode } from '@opentelemetry/api';
import { TurnBoundaryProcessor } from '../../../../src/normalization/turn-boundary-processor.js';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher, type TraceExporterLike } from '../../../../src/flushers/otlp-trace-flusher.js';
import * as stream from '../../../../src/flushers/turn-stream.js';
import {
  newState,
  transformDshRecord,
  transformDshRecordEntries,
} from '../../../../src/inputs/dsh/dsh-event-transform.js';
import { ClientType } from '../../../../src/types/index.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import { projectLogEntry, serialiseLogEntry } from '../../../../src/normalization/entry-builder.js';
import { maskAgentActivityEntry } from '../../../../src/mask/entry-masker.js';
import { applyAgentContentPolicy, stripAgentMessageContent } from '../../../../src/normalization/agent-content-policy.js';

function transformTurn(
  sid: string,
  baseTime: number,
  identity: Record<string, unknown> = {},
  reasoningTokens = 0,
): AgentActivityEntry[] {
  const state = newState();
  const records: Record<string, unknown>[] = [
    { type: 'turn/start', sid, time: baseTime, data: { turn: 1 } },
    { type: 'step/start', sid, time: baseTime + 1, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      sid,
      time: baseTime + 2,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    },
    {
      type: 'request/header', sid, time: baseTime + 3,
      data: { header: { config: { provider: 'deepseek', model: 'deepseek-test' } } },
    },
    { type: 'request/context', sid, time: baseTime + 4, data: {} },
    {
      type: 'assistant/chunk', sid, time: baseTime + 5,
      data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'done' } },
    },
    {
      type: 'assistant/chunk', sid, time: baseTime + 6,
      data: { turn: 1, step: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } },
    },
    {
      type: 'assistant/message', sid, time: baseTime + 7,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'shared-response-id',
          content: [{ type: 'text', text: 'done' }],
          source: { provider: 'deepseek', model: 'deepseek-test' },
        },
        usage: {
          inputTokens: 3,
          outputTokens: 5,
          cacheReadTokens: 7,
          cacheWriteTokens: 11,
          reasoningTokens,
        },
      },
    },
  ];
  return records
    .map(record => transformDshRecord({ ...record, ...identity }, ClientType.Dsh, state))
    .filter((entry): entry is AgentActivityEntry => entry !== null);
}

interface SpanMessage {
  role?: string;
  parts?: Array<{ content?: string }>;
}

function readInputMessages(span: ReadableSpan): SpanMessage[] {
  return JSON.parse(String(span.attributes['gen_ai.input.messages'])) as SpanMessage[];
}

function messageText(message: SpanMessage): string {
  return message.parts?.map(part => part.content ?? '').join('') ?? '';
}

async function readFixture() {
  const fixture = await fs.readFile(path.resolve('tests/fixtures/dsh/dsh-probe-events-real.jsonl'), 'utf8');
  return fixture.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function transformFixture(records: Record<string, unknown>[]) {
  const state = newState();
  return records.flatMap(record => transformDshRecordEntries(record, ClientType.Dsh, state));
}

function compareSpanStart(a: ReadableSpan, b: ReadableSpan): number {
  return a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1];
}

describe('DSH event-to-span OTLP flow', () => {
  let captured: ReadableSpan[];
  let flusher: OtlpTraceFlusher;

  beforeEach(() => {
    captured = [];
    const exporter: TraceExporterLike = {
      export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
        captured.push(...spans);
        callback({ code: ExportResultCode.SUCCESS });
      },
      shutdown: () => Promise.resolve(),
    };
    flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'test', endpoint: 'http://localhost:4318/v1/traces', headers: {} }],
      protocol: 'http/protobuf',
      serviceName: 'dsh-test',
    }, undefined, () => exporter);
  });

  afterEach(async () => {
    await flusher.shutdown();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('keeps preset and explicit worker identities separate across sessions in a shared flusher', async () => {
    const cases = [
      ['a', 'standard', undefined],
      ['b', 'support', undefined],
      ['c', 'support', 'planner'],
      ['legacy', undefined, undefined],
    ] as const;
    for (const [sid, preset, worker] of cases) {
      const entries = transformTurn(sid, 1_800_000_000_000, {
        'agent.dsh.preset': preset,
        resourceAttributes: worker ? { 'agentteams.worker.name': worker } : undefined,
      });
      await flusher.sendBatch(entries);
    }
    await flusher.flush();
    expect(new Set(captured.map(span => span.spanContext().traceId)).size).toBe(cases.length);
    for (const [sid, preset, worker] of cases) {
      const spans = captured.filter(span => span.attributes['gen_ai.session.id'] === sid);
      expect(spans).toHaveLength(4);
      for (const span of spans) {
        expect(span.attributes['agent.dsh.preset']).toBe(preset);
        expect(span.attributes['gen_ai.agent.name']).toBe(worker ?? (preset ? `dsh:${preset}` : 'dsh'));
        expect(span.resource.attributes['gen_ai.agent.type']).toBe('dsh');
        expect(span.resource.attributes['agent.dsh.preset']).toBeUndefined();
      }
    }
  });

  it.each([[20, undefined], [493, 'team-a'], [512, undefined]] as const)(
    'carries the masked %i-character DSH preset to JSONL, SLS and spans', async (length, worker) => {
      const secret = 'AKIAIOSFODNN7EXAMPLE';
      const prefix = '-'.repeat(length - secret.length);
      const entries = transformTurn('private', 1_800_000_000_000, {
        'agent.dsh.preset': prefix + secret,
        resourceAttributes: worker ? { 'agentteams.worker.name': worker } : undefined,
      }).map(entry => maskAgentActivityEntry(stripAgentMessageContent(entry), { mode: 'all', types: [] }));
      const masked = prefix + '[ACCESSKEY_MASKED]{AKIA************MPLE}';
      const identity = { 'agent.dsh.preset': masked, 'gen_ai.agent.name': worker ?? `dsh:${masked}` };
      for (const project of [projectLogEntry, serialiseLogEntry]) {
        const entry = { ...entries[0], 'agent.dsh.private': 'internal' };
        const out = project(entry, { dropAgentScopedFields: true });
        expect(out).toMatchObject(identity);
        expect(out['agent.dsh.private']).toBeUndefined();
        expect(out['gen_ai.input.messages']).toBeUndefined();
        const other = project({ ...entry, 'gen_ai.agent.type': ClientType.Codex }, { dropAgentScopedFields: true });
        expect(other['agent.dsh.preset']).toBeUndefined();
      }
      await flusher.sendBatch(entries);
      await flusher.flush();
      expect(captured).toHaveLength(4);
      for (const span of captured) expect(span.attributes).toMatchObject(identity);
    },
  );

  it.each([undefined, '0000000000000001', '0123456789abcdef'])(
    'exports an independent root unless DSH has an explicit upstream parent %s', async parent => {
      const entries = transformTurn('preset-session', 1_800_000_000_000, { 'agent.dsh.preset': 'support' });
      if (parent) for (const entry of entries) entry.parent_span_id = parent;
      await flusher.sendBatch(entries);
      await flusher.flush();
      const root = captured.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
      expect(root?.spanContext().traceId).toBe(entries[0].trace_id);
      expect(root?.parentSpanId).toBe(parent);
      expect(captured.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT')?.parentSpanId)
        .toBe(root?.spanContext().spanId);
    },
  );

  it('keeps projected tool results with their calls only in LLM input', async () => {
    const text = (text: string) => ({ type: 'text', text });
    const call = (id: string) => ({ type: 'tool-call', id, name: 'read', arguments: '{}' });
    const projectedHistory = [
      { role: 'user', content: [text('first')] },
      { role: 'assistant', content: [call('a'), call('b')] },
      { role: 'tool', source: { callId: 'b' }, content: [text('failed')], isError: true },
      { role: 'tool', source: { callId: 'a' }, content: [
        { type: 'tool-result', content: [text('ok')], isError: false },
      ] },
      { role: 'assistant', content: [text('prior answer')] },
    ];
    const entries = transformFixture([
      { type: 'turn/start', data: { turn: 2, projectedHistory } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
      { type: 'user/message', data: { content: [text('follow-up')], source: { kind: 'user' } } },
      { type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [text('done')] },
        stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] } },
    ].map((r, i) => ({ ...r, sid: 'desktop', time: 1_800_000_000_000 + i })));
    const request = entries.find(entry => entry['event.name'] === 'llm.request')!;
    expect(request['gen_ai.input.messages_delta']).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'follow-up' }] }]);
    await flusher.sendBatch(entries);
    await flusher.flush();
    const messages = (kind: string) => readInputMessages(captured.find(span => span.attributes['gen_ai.span.kind'] === kind)!);
    for (const kind of ['AGENT', 'ENTRY']) expect(messages(kind).map(messageText)).toEqual(['follow-up']);
    const input = messages('LLM');
    expect(input.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'user']);
    expect(input[1].parts).toMatchObject([{ type: 'tool_call', id: 'a' }, { type: 'tool_call', id: 'b' }]);
    expect(input[2].parts).toEqual([{ type: 'tool_call_response', id: 'b', response: { output: 'failed', isError: true } }]);
    expect(input[3].parts).toEqual([{ type: 'tool_call_response', id: 'a', response: { output: 'ok', isError: false } }]);
    expect(input.slice(-2).map(messageText)).toEqual(['prior answer', 'follow-up']);
  });

  it.each([2046, 2047, 2048])('keeps the current turn with %i projected messages', async count => {
    const records = await readFixture();
    const current = transformFixture(records).filter(e => e['event.name'] === 'llm.request');
    records.find(r => r.type === 'turn/start').data.projectedHistory = [
      { role: 'user', content: [] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'a', name: 'read' }] },
      { role: 'tool', source: { callId: 'a' }, content: [] },
      ...Array.from({ length: count - 3 }, () => ({ role: 'user', content: [] })),
    ];
    const entries = transformFixture(records);
    expect(entries.filter(e => e['event.name'] === 'llm.request').map(e => e['gen_ai.input.messages_delta']))
      .toEqual(current.map(e => e['gen_ai.input.messages_delta']));
    await flusher.sendBatch(entries);
    await flusher.flush();
    const inputs = captured.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')
      .sort(compareSpanStart).map(readInputMessages);
    // Two current user messages fit exactly at 2046. Otherwise evict the entire first exchange.
    expect(inputs).toHaveLength(current.length);
    expect(inputs[0]).toHaveLength(count === 2046 ? 2048 : count - 3 + 2);
    expect(inputs[0][0].role).toBe('user');
    for (const [i, input] of inputs.entries()) {
      const expected = current[i]['gen_ai.input.messages'] as SpanMessage[];
      expect(input.slice(-expected.length)).toEqual(expected);
      expect(input.length).toBeLessThanOrEqual(2048);
    }
  });

  it('keeps sessions separate when both reuse native turn 1 and the same response ID', async () => {
    const a = transformTurn('session-a', 1_800_000_000_000, {}, 2);
    const b = transformTurn('session-b', 1_800_000_001_000, {}, 0);
    expect(new Set(a.map(entry => entry['gen_ai.turn.id']))).toEqual(new Set(['session-a:1']));
    expect(new Set(b.map(entry => entry['gen_ai.turn.id']))).toEqual(new Set(['session-b:1']));

    await flusher.sendBatch([...a, ...b]);
    await flusher.flush();

    const entrySpans = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    const agentSpans = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
    expect(entrySpans).toHaveLength(2);
    expect(agentSpans).toHaveLength(2);
    expect(new Set(entrySpans.map(span => span.spanContext().traceId)).size).toBe(2);
    const llmSpans = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llmSpans).toHaveLength(2);
    const bySession = Object.fromEntries(llmSpans.map(({ attributes }) =>
      [attributes['gen_ai.session.id'], attributes['gen_ai.usage.reasoning.output_tokens']]));
    expect(bySession).toEqual({ 'session-a': 2, 'session-b': 0 });
    expect(llmSpans.map(span => span.attributes['gen_ai.response.time_to_first_token']))
      .toEqual([1_000_000, 1_000_000]);
    for (const span of [...llmSpans, ...agentSpans]) {
      expect(span.attributes['gen_ai.usage.input_tokens']).toBe(21);
      expect(span.attributes['gen_ai.usage.output_tokens']).toBe(5);
      expect(span.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(7);
      expect(span.attributes['gen_ai.usage.cache_creation.input_tokens']).toBe(11);
      expect(span.attributes['gen_ai.usage.total_tokens']).toBe(26);
    }
    for (const span of captured) {
      expect(span.resource.attributes['gen_ai.agent.type']).toBe('dsh');
      expect(span.resource.attributes['gen_ai.agent.system']).toBe('dsh');
    }
  });

  it('attributes both tool spans and their parents to the selected preset', async () => {
    const entries = transformFixture((await readFixture()).map(record => ({
      ...record, 'agent.dsh.preset': 'support',
    })));
    await flusher.sendBatch(entries);
    await flusher.flush();
    const tools = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(tools).toHaveLength(2);
    for (const span of captured) {
      expect(span.attributes).toMatchObject({
        'gen_ai.agent.name': 'dsh:support',
        'agent.dsh.preset': 'support',
      });
    }
  });

  it.each(['batch', 'stream', 'disabled'])('maps DSH request context and final text in %s mode', async mode => {
    const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object' } };
    const text = (text: string) => ({ type: 'text', text });
    const response = (step: number, content: object[], kind: string) => ({
      type: 'assistant/message', data: { turn: 1, step, message: { id: 'r' + step, content },
        stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind } } }] },
    });
    const records = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'system/message', data: { message: { content: [text('One'), text('Two')] } } },
      { type: 'user/message', data: { content: [text('read')] } },
      { type: 'request/header', data: { header: { config: { model: 'test', reasoningEffort: 'high' }, tools: [tool] } } },
      response(1, [{ type: 'tool-call', id: 'c', name: 'read', arguments: '{}' }], 'tool-calls'),
      { type: 'tool/call', data: { callId: 'c', name: 'read', arguments: '{}' } },
      { type: 'tool/result', data: { message: { source: { callId: 'c' }, content: [text('ok')] } } },
      { type: 'step/start', data: { turn: 1, step: 2 } },
      response(2, [{ type: 'reasoning', text: 'private' }, text('done')], 'stop'),
    ];
    const entries = transformFixture(records.map((r, i) => ({
      ...r, sid: 'desktop', time: 1_800_000_000_000 + i, 'gen_ai.agent.version': '0.4.0-rc.1',
    })));
    const enabled = mode !== 'disabled';
    const policy = { dsh: { captureMessageContent: true, captureToolDefinitions: enabled, captureSystemInstructions: enabled } };
    if (mode === 'batch') vi.spyOn(stream, 'planTurnStream').mockReturnValueOnce(undefined);
    await flusher.sendBatch(entries.map(entry => applyAgentContentPolicy(entry, policy)));
    await flusher.flush();
    const spans = (kind: string) => captured.filter(s => s.attributes['gen_ai.span.kind'] === kind)
      .sort(compareSpanStart).map(s => s.attributes);
    const [first, last] = spans('LLM');
    const [agent] = spans('AGENT');
    expect(agent['gen_ai.agent.version']).toBe('0.4.0-rc.1');
    expect(spans('TOOL')[0]['gen_ai.tool.description']).toBe(enabled ? tool.description : undefined);
    for (const span of [agent, first, last]) {
      const instructions = span['gen_ai.system_instructions'];
      const definitions = span['gen_ai.tool.definitions'];
      expect(instructions && JSON.parse(String(instructions))).toEqual(enabled ? [{ type: 'text', content: 'One\nTwo' }] : undefined);
      expect(definitions && JSON.parse(String(definitions))).toEqual(enabled ? [{ type: 'function', ...tool }] : undefined);
    }
    for (const span of [first, last]) expect(span['gen_ai.request.reasoning.level']).toBe('high');
    expect(JSON.parse(String(first['gen_ai.output.messages']))[0].finish_reason).toBe('tool_calls');
    expect(last['gen_ai.output.messages']).toContain('private');
    for (const root of [agent, spans('ENTRY')[0]]) {
      expect(JSON.parse(String(root['gen_ai.output.messages']))[0].parts).toEqual([{ type: 'text', content: 'done' }]);
    }
  });

  it.each(['batch', 'stream'])('keeps reasoning usage on the matching DSH response in %s mode', async mode => {
    const records = await readFixture();
    const messages = records.filter(r => r.type === 'assistant/message');
    delete messages[1].data.usage.reasoningTokens;
    const expected = new Map(messages.map(({ data }) => [data.message.id, data.usage.reasoningTokens]));
    const entries = transformFixture(records);
    const key = 'gen_ai.usage.reasoning.output_tokens';
    const planner = vi.spyOn(stream, 'planTurnStream');
    if (mode === 'batch') planner.mockReturnValueOnce(undefined);

    await flusher.sendBatch(entries);
    await flusher.flush();

    expect(planner.mock.results.some(r => typeof r.value === 'function')).toBe(mode === 'stream');
    const llms = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(3);
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(new Map(responses.map(r => [r['gen_ai.response.id'], r[key]]))).toEqual(expected);
    expect(new Map(llms.map(({ attributes }) => [attributes['gen_ai.response.id'], attributes[key]]))).toEqual(expected);
    expect(captured.filter(s => s.attributes['gen_ai.span.kind'] !== 'LLM')
      .every(s => s.attributes[key] === undefined)).toBe(true);
  });

  it('matches the full response ID before the SDK truncates span attributes', async () => {
    vi.stubEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT', '32');
    const records = await readFixture();
    const first = records.find(r => r.type === 'assistant/message');
    await flusher.sendBatch(transformFixture(records));
    await flusher.flush();

    const id = first.data.message.id.slice(0, 32);
    const span = captured.find(s => s.attributes['gen_ai.response.id'] === id);
    expect(span?.attributes['gen_ai.usage.reasoning.output_tokens']).toBe(43);
  });

  it('does not guess which LLM span owns a count when response IDs are ambiguous', async () => {
    const entries = transformFixture(await readFixture());
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    // Keep event IDs distinct so all three responses reach the converter.
    responses[1]['gen_ai.response.id'] = responses[0]['gen_ai.response.id'];
    delete responses[2]['gen_ai.response.id'];

    await flusher.sendBatch(entries);
    await flusher.flush();

    expect(captured.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(3);
    expect(captured.every(s => s.attributes['gen_ai.usage.reasoning.output_tokens'] === undefined)).toBe(true);
  });

  it('keeps injected context on LLM spans but excludes it from ENTRY and AGENT', async () => {
    const records = await readFixture();
    const state = newState();
    const entries = records
      .map(record => transformDshRecord(record, ClientType.Dsh, state))
      .filter((entry): entry is AgentActivityEntry => entry !== null);

    await flusher.sendBatch(entries);
    await flusher.flush();

    const entry = captured.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    const agent = captured.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
    expect(entry).toBeDefined();
    expect(agent).toBeDefined();

    const entryInput = readInputMessages(entry!);
    const agentInput = readInputMessages(agent!);
    expect(entryInput).toHaveLength(1);
    expect(agentInput).toEqual(entryInput);
    expect(messageText(entryInput[0])).toContain('Create a hello.txt file');
    expect(messageText(entryInput[0])).not.toContain('Current runtime context');

    const llmSpans = captured
      .filter(span => span.attributes['gen_ai.span.kind'] === 'LLM')
      .sort(compareSpanStart);
    expect(llmSpans).toHaveLength(3);
    const llmInputs = llmSpans.map(readInputMessages);
    expect(llmInputs.map(messages => messages.map(message => message.role))).toEqual([
      ['user', 'user'],
      ['user', 'user', 'assistant', 'tool'],
      ['user', 'user', 'assistant', 'tool', 'assistant', 'tool'],
    ]);
    expect(messageText(llmInputs[0][0])).toContain('Create a hello.txt file');
    expect(messageText(llmInputs[0][1])).toContain('Current runtime context');
  });

  it('exports each embedded-stream response once with its own finish reason and native timing', async () => {
    const records = await readFixture();
    // Re-encode the real capture as v2's compact AssistantStreamRecord shape,
    // keeping original message bodies, terminal facts, usage and timestamps.
    const streams = new Map<string, unknown[]>();
    const state = newState();
    const entries: AgentActivityEntry[] = [];
    for (const record of records) {
      const key = `${record.sid}:${record.data?.turn}:${record.data?.step}`;
      if (record.type === 'assistant/chunk') {
        const chunk = record.data.chunk;
        const stream = streams.get(key) ?? [];
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
          stream.push({
            type: chunk.type === 'text-delta' ? 'text-chunks' : 'reasoning-chunks',
            time0: record.time, index: chunk.index, dt: [], texts: [chunk.text],
          });
        } else if (chunk.type === 'tool-call-delta') {
          stream.push({
            type: 'tool-call-chunks', time0: record.time, index: chunk.index,
            id: chunk.id, name: chunk.name, dt: [], args: [chunk.argumentsDelta],
          });
        } else {
          stream.push({ type: 'chunk', time: record.time, chunk });
        }
        streams.set(key, stream);
        continue;
      }
      if (record.type === 'assistant/message') {
        record.data.stream = streams.get(key);
        streams.delete(key);
      }
      entries.push(...transformDshRecordEntries(record, ClientType.Dsh, state));
    }
    expect(entries.filter(entry => entry['event.name'] === 'llm.request')).toHaveLength(3);
    expect(entries.filter(entry => entry['event.name'] === 'llm.response')).toHaveLength(3);
    await flusher.sendBatch(entries);
    await flusher.flush();
    const spans = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM').sort(compareSpanStart);
    expect(spans).toHaveLength(3);
    expect(spans.map(span => span.attributes['gen_ai.response.finish_reasons']))
      .toEqual([['tool_calls'], ['tool_calls'], ['stop']]);
    expect(spans.map(span => span.attributes['gen_ai.response.time_to_first_token']))
      .toEqual([671_000_000, 591_000_000, 943_000_000]);
  });

  it.each(['retry', 'retry at capacity', 'terminal'])('keeps attempts separate across polls (%s)', async outcome => {
    if (outcome === 'terminal') {
      vi.stubEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT', '16');
    }
    const state = newState();
    const boundary = new TurnBoundaryProcessor();
    const start = 1_800_000_000_000;
    const priorSteps = outcome === 'retry at capacity' ? 1_024 : 0;
    const event = (type: string, ms: number, data = {}) => transformDshRecordEntries({
      type, time: start + ms, sid: 's', seq: start + ms,
      data: { turn: 1, step: priorSteps + 1, ...data },
    }, ClientType.Dsh, state);
    // Replay prior steps without exporting their already checkpointed entries.
    event('turn/start', -2 * priorSteps);
    for (let step = 1; step <= priorSteps; step++) {
      const end = 2 * (step - priorSteps);
      event('step/start', end - 1, { step });
      event('assistant/message', end, { step, stream: [] });
    }
    const failure = { code: 'RATE_LIMITED', status: 429, message: 'private error body' };
    const first = [
      ...event('step/start', 10),
      ...event('user/message', 11, { content: [{ type: 'text', text: 'hello' }] }),
      ...event('request/header', 12, { header: { config: { model: 'model' } } }),
      ...event('request/context', 13),
      ...event('assistant/attempt', 500, { stream: [
        { type: 'chunk', time: start + 500, chunk: { type: 'finish', reason: { kind: 'error', failure } } },
      ] }),
    ];
    boundary.enrich(first);
    expect(first.map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(first.some(e => e['gen_ai.turn.end'])).toBe(false);
    expect(JSON.stringify(first)).not.toContain(failure.message);
    await flusher.sendBatch(first);
    expect(captured).toHaveLength(0);

    const retry = outcome !== 'terminal';
    const last = retry ? [
      ...event('llm/retry-started', 1000),
      ...event('assistant/message', 1500, {
        message: { id: 'success', content: [{ type: 'text', text: 'ok' }] },
        usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 3 },
        stream: [
          { type: 'text-chunks', time0: start + 1200, texts: ['', 'ok'], dt: [10] },
          { type: 'chunk', time: start + 1490, chunk: { type: 'finish', reason: { kind: 'stop' } } },
        ],
      }),
    ] : [];
    if (retry) {
      expect(last.map(e => e['event.name'])).toEqual(['llm.request', 'llm.response']);
      expect(last[0].span_id).toBe(last[1].span_id);
      expect(state.attempts.size).toBeLessThanOrEqual(1_024);
      expect(event('assistant/attempt', 500, { stream: [] })).toEqual([]);
    }
    last.push(...event('step/end', 1501), ...event('turn/end', 1502, {
      reason: retry ? { kind: 'completed' } : { kind: 'error', error: failure },
    }));
    boundary.enrich(last);
    expect(last.filter(e => e['gen_ai.turn.end'])).toHaveLength(1);
    await flusher.sendBatch(last);
    const llms = captured.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(retry ? 2 : 1);
    const failed = llms.find(span => span.spanContext().spanId === first[2].span_id)!;
    expect(failed.status.code).toBe(SpanStatusCode.ERROR);
    expect(failed.attributes).toMatchObject({ 'error.type': failure.code, 'http.response.status_code': 429 });
    expect(failed.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(failed.attributes['gen_ai.usage.reasoning.output_tokens']).toBeUndefined();
    const agent = captured.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT')!;
    expect(agent.status.code === SpanStatusCode.ERROR).toBe(!retry);
    if (retry) {
      const success = llms.find(span => span.attributes['gen_ai.response.id'] === 'success')!;
      expect(success.spanContext().spanId).not.toBe(failed.spanContext().spanId);
      expect(success.status.code).not.toBe(SpanStatusCode.ERROR);
      expect(success.attributes['gen_ai.response.time_to_first_token']).toBe(210_000_000);
      expect(success.attributes['gen_ai.usage.reasoning.output_tokens']).toBe(3);
      expect(success.attributes['error.type']).toBeUndefined();
      expect(success.attributes['http.response.status_code']).toBeUndefined();
      expect(readInputMessages(success).map(m => m.role)).toEqual([...Array(priorSteps).fill('assistant'), 'user']);
      expect(agent.attributes).toMatchObject({ 'gen_ai.usage.input_tokens': 160, 'gen_ai.usage.output_tokens': 20 });
    }
  });
});
