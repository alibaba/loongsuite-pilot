import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { QoderTraceInput } from '../../src/inputs/qoder-trace/qoder-trace-input.js';
import { QoderModelCatalog } from '../../src/inputs/qoder-trace/model-catalog.js';
import { StateStore } from '../../src/checkpoints/state-store.js';
import { InputManager } from '../../src/core/input-manager.js';
import { CorrelationStore } from '../../src/core/upstream-link/correlation-store.js';
import { TraceLinker } from '../../src/core/upstream-link/trace-linker.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { MockFlusher } from '../helpers/mock-flusher.js';
import { publishQoderWakeup, qoderSourceKey, qoderWakeupRoot } from '../../assets/hooks/qoder/hook-wakeup.mjs';
import type { AgentActivityEntry } from '../../src/types/index.js';

// Synthetic fixtures follow Qoder CLI 1.1.81's native sidechain protocol.
// sessionId is shared; agentId and parent_tool_use_id identify executions.
const session = 'synthetic-root-session';
const epoch = Date.now() - 120_000;
const at = (second: number) => new Date(epoch + second * 1000).toISOString();
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const secret = 'sk-' + 'qoderSynthetic'.repeat(3);
function prompt(id: string, second: number, call?: string, agent?: string, parentAgent?: string) {
  return { type: 'user', uuid: id, timestamp: at(second), entrypoint: 'cli', sessionId: session,
    ...(agent ? { agentId: agent, isSidechain: true } : {}),
    ...(call ? { isDelegatedTask: true, parent_tool_use_id: call } : {}),
    ...(parentAgent ? { parent_agent_id: parentAgent } : {}),
    message: { role: 'user', content: `synthetic task ${id} ${secret}` } };
}
function assistant(id: string, second: number, content: object[], tokens = 11, terminal = 'end_turn') {
  return { type: 'assistant', uuid: id, timestamp: at(second), entrypoint: 'cli', sessionId: session,
    message: { id, role: 'assistant', model: 'synthetic-model', content, stop_reason: terminal,
      usage: { input_tokens: tokens, output_tokens: 3, cache_read_input_tokens: 4, request_id: `req-${id}` } } };
}
function dispatch(call: string, second: number, peer: string, background = false) {
  return [assistant(`model-${call}`, second, [{ type: 'tool_use', id: call, name: 'Agent',
    input: { prompt: `delegated ${call} ${secret}`, subagent_type: 'synthetic-reader', run_in_background: background } }], 13, 'tool_use'),
    { type: 'user', timestamp: at(second + 0.1), sessionId: session,
      toolUseResult: { kind: background ? 'agent-started' : 'agent-result', agentId: peer,
        agentType: 'synthetic-reader', state: background ? 'running' : 'completed', content: `result ${peer} ${secret}` },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: `result ${peer} ${secret}` }] } }];
}
const end = (id: string, second: number, tokens = 11) => [
  assistant(id, second, [{ type: 'text', text: `answer ${id} ${secret}` }], tokens),
  { type: 'last-prompt', sessionId: session },
];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

async function harness(agentId: 'qoder', upstream = false, configureCollector?: (collector: any) => void, hostProduct?: 'app',
  agentsConfig?: Record<string, { captureMessageContent: boolean }>) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-child-pipeline-')));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const parent = path.join(root, `${session}.jsonl`);
  const child = (id: string) => path.join(root, session, 'subagents', `agent-${id}.jsonl`);
  const events = new MockFlusher();
  let input: QoderTraceInput;
  let manager: InputManager;
  let state: StateStore;
  const start = async () => {
    state = new StateStore(path.join(root, 'input-state.json')); await state.load();
    manager = new InputManager(); manager.setFlusher(events); manager.setMaskConfig({ mode: 'all', types: [] });
    if (agentsConfig) manager.setAgentsConfig(agentsConfig);
    if (upstream) manager.setTraceLinker(new TraceLinker(new CorrelationStore(path.join(root, 'acp-correlate')), { retries: 0 }));
    input = new QoderTraceInput({ stateStore: state, dataDir: root, logDir: path.join(root, 'history'), pollIntervalMs: 60_000,
      resolveTraceContext: entries => manager.stampTraceContext(entries) });
    configureCollector?.((input as any).transcriptSource.collector);
    vi.spyOn(input as any, 'readCliIntercept').mockResolvedValue({ systemPrompt: null, tokens: [] });
    vi.spyOn(input as any, 'readCliSegments').mockResolvedValue([]);
    vi.spyOn(input as any, 'readIdeSqliteTokens').mockResolvedValue({ rows: [], matchedDbPath: null });
    manager.registerInput(input); await input.start(); await (input as any).cyclePromise;
  };
  const cycle = async () => {
    for (let i = 0; i < 4; i++) { await (input as any).runCycle(); await new Promise(resolve => setTimeout(resolve, 5)); }
    await state.save();
  };
  const stop = async () => { await manager?.stopAll(); await state?.save(); };
  cleanup.push(stop);
  const write = async (id: string | null, rows: object[], append = false) => {
    if (hostProduct) rows = rows.map(row => (row as any).type === 'user' && (row as any).uuid
      ? { ...row, businessIdentity: { product: hostProduct } } : row);
    const file = id ? child(id) : parent; await fs.mkdir(path.dirname(file), { recursive: true });
    await fs[append ? 'appendFile' : 'writeFile'](file, jsonl(rows));
    expect(publishQoderWakeup({ session_id: session, transcript_path: parent,
      hook_event_name: id ? 'SubagentStop' : 'Stop', cwd: root,
      ...(hostProduct && !id ? { parent_business_info: { product: hostProduct } } : {}),
      ...(id ? { agent_id: id, agent_type: 'synthetic-reader', agent_transcript_path: file } : {}),
    }, { dataDir: root, agentId })).toBe(true);
  };
  const entries = () => events.batchCalls.flat().filter(entry => entry['event.name'] !== 'agent.input');
  return { root, parent, child, start, stop, cycle, write, entries };
}

async function spansFor(entries: AgentActivityEntry[]) {
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'qoder-child-test', protocol: 'http/protobuf',
    endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }] }, undefined,
  () => ({ export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} }));
  try { await flusher.sendBatch(entries); await flusher.flush(); return spans; }
  finally { await flusher.shutdown(); }
}

describe.each(['qoder'] as const)('%s independent native child work', agentId => {
  it.each([
    { scenario: 'recent', offset: 0, fallback: 'GLM-5.5' },
    { scenario: 'historical', offset: -3600, fallback: 'gmodel_latest' },
  ])('uses the matching Stop label only for its own parent delegation ($scenario)', async ({ offset, fallback }) => {
    const key = 'gmodel_latest';
    vi.spyOn(QoderModelCatalog.prototype, 'read').mockResolvedValue(new Map([[key, 'GLM-5.5']]));
    const h = await harness(agentId);
    const turn = (id: string, start: number) => {
      const [call, result] = dispatch(id, start + 1, id + '-child');
      return [{ ...prompt(id, start), requestSetId: id, businessModelKey: key },
        { ...call, message: { ...call.message, model: key } }, result, ...end(id + '-end', start + 4)];
    };
    // Both calls are queued before the first scan. Only the second has a matching Stop.
    await h.write(null, turn('other', offset));
    await h.write(null, turn('one', offset + 10), true);
    expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent, hook_event_name: 'Stop',
      parent_request_set_id: 'one', parent_business_info: { model_key: key }, model: 'GLM-5.4',
    }, { dataDir: h.root, agentId })).toBe(true);
    const [childCall] = dispatch('nested', offset + 12, 'nested-child');
    await h.write('one-child', [
      { ...prompt('child', offset + 11.1, 'one', 'one-child', session), requestSetId: 'one' },
      { ...childCall, message: { ...childCall.message, model: key } }, ...end('child-end', offset + 13),
    ]);
    await h.start(); await h.cycle(); await h.stop();
    const entries = h.entries();
    const invokes = entries.filter(e => e['event.name'] === 'gen_ai.agent.invoke');
    const response = entries.find(e => e['event.name'] === 'llm.response' && e['gen_ai.response.id'] === 'model-one');
    expect(response?.['gen_ai.request.model']).toBe('GLM-5.4');
    expect(invokes).toHaveLength(3);
    expect(Object.fromEntries(invokes.map(e => [e['gen_ai.tool.call.id'], e['gen_ai.request.model']])))
      .toEqual({ other: fallback, one: 'GLM-5.4', nested: fallback });
  });

  it('keeps App identity on early delegation, child work and final exported resources', async () => {
    const h = await harness(agentId, false, undefined, 'app');
    await h.write(null, [prompt('app-parent', 0), ...dispatch('app-call', 1, 'app-child')]);
    await h.start(); await h.cycle();
    expect(h.entries().filter(entry => entry['event.name'] === 'gen_ai.agent.invoke')).toHaveLength(1);
    expect(h.entries().every(entry => entry['gen_ai.agent.type'] === 'qoder-app')).toBe(true);
    await h.write('app-child', [prompt('app-child', 1.1, 'app-call', 'app-child', session), ...end('app-child-end', 4)]);
    await h.write(null, end('app-parent-end', 6), true);
    await h.cycle(); await h.stop();
    expect(h.entries().every(entry => entry['gen_ai.agent.type'] === 'qoder-app')).toBe(true);
    const spans = await spansFor(h.entries());
    expect(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'AGENT')).toHaveLength(2);
    expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    for (const span of spans) expect(span.resource.attributes).toMatchObject({
      'gen_ai.agent.type': 'qoder-app', 'gen_ai.framework': 'qoder-app', 'gen_ai.agent.system': 'qoder-app',
    });
    const ids = new Set(spans.map(span => span.spanContext().spanId));
    for (const span of spans) if (span.parentSpanId) expect(ids.has(span.parentSpanId)).toBe(true);
  });

  it.each([false, true])('exports the nested TOOL parent after delayed discovery and a durable restart (omit parent=%s)', async omitParent => {
    let clock = Date.now();
    let queue: string[] = [];
    const h = await harness(agentId, false, collector => {
      collector.now = () => clock; collector.stableMs = 0; collector.settleMs = 0;
      let index = 0;
      collector.discovery = { async read() { const name = queue[index++]; return name ? { name, isDirectory: () => true } : null; }, async close() {} };
    });
    await h.write(null, [prompt('parent', 0), ...dispatch('root-outer', 1, 'outer'), ...end('parent-end', 8)]);
    await h.write('outer', [prompt('outer', 1.1, 'root-outer', 'outer', omitParent ? undefined : session),
      ...dispatch('outer-inner', 2, 'inner'), ...end('outer-end', 6)]);
    await h.write('inner', [prompt('inner', 2.1, 'outer-inner', 'inner', omitParent ? undefined : 'outer'), ...end('inner-end', 5)]);
    const historical = path.join(h.root, 'historical.jsonl'); await fs.writeFile(historical, '');
    const histories = [];
    for (let i = 0; i < 420; i++) {
      const sid = `history-${i}`; const key = qoderSourceKey(sid, historical);
      const directory = path.join(qoderWakeupRoot(h.root, agentId), key);
      await fs.mkdir(path.join(directory, 'events'), { recursive: true });
      await fs.writeFile(path.join(directory, 'source.json'), JSON.stringify({ schema: 1, key, agentId,
        sessionId: sid, transcriptPath: historical, observedSize: 0 }));
      histories.push(key);
    }
    queue = [qoderSourceKey(session, h.child('inner')), ...histories,
      qoderSourceKey(session, h.child('outer')), qoderSourceKey(session, h.parent)];
    await h.start(); expect(h.entries()).toEqual([]); await h.stop(); clock += 61_000;
    await h.start();
    for (let i = 0; i < 5; i++) { await h.cycle(); clock += 10_000; }
    await h.stop();
    const entries = h.entries();
    expect(entries.filter(entry => entry['gen_ai.agent.id'] === 'inner').every(entry => entry['gen_ai.agent.parent.id'] === 'outer')).toBe(true);
    const spans = await spansFor(entries);
    const agents = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
    expect(agents).toHaveLength(3);
    expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    expect(new Set(spans.map(span => span.spanContext().spanId)).size).toBe(spans.length);
    const inner = agents.find(span => span.attributes['gen_ai.agent.id'] === 'inner')!;
    const owningTool = spans.find(span => span.spanContext().spanId === inner.parentSpanId)!;
    expect(owningTool.attributes['gen_ai.span.kind']).toBe('TOOL');
    expect(owningTool.attributes['gen_ai.tool.call.id']).toBe('outer-inner');
    expect(owningTool.attributes['gen_ai.agent.id']).toBe('outer');
    expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain(secret);
  });

  it.each([false, true])('keeps already published delegation in one trace when correlation arrives later (restart=%s)', async restart => {
    const h = await harness(agentId, true);
    await h.write(null, [prompt('published-parent', 0), ...dispatch('published-call', 1, 'published-child')]);
    await h.start(); await h.cycle();
    const early = h.entries().find(entry => entry['event.name'] === 'gen_ai.agent.invoke')!;
    expect(early).toBeDefined();
    const originalTrace = early.trace_id;
    if (restart) { await h.stop(); await h.start(); }
    await fs.mkdir(path.join(h.root, 'acp-correlate'));
    await fs.writeFile(path.join(h.root, 'acp-correlate', `${session}.jsonl`), jsonl([
      { type: 'session', traceparent: `00-${'f'.repeat(32)}-${'e'.repeat(16)}-01` },
    ]));
    await h.write(null, end('published-parent-end', 4), true);
    await h.write('published-child', [prompt('published-child-input', 1.1, 'published-call', 'published-child'), ...end('published-child-end', 3)]);
    await h.cycle(); await h.stop();
    expect(new Set(h.entries().map(entry => entry.trace_id))).toEqual(new Set([originalTrace]));
    const spans = await spansFor(h.entries());
    expect(spans.every(span => span.spanContext().traceId === originalTrace)).toBe(true);
    const child = spans.find(span => span.attributes['gen_ai.agent.id'] === 'published-child'
      && span.attributes['gen_ai.span.kind'] === 'AGENT')!;
    expect(spans.some(span => span.spanContext().spanId === child.parentSpanId)).toBe(true);
  });

  it.each([false, true])('resolves upstream records arriving after the first prompt (restart=%s)', async restart => {
    const h = await harness(agentId, true);
    await h.write(null, [prompt('late-parent', 0)]);
    await h.start(); await h.cycle();
    expect(h.entries()).toEqual([]);
    if (restart) { await h.stop(); await h.start(); }
    const traceId = 'd'.repeat(32);
    await fs.mkdir(path.join(h.root, 'acp-correlate'));
    await fs.writeFile(path.join(h.root, 'acp-correlate', `${session}.jsonl`), jsonl([
      { type: 'session', traceparent: `00-${traceId}-${'e'.repeat(16)}-01` },
    ]));
    await h.write(null, [...dispatch('late-call', 1, 'late-child'), ...end('late-parent-end', 4)], true);
    await h.write('late-child', [prompt('late-child-input', 1.1, 'late-call', 'late-child'), ...end('late-child-end', 3)]);
    await h.cycle(); await h.stop();
    const entries = h.entries();
    expect(entries.filter(entry => entry['gen_ai.agent.id'] === 'late-child').length).toBeGreaterThan(0);
    expect(new Set(entries.map(entry => entry.trace_id))).toEqual(new Set([traceId]));
    expect((await spansFor(entries)).every(span => span.spanContext().traceId === traceId)).toBe(true);
  });

  it('uses the owning hook context for an early invoke when two business sessions queue in one native session', async () => {
    const h = await harness(agentId);
    const previous = process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
    const delegated = dispatch('identity-call', 1, 'identity-child');
    try {
      process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = 'gen_ai.session.id=business-first';
      await fs.writeFile(h.parent, jsonl([prompt('identity-parent', 0), delegated[0],
        { type: 'progress', timestamp: at(1.01), data: { hookEvent: 'SubagentStart' } }]));
      expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent,
        hook_event_name: 'SubagentStart', agent_id: 'identity-child', cwd: h.root,
      }, { dataDir: h.root, agentId })).toBe(true);
      await h.write(null, [delegated[1], ...end('identity-parent-end', 3)], true);
      await h.write('identity-child', [prompt('identity-child-input', 1.1, 'identity-call', 'identity-child'), ...end('identity-child-end', 2)]);
      process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = 'gen_ai.session.id=business-second';
      await h.write(null, [prompt('later-parent', 4), ...end('later-parent-end', 5)], true);
    } finally {
      if (previous === undefined) delete process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
      else process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = previous;
    }
    await h.start(); await h.cycle(); await h.stop();
    const work = h.entries().filter(entry => entry['gen_ai.tool.call.id'] === 'identity-call');
    for (const name of ['gen_ai.agent.invoke', 'tool.call', 'tool.result', 'gen_ai.agent.result']) {
      const event = work.find(entry => entry['event.name'] === name)!;
      expect(event).toBeDefined();
      expect(event['gen_ai.session.id']).toBe('business-first');
    }
    expect(new Set(work.map(entry => entry['gen_ai.turn.id'])).size).toBe(1);
    expect(new Set(work.map(entry => entry['gen_ai.agent.invocation.id'])).size).toBe(1);
  });

  it('shares the proven trailing Stop context with delegation invoke, tool and result', async () => {
    const h = await harness(agentId);
    const previous = process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
    try {
      process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = 'gen_ai.session.id=business-control-tail';
      await h.write(null, [prompt('control-parent', 0), ...dispatch('control-call', 1, 'control-child'),
        ...end('control-parent-end', 3),
        { type: 'user', entrypoint: 'cli', userType: 'external', timestamp: at(3.1),
          message: { role: 'user', content: '<command-message>exit</command-message>\n<command-name>/exit</command-name>' } }]);
    } finally {
      if (previous === undefined) delete process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
      else process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = previous;
    }
    await h.start(); await h.cycle(); await h.stop();
    const work = h.entries().filter(entry => entry['gen_ai.tool.call.id'] === 'control-call');
    for (const name of ['gen_ai.agent.invoke', 'tool.call', 'tool.result', 'gen_ai.agent.result']) {
      const event = work.find(entry => entry['event.name'] === name)!;
      expect(event).toBeDefined();
      expect(event['gen_ai.session.id']).toBe('business-control-tail');
    }
    expect(new Set(work.map(entry => entry['gen_ai.turn.id'])).size).toBe(1);
    expect(new Set(work.map(entry => entry['gen_ai.agent.invocation.id'])).size).toBe(1);
  });

  it('joins parallel children to actual TOOL spans and preserves native sessions, usage, audit IDs and masking', async () => {
    const h = await harness(agentId);
    await h.write(null, [prompt('parent', 0), ...dispatch('call-a', 1, 'child-a'), ...dispatch('call-b', 2, 'child-b'), ...end('parent-end', 6, 17)]);
    await h.write('child-a', [prompt('child-a-user', 1.01, 'call-a', 'child-a'),
      assistant('child-a-tool-model', 1.1, [{ type: 'tool_use', id: 'child-read', name: 'Read', input: { path: 'synthetic.txt' } }], 3, 'tool_use'),
      { type: 'user', timestamp: at(1.2), message: { content: [{ type: 'tool_result', tool_use_id: 'child-read', content: 'synthetic read' }] } },
      ...end('child-a-end', 4, 5)]);
    await h.write('child-b', [prompt('child-b-user', 2.01, 'call-b', 'child-b'), ...end('child-b-end', 5, 7)]);
    await h.start(); await h.cycle(); await h.stop();
    const entries = h.entries();
    expect(entries.filter(e => e['event.name'] === 'gen_ai.agent.invoke')).toHaveLength(2);
    expect(entries.filter(e => e['event.name'] === 'gen_ai.agent.result')).toHaveLength(2);
    expect(new Set(entries.map(e => e['gen_ai.session.id']))).toEqual(new Set([session]));
    expect(new Set(entries.map(e => e['gen_ai.turn.id'])).size).toBe(3);
    expect(new Set(entries.map(e => e['event.id'])).size).toBe(entries.length);
    expect(new Set(entries.map(e => e.trace_id)).size).toBe(1);
    expect(JSON.stringify(entries)).not.toContain(secret);
    for (const id of ['child-a', 'child-b']) {
      const work = entries.filter(e => e['gen_ai.agent.id'] === id);
      const invoke = entries.find(e => e['event.name'] === 'gen_ai.agent.invoke' && e['gen_ai.tool.call.id'] === `call-${id.slice(-1)}`)!;
      expect(work.length).toBeGreaterThan(0);
      expect(work.every(e => e['gen_ai.agent.parent.invocation.id'] === invoke['gen_ai.agent.invocation.id'])).toBe(true);
      expect(work.every(e => e['gen_ai.agent.parent.id'] === session)).toBe(true);
    }
    const spans = await spansFor(entries);
    const tools = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(tools).toHaveLength(3);
    const agents = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'AGENT');
    expect(agents).toHaveLength(3);
    expect(agents.every(span => span.attributes['gen_ai.agent.invocation.id'] === undefined)).toBe(true);
    for (const id of ['child-a', 'child-b']) {
      const agent = agents.find(s => s.attributes['gen_ai.agent.id'] === id)!;
      expect(agent).toBeDefined();
      const invoke = entries.find(e => e['event.name'] === 'gen_ai.agent.invoke' && e['gen_ai.tool.call.id'] === `call-${id.slice(-1)}`)!;
      expect(agent.parentSpanId).toBe(invoke.span_id);
      expect(tools.some(s => s.spanContext().spanId === agent.parentSpanId)).toBe(true);
    }
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(6);
    expect(agents.find(s => s.attributes['gen_ai.agent.id'] === session)!.attributes['gen_ai.usage.input_tokens']).toBe(43);
    const replay = await spansFor(entries);
    const identity = (batch: ReadableSpan[]) => batch.map(span => [span.spanContext().traceId,
      span.spanContext().spanId, span.parentSpanId]).sort();
    expect(identity(replay)).toEqual(identity(spans));
  });

  it('retains a late child through restart and gives reused work a new incoming invocation', async () => {
    const h = await harness(agentId);
    await h.write(null, [prompt('parent', 0), ...dispatch('call-first', 1, 'reused', true), ...end('parent-end', 2)]);
    await h.write('reused', [prompt('child-first', 1.01, 'call-first', 'reused')]);
    await h.start(); await h.cycle(); await h.stop();
    expect(h.entries().filter(e => e['gen_ai.agent.id'] === 'reused')).toEqual([]);
    expect(h.entries().filter(e => e['event.name'] === 'gen_ai.agent.result')).toEqual([]);
    await h.write('reused', end('late-child-end', 8), true);
    await h.start(); await h.cycle(); await h.stop();
    const first = h.entries().filter(e => e['gen_ai.agent.id'] === 'reused');
    expect(first.length).toBeGreaterThan(0);
    const firstInvocation = first[0]['gen_ai.agent.parent.invocation.id'];
    await h.write(null, [{ type: 'user', uuid: 'notification', timestamp: at(9), isMeta: true,
      origin: { kind: 'task-notification' }, message: { role: 'user', content: [{ type: 'text',
        text: `<task-notification><tool-use-id>call-first</tool-use-id><status>completed</status><result>late result ${secret}</result></task-notification>` }] } },
    ...end('delivery-reply', 9.5)], true);
    await h.start(); await h.cycle(); await h.stop();
    const delivered = h.entries().filter(e => e['event.name'] === 'gen_ai.agent.result');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]['gen_ai.agent.invocation.id']).toBe(firstInvocation);
    expect(delivered[0]['gen_ai.agent.peer.id']).toBe('reused');
    expect(delivered[0]['gen_ai.turn.id']).not.toBe(h.entries().find(e => e['event.name'] === 'gen_ai.agent.invoke')!['gen_ai.turn.id']);
    await h.write(null, [prompt('parent-second', 10), ...dispatch('call-second', 11, 'reused'), ...end('parent-second-end', 15)], true);
    await h.write('reused', [prompt('child-second', 11.01, 'call-second', 'reused'), ...end('child-second-end', 14)], true);
    await h.start(); await h.cycle(); await h.stop();
    const all = h.entries();
    const childTurns = new Map(all.filter(e => e['gen_ai.agent.id'] === 'reused').map(e => [e['gen_ai.turn.id'], e['gen_ai.agent.parent.invocation.id']]));
    expect(childTurns.size).toBe(2);
    expect(new Set(childTurns.values()).size).toBe(2);
    expect(first.every(e => e['gen_ai.agent.parent.invocation.id'] === firstInvocation)).toBe(true);
    expect(new Set(all.map(e => e['event.id'])).size).toBe(all.length);
    expect(all.filter(e => e['event.name'] === 'gen_ai.agent.invoke')).toHaveLength(2);
    expect(all.filter(e => e['event.name'] === 'gen_ai.agent.result')).toHaveLength(2);
  });

  it('preserves the actual upstream context and attaches a grandchild to its immediate parent tool', async () => {
    const h = await harness(agentId, true);
    const traceId = '1234567890abcdef1234567890abcdef';
    await fs.mkdir(path.join(h.root, 'acp-correlate'));
    await fs.writeFile(path.join(h.root, 'acp-correlate', `${session}.jsonl`), jsonl([{ type: 'session', traceparent: `00-${traceId}-abcdef1234567890-01` }]));
    await h.write(null, [prompt('parent', 0), ...dispatch('call-child', 1, 'child'), ...end('parent-end', 7)]);
    await h.write('child', [prompt('child-input', 1.01, 'call-child', 'child'), ...dispatch('call-grandchild', 2, 'grandchild'), ...end('child-end', 6)]);
    await h.write('grandchild', [prompt('grandchild-input', 2.01, 'call-grandchild', 'grandchild', 'child'), ...end('grandchild-end', 5)]);
    await h.start(); await h.cycle(); await h.stop();
    const entries = h.entries();
    expect(new Set(entries.map(e => e.trace_id))).toEqual(new Set([traceId]));
    const nested = entries.find(e => e['gen_ai.agent.id'] === 'child' && e['event.name'] === 'gen_ai.agent.invoke')!;
    expect(nested['gen_ai.agent.parent.invocation.id']).toBeDefined();
    expect(nested['gen_ai.agent.invocation.id']).not.toBe(nested['gen_ai.agent.parent.invocation.id']);
    expect(entries.filter(e => e['gen_ai.agent.id'] === 'grandchild').every(e => e['gen_ai.agent.parent.id'] === 'child')).toBe(true);
    const spans = await spansFor(entries);
    const grandchild = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT' && s.attributes['gen_ai.agent.id'] === 'grandchild')!;
    expect(grandchild.parentSpanId).toBe(nested.span_id);
  });

  it('honours captureMessageContent=false on parser, invoke and delegation output', async () => {
    const h = await harness(agentId);
    await fs.writeFile(path.join(h.root, 'config.json'), JSON.stringify({ agents: { qoder: { captureMessageContent: false } } }));
    await h.write(null, [prompt('parent', 0), ...dispatch('call-child', 1, 'child'), ...end('parent-end', 7)]);
    await h.write('child', [prompt('child-input', 1.01, 'call-child', 'child'), ...end('child-end', 6)]);
    await h.start(); await h.cycle(); await h.stop();
    const entries = h.entries();
    expect(entries.some(e => e['event.name'] === 'gen_ai.agent.invoke')).toBe(true);
    expect(entries.some(e => e['gen_ai.agent.id'] === 'child')).toBe(true);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('synthetic task parent');
    expect(serialized).not.toContain('delegated call-child');
    expect(serialized).not.toContain('answer parent-end');
    expect(entries.some(e => e['gen_ai.tool.call.arguments'] !== undefined)).toBe(false);
    expect(entries.some(e => e['gen_ai.tool.call.result'] !== undefined)).toBe(false);
    expect(entries.some(e => e['gen_ai.output.messages'] !== undefined)).toBe(false);
  });

  it('keeps content when the policy is absent', async () => {
    const h = await harness(agentId);
    await h.write(null, [prompt('parent', 0), ...dispatch('call-child', 1, 'child'), ...end('parent-end', 7)]);
    await h.write('child', [prompt('child-input', 1.01, 'call-child', 'child'), ...end('child-end', 6)]);
    await h.start(); await h.cycle(); await h.stop();
    const serialized = JSON.stringify(h.entries());
    expect(serialized).toContain('synthetic task parent');
    expect(serialized).toContain('delegated call-child');
    expect(serialized).toContain('answer parent-end');
  });

  it('strips content in the pipeline when only the agent policy is configured', async () => {
    // No config.json is written, so the Hook-side policy is inert: the configured pipeline
    // alone has to keep message content out of what leaves the process.
    const h = await harness(agentId, false, undefined, undefined, { qoder: { captureMessageContent: false } });
    await h.write(null, [prompt('parent', 0), ...dispatch('call-child', 1, 'child'), ...end('parent-end', 7)]);
    await h.write('child', [prompt('child-input', 1.01, 'call-child', 'child'), ...end('child-end', 6)]);
    await h.start(); await h.cycle(); await h.stop();
    const entries = h.entries();
    expect(entries.some(entry => entry['gen_ai.agent.id'] === 'child')).toBe(true);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('synthetic task parent');
    expect(serialized).not.toContain('delegated call-child');
    expect(serialized).not.toContain('answer parent-end');
    expect(entries.some(entry => entry['gen_ai.output.messages'] !== undefined)).toBe(false);
  });

  it('exports a failed turn that only StopFailure observes, without an assistant row', async () => {
    const h = await harness(agentId, false, collector => { collector.stableMs = 0; collector.settleMs = 0; });
    await fs.writeFile(h.parent, jsonl([prompt('failed', 0)]));
    expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent,
      hook_event_name: 'StopFailure', cwd: h.root }, { dataDir: h.root, agentId })).toBe(true);
    await h.start(); await h.cycle(); await h.stop();
    const terminal = h.entries().find(entry => entry['gen_ai.turn.end'] === true);
    expect(terminal).toBeDefined();
    expect(terminal!['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(terminal!['error.type']).toBe('qoder.turn_failed');
    const spans = await spansFor(h.entries());
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.attributes['error.type']).toBe('qoder.turn_failed');
    }
  });

  it('does not label a later successful turn as failed', async () => {
    const h = await harness(agentId, false, collector => { collector.stableMs = 0; collector.settleMs = 0; });
    await fs.writeFile(h.parent, jsonl([prompt('failed', 0)]));
    expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent,
      hook_event_name: 'StopFailure', cwd: h.root }, { dataDir: h.root, agentId })).toBe(true);
    await h.start(); await h.cycle();
    await h.write(null, [prompt('failed', 0), prompt('recovered', 2), ...end('recovered-end', 5)]);
    await h.cycle(); await h.stop();
    const turns = new Map(h.entries().map(entry => [entry['gen_ai.turn.id'], entry]));
    expect(turns.size).toBeGreaterThan(1);
    const failed = h.entries().filter(entry => entry['error.type'] === 'qoder.turn_failed');
    expect(failed).toHaveLength(1);
  });

  it('scopes the ERROR status to the failed turn inside a mixed batch', async () => {
    const h = await harness(agentId, false, collector => { collector.stableMs = 0; collector.settleMs = 0; });
    // The failed turn keeps a partial reply so it owns inner spans too: without the flusher's
    // kind filter those STEP / LLM / TOOL spans would inherit ERROR alongside ENTRY / AGENT.
    await fs.writeFile(h.parent, jsonl([{ ...prompt('failed', 0), requestSetId: 'request-failed' },
      assistant('failed-partial', 2, [{ type: 'text', text: `partial ${secret}` }], 11, 'tool_use')]));
    expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent,
      hook_event_name: 'StopFailure', cwd: h.root, parent_request_set_id: 'request-failed' },
      { dataDir: h.root, agentId })).toBe(true);
    await h.start(); await h.cycle();
    await h.write(null, [{ ...prompt('recovered', 6), requestSetId: 'request-recovered' },
      ...end('recovered-end', 9)], true);
    await h.cycle(); await h.stop();

    const entries = h.entries();
    const failedTurn = entries.find(entry => entry['error.type'] === 'qoder.turn_failed')?.['gen_ai.turn.id'];
    const cleanTurn = entries.find(entry => entry['gen_ai.turn.end'] === true
      && Array.isArray(entry['gen_ai.response.finish_reasons'])
      && entry['gen_ai.response.finish_reasons'].includes('end_turn'))?.['gen_ai.turn.id'];
    expect(failedTurn).toBeDefined();
    expect(cleanTurn).toBeDefined();
    expect(cleanTurn).not.toBe(failedTurn);

    const spans = await spansFor(entries);
    const turnSpanKinds = new Set(['ENTRY', 'AGENT']);
    const scoped = spans.filter(span => turnSpanKinds.has(span.attributes['gen_ai.span.kind'] as string));
    expect(scoped.filter(span => span.attributes['gen_ai.turn.id'] === failedTurn).length).toBeGreaterThan(0);
    expect(scoped.filter(span => span.attributes['gen_ai.turn.id'] === cleanTurn).length).toBeGreaterThan(0);
    for (const span of scoped) {
      const ownsFailure = span.attributes['gen_ai.turn.id'] === failedTurn;
      expect(span.status.code, `turn ${span.attributes['gen_ai.turn.id']}`)
        .toBe(ownsFailure ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
      if (!ownsFailure) expect(span.attributes['error.type']).toBeUndefined();
    }
    // The flusher marks only the spans that own a Turn. Widening its kind filter would
    // spread ERROR onto every STEP / LLM / TOOL span of the failed Turn as well.
    const inner = spans.filter(span => !turnSpanKinds.has(span.attributes['gen_ai.span.kind'] as string));
    expect(inner.length).toBeGreaterThan(0);
    for (const span of inner) {
      expect(span.attributes['error.type'], `inner ${span.attributes['gen_ai.span.kind']}`).toBeUndefined();
      expect(span.status.code, `inner ${span.attributes['gen_ai.span.kind']}`).not.toBe(SpanStatusCode.ERROR);
    }
  });

  it('keeps the failure status when a replay no longer has the StopFailure notice', async () => {
    const h = await harness(agentId, false, collector => { collector.stableMs = 0; collector.settleMs = 0; });
    // An earlier successful turn owns source.json, so the failed turn's only
    // lasting evidence is its native progress row once the notice is reclaimed.
    await h.write(null, [prompt('first', 0), ...end('first-end', 3)]);
    await fs.appendFile(h.parent, jsonl([prompt('second-failed', 5),
      { type: 'progress', timestamp: at(6), data: { hookEvent: 'StopFailure' } },
      { type: 'last-prompt', sessionId: session }]));
    expect(publishQoderWakeup({ session_id: session, transcript_path: h.parent,
      hook_event_name: 'StopFailure', cwd: h.root }, { dataDir: h.root, agentId })).toBe(true);
    await h.start(); await h.cycle(); await h.stop();
    const observed = h.entries().length;
    expect(h.entries().filter(entry => entry['error.type'] === 'qoder.turn_failed')).toHaveLength(1);
    const sources = qoderWakeupRoot(h.root, agentId);
    for (const key of await fs.readdir(sources)) {
      const events = path.join(sources, key, 'events');
      for (const name of await fs.readdir(events).catch(() => [] as string[])) {
        await fs.rm(path.join(events, name), { force: true });
      }
    }
    await fs.rm(path.join(h.root, 'input-state.json'), { force: true });
    await h.start(); await h.cycle(); await h.stop();
    const replayed = h.entries().slice(observed);
    const failed = replayed.filter(entry => entry['error.type'] === 'qoder.turn_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]['gen_ai.turn.end']).toBe(true);
    expect(replayed.some(entry => entry['agent.transcript.cursor_mode'] === 'bootstrap')).toBe(true);
    expect(failed[0]['gen_ai.response.finish_reasons']).toEqual(['error']);
    const spans = await spansFor(replayed);
    expect(spans.some(span => span.status.code === SpanStatusCode.ERROR
      && span.attributes['error.type'] === 'qoder.turn_failed')).toBe(true);
  });

});
