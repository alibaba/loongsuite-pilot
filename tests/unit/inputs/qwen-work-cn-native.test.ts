import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectQwenWorkCNNative, nativeStartupState } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-native.js';
import { QwenWorkCNTraceInput } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-trace-input.js';
import { resolveQwenWorkCNDatabase, resolveQwenWorkCNRoot } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-sqlite-input.js';
import { buildAgentActivityEntry } from '../../../src/normalization/entry-builder.js';
import { getTodayDateString } from '../../../src/utils/fs-utils.js';
import { promptHash } from '../../../src/interceptor/prompt-verdict.js';
import { applyHookContentPolicy } from '../../../assets/hooks/agent-event-normalizer.mjs';
import { JSONL_VALIDATOR_JS } from '../../../scripts/e2e/lib/e2e-scenarios.mjs';
import { spawnSync } from 'node:child_process';
import { JsonlFlusher } from '../../../src/flushers/jsonl-flusher.js';
import { MockStateStore } from '../../helpers/mock-state-store.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { applyAgentContentPolicy } from '../../../src/normalization/agent-content-policy.js';
import { maskAgentActivityEntry } from '../../../src/mask/entry-masker.js';
import { InputManager } from '../../../src/core/input-manager.js';
import { WorkspacePolicy } from '../../../src/core/workspace-policy.js';
import { MockFlusher } from '../../helpers/mock-flusher.js';
import { MultiFlusher } from '../../../src/flushers/multi-flusher.js';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { execSql, hasNodeSqlite } from '../../helpers/sqlite-fixture.mjs';
import * as sqlite from '../../../src/utils/node-sqlite.js';

describe.skipIf(!hasNodeSqlite())('QwenWorkCN native fallback', () => {
  let root: string;
  let source: { desktopDb: string; flashDb: string };
  const now = Date.now();
  const created = now - 30_000;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-native-'));
    source = { desktopDb: path.join(root, 'agents.identity-v2.db'), flashDb: path.join(root, 'qwenwork.db') };
    execSql(source.desktopDb, 'CREATE TABLE sub_chats(id TEXT,session_id TEXT,ext TEXT)');
    execSql(source.flashDb, `
      CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
      INSERT INTO session VALUES ('native-1',NULL);
    `);
    bind();
    message('user-1', created, { role: 'user', time: { created } });
    part('prompt', 'user-1', created, { type: 'text', text: 'synthetic prompt' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  function bind(id = 'sub-1', sessionId = 'host-1', overrides = {}) {
    execSql(source.desktopDb, 'INSERT INTO sub_chats VALUES (?,?,?)', [id, sessionId, JSON.stringify({ engineSessionBindingV1: {
      hostSessionId: sessionId, subChatId: id, engineId: 'opencode', nativeSessionId: 'native-1',
      workingDirectory: root, storageNamespace: source.flashDb, ...overrides,
    } })]);
  }

  function message(id: string, timestamp: number, data: object) {
    execSql(source.flashDb, 'INSERT OR REPLACE INTO message VALUES (?,?,?,?,?)', [id, 'native-1', timestamp, timestamp, JSON.stringify(data)]);
  }

  function part(id: string, messageId: string, timestamp: number, data: object) {
    execSql(source.flashDb, 'INSERT OR REPLACE INTO part VALUES (?,?,?,?,?,?)', [id, messageId, 'native-1', timestamp, timestamp, JSON.stringify(data)]);
  }

  function finish(id = 'assistant-1', start = created + 100, end = created + 1000, reason = 'stop') {
    message(id, start, { role: 'assistant', parentID: 'user-1', modelID: 'native-route', providerID: 'native-provider', time: { created: start, completed: end }, finish: reason });
    part(`${id}-start`, id, start, { type: 'step-start' });
    part(`${id}-text`, id, end - 20, { type: 'text', text: 'synthetic response' });
    part(`${id}-finish`, id, end, { type: 'step-finish', reason, tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 20, write: 4 } } });
  }

  function hook() {
    return buildAgentActivityEntry({
      timestamp: created, 'event.name': 'llm.request', 'gen_ai.agent.type': 'qwen-work-cn',
      'gen_ai.session.id': 'host-1', 'gen_ai.turn.id': 'desktop-turn',
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'synthetic prompt' }] }],
    });
  }

  it('collects without a Hook with bound host identity, native timing and honest per-call usage', async () => {
    finish();
    const before = await fs.readFile(source.flashDb);
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(result.entries.map(entry => entry['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(result.entries.every(entry => entry['gen_ai.session.id'] === 'host-1' && entry['gen_ai.turn.id'] === 'user-1')).toBe(true);
    const response = result.entries.at(-1)!;
    expect(response.time_unix_nano).toBe(String(BigInt(created + 1000) * 1_000_000n));
    expect(response['gen_ai.usage.input_tokens']).toBe(34);
    expect(response['gen_ai.usage.output_tokens']).toBe(5);
    expect(response['gen_ai.usage.total_tokens']).toBe(39);
    expect(response['gen_ai.response.model']).toBeUndefined();
    expect(response['gen_ai.request.model']).toBe('native-route');
    expect(await fs.readFile(source.flashDb)).toEqual(before);
    expect((await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(result.state)), [])).entries).toEqual([]);
  });

  it('does not replay old turns on a new installation', async () => {
    finish();
    expect((await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb), [])).entries).toEqual([]);
  });

  it('prefers registered Hook output and rejects a late duplicate Hook after restart', async () => {
    finish();
    const state = nativeStartupState(source.flashDb, created - 1);
    const hooked = await collectQwenWorkCNNative(source, state, [hook()]);
    expect(hooked.hooks).toHaveLength(1);
    expect(hooked.entries).toEqual([]);
    expect((await collectQwenWorkCNNative(source, hooked.state, [])).entries).toEqual([]);
    const native = await collectQwenWorkCNNative(source, state, []);
    expect((await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(native.state)), [hook()])).hooks).toEqual([]);
  });

  it.each([false, true])('prefers submitted correlation over earlier contextual text, database delayed=%s', async delayed => {
    finish();
    const request = { ...hook(), 'agent.pilot.interceptor.correlation': { at: created, hash: promptHash('synthetic prompt') } };
    const other = { ...hook(), 'event.name': 'other',
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'context\nsynthetic prompt' }] }] };
    if (delayed) await fs.rename(source.flashDb, source.flashDb + '.saved');
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [other, request]);
    expect(first.hooks).toHaveLength(2);
    expect(first.entries).toEqual([]);
    if (delayed) await fs.rename(source.flashDb + '.saved', source.flashDb);
    expect((await collectQwenWorkCNNative(source, first.state, [])).entries).toEqual([]);
  });

  it('isolates an oversized neighbor when matching a normal Hook', async () => {
    finish();
    message('prior', created - 3000, { role: 'user' });
    part('huge', 'prior', created - 3000, { type: 'text', text: 'x'.repeat(4 * 1024 * 1024) });
    message('prior-response', created - 2900, { role: 'assistant', parentID: 'prior', finish: 'stop', time: { completed: created - 2000 } });
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 4000), [hook()]);
    expect(first.hooks).toHaveLength(1);
    expect(first.entries).toEqual([]);
    const next = await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(first.state)), []);
    expect(next.entries).toEqual([]);
    expect(next.state.retries?.some(user => user.id === 'prior')).toBe(true);
    part('huge', 'prior', created - 3000, { type: 'text', text: 'different prompt' });
    const recovered = await collectQwenWorkCNNative(source, next.state, []);
    expect(recovered.entries).toEqual([]);
    expect(recovered.state.claims.map(claim => claim.owner)).toEqual(['hook']);
  });

  it('does not hold an unrelated readable native prompt behind an oversized neighbor', async () => {
    finish();
    message('prior', created - 3000, { role: 'user' });
    part('huge', 'prior', created - 3000, { type: 'text', text: 'x'.repeat(4 * 1024 * 1024) });
    const different = { ...hook(), 'agent.pilot.interceptor.correlation': { at: created, hash: promptHash('another request') } };
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [different]);
    expect(first.hooks).toHaveLength(1);
    expect(first.entries).toHaveLength(3);
  });

  it('does not treat an unverified prompt window as proof of a missing Hook', async () => {
    finish();
    for (let i = 0; i < 32; i++) message('near-' + i, created - 100, { role: 'user' });
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [hook()]);
    expect(first.hooks).toHaveLength(1);
    expect(first.entries).toEqual([]);
    expect(first.state.pending.map(user => user.id)).toContain('user-1');
    execSql(source.flashDb, "DELETE FROM message WHERE id LIKE 'near-%'");
    const next = await collectQwenWorkCNNative(source, first.state, []);
    expect(next.entries).toEqual([]);
    expect(next.state.claims.map(claim => claim.owner)).toEqual(['hook']);
  });

  it.each([
    ['split', true], ['timeout', true], ['split', false], ['append', false], ['timeout', false],
  ] as const)('holds a trailing prompt across restart (%s, capture=%s)', async (kind, captureMessageContent) => {
    finish();
    const stateFile = path.join(root, 'input-state.json');
    const store = new StateStore(stateFile);
    const logDir = path.join(root, 'history');
    const lastFile = 'qwen-work-cn-' + getTodayDateString() + '.jsonl';
    const policy = { agents: { 'qwen-work-cn': { captureMessageContent } } };
    const line = (entry: AgentActivityEntry) => JSON.stringify(applyHookContentPolicy(entry, policy)) + '\n';
    const other = line({ ...hook(), 'event.name': 'other',
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'context\nsynthetic prompt' }] }] });
    const request = line({ ...hook(), 'agent.pilot.interceptor.correlation': { at: created, hash: promptHash('synthetic prompt') } });
    expect(other.includes('gen_ai.input.messages_delta')).toBe(captureMessageContent);
    expect(request).toContain('agent.pilot.interceptor.correlation');
    await fs.mkdir(logDir);
    const padding = kind === 'split' ? ' '.repeat(16 * 1024 * 1024 - Buffer.byteLength(other) - 1) + '\n' : '';
    const history = path.join(logDir, lastFile);
    await fs.writeFile(history, padding + other + (kind === 'split' ? request : ''));
    store.update('qwen-work-cn-trace', { lastFile, lastOffset: 0, extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    await store.save();
    const batches: AgentActivityEntry[][] = [];
    const poll = async () => {
      const stateStore = new StateStore(stateFile);
      await stateStore.load();
      const input = new QwenWorkCNTraceInput({ stateStore, logDir, flashSource: source, pollIntervalMs: 60_000 });
      input.on('entries', entries => batches.push(entries));
      await input.start();
      await input.stop();
    };
    await poll();
    expect(batches).toEqual([]);
    await store.load();
    expect(store.get('qwen-work-cn-trace').lastOffset).toBe(Buffer.byteLength(padding));
    expect(JSON.stringify(store.get('qwen-work-cn-trace'))).not.toContain('synthetic prompt');
    if (kind === 'append') await fs.appendFile(history, request);
    if (kind === 'timeout') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
    await poll();
    expect(batches.flat().filter(e => e['agent.source'] !== 'qwen-work-cn-native').map(e => e['event.name']))
      .toEqual(kind === 'timeout' ? ['other'] : ['other', 'llm.request']);
    if (kind !== 'timeout') expect(batches.flat()).toHaveLength(2);
    await poll();
    expect(batches).toHaveLength(1);
  });

  it('keeps a late Hook excluded across a real 16 MiB read boundary and restart', async () => {
    finish();
    const store = new StateStore(path.join(root, 'input-state.json'));
    const logDir = path.join(root, 'history');
    const fileName = 'qwen-work-cn-' + getTodayDateString() + '.jsonl';
    const options = { stateStore: store, logDir, flashSource: source, pollIntervalMs: 60_000 };
    const batches: AgentActivityEntry[][] = [];
    const poll = async () => {
      const input = new QwenWorkCNTraceInput(options);
      input.on('entries', entries => batches.push(entries));
      await input.start();
      await input.stop();
    };
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    await poll();
    expect(batches.flat()).toHaveLength(3);
    const request = JSON.stringify(hook()) + '\n';
    const response = buildAgentActivityEntry({ timestamp: created + 1000, 'event.name': 'llm.response',
      'gen_ai.agent.type': 'qwen-work-cn', 'gen_ai.session.id': 'host-1', 'gen_ai.turn.id': 'desktop-turn' });
    const padding = ' '.repeat(16 * 1024 * 1024 - Buffer.byteLength(request) - 1) + '\n';
    await fs.writeFile(path.join(logDir, fileName), padding + request + JSON.stringify(response) + '\n');
    await poll();
    expect(store.get('qwen-work-cn-trace').lastOffset).toBe(16 * 1024 * 1024);
    await store.load();
    await poll();
    expect(batches).toHaveLength(1);
    expect(store.get('qwen-work-cn-trace').lastOffset).toBe((await fs.stat(path.join(logDir, fileName))).size);
  });

  it('retains unfinished turns and emits once after tool completion and final response', async () => {
    finish('assistant-1', created + 100, created + 1000, 'tool-calls');
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-1', tool: 'test', state: { status: 'running', input: { count: 2 } } });
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(first.entries).toEqual([]);
    expect(first.state.pending).toHaveLength(1);
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-1', tool: 'test', state: { status: 'completed', input: { count: 2 }, output: { values: [1, 2] }, time: { start: created + 200, end: created + 900 } } });
    finish('assistant-2', created + 1100, created + 2000);
    const final = await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(first.state)), []);
    expect(final.entries.filter(entry => entry['event.name'] === 'llm.response')).toHaveLength(2);
    expect(final.entries.find(entry => entry['event.name'] === 'tool.call')?.['gen_ai.tool.call.arguments']).toEqual({ count: 2 });
    expect(final.entries.find(entry => entry['event.name'] === 'tool.result')?.['gen_ai.tool.call.result']).toEqual({ values: [1, 2] });
    expect((await collectQwenWorkCNNative(source, final.state, [])).entries).toEqual([]);
  });

  it('retains Hook ownership when the native binding arrives in a later cycle', async () => {
    finish();
    execSql(source.desktopDb, 'DELETE FROM sub_chats');
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [hook()]);
    expect(first.hooks).toHaveLength(1);
    expect(first.entries).toEqual([]);
    bind();
    expect((await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(first.state)), [])).entries).toEqual([]);
  });

  it('matches the submitted prompt when native Flash adds host context', async () => {
    finish();
    part('prompt', 'user-1', created, { type: 'text', text: '<host_context>synthetic host metadata</host_context>\n\nsynthetic prompt' });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [hook()]);
    expect(result.entries).toEqual([]);
    expect(result.hooks).toHaveLength(1);
  });

  it('remembers Hook ownership when the native database is temporarily absent', async () => {
    finish();
    await fs.rename(source.flashDb, source.flashDb + '.saved');
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [hook()]);
    await fs.rename(source.flashDb + '.saved', source.flashDb);
    expect((await collectQwenWorkCNNative(source, first.state, [])).entries).toEqual([]);
  });

  it('reports actual failed tools rather than success', async () => {
    finish();
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-error', tool: 'test', state: { status: 'error', input: {}, error: 'synthetic failure', time: { start: created + 200, end: created + 900 } } });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    const toolResult = result.entries.find(entry => entry['event.name'] === 'tool.result')!;
    expect(toolResult['gen_ai.tool.call.result']).toBe('synthetic failure');
    expect(toolResult['tool.result.status']).toBe('failure');
    expect(toolResult['error.type']).toBeDefined();
    expect(toolResult['error.message']).toBe('synthetic failure');
  });

  it('preserves native tool text even when it begins with JSON followed by a readable view', async () => {
    finish();
    const output = '{"tools":["synthetic"]}\nReadable view: synthetic details';
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-text', tool: 'test', state: { status: 'completed', input: {}, output, time: { start: created + 200, end: created + 900 } } });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(result.entries.find(entry => entry['event.name'] === 'tool.result')?.['gen_ai.tool.call.result']).toBe(output);
  });

  it('writes structured tool fields through the JSONL sink and passes the strict validator', async () => {
    finish();
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-json', tool: 'test',
      state: { status: 'completed', input: '[1,2]', output: '{"ok":true}', time: { start: created + 200, end: created + 900 } } });
    const store = new StateStore(path.join(root, 'input-state.json'));
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const input = new QwenWorkCNTraceInput({ stateStore: store, logDir: path.join(root, 'history'), flashSource: source });
    const sink = new JsonlFlusher({ enabled: true, outputDir: root, rotateDaily: false, maxFileSizeMb: 10 });
    const manager = new InputManager();
    manager.setUserId('synthetic');
    manager.setFlusher(new MultiFlusher([sink]));
    manager.registerInput(input);
    const flushed = vi.fn();
    manager.on('flushed', flushed);
    try {
      await manager.startInput(input.id);
      await vi.waitFor(() => expect(flushed).toHaveBeenCalled());
    } finally { await manager.stopAll(); await sink.shutdown(); }
    const lines = await fs.readFile(path.join(root, 'qwen-work-cn-all.jsonl'), 'utf8');
    const entries = lines.trim().split('\n').map(line => JSON.parse(line));
    expect(entries.find(e => e['event.name'] === 'tool.call')['gen_ai.tool.call.arguments']).toEqual([1, 2]);
    expect(entries.find(e => e['event.name'] === 'tool.result')['gen_ai.tool.call.result']).toEqual({ ok: true });
    const result = spawnSync(process.execPath, ['-'], { input: JSONL_VALIDATOR_JS, encoding: 'utf8',
      env: { ...process.env, _JV_LOG_DIR: root, E2E_JSONL_STRICT: '1', E2E_JSONL_AGENT_FILTER: 'qwen-work-cn' } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('type_error=0');
  });

  it('exports native tool and model failures with real error status and no virtual root parent', async () => {
    message('failed', created + 100, { role: 'assistant', parentID: 'user-1', modelID: 'native-route', time: { created: created + 100, completed: created + 1000 }, error: { name: 'APIError', data: { message: 'synthetic model failure' } } });
    part('tool', 'failed', created + 200, { type: 'tool', callID: 'call-error', tool: 'test', state: { status: 'error', input: {}, error: 'synthetic tool failure', time: { start: created + 200, end: created + 900 } } });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'native-errors', protocol: 'http/protobuf', endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }] }, undefined,
      () => ({ export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} }));
    try {
      await flusher.sendBatch(result.entries.map(entry => ({ ...entry, trace_id: '1234567890abcdef1234567890abcdef' })));
      await flusher.flush();
      const tool = spans.find(span => span.attributes['gen_ai.span.kind'] === 'TOOL')!;
      expect(tool.status.code).toBe(2);
      expect(tool.attributes['tool.result.status']).toBe('failure');
      expect(tool.attributes['error.message']).toBe('synthetic tool failure');
      const model = spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')!;
      expect(model.status.code).toBe(2);
      expect(model.attributes['error.type']).toBe('APIError');
      expect(model.attributes['error.message']).toBe('synthetic model failure');
      expect(spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY')?.parentSpanId).toBeUndefined();
    } finally { await flusher.shutdown(); }
  });

  it('emits a failed model call without fabricating content or token counts', async () => {
    message('failed', created + 100, { role: 'assistant', parentID: 'user-1', modelID: 'native-route', time: { created: created + 100, completed: created + 1000 }, error: { name: 'APIError', data: { message: 'synthetic model failure' } } });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    const response = result.entries.find(entry => entry['event.name'] === 'llm.response')!;
    expect(response['error.type']).toBe('APIError');
    expect(response['error.message']).toBe('synthetic model failure');
    expect(response['gen_ai.usage.total_tokens']).toBeUndefined();
    expect(response['gen_ai.output.messages']).toBeUndefined();
  });

  it('does not steal a turn from a concurrently finishing Hook during the grace interval', async () => {
    finish('assistant-1', created + 100, Date.now());
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(first.entries).toEqual([]);
    const second = await collectQwenWorkCNNative(source, first.state, [hook()]);
    expect(second.entries).toEqual([]);
    expect(second.hooks).toHaveLength(1);
  });

  it.each(['wrong-namespace', 'ambiguous-binding', 'ambiguous-host', 'missing-binding'])('does not guess identity for %s', async scenario => {
    finish();
    if (scenario === 'ambiguous-host') bind('sub-2', 'host-1', { nativeSessionId: 'native-2' });
    else if (scenario === 'ambiguous-binding') bind('sub-2', 'host-2');
    else {
      execSql(source.desktopDb, 'DELETE FROM sub_chats');
      if (scenario === 'wrong-namespace') bind('sub-1', 'host-1', { storageNamespace: path.join(root, 'other.db') });
    }
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(first.entries).toEqual([]);
    expect(first.state.pending).toHaveLength(1);
    execSql(source.desktopDb, 'DELETE FROM sub_chats');
    bind();
    expect((await collectQwenWorkCNNative(source, first.state, [])).entries).toHaveLength(3);
  });

  it.each(['empty', 'ambiguous'])('isolates a host with 512 %s sibling rows', async kind => {
    finish();
    const sequence = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<512)';
    if (kind === 'empty') {
      execSql(source.desktopDb, sequence + " INSERT INTO sub_chats SELECT 'junk-'||i,'host-1','{}' FROM n");
    } else {
      bind('sub-2', 'host-2', { nativeSessionId: 'native-2' });
      execSql(source.desktopDb, sequence + " INSERT INTO sub_chats SELECT 'copy-'||i,session_id,json_set(ext,'$.engineSessionBindingV1.subChatId','copy-'||i) FROM sub_chats,n WHERE id='sub-2'");
      execSql(source.flashDb, `
        INSERT INTO session VALUES ('native-2',NULL);
        INSERT INTO message SELECT 'user-2','native-2',time_created,time_updated,data FROM message WHERE id='user-1';
        INSERT INTO message SELECT 'assistant-2','native-2',time_created,time_updated,json_set(data,'$.parentID','user-2') FROM message WHERE id='assistant-1';
        INSERT INTO part SELECT id||'-copy',replace(message_id,'-1','-2'),'native-2',time_created,time_updated,data FROM part WHERE session_id='native-1';
      `);
    }
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    expect(first.entries.map(e => e['gen_ai.session.id'])).toEqual(['host-1', 'host-1', 'host-1']);
    expect(first.state.pending.map(user => user.id)).toEqual(kind === 'empty' ? [] : ['user-2']);
    expect((await collectQwenWorkCNNative(source, first.state, [])).entries).toEqual([]);
    if (kind === 'ambiguous') {
      execSql(source.desktopDb, "DELETE FROM sub_chats WHERE id LIKE 'copy-%'");
      const recovered = await collectQwenWorkCNNative(source, first.state, []);
      expect(recovered.entries.map(e => e['gen_ai.session.id'])).toEqual(['host-2', 'host-2', 'host-2']);
    }
  });

  it('pages newly-created turns without skipping a timestamp boundary', async () => {
    for (let index = 0; index < 130; index++) message(`user-${String(index).padStart(4, '0')}`, created + 10, { role: 'user' });
    let state = nativeStartupState(source.flashDb, created - 1);
    for (let cycle = 0; cycle < 3; cycle++) state = (await collectQwenWorkCNNative(source, state, [])).state;
    expect(state.pending).toHaveLength(131);
    expect(new Set(state.pending.map(user => user.id)).size).toBe(131);
  });

  it('keeps discovering new turns when 256 older ones cannot finish', async () => {
    finish();
    execSql(source.flashDb, `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<264)
      INSERT INTO message SELECT 'wait-'||i,'native-1',?+i,?+i,'{"role":"user"}' FROM n
    `, [created - 3000, created - 3000]);
    let state = nativeStartupState(source.flashDb, created - 4000);
    const entries: AgentActivityEntry[] = [];
    for (let cycle = 0; cycle < 8; cycle++) {
      const result = await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(state)), []);
      state = result.state;
      entries.push(...result.entries);
    }
    expect(entries.map(e => e['gen_ai.turn.id'])).toEqual(['user-1', 'user-1', 'user-1']);
    expect(state.pending).toHaveLength(256);
    expect(state.retries).toHaveLength(8);
    const retry = state.retries![0];
    part('late-prompt', retry.id, retry.created, { type: 'text', text: 'late' });
    message('late', retry.created + 1, { role: 'assistant', parentID: retry.id, finish: 'stop', time: { completed: retry.created + 2 } });
    part('late-step', 'late', retry.created + 2, { type: 'step-finish', reason: 'stop' });
    vi.spyOn(Date, 'now').mockReturnValue(retry.retryAt + 1000);
    expect((await collectQwenWorkCNNative(source, state, [])).entries[0]['gen_ai.turn.id']).toBe(retry.id);
  });

  it.each(['parts', 'messages'])('isolates oversized %s and retries after repair without replaying the next turn', async kind => {
    finish();
    const at = created - 4000;
    message('prior', at, { role: 'user' });
    part('prior-input', 'prior', at, { type: 'text', text: 'prior' });
    const assistant = { role: 'assistant', parentID: 'prior', finish: 'stop', time: { completed: at + 200 } };
    message('a0', at + 100, assistant);
    part('end0', 'a0', at + 200, { type: 'step-finish', reason: 'stop' });
    const text = 'x'.repeat(4 * 1024 * 1024);
    if (kind === 'parts') part('oversized', 'a0', at + 150, { type: 'text', text });
    else message('a0', at + 100, { ...assistant, text });
    const warn = vi.fn();
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, at - 1), [], warn);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('limit exceeded'));
    expect(first.entries.map(e => e['gen_ai.turn.id'])).toEqual(['user-1', 'user-1', 'user-1']);
    expect(first.state.retries).toHaveLength(1);
    execSql(source.flashDb, "DELETE FROM part WHERE id='oversized'");
    message('a0', at + 100, assistant);
    expect((await collectQwenWorkCNNative(source, first.state, [])).entries).toEqual([]);
    vi.spyOn(Date, 'now').mockReturnValue(first.state.retries![0].retryAt + 1);
    const next = await collectQwenWorkCNNative(source, JSON.parse(JSON.stringify(first.state)), []);
    expect(next.entries.map(e => e['gen_ai.turn.id'])).toEqual(['prior', 'prior', 'prior']);
    expect((await collectQwenWorkCNNative(source, next.state, [])).entries).toEqual([]);
  });

  it('preserves the cursor on a corrupt database', async () => {
    finish();
    const state = nativeStartupState(source.flashDb, created - 1);
    await fs.writeFile(source.desktopDb, 'corrupt');
    await expect(collectQwenWorkCNNative(source, state, [])).rejects.toThrow();
    expect(state.cursorTime).toBe(created - 1);
    expect(state.pending).toEqual([]);
  });

  it('does not collect native child sessions as root sessions', async () => {
    finish();
    execSql(source.flashDb, "UPDATE session SET parent_id='parent' WHERE id='native-1'");
    expect((await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), [])).entries).toEqual([]);
  });

  it('applies shared content-off and mask policies to native messages, tools and errors', async () => {
    finish();
    part('tool', 'assistant-1', created + 200, { type: 'tool', callID: 'call-error', tool: 'test', state: { status: 'error', input: { secret: 'AKIAIOSFODNN7EXAMPLE' }, error: 'AKIAIOSFODNN7EXAMPLE', time: { start: created + 200, end: created + 900 } } });
    const result = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    const stripped = result.entries.map(entry => applyAgentContentPolicy(entry, { 'qwen-work-cn': { captureMessageContent: false } }));
    expect(stripped.every(entry => entry['gen_ai.input.messages_delta'] === undefined && entry['gen_ai.output.messages'] === undefined && entry['gen_ai.tool.call.arguments'] === undefined && entry['gen_ai.tool.call.result'] === undefined && entry['error.message'] === undefined)).toBe(true);
    expect(stripped.find(entry => entry['event.name'] === 'llm.response')?.['gen_ai.usage.total_tokens']).toBe(39);
    const masked = result.entries.map(entry => maskAgentActivityEntry(entry, { mode: 'all', types: [] }));
    expect(JSON.stringify(masked)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('detects replaced databases and baselines instead of replaying another identity', async () => {
    finish();
    const first = await collectQwenWorkCNNative(source, nativeStartupState(source.flashDb, created - 1), []);
    const replacement = path.join(root, 'replacement.db');
    await fs.copyFile(source.flashDb, replacement);
    await fs.rename(replacement, source.flashDb);
    const second = await collectQwenWorkCNNative(source, first.state, []);
    expect(second.entries).toEqual([]);
    expect(second.state.since).toBeGreaterThan(first.state.since);
  });

  it('uses Windows APPDATA and supports both desktop database filenames', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.stubEnv('APPDATA', root);
    try { expect(resolveQwenWorkCNRoot()).toBe(path.join(root, 'QwenWorkCN')); }
    finally { vi.unstubAllEnvs(); }
    await fs.mkdir(path.join(root, 'data'));
    expect(await resolveQwenWorkCNDatabase(root)).toBe(path.join(root, 'data', 'agents.db'));
    await fs.writeFile(path.join(root, 'data', 'agents.identity-v2.db'), '');
    expect(await resolveQwenWorkCNDatabase(root)).toBe(path.join(root, 'data', 'agents.identity-v2.db'));
  });

  function poller() {
    const store = new StateStore(path.join(root, 'state.json'));
    const input = new QwenWorkCNTraceInput({
      stateStore: store, logDir: path.join(root, 'history'), segmentsRoot: path.join(root, 'segments'), flashSource: source,
    });
    store.update(input.id, { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const poll = async () => {
      const entries = await input['collect']();
      input['onEntriesQueued']();
      await store.save();
      return entries;
    };
    const query = vi.spyOn(sqlite, 'queryReadonly');
    return { poll, query, store, input };
  }

  it('leaves a stalled turn and its checkpoint idle, then picks up a WAL-only completion once', async () => {
    const writer = new (sqlite.loadDatabaseSync()!)(source.flashDb);
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN; SELECT * FROM session');
      const { poll, query, store, input } = poller();
      await poll();
      await poll();
      const before = store.get(input.id);
      const main = await fs.stat(source.flashDb);
      query.mockClear();
      for (let i = 0; i < 5; i++) expect(await poll()).toEqual([]);
      expect(query).not.toHaveBeenCalled();
      expect(store.get(input.id)).toBe(before);
      finish();
      expect((await fs.stat(source.flashDb)).mtimeMs).toBe(main.mtimeMs);
      expect((await poll()).map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
      expect(await poll()).toEqual([]);
    } finally { writer.close(); }
  });

  it('wakes on a desktop binding change and lets the Hook grace period expire without another write', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    finish('assistant-1', created + 100, now);
    execSql(source.desktopDb, 'DELETE FROM sub_chats');
    const { poll, query } = poller();
    await poll();
    await poll();
    query.mockClear();
    expect(await poll()).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    bind();
    expect(await poll()).toEqual([]);
    expect(query).toHaveBeenCalled();
    clock.mockReturnValue(now + 10_001);
    expect(await poll()).toHaveLength(3);
  });

  it('honors a Hook that arrives while the native turn is stalled and the DB is unchanged', async () => {
    const { poll, store, input } = poller();
    await poll();
    await poll();
    await fs.mkdir(path.join(root, 'history'));
    const file = path.join(root, 'history', 'qwen-work-cn-' + getTodayDateString() + '.jsonl');
    await fs.writeFile(file, JSON.stringify(hook()) + '\n');
    expect((await poll()).map(e => e['gen_ai.turn.id'])).toEqual(['desktop-turn']);
    expect(store.get(input.id).extra?.nativeFlash).toMatchObject({ pending: [], claims: [{ owner: 'hook' }] });
    finish();
    expect(await poll()).toEqual([]);
  });

  it('retries the same version after a failed read and replays a rejected delivery', async () => {
    const { poll, query, input } = poller();
    await poll();
    await poll();
    finish();
    query.mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    expect(await poll()).toEqual([]);
    const batch = await input['collect']();
    expect(batch).toHaveLength(3);
    input['onEntriesQueued']();
    input.restoreAbortedDelivery();
    expect((await poll()).map(e => e['event.id'])).toEqual(batch.map(e => e['event.id']));
    expect(await poll()).toEqual([]);
  });

  it('does not mark a partially checked queue idle or skip a due retry', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    finish();
    const { poll, query, store, input } = poller();
    const state = nativeStartupState(source.flashDb, now);
    state.pending = Array.from({ length: 17 }, (_, i) => ({ id: 'pending-' + i, sessionId: 'unbound', created }));
    state.pending.push({ id: 'user-1', sessionId: 'native-1', created });
    store.update(input.id, { extra: { nativeFlash: state } });
    expect(await poll()).toEqual([]);
    expect(await poll()).toHaveLength(3);
    await poll();
    await poll();
    query.mockClear();
    await poll();
    expect(query).not.toHaveBeenCalled();
    store.update(input.id, { extra: { nativeFlash: { ...state, pending: [],
      retries: [{ id: 'user-1', sessionId: 'native-1', created, retryAt: now + 1000 }] } } });
    await poll();
    clock.mockReturnValue(now + 1001);
    expect(await poll()).toHaveLength(3);
  });

  it('runs the normal trace pipeline without Hook history and persists restart progress', async () => {
    finish();
    const store = new MockStateStore();
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const options = { stateStore: store as never, logDir: path.join(root, 'history'), segmentsRoot: path.join(root, 'segments'), flashSource: source, pollIntervalMs: 60_000 };
    const first = new QwenWorkCNTraceInput(options);
    const batches: unknown[][] = [];
    first.on('entries', entries => batches.push(entries));
    await first.start();
    await first.stop();
    expect(batches.flat()).toHaveLength(3);
    expect((batches.flat() as AgentActivityEntry[]).every(entry => /^[0-9a-f]{32}$/.test(entry.trace_id!))).toBe(true);
    const second = new QwenWorkCNTraceInput(options);
    second.on('entries', entries => batches.push(entries));
    await second.start();
    await second.stop();
    expect(batches.flat()).toHaveLength(3);
  });

  it('requires Hook repository provenance under an allowlist and baselines on resumption', async () => {
    finish();
    const store = new StateStore(path.join(root, 'input-state.json'));
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const input = new QwenWorkCNTraceInput({ stateStore: store, logDir: path.join(root, 'history'), flashSource: source });
    const onEntries = vi.fn();
    input.on('entries', onEntries);
    input.setWorkspacePolicy(new WorkspacePolicy([], undefined, ['*/allowed-repo.git']));
    await input.start();
    await input.stop();
    expect(onEntries).not.toHaveBeenCalled();
    await store.save();
    await store.load();
    expect(store.get(input.id).extra?.nativeFlash).toBeUndefined();

    input.setWorkspacePolicy(new WorkspacePolicy());
    await input.start();
    await input.stop();
    expect(onEntries).not.toHaveBeenCalled();
    expect(store.get(input.id).extra?.nativeFlash).toMatchObject({ pending: [], claims: [] });
  });

  it('advances past a completed native turn excluded by workspace policy', async () => {
    finish();
    const store = new MockStateStore();
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const input = new QwenWorkCNTraceInput({ stateStore: store as never, logDir: path.join(root, 'history'), flashSource: source });
    const onEntries = vi.fn();
    input.on('entries', onEntries);
    input.setWorkspacePolicy(new WorkspacePolicy([root]));
    await input.start();
    await input.stop();
    expect(onEntries).not.toHaveBeenCalled();
    expect(store.getPersistedState(input.id)?.extra?.nativeFlash).toMatchObject({ cursorTime: created, pending: [] });
  });

  it('restores native source progress when delivery is aborted before acceptance', async () => {
    finish();
    const store = new MockStateStore();
    const initial = nativeStartupState(source.flashDb, created - 1);
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: initial } });
    const input = new QwenWorkCNTraceInput({ stateStore: store as never, logDir: path.join(root, 'history'), flashSource: source, pollIntervalMs: 60_000 });
    input.on('entries', () => {});
    await input.start();
    await input.stop();
    expect((store.get(input.id).extra?.nativeFlash as typeof initial).claims).toHaveLength(1);
    input.restoreAbortedDelivery();
    expect(store.get(input.id).extra?.nativeFlash).toEqual(initial);
    expect((await collectQwenWorkCNNative(source, store.get(input.id).extra?.nativeFlash as typeof initial, [])).entries).toHaveLength(3);
  });

  it('holds native checkpoints until fan-out acceptance and does not resend an accepted destination', async () => {
    finish();
    const file = path.join(root, 'input-state.json');
    const store = new StateStore(file);
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    await store.save();
    const input = new QwenWorkCNTraceInput({ stateStore: store, logDir: path.join(root, 'history'), flashSource: source, pollIntervalMs: 60_000 });
    const good = new MockFlusher('good');
    const flaky = new MockFlusher('flaky');
    const send = vi.spyOn(flaky, 'sendBatch').mockRejectedValueOnce(new Error('temporary'));
    const manager = new InputManager();
    manager.setFlusher(new MultiFlusher([good, flaky]));
    manager.registerInput(input);
    try {
      await manager.startInput(input.id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[input.id].extra.nativeFlash.claims).toEqual([]);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 4000 });
      await vi.waitFor(async () => expect(JSON.parse(await fs.readFile(file, 'utf8'))[input.id].extra.nativeFlash.claims).toHaveLength(1));
      expect(good.batchCalls).toHaveLength(1);
      expect(flaky.batchCalls).toHaveLength(1);
    } finally { await manager.stopAll(); }
  });

  it.each(['native', 'hook', 'mixed'])('restores offsets and turn boundaries after cancellation of a %s batch', async kind => {
    if (kind !== 'hook') finish();
    const logDir = path.join(root, 'history');
    const lastFile = 'qwen-work-cn-' + getTodayDateString() + '.jsonl';
    const record = { ...hook(), 'gen_ai.session.id': 'independent-hook' };
    await fs.mkdir(logDir);
    if (kind !== 'native') await fs.writeFile(path.join(logDir, lastFile), JSON.stringify(record) + '\n');
    const store = new StateStore(path.join(root, 'input-state.json'));
    store.update('qwen-work-cn-trace', { lastFile, lastOffset: 0, extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    await store.save();
    const input = new QwenWorkCNTraceInput({ stateStore: store, logDir: path.join(root, 'history'), flashSource: source, pollIntervalMs: 60_000 });
    const failed = new MockFlusher();
    failed.shouldFail = true;
    const send = vi.spyOn(failed, 'sendBatch');
    const manager = new InputManager();
    manager.setFlusher(new MultiFlusher([failed]));
    manager.registerInput(input);
    try {
      await manager.startInput(input.id);
      await vi.waitFor(() => expect(send).toHaveBeenCalled());
      await manager.stopInput(input.id);
      expect((store.get(input.id).extra?.nativeFlash as ReturnType<typeof nativeStartupState>).claims).toEqual([]);
      expect(store.get(input.id).lastOffset).toBe(0);
      expect(store.get(input.id).extra?.hookLogOffsets).toBeUndefined();
      expect(store.get(input.id).extra?.hookLogIdentities).toBeUndefined();
      await store.save();
      await store.load();
      failed.shouldFail = false;
      await manager.startInput(input.id);
      await vi.waitFor(() => expect(failed.batchCalls).toHaveLength(1), { timeout: 4000 });
      const delivered = failed.batchCalls.flat();
      expect(delivered.filter(e => e['gen_ai.session.id'] === 'independent-hook' && e['gen_ai.turn.start'])).toHaveLength(kind === 'native' ? 0 : 1);
      const native = delivered.filter(e => e['gen_ai.session.id'] === 'host-1');
      expect(native.filter(e => e['gen_ai.turn.start'])).toHaveLength(kind === 'hook' ? 0 : 1);
      expect(native.filter(e => e['gen_ai.turn.end'])).toHaveLength(kind === 'hook' ? 0 : 1);
    } finally { await manager.stopAll(); }
  });
});
