import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectQwenWorkCNNative, nativeStartupState } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-native.js';
import { QwenWorkCNTraceInput } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-trace-input.js';
import { resolveQwenWorkCNDatabase, resolveQwenWorkCNRoot } from '../../../src/inputs/qwen-work-cn/qwen-work-cn-sqlite-input.js';
import { buildAgentActivityEntry } from '../../../src/normalization/entry-builder.js';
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

  it.each(['wrong-namespace', 'ambiguous-binding', 'missing-binding'])('does not guess identity for %s', async scenario => {
    finish();
    if (scenario === 'ambiguous-binding') bind('sub-2', 'host-2');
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

  it('pages newly-created turns without skipping a timestamp boundary', async () => {
    for (let index = 0; index < 130; index++) message(`user-${String(index).padStart(4, '0')}`, created + 10, { role: 'user' });
    let state = nativeStartupState(source.flashDb, created - 1);
    for (let cycle = 0; cycle < 3; cycle++) state = (await collectQwenWorkCNNative(source, state, [])).state;
    expect(state.pending).toHaveLength(131);
    expect(new Set(state.pending.map(user => user.id)).size).toBe(131);
  });

  it('preserves the cursor on corrupt source or oversized parts', async () => {
    finish();
    const state = nativeStartupState(source.flashDb, created - 1);
    part('oversized', 'assistant-1', created + 300, { type: 'text', text: 'x'.repeat(4 * 1024 * 1024) });
    await expect(collectQwenWorkCNNative(source, state, [])).rejects.toThrow('part limit');
    expect(state.pending).toEqual([]);
    expect(state.cursorTime).toBe(created - 1);
    await fs.writeFile(source.desktopDb, 'corrupt');
    await expect(collectQwenWorkCNNative(source, state, [])).rejects.toThrow();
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
    const store = new MockStateStore();
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
    const input = new QwenWorkCNTraceInput({ stateStore: store as never, logDir: path.join(root, 'history'), flashSource: source });
    const onEntries = vi.fn();
    input.on('entries', onEntries);
    input.setWorkspacePolicy(new WorkspacePolicy([], undefined, ['allowed-repo']));
    await input.start();
    await input.stop();
    expect(onEntries).not.toHaveBeenCalled();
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

  it('retries native output after cancellation and restart in the same collector', async () => {
    finish();
    const store = new StateStore(path.join(root, 'input-state.json'));
    store.update('qwen-work-cn-trace', { extra: { nativeFlash: nativeStartupState(source.flashDb, created - 1) } });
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
      failed.shouldFail = false;
      await manager.startInput(input.id);
      await vi.waitFor(() => expect(failed.batchCalls).toHaveLength(1), { timeout: 4000 });
    } finally { await manager.stopAll(); }
  });
});
