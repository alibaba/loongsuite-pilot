import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { newState, transformDshRecordEntries } from '../../../../src/inputs/dsh/dsh-event-transform.js';
import { ClientType } from '../../../../src/types/index.js';

async function installPlugin(pluginDir: string): Promise<string> {
  const pluginPath = path.join(pluginDir, 'plugin.mjs');
  const sharedDir = path.join(path.dirname(pluginDir), 'shared');
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.mkdir(sharedDir, { recursive: true });
  await fs.copyFile(path.resolve('assets/plugins/dsh/plugin.mjs'), pluginPath);
  await fs.copyFile(
    path.resolve('assets/plugins/shared/resource-context.mjs'),
    path.join(sharedDir, 'resource-context.mjs'),
  );
  for (const file of ['raw-jsonl-writer.mjs', 'raw-source-gate.mjs', 'pilot-config.mjs']) {
    await fs.copyFile(path.resolve('assets/plugins/shared', file), path.join(sharedDir, file));
  }
  return pluginPath;
}

describe('DSH plugin collection enabled marker', () => {
  let tmpDir: string;
  let previousDataDir: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-'));
    previousDataDir = process.env.LOONGSUITE_PILOT_DATA_DIR;
    process.env.LOONGSUITE_PILOT_DATA_DIR = path.join(tmpDir, 'data');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (previousDataDir === undefined) delete process.env.LOONGSUITE_PILOT_DATA_DIR;
    else process.env.LOONGSUITE_PILOT_DATA_DIR = previousDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function loadPlugin() {
    const pluginDir = path.join(tmpDir, 'plugin');
    const pluginPath = await installPlugin(pluginDir);
    const module = await import(`${pathToFileURL(pluginPath).href}?test=${Date.now()}`);
    return { apply: module.default, pluginDir };
  }

  it.each([
    [true, true, true], [true, false, true], [true, true, false], [true, false, false], [false, true, true],
  ])('filters staged DSH context (messages=%s system=%s tools=%s)', async (capture, system, tools) => {
    const config = path.join(tmpDir, 'config.json');
    vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', config);
    await fs.writeFile(config, JSON.stringify({ agents: { dsh: {
      captureMessageContent: capture, captureSystemInstructions: system, captureToolDefinitions: String(tools),
    } } }));
    const { apply, pluginDir } = await loadPlugin();
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled');
    const handlers = new Map();
    apply({ on: handlers.set.bind(handlers), logger: () => ({ info() {} }) });
    const session = { id: 'a', header: { agentPreset: 'support' }, deriveMessages: vi.fn(() => [
      { role: 'user', content: [{ type: 'text', text: 'old-user' }] },
      { role: 'tool', source: { callId: 'old-call', token: 'secret-source' }, isError: false, content: [] },
      { role: 'system', content: [{ type: 'text', text: 'old-system' }] },
      { role: 'developer', content: [{ type: 'text', text: 'old-developer' }] },
    ]) };
    const emit = (type: string, data: unknown) => handlers.get('session/event')(session, { type, data });
    const header = { config: { model: 'model-A' }, system: 'old-prompt', tools: [{ description: 'schema-A' }] };
    emit('turn/start', { turn: 2 });
    emit('request/header', { header });
    emit('system/message', { message: { role: 'system', content: 'new-prompt' } });
    emit('developer/message', { message: { content: [
      { type: 'text', text: 'developer-prompt' }, { type: 'tool-addition', tool: { description: 'inline-A' } },
    ] } });
    emit('tool/call', { name: 'lookup', callId: 'call-A', arguments: { system: 'arg-A' } });
    const raw = await fs.readFile(path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-a.jsonl'), 'utf8');
    for (const line of raw.trim().split('\n')) {
      expect(JSON.parse(line)['agent.dsh.preset']).toBe('support');
    }
    expect(session.deriveMessages).toHaveBeenCalledTimes(capture ? 1 : 0);
    expect(raw.includes('old-user')).toBe(capture);
    expect(raw.includes('old-call')).toBe(capture);
    expect(raw.includes('"isError":false')).toBe(capture);
    expect(raw).not.toMatch(/old-system|old-developer|secret-source/);
    expect(raw.includes('old-prompt')).toBe(capture && system);
    expect(raw.includes('new-prompt')).toBe(capture && system);
    expect(raw.includes('developer-prompt')).toBe(capture && system);
    expect(raw.includes('schema-A')).toBe(capture && tools);
    expect(raw.includes('inline-A')).toBe(capture && tools);
    expect(raw).toContain('model-A');
    expect(raw).toContain('call-A');
    if (capture) expect(raw).toContain('arg-A');
    expect(header.system).toBe('old-prompt');
    expect(header.tools).toHaveLength(1);
  });

  it('reads the host DSH version without importing its runtime', async () => {
    const { apply, pluginDir } = await loadPlugin();
    const host = path.join(tmpDir, 'host');
    const pkg = path.join(host, 'node_modules/@deepseek-ai/dsh');
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ version: '0.4.0-rc.1' }));
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled');
    const handlers = new Map();
    const entry = process.argv[1];
    try {
      process.argv[1] = path.join(host, 'index.js');
      apply({ on: handlers.set.bind(handlers), logger: () => ({ info() {} }) });
    } finally {
      process.argv[1] = entry;
    }
    handlers.get('session/event')({ id: 'a' }, { type: 'turn/start' });
    const raw = await fs.readFile(path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-a.jsonl'), 'utf8');
    expect(JSON.parse(raw)['gen_ai.agent.version']).toBe('0.4.0-rc.1');
  });

  it('stops an already-loaded plugin from writing after disable and resumes after enable', async () => {
    const { apply, pluginDir } = await loadPlugin();
    const marker = path.join(pluginDir, '.collection-enabled');
    await fs.writeFile(marker, 'enabled\n');
    const handlers = new Map<string, (...args: any[]) => void>();
    const ctx = {
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    };
    apply(ctx);

    await fs.unlink(marker);
    handlers.get('session/event')?.(
      { id: 'session-a' },
      { seq: 1, time: 1, type: 'user/message', data: { content: 'disabled' } },
    );
    const sessionFile = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs', 'dsh', 'dsh-session-a.jsonl');
    await expect(fs.stat(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.writeFile(marker, 'enabled\n');
    handlers.get('session/event')?.(
      { id: 'session-a' },
      { seq: 2, time: 2, type: 'user/message', data: { content: 'enabled' } },
    );
    expect(await fs.readFile(sessionFile, 'utf-8')).toContain('enabled');
  });

  it('refreshes history at compaction and keeps turn boundaries when history is unavailable', async () => {
    const { apply, pluginDir } = await loadPlugin();
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled');
    const handlers = new Map();
    apply({ on: handlers.set.bind(handlers), logger: () => ({ info() {} }) });
    const session = { id: 'a', deriveMessages: vi.fn()
      .mockReturnValueOnce([{ role: 'user', content: [{ type: 'text', text: 'old' }] }])
      .mockReturnValueOnce([{ role: 'user', content: [{ type: 'text', text: 'summary' }] }])
      .mockReturnValueOnce([{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(512 * 1024) }] }])
      .mockReturnValueOnce([{ role: 'tool', content: [{ type: 'tool-result', content: [{ type: 'image' }] }] }])
      .mockImplementation(() => { throw Error('unavailable'); }) };
    const emit = (type: string, data: object, surfaceOp?: object) =>
      handlers.get('session/event')(session, { type, data, surfaceOp, time: 1 });
    emit('turn/start', { turn: 2 });
    emit('user/message', { content: [] }, { op: 'replace', startSeq: 1, endSeq: 3 });
    emit('assistant/chunk', { turn: 2, step: 1, chunk: {} });
    emit('turn/start', { turn: 3 });
    emit('turn/start', { turn: 4 });
    emit('turn/start', { turn: 5 });
    const raw = await fs.readFile(path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-a.jsonl'), 'utf8');
    const records = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(records).toHaveLength(6);
    for (const record of records.slice(3)) expect(record.data.projectedHistory).toBeUndefined();
    expect(raw.length).toBeLessThan(4096);
    const state = newState();
    const entries = records.flatMap(record => transformDshRecordEntries(record, ClientType.Dsh, state));
    expect(entries).toHaveLength(1);
    expect(entries[0]['gen_ai.input.messages']).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'summary' }] }]);
  });

  it('does not register collectors or create logs when loaded while disabled', async () => {
    const { apply } = await loadPlugin();
    const handlers = new Map<string, (...args: any[]) => void>();
    apply({
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    });
    expect(handlers.size).toBe(0);
    await expect(fs.stat(path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs', 'dsh')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes to the installed Pilot root for another HOME without Pilot environment variables', async () => {
    const dataDir = path.join(tmpDir, 'installed-pilot');
    const pluginDir = path.join(dataDir, 'plugins', 'dsh');
    const pluginPath = await installPlugin(pluginDir);
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    vi.stubEnv('LOONGSUITE_PILOT_DATA_DIR', '');
    vi.stubEnv('PILOT_DATA', '');
    delete process.env.LOONGSUITE_PILOT_DATA_DIR;
    delete process.env.PILOT_DATA;
    vi.stubEnv('HOME', path.join(tmpDir, 'new-identity'));
    const module = await import(pathToFileURL(pluginPath).href);
    const handlers = new Map<string, (...args: any[]) => void>();
    module.default({
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    });
    handlers.get('session/created')!({ id: 'new-user' });
    expect(await fs.readFile(path.join(dataDir, 'logs/dsh/dsh-new-user.jsonl'), 'utf8'))
      .toContain('session/created');
    await expect(fs.stat(path.join(process.env.HOME!, '.loongsuite-pilot')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps business callbacks usable after write faults and collects again after recovery', async () => {
    const { apply, pluginDir } = await loadPlugin();
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    const handlers = new Map<string, (...args: any[]) => void>();
    apply({
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    });
    const logDir = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh');
    await fs.rename(logDir, logDir + '.saved');
    await fs.writeFile(logDir, 'unusable output directory');
    expect(() => handlers.get('session/created')!({ id: 'business-session' })).not.toThrow();
    const event = { seq: 1, time: 1, type: 'user/message', data: { content: 'hello' } };
    expect(() => handlers.get('session/event')!({ id: 'business-session' }, event)).not.toThrow();

    await fs.unlink(logDir);
    await fs.rename(logDir + '.saved', logDir);
    const circular: any = {}; circular.self = circular;
    expect(() => handlers.get('session/event')!({ id: 'business-session' }, { ...event, data: circular }))
      .not.toThrow();
    handlers.get('session/created')!({ id: 'business-session' });
    handlers.get('session/event')!({ id: 'business-session' }, event);
    const rows = (await fs.readFile(path.join(logDir, 'dsh-business-session.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.type)).toEqual(['session/created', 'user/message']);
  });

  it('registers observers despite an initially unusable output directory', async () => {
    const { apply, pluginDir } = await loadPlugin();
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    const dataDir = process.env.LOONGSUITE_PILOT_DATA_DIR!;
    await fs.writeFile(dataDir, 'unusable output root');
    const handlers = new Map<string, (...args: any[]) => void>();
    expect(() => apply({
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    })).not.toThrow();
    expect(new Set(handlers.keys())).toEqual(new Set(['session/created', 'session/event', 'subagent/start']));
    await fs.unlink(dataDir);
    handlers.get('session/created')!({ id: 'recovered-session' });
    expect(await fs.readFile(path.join(dataDir, 'logs/dsh/dsh-recovered-session.jsonl'), 'utf8'))
      .toContain('session/created');
  });

  it('rotates at turn boundaries with the reusable header and never splits an active turn', async () => {
    const { apply, pluginDir } = await loadPlugin();
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    const handlers = new Map<string, (...args: any[]) => void>();
    apply({ on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler), logger: () => ({ info() {} }) });
    const emit = (type: string, data = {}) => handlers.get('session/event')!({ id: 'session-a' }, { seq: 1, time: 1, type, data });
    emit('request/header', { header: { config: { model: 'test-model' }, system: 'initial' } });
    emit('system/message', { message: { content: 'instructions' } });
    emit('turn/end');
    const dir = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs', 'dsh');
    const base = path.join(dir, 'dsh-session-a.jsonl');
    await fs.truncate(base, 100 * 1024 * 1024);
    emit('turn/start');
    const active = path.join(dir, await fs.readFile(base + '.active', 'utf8'));
    const records = (await fs.readFile(active, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(records.map(record => record.type)).toEqual(['request/header', 'turn/start']);
    expect(records[0].data.rotatedSystemMessage.content).toBe('instructions');
    await fs.truncate(active, 100 * 1024 * 1024);
    emit('assistant/chunk');
    expect(await fs.readFile(base + '.active', 'utf8')).toBe(path.basename(active));
  });
});

describe('DSH plugin worker identity', () => {
  let tmpDir: string;
  let previousDataDir: string | undefined;
  let previousWorkerName: string | undefined;
  let previousInstanceId: string | undefined;
  let previousToken: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-plugin-worker-'));
    previousDataDir = process.env.LOONGSUITE_PILOT_DATA_DIR;
    previousWorkerName = process.env.AGENTTEAMS_WORKER_NAME;
    previousInstanceId = process.env.AGENTTEAMS_INSTANCE_ID;
    previousToken = process.env.AGENTTEAMS_TOKEN;
    process.env.LOONGSUITE_PILOT_DATA_DIR = path.join(tmpDir, 'data');
    delete process.env.AGENTTEAMS_WORKER_NAME;
    delete process.env.AGENTTEAMS_INSTANCE_ID;
    delete process.env.AGENTTEAMS_TOKEN;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (previousDataDir === undefined) delete process.env.LOONGSUITE_PILOT_DATA_DIR;
    else process.env.LOONGSUITE_PILOT_DATA_DIR = previousDataDir;
    if (previousWorkerName === undefined) delete process.env.AGENTTEAMS_WORKER_NAME;
    else process.env.AGENTTEAMS_WORKER_NAME = previousWorkerName;
    if (previousInstanceId === undefined) delete process.env.AGENTTEAMS_INSTANCE_ID;
    else process.env.AGENTTEAMS_INSTANCE_ID = previousInstanceId;
    if (previousToken === undefined) delete process.env.AGENTTEAMS_TOKEN;
    else process.env.AGENTTEAMS_TOKEN = previousToken;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function applyEnabled(get?: (key: string) => unknown) {
    const pluginDir = path.join(tmpDir, 'plugin');
    const pluginPath = await installPlugin(pluginDir);
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    const module = await import(pathToFileURL(pluginPath).href);
    const handlers = new Map<string, (...args: any[]) => void>();
    module.default({
      get,
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    });
    return handlers;
  }

  it('records the immediate parent of a subagent without copying the session header', async () => {
    const handlers = await applyEnabled();
    const created = handlers.get('session/created')!;
    const header = { parentSession: 'parent', delegationDepth: 2, agentPreset: 'helper', label: 'private task' };
    created({ id: 'child', header: { ...header, origin: 'subagent' } });
    created({ id: 'fork', header: { ...header, origin: 'fork' } });
    const dir = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh');
    const child = await fs.readFile(path.join(dir, 'dsh-child.jsonl'), 'utf8');
    expect(JSON.parse(child)).toMatchObject({ sid: 'child', parentSession: 'parent', delegationDepth: 2, 'agent.dsh.preset': 'helper' });
    expect(child).not.toContain('private task');
    expect(await fs.readFile(path.join(dir, 'dsh-fork.jsonl'), 'utf8')).not.toContain('parentSession');
  });

  it('writes only local run identifiers to both sides of a subagent start', async () => {
    const handlers = await applyEnabled();
    const start = handlers.get('subagent/start')!;
    const run = { id: 'child', parentSessionId: 'parent', runId: 'run', label: 'private' };
    start({ ...run, local: false });
    start({ ...run, local: true });
    await fs.unlink(path.join(tmpDir, 'plugin', '.collection-enabled'));
    start({ ...run, local: true });
    for (const sid of ['child', 'parent']) {
      const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh', `dsh-${sid}.jsonl`);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
        type: 'subagent/start', sid, time: expect.any(Number),
        data: { childId: 'child', parentSessionId: 'parent', runId: 'run' },
      });
    }
  });

  it('uses the session header without a registry and never substitutes the launch profile', async () => {
    const handlers = await applyEnabled(key => key === 'profileContext' ? { name: 'web' } : undefined);
    for (const [index, preset] of ['Support.客服', undefined, ' ', 'bad\nvalue', 'x'.repeat(513)].entries()) {
      const id = 'header-' + index;
      handlers.get('session/event')!({ id, header: { agentPreset: preset } }, { type: 'turn/start' });
      const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh', `dsh-${id}.jsonl`);
      const line = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(line['agent.dsh.preset']).toBe(preset === 'Support.客服' ? preset : undefined);
      expect(line['agent.dsh.profile']).toBeUndefined();
    }
  });

  it('tracks native preset selections and restored sessions without looking up every event', async () => {
    const projected = vi.fn((s: { id: string }) => s.id === 'resumed' ? 'restored' : undefined);
    const handlers = await applyEnabled(key => key === 'agentPresets' ? { presetForSession: projected } : undefined);
    const first = { id: 'first', header: { agentPreset: 'standard' } };
    const second = { id: 'resumed', header: { agentPreset: 'stale' } };
    handlers.get('session/created')!(first);
    const emit = (session: typeof first, type: string, data = {}) =>
      handlers.get('session/event')!(session, { seq: 1, time: 1, type, data });
    emit(first, 'agent-preset/selected', { agentPreset: 'support' });
    emit(second, 'turn/start');
    emit(first, 'turn/start');
    emit(first, 'assistant/chunk');
    emit(second, 'assistant/chunk');
    expect(projected).toHaveBeenCalledTimes(3);
    const read = async (id: string) => {
      const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh', `dsh-${id}.jsonl`);
      return (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)['agent.dsh.preset']);
    };
    expect(await read('first')).toEqual(['standard', 'support', 'support', 'support']);
    expect(await read('resumed')).toEqual(['restored', 'restored']);
  });

  it('picks up a selection made while collection was disabled at the next turn', async () => {
    let current = 'standard';
    const handlers = await applyEnabled(key => key === 'agentPresets'
      ? { presetForSession: () => current } : undefined);
    const session = { id: 'paused', header: { agentPreset: 'standard' } };
    handlers.get('session/created')!(session);
    const marker = path.join(tmpDir, 'plugin', '.collection-enabled');
    await fs.unlink(marker);
    current = 'support';
    handlers.get('session/event')!(session, { type: 'agent-preset/selected', data: { agentPreset: current } });
    await fs.writeFile(marker, 'enabled\n');
    handlers.get('session/event')!(session, { type: 'turn/start' });
    handlers.get('session/event')!(session, { type: 'user/message' });
    const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-paused.jsonl');
    const rows = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row['agent.dsh.preset'])).toEqual(['standard', 'support', 'support']);
  });

  it('refreshes the preset once when collection resumes after turn/start', async () => {
    const presetForSession = vi.fn().mockReturnValue('standard');
    const handlers = await applyEnabled(key => key === 'agentPresets' ? { presetForSession } : undefined);
    const session = { id: 'resumed', header: { agentPreset: 'standard' } };
    handlers.get('session/created')!(session);
    const emit = handlers.get('session/event')!;
    const marker = path.join(tmpDir, 'plugin', '.collection-enabled');
    await fs.unlink(marker);
    presetForSession.mockReturnValue('support');
    emit(session, { type: 'agent-preset/selected', data: { agentPreset: 'support' } });
    const fixture = await fs.readFile(path.resolve('tests/fixtures/dsh/dsh-probe-events-real.jsonl'), 'utf8');
    const events = fixture.trim().split('\n').map(line => JSON.parse(line));
    const start = events.findIndex(e => e.type === 'step/start');
    for (const event of events.slice(0, start)) emit(session, event);
    expect(presetForSession).toHaveBeenCalledTimes(1);
    await fs.writeFile(marker, 'enabled\n');
    for (const event of events.slice(start)) emit(session, event);

    const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-resumed.jsonl');
    const rows = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows[1].type).toBe('step/start');
    const state = newState();
    const entries = rows.flatMap(row => transformDshRecordEntries(row, ClientType.Dsh, state));
    expect(entries.filter(e => e['event.name'] === 'llm.response')).toHaveLength(3);
    expect(entries.filter(e => e['event.name'] === 'tool.call')).toHaveLength(2);
    expect(new Set(entries.map(e => e['agent.dsh.preset']))).toEqual(new Set(['support']));
    expect(new Set(entries.map(e => e['gen_ai.turn.id']))).toEqual(new Set(['resumed:1']));
    expect(new Set(entries.map(e => e.trace_id)).size).toBe(1);
    expect(presetForSession).toHaveBeenCalledTimes(2);
  });

  it.each([
    { pausedEvent: 'session/title', expected: 'support' },
    { pausedEvent: 'agent-preset/selected', expected: undefined },
  ])('resumes after $pausedEvent without a registry value or a stale header', async ({ pausedEvent, expected }) => {
    const presetForSession = vi.fn().mockReturnValue(undefined);
    const handlers = await applyEnabled(key => key === 'agentPresets' ? { presetForSession } : undefined);
    const session = { id: 'paused', header: { agentPreset: 'standard' } };
    const emit = (type: string, data = {}) =>
      handlers.get('session/event')!(session, { type, data, time: 1 });
    handlers.get('session/created')!(session);
    emit('agent-preset/selected', { agentPreset: 'support' });
    emit('turn/start', { turn: 1 });
    const marker = path.join(tmpDir, 'plugin', '.collection-enabled');
    await fs.unlink(marker);
    emit(pausedEvent, pausedEvent === 'session/title' ? { title: 'private' } : { agentPreset: 'planner' });
    expect(presetForSession).toHaveBeenCalledTimes(2);
    await fs.writeFile(marker, 'enabled\n');
    for (const turn of [1, 2]) {
      if (turn === 2) emit('turn/start', { turn });
      emit('step/start', { turn, step: 1 });
      emit('assistant/chunk', { turn, step: 1, chunk: { type: 'text-delta', text: 'ok' } });
    }

    const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-paused.jsonl');
    const raw = await fs.readFile(file, 'utf8');
    expect(raw).not.toMatch(/private|planner/);
    const state = newState();
    const requests = raw.trim().split('\n')
      .flatMap(line => transformDshRecordEntries(JSON.parse(line), ClientType.Dsh, state))
      .filter(entry => entry['event.name'] === 'llm.request');
    expect(requests.map(entry => entry['agent.dsh.preset'])).toEqual([expected, expected]);
    for (const entry of requests) {
      expect(entry['gen_ai.agent.name']).toBe(expected && `dsh:${expected}`);
    }
    expect(presetForSession).toHaveBeenCalledTimes(4);
  });

  it('recovers the effective preset after a temporary registry failure', async () => {
    const presetForSession = vi.fn().mockImplementationOnce(() => { throw new Error('reloading'); })
      .mockReturnValue('new-preset');
    const handlers = await applyEnabled(key => key === 'agentPresets' ? { presetForSession } : undefined);
    const session = { id: 'reload', header: { agentPreset: 'stale' } };
    handlers.get('session/created')!(session);
    handlers.get('session/event')!(session, { seq: 1, time: 1, type: 'turn/start' });
    const file = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs/dsh/dsh-reload.jsonl');
    const rows = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row['agent.dsh.preset'])).toEqual([undefined, 'new-preset']);
  });

  async function sessionLine(): Promise<Record<string, unknown>> {
    const handlers = await applyEnabled();
    handlers.get('session/event')?.(
      { id: 'session-a' },
      { seq: 1, time: 1, type: 'user/message', data: { content: 'hello' } },
    );
    const sessionFile = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs', 'dsh', 'dsh-session-a.jsonl');
    return JSON.parse(await fs.readFile(sessionFile, 'utf-8'));
  }

  it('stamps AGENTTEAMS_WORKER_NAME onto session events and drops other AGENTTEAMS variables', async () => {
    process.env.AGENTTEAMS_WORKER_NAME = ' planner ';
    process.env.AGENTTEAMS_INSTANCE_ID = 'task-42-worker-1';
    process.env.AGENTTEAMS_TOKEN = 'must-not-leak';

    const task = {
      'agentcore.task_id': 'dsh-task',
      'agentcore.subtask_depends_on': '["B1","B2"]',
    };
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify({
      ...task, type: 'custom', sid: 'custom', 'gen_ai.user.id': 'dsh-user', 'gen_ai.session.id': 'ignore-session',
    }));
    const record = await sessionLine();
    expect(record).toMatchObject(task);
    expect(record['agent.pilot.invocation.user.id']).toBe('dsh-user');
    expect(record['agent.pilot.invocation.session.id']).toBeUndefined();
    expect(record['agent.pilot.invocation.span_keys']).toEqual(Object.keys(task));
    expect(record.resourceAttributes).toEqual({
      'agentteams.worker.name': 'planner',
      'agentteams.instance.id': 'task-42-worker-1',
    });
    expect(JSON.stringify(record)).not.toContain('must-not-leak');
  });

  it('omits worker context when AGENTTEAMS_WORKER_NAME is blank or too long', async () => {
    process.env.AGENTTEAMS_WORKER_NAME = ' ';
    expect((await sessionLine()).resourceAttributes).toBeUndefined();

    process.env.AGENTTEAMS_WORKER_NAME = 'x'.repeat(513);
    const pluginDir = path.join(tmpDir, 'plugin-long');
    const pluginPath = await installPlugin(pluginDir);
    await fs.writeFile(path.join(pluginDir, '.collection-enabled'), 'enabled\n');
    const module = await import(`${pathToFileURL(pluginPath).href}?test=${Date.now()}`);
    const handlers = new Map<string, (...args: any[]) => void>();
    module.default({
      on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
      logger: () => ({ info: () => {} }),
    });
    handlers.get('session/event')?.(
      { id: 'session-b' },
      { seq: 1, time: 1, type: 'user/message', data: { content: 'hello' } },
    );
    const sessionFile = path.join(process.env.LOONGSUITE_PILOT_DATA_DIR!, 'logs', 'dsh', 'dsh-session-b.jsonl');
    const record = JSON.parse(await fs.readFile(sessionFile, 'utf-8'));
    expect(record.resourceAttributes).toBeUndefined();
  });
});
