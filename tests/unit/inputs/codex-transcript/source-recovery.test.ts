import { CodexTurnJournal } from '../../../../src/flushers/codex-turn-journal.js';
import { InputManager } from '../../../../src/core/input-manager.js';
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { CodexTranscriptInput } from '../../../../src/inputs/codex-transcript/codex-transcript-input.js';
import { InputRuntimeAccumulator } from '../../../../src/inputs/base/input-runtime-metrics.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import type { CodexTranscriptCheckpoint } from '../../../../src/inputs/codex-transcript/codex-transcript-types.js';

// Keep real filesystem operations while counting rollout stat calls in the scheduler tests.
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>() }));

const roots: string[] = [];
const inputs: CodexTranscriptInput[] = [];
afterEach(async () => {
  for (const input of inputs.splice(0)) await (input as any).onStop();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function row(type: string, payload: Record<string, unknown>, seconds = 0): string {
  return JSON.stringify({ timestamp: new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000).toISOString(), type, payload }) + '\n';
}
const meta = () => row('session_meta', { id: 'session', model_provider: 'openai' });
const diagnostic = () => row('event_msg', { type: 'unknown_fixture', padding: 'x'.repeat(64 * 1024) });
function completed(turn: string, header = true): string {
  return (header ? meta() : '')
    + row('turn_context', { turn_id: turn, model: 'synthetic-model' }, 1)
    + row('event_msg', { type: 'task_started', turn_id: turn }, 2)
    + row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }, 3)
    + row('event_msg', { type: 'agent_message', message: 'answer', phase: 'final' }, 4)
    + row('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: 'answer' }, 5);
}
async function fixture(root?: string, store?: StateStore) {
  if (!root) { root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-source-recovery-')); roots.push(root); }
  const sessions = path.join(root, 'sessions'); await fs.mkdir(sessions, { recursive: true });
  const state = store ?? new StateStore(path.join(root, 'state.json'));
  const input = new CodexTranscriptInput({ stateStore: state, sessionDir: sessions,
    wakeupDir: path.join(root, 'wakeups'), spanContextDir: path.join(root, 'contexts') });
  inputs.push(input);
  const entries: AgentActivityEntry[] = [];
  input.on('entries', batch => entries.push(...batch));
  return { root, state, input, probe: input as any, entries, file: path.join(sessions, 'rollout-session.jsonl') };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const key = (f: Fixture) => `codex-transcript:${f.file}`;
function checkpoint(f: Fixture): CodexTranscriptCheckpoint {
  return f.state.get(key(f)).extra!.codexTranscript as CodexTranscriptCheckpoint;
}
async function measure(f: Fixture, action: () => Promise<unknown>) {
  const runtime = new InputRuntimeAccumulator(); f.probe.activeRuntimeAccumulator = runtime;
  try { await action(); } finally { f.probe.activeRuntimeAccumulator = null; }
  return runtime.finish(0);
}
async function processFile(f: Fixture) { return measure(f, () => f.probe.processFile(f.file)); }
const responses = (f: Fixture, turn: string) => f.entries.filter(e => e['event.name'] === 'llm.response'
  && e['agent.codex.transcript_turn_id'] === turn);

async function parkedTurn(f: Fixture, id: string, instructions = 'retained instructions') {
  const file = path.join(path.dirname(f.file), 'rollout-' + id + '.jsonl');
  const header = row('session_meta', { id, base_instructions: { text: instructions },
    dynamic_tools: [{ name: 'example', description: 'test' }] });
  const turn = completed(id, false);
  const prefix = turn.split('\n').slice(0, 3).join('\n') + '\n';
  await fs.writeFile(file, header + prefix);
  const old = new Date(Date.now() - 40 * 86400_000);
  await fs.utimes(file, old, old);
  const stat = await fs.stat(file);
  f.state.update('codex-transcript:' + file, { extra: { codexTranscript: {
    inode: stat.ino, scanOffset: stat.size, ownerSessionMetaOffset: 0,
    activeTurn: { turnId: id, startOffset: Buffer.byteLength(header), startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
    pendingTerminal: null, pendingFusion: null, pendingSubagent: null,
  } } });
  return { file, tail: turn.slice(prefix.length) };
}

async function closedHistory(f: Fixture, count: number) {
  const files: string[] = [];
  const old = new Date(Date.now() - 86400_000);
  for (let i = 0; i < count; i++) {
    const id = '00000000-0000-0000-0000-' + String(i).padStart(12, '0');
    const file = path.join(path.dirname(f.file), 'rollout-' + id + '.jsonl');
    await fs.writeFile(file, row('session_meta', { id, base_instructions: { text: 'owner-' + i } }));
    await fs.utimes(file, old, old);
    const stat = await fs.stat(file);
    f.state.update('codex-transcript:' + file, { extra: { codexTranscript: {
      inode: stat.ino, scanOffset: stat.size, ownerSessionMetaOffset: 0,
      activeTurn: null, pendingTerminal: null, pendingFusion: null, pendingSubagent: null,
    } } });
    files.push(file);
  }
  return files;
}

it.each(['files', 'bytes'])('checks only scheduled closed files and still polls open turns at the %s limit', async limit => {
  const f = await fixture();
  const files = await closedHistory(f, 7);
  const open = await parkedTurn(f, 'session');
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({
    files: limit === 'files' ? 1 : 8, bytes: limit === 'bytes' ? 1024 * 1024 : 8 * 1024 * 1024, ms: 1000, cache: false,
  });
  f.probe.maintainRollouts = vi.fn(async () => {});
  await f.probe.onStart();
  await f.probe.collect();
  const stat = vi.spyOn(fs, 'stat');
  const check = async (i: number) => {
    stat.mockClear();
    await f.probe.collect();
    const paths = stat.mock.calls.map(([file]) => String(file));
    expect(paths.filter(file => files.includes(file))).toEqual([files[i], files[i]]);
    expect(paths).toContain(open.file);
    expect(f.probe.transcriptMetaByPath.has(files[i])).toBe(true);
  };
  await check(2);
  await fs.appendFile(open.file, open.tail);
  await check(3);
  expect(responses(f, 'session')).toHaveLength(1);
  await check(4);
  await check(5);
  expect(f.probe.maintainRollouts).not.toHaveBeenCalled();
  await check(6);
  expect(f.probe.maintainRollouts).toHaveBeenCalledTimes(1);
  expect(responses(f, 'session')).toHaveLength(1);
  expect((await measure(f, () => f.probe.collect())).rawReadBytes).toBe(0);
});

it.each(['marker', 'overflow', 'poll'])('collects a deferred closed file once on %s before prefetch catches up', async wake => {
  const f = await fixture();
  const files = await closedHistory(f, 8);
  const last = files[7];
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({ files: 1, bytes: 1024 * 1024, ms: 1000, cache: false });
  await f.probe.onStart();
  await f.probe.collect();
  expect(f.probe.transcriptMetaByPath.has(last)).toBe(false);
  await fs.appendFile(last, completed('resumed', false));
  if (wake === 'marker') f.probe.dirtyWakeupMarkers.add('00000000-0000-0000-0000-000000000007.json');
  if (wake === 'overflow') f.probe.wakeupDiscoveryPending = true;
  if (wake === 'poll') f.probe.lastHistoricalRolloutStatAt = Date.now() - 30_000;
  await f.probe.collect();
  expect(responses(f, 'resumed')).toHaveLength(1);
  expect(f.entries.find(e => e['event.name'] === 'llm.request')?.['gen_ai.system_instructions'])
    .toEqual([{ type: 'text', content: 'owner-7' }]);
  expect(f.state.get('codex-transcript:' + last).extra?.codexTranscript).toMatchObject({
    scanOffset: (await fs.stat(last)).size, activeTurn: null,
  });
  f.probe.lastHistoricalRolloutStatAt = 0;
  await f.probe.collect();
  expect(responses(f, 'resumed')).toHaveLength(1);
});

it.each([
  ['spawn_agent', 1], ['send_input', 1], ['spawn_agent', 2],
] as const)('links a deferred child appended after discovery to its pending %s at depth %i', async (action, depth) => {
  const seed = await fixture();
  const parent = 'parent';
  const child = 'child';
  const dir = path.dirname(seed.file);
  const pf = path.join(dir, 'rollout-parent.jsonl');
  const cf = path.join(dir, 'rollout-child.jsonl');
  const start = (id: string, at: number) => row('turn_context', { turn_id: id, model: 'synthetic-model' }, at)
    + row('event_msg', { type: 'task_started', turn_id: id }, at + 1);
  const end = (id: string, at: number) => row('event_msg', { type: 'agent_message', message: 'done', phase: 'final' }, at)
    + row('event_msg', { type: 'task_complete', turn_id: id, last_agent_message: 'done' }, at + 1);
  const spawn = (parentId: string, level: number) => ({
    session_id: parentId, thread_source: 'subagent',
    source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: level } } },
  });
  await fs.writeFile(pf, row('session_meta', { id: parent, ...(depth === 2 ? spawn('root', 1) : {}) }) + start('p', 1));
  await fs.writeFile(cf, row('session_meta', { id: child, ...spawn(parent, depth) }, 8) + start('c', 9));
  // Use the current reader to persist a real, open subagent checkpoint.
  const wake = path.join(seed.root, 'wakeups');
  await fs.mkdir(wake, { recursive: true });
  const seedChild = async (id: string, turn: string, file: string) => {
    const marker = path.join(wake, id + '.json');
    await fs.writeFile(marker, JSON.stringify({
      session_id: id, initial_turn_id: turn, turn_id: turn, transcript_path: file, hook_event: 'subagent-start',
    }));
    await seed.probe.processFile(file);
    await seed.probe.processFile(file);
    await fs.unlink(marker);
  };
  if (depth === 2) await seedChild(parent, 'p', pf);
  else await seed.probe.processFile(pf);
  await seedChild(child, 'c', cf);
  expect(seed.state.get('codex-transcript:' + cf).extra?.codexTranscript).toMatchObject({ activeTurn: { turnId: 'c' } });
  const old = new Date(Date.now() - 86_400_000);
  await fs.utimes(cf, old, old);
  await closedHistory(seed, 3);
  await seed.state.save();
  await seed.probe.onStop();
  await fs.appendFile(pf, row('event_msg', { type: 'user_message', message: 'delegate' }, 3)
    + row('response_item', { type: 'function_call', name: action, call_id: 'dispatch',
      arguments: JSON.stringify({ id: child, message: 'work' }) }, 4)
    + row('response_item', { type: 'function_call_output', call_id: 'dispatch', output: JSON.stringify({ agent_id: child }) }, 5)
    + end('p', 6));
  const store = new StateStore(path.join(seed.root, 'state.json'));
  await store.load();
  const f = await fixture(seed.root, store);
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({ files: 1, bytes: 1024 * 1024, ms: 1000, cache: false });
  await f.probe.onStart();
  const discover = f.probe.indexDiscoveredTranscriptOwners.bind(f.probe);
  vi.spyOn(f.probe, 'indexDiscoveredTranscriptOwners').mockImplementationOnce(async (...args) => {
    await discover(...args);
    expect(f.probe.transcriptMetaByPath.has(cf)).toBe(false);
    await fs.appendFile(cf, row('response_item', { type: 'agent_message', author: '/root', recipient: '/root/child',
      content: [{ type: 'input_text', text: 'work' }], internal_chat_message_metadata_passthrough: { turn_id: 'c' } }, 11)
      + end('c', 12));
  });
  await f.probe.collect();
  const invoke = f.entries.find(e => e['event.name'] === 'gen_ai.agent.invoke')!;
  expect(invoke['gen_ai.agent.invocation.id']).toBeTruthy();
  const children = f.entries.filter(e => e['gen_ai.session.id'] === child);
  expect(children.some(e => e['gen_ai.turn.end'])).toBe(true);
  for (const e of children) expect(e).toMatchObject({
    trace_id: invoke.trace_id, 'agent.codex.parent_span_id': invoke.span_id,
    'gen_ai.agent.parent.invocation.id': invoke['gen_ai.agent.invocation.id'],
  });
  expect(store.get('codex-transcript:' + cf).extra?.codexTranscript).toMatchObject({
    scanOffset: (await fs.stat(cf)).size, activeTurn: null,
  });
  const total = f.entries.length;
  await f.probe.collect();
  expect(f.entries).toHaveLength(total);
});

it('keeps open turns at EOF without reading uncached headers again and resumes once across restarts', async () => {
  const f = await fixture();
  const { tail } = await parkedTurn(f, 'session', 'a'.repeat(70000));
  f.probe.transcriptMetaCacheMaxEntries = 0;
  await f.probe.onStart();
  const initial = structuredClone(checkpoint(f));
  for (let i = 0; i < 3; i++) {
    f.probe.lastHistoricalRolloutStatAt = 0;
    expect((await measure(f, () => f.probe.collect())).rawReadBytes).toBe(0);
    expect(f.probe.transcriptMetaByPath.get(f.file).baseInstructions).toBeUndefined();
    expect(checkpoint(f)).toEqual(initial);
  }
  await f.state.save();
  await f.probe.onStop();
  const restored = new StateStore(path.join(f.root, 'state.json'));
  await restored.load();
  const g = await fixture(f.root, restored);
  g.probe.transcriptMetaCacheMaxBytes = 1;
  await g.probe.onStart();
  await g.probe.collect();
  // No Hook, and no 30-second closed-file sweep. The next poll must see a late terminal.
  await fs.appendFile(g.file, tail);
  await g.probe.collect();
  expect(responses(g, 'session')).toHaveLength(1);
  expect(g.entries.find(e => e['event.name'] === 'llm.request')).toMatchObject({
    'gen_ai.system_instructions': [{ type: 'text', content: 'a'.repeat(70000) }],
    'gen_ai.tool.definitions': [{ name: 'example', description: 'test' }],
  });
  expect(checkpoint(g).activeTurn).toBeNull();
  expect(checkpoint(g).scanOffset).toBe((await fs.stat(g.file)).size);
  await g.state.save();
  await g.probe.onStop();
  const again = new StateStore(path.join(f.root, 'state.json'));
  await again.load();
  const h = await fixture(f.root, again);
  await h.probe.onStart();
  await h.probe.collect();
  expect(h.entries).toHaveLength(0);
});

it('rotates cold owner work even past a bad header and admits live files while exhausted', async () => {
  const f = await fixture();
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({ files: 1, bytes: 1024 * 1024, ms: 1000, cache: true });
  const bad = await parkedTurn(f, 'a');
  const original = await fs.readFile(bad.file);
  original[0] = 33;
  await fs.writeFile(bad.file, original);
  const old = new Date(Date.now() - 86400_000);
  await fs.utimes(bad.file, old, old);
  await parkedTurn(f, 'b');
  await parkedTurn(f, 'c');
  const late = await parkedTurn(f, 'd');
  // Backdate the directory before startup caches its listing. Creating 'new'
  // must change its mtime even if both writes land in the same filesystem tick.
  await fs.utimes(path.dirname(f.file), old, old);
  const first = await measure(f, () => f.probe.onStart());
  expect(first.rawReadCalls).toBe(1);
  await fs.writeFile(f.file, completed('new'));
  const discover = f.probe.indexDiscoveredTranscriptOwners.bind(f.probe);
  vi.spyOn(f.probe, 'indexDiscoveredTranscriptOwners').mockImplementationOnce(async (...args) => {
    await discover(...args);
    await fs.appendFile(late.file, late.tail);
  });
  await f.probe.collect();
  expect(responses(f, 'new')).toHaveLength(1);
  expect(responses(f, 'd')).toHaveLength(1);
  for (let i = 0; i < 4; i++) await f.probe.collect();
  for (const id of ['b', 'c']) expect(f.probe.transcriptPathByThreadId.has(id)).toBe(true);
  expect(responses(f, 'new')).toHaveLength(1);
  expect(responses(f, 'd')).toHaveLength(1);
});

it.each(['time', 'bytes'])('stops cold header prefetch at its %s budget and resumes on the next pass', async kind => {
  const f = await fixture();
  const text = 'a'.repeat(71000);
  await parkedTurn(f, 'a', text);
  await parkedTurn(f, 'b', text);
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({
    files: 5, bytes: kind === 'bytes' ? 1024 * 1024 : 8 * 1024 * 1024,
    ms: kind === 'time' ? 0.000001 : 1000, cache: false,
  });
  const first = await measure(f, () => f.probe.onStart());
  expect(first.rawReadBytes).toBeGreaterThan(70000);
  expect(first.rawReadBytes).toBeLessThan(80000);
  expect(f.probe.transcriptPathByThreadId.has('b')).toBe(false);
  const second = await measure(f, () => f.probe.collect());
  expect(second.rawReadBytes).toEqual(first.rawReadBytes);
  expect(f.probe.transcriptPathByThreadId.has('b')).toBe(true);
  expect((await measure(f, () => f.probe.collect())).rawReadBytes).toBe(0);
});

it('keeps parent linkage and full live context without populating the cold cache under pressure', async () => {
  const f = await fixture();
  await parkedTurn(f, 'a');
  const parent = await parkedTurn(f, 'session');
  const cp = checkpoint(f);
  cp.activeTurn!.subagentSpawns = [{
    parentTraceId: 'trace', parentToolCallId: 'call', childThreadId: 'child', spawnedAtMs: 1,
  }];
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  vi.spyOn(process.memoryUsage, 'rss').mockReturnValue(1024 * 1024 * 1024);
  await f.probe.onStart();
  await f.probe.collect();
  expect(f.probe.transcriptMetaCacheByPath.has(path.join(path.dirname(f.file), 'rollout-a.jsonl'))).toBe(false);
  expect(f.input.getSubagentLinkSnapshot().detectedSpawns).toBe(1);
  expect(f.probe.subagentLinker.getDelegationsForParent('session')[0]?.childThreadId).toBe('child');
  await fs.appendFile(parent.file, parent.tail);
  await f.probe.collect();
  expect(responses(f, 'session')).toHaveLength(1);
  expect(f.entries.find(e => e['event.name'] === 'llm.request')?.['gen_ai.system_instructions'])
    .toEqual([{ type: 'text', content: 'retained instructions' }]);
});

it('routes a wakeup to a deferred rollout and leaves orphan maintenance pending until discovery catches up', async () => {
  const f = await fixture();
  vi.spyOn(f.probe, 'coldOwnerLimits', 'get').mockReturnValue({ files: 1, bytes: 1024 * 1024, ms: 1000, cache: false });
  f.probe.maintainRollouts = vi.fn(async () => {});
  await parkedTurn(f, 'a');
  await parkedTurn(f, 'b');
  const id = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  const last = await parkedTurn(f, id);
  await f.probe.onStart();
  await f.probe.collect();
  expect(f.probe.maintainRollouts).not.toHaveBeenCalled();
  expect(f.probe.transcriptPathByThreadId.has(id)).toBe(false);
  await fs.appendFile(last.file, last.tail);
  f.probe.wakeupOnlyRequested = true;
  f.probe.dirtyWakeupMarkers.add(id + '.json');
  await f.probe.collect();
  expect(responses(f, id)).toHaveLength(1);
  await f.probe.collect();
  expect(f.probe.maintainRollouts).toHaveBeenCalledTimes(1);
  expect(responses(f, id)).toHaveLength(1);
});

it.each(['entries', 'bytes'])('reuses idle owners beyond the %s limit and restores full context on append', async limit => {
  const f = await fixture();
  if (limit === 'entries') f.probe.transcriptMetaCacheMaxEntries = 0;
  else f.probe.transcriptMetaCacheMaxBytes = 128;
  const instructions = 'synthetic instruction '.repeat(900);
  const tools = [{ name: 'synthetic_tool', description: 'example' }];
  const header = row('session_meta', {
    id: 'session', base_instructions: { text: instructions }, dynamic_tools: tools,
  });
  await fs.writeFile(f.file, header + diagnostic());
  const old = new Date(Date.now() - 86400_000);
  await fs.utimes(f.file, old, old);
  await f.probe.onStart();
  await f.probe.collect();
  expect(f.probe.transcriptMetaCacheByPath.size).toBe(0);
  for (let i = 0; i < 2; i++) {
    f.probe.lastHistoricalRolloutStatAt = 0;
    const delta = await measure(f, () => f.probe.collect());
    expect(delta.rawReadCalls).toBe(0);
    expect(delta.rawReadBytes).toBe(0);
    expect(f.probe.transcriptPathByThreadId.get('session')).toBe(f.file);
    const indexed = f.probe.transcriptMetaByPath.get(f.file);
    expect(indexed.baseInstructions).toBeUndefined();
    expect(indexed.toolDefinitions).toBeUndefined();
  }
  expect(f.entries).toHaveLength(0);
  await fs.appendFile(f.file, completed('late', false));
  f.probe.lastHistoricalRolloutStatAt = 0;
  await f.probe.collect();
  await f.probe.collect();
  expect(responses(f, 'late')).toHaveLength(1);
  expect(f.entries.find(e => e['event.name'] === 'llm.request')).toMatchObject({
    'gen_ai.system_instructions': [{ type: 'text', content: instructions }],
    'gen_ai.tool.definitions': tools,
  });
  expect(checkpoint(f).scanOffset).toBe((await fs.stat(f.file)).size);
});

it.each(['first', 'cached', 'uncached'])(
  'collects a turn appended after idle owner discovery before archival (%s)', async mode => {
    const f = await fixture();
    if (mode === 'uncached') f.probe.transcriptMetaCacheMaxEntries = 0;
    const header = row('session_meta', { id: 'session', base_instructions: { text: 'owner context' } });
    await fs.writeFile(f.file, header);
    const old = new Date(Date.now() - 86400_000);
    await fs.utimes(f.file, old, old);
    await f.probe.onStart();
    if (mode !== 'first') await f.probe.collect();

    // The writer resumes after discovery saw EOF. There is no later wakeup
    // or poll at this path once the completed rollout moves to the archive.
    const tail = completed('last', false);
    const discover = f.probe.indexDiscoveredTranscriptOwners.bind(f.probe);
    vi.spyOn(f.probe, 'indexDiscoveredTranscriptOwners').mockImplementationOnce(async (...args) => {
      await discover(...args);
      await fs.appendFile(f.file, tail);
    });
    f.probe.lastHistoricalRolloutStatAt = 0;
    await f.probe.collect();
    const archive = path.join(f.root, 'archived_sessions');
    await fs.mkdir(archive);
    await fs.rename(f.file, path.join(archive, path.basename(f.file)));
    expect(checkpoint(f).scanOffset).toBe(Buffer.byteLength(header + tail));
    await f.probe.collect();
    expect(responses(f, 'last')).toHaveLength(1);
    expect(f.entries.find(e => e['event.name'] === 'llm.request')?.['gen_ai.system_instructions'])
      .toEqual([{ type: 'text', content: 'owner context' }]);
  },
);

it('refreshes a same-size idle owner rewrite and re-registers the unchanged child', async () => {
  const f = await fixture();
  const child = (id: string) => row('session_meta', {
    id, source: { subagent: { thread_spawn: { parent_thread_id: 'parent', depth: 1 } } },
  });
  await fs.writeFile(f.file, child('child-a'));
  // Completed child, with fork bootstrap already resolved before restart.
  const stat = await fs.stat(f.file);
  f.state.update(key(f), { extra: { codexTranscript: {
    inode: stat.ino, scanOffset: stat.size, ownerSessionMetaOffset: 0,
    activeTurn: null, pendingTerminal: null, pendingFusion: null, pendingSubagent: null,
  } } });
  await f.probe.onStart();
  await f.probe.collect();
  f.probe.subagentLinker.children.clear();
  expect((await measure(f, () => f.probe.collect())).rawReadCalls).toBe(0);
  expect(f.input.getSubagentLinkSnapshot().detectedChildren).toBe(1);
  await fs.writeFile(f.file, child('child-b'));
  const changed = new Date(Date.now() + 10000);
  await fs.utimes(f.file, changed, changed);
  await f.probe.collect();
  expect(f.probe.transcriptPathByThreadId.has('child-a')).toBe(false);
  expect(f.probe.transcriptPathByThreadId.get('child-b')).toBe(f.file);
});

it('does not repeat missing-owner probes after startup baselining', async () => {
  const f = await fixture(); const text = diagnostic().repeat(32); await fs.writeFile(f.file, text);
  const start = await measure(f, () => f.probe.onStart());
  // Baseline reconstruction still needs its own pass to identify active turns.
  expect(start.rawReadBytes).toBeLessThanOrEqual(2 * Buffer.byteLength(text));
  const update = vi.spyOn(f.state, 'update');
  for (let i = 0; i < 3; i++) {
    const cycle = await measure(f, () => f.probe.collect());
    expect(cycle.rawReadBytes).toBe(0); expect(cycle.rawInBytes).toBe(0);
  }
  expect(update).not.toHaveBeenCalled();
  expect(checkpoint(f).ownerSessionMetaOffset).toBeNull();
});

it.each([false, true])('does not rescan an absent-owner inventory larger than the probe LRU, including after restart (invalid header: %s)', async invalidHeader => {
  const f = await fixture();
  const sessions = path.dirname(f.file);
  const ordinary = row('event_msg', { type: 'historical_without_owner', padding: 'x'.repeat(128) });
  const text = invalidHeader
    ? JSON.stringify({ type: 'session_meta', payload: null }) + '\n' + ordinary.repeat(2)
    : ordinary;
  for (let start = 0; start < 2056; start += 64) {
    await Promise.all(Array.from({ length: Math.min(64, 2056 - start) }, (_, i) =>
      fs.writeFile(path.join(sessions, `rollout-missing-${start + i}.jsonl`), text)));
  }
  await f.probe.onStart();
  const update = vi.spyOn(f.state, 'update');
  for (let i = 0; i < 2; i++) {
    const cycle = await measure(f, () => f.probe.collect());
    expect(cycle.rawReadBytes).toBe(0);
    expect(cycle.rawReadCalls).toBe(0);
    expect(cycle.rawInBytes).toBe(0);
  }
  expect(update).not.toHaveBeenCalled();
  expect(f.entries).toHaveLength(0);
  await f.state.save();
  await f.probe.onStop();
  const restored = new StateStore(path.join(f.root, 'state.json'));
  await restored.load();
  const restarted = await fixture(f.root, restored);
  const startup = await measure(restarted, () => restarted.probe.onStart());
  expect(startup.rawReadBytes).toBe(0);
  expect((await measure(restarted, () => restarted.probe.collect())).rawReadBytes).toBe(0);
}, 30_000);

it('continues past an invalid session header to find a later valid owner', async () => {
  const f = await fixture();
  const prefix = JSON.stringify({ type: 'session_meta', payload: null }) + '\n'
    + row('event_msg', { type: 'ordinary_record' });
  await fs.writeFile(f.file, prefix + meta() + diagnostic());
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file))).toBe(Buffer.byteLength(prefix));
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeUndefined();
});

it('still consumes normal turns without a session header', async () => {
  const f = await fixture(); await fs.writeFile(f.file, completed('normal', false));
  await processFile(f);
  expect(responses(f, 'normal')).toHaveLength(1);
  expect((await processFile(f)).rawReadBytes).toBe(0);
});

it.each(['append', 'same-size', 'new-inode', 'truncate'])('invalidates an absent-owner result after %s repair', async mode => {
  const f = await fixture(); const original = diagnostic(); await fs.writeFile(f.file, original);
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file))).toBeNull();
  if (mode === 'append') await fs.appendFile(f.file, meta());
  else {
    const body = mode === 'same-size' ? meta() + ' '.repeat(Buffer.byteLength(original) - Buffer.byteLength(meta()) - 1) + '\n' : meta();
    if (mode === 'new-inode') { await fs.writeFile(f.file + '.new', body); await fs.rename(f.file + '.new', f.file); }
    else await fs.writeFile(f.file, body);
  }
  const stat = await fs.stat(f.file); await fs.utimes(f.file, stat.atime, new Date(stat.mtimeMs + 1000));
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file)))
    .toBe(mode === 'append' ? Buffer.byteLength(original) : 0);
});

it.each(['append', 'same-size', 'new-inode', 'truncate'])('invalidates persisted owner absence after %s repair with an empty LRU', async mode => {
  const f = await fixture();
  const original = diagnostic();
  await fs.writeFile(f.file, original);
  const stat = await fs.stat(f.file);
  await f.probe.findOwnerOffset(f.file, stat);
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeTypeOf('string');
  // An absence marker is not a checkpoint and must not skip first baseline.
  expect(f.probe.readCheckpoint(key(f))).toBeNull();
  f.probe.ownerOffsetProbes.clear();
  if (mode === 'append') await fs.appendFile(f.file, meta());
  else {
    const body = mode === 'same-size'
      ? meta() + ' '.repeat(Buffer.byteLength(original) - Buffer.byteLength(meta()) - 1) + '\n'
      : meta();
    if (mode === 'new-inode') {
      await fs.writeFile(f.file + '.new', body);
      await fs.rename(f.file + '.new', f.file);
    } else await fs.writeFile(f.file, body);
  }
  // Restore mtime so ctime/inode/size must invalidate the persisted result.
  await fs.utimes(f.file, stat.atime, stat.mtime);
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file)))
    .toBe(mode === 'append' ? Buffer.byteLength(original) : 0);
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeUndefined();
});

it.each(['prefix', 'incomplete'])('does not persist %s owner probes as full-file absence', async kind => {
  const f = await fixture();
  const prefix = diagnostic();
  await fs.writeFile(f.file, prefix + (kind === 'prefix' ? meta() : '{"unfinished":'));
  const stat = await fs.stat(f.file);
  await f.probe.findOwnerOffset(f.file, stat, kind === 'prefix' ? Buffer.byteLength(prefix) : stat.size);
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeUndefined();
});

it.each([123, {}, 'x'.repeat(257)])('ignores malformed persisted owner absence %j', async value => {
  const f = await fixture();
  await fs.writeFile(f.file, meta());
  f.state.update(key(f), { extra: { codexOwnerAbsentVersion: value } });
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file))).toBe(0);
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeUndefined();
});

it('does not memoize a negative probe when a writer changes the file during its read', async () => {
  const f = await fixture(); await fs.writeFile(f.file, diagnostic()); const before = await fs.stat(f.file);
  const runtime = new InputRuntimeAccumulator(); f.probe.activeRuntimeAccumulator = runtime;
  const observe = runtime.observeRead.bind(runtime); let changed = false;
  vi.spyOn(runtime, 'observeRead').mockImplementation((...args) => {
    observe(...args);
    if (!changed) { changed = true; fsSync.appendFileSync(f.file, meta()); }
  });
  expect(await f.probe.findOwnerOffset(f.file, before)).toBeNull();
  expect(f.probe.ownerOffsetProbes.size).toBe(0);
  expect(f.state.get(key(f)).extra?.codexOwnerAbsentVersion).toBeUndefined();
  expect(await f.probe.findOwnerOffset(f.file, await fs.stat(f.file))).not.toBeNull();
});

it('does not reread an incomplete tail after finding the fork baseline boundary', async () => {
  const f = await fixture();
  const prefix = diagnostic();
  await fs.writeFile(f.file, prefix + '{"unfinished":"' + 'x'.repeat(3 * 1024 * 1024));
  const stat = await fs.stat(f.file);
  const cycle = await measure(f, () => f.probe.parkForkBaseline(f.file, key(f)));
  expect(checkpoint(f).scanOffset).toBe(Buffer.byteLength(prefix));
  expect(checkpoint(f).ownerSessionMetaOffset).toBeNull();
  // The backwards boundary search reads the tail once; the owner probe reads only the prefix.
  expect(cycle.rawReadBytes).toBeLessThanOrEqual(stat.size + Buffer.byteLength(prefix) + 1);
});

it.each(['limited-first', 'full-first'])('isolates and reuses alternating owner-probe boundaries (%s)', async order => {
  const f = await fixture();
  const prefix = diagnostic();
  await fs.writeFile(f.file, prefix + meta());
  const stat = await fs.stat(f.file);
  const boundary = Buffer.byteLength(prefix);
  if (order === 'full-first') expect(await f.probe.findOwnerOffset(f.file, stat)).toBe(boundary);
  expect(await f.probe.findOwnerOffset(f.file, stat, boundary)).toBeNull();
  expect((await measure(f, () => f.probe.findOwnerOffset(f.file, stat, boundary))).rawReadBytes).toBe(0);
  expect(await f.probe.findOwnerOffset(f.file, stat)).toBe(boundary);
  for (let i = 0; i < 3; i++) {
    expect((await measure(f, async () => {
      expect(await f.probe.findOwnerOffset(f.file, stat, boundary)).toBeNull();
      expect(await f.probe.findOwnerOffset(f.file, stat)).toBe(boundary);
    })).rawReadBytes).toBe(0);
  }
});

it('keeps filename-dependent owner selection separate for hard-linked rollout paths', async () => {
  const f = await fixture();
  const firstId = '11111111-1111-4111-8111-111111111111';
  const secondId = '22222222-2222-4222-8222-222222222222';
  const firstPath = path.join(f.root, 'sessions', `rollout-${firstId}.jsonl`);
  const secondPath = path.join(f.root, 'sessions', `rollout-${secondId}.jsonl`);
  const firstHeader = row('session_meta', { id: firstId, model_provider: 'openai' });
  await fs.writeFile(firstPath, firstHeader + row('session_meta', { id: secondId, model_provider: 'openai' }) + diagnostic());
  await fs.link(firstPath, secondPath);
  const firstStat = await fs.stat(firstPath);
  const secondStat = await fs.stat(secondPath);
  expect([firstStat.dev, firstStat.ino, firstStat.size, firstStat.mtimeMs, firstStat.ctimeMs])
    .toEqual([secondStat.dev, secondStat.ino, secondStat.size, secondStat.mtimeMs, secondStat.ctimeMs]);
  expect(await f.probe.findOwnerOffset(firstPath, firstStat)).toBe(0);
  expect(await f.probe.findOwnerOffset(secondPath, secondStat)).toBe(Buffer.byteLength(firstHeader));
  expect((await measure(f, async () => {
    expect(await f.probe.findOwnerOffset(firstPath, firstStat)).toBe(0);
    expect(await f.probe.findOwnerOffset(secondPath, secondStat)).toBe(Buffer.byteLength(firstHeader));
  })).rawReadBytes).toBe(0);
});

it('keeps indexing healthy files when a probed file disappears before the final stat', async () => {
  const f = await fixture();
  await fs.writeFile(f.file, diagnostic());
  const healthy = path.join(f.root, 'sessions', 'rollout-healthy.jsonl');
  await fs.writeFile(healthy, meta());
  const runtime = new InputRuntimeAccumulator();
  f.probe.activeRuntimeAccumulator = runtime;
  const observe = runtime.observeRead.bind(runtime);
  let removed = false;
  vi.spyOn(runtime, 'observeRead').mockImplementation((...args) => {
    observe(...args);
    if (!removed) { removed = true; fsSync.unlinkSync(f.file); }
  });
  await expect(f.probe.indexDiscoveredTranscriptOwners([
    { filePath: f.file }, { filePath: healthy },
  ])).resolves.toBeUndefined();
  expect(removed).toBe(true);
  expect(f.probe.ownerOffsetProbes.size).toBe(1);
  expect(f.probe.transcriptMetaByPath.has(healthy)).toBe(true);
});

it('bounds probe metadata and clears it on stop', async () => {
  const f = await fixture(); await fs.writeFile(f.file, diagnostic());
  for (let i = 0; i < 2048; i++) f.probe.ownerOffsetProbes.set(`old-${i}`, null);
  await f.probe.findOwnerOffset(f.file, await fs.stat(f.file));
  expect(f.probe.ownerOffsetProbes.size).toBe(2048);
  expect(f.probe.ownerOffsetProbes.has('old-0')).toBe(false);
  await f.probe.onStop(); expect(f.probe.ownerOffsetProbes.size).toBe(0);
});

it.each([false, true])('keeps a recently used owner probe resident under cache churn (has owner: %s)', async hasOwner => {
  const f = await fixture();
  await fs.writeFile(f.file, (hasOwner ? meta() : '') + diagnostic());
  const stat = await fs.stat(f.file);
  const expected = hasOwner ? 0 : null;
  expect(await f.probe.findOwnerOffset(f.file, stat)).toBe(expected);
  // Fill the rest of the metadata cache without creating thousands of files.
  for (let i = 0; i < 2047; i++) f.probe.ownerOffsetProbes.set(`cold-${i}`, null);
  expect((await measure(f, () => f.probe.findOwnerOffset(f.file, stat))).rawReadBytes).toBe(0);
  const added = path.join(f.root, 'sessions', 'rollout-added.jsonl');
  await fs.writeFile(added, diagnostic());
  await f.probe.findOwnerOffset(added, await fs.stat(added));
  expect((await measure(f, () => f.probe.findOwnerOffset(f.file, stat))).rawReadBytes).toBe(0);
  expect(f.probe.ownerOffsetProbes.has('cold-0')).toBe(false);
  expect(f.probe.ownerOffsetProbes.size).toBe(2048);
});

async function pendingFixture(size = 2 * 1024 * 1024) {
  const f = await fixture();
  const header = meta();
  const failed = row('event_msg', { type: 'task_started', turn_id: 'old' }, 1)
    + diagnostic().repeat(Math.ceil(size / Buffer.byteLength(diagnostic())));
  const end = Buffer.byteLength(header + failed);
  await fs.writeFile(f.file, header + failed + completed('later', false));
  const stat = await fs.stat(f.file);
  f.state.update(key(f), { lastOffset: end, extra: { codexTranscript: {
    inode: stat.ino, scanOffset: end, ownerSessionMetaOffset: 0,
    activeTurn: { turnId: 'old', startOffset: Buffer.byteLength(header), startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
    pendingTerminal: { turnId: 'old', terminalEndOffset: end }, pendingFusion: null, pendingSubagent: null,
  } } });
  return { ...f, header, failed, end };
}

it('defers an unparseable legacy range, consumes the later turn, and never rereads unchanged data', async () => {
  // Explicitly seeded legacy pending state: this tests recovery, not its original entry path.
  // Retained history exceeds the normal 16 MiB scan budget. Keep real file I/O
  // so this also covers oversized-range recovery, tail progress and restart reads.
  const f = await pendingFixture(17 * 1024 * 1024);
  const initial = checkpoint(f);
  Object.assign(initial.activeTurn!, { emittedPrompt: true, emittedStepCount: 7,
    emittedStepRequestIds: ['request-before-failure'], emittedStepResponseIds: ['response-before-failure'],
    emittedToolCallIds: ['tool-before-failure'], emittedToolResultIds: ['tool-before-failure'],
    emittedTraceId: 'a'.repeat(32) });
  f.state.update(key(f), { extra: { codexTranscript: initial } });
  expect((await processFile(f)).rawReadBytes).toBeGreaterThan(17 * 1024 * 1024);
  expect(responses(f, 'later')).toHaveLength(1);
  expect(checkpoint(f).pendingTerminal).toBeNull();
  expect(checkpoint(f).deferredTerminals).toHaveLength(1);
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(1);
  const update = vi.spyOn(f.state, 'update');
  for (let i = 0; i < 3; i++) expect((await processFile(f)).rawReadBytes).toBe(0);
  expect(update).not.toHaveBeenCalled();
  await f.state.save();
  expect((await fs.stat(f.file)).size).toBeGreaterThan(f.end);
  // Persist offsets/semantic context, never the failed diagnostic body.
  expect((await fs.stat(path.join(f.root, 'state.json'))).size).toBeLessThan(16 * 1024);
  const state = new StateStore(path.join(f.root, 'state.json')); await state.load();
  const restarted = await fixture(f.root, state);
  expect((await processFile(restarted)).rawReadBytes).toBeLessThanOrEqual(64 * 1024);
  expect((await processFile(restarted)).rawReadBytes).toBe(0);
  expect(restarted.entries).toEqual([]);
  expect(checkpoint(restarted).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(1);
  expect(checkpoint(restarted).deferredTerminals![0]!.activeTurn).toMatchObject({ emittedPrompt: true,
    emittedStepCount: 7, emittedStepRequestIds: ['request-before-failure'],
    emittedStepResponseIds: ['response-before-failure'], emittedToolCallIds: ['tool-before-failure'],
    emittedToolResultIds: ['tool-before-failure'], emittedTraceId: 'a'.repeat(32) });
});

it('recovers a repaired same-size deferred range after backoff, once, without replaying later work', async () => {
  const f = await pendingFixture(); let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
  await processFile(f);
  const repaired = completed('old', false);
  const fill = Buffer.byteLength(f.failed) - Buffer.byteLength(repaired);
  expect(fill).toBeGreaterThan(0);
  await fs.writeFile(f.file, f.header + repaired + ' '.repeat(fill - 1) + '\n' + completed('later', false));
  const stat = await fs.stat(f.file); await fs.utimes(f.file, stat.atime, new Date(stat.mtimeMs + 1000));
  expect((await processFile(f)).rawReadBytes).toBe(0);
  clock += 1001;
  await processFile(f);
  expect(checkpoint(f).deferredTerminals ?? []).toEqual([]);
  expect(responses(f, 'old')).toHaveLength(1);
  expect(responses(f, 'later')).toHaveLength(1);
  expect(new Set(f.entries.map(e => e['event.id'])).size).toBe(f.entries.length);
  expect((await processFile(f)).rawReadBytes).toBe(0);
});

it('never retries an unchanged failed version even after the retry deadline expires', async () => {
  const f = await pendingFixture(1024); let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
  await processFile(f); clock += 3600_000;
  expect((await processFile(f)).rawReadBytes).toBe(0);
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(1);
});

it('backs off repeated failures on changing files and caps the retry delay', async () => {
  const f = await pendingFixture(1024); let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
  await processFile(f);
  for (let i = 0; i < 10; i++) {
    const pending = checkpoint(f).deferredTerminals![0]!.pendingTerminal;
    await fs.appendFile(f.file, row('event_msg', { type: 'unknown_append', index: i }));
    clock = pending.failure!.retryAtMs;
    await processFile(f);
    expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(i + 2);
    expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.failure!.delayMs).toBeLessThanOrEqual(60_000);
  }
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.failure!.delayMs).toBe(60_000);
  const recover = vi.spyOn(f.probe, 'recoverTurnSegment');
  await fs.appendFile(f.file, row('event_msg', { type: 'unknown_append', index: 'not-due' }));
  await processFile(f); expect(recover).not.toHaveBeenCalled();
});

it('retains all failed ranges and the blocking cursor when the deferred capacity is full', async () => {
  const f = await pendingFixture(1024); const cp = checkpoint(f); const stat = await fs.stat(f.file);
  const warn = vi.spyOn(f.probe.logger, 'warn');
  const pendingRecovery = vi.spyOn(f.probe, 'recoverPendingTerminal');
  const recover = vi.spyOn(f.probe, 'recoverTurnSegment');
  cp.deferredTerminals = Array.from({ length: 4 }, (_, index) => ({
    activeTurn: { ...cp.activeTurn!, turnId: `deferred-${index}` },
    pendingTerminal: { turnId: `deferred-${index}`, terminalEndOffset: f.end,
      failure: { sourceVersion: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'), retryAtMs: 0, delayMs: 1000 } },
  }));
  cp.deferredTerminals[0]!.pendingTerminal.failure!.sourceVersion = 'previous-version';
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  await processFile(f); await f.state.save();
  expect(await pendingRecovery.mock.results[0]!.value).toMatchObject({ blocked: true, processedTerminalCount: 1 });
  expect(checkpoint(f).deferredTerminals).toHaveLength(4);
  expect(checkpoint(f).pendingTerminal?.turnId).toBe('old');
  expect(checkpoint(f).scanOffset).toBe(f.end);
  expect(responses(f, 'later')).toHaveLength(0);
  expect(warn).toHaveBeenCalledWith(
    'Codex terminal turn could not be parsed; retained until source changes and backoff expires',
    expect.objectContaining({ recoveryPhase: 'pending', deferred: false, blocked: true,
      deferredRanges: 4, deferredLimit: 4, retryDelayMs: 1000 }),
  );
  expect(warn).toHaveBeenCalledWith(
    'Codex terminal turn could not be parsed; retained until source changes and backoff expires',
    expect.objectContaining({ recoveryPhase: 'deferred', turnId: 'deferred-0', deferred: true, blocked: true,
      blockingTurnId: 'old', range: { startOffset: Buffer.byteLength(f.header), endOffset: f.end },
      deferredRanges: 4, deferredLimit: 4 }),
  );
  const update = vi.spyOn(f.state, 'update');
  recover.mockClear();
  expect((await processFile(f)).rawReadBytes).toBe(0);
  expect(await pendingRecovery.mock.results[1]!.value).toMatchObject({ blocked: true, processedTerminalCount: 0 });
  expect(recover).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  const healthy = path.join(f.root, 'sessions', 'rollout-healthy.jsonl');
  await fs.writeFile(healthy, completed('healthy'));
  await f.probe.processFile(healthy); expect(responses(f, 'healthy')).toHaveLength(1);
});

it('attempts at most one eligible deferred range per file cycle', async () => {
  const f = await pendingFixture(1024); const cp = checkpoint(f);
  cp.deferredTerminals = ['a', 'b'].map(turn => ({ activeTurn: { ...cp.activeTurn!, turnId: turn },
    pendingTerminal: { turnId: turn, terminalEndOffset: f.end,
      failure: { sourceVersion: 'previous-version', retryAtMs: 0, delayMs: 1000 } } }));
  cp.pendingTerminal = null; cp.activeTurn = null; cp.scanOffset = (await fs.stat(f.file)).size;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  const recover = vi.spyOn(f.probe, 'recoverTurnSegment');
  await processFile(f); expect(recover).toHaveBeenCalledTimes(1);
  recover.mockClear(); await processFile(f); expect(recover).toHaveBeenCalledTimes(1);
});

it('bounds an oversized persisted deferred queue while preserving the blocking cursor', async () => {
  const f = await pendingFixture(1024);
  const cp = checkpoint(f);
  const stat = await fs.stat(f.file);
  cp.deferredTerminals = Array.from({ length: 10_000 }, (_, index) => ({
    activeTurn: { ...cp.activeTurn!, turnId: `retained-${index}` },
    pendingTerminal: { turnId: `retained-${index}`, terminalEndOffset: f.end,
      failure: { sourceVersion: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
        retryAtMs: 0, delayMs: 1000 } },
  }));
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  await f.state.save();
  await f.state.load();
  const parsed = f.probe.readCheckpoint(key(f));
  expect(parsed.deferredTerminals).toHaveLength(4);
  expect(parsed.deferredTerminals.map((item: any) => item.activeTurn.turnId))
    .toEqual(['retained-0', 'retained-1', 'retained-2', 'retained-3']);
  await processFile(f);
  expect(checkpoint(f).pendingTerminal?.turnId).toBe('old');
  expect(checkpoint(f).scanOffset).toBe(f.end);
  expect(responses(f, 'later')).toHaveLength(0);
  await f.state.save();
  await f.state.load();
  expect(checkpoint(f).deferredTerminals).toHaveLength(4);
  expect((await processFile(f)).rawReadBytes).toBe(0);
});

it('keeps remaining deferred ranges and omits the field after the final recovery', async () => {
  const f = await fixture();
  const first = completed('first');
  const text = first + completed('second', false);
  await fs.writeFile(f.file, text);
  const stat = await fs.stat(f.file);
  f.state.update(key(f), { extra: { codexTranscript: {
    inode: stat.ino, scanOffset: stat.size, ownerSessionMetaOffset: 0,
    activeTurn: null, pendingTerminal: null, pendingFusion: null, pendingSubagent: null,
    deferredTerminals: [
      { activeTurn: { turnId: 'first', startOffset: 0, startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
        pendingTerminal: { turnId: 'first', terminalEndOffset: Buffer.byteLength(first) } },
      { activeTurn: { turnId: 'second', startOffset: Buffer.byteLength(first), startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
        pendingTerminal: { turnId: 'second', terminalEndOffset: stat.size } },
    ],
  } } });
  await processFile(f);
  expect(checkpoint(f).deferredTerminals).toHaveLength(1);
  expect(checkpoint(f).deferredTerminals![0]!.activeTurn.turnId).toBe('second');
  expect(responses(f, 'first')).toHaveLength(1);
  expect(responses(f, 'second')).toHaveLength(0);
  await processFile(f);
  expect(responses(f, 'second')).toHaveLength(1);
  expect(checkpoint(f)).not.toHaveProperty('deferredTerminals');
  await f.state.save();
  await f.state.load();
  expect(checkpoint(f)).not.toHaveProperty('deferredTerminals');
  expect((await processFile(f)).rawReadBytes).toBe(0);
  expect(responses(f, 'first')).toHaveLength(1);
  expect(responses(f, 'second')).toHaveLength(1);
});

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid terminal end offset %s without blocking later collection', async offset => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f);
    cp.pendingTerminal!.terminalEndOffset = offset;
    cp.deferredTerminals = [{ activeTurn: { ...cp.activeTurn! }, pendingTerminal: { ...cp.pendingTerminal! } }];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.pendingTerminal).toBeNull();
    expect(parsed.deferredTerminals ?? []).toEqual([]);
    // Keep the valid active context so ordinary scanning can close this turn
    // and collect the subsequent healthy turn using real source boundaries.
    expect(parsed.activeTurn).toMatchObject({ turnId: 'old' });
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it('rejects an overflowing JSON offset after loading a persisted checkpoint', async () => {
  const f = await pendingFixture(1024);
  await f.state.save();
  const statePath = path.join(f.root, 'state.json');
  const text = await fs.readFile(statePath, 'utf8');
  expect(text).toMatch(/"terminalEndOffset"\s*:\s*\d+/);
  // Valid JSON numbers may overflow JavaScript's finite numeric range.
  await fs.writeFile(statePath, text.replace(/("terminalEndOffset"\s*:\s*)\d+/, (_, prefix) => prefix + '1e309'));
  await f.state.load();
  expect(checkpoint(f).pendingTerminal!.terminalEndOffset).toBe(Infinity);
  expect(f.probe.readCheckpoint(key(f)).pendingTerminal).toBeNull();
  await processFile(f);
  expect(responses(f, 'later')).toHaveLength(1);
});

it.each(['processed', 'unparseable', 'gated-pending'])('uses the terminal budget for %s recovery', async mode => {
  const f = await fixture();
  const initial = mode === 'processed' ? completed('deferred')
    : meta() + row('event_msg', { type: 'task_started', turn_id: 'deferred' }) + diagnostic();
  const boundary = Buffer.byteLength(initial);
  await fs.writeFile(f.file, initial + Array.from({ length: 100 }, (_, i) => completed(`turn-${i}`, false)).join(''));
  const stat = await fs.stat(f.file);
  f.state.update(key(f), { extra: { codexTranscript: {
    inode: stat.ino, scanOffset: boundary, ownerSessionMetaOffset: 0,
    activeTurn: null, pendingTerminal: null, pendingFusion: null, pendingSubagent: null,
    deferredTerminals: [{ activeTurn: { turnId: 'deferred', startOffset: 0, startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
      pendingTerminal: { turnId: 'deferred', terminalEndOffset: boundary } }],
  } } });
  if (mode === 'gated-pending') {
    const cp = checkpoint(f);
    const retained = cp.deferredTerminals![0]!;
    cp.activeTurn = retained.activeTurn;
    cp.pendingTerminal = retained.pendingTerminal;
    cp.pendingTerminal.failure = { sourceVersion: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'),
      retryAtMs: Date.now() + 1000_000, delayMs: 1000 };
    cp.deferredTerminals = [];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
  }
  await processFile(f);
  expect(responses(f, 'turn-98')).toHaveLength(1);
  expect(responses(f, 'turn-99')).toHaveLength(mode === 'gated-pending' ? 1 : 0);
  expect(f.entries.filter(e => e['event.name'] === 'llm.response')).toHaveLength(mode === 'unparseable' ? 99 : 100);
  if (mode === 'gated-pending') expect(checkpoint(f).scanOffset).toBe(stat.size);
  else expect(checkpoint(f).scanOffset).toBeLessThan(stat.size);
  await processFile(f);
  expect(responses(f, 'turn-99')).toHaveLength(1);
  expect(responses(f, 'turn-98')).toHaveLength(1);
});

it('initially probes a deferred range without failure metadata once and persists retry gating across restart', async () => {
  const f = await pendingFixture(1024);
  let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const cp = checkpoint(f);
  cp.deferredTerminals = [{ activeTurn: cp.activeTurn!, pendingTerminal: cp.pendingTerminal! }];
  cp.activeTurn = null; cp.pendingTerminal = null; cp.scanOffset = (await fs.stat(f.file)).size;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  const recover = vi.spyOn(f.probe, 'recoverTurnSegment');
  const firstFailureAt = clock;
  await processFile(f);
  expect(recover).toHaveBeenCalledTimes(1);
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.failure).toBeDefined();
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal).toMatchObject({
    firstPendingAtMs: firstFailureAt, lastAttemptAtMs: firstFailureAt,
  });
  clock += 3600_000;
  for (let i = 0; i < 3; i++) expect((await processFile(f)).rawReadBytes).toBe(0);
  expect(recover).toHaveBeenCalledTimes(1);
  await f.state.save(); await f.state.load();
  const restarted = await fixture(f.root, f.state);
  const restartedRecover = vi.spyOn(restarted.probe, 'recoverTurnSegment');
  const retryWarn = vi.spyOn(restarted.probe.logger, 'warn');
  await processFile(restarted);
  expect(restartedRecover).not.toHaveBeenCalled();
  expect(retryWarn).not.toHaveBeenCalled();
  expect(checkpoint(restarted).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(1);
  await fs.appendFile(f.file, diagnostic());
  await processFile(restarted);
  expect(restartedRecover).toHaveBeenCalledTimes(1);
  expect(checkpoint(restarted).deferredTerminals![0]!.pendingTerminal).toMatchObject({
    firstPendingAtMs: firstFailureAt, lastAttemptAtMs: clock, retryCount: 2,
  });
  expect(retryWarn).toHaveBeenCalledWith(
    'Codex terminal turn could not be parsed; retained until source changes and backoff expires',
    expect.objectContaining({ recoveryPhase: 'deferred', deferred: true, blocked: false,
      range: { startOffset: Buffer.byteLength(f.header), endOffset: f.end },
      deferredRanges: 1, deferredLimit: 4, firstPendingAtMs: firstFailureAt, lastAttemptAtMs: clock }),
  );
  await f.state.save(); await f.state.load();
  expect(checkpoint(restarted).deferredTerminals![0]!.pendingTerminal.firstPendingAtMs).toBe(firstFailureAt);
});

it.each(['missing-active', 'mismatched-turn', 'reversed-range', 'legacy-reversed-range'])(
  'rejects inconsistent pending recovery (%s) and still collects later work', async mode => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f);
    if (mode === 'missing-active') cp.activeTurn = null;
    else if (mode === 'mismatched-turn') cp.pendingTerminal!.turnId = 'different-turn';
    else if (mode === 'legacy-reversed-range') {
      cp.pendingTerminal = null;
      cp.pendingSubagent = { turnId: 'old', terminalEndOffset: 0 } as any;
    } else cp.pendingTerminal!.terminalEndOffset = 0;
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.pendingTerminal).toBeNull();
    if (mode !== 'missing-active') expect(parsed.activeTurn?.turnId).toBe('old');
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid active/deferred start offset %s without blocking later work', async offset => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f);
    cp.activeTurn!.startOffset = offset;
    cp.deferredTerminals = [{ activeTurn: { ...cp.activeTurn! }, pendingTerminal: { ...cp.pendingTerminal! } }];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.activeTurn).toBeNull();
    expect(parsed.pendingTerminal).toBeNull();
    expect(parsed.deferredTerminals ?? []).toEqual([]);
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'drops malformed optional recovery metadata %s while retaining recoverable ranges', async value => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f);
    Object.assign(cp.pendingTerminal!, { retryCount: value, firstPendingAtMs: value,
      lastAttemptAtMs: value, sourceRecordCount: value });
    cp.deferredTerminals = [{ activeTurn: { ...cp.activeTurn!, turnId: 'retained' },
      pendingTerminal: { ...cp.pendingTerminal!, turnId: 'retained' } }];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    for (const pending of [parsed.pendingTerminal, parsed.deferredTerminals[0].pendingTerminal]) {
      expect(pending.terminalEndOffset).toBe(f.end);
      for (const field of ['retryCount', 'firstPendingAtMs', 'lastAttemptAtMs', 'sourceRecordCount']) {
        expect(pending).not.toHaveProperty(field);
      }
    }
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
    expect(checkpoint(f).deferredTerminals).toHaveLength(2);
    for (const item of checkpoint(f).deferredTerminals!) expect(item.pendingTerminal.retryCount).toBe(1);
  },
);

it('rejects invalid retry deadlines and fractional delays while keeping valid zero-valued metadata', async () => {
  const f = await pendingFixture(1024);
  const cp = checkpoint(f);
  const pending = cp.pendingTerminal!;
  Object.assign(pending, { retryCount: 0, firstPendingAtMs: 0, lastAttemptAtMs: 0, sourceRecordCount: 0 });
  pending.failure = { sourceVersion: 'old-version', retryAtMs: 0, delayMs: 1000 };
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  expect(f.probe.readCheckpoint(key(f)).pendingTerminal).toEqual(pending);
  for (const invalid of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    pending.failure.retryAtMs = invalid;
    expect(f.probe.readCheckpoint(key(f)).pendingTerminal.failure).toBeUndefined();
  }
  pending.failure.retryAtMs = 0;
  pending.failure.delayMs = 1000.5;
  expect(f.probe.readCheckpoint(key(f)).pendingTerminal.failure).toBeUndefined();
  await processFile(f);
  expect(responses(f, 'later')).toHaveLength(1);
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.failure?.delayMs).toBe(1000);
});

it.each(['pending', 'deferred'])('keeps a maximum persisted retry counter safe during %s recovery', async location => {
  const f = await pendingFixture(1024);
  const cp = checkpoint(f);
  cp.pendingTerminal!.retryCount = Number.MAX_SAFE_INTEGER;
  if (location === 'deferred') {
    cp.deferredTerminals = [{ activeTurn: cp.activeTurn!, pendingTerminal: cp.pendingTerminal! }];
    cp.activeTurn = null; cp.pendingTerminal = null; cp.scanOffset = (await fs.stat(f.file)).size;
  }
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  await processFile(f);
  expect(checkpoint(f).deferredTerminals![0]!.pendingTerminal.retryCount).toBe(Number.MAX_SAFE_INTEGER);
  await f.state.save(); await f.state.load();
  expect((await processFile(f)).rawReadBytes).toBe(0);
});

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid scan offset %s and collects subsequent new work', async offset => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f); cp.scanOffset = offset;
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    expect(f.probe.readCheckpoint(key(f))).toBeNull();
    await processFile(f);
    expect(Number.isSafeInteger(checkpoint(f).scanOffset)).toBe(true);
    expect(checkpoint(f).scanOffset).toBeGreaterThanOrEqual(0);
    await fs.appendFile(f.file, completed('after-invalid-cursor', false));
    await processFile(f);
    expect(responses(f, 'after-invalid-cursor')).toHaveLength(1);
  },
);

function legacyRecoveryState(cp: CodexTranscriptCheckpoint, end: number) {
  cp.pendingFusion = { turnId: 'old', parentThreadId: 'parent', parentTraceId: 'a'.repeat(32),
    terminalEndOffset: end, children: [{ parentToolCallId: 'tool', parentTraceId: 'a'.repeat(32), spawnedAtMs: 0 }] };
  cp.pendingSubagent = { turnId: 'old', parentThreadId: 'parent', parentTurnId: 'parent-turn',
    parentTraceId: 'a'.repeat(32), parentToolCallId: 'tool', confidence: 'explicit_id',
    terminalEndOffset: end, activeTurn: { ...cp.activeTurn! } };
  cp.forkBootstrap = { state: 'live-pending', searchOffset: 0 };
}

it.each(['fusion', 'captured-subagent'])(
  'rejects legacy %s boundaries beyond the saved cursor without blocking later work', async kind => {
    const f = await pendingFixture(1024);
    for (const end of [f.end + 1, Number.MAX_SAFE_INTEGER]) {
      const cp = checkpoint(f);
      legacyRecoveryState(cp, end);
      cp.pendingTerminal = null; cp.forkBootstrap = undefined;
      if (kind === 'fusion') cp.pendingSubagent = null;
      else cp.pendingFusion = null;
      f.state.update(key(f), { extra: { codexTranscript: cp } });
      await f.state.save(); await f.state.load();
      const parsed = f.probe.readCheckpoint(key(f));
      expect(parsed.pendingFusion).toBeNull();
      expect(parsed.pendingSubagent).toBeNull();
      expect(parsed.pendingTerminal).toBeNull();
      expect(parsed.activeTurn).toMatchObject({ turnId: 'old' });
    }
    const releaseParent = vi.spyOn(f.probe, 'releaseParentFusionIndependently');
    const releaseChild = vi.spyOn(f.probe, 'releaseCapturedSubagentIndependently');
    await processFile(f);
    expect(releaseParent).not.toHaveBeenCalled();
    expect(releaseChild).not.toHaveBeenCalled();
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each(['mismatched-turn', 'reversed-range'])(
  'rejects legacy fusion inconsistent with its active context (%s)', async mode => {
    const f = await pendingFixture(1024); const cp = checkpoint(f);
    legacyRecoveryState(cp, f.end);
    cp.pendingTerminal = null; cp.pendingSubagent = null; cp.forkBootstrap = undefined;
    if (mode === 'mismatched-turn') cp.pendingFusion!.turnId = 'different-turn';
    else cp.pendingFusion!.terminalEndOffset = 0;
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    expect(f.probe.readCheckpoint(key(f)).pendingFusion).toBeNull();
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each(['at', 'behind', 'without-active'])('retains valid legacy barriers (%s)', async location => {
  const f = await pendingFixture(1024); const cp = checkpoint(f);
  legacyRecoveryState(cp, f.end);
  const startOffset = cp.activeTurn!.startOffset;
  if (location === 'without-active') cp.activeTurn = null;
  cp.pendingTerminal = null; cp.forkBootstrap = undefined;
  cp.scanOffset = location === 'at' ? f.end : (await fs.stat(f.file)).size;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  await f.state.save(); await f.state.load();
  const parsed = f.probe.readCheckpoint(key(f));
  expect(parsed.pendingFusion).toMatchObject({ terminalEndOffset: f.end });
  expect(parsed.pendingSubagent).toMatchObject({ terminalEndOffset: f.end,
    activeTurn: { turnId: 'old', startOffset } });
});

it('parses legacy pending-subagent migration deterministically without manufacturing retry attempts', async () => {
  const f = await pendingFixture(1024); const cp = checkpoint(f);
  cp.pendingTerminal = null;
  cp.pendingSubagent = { turnId: 'old', terminalEndOffset: f.end } as any;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const update = vi.spyOn(f.state, 'update');
  const first = f.probe.readCheckpoint(key(f));
  now += 30_000;
  expect(f.probe.readCheckpoint(key(f))).toEqual(first);
  expect(first.pendingTerminal).toEqual({ turnId: 'old', terminalEndOffset: f.end });
  expect(update).not.toHaveBeenCalled();
});

it('records the first actual legacy-migration recovery attempt once and retains its time across restart', async () => {
  const f = await pendingFixture(1024); const cp = checkpoint(f);
  cp.pendingTerminal = null;
  cp.pendingSubagent = { turnId: 'old', terminalEndOffset: f.end } as any;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  const firstAttempt = Date.now(); let now = firstAttempt;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await processFile(f);
  const pending = checkpoint(f).deferredTerminals![0]!.pendingTerminal;
  expect(pending).toMatchObject({ retryCount: 1, firstPendingAtMs: firstAttempt, lastAttemptAtMs: firstAttempt });
  expect(responses(f, 'later')).toHaveLength(1);
  await f.state.save(); await f.state.load();
  const restarted = await fixture(f.root, f.state);
  now += 3600_000;
  const recover = vi.spyOn(restarted.probe, 'recoverTurnSegment');
  await processFile(restarted);
  expect(recover).not.toHaveBeenCalled();
  expect(checkpoint(restarted).deferredTerminals![0]!.pendingTerminal).toMatchObject({
    retryCount: 1, firstPendingAtMs: firstAttempt, lastAttemptAtMs: firstAttempt,
  });
});

it.each(['eof', 'unsafe-range'])('repairs persisted owner offsets outside the current file (%s)', async mode => {
  const f = await pendingFixture(1024); const cp = checkpoint(f);
  cp.ownerSessionMetaOffset = mode === 'eof' ? (await fs.stat(f.file)).size : Number.MAX_SAFE_INTEGER;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  await f.state.save(); await f.state.load();
  const findOwner = vi.spyOn(f.probe, 'findOwnerOffset');
  await processFile(f);
  expect(findOwner).toHaveBeenCalledTimes(1);
  expect(checkpoint(f).ownerSessionMetaOffset).toBe(0);
  expect(responses(f, 'later')).toHaveLength(1);
});

it('retains a valid owner ahead of a parked live-fork scan cursor across restart', async () => {
  const f = await fixture();
  const ownerId = '019b76da-a800-7000-8000-000000000001';
  f.file = path.join(path.dirname(f.file), `rollout-${ownerId}.jsonl`);
  const copiedMeta = row('session_meta', { id: 'parent', model_provider: 'openai' });
  await fs.writeFile(f.file, copiedMeta
    + row('session_meta', { id: ownerId, model_provider: 'openai', forked_from_id: 'parent' })
    + completed('copied-parent-turn', false));
  await processFile(f);
  expect(checkpoint(f)).toMatchObject({ scanOffset: 0, ownerSessionMetaOffset: Buffer.byteLength(copiedMeta),
    forkBootstrap: { state: 'live-pending' } });
  await f.state.save(); await f.state.load();
  const restarted = await fixture(f.root, f.state);
  restarted.file = f.file;
  expect(restarted.probe.readCheckpoint(key(restarted)).ownerSessionMetaOffset).toBe(Buffer.byteLength(copiedMeta));
  const findOwner = vi.spyOn(restarted.probe, 'findOwnerOffset');
  await processFile(restarted);
  expect(findOwner).not.toHaveBeenCalled();
  expect(checkpoint(restarted)).toMatchObject({ scanOffset: 0, ownerSessionMetaOffset: Buffer.byteLength(copiedMeta) });
  expect(restarted.entries).toEqual([]);
});

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid owner/legacy recovery byte offsets %s without blocking later work', async offset => {
    const f = await pendingFixture(1024); const cp = checkpoint(f);
    legacyRecoveryState(cp, f.end);
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const valid = f.probe.readCheckpoint(key(f));
    expect(valid.pendingFusion).not.toBeNull();
    expect(valid.pendingSubagent).not.toBeNull();
    expect(valid.forkBootstrap?.searchOffset).toBe(0);
    cp.pendingTerminal = null; cp.ownerSessionMetaOffset = offset;
    cp.pendingFusion!.terminalEndOffset = offset;
    cp.pendingSubagent!.terminalEndOffset = offset;
    cp.forkBootstrap!.searchOffset = offset;
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.ownerSessionMetaOffset).toBeNull();
    expect(parsed.pendingFusion).toBeNull();
    expect(parsed.pendingSubagent).toBeNull();
    expect(parsed.pendingTerminal).toBeNull();
    expect(parsed.forkBootstrap).toBeUndefined();
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each(['mismatched-turn', 'reversed-range'])(
  'rejects inconsistent captured legacy recovery (%s)', async mode => {
    const f = await pendingFixture(1024); const cp = checkpoint(f);
    legacyRecoveryState(cp, f.end);
    cp.pendingFusion = null; cp.forkBootstrap = undefined; cp.pendingTerminal = null;
    if (mode === 'mismatched-turn') cp.pendingSubagent!.turnId = 'different';
    else cp.pendingSubagent!.terminalEndOffset = 0;
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.pendingSubagent).toBeNull();
    expect(parsed.pendingTerminal).toBeNull();
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it('accepts zero as a valid terminal boundary', async () => {
  const f = await pendingFixture(1024);
  const cp = checkpoint(f);
  cp.scanOffset = 0;
  cp.activeTurn!.startOffset = 0;
  cp.activeTurn!.startedAtMs = 0;
  cp.activeTurn!.nextStepStartedAtMs = 0;
  cp.activeTurn!.subagentSpawns = [{ parentToolCallId: 'tool', parentTraceId: 'trace', spawnedAtMs: 0 }];
  cp.pendingTerminal!.terminalEndOffset = 0;
  f.state.update(key(f), { extra: { codexTranscript: cp } });
  expect(f.probe.readCheckpoint(key(f)).pendingTerminal?.terminalEndOffset).toBe(0);
  expect(f.probe.readCheckpoint(key(f)).scanOffset).toBe(0);
  expect(f.probe.readCheckpoint(key(f)).activeTurn).toMatchObject({ startedAtMs: 0, nextStepStartedAtMs: 0,
    subagentSpawns: [{ spawnedAtMs: 0, parentToolCallId: 'tool', parentTraceId: 'trace' }] });
});

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid required active/deferred timestamps %s and collects later work', async timestamp => {
    const f = await pendingFixture(1024); const cp = checkpoint(f);
    cp.activeTurn!.startedAtMs = timestamp;
    cp.deferredTerminals = [{ activeTurn: { ...cp.activeTurn! }, pendingTerminal: { ...cp.pendingTerminal! } }];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    expect(parsed.activeTurn).toBeNull();
    expect(parsed.pendingTerminal).toBeNull();
    expect(parsed.deferredTerminals ?? []).toEqual([]);
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'omits invalid optional active/deferred/spawn timestamps %s while keeping valid context', async timestamp => {
    const f = await pendingFixture(1024); const cp = checkpoint(f);
    cp.activeTurn!.nextStepStartedAtMs = timestamp;
    cp.activeTurn!.subagentSpawns = [{ parentToolCallId: 'tool', parentTraceId: 'trace', spawnedAtMs: timestamp }];
    cp.deferredTerminals = [{ activeTurn: { ...cp.activeTurn! }, pendingTerminal: { ...cp.pendingTerminal! } }];
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    const parsed = f.probe.readCheckpoint(key(f));
    for (const active of [parsed.activeTurn, parsed.deferredTerminals[0].activeTurn]) {
      expect(active).toMatchObject({ turnId: 'old', startedAtMs: cp.activeTurn!.startedAtMs });
      expect(active).not.toHaveProperty('nextStepStartedAtMs');
      expect(active.subagentSpawns).toEqual([]);
    }
    await processFile(f);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each(['pending', 'deferred', 'legacy-pending'])(
  'rejects %s terminal boundaries beyond the persisted scan cursor', async location => {
    const f = await pendingFixture(1024);
    for (const end of [f.end + 1, Number.MAX_SAFE_INTEGER]) {
      const cp = checkpoint(f);
      const pending = { turnId: 'old', terminalEndOffset: end };
      cp.pendingTerminal = location === 'pending' ? pending : null;
      cp.deferredTerminals = location === 'deferred'
        ? [{ activeTurn: { ...cp.activeTurn! }, pendingTerminal: pending }] : [];
      // Older captured checkpoints migrate through the same pending validator.
      cp.pendingSubagent = location === 'legacy-pending' ? pending as any : null;
      f.state.update(key(f), { extra: { codexTranscript: cp } });
      await f.state.save(); await f.state.load();
      const parsed = f.probe.readCheckpoint(key(f));
      expect(parsed.pendingTerminal).toBeNull();
      expect(parsed.deferredTerminals ?? []).toEqual([]);
      expect(parsed.activeTurn).toMatchObject({ turnId: 'old' });
    }
    const recover = vi.spyOn(f.probe, 'recoverTurnSegment');
    await processFile(f);
    expect(recover.mock.calls.every(call => (call[2] as number) <= (fsSync.statSync(f.file)).size)).toBe(true);
    expect(responses(f, 'later')).toHaveLength(1);
  },
);

it.each(['terminal', 'pending', 'deferred'])(
  'uses one failure timestamp for %s retry diagnostics and deadline', async phase => {
    const f = await pendingFixture(1024);
    const cp = checkpoint(f);
    if (phase === 'deferred') {
      cp.deferredTerminals = [{ activeTurn: cp.activeTurn!, pendingTerminal: cp.pendingTerminal! }];
      cp.activeTurn = null; cp.pendingTerminal = null;
    } else if (phase === 'terminal') {
      cp.pendingTerminal = null;
      // Exercise the normal terminal failure branch without relying on an
      // incidental source shape to make conversion fail.
      vi.spyOn(f.probe, 'recoverTurnSegment').mockResolvedValueOnce({
        kind: 'unparseable', entries: [], diagnostics: { sourceRecordCount: 0 },
      });
    }
    f.state.update(key(f), { extra: { codexTranscript: cp } });
    let clock = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
    await processFile(f);
    const pending = checkpoint(f).deferredTerminals![0]!.pendingTerminal;
    expect(pending.firstPendingAtMs).toBe(pending.lastAttemptAtMs);
    expect(pending.failure!.retryAtMs).toBe(pending.lastAttemptAtMs! + pending.failure!.delayMs);
  },
);

it('recovers a valid legacy terminal directly without creating a deferred range', async () => {
  const f = await fixture(); const text = completed('normal'); await fs.writeFile(f.file, text);
  const stat = await fs.stat(f.file);
  f.state.update(key(f), { extra: { codexTranscript: { inode: stat.ino, scanOffset: stat.size, ownerSessionMetaOffset: 0,
    activeTurn: { turnId: 'normal', startOffset: 0, startedAtMs: Date.parse('2026-01-01T00:00:01Z') },
    pendingTerminal: { turnId: 'normal', terminalEndOffset: stat.size }, pendingFusion: null, pendingSubagent: null } } });
  await processFile(f);
  expect(responses(f, 'normal')).toHaveLength(1);
  expect(checkpoint(f).deferredTerminals ?? []).toEqual([]);
  expect(checkpoint(f).pendingTerminal).toBeNull();
});

it.each(['resume', 'shutdown'])('parks only the quota-blocked rollout and preserves its cursor on %s', async action => {
  const f = await fixture();
  const manager = new InputManager();
  const capacity = new AbortController();
  const deliveries: string[] = [];
  const attempts: string[] = [];
  const flusher = {
    createBatchDelivery(batch: AgentActivityEntry[]) {
      const turn = String(batch[0]['agent.codex.transcript_turn_id']);
      deliveries.push(turn);
      return async () => {
        attempts.push(turn);
        if (turn !== 'stuck' || capacity.signal.aborted) return;
        const cause = Object.assign(new Error('quota'), {
          name: 'CodexTurnJournalCapacityError', capacityChanged: capacity.signal,
        });
        throw Object.assign(new Error('pending', { cause }), { name: 'CodexTurnJournalError' });
      };
    },
  };
  manager.setUserId('test');
  manager.setFlusher(flusher as any);
  manager.registerInput(f.input);
  f.state.update(f.input.id, { extra: { isBaselineInit: true } });
  const old = completed('stuck') + completed('later', false);
  await fs.writeFile(f.file, old);
  await manager.startInput(f.input.id);
  try {
    await f.probe.runCycle();
    expect(attempts).toEqual(['stuck']);
    const freshFile = path.join(path.dirname(f.file), 'rollout-z.jsonl');
    const fresh = completed('fresh').replace('"session"', '"z"');
    await fs.writeFile(freshFile, fresh);
    await f.probe.runCycle();
    await f.probe.runCycle();
    expect(attempts).toEqual(['stuck', 'fresh']);
    const reload = async () => {
      await f.state.save();
      const disk = new StateStore(path.join(f.root, 'state.json'));
      await disk.load();
      expect((disk.get('codex-transcript:' + freshFile).extra?.codexTranscript as CodexTranscriptCheckpoint)
        .scanOffset).toBe(Buffer.byteLength(fresh));
      return (disk.get(key(f)).extra?.codexTranscript as CodexTranscriptCheckpoint | undefined)?.scanOffset;
    };
    expect(await reload()).toBeUndefined();
    if (action === 'resume') {
      capacity.abort();
      await vi.waitFor(() => expect(f.state.isOutputBlocked(key(f))).toBe(false));
      expect(attempts).toEqual(['stuck', 'fresh', 'stuck', 'later']);
      expect(deliveries).toEqual(['stuck', 'fresh', 'later']);
      expect(await reload()).toBe(Buffer.byteLength(old));
    } else {
      await manager.stopAll();
      expect(attempts).toEqual(['stuck', 'fresh']);
      expect(await reload()).toBeUndefined();
    }
  } finally { await manager.stopAll(); }
});

it('collects a newly discovered file before an older sibling with a pending tail', async () => {
  const f = await fixture();
  await fs.writeFile(f.file, completed('old'));
  await processFile(f);
  f.entries.length = 0;
  await fs.appendFile(f.file, completed('tail', false));
  const fresh = path.join(path.dirname(f.file), 'rollout-z.jsonl');
  await fs.writeFile(fresh, completed('live').replace('"session"', '"z"'));
  await f.probe.collect();
  expect([...new Set(f.entries.map(e => e['agent.codex.transcript_turn_id']))]).toEqual(['live', 'tail']);
});

it.each([64, 96 * 1024])('bounds queued Codex work under sustained quota pressure (prompt bytes %i)', async size => {
  const f = await fixture();
  const manager = new InputManager();
  const capacity = new AbortController();
  const delivered: string[] = [];
  const emitted: string[] = [];
  let bytes = 0;
  f.input.on('entries', entries => {
    emitted.push(entries[0]['agent.codex.transcript_turn_id']);
    bytes += Buffer.byteLength(JSON.stringify(entries));
  });
  manager.setUserId('test');
  manager.setFlusher({
    createBatchDelivery(batch: AgentActivityEntry[]) {
      return async () => {
        if (!capacity.signal.aborted && batch[0]['agent.codex.transcript_turn_id'] !== 'fresh') {
          const cause = Object.assign(new Error('quota'), {
            name: 'CodexTurnJournalCapacityError', capacityChanged: capacity.signal,
          });
          throw Object.assign(new Error('pending', { cause }), { name: 'CodexTurnJournalError' });
        }
        delivered.push(String(batch[0]['agent.codex.transcript_turn_id']));
      };
    },
  } as any);
  manager.registerInput(f.input);
  f.state.update(f.input.id, { extra: { isBaselineInit: true } });
  const names = Array.from({ length: 48 }, (_, i) => 's' + i);
  for (const name of names) {
    const body = completed(name).replace('"session"', JSON.stringify(name)).replace('"prompt"', JSON.stringify('x'.repeat(size)));
    await fs.writeFile(path.join(path.dirname(f.file), 'rollout-' + name + '.jsonl'), body);
  }
  try {
    await manager.startInput(f.input.id);
    await f.probe.runCycle();
    const initial = emitted.length;
    expect(initial).toBeGreaterThan(0);
    expect(initial).toBeLessThanOrEqual(32);
    expect(bytes).toBeLessThan(9 * 1024 * 1024);
    await f.probe.runCycle();
    expect(emitted).toHaveLength(initial);
    expect(delivered).toHaveLength(0);

    // An independent live file may still use the reserved space.
    const fresh = path.join(path.dirname(f.file), 'rollout-fresh.jsonl');
    await fs.writeFile(fresh, completed('fresh').replace('"session"', '"fresh"'));
    await f.probe.runCycle();
    expect(delivered).toEqual(['fresh']);
    names.push('fresh');
    capacity.abort();
    await vi.waitFor(() => expect(delivered.length).toBe(initial + 1));
    for (let i = 0; i < 6 && delivered.length < names.length; i++) await f.probe.runCycle();
    expect(delivered.sort()).toEqual(names.sort());
    expect(emitted.sort()).toEqual(names);
  } finally {
    capacity.abort();
    await manager.stopAll();
  }
});

function rolloutPrefix(id: string, promptBytes: number, spawn = false): string {
  const prefix = completed(id).replace('"session"', JSON.stringify(id))
    .replace('"prompt"', JSON.stringify('x'.repeat(promptBytes))).split('\n').slice(0, 4).join('\n') + '\n';
  return prefix + rolloutStep(id, 0, spawn) + rolloutStep(id, 1);
}

function rolloutStep(id: string, i: number, spawn = false): string {
  const call = id + i;
  return row('event_msg', { type: 'agent_message', message: 'test', phase: 'commentary' }, 4 + i * 3)
    + row('response_item', { type: 'function_call', call_id: call, name: spawn ? 'spawn_agent' : 'tool',
      arguments: spawn ? JSON.stringify({ message: 'work', task_name: 'work' + id }) : '{}' }, 5 + i * 3)
    + row('response_item', { type: 'function_call_output', call_id: call, output: spawn
      ? JSON.stringify({ agent_id: 'child' + id, task_name: '/root/work' + id, accepted: true }) : 'done' }, 6 + i * 3);
}

function rolloutEnd(id: string): string {
  return row('event_msg', { type: 'agent_message', message: 'done', phase: 'final' }, 30)
    + row('event_msg', { type: 'task_complete', turn_id: id, last_agent_message: 'done' }, 31);
}

function journalDispatch(f: Fixture, journal: CodexTurnJournal) {
  const manager = new InputManager();
  const finished: string[] = [];
  const attempts: string[] = [];
  manager.setUserId('test');
  manager.setFlusher({
    createBatchDelivery(batch: AgentActivityEntry[]) {
      return async () => {
        const id = String(batch[0]['gen_ai.session.id']);
        attempts.push(id);
        try { await journal.append(batch); }
        catch (cause) { throw Object.assign(new Error('append', { cause }), { name: 'CodexTurnJournalError' }); }
        if (batch.some(e => e['gen_ai.turn.end'])) {
          await journal.acknowledge(batch);
          finished.push(id);
        }
      };
    },
  } as any);
  manager.registerInput(f.input);
  return { manager, finished, attempts };
}

it('reads a shared writer to its terminal while its sibling waits for journal space', async () => {
  const f = await fixture();
  f.state.update(f.input.id, { extra: { isBaselineInit: true } });
  const files = ['a', 'b'].map(id => path.join(path.dirname(f.file), 'rollout-' + id + '.jsonl'));
  await fs.writeFile(files[0], rolloutPrefix('a', 4650, true));
  await fs.writeFile(files[1], rolloutPrefix('b', 5, true));
  // B fits with its terminal. A needs B's prefix to be reclaimed first.
  const journal = new CodexTurnJournal(path.join(f.root, 'pending'), 100, 11_000);
  const { manager, finished, attempts } = journalDispatch(f, journal);
  const reload = async () => {
    await f.state.save();
    const disk = new StateStore(path.join(f.root, 'state.json'));
    await disk.load();
    return files.map(file => disk.getOffset(f.input.id + ':' + file));
  };
  try {
    await manager.startInput(f.input.id);
    await f.probe.runCycle();
    expect(attempts).toEqual(['b', 'a']);
    expect(await reload()).toEqual([0, 0]);
    await fs.appendFile(files[1], rolloutEnd('b'));
    await f.probe.runCycle();
    expect(finished).toEqual(['b']);
    await vi.waitFor(() => expect(f.state.waitingForOutput).toBe(false));
    expect(attempts).toEqual(['b', 'a', 'b', 'a']);
    expect(await reload()).toEqual(files.map(file => fsSync.statSync(file).size));
  } finally { await manager.stopAll(); }
});

it.each(['fits', 'full', 'race'])('rotates checkpointed tails without a wakeup (%s)', async scenario => {
  const f = await fixture();
  f.state.update(f.input.id, { extra: { isBaselineInit: true } });
  const files = new Map<string, string>();
  // Small raw tails can expand to large batches with the persisted prompt.
  // Conversely, Z's larger unread diagnostic produces almost no output.
  for (const id of [...Array.from({ length: 20 }, (_, i) => 'a' + i), 'z']) {
    const file = path.join(path.dirname(f.file), 'rollout-' + id + '.jsonl');
    files.set(id, file);
    await fs.writeFile(file, rolloutPrefix(id, id === 'z' ? 48 : 160 * 1024));
    await f.probe.processFile(file);
    const tail = id === 'z' ? diagnostic().repeat(4) : rolloutStep(id, 2) + rolloutStep(id, 3);
    await fs.appendFile(file, tail + rolloutEnd(id));
  }
  const prefix = f.entries.splice(0).map(entry => ({ ...entry, 'user.id': 'test' }));
  const credit = prefix.find(e => e['gen_ai.session.id'] === 'z')!;
  Object.assign(credit, { padding: 'p'.repeat(1024 * 1024) });
  const used = prefix.reduce((bytes, entry) => bytes + Buffer.byteLength(JSON.stringify(entry)) + 1, 0);
  const journal = new CodexTurnJournal(path.join(f.root, 'pending'), 100, used + (scenario === 'full' ? 1 : 32768));
  await journal.append(prefix);
  await f.state.save();
  const { manager, finished, attempts } = journalDispatch(f, journal);
  try {
    await manager.startInput(f.input.id);
    await f.probe.runCycle();
    expect(finished).toEqual([]);
    expect(attempts.length).toBeLessThan(files.size - 1);
    const initial = attempts.length;
    for (let i = 0; i < files.size && !finished.length; i++) {
      // Even repeated stale hints must not queue every large turn. One
      // almost fills the recovery allowance, leaving room for Z to close.
      if (scenario === 'race') f.input.setOutputAdmission(() => true);
      await f.probe.runCycle();
      if (!finished.length) expect(attempts).toHaveLength(initial + Number(scenario === 'race'));
    }
    if (scenario === 'full') {
      // The whole sweep missed. No immediate re-read, early save, or extra
      // retained delivery, even after an unrelated live output completes.
      f.input.holdCheckpointUntil(Promise.resolve(), f.input.id + ':live');
      await Promise.resolve();
      const idle = await measure(f, () => f.probe.collect());
      expect(idle.rawReadBytes).toBe(0);
      expect(attempts).toHaveLength(initial);
      expect(finished).toEqual([]);
      await f.state.save();
      const disk = new StateStore(path.join(f.root, 'state.json'));
      await disk.load();
      for (const [id, file] of files) {
        const prefixBytes = Buffer.byteLength(rolloutPrefix(id, id === 'z' ? 48 : 160 * 1024));
        expect(disk.getOffset(f.input.id + ':' + file)).toBe(prefixBytes);
      }
      return;
    }
    if (scenario === 'race') expect(attempts[initial + 1]).toBe('z');
    expect(finished[0]).toBe('z');
    await vi.waitFor(async () => {
      await f.probe.runCycle();
      expect(finished).toHaveLength(files.size);
    }, { timeout: 3000, interval: 20 });
    expect(new Set(finished)).toEqual(new Set(files.keys()));
    await f.state.save();
    const disk = new StateStore(path.join(f.root, 'state.json'));
    await disk.load();
    for (const file of files.values()) {
      expect(disk.getOffset(f.input.id + ':' + file)).toBe(fsSync.statSync(file).size);
    }
  } finally { await manager.stopAll(); }
});

it('finishes a short inherited turn before a longer continuation exhausts the remaining journal', async () => {
  const f = await fixture();
  f.state.update(f.input.id, { extra: { isBaselineInit: true } });
  const dir = path.join(f.root, 'pending');
  const files = ['a', 'z'].map(name => path.join(path.dirname(f.file), 'rollout-' + name + '.jsonl'));
  const step = (i: number, bytes: number) =>
    row('event_msg', { type: 'agent_message', message: 'checking', phase: 'commentary' }, i * 3 + 4)
    + row('response_item', { type: 'function_call', call_id: 'c' + i, name: 'check', arguments: '{}' }, i * 3 + 5)
    + row('response_item', { type: 'function_call_output', call_id: 'c' + i, output: 'x'.repeat(bytes) }, i * 3 + 6);
  for (const [index, file] of files.entries()) {
    const id = index ? 'z' : 'a';
    const prefix = completed(id).replace('"session"', JSON.stringify(id)).split('\n').slice(0, 4).join('\n') + '\n';
    await fs.writeFile(file, prefix + step(0, 32) + step(1, 32));
    await f.probe.processFile(file);
    const tail = Array.from({ length: index ? 7 : 10 }, (_, k) => step(k + 2, 36000)).join('')
      + row('event_msg', { type: 'agent_message', message: 'done', phase: 'final' }, 50)
      + row('event_msg', { type: 'task_complete', turn_id: id, last_agent_message: 'done' }, 51);
    await fs.appendFile(file, tail);
  }
  // Leave enough for the short tail. Its ACK frees space for the long one.
  const prefix = f.entries.splice(0).map(entry => ({ ...entry, 'user.id': 'test' }));
  for (const id of ['a', 'z']) {
    const first = prefix.find(e => e['gen_ai.session.id'] === id)!;
    Object.assign(first, { padding: 'p'.repeat(2 * 1024 * 1024) });
  }
  const used = prefix.reduce((bytes, entry) => bytes + Buffer.byteLength(JSON.stringify(entry)) + 1, 0);
  const journal = new CodexTurnJournal(dir, 100, used + 1_800_000);
  await journal.append(prefix);
  const { manager, finished } = journalDispatch(f, journal);
  try {
    await manager.startInput(f.input.id);
    await f.probe.runCycle();
    expect(finished).toEqual(['z', 'a']);
    await f.state.save();
    const disk = new StateStore(path.join(f.root, 'state.json'));
    await disk.load();
    for (const file of files) expect(disk.getOffset('codex-transcript:' + file)).toBe((await fs.stat(file)).size);
    expect((await fs.readdir(dir)).filter(name => name.endsWith('.jsonl'))).toEqual([]);
  } finally { await manager.stopAll(); }
});
