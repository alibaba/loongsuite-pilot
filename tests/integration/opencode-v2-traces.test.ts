import { describe, expect, it } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { setupV2 } from '../../assets/plugins/opencode/v2.mjs';
import { transformHookRecord } from '../../src/inputs/base/hook-record-transform.js';
import { maskAgentActivityEntry } from '../../src/mask/entry-masker.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { prepareTraceEvents } from '../../src/flushers/trace-event-compat.js';
import { ClientType, type AgentActivityEntry } from '../../src/types/index.js';

describe('OpenCode V2 event-to-trace contract', () => {
  it.each([
    { scenario: 'new foreground' },
    { scenario: 'new background', background: true },
    { scenario: 'continued foreground', continued: true },
    { scenario: 'continued background', continued: true, background: true },
    { scenario: 'foreground switched to background', switched: true },
    { scenario: 'background notification enqueued before the tool result', switched: true, early: true },
  ])('links a native subagent and records only actual delivery: $scenario', async options => {
    const { continued, background, switched, early } = options;
    const returnsRunning = background || switched;
    const raw: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const now = Date.now() - 20_000;
    const parent = 'ses_v2_parent';
    const child = 'ses_v2_child';
    const model = { id: 'test-model', providerID: 'openai' };
    const source = (sessionID: string, type: string, payload: Record<string, unknown> = {}) => {
      events.push({ id: `evt_open_${events.length}`, type, created: now + events.length * 20,
        data: { sessionID, ...payload } });
    };
    const enqueue = (session: string, inboxID: string, text: string) =>
      source(session, 'session.inbox.enqueued', { inboxID, item: { type: 'user', payload: { text } } });
    const deliver = (session: string, inboxID: string) => {
      source(session, 'session.execution.started');
      source(session, 'session.inbox.delivered', { inboxID });
    };
    const prompt = (session: string, inboxID: string, text: string) => {
      enqueue(session, inboxID, text);
      deliver(session, inboxID);
    };
    const start = (session: string, assistantMessageID: string, agent = 'build') =>
      source(session, 'session.step.started', { assistantMessageID, agent, model });
    const stop = (session: string, assistantMessageID: string, finish = 'stop') =>
      source(session, 'session.step.ended', { assistantMessageID, finish, tokens: { input: 10, output: 3 } });
    const succeeded = (session: string) => source(session, 'session.execution.succeeded');
    const closeParent = (messageID: string) => {
      stop(parent, messageID, 'tool-calls');
      start(parent, `${messageID}_final`);
      stop(parent, `${messageID}_final`);
      succeeded(parent);
    };
    const runChild = (messageID: string) => {
      start(child, messageID, 'explore');
      stop(child, messageID);
      succeeded(child);
    };
    if (continued) {
      const prior = { assistantMessageID: 'msg_first_parent', id: 'call_first_subagent' };
      prompt(parent, 'msg_first_user', 'create the child');
      start(parent, prior.assistantMessageID);
      source(parent, 'session.tool.input.started', { ...prior, name: 'subagent' });
      source(parent, 'session.tool.called', { ...prior, input: { prompt: 'child work', agent: 'explore' } });
      source(parent, 'session.tool.progress', { ...prior, metadata: { sessionID: child, status: 'running' } });
      prompt(child, 'msg_first_child_user', 'You are a subagent spawned by another session.\nchild work');
      runChild('msg_first_child');
      source(parent, 'session.tool.success', { ...prior, metadata: { sessionID: child, status: 'completed' },
        content: [{ type: 'text', text: 'first child result' }] });
      closeParent(prior.assistantMessageID);
    }
    const started = { assistantMessageID: 'msg_parent', id: 'call_subagent' };
    prompt(parent, 'msg_user', 'delegate the synthetic task');
    start(parent, 'msg_parent');
    source(parent, 'session.tool.input.started', { ...started, name: 'subagent' });
    source(parent, 'session.tool.called', { ...started,
      input: { prompt: 'child work', agent: 'explore', background: background === true, ...(continued ? { sessionID: child } : {}) },
    });
    if (continued) enqueue(child, 'msg_earlier_direct', 'child work');
    source(parent, 'session.tool.progress', { ...started, metadata: { sessionID: child, status: 'running' } });
    const toolComplete = () => source(parent, 'session.tool.success', { ...started,
      metadata: { sessionID: child, status: returnsRunning ? 'running' : 'completed' },
      content: [{ type: 'text', text: returnsRunning ? 'accepted' : 'delivered' }],
    });
    if (continued) {
      // A direct message with identical text that predates the native offer
      // can be delivered after it; it is not this task's inbox item.
      deliver(child, 'msg_earlier_direct');
      runChild('msg_earlier_direct_model');
    }
    if (background) { toolComplete(); closeParent(started.assistantMessageID); }
    prompt(child, 'msg_child_user', continued ? 'child work' : 'You are a subagent spawned by another session.\nchild work');
    start(child, 'msg_child', 'explore');
    if (switched && !early) { toolComplete(); closeParent(started.assistantMessageID); }
    const read = { assistantMessageID: 'msg_child', id: 'call_read' };
    source(child, 'session.tool.input.started', { ...read, name: 'read' });
    source(child, 'session.tool.called', { ...read, input: { path: 'synthetic' } });
    source(child, 'session.tool.failed', { ...read, error: { type: 'tool.execution', message: 'private fixture' } });
    stop(child, 'msg_child', 'tool-calls');
    start(child, 'msg_child_final', 'explore');
    stop(child, 'msg_child_final');
    succeeded(child);
    if (returnsRunning) {
      source(parent, 'session.inbox.enqueued', { inboxID: 'msg_notification',
        item: { type: 'synthetic', payload: { metadata: { source: 'subagent', childID: child, state: 'completed' } } },
      });
      if (early) { toolComplete(); closeParent(started.assistantMessageID); }
      deliver(parent, 'msg_notification');
      start(parent, 'msg_after_delivery');
      stop(parent, 'msg_after_delivery');
      succeeded(parent);
    } else { toolComplete(); closeParent(started.assistantMessageID); }
    if (continued) {
      prompt(child, 'msg_direct_user', 'child work');
      runChild('msg_direct_model');
    }
    let prematureResults: number | undefined;
    let drain!: () => void;
    const drained = new Promise<void>(resolve => { drain = resolve; });
    const cleanup = await setupV2({
      location: { directory: '/synthetic' },
      session: { hook: async () => {} },
      event: { async *subscribe() {
        for (const event of events) {
          yield event;
          if (returnsRunning && event.type === 'session.inbox.enqueued' &&
            (event.data as { inboxID?: string }).inboxID === 'msg_notification') {
            prematureResults = raw.filter(r => r['event.name'] === 'gen_ai.agent.result' && r['gen_ai.tool.call.id'] === started.id).length;
          }
        }
        drain();
      } },
    }, {
      common: (id: string, state: { currentTurn?: { turnId: string; traceId: string } }) => ({
        'gen_ai.agent.type': 'opencode', 'gen_ai.session.id': id, 'user.id': 'synthetic-user',
        'gen_ai.turn.id': state.currentTurn?.turnId, trace_id: state.currentTurn?.traceId,
      }),
      recordUpstreamEnvOnce() {}, inferProviderName: (id: string) => id,
      writeRecord: (record: Record<string, unknown>) => raw.push(record),
      writeError: (where: string, error: unknown) => { drain(); throw new Error(`${where}: ${error}`); },
    });
    await drained;
    cleanup();
    const invokes = raw.filter(r => r['event.name'] === 'gen_ai.agent.invoke');
    const results = raw.filter(r => r['event.name'] === 'gen_ai.agent.result');
    expect(invokes).toHaveLength(continued ? 2 : 1);
    expect(results).toHaveLength(continued ? 2 : 1);
    expect(new Set(invokes.map(row => row['gen_ai.agent.invocation.id'])).size).toBe(invokes.length);
    const invoke = invokes.find(row => row['gen_ai.tool.call.id'] === started.id)!;
    const result = results.find(row => row['gen_ai.tool.call.id'] === started.id)!;
    expect(result['gen_ai.agent.invocation.id']).toBe(invoke['gen_ai.agent.invocation.id']);
    if (returnsRunning) {
      expect(prematureResults).toBe(0);
      expect(result['gen_ai.turn.id']).not.toBe(invoke['gen_ai.turn.id']);
      expect(result.span_id).toBeUndefined();
    } else expect(result['gen_ai.turn.id']).toBe(invoke['gen_ai.turn.id']);
    const delegatedTurn = raw.find(r => r['event.name'] === 'llm.request' && r['opencode.message.id'] === 'msg_child')!['gen_ai.turn.id'];
    for (const row of raw.filter(r => r['gen_ai.turn.id'] === delegatedTurn)) {
      expect(row['gen_ai.agent.parent.invocation.id']).toBe(invoke['gen_ai.agent.invocation.id']);
    }
    if (continued) {
      const prior = invokes.find(row => row['gen_ai.tool.call.id'] === 'call_first_subagent')!;
      expect(raw.find(r => r['opencode.message.id'] === 'msg_first_child')?.['gen_ai.agent.parent.invocation.id'])
        .toBe(prior['gen_ai.agent.invocation.id']);
      for (const msg of ['msg_earlier_direct_model', 'msg_direct_model']) {
        const direct = raw.find(r => r['event.name'] === 'llm.request' && r['opencode.message.id'] === msg)!;
        expect(direct['gen_ai.agent.parent.invocation.id']).toBeUndefined();
        expect(direct.trace_id).not.toBe(invoke.trace_id);
      }
    }
    const normalized = (await Promise.all(raw.map(r => transformHookRecord(r, ClientType.OpenCode, 'opencode'))))
      .filter((r): r is AgentActivityEntry => r !== null);
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true,
      endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf',
      serviceName: 'opencode-v2-subagent', captureMessageContent: false,
    }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {},
    }));
    try {
      for (const record of normalized) await flusher.sendBatch([record]);
      const task = spans.find(span => span.attributes['gen_ai.tool.call.id'] === started.id)!;
      const childAgent = spans.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT' &&
        span.attributes['gen_ai.turn.id'] === delegatedTurn)!;
      expect(childAgent.parentSpanId).toBe(task.spanContext().spanId);
      expect(childAgent.spanContext().traceId).toBe(task.spanContext().traceId);
      expect(childAgent.attributes['gen_ai.session.id']).toBe(child);
      const failed = spans.find(span => span.name === 'execute_tool read')!;
      expect(failed.status.code).toBe(SpanStatusCode.ERROR);
      expect(failed.status.message).not.toContain('private fixture');
      expect(failed.attributes['error.message']).toBeUndefined();
      expect(failed.attributes['error.type']).toBe('tool.execution');
      expect(spans.filter(span => span.status.code === SpanStatusCode.ERROR)).toEqual([failed]);
      if (returnsRunning && !early) expect(childAgent.endTime[0] * 1e9 + childAgent.endTime[1])
        .toBeGreaterThan(task.endTime[0] * 1e9 + task.endTime[1]);
    } finally { await flusher.shutdown(); }
  });

  it.each([
    { label: 'complete', cache: { read: 2, write: 0 }, input: 12 },
    { label: 'missing', cache: undefined, input: 10 },
    { label: 'null', cache: null, input: 10 },
    { label: 'partial', cache: { read: 2 }, input: 12 },
  ])('converts two model steps and parallel tools with $label cache into one trace', async ({ cache, input }) => {
    const raw: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const now = Date.now() - 20000;
    const model = { id: 'gpt-test', providerID: 'openai' };
    const secret = 'sk-1234567890abcdefghijklmnop';
    const add = (type: string, data: Record<string, unknown> = {}) => events.push({
      id: `evt_synthetic_${events.length}`, type, created: now + events.length * 100,
      data: { sessionID: 'ses_synthetic', ...data },
    });
    add('session.execution.started');
    add('session.step.started', { assistantMessageID: 'msg_first', model, agent: 'build', started: now + 100 });
    for (const id of ['tool_a', 'tool_b']) {
      add('session.tool.input.started', { assistantMessageID: 'msg_first', id, name: 'read' });
      add('session.tool.called', { assistantMessageID: 'msg_first', id, input: { path: 'synthetic.txt' } });
    }
    add('session.step.streamed', { assistantMessageID: 'msg_first' });
    for (const id of ['tool_b', 'tool_a']) add('session.tool.success', { assistantMessageID: 'msg_first', id, content: [{ type: 'text', text: `synthetic result ${secret}` }] });
    const tokens = { input: 10, output: 5, reasoning: 0, ...(cache === undefined ? {} : { cache }) };
    add('session.step.ended', { assistantMessageID: 'msg_first', finish: 'tool-calls', tokens: { ...tokens, reasoning: 2 }, cost: 0 });
    add('session.step.started', { assistantMessageID: 'msg_last', model, agent: 'build', started: now + events.length * 100 });
    add('session.text.ended', { assistantMessageID: 'msg_last', ordinal: 0, text: `synthetic answer ${secret}` });
    add('session.step.ended', { assistantMessageID: 'msg_last', finish: 'stop', tokens, cost: 0 });
    add('session.execution.succeeded');
    let done!: () => void;
    const drained = new Promise<void>(resolve => { done = resolve; });
    const cleanup = await setupV2({
      location: { directory: '/synthetic/project' },
      session: { hook: async (_name: string, cb: (event: unknown) => void) => { cb({ sessionID: 'ses_synthetic', system: [{ text: 'synthetic system' }], messages: [{ role: 'user', content: 'synthetic input' }] }); } },
      event: { async *subscribe() { for (const event of events) yield event; done(); } },
    }, {
      common: (id: string, state: { currentTurn?: { turnId: string; traceId: string } }) => ({
        'user.id': 'synthetic-user', 'gen_ai.agent.type': 'opencode', 'gen_ai.session.id': id,
        'gen_ai.turn.id': state.currentTurn?.turnId, trace_id: state.currentTurn?.traceId,
      }),
      writeRecord: (record: Record<string, unknown>) => raw.push(record), writeError: (where: string, error: unknown) => { throw new Error(`${where}: ${error}`); },
      inferProviderName: (id: string) => id, recordUpstreamEnvOnce() {},
    });
    await drained; cleanup();
    const normalized = (await Promise.all(raw.map(record => transformHookRecord(record, ClientType.OpenCode, 'opencode')))).filter((r): r is AgentActivityEntry => r !== null);
    expect(normalized.every(r => r['agent.opencode.collection'] === 'v2')).toBe(true);
    for (const records of [raw, normalized]) {
      const responses = records.filter(r => r['event.name'] === 'llm.response');
      expect(responses).toHaveLength(2);
      const byResponse = (id: string) => responses.find(r => r['gen_ai.response.id'] === id);
      expect(byResponse('msg_first')).toMatchObject({
        'gen_ai.usage.output_tokens': 7, 'gen_ai.usage.total_tokens': input + 7,
        'gen_ai.usage.reasoning_tokens': 2, 'gen_ai.usage.reasoning.output_tokens': 2,
      });
      expect(byResponse('msg_last')).toMatchObject({
        'gen_ai.usage.output_tokens': 5, 'gen_ai.usage.total_tokens': input + 5,
        'gen_ai.usage.reasoning_tokens': 0, 'gen_ai.usage.reasoning.output_tokens': 0,
      });
      expect(records.filter(r => r['event.name'] !== 'llm.response')
        .every(r => r['gen_ai.usage.reasoning.output_tokens'] === undefined)).toBe(true);
    }
    const masked = normalized.map(r => maskAgentActivityEntry(r, { mode: 'all', types: [], replacementMode: 'placeholder' }));
    expect(JSON.stringify(masked)).toContain('synthetic answer');
    expect(JSON.stringify(masked)).toContain('synthetic result');
    expect(JSON.stringify(masked)).not.toContain(secret);
    const nextRequest = masked.filter(r => r['event.name'] === 'llm.request')[1];
    const deltas = nextRequest['gen_ai.input.messages_delta'] as Array<{ role: string; parts: Array<{ id?: string; response?: unknown }> }>;
    for (const message of deltas.filter(m => m.role === 'tool')) {
      const part = message.parts[0];
      const result = masked.find(r => r['event.name'] === 'tool.result' && r['gen_ai.tool.call.id'] === part.id);
      expect(part.response).toEqual(result!['gen_ai.tool.call.result']);
      expect(Array.isArray(part.response)).toBe(true);
    }
    expect(deltas.filter(m => m.role === 'tool')).toHaveLength(2);
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true,
      endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf', serviceName: 'synthetic-v2',
    }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {},
    }));
    try {
      await flusher.sendBatch(masked);
      expect(JSON.stringify(spans.map(s => s.attributes))).toContain('synthetic answer');
      expect(JSON.stringify(spans.map(s => s.attributes))).not.toContain(secret);
      expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')).toHaveLength(1);
      expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT')).toHaveLength(1);
      const llms = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
      expect(llms).toHaveLength(2);
      const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
      expect(tools).toHaveLength(2);
      expect(tools.map(s => s.attributes['gen_ai.tool.call.id']).sort()).toEqual(['tool_a', 'tool_b']);
      expect(llms.every(s => s.attributes['gen_ai.usage.input_tokens'] === input)).toBe(true);
      for (const [id, output] of [['msg_first', 7], ['msg_last', 5]] as const) {
        expect(llms.find(s => s.attributes['gen_ai.response.id'] === id)?.attributes).toMatchObject({
          'gen_ai.usage.output_tokens': output, 'gen_ai.usage.total_tokens': input + output,
        });
      }
      const agent = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT');
      expect(agent?.attributes).toMatchObject({
        'gen_ai.usage.input_tokens': 2 * input,
        'gen_ai.usage.output_tokens': 12,
        'gen_ai.usage.total_tokens': 2 * input + 12,
      });
      // The released converter still lacks the canonical reasoning mapping.
      // Above, the producer and normalized events verify that the canonical
      // count survives per response; never let it leak to unrelated spans.
      expect(spans.filter(s => s.attributes['gen_ai.span.kind'] !== 'LLM')
        .every(s => s.attributes['gen_ai.usage.reasoning.output_tokens'] === undefined)).toBe(true);
      expect([...llms, ...tools].every(s => s.duration[0] * 1e9 + s.duration[1] > 0)).toBe(true);
      const ids = new Set(spans.map(s => s.spanContext().spanId));
      expect(ids.size).toBe(spans.length);
      // ENTRY may retain an incoming/external parent; every descendant must
      // resolve inside the exported tree.
      for (const span of spans) if (span.attributes['gen_ai.span.kind'] !== 'ENTRY' && span.parentSpanId) {
        expect(ids.has(span.parentSpanId), JSON.stringify(spans.map(s => ({ kind: s.attributes['gen_ai.span.kind'], id: s.spanContext().spanId, parent: s.parentSpanId })))).toBe(true);
      }
      const count = spans.length;
      await flusher.sendBatch(masked);
      expect(spans).toHaveLength(count);
    } finally { await flusher.shutdown(); }
  });

  it.each([
    { terminal: 'session.step.ended', reasoning: -1, output: 21 },
    { terminal: 'session.step.failed', reasoning: -1, output: 21 },
    { terminal: 'session.step.ended', reasoning: 9, output: 30 },
    { terminal: 'session.step.failed', reasoning: 9, output: 30 },
  ])('preserves known usage through trace conversion on $terminal with reasoning $reasoning', async ({ terminal, reasoning, output }) => {
    const raw: Record<string, unknown>[] = [];
    const now = Date.now() - 20_000;
    const error = { name: 'APIError' };
    const failed = terminal === 'session.step.failed';
    const events = [
      { type: 'session.execution.started', data: {} },
      { type: 'session.step.started', data: { assistantMessageID: 'msg_usage', agent: 'build',
        model: { id: 'gpt-test', providerID: 'openai' }, started: now + 100 } },
      { type: terminal, data: { assistantMessageID: 'msg_usage', finish: 'stop',
        tokens: { input: 60, output: 21, reasoning, cache: { read: 40, write: 0 } },
        ...(failed ? { error } : {}),
      } },
      { type: failed ? 'session.execution.failed' : 'session.execution.succeeded', data: failed ? { error } : {} },
    ].map((event, index) => ({
      id: `evt_usage_${index}`, type: event.type, created: now + index * 100,
      data: { sessionID: 'ses_usage', ...event.data },
    }));
    let done!: () => void;
    const drained = new Promise<void>(resolve => { done = resolve; });
    const cleanup = await setupV2({
      location: { directory: '/synthetic/project' },
      session: { hook: async () => ({ dispose() {} }) },
      event: { async *subscribe() { for (const event of events) yield event; done(); } },
    }, {
      common: (id: string, state: { currentTurn?: { turnId: string; traceId: string } }) => ({
        'user.id': 'synthetic-user', 'gen_ai.agent.type': 'opencode', 'gen_ai.session.id': id,
        'gen_ai.turn.id': state.currentTurn?.turnId, trace_id: state.currentTurn?.traceId,
      }),
      writeRecord: (record: Record<string, unknown>) => raw.push(record), writeError: (where: string, err: unknown) => { throw new Error(`${where}: ${err}`); },
      inferProviderName: (id: string) => id, recordUpstreamEnvOnce() {},
    });
    await drained; cleanup();
    const normalized = (await Promise.all(raw.map(r => transformHookRecord(r, ClientType.OpenCode, 'opencode'))))
      .filter((r): r is AgentActivityEntry => r !== null);
    const expected = { 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': output, 'gen_ai.usage.total_tokens': 100 + output };
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true,
      endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf', serviceName: 'usage-v2',
    }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {},
    }));
    try {
      await flusher.sendBatch(normalized);
      const usage = ['LLM', 'AGENT'].map(kind => {
        const matching = spans.filter(span => span.attributes['gen_ai.span.kind'] === kind);
        expect(matching).toHaveLength(1);
        return matching[0].attributes;
      });
      expect(usage).toMatchObject([expected, expected]);
    } finally { await flusher.shutdown(); }
    for (const records of [raw, normalized]) {
      const responses = records.filter(r => r['event.name'] === 'llm.response');
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject(expected);
      for (const key of ['gen_ai.usage.reasoning_tokens', 'gen_ai.usage.reasoning.output_tokens']) {
        if (reasoning < 0) expect(responses[0]).not.toHaveProperty(key);
        else expect(responses[0][key]).toBe(reasoning);
      }
    }
  });

  it.each(['session.execution.interrupted', 'session.execution.failed', 'session.deleted'])(
    'keeps both parallel tool pairs through real trace preparation/conversion on %s', async terminal => {
      const raw: Record<string, unknown>[] = [];
      const events: Record<string, unknown>[] = [];
      const now = Date.now() - 20000;
      const add = (type: string, data: Record<string, unknown> = {}) => events.push({
        id: `evt_parallel_${events.length}`, type, created: now + events.length * 100,
        data: { sessionID: 'ses_parallel', ...data },
      });
      add('session.execution.started');
      add('session.step.started', { assistantMessageID: 'msg_parallel', model: { id: 'gpt-test', providerID: 'openai' }, agent: 'build', started: now + 100 });
      for (const id of ['tool_a', 'tool_b']) {
        add('session.tool.input.started', { assistantMessageID: 'msg_parallel', id, name: 'read' });
        add('session.tool.called', { assistantMessageID: 'msg_parallel', id, input: { path: 'synthetic.txt' } });
      }
      add(terminal, terminal.endsWith('failed') ? { error: { name: 'APIError' } } : { reason: 'user' });
      let done!: () => void;
      const drained = new Promise<void>(resolve => { done = resolve; });
      const cleanup = await setupV2({
        location: { directory: '/synthetic/project' },
        session: { hook: async () => ({ dispose() {} }) },
        event: { async *subscribe() { for (const event of events) yield event; done(); } },
      }, {
        common: (id: string, state: { currentTurn?: { turnId: string; traceId: string } }) => ({
          'user.id': 'synthetic-user', 'gen_ai.agent.type': 'opencode', 'gen_ai.session.id': id,
          'gen_ai.turn.id': state.currentTurn?.turnId, trace_id: state.currentTurn?.traceId,
        }),
        writeRecord: (record: Record<string, unknown>) => raw.push(record),
        writeError: (where: string, error: unknown) => { throw new Error(`${where}: ${error}`); },
        inferProviderName: (id: string) => id, recordUpstreamEnvOnce() {},
      });
      await drained; cleanup();
      const normalized = (await Promise.all(raw.map(r => transformHookRecord(r, ClientType.OpenCode, 'opencode'))))
        .filter((r): r is AgentActivityEntry => r !== null);
      const prepared = prepareTraceEvents(normalized);
      expect(prepared.filter(r => r['event.name'] === 'tool.result')).toHaveLength(2);
      expect(new Set(normalized.map(r => r['event.id'])).size).toBe(normalized.length);
      const spans: ReadableSpan[] = [];
      const flusher = new OtlpTraceFlusher({ enabled: true,
        endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf', serviceName: 'parallel-v2',
      }, undefined, () => ({
        export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); }, shutdown: async () => {},
      }));
      try {
        await flusher.sendBatch(normalized);
        const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
        expect(tools.map(s => s.attributes['gen_ai.tool.call.id']).sort()).toEqual(['tool_a', 'tool_b']);
        expect(tools.every(s => s.duration[0] * 1e9 + s.duration[1] > 0)).toBe(true);
        expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(1);
        expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')).toHaveLength(1);
        expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT')).toHaveLength(1);
        const count = spans.length;
        await flusher.sendBatch(normalized);
        expect(spans).toHaveLength(count);
      } finally { await flusher.shutdown(); }
    },
  );
});
