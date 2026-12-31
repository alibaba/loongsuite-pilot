import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { publishQoderWakeup } from '../../assets/hooks/qoder/hook-wakeup.mjs';
import { StateStore } from '../../src/checkpoints/state-store.js';
import { WorkspacePolicy } from '../../src/core/workspace-policy.js';
import type { InputRuntimeDelta } from '../../src/inputs/base/input-runtime-metrics.js';
import { QoderCnTraceInput } from '../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.js';
import { resolveQoderDesktopDbPath } from '../../src/inputs/qoder-trace/app-transcript-discovery.js';
import { QoderTraceInput } from '../../src/inputs/qoder-trace/qoder-trace-input.js';
import type { AgentActivityEntry } from '../../src/types/index.js';
import { loadDatabaseSync } from '../../src/utils/node-sqlite.js';
import * as sqlite from '../../src/utils/node-sqlite.js';

const testHome = vi.hoisted(() => ({ value: '' }));
vi.mock('node:os', async original => {
  const actual = await original<typeof os>();
  const homedir = () => testHome.value || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const Database = loadDatabaseSync();
const jsonl = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const epoch = Date.now() - 60_000;

function turn(requestSetId: string) {
  const timestamp = (delta: number) => new Date(epoch + delta).toISOString();
  return [
    { type: 'user', entrypoint: 'cli', requestSetId, timestamp: timestamp(0), message: { role: 'user', content: 'Read probe.txt' } },
    { type: 'assistant', timestamp: timestamp(100), message: {
      id: requestSetId + '-request', model: 'fixture-model', role: 'assistant',
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0 },
      content: [{ type: 'tool_use', id: requestSetId + '-tool', name: 'Read', input: { path: 'probe.txt' } }],
      stop_reason: 'tool_use',
    } },
    { type: 'user', timestamp: timestamp(200), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: requestSetId + '-tool', content: 'fixture text' },
    ] } },
    { type: 'assistant', timestamp: timestamp(300), message: {
      id: requestSetId + '-answer', model: 'fixture-model', role: 'assistant',
      usage: { input_tokens: 120, output_tokens: 8, cache_read_input_tokens: 100 },
      content: [{ type: 'text', text: 'fixture text' }], stop_reason: 'end_turn',
    } },
    { type: 'last-prompt' },
  ];
}

let root: string | undefined;
let input: QoderTraceInput | QoderCnTraceInput | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await input?.stop();
  input = undefined;
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = undefined;
  testHome.value = '';
  vi.unstubAllEnvs();
});

async function setup(edition: 'qoder' | 'qoder-cn') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-app-discovery-'));
  root = home;
  testHome.value = home;
  vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
  const dbPath = resolveQoderDesktopDbPath(edition);
  expect(dbPath.startsWith(home + path.sep)).toBe(true);
  const dataDir = path.join(home, 'pilot');
  const cwd = path.join(home, 'workspace');
  const projects = path.join(home, '.' + edition, 'projects');
  const stateFile = path.join(dataDir, 'input-state.json');
  const filename = (session: string, directory = cwd) => path.join(projects, directory.replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl');
  await fs.mkdir(path.dirname(dbPath), { recursive: true });
  await fs.mkdir(path.dirname(filename('')), { recursive: true });
  await fs.mkdir(dataDir);
  const open = () => new Database!(dbPath);
  const db = open();
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, cwd TEXT);
      CREATE TABLE chat_session_messages (session_id TEXT, message_id TEXT, turn_id TEXT, role TEXT, message_stream TEXT,
        payload_json TEXT, PRIMARY KEY(session_id, message_id));`);
  } finally { db.close(); }
  const entries: AgentActivityEntry[] = [];
  const primary: InputRuntimeDelta[] = [];
  const errors: unknown[] = [];
  const start = async (policy = new WorkspacePolicy()) => {
    await input?.stop();
    const stateStore = new StateStore(stateFile);
    await stateStore.load();
    const Input = edition === 'qoder' ? QoderTraceInput : QoderCnTraceInput;
    const collector = new Input({ dataDir, stateStore, logDir: path.join(dataDir, 'history'), pollIntervalMs: 60_000 });
    collector.setWorkspacePolicy(policy);
    collector.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
    collector.on('input-runtime-delta', delta => { if (delta.sourceKind === 'primary') primary.push(delta); });
    collector.on('collect-error', error => errors.push(error));
    input = collector;
    await collector.start();
    await (collector as unknown as { cyclePromise: Promise<void> | null }).cyclePromise;
  };
  const collect = async () => {
    await (input as unknown as { runCycle(): Promise<void> }).runCycle();
    expect(errors).toEqual([]);
  };
  const prompt = (session: string, request: string, options: { directory?: string; stream?: string } = {}) => {
    const db = open();
    try {
      db.prepare('INSERT OR IGNORE INTO chat_sessions VALUES (?, ?)').run(session, options.directory ?? cwd);
      db.prepare('INSERT INTO chat_session_messages VALUES (?, ?, ?, ?, ?, ?)')
        .run(session, request + '-message', request, 'user', options.stream ?? null, 'sqlite-only-content');
    } finally { db.close(); }
  };
  const wake = (session: string, request: string | undefined,
    event: 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Stop', product = 'app') => {
    expect(publishQoderWakeup({ session_id: session, transcript_path: filename(session), cwd, hook_event_name: event,
      request_set_id: request, parent_business_info: { product } }, { dataDir, agentId: edition })).toBe(true);
  };
  const responses = () => entries.filter(row => row['event.name'] === 'llm.response');
  const otherRows = (count: number) => {
    const db = open();
    try {
      const insert = db.prepare("INSERT INTO chat_session_messages VALUES ('other', ?, NULL, 'assistant', NULL, NULL)");
      for (let i = 0; i < count; i++) insert.run('other-' + i);
    } finally { db.close(); }
  };
  return { start, collect, prompt, wake, filename, entries, responses, cwd, otherRows, dataDir, primary, open };
}

it.skipIf(!Database)('drains a CN turn whose Hook notifications filled the queue before the first poll', async () => {
  const { start, collect, prompt, filename, responses, entries, wake } = await setup('qoder-cn');
  await start();
  const file = filename('tools');
  const [user, , , answer, last] = turn('busy');
  prompt('tools', 'busy');
  wake('tools', 'busy', 'UserPromptSubmit');
  await fs.writeFile(file, jsonl([user]));
  // Submit + 63 pairs + Stop fill the 128 slots before discovery runs.
  for (let i = 0; i < 63; i++) {
    const [, call, result] = turn('call-' + i);
    await fs.appendFile(file, jsonl([call]));
    wake('tools', 'busy', 'PreToolUse');
    await fs.appendFile(file, jsonl([result]));
    wake('tools', 'busy', 'PostToolUse');
  }
  await fs.appendFile(file, jsonl([answer, last]));
  wake('tools', 'busy', 'Stop');
  await collect();
  await start();
  await collect();
  expect(responses()).toHaveLength(64);
  expect(entries.filter(row => row['event.name'] === 'tool.result')).toHaveLength(63);
  wake('tools', 'next', 'UserPromptSubmit');
});

describe.skipIf(!Database).each(['qoder', 'qoder-cn'] as const)('%s App transcript discovery', edition => {
  it('skips a quiet DB, detects a WAL append and keeps checking a missing transcript', async () => {
    const { start, collect, open, prompt, filename, responses } = await setup(edition);
    const writer = open();
    try {
      await start();
      await collect();
      const query = vi.spyOn(sqlite, 'queryReadonly');
      await collect();
      await collect();
      expect(query).not.toHaveBeenCalled();
      prompt('late', 'new');
      await collect();
      expect(query).toHaveBeenCalled();
      expect(responses()).toEqual([]);
      await collect();
      await fs.writeFile(filename('late'), jsonl(turn('new')));
      await collect();
      await collect();
      expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['new-request', 'new-answer']);
    } finally { writer.close(); }
  });

  it('starts at the matching new prompt and follows the native tail across a restart', async () => {
    const { start, collect, prompt, wake, filename, entries, responses } = await setup(edition);
    const file = filename('resumed');
    prompt('resumed', 'old');
    await fs.writeFile(file, jsonl(turn('old')));
    await start();
    await collect();
    expect(entries).toHaveLength(0);

    prompt('resumed', 'new');
    await collect();
    expect(entries).toHaveLength(0);
    await fs.appendFile(file, jsonl(turn('new').slice(0, 2)));
    await collect();
    expect(entries).toHaveLength(0);
    await start();
    await fs.appendFile(file, jsonl(turn('new').slice(2)));
    await collect();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['new-request', 'new-answer']);
    expect(responses().map(row => [row['gen_ai.usage.input_tokens'], row['gen_ai.usage.output_tokens'],
      row['gen_ai.usage.cache_read.input_tokens']])).toEqual([[100, 10, 0], [120, 8, 100]]);
    expect(entries.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(entries.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
    expect(new Set(entries.map(row => row['gen_ai.agent.type']))).toEqual(new Set([edition === 'qoder' ? 'qoder-app' : edition]));
    expect(JSON.stringify(entries)).not.toContain('sqlite-only-content');

    prompt('resumed', 'hooked');
    await fs.appendFile(file, jsonl(turn('hooked')));
    wake('resumed', 'hooked', 'Stop');
    await collect();
    await start();
    await collect();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['new-request', 'new-answer', 'hooked-request', 'hooked-answer']);
    expect(new Set(entries.map(row => row['event.id'])).size).toBe(entries.length);
  });

  it.each(['first', 'second'])('keeps both queued turns when only the %s has a Stop Hook', async hooked => {
    const { start, collect, prompt, wake, filename, responses } = await setup(edition);
    const file = filename('queued');
    await start();
    await fs.writeFile(file, jsonl([...turn('history'), ...turn('first')]));
    if (hooked === 'first') wake('queued', 'first', 'Stop');
    else prompt('queued', 'first');
    await fs.appendFile(file, jsonl(turn('second')));
    prompt('queued', 'second');
    if (hooked === 'second') wake('queued', 'second', 'Stop');
    await collect();
    await start();
    expect(responses().map(row => row['gen_ai.response.id']))
      .toEqual(['first-request', 'first-answer', 'second-request', 'second-answer']);
  });

  it('waits for the earlier App turn across a page and restart without delaying unrelated Hooks', async () => {
    const { start, collect, prompt, wake, filename, responses, otherRows } = await setup(edition);
    await start();
    otherRows(32);
    await fs.writeFile(filename('queued'), jsonl([...turn('history'), ...turn('first'), ...turn('second')]));
    prompt('queued', 'first');
    prompt('queued', 'second');
    wake('queued', 'second', 'Stop');
    await fs.writeFile(filename('other-hook'), jsonl(turn('independent')));
    wake('other-hook', 'independent', 'Stop');
    await collect();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['independent-request', 'independent-answer']);
    await start();
    await collect();
    await start();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual([
      'independent-request', 'independent-answer', 'first-request', 'first-answer', 'second-request', 'second-answer',
    ]);
  });

  it('matches a delayed Stop and a later App prompt at the same file size', async () => {
    const { start, collect, prompt, wake, filename, responses } = await setup(edition);
    await start();
    await fs.writeFile(filename('delayed'), jsonl([...turn('history'), ...turn('first'), ...turn('second')]));
    wake('delayed', 'first', 'Stop');
    prompt('delayed', 'second');
    await collect();
    await start();
    await collect();
    expect(responses().map(row => row['gen_ai.response.id']))
      .toEqual(['first-request', 'first-answer', 'second-request', 'second-answer']);
    expect(new Set(responses().map(row => row['gen_ai.agent.type']))).toEqual(new Set([edition === 'qoder' ? 'qoder-app' : edition]));
  });

  it('uses the next page for product identity without overriding a native CLI turn', async () => {
    const { start, collect, prompt, filename, responses, otherRows } = await setup(edition);
    await start();
    const cli = turn('cli');
    Object.assign(cli[0], { businessIdentity: { product: 'cli' } });
    await fs.writeFile(filename('mixed'), jsonl([...turn('first'), ...turn('second'), ...cli]));
    prompt('mixed', 'first');
    otherRows(31);
    prompt('mixed', 'second');
    await collect();
    await start();
    await collect();
    const app = edition === 'qoder' ? 'qoder-app' : edition;
    const terminal = edition === 'qoder' ? 'qoder-cli' : edition;
    expect(responses().map(row => row['gen_ai.agent.type'])).toEqual([app, app, app, app, terminal, terminal]);
  });

  it.each(['early', 'late'])('reclaims %s App notices at one EOF while protecting pre-submit Hooks', async timing => {
    const { start, collect, prompt, filename, responses, wake, dataDir } = await setup(edition);
    await start();
    const ids = Array.from({ length: 128 }, (_, i) => 'turn-' + i);
    const file = filename('burst');
    await fs.writeFile(file, jsonl(turn(ids[0])));
    if (timing === 'late') wake('burst', ids[0], 'Stop');
    await fs.appendFile(file, jsonl(ids.slice(1).flatMap(turn)));
    if (timing === 'late') {
      for (let i = 0; i < 5; i++) await collect();
      expect(responses()).toHaveLength(256);
      await start();
    }
    for (const id of ids) prompt('burst', id);
    for (let i = 0; i < 6; i++) await collect();
    await start();
    expect(responses()).toHaveLength(256);
    const sources = path.join(dataDir, 'state', 'qoder-transcripts', edition, 'sources');
    const [source] = await fs.readdir(sources);
    const notices = async () => (await fs.readdir(path.join(sources, source, 'events'))).filter(name => name.endsWith('.json'));
    expect(await notices()).toHaveLength(0);
    wake('burst', 'next', 'UserPromptSubmit');
    await collect();
    await start();
    expect(await notices()).toHaveLength(1);
    await fs.appendFile(file, jsonl(turn('next')));
    await collect();
    expect(responses()).toHaveLength(258);
    expect(responses().at(-1)?.['gen_ai.agent.type']).toBe(edition === 'qoder' ? 'qoder-app' : edition);
  });

  it.each(['pending', 'reversed', 'locked', 'pending-locked'])('does not skip earlier native prompts when App rows are %s', async scenario => {
    const { start, collect, prompt, filename, responses, wake, otherRows, open } = await setup(edition);
    await start();
    if (scenario === 'pending') {
      for (let i = 0; i < 16; i++) prompt('missing-' + i, 'not-yet-written');
    }
    if (scenario === 'locked') otherRows(32);
    if (scenario === 'reversed') {
      prompt('queue', 'second');
      otherRows(31);
    }
    prompt('queue', 'first');
    if (scenario !== 'reversed') prompt('queue', 'second');
    if (scenario === 'pending' || scenario === 'pending-locked') await collect();
    await fs.writeFile(filename('queue'), jsonl([...turn('history'), ...turn('first'), ...turn('second')]));
    wake('queue', 'second', 'Stop');
    if (scenario !== 'pending-locked') await collect();
    if (scenario === 'locked' || scenario === 'pending-locked') {
      expect(responses()).toHaveLength(0);
      const db = open();
      try {
        db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
        await fs.writeFile(filename('other-hook'), jsonl(turn('independent')));
        wake('other-hook', 'independent', 'Stop', 'cli');
        await collect();
        await start();
        expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['independent-request', 'independent-answer']);
        expect(responses()[0]['gen_ai.agent.type']).toBe(edition === 'qoder' ? 'qoder-cli' : edition);
      } finally { db.close(); }
    }
    await start();
    await collect();
    await start();
    expect(responses().filter(row => row['gen_ai.session.id'] === 'queue').map(row => row['gen_ai.response.id']))
      .toEqual(['first-request', 'first-answer', 'second-request', 'second-answer']);
  });

  it('drains a full App queue when the first native prompt is the last database row', async () => {
    const { start, collect, prompt, wake, filename, responses, dataDir } = await setup(edition);
    await start();
    const ids = Array.from({ length: 129 }, (_, i) => 'turn-' + i);
    const file = filename('reverse');
    await fs.writeFile(file, jsonl([...turn('history'), ...ids.flatMap(turn)]));
    for (const id of [...ids.slice(1), ids[0]]) prompt('reverse', id);
    for (let i = 0; i < 4; i++) await collect();
    const sources = path.join(dataDir, 'state', 'qoder-transcripts', edition, 'sources');
    const [source] = await fs.readdir(sources);
    const notices = async () => (await fs.readdir(path.join(sources, source, 'events'))).filter(name => name.endsWith('.json'));
    expect(await notices()).toHaveLength(128);
    expect(responses()).toHaveLength(0);
    await collect();
    await start();
    for (let i = 0; i < 7; i++) await collect();
    await start();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(ids.flatMap(id => [id + '-request', id + '-answer']));
    expect(new Set(responses().map(row => row['gen_ai.agent.type']))).toEqual(new Set([edition === 'qoder' ? 'qoder-app' : edition]));
    expect(await notices()).toHaveLength(0);
    wake('reverse', 'next', 'UserPromptSubmit');
    await fs.appendFile(file, jsonl(turn('next')));
    await collect();
    expect(responses()).toHaveLength(260);
  });

  it('retains desktop ownership past the retry page when the native file arrives late', async () => {
    const { start, collect, prompt, filename, responses } = await setup(edition);
    await start();
    const ids = Array.from({ length: 17 }, (_, i) => 'delayed-' + i);
    for (const id of ids) prompt('pending', id);
    await collect();
    await fs.writeFile(filename('pending'), jsonl([...ids.slice(0, 16).flatMap(turn), ...turn('cli'), ...turn(ids[16])]));
    await collect();
    expect(responses().at(-1)?.['gen_ai.response.id']).toBe('cli-answer');
    await start();
    await collect();
    expect(responses()).toHaveLength(36);
    for (const row of responses()) {
      const international = String(row['gen_ai.response.id']).startsWith('cli-') ? 'qoder-cli' : 'qoder-app';
      expect(row['gen_ai.agent.type']).toBe(edition === 'qoder' ? international : edition);
    }
  });

  it('never reuses completion evidence across native file versions at the same size', async () => {
    const { start, collect, prompt, filename, responses, wake, dataDir } = await setup(edition);
    await start();
    const file = filename('updated');
    await fs.writeFile(file, jsonl(turn('previous')));
    wake('updated', 'previous', 'Stop');
    await collect();
    await start();
    const time = new Date(Date.now() - 30_000);
    await fs.utimes(file, time, time);
    prompt('updated', 'previous');
    prompt('updated', 'unmatched');
    await collect();
    await start();
    const sources = path.join(dataDir, 'state', 'qoder-transcripts', edition, 'sources');
    const [source] = await fs.readdir(sources);
    const notices = await fs.readdir(path.join(sources, source, 'events'));
    expect(notices.filter(name => name.endsWith('.json'))).toHaveLength(2);
    expect(responses()).toHaveLength(2);
  });

  it('counts a deferred prompt once in committed input metrics even after restart', async () => {
    const { start, collect, prompt, filename, otherRows, primary } = await setup(edition);
    await start();
    const body = jsonl([...turn('first'), ...turn('second')]);
    await fs.writeFile(filename('metrics'), body);
    prompt('metrics', 'first');
    otherRows(31);
    prompt('metrics', 'second');
    await collect();
    await start();
    await collect();
    expect(primary.reduce((sum, delta) => sum + delta.rawInRecords, 0)).toBe(10);
    expect(primary.reduce((sum, delta) => sum + delta.parseSuccessRecords, 0)).toBe(10);
    expect(primary.reduce((sum, delta) => sum + delta.rawInBytes, 0)).toBe(Buffer.byteLength(body));
  });

  it('lets an unrelated CLI turn proceed while a desktop turn awaits the next page', async () => {
    const { start, collect, prompt, filename, responses, otherRows } = await setup(edition);
    await start();
    await fs.writeFile(filename('mixed'), jsonl([...turn('first'), ...turn('cli'), ...turn('last')]));
    prompt('mixed', 'first');
    otherRows(31);
    prompt('mixed', 'last');
    await collect();
    expect(responses().map(row => row['gen_ai.response.id']))
      .toEqual(['first-request', 'first-answer', 'cli-request', 'cli-answer']);
    await start();
    expect(responses()).toHaveLength(6);
    if (edition === 'qoder') {
      expect(responses().map(row => row['gen_ai.agent.type']))
        .toEqual(['qoder-app', 'qoder-app', 'qoder-cli', 'qoder-cli', 'qoder-app', 'qoder-app']);
    }
  });

  it.each(['owned', undefined])('recovers a closed turn after a restart with a late App row and Hook request ID %s', async id => {
    const { start, collect, prompt, wake, filename, responses } = await setup(edition);
    await start();
    await fs.writeFile(filename('late-hook'), jsonl([...turn('history'), ...turn('owned')]));
    wake('late-hook', id, 'UserPromptSubmit');
    await collect();
    expect(responses()).toHaveLength(0);
    prompt('late-hook', 'owned');
    await start();
    await collect();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['owned-request', 'owned-answer']);
  });

  it('retries a late transcript while applying workspace and stream filters', async () => {
    const { start, collect, prompt, filename, responses, cwd } = await setup(edition);
    const excluded = path.join(cwd, 'excluded');
    const policy = new WorkspacePolicy([excluded]);
    await start(policy);
    prompt('late', 'late');
    prompt('voice', 'voice', { stream: 'voice' });
    prompt('excluded', 'excluded', { directory: excluded });
    prompt('ready', 'ready');
    await fs.writeFile(filename('voice'), jsonl(turn('voice')));
    await fs.mkdir(path.dirname(filename('excluded', excluded)), { recursive: true });
    await fs.writeFile(filename('excluded', excluded), jsonl(turn('excluded')));
    await fs.writeFile(filename('ready'), jsonl([...turn('earlier'), ...turn('ready')]));
    await collect();
    expect(responses().map(row => row['gen_ai.response.id'])).toEqual(['ready-request', 'ready-answer']);
    await start(policy);
    await fs.writeFile(filename('late'), jsonl(turn('late')));
    await collect();
    expect(responses().map(row => row['gen_ai.response.id']))
      .toEqual(['ready-request', 'ready-answer', 'late-request', 'late-answer']);
  });
});
