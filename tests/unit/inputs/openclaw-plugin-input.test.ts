import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenClawPluginInput } from '../../../src/inputs/openclaw-plugin/openclaw-plugin-input.js';
import { ClientType, CollectionMethod } from '../../../src/types/index.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { MockStateStore } from '../../helpers/mock-state-store.js';

describe('OpenClawPluginInput', () => {
  it('collects only this run’s native ID payload and keeps its reported IDs opaque', async () => {
    class Probe extends OpenClawPluginInput {
      transform(row: Record<string, unknown>) { return this.transformRecord(row); }
    }
    const input = new Probe({ stateStore: stateStore as never, logDir: tmpDir });
    const base = '67fdc53f-b610-42e3-b7dd-41bbdcff973e';
    const marker = '~pilot-v1~';
    const attrs = { 'memory.user_id': 'tenant:甲', 'audit.retry': 2, 'audit.enabled': false };
    const encoded = base + marker + Buffer.from(JSON.stringify(attrs)).toString('base64url');
    const common = {
      'event.id': 'fixture', 'event.name': 'llm.response', 'gen_ai.session.id': 'same-session',
      trace_id: 'e'.repeat(32), parent_span_id: 'f'.repeat(16),
      'agent.openclaw.hook': 'before_message_write',
    };
    const rows = await Promise.all([
      input.transform({ ...common, 'gen_ai.turn.id': encoded, 'gen_ai.step.id': encoded + ':model:0',
        'gen_ai.response.id': encoded + ':model:0', 'agent.openclaw.call_id': encoded + ':model:0',
        'memory.user_id': 'legacy-lookalike' }),
      input.transform({ ...common, 'gen_ai.turn.id': base, 'gen_ai.step.id': base + ':model:0',
        'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: encoded }] }] }),
      input.transform({ ...common, 'gen_ai.turn.id': base + marker + 'broken' }),
    ]);
    expect(rows[0]).toMatchObject({ ...attrs, trace_id: common.trace_id, parent_span_id: common.parent_span_id });
    const alias = rows[0]?.['gen_ai.turn.id'];
    expect(alias).toMatch(/^pilot-[0-9a-f]{64}$/);
    expect(rows[0]?.['gen_ai.step.id']).toBe(alias + ':model:0');
    expect(rows[0]?.['gen_ai.response.id']).toBe(alias + ':model:0');
    expect(rows[0]?.['agent.openclaw.call_id']).toBe(alias + ':model:0');
    expect(rows[1]?.['gen_ai.turn.id']).toBe(base);
    expect(rows[1]?.['memory.user_id']).toBeUndefined();
    expect(rows[2]?.['memory.user_id']).toBeUndefined();
    expect(JSON.stringify([rows[0], rows[2]])).not.toContain(marker);
  });

  let tmpDir: string;
  let stateStore: MockStateStore;
  let previousDataDir: string | undefined;
  let previousRootTrigger: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openclaw-plugin-input-'));
    stateStore = new MockStateStore();
    previousDataDir = process.env.LOONGSUITE_PILOT_DATA_DIR;
    previousRootTrigger = process.env.LOONGSUITE_PILOT_ROOT_TRIGGER;
    delete process.env.LOONGSUITE_PILOT_ROOT_TRIGGER;
  });

  afterEach(async () => {
    if (previousRootTrigger === undefined) delete process.env.LOONGSUITE_PILOT_ROOT_TRIGGER;
    else process.env.LOONGSUITE_PILOT_ROOT_TRIGGER = previousRootTrigger;
    if (previousDataDir === undefined) delete process.env.LOONGSUITE_PILOT_DATA_DIR;
    else process.env.LOONGSUITE_PILOT_DATA_DIR = previousDataDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('reports a clear contract error when stateStore is missing', () => {
    expect(() => Reflect.construct(OpenClawPluginInput, [])).toThrow(
      'OpenClawPluginInput requires a stateStore',
    );
  });

  it('resolves defaults and detection paths from the Pilot data directory', async () => {
    const dataDir = path.join(tmpDir, 'pilot-data');
    const expectedLogDir = path.join(dataDir, 'logs', 'openclaw');
    process.env.LOONGSUITE_PILOT_DATA_DIR = dataDir;
    await fs.mkdir(expectedLogDir, { recursive: true });

    const input = new OpenClawPluginInput({ stateStore: stateStore as never });

    expect((input as unknown as { logDir: string }).logDir).toBe(expectedLogDir);
    expect(OpenClawPluginInput.getWatchPaths()).toEqual([expectedLogDir]);
    expect(await OpenClawPluginInput.checkAvailability()).toBe(true);
  });

  it('accepts an explicit dataDir for standalone construction and detection', async () => {
    const dataDir = path.join(tmpDir, 'explicit-data');
    const expectedLogDir = path.join(dataDir, 'logs', 'openclaw');
    await fs.mkdir(expectedLogDir, { recursive: true });

    const input = new OpenClawPluginInput({ stateStore: stateStore as never, dataDir });

    expect((input as unknown as { logDir: string }).logDir).toBe(expectedLogDir);
    expect(OpenClawPluginInput.getWatchPaths(dataDir)).toEqual([expectedLogDir]);
    expect(await OpenClawPluginInput.checkAvailability(dataDir)).toBe(true);
  });

  it('reads plugin JSONL and normalizes canonical fields', async () => {
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    await fs.writeFile(path.join(tmpDir, `openclaw-${date}.jsonl`), `${JSON.stringify({
      time_unix_nano: '1784188800000000000',
      'event.id': 'event-1',
      'event.name': 'llm.response',
      'user.id': 'user-1',
      'gen_ai.session.id': 'session-1',
      'gen_ai.turn.id': 'turn-1',
      'gen_ai.step.id': 'step-1',
      'gen_ai.agent.type': 'openclaw',
      'gen_ai.provider.name': 'dashscope',
      'gen_ai.request.model': 'qwen3.7-max',
      'gen_ai.response.model': 'qwen3.7-max',
      'gen_ai.response.id': 'response-1',
      'gen_ai.agent.name': 'OpenClaw',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
    })}\n`);

    const input = new OpenClawPluginInput({
      stateStore: stateStore as never,
      logDir: tmpDir,
      pollIntervalMs: 60_000,
    });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));

    await input.start();
    await input.stop();

    expect(input.agentType).toBe(ClientType.OpenClaw);
    expect(input.collectionMethod).toBe(CollectionMethod.HookJsonl);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      'event.id': 'event-1',
      'event.name': 'llm.response',
      'gen_ai.session.id': 'session-1',
      'gen_ai.agent.type': 'openclaw',
      'gen_ai.agent.name': 'OpenClaw',
      'gen_ai.response.id': 'response-1',
      'gen_ai.provider.name': 'dashscope',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
    });
  });

  it('collects both legacy daily logs and separate uid files without replaying them', async () => {
    const date = new Date().toLocaleDateString('en-CA');
    const names = [`openclaw-${date}.jsonl`, `openclaw-${date}-uid0.jsonl`, `openclaw-${date}-uid1000.jsonl`,
      `openclaw-${date}-uid1000.segment-000000000001-${'a'.repeat(32)}.jsonl`];
    for (const [index, file] of names.entries()) {
      await fs.writeFile(path.join(tmpDir, file), JSON.stringify({
        time_unix_nano: String(BigInt(Date.now()) * 1000000n),
        'event.id': `writer-${index}`,
        'event.name': 'llm.response',
        'user.id': 'fixture',
        'gen_ai.session.id': `session-${index}`,
        'gen_ai.agent.type': 'openclaw',
        'gen_ai.response.model': 'fixture-model',
      }) + '\n');
    }
    const input = new OpenClawPluginInput({ stateStore: stateStore as never, logDir: tmpDir, pollIntervalMs: 60_000 });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));
    await input.start();
    await input.stop();
    expect(entries.map(entry => entry['event.id']).sort()).toEqual(['writer-0', 'writer-1', 'writer-2', 'writer-3']);
    const resumed = new OpenClawPluginInput({ stateStore: stateStore as never, logDir: tmpDir, pollIntervalMs: 60_000 });
    resumed.on('entries', batch => entries.push(...batch));
    await resumed.start();
    await resumed.stop();
    expect(entries).toHaveLength(4);
  });

  it('keeps late appends from every uid active across the daily boundary', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA');
    const files = [0, 1000, 1001, 1002, 1003].map(uid => path.join(tmpDir, `openclaw-${yesterday}-uid${uid}.jsonl`));
    for (const file of files) await fs.writeFile(file, '');
    const options = { stateStore: stateStore as never, logDir: tmpDir, pollIntervalMs: 60_000 };
    const initial = new OpenClawPluginInput(options);
    await initial.start();
    await initial.stop();
    for (const [index, file] of files.entries()) {
      await fs.appendFile(file, JSON.stringify({
        time_unix_nano: String(BigInt(Date.now()) * 1000000n),
        'event.id': `late-${index}`,
        'event.name': 'llm.response',
        'user.id': 'fixture',
        'gen_ai.session.id': `session-${index}`,
        'gen_ai.agent.type': 'openclaw',
        'gen_ai.response.model': 'fixture-model',
      }) + '\n');
    }
    const resumed = new OpenClawPluginInput(options);
    const entries: AgentActivityEntry[] = [];
    resumed.on('entries', batch => entries.push(...batch));
    await resumed.start();
    await resumed.stop();
    expect(entries.map(entry => entry['event.id']).sort()).toEqual(['late-0', 'late-1', 'late-2', 'late-3', 'late-4']);
  });

  it('drops session lifecycle events from the canonical pipeline', async () => {
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const records = ['session_start', 'session_end'].map((hook, index) => ({
      time_unix_nano: String(1784188800000000000n + BigInt(index)),
      'event.id': `session-event-${index}`,
      'event.name': 'other',
      'user.id': 'user-1',
      'trace_id': 'session-trace',
      'gen_ai.session.id': 'session-1',
      'gen_ai.agent.type': 'openclaw',
      'agent.openclaw.hook': hook,
    }));
    await fs.writeFile(
      path.join(tmpDir, `openclaw-${date}.jsonl`),
      `${records.map(record => JSON.stringify(record)).join('\n')}\n`,
    );

    const input = new OpenClawPluginInput({
      stateStore: stateStore as never,
      logDir: tmpDir,
      pollIntervalMs: 60_000,
    });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));

    await input.start();
    await input.stop();

    expect(entries).toEqual([]);
  });

  it('uses before_agent_run as the single canonical turn input source', async () => {
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const prompt = [{ role: 'user', parts: [{ type: 'text', content: 'hello' }] }];
    const common = {
      'event.name': 'other',
      'user.id': 'user-1',
      'gen_ai.session.id': 'session-1',
      'gen_ai.turn.id': 'turn-1',
      'gen_ai.agent.type': 'openclaw',
    };
    const records = [
      {
        ...common,
        time_unix_nano: '1784188800000000000',
        'event.id': 'model-resolve',
        'agent.openclaw.hook': 'before_model_resolve',
        'gen_ai.input.messages_delta': prompt,
        'input.messages': prompt,
      },
      {
        ...common,
        time_unix_nano: '1784188800000000001',
        'event.id': 'agent-run',
        'agent.openclaw.hook': 'before_agent_run',
        'gen_ai.input.messages_delta': prompt,
        'gen_ai.system_instructions': [{ type: 'text', content: 'system prompt' }],
      },
    ];
    await fs.writeFile(
      path.join(tmpDir, `openclaw-${date}.jsonl`),
      `${records.map(record => JSON.stringify(record)).join('\n')}\n`,
    );

    const input = new OpenClawPluginInput({
      stateStore: stateStore as never,
      logDir: tmpDir,
      pollIntervalMs: 60_000,
    });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));

    await input.start();
    await input.stop();

    expect(entries).toHaveLength(1);
    expect(entries.some(entry => entry['agent.openclaw.hook'] === 'before_model_resolve')).toBe(false);
    const agentRun = entries.find(entry => entry['agent.openclaw.hook'] === 'before_agent_run');
    expect(agentRun?.['gen_ai.input.messages_delta']).toEqual(prompt);
    expect(agentRun?.['gen_ai.system_instructions']).toEqual([{ type: 'text', content: 'system prompt' }]);
  });

  it('tightens an existing log directory when the input starts', async () => {
    if (process.platform === 'win32') return;
    await fs.chmod(tmpDir, 0o755);

    const input = new OpenClawPluginInput({ stateStore: stateStore as never, logDir: tmpDir });
    await input.start();
    await input.stop();

    expect((await fs.stat(tmpDir)).mode & 0o777).toBe(0o700);
  });
});
