import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convertEventLogToReadableSpans } from '@loongsuite/otel-util-genai';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { PiCodingAgentLogInput } from '../../../src/inputs/pi-coding-agent-log/pi-coding-agent-log-input.ts';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.ts';
import { applyInvocationIdentity } from '../../../src/normalization/invocation-identity.ts';
import { projectLogEntry, serialiseLogEntry } from '../../../src/normalization/entry-builder.ts';
import { maskAgentActivityEntry } from '../../../src/mask/entry-masker.ts';
import { MockStateStore } from '../../helpers/mock-state-store.ts';

const EXTENSION_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../assets/plugins/pi-coding-agent/index.mjs',
);

let tmpDir;
let previousDataDir;
let previousConfigPath;
let previousResourceEnv;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-coding-agent-extension-'));
  previousDataDir = process.env.LOONGSUITE_PILOT_DATA_DIR;
  previousConfigPath = process.env.AGENT_DATA_COLLECTION_CONFIG;
  process.env.LOONGSUITE_PILOT_DATA_DIR = tmpDir;
  process.env.AGENT_DATA_COLLECTION_CONFIG = path.join(tmpDir, 'config.json');
  previousResourceEnv = {
    AGENTTEAMS_WORKER_NAME: process.env.AGENTTEAMS_WORKER_NAME,
    AGENTTEAMS_INSTANCE_ID: process.env.AGENTTEAMS_INSTANCE_ID,
    AGENTTEAMS_TOKEN: process.env.AGENTTEAMS_TOKEN,
  };
  delete process.env.AGENTTEAMS_WORKER_NAME;
  delete process.env.AGENTTEAMS_INSTANCE_ID;
  delete process.env.AGENTTEAMS_TOKEN;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-16T08:00:00.000Z'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (previousDataDir === undefined) delete process.env.LOONGSUITE_PILOT_DATA_DIR;
  else process.env.LOONGSUITE_PILOT_DATA_DIR = previousDataDir;
  if (previousConfigPath === undefined) delete process.env.AGENT_DATA_COLLECTION_CONFIG;
  else process.env.AGENT_DATA_COLLECTION_CONFIG = previousConfigPath;
  for (const [key, value] of Object.entries(previousResourceEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createRuntime(config = {}, identity, extensionPath = EXTENSION_PATH) {
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(config));
  const handlers = new Map();
  const api = {
    on(name, handler) {
      handlers.set(name, handler);
    },
    getActiveTools() {
      return ['read', 'bash'];
    },
    getAllTools() {
      return [
        { name: 'read', description: 'Read a file', parameters: { type: 'object' } },
        { name: 'bash', description: 'Run a command', parameters: { type: 'object' } },
        { name: 'write', description: 'Write a file', parameters: { type: 'object' } },
      ];
    },
  };
  const mod = await import(`${pathToFileURL(extensionPath).href}?t=${Date.now()}_${Math.random()}`);
  const extension = identity ? mod.createPiTelemetryExtension(identity) : mod.default;
  extension(api);

  const ctx = {
    cwd: '/workspace/example',
    model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
    sessionManager: {
      getSessionId: () => 'pi-session-1',
    },
  };

  async function emit(name, event = {}) {
    const handler = handlers.get(name);
    expect(handler, `missing handler ${name}`).toBeDefined();
    await handler({ type: name, ...event }, ctx);
  }

  return { emit, sessionManager: ctx.sessionManager };
}

// Pi's preset.ts appends a custom entry in turn_start. The relative order
// of its handler and the Pilot handler depends on extension load order.
function sessionTree({ sessionManager }) {
  const entries = new Map();
  let leaf = null;
  sessionManager.getLeafId = () => leaf;
  sessionManager.getEntry = vi.fn(id => entries.get(id));
  sessionManager.getEntries = vi.fn(() => { throw new Error('unexpected full session scan'); });
  return (entry) => {
    const id = String(entries.size);
    entries.set(id, { id, parentId: leaf, ...entry });
    leaf = id;
  };
}

function preset(name) {
  return { type: 'custom', customType: 'preset-state', data: { name } };
}

function readRecords() {
  const dir = path.join(tmpDir, 'logs', 'pi-coding-agent');
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.jsonl'))
    .flatMap(name => fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

async function readEntries() {
  const input = new PiCodingAgentLogInput({
    stateStore: new MockStateStore(), dataDir: tmpDir,
    // The test stops after one poll. Keep the response in that poll under parallel CI load.
    historyReplay: { cpuNow: () => 0 },
  });
  const entries = [];
  input.on('entries', batch => entries.push(...batch));
  await input.start();
  await input.stop();
  return entries;
}

async function exportSpans(entries) {
  vi.useRealTimers();
  const exporter = new InMemorySpanExporter();
  const flusher = new OtlpTraceFlusher({
    enabled: true, protocol: 'http/protobuf', serviceName: 'pi-test',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
  }, undefined, () => exporter);
  try {
    await flusher.sendBatch(entries);
    return [...exporter.getFinishedSpans()];
  } finally {
    await flusher.shutdown();
  }
}

function spanDurationNanos(span) {
  const start = BigInt(span.startTime[0]) * 1_000_000_000n + BigInt(span.startTime[1]);
  const end = BigInt(span.endTime[0]) * 1_000_000_000n + BigInt(span.endTime[1]);
  return end - start;
}

function spanInputMessages(span) {
  const value = span?.attributes?.['gen_ai.input.messages'];
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function startTurn(runtime) {
  await runtime.emit('session_start', { reason: 'startup' });
  await runtime.emit('before_agent_start', {
    prompt: 'Inspect the repository',
    systemPrompt: 'You are a coding agent.',
  });
  await runtime.emit('turn_start', { turnIndex: 0, timestamp: Date.now() });
}

describe('Pi Coding Agent extension', () => {
  it('attributes only fresh preset markers, including a switch and clear in the same session', async () => {
    const runtime = await createRuntime();
    const append = sessionTree(runtime);
    append(preset('from-an-older-turn'));
    await runtime.emit('session_start', { reason: 'resume' });
    for (const name of [undefined, '开发', 'support', undefined]) {
      await runtime.emit('before_agent_start', { prompt: 'hello' });
      if (name === '开发') append(preset(name));
      await runtime.emit('turn_start', { turnIndex: 0 });
      if (name === 'support') append(preset(name));
      append({ type: 'custom', customType: 'agent-state', data: { name: 'unrelated' } });
      append({ type: 'message', message: { role: 'user' } });
      await runtime.emit('context', { messages: [] });
    }
    const requests = readRecords().filter(r => r['event.name'] === 'llm.request');
    expect(requests.map(r => r['gen_ai.agent.name'])).toEqual([
      'Pi Coding Agent', 'pi:开发', 'pi:support', 'Pi Coding Agent',
    ]);
    expect(requests.map(r => r['agent.pi.preset'])).toEqual([undefined, '开发', 'support', undefined]);
    expect(runtime.sessionManager.getEntries).not.toHaveBeenCalled();
  });

  it('keeps a single identity across tools, retries, response fallback and final settlement', async () => {
    const runtime = await createRuntime();
    const append = sessionTree(runtime);
    await startTurn(runtime);
    append(preset('plan'));
    const reply = stopReason => runtime.emit('message_end', { message: { role: 'assistant', stopReason } });
    await reply('toolUse'); // no context callback
    const tool = { toolCallId: 't', toolName: 'read' };
    await runtime.emit('tool_execution_start', tool);
    await runtime.emit('tool_execution_end', tool);
    for (const turnIndex of [1, 0]) {
      await runtime.emit('turn_start', { turnIndex });
      append(preset('late'));
      await runtime.emit('context', { messages: [] });
      await reply('error');
    }
    await runtime.emit('agent_settled');
    const records = readRecords();
    expect(records.at(-1)['gen_ai.turn.end']).toBe(true);
    expect(records.filter(r => r['event.name'] === 'llm.response')).toHaveLength(3);
    for (const r of records) {
      expect(r).toMatchObject({ 'agent.pi.preset': 'plan', 'gen_ai.agent.name': 'pi:plan' });
    }
    expect(runtime.sessionManager.getEntry).toHaveBeenCalledTimes(1);
  });

  it('bounds lookups and ignores missing, malformed and unreachable state without losing the turn', async () => {
    const runtime = await createRuntime();
    const append = sessionTree(runtime);
    await runtime.emit('session_start');
    for (const name of [' ', 'x\ny', 'x'.repeat(513), 17, 'too-far', 'unavailable']) {
      await runtime.emit('before_agent_start', {});
      await runtime.emit('turn_start', {});
      append(preset(name));
      if (name === 'too-far') for (let i = 0; i < 100; i++) append({ type: 'message' });
      if (name === 'unavailable') runtime.sessionManager.getEntry.mockImplementationOnce(() => { throw Error(); });
      await runtime.emit('context', { messages: [] });
    }
    expect(runtime.sessionManager.getEntry.mock.calls.length).toBeLessThan(30);
    const records = readRecords();
    expect(records).toHaveLength(6);
    for (const r of records) {
      expect(r['gen_ai.agent.name']).toBe('Pi Coding Agent');
      expect(r['agent.pi.preset']).toBeUndefined();
    }
  });

  it.each([[20, undefined], [493, 'my-worker'], [512, undefined], [513, 'my-worker']])(
    'projects the same identity to logs and spans for a %i-character preset with content off', async (length, worker) => {
      if (worker) vi.stubEnv('AGENTTEAMS_WORKER_NAME', worker);
      const runtime = await createRuntime({ agents: { 'pi-coding-agent': { captureMessageContent: false } } });
      const append = sessionTree(runtime);
      await startTurn(runtime);
      const secret = 'AKIAIOSFODNN7EXAMPLE';
      const prefix = '-'.repeat(length - secret.length);
      append(preset(prefix + secret));
      await runtime.emit('context', { messages: [] });
      await runtime.emit('message_end', { message: { role: 'assistant', stopReason: 'stop', content: [] } });
      const entries = (await readEntries()).map(e => maskAgentActivityEntry(e, { mode: 'all', types: [] }));
      const entry = entries.find(e => e['event.name'] === 'llm.request');
      const masked = length === 513 ? undefined : prefix + '[ACCESSKEY_MASKED]{AKIA************MPLE}';
      const checkIdentity = fields => {
        expect(fields['agent.pi.preset']).toBe(masked);
        expect(fields['gen_ai.agent.name']).toBe(worker ?? 'pi:' + masked);
      };
      checkIdentity(entry);
      expect(JSON.stringify(entries)).not.toContain(secret);
      expect(entry['gen_ai.input.messages']).toBeUndefined();
      for (const project of [projectLogEntry, serialiseLogEntry]) {
        const out = project({ ...entry, 'agent.pi.private': 'internal' }, { dropAgentScopedFields: true });
        checkIdentity(out);
        expect(out['agent.pi.private']).toBeUndefined();
        expect(project({ ...entry, 'gen_ai.agent.type': 'other' })['agent.pi.preset']).toBeUndefined();
      }
      const spans = await exportSpans(entries);
      expect(spans).toHaveLength(4);
      for (const span of spans) checkIdentity(span.attributes);
    },
  );

  it.each([77, 81, 120])('reserves the complete Pi event before fitting %i caller attributes', async count => {
    const labels = Object.fromEntries(Array.from({ length: count }, (_, i) => ['test.' + i, String(i)]));
    if (count === 120) labels['gen_ai.user.id'] = 'invocation-user';
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify(labels));
    const runtime = await createRuntime();
    const append = sessionTree(runtime);
    await startTurn(runtime);
    append(preset('coder'));
    await runtime.emit('context', { messages: [{ role: 'user', content: 'Inspect the repository' }] });
    await runtime.emit('message_end', { message: {
      role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop',
      usage: { input: 3, output: 5 },
    } });

    const entries = await readEntries();
    expect(entries.map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(entries[2]).toMatchObject({
      'agent.pi.preset': 'coder', 'gen_ai.usage.input_tokens': 3,
      'gen_ai.usage.output_tokens': 5, 'gen_ai.usage.total_tokens': 8,
    });
    for (const record of readRecords()) {
      const keys = Object.keys(record);
      expect(keys.length).toBeLessThanOrEqual(100);
      expect(record['test.0']).toBe('0');
      expect(record['agent.pilot.invocation.span_keys']).toEqual(keys.filter(key => key.startsWith('test.')));
      if (count === 120) expect(record['agent.pilot.invocation.user.id']).toBe('invocation-user');
    }
  });

  it('continues collecting if the optional resource-context helper is unavailable', async () => {
    const installed = path.join(tmpDir, 'plugins', 'pi-coding-agent', 'index.mjs');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.copyFileSync(EXTENSION_PATH, installed);
    // Keep required shared modules while simulating the one optional helper missing.
    const shared = path.join(tmpDir, 'plugins', 'shared');
    fs.cpSync(path.resolve('assets/plugins/shared'), shared, {
      recursive: true,
      filter: source => path.basename(source) !== 'resource-context.mjs',
    });
    process.env.AGENTTEAMS_WORKER_NAME = 'worker-with-missing-helper';

    const runtime = await createRuntime({}, undefined, installed);
    await startTurn(runtime);
    await runtime.emit('context', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the repository' }] }],
    });

    const request = readRecords().find(record => record['event.name'] === 'llm.request');
    expect(request).toBeDefined();
    expect(request['gen_ai.agent.name']).toBe('Pi Coding Agent');
    expect(request.resourceAttributes).toBeUndefined();
  });

  it('binds registered PI SDK Agent identity while keeping the shared log protocol', async () => {
    const runtime = await createRuntime({
      agents: {
        'acme-code': { captureMessageContent: false },
        'pi-coding-agent': { captureMessageContent: true },
      },
    }, {
      agentType: 'acme-code',
      agentId: 'acme-code',
      agentName: 'Acme Code Agent',
      agentSystem: 'pi',
      framework: 'pi-coding-agent',
    });
    const append = sessionTree(runtime);
    await startTurn(runtime);
    append(preset('irrelevant'));
    await runtime.emit('context', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'secret prompt' }] }],
    });

    const records = readRecords();
    expect(records).toHaveLength(1);
    expect(records[0]['agent.pi.preset']).toBeUndefined();
    expect(records[0]).toMatchObject({
      'event.name': 'llm.request',
      'gen_ai.agent.type': 'acme-code',
      'gen_ai.agent.id': 'acme-code',
      'gen_ai.agent.name': 'Acme Code Agent',
      'gen_ai.agent.system': 'pi',
      'gen_ai.framework': 'pi-coding-agent',
      'agent.acme-code.cwd': '/workspace/example',
    });
    expect(records[0]['gen_ai.input.messages']).toBeUndefined();
    expect(fs.readdirSync(path.join(tmpDir, 'logs', 'pi-coding-agent'))).toContain(
      'pi-coding-agent-2026-07-16.jsonl',
    );
  });

  it('emits canonical request, response, tool call, and tool result records', async () => {
    const runtime = await createRuntime({ userId: 'user-1' });
    await startTurn(runtime);

    await runtime.emit('context', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the repository' }] }],
    });
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should inspect files.' },
          { type: 'text', text: 'I will inspect it.' },
          { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README.md' } },
        ],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        responseModel: 'claude-sonnet-4-5-20250929',
        responseId: 'msg-response-1',
        stopReason: 'toolUse',
        timestamp: Date.now(),
        usage: {
          input: 100,
          output: 50,
          cacheRead: 1_000,
          cacheWrite: 200,
          totalTokens: 1_350,
          cost: {
            input: 0.001,
            output: 0.002,
            cacheRead: 0.003,
            cacheWrite: 0.004,
            total: 0.01,
          },
        },
      },
    });

    vi.setSystemTime(new Date('2026-07-16T08:00:01.000Z'));
    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-1',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    vi.setSystemTime(new Date('2026-07-16T08:00:01.250Z'));
    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: '# README' }] },
      isError: false,
    });

    const records = readRecords();
    expect(records.map(record => record['event.name'])).toEqual([
      'other',
      'llm.request',
      'llm.response',
      'tool.call',
      'tool.result',
    ]);

    const request = records.find(record => record['event.name'] === 'llm.request');
    expect(request['gen_ai.session.id']).toBe('pi-session-1');
    expect(request['gen_ai.agent.type']).toBe('pi-coding-agent');
    expect(request['gen_ai.agent.name']).toBe('Pi Coding Agent');
    expect(request['gen_ai.agent.system']).toBe('pi');
    expect(request['gen_ai.framework']).toBe('pi-coding-agent');
    expect(request.resourceAttributes).toBeUndefined();
    expect(request['agent.pi-coding-agent.cwd']).toBe('/workspace/example');
    expect(request['gen_ai.input.messages'][0].parts[0].content).toBe('Inspect the repository');
    expect(request['gen_ai.input.messages_delta']).toEqual(request['gen_ai.input.messages']);
    expect(request['gen_ai.tool.definitions'].map(tool => tool.name)).toEqual(['read', 'bash']);

    const response = records.find(record => record['event.name'] === 'llm.response');
    expect(response['gen_ai.usage.input_tokens']).toBe(1_300);
    expect(response['gen_ai.usage.cache_read.input_tokens']).toBe(1_000);
    expect(response['gen_ai.usage.cache_creation.input_tokens']).toBe(200);
    expect(response['gen_ai.usage.total_tokens']).toBe(1_350);
    expect(response['gen_ai.usage.total_cost']).toBe(0.01);
    expect(response['gen_ai.response.model']).toBe('claude-sonnet-4-5-20250929');
    expect(response['gen_ai.response.id']).toBe('msg-response-1');
    expect(response['gen_ai.response.finish_reasons']).toEqual(['tool_call']);
    expect(response['gen_ai.output.messages'][0].finish_reason).toBe('tool_call');
    expect(response['gen_ai.output.messages'][0].parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning' }),
      expect.objectContaining({ type: 'text' }),
      expect.objectContaining({ type: 'tool_call', id: 'call-1' }),
    ]));

    const toolCall = records.find(record => record['event.name'] === 'tool.call');
    const toolResult = records.find(record => record['event.name'] === 'tool.result');
    expect(toolCall['gen_ai.tool.call.arguments']).toEqual({ path: 'README.md' });
    expect(toolResult['tool.result.status']).toBe('success');
    expect(toolResult['gen_ai.tool.call.duration']).toBe(250);
    expect(toolResult['gen_ai.tool.call.result']).toEqual({
      content: [{ type: 'text', text: '# README' }],
    });
    if (process.platform !== 'win32') {
      const logDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
      const logFile = path.join(logDir, 'pi-coding-agent-2026-07-16.jsonl');
      expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    }
  });

  it('stamps custom worker context on every record in the turn', async () => {
    process.env.AGENTTEAMS_WORKER_NAME = 'reviewer';
    process.env.AGENTTEAMS_INSTANCE_ID = 'pi-instance-01';
    process.env.AGENTTEAMS_TOKEN = 'must-not-leak';
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify({
      'gen_ai.user.id': 'pi-user',
      'gen_ai.session.id': 'ignore-session',
      'agentcore.task_id': 'pi-task',
      'agentcore.subtask_depends_on': '["B1","B2"]',
    }));

    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the repository' }] }],
    });

    const records = readRecords();
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record['gen_ai.agent.name']).toBe('reviewer');
      expect(record['agent.pilot.invocation.user.id']).toBe('pi-user');
      expect(record['agent.pilot.invocation.session.id']).toBeUndefined();
      expect(record['agentcore.task_id']).toBe('pi-task');
      expect(record['agentcore.subtask_depends_on']).toBe('["B1","B2"]');
      expect(record.resourceAttributes).toEqual({
        'agentteams.worker.name': 'reviewer',
        'agentteams.instance.id': 'pi-instance-01',
      });
      expect(JSON.stringify(record)).not.toContain('must-not-leak');
    }
  });

  it.each([undefined, '0000000000000001', '1234567890abcdef'])('exports Pi presets and preserves upstream parent %s', async parent => {
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify({
      parent_span_id: '0123456789abcdef', 'example.team': 'blue', 'gen_ai.user.id': 'pi-user',
    }));
    const runtime = await createRuntime();
    const append = sessionTree(runtime);
    await startTurn(runtime);
    append(preset('coder'));
    await runtime.emit('context', { messages: [{ role: 'user', content: 'Inspect the repository' }] });
    await runtime.emit('message_end', { message: {
      role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop',
      provider: 'anthropic', model: 'claude-sonnet-4-5', timestamp: Date.now(), usage: {},
    } });

    const entries = await readEntries();
    expect(entries.map(entry => entry['event.name'])).toContain('llm.response');
    for (const entry of entries) {
      applyInvocationIdentity(entry, 'configured', 'fallback');
      if (parent) entry.parent_span_id = parent;
    }
    const spans = await exportSpans(entries);
    expect(spans).toHaveLength(4);
    for (const span of spans) {
      expect(span.attributes).toMatchObject({ 'agent.pi.preset': 'coder', 'gen_ai.agent.name': 'pi:coder' });
      expect(span.resource.attributes['service.name']).toBe('pi-test-pi-coding-agent');
      expect(span.resource.attributes['agent.pi.preset']).toBeUndefined();
    }
    const entry = spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(entry.parentSpanId).toBe(parent);
    expect(entry.spanContext().traceId).toBe(entries[0].trace_id);
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT').parentSpanId)
      .toBe(entry.spanContext().spanId);
    expect(entry.attributes).toMatchObject({ 'example.team': 'blue', 'gen_ai.user.id': 'pi-user' });
    expect(spans.some(span => span.parentSpanId === '0123456789abcdef')).toBe(false);
  });

  it('emits one turn-level input delta that populates ENTRY and AGENT spans', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    const currentInput = [
      { role: 'user', parts: [{ type: 'text', content: 'Inspect the repository' }] },
      { role: 'user', parts: [{ type: 'text', content: 'Injected context' }] },
    ];
    await runtime.emit('context', {
      messages: [
        { role: 'user', content: 'old prompt' },
        { role: 'assistant', content: [{ type: 'text', text: 'old response' }] },
        { role: 'user', content: [{ type: 'text', text: 'Inspect the repository' }] },
        {
          role: 'custom',
          customType: 'extension-note',
          content: [{ type: 'text', text: 'Injected context' }],
          display: false,
        },
      ],
    });
    // Pi can emit context more than once before one provider request. The
    // turn-level user input must still be emitted exactly once.
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'duplicate snapshot' }],
    });
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'I will inspect it.' }],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {},
      },
    });

    const records = readRecords();
    const userInputRecords = records.filter(record => record['event.name'] === 'other');
    expect(userInputRecords).toHaveLength(1);
    expect(userInputRecords[0]['gen_ai.input.messages_delta']).toEqual(currentInput);
    expect(userInputRecords[0]).not.toHaveProperty('gen_ai.step.id');
    expect(userInputRecords[0]).not.toHaveProperty('gen_ai.request.model');

    const previousStability = process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
    const previousCapture = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = 'gen_ai_latest_experimental';
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'SPAN_ONLY';
    try {
      const conversion = await convertEventLogToReadableSpans(records);
      const entry = conversion.spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
      const agent = conversion.spans.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
      expect(spanInputMessages(entry)).toEqual(currentInput);
      expect(spanInputMessages(agent)).toEqual(currentInput);
    } finally {
      if (previousStability === undefined) delete process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
      else process.env.OTEL_SEMCONV_STABILITY_OPT_IN = previousStability;
      if (previousCapture === undefined) delete process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
      else process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = previousCapture;
    }
  });

  it('serializes tool result responses as strings without embedding image payloads', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('context', {
      messages: [
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: '# README' }],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-2',
          toolName: 'image',
          isError: false,
          content: [
            { type: 'text', text: 'screenshot' },
            { type: 'image', mimeType: 'image/png', data: 'sensitive-base64-payload' },
          ],
        },
      ],
    });

    const messages = readRecords()
      .find(record => record['event.name'] === 'llm.request')['gen_ai.input.messages'];
    expect(messages[0].parts[0].response).toBe('# README');
    const mixedResponse = messages[1].parts[0].response;
    expect(typeof mixedResponse).toBe('string');
    expect(mixedResponse).toContain('screenshot');
    expect(mixedResponse).toContain('image/png');
    expect(mixedResponse).not.toContain('sensitive-base64-payload');
  });

  it('converts bash execution and custom messages into canonical input messages', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('context', {
      messages: [
        {
          role: 'bashExecution',
          command: 'cat missing.txt',
          output: 'No such file or directory',
          exitCode: 1,
        },
        {
          role: 'custom',
          customType: 'extension-note',
          content: [{ type: 'text', text: 'Injected context' }],
          display: false,
        },
      ],
    });

    const request = readRecords().find(record => record['event.name'] === 'llm.request');
    expect(request['gen_ai.input.messages']).toEqual([
      {
        role: 'tool',
        parts: [{
          type: 'tool_call_response',
          id: null,
          response: 'No such file or directory',
          name: 'bash',
          is_error: true,
        }],
      },
      {
        role: 'user',
        parts: [{ type: 'text', content: 'Injected context' }],
      },
    ]);
  });

  it('emits at most one LLM request per step and resets on the next turn', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'first snapshot' }],
    });
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'duplicate snapshot' }],
    });
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'second turn' }],
    });

    const records = readRecords();
    const requests = records.filter(record => record['event.name'] === 'llm.request');
    const userInputs = records.filter(record => record['event.name'] === 'other');
    expect(requests).toHaveLength(2);
    expect(userInputs).toHaveLength(2);
    expect(userInputs.map(record => record['gen_ai.input.messages_delta'][0].parts[0].content)).toEqual([
      'first snapshot',
      'second turn',
    ]);
    expect(requests.map(record => record['gen_ai.step.id'])).toEqual([
      expect.stringMatching(/:s1$/),
      expect.stringMatching(/:s2$/),
    ]);
    expect(requests[0]['gen_ai.input.messages'][0].parts[0].content).toBe('first snapshot');
    expect(requests[1]['gen_ai.input.messages'][0].parts[0].content).toBe('second turn');
  });

  it('emits only newly appended assistant and tool messages on later requests', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    const firstContext = [{ role: 'user', content: 'Inspect the repository' }];
    await runtime.emit('context', { messages: firstContext });
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', {
      messages: [
        ...firstContext,
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README.md' } }],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: '# README' }],
        },
      ],
    });

    const requests = readRecords().filter(record => record['event.name'] === 'llm.request');
    expect(requests).toHaveLength(2);
    expect(requests[0]['gen_ai.input.messages_delta']).toEqual(requests[0]['gen_ai.input.messages']);
    expect(requests[1]['gen_ai.input.messages_delta'].map(message => message.role)).toEqual([
      'assistant',
      'tool',
    ]);
    expect([
      ...requests[0]['gen_ai.input.messages_delta'],
      ...requests[1]['gen_ai.input.messages_delta'],
    ]).toEqual(requests[1]['gen_ai.input.messages']);
  });

  it('derives request deltas across the rolling 40-message capture window', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    const firstContext = Array.from({ length: 40 }, (_, index) => ({
      role: 'user',
      content: `message-${index}`,
    }));
    await runtime.emit('context', { messages: firstContext });
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', {
      messages: [
        ...firstContext.slice(2),
        { role: 'assistant', content: 'new assistant message' },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          isError: false,
          content: 'new tool result',
        },
      ],
    });

    const requests = readRecords().filter(record => record['event.name'] === 'llm.request');
    expect(requests[1]['gen_ai.input.messages']).toHaveLength(40);
    expect(requests[1]['gen_ai.input.messages_delta'].map(message => message.role)).toEqual([
      'assistant',
      'tool',
    ]);
    expect(JSON.stringify(requests[1]['gen_ai.input.messages_delta'])).toContain('new tool result');
  });

  it('keeps the full snapshot but omits a fabricated delta after context replacement', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [{ role: 'user', content: 'before compaction' }] });
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', { messages: [{ role: 'user', content: 'replacement context' }] });

    const requests = readRecords().filter(record => record['event.name'] === 'llm.request');
    expect(requests[1]['gen_ai.input.messages'][0].parts[0].content).toBe('replacement context');
    expect(requests[1]).not.toHaveProperty('gen_ai.input.messages_delta');
  });

  it('keeps an LLM response strictly later than a request in the same millisecond', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('context', { messages: [] });
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {},
      },
    });

    const records = readRecords();
    const request = records.find(record => record['event.name'] === 'llm.request');
    const response = records.find(record => record['event.name'] === 'llm.response');
    expect(request['event.name']).toBe('llm.request');
    expect(response['event.name']).toBe('llm.response');
    expect(
      BigInt(response.time_unix_nano) - BigInt(request.time_unix_nano) >= 1_000_000n,
    ).toBe(true);
    expect(
      BigInt(response.observed_time_unix_nano) >= BigInt(response.time_unix_nano),
    ).toBe(true);

    const conversion = await convertEventLogToReadableSpans([request, response]);
    const llmSpan = conversion.spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llmSpan).toBeDefined();
    expect(spanDurationNanos(llmSpan) >= 1_000_000n).toBe(true);
  });

  it('uses message_end receipt time as the LLM response completion time', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    const providerStartedAt = Date.now();
    vi.setSystemTime(new Date('2026-07-16T08:00:04.000Z'));
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        timestamp: providerStartedAt,
        usage: {},
      },
    });

    const records = readRecords();
    const request = records.find(record => record['event.name'] === 'llm.request');
    const response = records.find(record => record['event.name'] === 'llm.response');
    expect(BigInt(response.time_unix_nano) - BigInt(request.time_unix_nano)).toBe(
      4_000_000_000n,
    );
  });

  it('emits a fallback LLM request when a response arrives without context', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {},
      },
    });

    const records = readRecords();
    expect(records.map(record => record['event.name'])).toEqual([
      'other',
      'llm.request',
      'llm.response',
    ]);
    expect(records[0]['gen_ai.input.messages_delta']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Inspect the repository' }] },
    ]);
    const request = records.find(record => record['event.name'] === 'llm.request');
    const response = records.find(record => record['event.name'] === 'llm.response');
    expect(request['gen_ai.input.messages_delta']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Inspect the repository' }] },
    ]);
    expect(
      BigInt(response.time_unix_nano) - BigInt(request.time_unix_nano) >= 1_000_000n,
    ).toBe(true);

    const conversion = await convertEventLogToReadableSpans(records);
    const llmSpan = conversion.spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llmSpan).toBeDefined();
    expect(spanDurationNanos(llmSpan) >= 1_000_000n).toBe(true);
    expect(conversion.warnings.some(warning => /orphan/i.test(warning))).toBe(false);
  });

  it('records tool failures with status, error type, result, and duration', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    vi.setSystemTime(new Date('2026-07-16T08:00:01.000Z'));
    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-failed',
      toolName: 'read',
      args: { path: 'missing.txt' },
    });
    vi.setSystemTime(new Date('2026-07-16T08:00:01.400Z'));
    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-failed',
      toolName: 'read',
      result: { content: 'permission denied' },
      isError: true,
    });

    expect(readRecords()[1]).toMatchObject({
      'event.name': 'tool.result',
      'gen_ai.tool.call.id': 'call-failed',
      'gen_ai.tool.call.duration': 400,
      'gen_ai.tool.call.result': { content: 'permission denied' },
      'tool.result.status': 'error',
      'error.type': 'tool_error',
    });
  });

  it('omits tool duration when no matching execution start was observed', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-unmatched',
      toolName: 'read',
      result: { content: 'completed elsewhere' },
      isError: false,
    });

    const result = readRecords()[0];
    expect(result).toMatchObject({
      'event.name': 'tool.result',
      'gen_ai.tool.call.id': 'call-unmatched',
      'tool.result.status': 'success',
    });
    expect(result).not.toHaveProperty('gen_ai.tool.call.duration');
  });

  it('keeps a tool result strictly later than a call in the same millisecond', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-fast',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-fast',
      toolName: 'read',
      result: { content: 'ok' },
      isError: false,
    });

    const [call, result] = readRecords();
    expect(call['event.name']).toBe('tool.call');
    expect(result['event.name']).toBe('tool.result');
    expect(
      BigInt(result.time_unix_nano) - BigInt(call.time_unix_nano) >= 1_000_000n,
    ).toBe(true);
    expect(result['gen_ai.tool.call.duration']).toBe(1);

    const conversion = await convertEventLogToReadableSpans([call, result]);
    const toolSpan = conversion.spans.find(span => span.attributes['gen_ai.span.kind'] === 'TOOL');
    expect(toolSpan).toBeDefined();
    expect(spanDurationNanos(toolSpan) >= 1_000_000n).toBe(true);
  });

  it('tightens an existing log directory before writing sensitive records', async () => {
    if (process.platform === 'win32') return;

    const logDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(logDir, 0o755);

    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
  });

  it('tightens an existing JSONL file before appending sensitive records', async () => {
    if (process.platform === 'win32') return;

    const logDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
    const logFile = path.join(logDir, 'pi-coding-agent-2026-07-16.jsonl');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(logFile, '', { mode: 0o644 });
    fs.chmodSync(logFile, 0o644);

    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
  });

  it('retightens a cached log path after the file is replaced at runtime', async () => {
    if (process.platform === 'win32') return;

    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    const logFile = path.join(
      tmpDir,
      'logs',
      'pi-coding-agent',
      'pi-coding-agent-2026-07-16.jsonl',
    );
    fs.rmSync(logFile);
    fs.writeFileSync(logFile, '', { mode: 0o644 });
    fs.chmodSync(logFile, 0o644);

    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-after-rotation',
      toolName: 'read',
      args: { path: 'README.md' },
    });

    expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
  });

  it('tightens an existing error log before appending diagnostics', async () => {
    if (process.platform === 'win32') return;

    const logDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
    const errorFile = path.join(logDir, 'pi-coding-agent-error-2026-07-16.log');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(errorFile, 'previous error\n', { mode: 0o644 });
    fs.chmodSync(errorFile, 0o644);

    const runtime = await createRuntime();
    const originalWrite = fs.writeFileSync;
    let failRecordWrite = true;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
      if (failRecordWrite) {
        failRecordWrite = false;
        throw new Error('disk unavailable');
      }
      return originalWrite(file, ...args);
    });

    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    expect(fs.statSync(errorFile).mode & 0o777).toBe(0o600);
  });

  it('creates the log directory only once across multiple event writes', async () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');
    const runtime = await createRuntime();
    await startTurn(runtime);

    await runtime.emit('context', { messages: [] });
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {},
      },
    });
    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-1',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-1',
      toolName: 'read',
      result: { content: 'ok' },
      isError: false,
    });

    expect(mkdirSpy).toHaveBeenCalledTimes(1);
  });

  it('recreates the cached log directory when it is removed at runtime', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', { messages: [] });

    const logDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
    fs.rmSync(logDir, { recursive: true, force: true });
    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-recovered',
      toolName: 'read',
      args: { path: 'README.md' },
    });

    expect(readRecords()).toEqual([
      expect.objectContaining({
        'event.name': 'tool.call',
        'gen_ai.tool.call.id': 'call-recovered',
      }),
    ]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
    }
  });

  it('keeps fallback turn and step identifiers correlated', async () => {
    const runtime = await createRuntime();
    await runtime.emit('session_start', { reason: 'startup' });
    await runtime.emit('turn_start', { turnIndex: 0, timestamp: Date.now() });
    await runtime.emit('context', { messages: [] });

    const request = readRecords()[0];
    expect(request['gen_ai.step.id']).toBe(`${request['gen_ai.turn.id']}:s1`);
  });

  it.each(['default', 'custom-path', 'bom'])('omits sensitive message and tool payloads with %s config', async (kind) => {
    const disabledConfig = {
      agents: { 'pi-coding-agent': { captureMessageContent: false } },
    };
    const runtime = await createRuntime(kind === 'default' ? disabledConfig : {});
    if (kind !== 'default') {
      const configPath = path.join(tmpDir, kind === 'custom-path' ? 'custom.json' : 'config.json');
      fs.writeFileSync(configPath, (kind === 'bom' ? '\uFEFF' : '') + JSON.stringify(disabledConfig));
      process.env.AGENT_DATA_COLLECTION_CONFIG = configPath;
    }
    await startTurn(runtime);
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'secret prompt' }],
    });
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'secret response' }],
        provider: 'openai',
        model: 'gpt-5',
        stopReason: 'error',
        errorMessage: 'provider echoed secret prompt',
        timestamp: Date.now(),
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    });
    await runtime.emit('tool_execution_start', {
      toolCallId: 'call-secret',
      toolName: 'bash',
      args: { command: 'echo secret' },
    });
    await runtime.emit('tool_execution_end', {
      toolCallId: 'call-secret',
      toolName: 'bash',
      result: { output: 'secret' },
      isError: false,
    });

    const records = readRecords();
    expect(records.some(record => record['event.name'] === 'other')).toBe(false);
    expect(records[0]).not.toHaveProperty('gen_ai.input.messages');
    expect(records[0]).not.toHaveProperty('gen_ai.input.messages_delta');
    expect(records[0]).not.toHaveProperty('gen_ai.system_instructions');
    expect(records[0]).not.toHaveProperty('gen_ai.tool.definitions');
    expect(records[1]).not.toHaveProperty('gen_ai.output.messages');
    expect(records[1]['error.type']).toBe('llm_error');
    expect(records[1]).not.toHaveProperty('error.message');
    expect(records[2]).not.toHaveProperty('gen_ai.tool.call.arguments');
    expect(records[3]).not.toHaveProperty('gen_ai.tool.call.result');
  });

  it('keeps LLM error diagnostics when content capture is enabled', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('message_end', {
      message: {
        role: 'assistant',
        content: [],
        provider: 'openai',
        model: 'gpt-5',
        stopReason: 'error',
        errorMessage: 'rate limit exceeded',
        timestamp: Date.now(),
        usage: {},
      },
    });

    expect(readRecords().find(record => record['event.name'] === 'llm.response')).toMatchObject({
      'event.name': 'llm.response',
      'error.type': 'llm_error',
      'error.message': 'rate limit exceeded',
    });
  });

  it('writes errors to a side log without rejecting Pi event handlers', async () => {
    const runtime = await createRuntime();
    const originalWrite = fs.writeFileSync;
    let calls = 0;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      calls += 1;
      if (calls === 1) throw new Error('disk unavailable');
      return originalWrite(...args);
    });

    await expect(startTurn(runtime)).resolves.toBeUndefined();
    await expect(runtime.emit('context', { messages: [] })).resolves.toBeUndefined();

    const errorDir = path.join(tmpDir, 'logs', 'pi-coding-agent');
    expect(fs.readdirSync(errorDir).some(name => name.includes('-error-'))).toBe(true);
  });

  it('keeps step ids unique across an automatic retry and skips the repeated user input', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'Inspect the repository' }],
    });
    // First attempt fails with a retryable provider error.
    await runtime.emit('message_end', {
      message: {
        role: 'assistant', content: [], provider: 'anthropic', model: 'claude-sonnet-4-5',
        stopReason: 'error', errorMessage: 'gateway 502',
        timestamp: Date.now(), usage: {},
      },
    });
    // Pi retries inside the same turn: runLoop re-enters with turnIndex reset
    // to 0, and the retry context still ends with the original user prompt
    // (the error assistant message is sliced off agent state).
    await runtime.emit('turn_start', { turnIndex: 0, timestamp: Date.now() });
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'Inspect the repository' }],
    });
    // The retried attempt succeeds with the final answer.
    await runtime.emit('message_end', {
      message: {
        role: 'assistant', content: [{ type: 'text', text: 'Done' }], provider: 'anthropic',
        model: 'claude-sonnet-4-5', stopReason: 'stop', timestamp: Date.now(), usage: {},
      },
    });
    await runtime.emit('agent_settled', {});

    const records = readRecords();
    const requests = records.filter(record => record['event.name'] === 'llm.request');
    expect(requests.map(record => record['gen_ai.step.id'])).toEqual([
      expect.stringMatching(/:s1$/),
      expect.stringMatching(/:s2$/),
    ]);
    // The retry reuses the turn's original user input and must not repeat it.
    const userInputs = records.filter(record => record['event.name'] === 'other');
    expect(userInputs).toHaveLength(1);
    // A natural stop already closes the turn; agent_settled adds no marker.
    expect(records.some(record => record['gen_ai.turn.end'] === true)).toBe(false);
  });

  it('writes one explicit settle marker for a terminal error turn after exhausted retries', async () => {
    const runtime = await createRuntime();
    await startTurn(runtime);
    await runtime.emit('context', {
      messages: [{ role: 'user', content: 'Inspect the repository' }],
    });
    // Three failing attempts (initial call plus two automatic retries with
    // backoff), each a fresh turn_start inside the same turn.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await runtime.emit('turn_start', { turnIndex: 0, timestamp: Date.now() });
        await runtime.emit('context', { messages: [] });
      }
      await runtime.emit('message_end', {
        message: {
          role: 'assistant', content: [], provider: 'anthropic', model: 'claude-sonnet-4-5',
          stopReason: 'error', errorMessage: 'rate limit exceeded',
          timestamp: Date.now(), usage: {},
        },
      });
    }
    // Only the final settle (after all retries) is authoritative.
    await runtime.emit('agent_settled', {});

    const records = readRecords();
    const requests = records.filter(record => record['event.name'] === 'llm.request');
    expect(requests.map(record => record['gen_ai.step.id'])).toEqual([
      expect.stringMatching(/:s1$/),
      expect.stringMatching(/:s2$/),
      expect.stringMatching(/:s3$/),
    ]);
    const markers = records.filter(record => record['gen_ai.turn.end'] === true);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      'event.name': 'other',
      'gen_ai.response.finish_reasons': ['error'],
      'error.type': 'llm_error',
    });
    // The settle record is turn-level metadata, not a step: it must not carry
    // a step id or it would open a synthetic STEP around the failure.
    expect(markers[0]['gen_ai.step.id']).toBeUndefined();
  });

  it('keeps one STEP per attempt across a retried ReAct turn end to end', async () => {
    const runtime = await createRuntime();
    const assistant = (stopReason, extra = {}) => ({
      role: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      stopReason,
      timestamp: Date.now(),
      usage: {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [],
      ...extra,
    });
    const toolCall = (id, args) => async () => {
      await runtime.emit('tool_execution_start', { toolCallId: id, toolName: 'read', args });
      await runtime.emit('tool_execution_end', { toolCallId: id, toolName: 'read', result: { content: 'ok' }, isError: false });
    };

    await startTurn(runtime);
    await runtime.emit('context', { messages: [{ role: 'user', content: 'Inspect the repository' }] });
    // s1: tool call
    await runtime.emit('message_end', { message: assistant('toolUse', {
      content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README.md' } }],
      responseId: 'msg-1',
    }) });
    await toolCall('call-1', { path: 'README.md' })();
    // s2: retryable provider error, Pi re-enters with turnIndex reset to 0.
    vi.setSystemTime(new Date('2026-07-16T08:00:02.000Z'));
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', { messages: [] });
    await runtime.emit('message_end', { message: assistant('error', { errorMessage: 'gateway 502', responseId: 'msg-2' }) });
    vi.setSystemTime(new Date('2026-07-16T08:00:04.000Z'));
    await runtime.emit('turn_start', { turnIndex: 0, timestamp: Date.now() });
    await runtime.emit('context', { messages: [] });
    // s3: retried tool call
    await runtime.emit('message_end', { message: assistant('toolUse', {
      content: [{ type: 'toolCall', id: 'call-2', name: 'read', arguments: { path: 'src' } }],
      responseId: 'msg-3',
    }) });
    await toolCall('call-2', { path: 'src' })();
    // s4: final answer
    vi.setSystemTime(new Date('2026-07-16T08:00:06.000Z'));
    await runtime.emit('turn_start', { turnIndex: 1, timestamp: Date.now() });
    await runtime.emit('context', { messages: [] });
    await runtime.emit('message_end', { message: assistant('stop', {
      content: [{ type: 'text', text: 'Done' }], responseId: 'msg-4',
    }) });
    await runtime.emit('agent_settled', {});

    const input = new PiCodingAgentLogInput({
      stateStore: new MockStateStore(), dataDir: tmpDir,
      historyReplay: { cpuNow: () => 0 },
    });
    const entries = [];
    input.on('entries', batch => entries.push(...batch));
    await input.start();
    await input.stop();
    for (const entry of entries) applyInvocationIdentity(entry, 'configured', 'fallback');
    vi.useRealTimers();

    const { spans } = await convertEventLogToReadableSpans(entries);
    const steps = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'STEP');
    expect(steps).toHaveLength(4);
    // buildReactStepInvocation derives the round from the step.id suffix, so a
    // monotonic stepSeq yields one unique round per attempt.
    expect(steps.map(span => span.attributes['gen_ai.react.round'])).toEqual([1, 2, 3, 4]);
    expect(steps.map(span => span.attributes['gen_ai.react.finish_reason'])).toEqual([
      'tool_call', 'error', 'tool_call', 'stop',
    ]);

    // Steps are pairwise disjoint: a retried attempt opens a new STEP instead
    // of reusing (and overlapping) the failed attempt's step interval.
    const stepStart = span => BigInt(span.startTime[0]) * 1_000_000_000n + BigInt(span.startTime[1]);
    const stepEnd = span => BigInt(span.endTime[0]) * 1_000_000_000n + BigInt(span.endTime[1]);
    const intervals = steps
      .map(span => ({ round: span.attributes['gen_ai.react.round'], start: stepStart(span), end: stepEnd(span) }))
      .sort((a, b) => (a.start < b.start ? -1 : 1));
    for (let index = 1; index < intervals.length; index += 1) {
      expect(intervals[index].start).toBeGreaterThanOrEqual(intervals[index - 1].end);
    }

    // Every LLM/TOOL span belongs to exactly one step and lies inside it.
    const children = spans.filter(span => ['LLM', 'TOOL'].includes(span.attributes['gen_ai.span.kind']));
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      const childStart = stepStart(child);
      const childEnd = stepEnd(child);
      const owners = intervals.filter(interval => childStart >= interval.start && childEnd <= interval.end);
      expect(owners, `${child.attributes['gen_ai.span.kind']} span must belong to exactly one STEP`).toHaveLength(1);
    }
  });
});
