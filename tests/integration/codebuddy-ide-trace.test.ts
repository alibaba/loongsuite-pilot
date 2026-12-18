import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { expect, it } from 'vitest';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { buildCodeBuddyEvents } from '../../src/inputs/codebuddy-ide/codebuddy-events.js';
import { buildAttachedCodeBuddyEvents } from '../../src/inputs/codebuddy-ide/codebuddy-rollout-events.js';
import { parseCodeBuddyRollout } from '../../src/inputs/codebuddy-ide/codebuddy-rollout-source.js';
import type { NativeEvidence, NativeMessage, NativeTurn } from '../../src/inputs/codebuddy-ide/codebuddy-source.js';
import { applyAgentContentPolicy } from '../../src/normalization/agent-content-policy.js';
import { ClientType } from '../../src/types/client-type.js';
import { answer, at, call, childReq, childRows, childSession, end, jsonl, llm, result, rootReq, rootRows, rootSession, tool, user } from '../fixtures/codebuddy-rollout.js';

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

it.each([
  [ClientType.CodeBuddyIde, true], [ClientType.CodeBuddyIde, false],
  [ClientType.CodeBuddyIdeIntl, true], [ClientType.CodeBuddyIdeIntl, false],
] as const)('%s exports the native child under the matching parent tool without sharing usage (content=%s)', async (client, captureMessageContent) => {
  const parent = parseCodeBuddyRollout(jsonl(rootRows), rootReq, rootSession)!;
  const ref = parent.delegations[0];
  const child = parseCodeBuddyRollout(jsonl(childRows), childReq, undefined, ref, rootReq)!;
  const parentEvents = buildCodeBuddyEvents(parent.session, 'fixture', parent.turn, parent.messages, parent.evidence, at + 1000, true, client);
  const records = buildAttachedCodeBuddyEvents(parentEvents, parent, [{ ref, rollout: child }], 'fixture', at + 1000, client)
    .map(record => applyAgentContentPolicy(record, { [client]: { enabled: true, captureMessageContent } }));
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'codebuddy-rollout-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318/v1/traces' }], captureMessageContent,
  }, undefined, () => ({
    export(batch, done) { spans.push(...batch); done({ code: ExportResultCode.SUCCESS }); },
    shutdown: async () => {},
  }));
  try {
    await flusher.sendBatch(records);
    const ofKind = (kind: string) => spans.filter(span => span.attributes['gen_ai.span.kind'] === kind);
    const entries = ofKind('ENTRY');
    const agents = ofKind('AGENT');
    expect(spans).toHaveLength(13);
    expect(entries).toHaveLength(1);
    expect(agents).toHaveLength(2);
    expect(new Set(spans.map(s => s.spanContext().traceId)).size).toBe(1);
    expect(spans.every(s => s.attributes['gen_ai.framework'] === client && s.resource.attributes['gen_ai.agent.system'] === 'codebuddy')).toBe(true);
    const payload = JSON.stringify(spans.map(s => s.attributes));
    expect(payload).not.toContain('DO NOT EXPORT');
    if (captureMessageContent) expect(payload).toContain('child answer');
    else expect(payload).not.toMatch(/root probe prompt|child probe prompt|child answer|synthetic result|fixture\.txt/);
    const rootAgent = agents.find(s => s.attributes['gen_ai.session.id'] === rootSession)!;
    const childAgent = agents.find(s => s.attributes['gen_ai.session.id'] === childSession)!;
    const parentTool = ofKind('TOOL').find(s => s.attributes['gen_ai.tool.call.id'] === tool)!;
    expect(rootAgent.parentSpanId).toBe(entries[0].spanContext().spanId);
    expect(childAgent.parentSpanId).toBe(parentTool.spanContext().spanId);
    expect(parentTool.startTime[0] * 1_000 + parentTool.startTime[1] / 1e6).toBe(at + 110);
    expect(childAgent.startTime[0] * 1_000 + childAgent.startTime[1] / 1e6).toBe(at + 120);
    expect(childAgent.attributes['gen_ai.turn.id']).toBe(childReq);
    expect(childAgent.attributes['gen_ai.agent.scope']).toBe('subagent');
    expect(rootAgent.attributes['gen_ai.usage.input_tokens']).toBe(28);
    expect(childAgent.attributes['gen_ai.usage.input_tokens']).toBe(12);
    expect(entries[0].attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    await flusher.sendBatch(records);
    expect(spans).toHaveLength(13);
  } finally { await flusher.shutdown(); }
});

it.each([ClientType.CodeBuddyIde, ClientType.CodeBuddyIdeIntl] as const)('%s exports a cancelled ENTRY/AGENT without fabricating a provider span', async client => {
  const p = parseCodeBuddyRollout(jsonl([user(), end(rootReq, at + 25, 'cancelled')]), rootReq, rootSession)!;
  const rows = buildCodeBuddyEvents(p.session, 'fixture-cancel', p.turn, p.messages, p.evidence, at + 50, true, client);
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'codebuddy-cancel-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318/v1/traces' }], captureMessageContent: true,
  }, undefined, () => ({
    export(batch, done) { spans.push(...batch); done({ code: ExportResultCode.SUCCESS }); },
    shutdown: async () => {},
  }));
  try {
    await flusher.sendBatch(rows);
    expect(spans.map(s => s.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY']);
    expect(spans.every(s => s.status.code === 2)).toBe(true);
    expect(spans.every(s => s.attributes['gen_ai.usage.input_tokens'] === undefined)).toBe(true);
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT')?.attributes['error.type']).toBe('codebuddy.request_cancelled');
  } finally { await flusher.shutdown(); }
});

it('keeps separate native times for parallel tools and does not measure an out-of-order completion', async () => {
  const p = parseCodeBuddyRollout(jsonl([user(), call('first', 'Read', at + 100), call('second', 'Read', at + 110),
    call('err', 'Read', at + 200), result('first', 'Read', at + 260), result('second', 'Read', at + 300),
    { ...result('err', 'Read', at + 175), status: 'incomplete',
      providerData: { ...llm('step-1', 11, 3), toolResult: { error: 'missing test fixture' } } },
    answer('final', at + 650), end()]), rootReq, rootSession)!;
  const rows = buildCodeBuddyEvents(p.session, 'fixture-timing', p.turn, p.messages, p.evidence, at + 900);
  const expected = [['first', 100, 260, 160], ['second', 110, 300, 190], ['err', 175, 175, undefined]] as const;
  for (const [id, start, end, duration] of expected) {
    const events = rows.filter(e => e['gen_ai.tool.call.id'] === id);
    expect(events.map(e => Number(BigInt(e.time_unix_nano) / 1_000_000n) - at)).toEqual([start, end]);
    expect(events[1]['gen_ai.tool.call.duration']).toBe(duration);
  }
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'codebuddy-timing-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318/v1/traces' }], captureMessageContent: true,
  }, undefined, () => ({
    export(batch, done) { spans.push(...batch); done({ code: ExportResultCode.SUCCESS }); },
    shutdown: async () => {},
  }));
  try {
    await flusher.sendBatch(rows);
    const toolSpans = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(spans).toHaveLength(9);
    expect(new Set(toolSpans.map(s => s.parentSpanId)).size).toBe(1);
    for (const [id, start, end] of expected) {
      const span = toolSpans.find(s => s.attributes['gen_ai.tool.call.id'] === id)!;
      const ms = ([seconds, ns]: ReadableSpan['startTime']) => (seconds * 1000) + ns / 1e6;
      expect([ms(span.startTime), ms(span.endTime), ms(span.duration)]).toEqual([at + start, at + end, end - start]);
    }
    const error = toolSpans.find(s => s.attributes['gen_ai.tool.call.id'] === 'err')!;
    expect(error.status.code).toBe(2);
    expect(error.attributes['tool.result.status']).toBe('failure');
    expect(error.attributes['gen_ai.tool.call.duration']).toBeUndefined();
    expect(error.startTime).toEqual(error.endTime);
  } finally { await flusher.shutdown(); }
});
