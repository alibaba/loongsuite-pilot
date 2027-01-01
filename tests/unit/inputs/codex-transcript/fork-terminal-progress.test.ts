import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexTranscriptInput } from '../../../../src/inputs/codex-transcript/codex-transcript-input.js';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { InputRuntimeAccumulator } from '../../../../src/inputs/base/input-runtime-metrics.js';

const id = (ms: number, serial: number) => '019a1234-' + (0x1000 + ms).toString(16).padStart(4, '0')
  + '-7001-8000-' + String(serial).padStart(12, '0');
const owner = id(0, 1), parent = id(-1000, 2), initial = id(0, 3), first = id(3, 4);
const record = (ms: number, type: string, payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: new Date(0x019a12341000 + ms).toISOString(), type, payload }) + '\n';
const turn = (turn_id: string, ms: number, answer: string) => [
  record(ms, 'event_msg', { type: 'task_started', turn_id }),
  record(ms, 'turn_context', { turn_id, cwd: '/synthetic', model: 'gpt-5.5' }),
  record(ms, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '问候' }] }),
  record(ms, 'event_msg', { type: 'agent_message', message: answer, phase: 'final' }),
  record(ms, 'event_msg', { type: 'token_count', info: {
    last_token_usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
  } }),
  record(ms, 'event_msg', { type: 'task_complete', turn_id, last_agent_message: answer }),
];
const prefix = record(0, 'session_meta', {
  id: owner, forked_from_id: parent, thread_source: 'user', model_provider: 'openai',
}) + record(-1000, 'session_meta', { id: parent, model_provider: 'openai' }) + turn(parent, -1000, '父').join('');

const pad = record(-1, 'response_item', { text: 'x'.repeat(1024 * 1024 - 256) });
async function fixture(root: string) {
  const file = path.join(root, 'rollout-2026-06-24T06-00-00-' + owner + '.jsonl');
  const sibling = path.join(root, 'rollout-2026-06-24T06-01-00-' + owner + '.jsonl');
  const wakeupDir = path.join(root, 'state', 'codex', 'transcript-wakeups');
  const marker = path.join(wakeupDir, owner + '.json');
  const hook = (transcript_path: string | undefined, event: string, turn_id?: string) => {
    execFileSync(process.execPath, [path.resolve('assets/hooks/codex-hook-processor.mjs'), event], {
      input: JSON.stringify({ session_id: owner, transcript_path, turn_id }),
      env: { HOME: root, LOONGSUITE_PILOT_DATA_DIR: root },
    });
  };
  const responses: unknown[] = [];
  const totalTokens: unknown[] = [];
  const restart = async () => {
    const stateStore = new StateStore(path.join(root, 'state.json'));
    await stateStore.load();
    const input = new CodexTranscriptInput({ stateStore, sessionDir: root, wakeupDir, spanContextDir: root });
    input.on('entries', batch => {
      for (const entry of batch) {
        if (entry['event.name'] !== 'llm.response') continue;
        responses.push(entry['agent.codex.transcript_turn_id']);
        totalTokens.push(entry['gen_ai.usage.total_tokens']);
      }
    });
    return async (target = file, indexOwner = false) => {
      const runtime = new InputRuntimeAccumulator();
      (input as any).activeRuntimeAccumulator = runtime;
      if (indexOwner) await (input as any).indexDiscoveredTranscriptOwners([{ filePath: target }]);
      await (input as any).processFile(target);
      await stateStore.save();
      const checkpoint = stateStore.get('codex-transcript:' + target).extra?.codexTranscript as any;
      return { bootstrap: checkpoint?.forkBootstrap, bytes: runtime.finish(0).rawReadBytes };
    };
  };
  await fs.writeFile(sibling, prefix + turn(initial, 0, 'sibling').join(''));
  hook(sibling, 'user-prompt-submit', initial);
  hook(sibling, 'stop', initial);
  return { file, sibling, marker, hook, responses, totalTokens, restart };
}

it.each([
  [id(0, 6), id(1, 5)],
  ['legacy-turn', id(1, 5)],
  [id(2, 7), id(1, 5)],
  ['legacy-turn', 'legacy-sibling'],
])('keeps local Stop %s across pending sibling %s and restart', async (c, m) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-local-stop-'));
  try {
    const { file, sibling, marker, hook, responses, restart } = await fixture(root);
    await fs.writeFile(file, prefix + pad.repeat(33));
    const scan = await restart();
    await scan();
    await fs.appendFile(sibling, turn(m, 1, 'sibling stop').join(''));
    hook(sibling, 'stop', m);
    expect((await scan()).bootstrap.pendingRecoveryTurnId).toBe(m);
    const resumed = await restart();
    const d = turn(first, 3, 'D');
    await fs.appendFile(file, turn(c, 2, 'C').join('') + d.slice(0, 2).join(''));
    hook(file, 'stop', c);
    hook(file, 'user-prompt-submit', first);
    expect(JSON.parse(await fs.readFile(marker, 'utf8')).recovery_turn_id).toBe(c);
    for (let i = 0; i < 7; i++) await resumed();
    const before = responses.slice();
    await fs.appendFile(file, d.slice(2).join(''));
    hook(file, 'stop', first);
    const final = await restart();
    for (let i = 0; i < 3; i++) await final();
    expect(before).toEqual([c]);
    expect(responses).toEqual([c, first]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it('retains progress past a copied tie under a fixed sibling marker and emits a later append once', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-fixed-marker-'));
  try {
    const { file, sibling, responses, restart } = await fixture(root);
    await fs.writeFile(file, prefix + turn(id(0, 6), 0, 'copied').join('') + pad.repeat(17));
    const size = (await fs.stat(file)).size;
    const scan = await restart();
    await scan(sibling);
    const reads = [];
    const offsets = [];
    for (let i = 0; i < 6; i++) {
      const { bootstrap, bytes } = await scan();
      reads.push(bytes);
      offsets.push(bootstrap?.searchOffset);
    }
    expect(responses).toEqual([initial]);
    await fs.appendFile(file, turn(first, 3, 'owned').join(''));
    for (let i = 0; i < 3; i++) await scan();
    expect(responses).toEqual([initial, first]);
    expect(offsets.slice(1)).toEqual(Array(5).fill(size));
    expect(reads.slice(2)).toEqual(Array(4).fill(0));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['uuid', 'legacy', 'mixed', 'many'])('retains EOF across %s sibling Stops and collects a later local turn once', async kind => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-rotating-stop-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    const copied = Array.from({ length: kind === 'many' ? 33 : kind === 'mixed' ? 1 : 0 },
      (_, i) => turn('legacy-parent-' + i, -4, 'ancestor').join('')).join('');
    await fs.writeFile(file, prefix + copied + pad.repeat(17));
    const size = (await fs.stat(file)).size;
    let scan = await restart();
    const expected = [initial];
    const offsets = [];
    const reads = [];
    for (let i = 0; i < 8; i++) {
      if (kind !== 'uuid' && (i === 1 || i === 4)) scan = await restart();
      if (i > 0) {
        const next = kind !== 'uuid' ? 'legacy-sibling-' + i : id(i, 10 + i);
        await fs.appendFile(sibling, turn(next, i, 'sibling ' + i).join(''));
        hook(sibling, 'stop', next);
        expected.push(next);
      }
      await scan(sibling);
      const { bootstrap, bytes } = await scan();
      offsets.push(bootstrap?.searchOffset);
      reads.push(bytes);
    }
    expect(responses).toEqual(expected);
    const resumed = await restart();
    const late = id(12, 30);
    await fs.appendFile(file, turn(late, 12, 'local').join(''));
    hook(file, 'stop', late);
    for (let i = 0; i < 3; i++) await resumed();
    expect(responses).toEqual([...expected, late]);
    expect(offsets.slice(1)).toEqual(Array(7).fill(size));
    // A cold restart may read the 64 KiB session metadata prefix.
    if (kind !== 'uuid') expect(reads[4]).toBeLessThanOrEqual(64 * 1024);
    else expect(reads[4]).toBe(0);
    expect([...reads.slice(2, 4), ...reads.slice(5)]).toEqual(Array(5).fill(0));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 90000);

it.each([0, 17])('rechecks a late local legacy Stop after %i MiB and a restart', async before => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-legacy-stop-'));
  try {
    const { file, hook, responses, restart } = await fixture(root);
    const local = 'legacy-local';
    await fs.writeFile(file, prefix + pad.repeat(before) + turn(local, 1, 'C').join('') + pad.repeat(17 - before));
    const scan = await restart();
    await scan();
    const resumed = await restart();
    expect((await resumed()).bootstrap.searchOffset).toBe((await fs.stat(file)).size);
    expect(responses).toEqual([]);
    hook(file, 'stop', local);
    const final = await restart();
    for (let i = 0; i < 4; i++) await final();
    expect(responses).toEqual([local]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['legacy-m', id(0, 7)])('prefers earlier local Stop %s over a newer legacy Stop across windows', async m => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-ordered-stops-'));
  try {
    const { file, hook, responses, restart } = await fixture(root);
    const earlier = turn(m, 0, 'M');
    const later = 'legacy-c';
    await fs.writeFile(file, prefix + earlier.slice(0, 2).join('') + pad.repeat(33));
    const scan = await restart();
    await scan();
    await fs.appendFile(file, earlier.slice(2).join(''));
    hook(file, 'stop', m);
    expect((await scan()).bootstrap.pendingRecoveryTurnId).toBe(m);
    await fs.appendFile(file, turn(later, 2, 'C').join(''));
    hook(file, 'stop', later);
    const resumed = await restart();
    for (let i = 0; i < 8; i++) await resumed();
    const final = await restart();
    await final();
    expect(responses).toEqual([m, later]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['together', 'earlier', 'in-flight', 'partial', 'unchanged-tie'])('retains a local Stop across a restart, %s', async scenario => {
  const split = scenario !== 'together';
  const partial = scenario === 'partial';
  const unchanged = scenario === 'unchanged-tie';
  const last = partial || scenario === 'in-flight' ? 'legacy-d' : first;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-pinned-stop-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    const c = unchanged ? id(0, 6) : 'legacy-c';
    const local = turn(c, unchanged ? 0 : 2, 'C');
    const head = split ? pad.repeat(17) + local.slice(0, 2).join('') + pad.repeat(scenario === 'in-flight' ? 32 : 16) : pad.repeat(33);
    const tail = local.slice(split ? 2 : 0).join('');
    await fs.writeFile(file, prefix + head + (unchanged ? tail : ''));
    const scan = await restart();
    await scan();
    const m = 'legacy-sibling';
    await fs.appendFile(sibling, turn(m, 1, 'M').join(''));
    hook(sibling, 'stop', m);
    expect((await scan()).bootstrap.pendingRecoveryTurnId).toBe(m);
    const next = turn(last, 3, 'D').join('');
    const cut = partial ? Math.floor(next.indexOf('\n') / 2) : 0;
    // A Stop can arrive after an earlier window has scanned all of its bytes.
    if (!unchanged) await fs.appendFile(file, tail + next.slice(0, cut));
    hook(file, 'stop', c);
    const compare = await restart();
    await compare();
    await fs.appendFile(file, next.slice(cut));
    hook(file, 'stop', last);
    const resumed = await restart();
    for (let i = 0; i < 8; i++) await resumed();
    expect(responses).toEqual([c, last]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['legacy-c', id(0, 9)])('checks a local Stop %s that arrives during fallback comparison', async c => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-compare-late-'));
  try {
    const { file, sibling, marker, hook, responses, restart } = await fixture(root);
    const d = turn(first, 3, 'D');
    await fs.writeFile(file, prefix + turn(c, 0, 'C').join('') + d.slice(0, 2).join('') + pad.repeat(17));
    const scan = await restart();
    await scan();
    await fs.appendFile(sibling, turn('legacy-m', 1, 'sibling').join(''));
    hook(sibling, 'stop', 'legacy-m');
    await scan();
    await scan();
    hook(file, 'stop', c);
    hook(file, 'user-prompt-submit', first);
    expect(JSON.parse(await fs.readFile(marker, 'utf8')).recovery_turn_id).toBe(c);
    const resumed = await restart();
    for (let i = 0; i < 7; i++) await resumed();
    const before = responses.slice();
    await fs.appendFile(file, d.slice(2).join(''));
    hook(file, 'stop', first);
    const final = await restart();
    for (let i = 0; i < 3; i++) await final();
    expect(before).toEqual([c]);
    expect(responses).toEqual([c, first]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it('keeps a local Stop when the Start inherited a second sibling Stop', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-inherited-stop-'));
  try {
    const { file, sibling, marker, hook, responses, restart } = await fixture(root);
    const c = turn('legacy-c', 2, 'C');
    const d = turn(first, 3, 'D');
    await fs.writeFile(file, prefix + pad.repeat(33));
    const scan = await restart();
    await scan();
    for (const m of ['legacy-m', 'legacy-n']) {
      await fs.appendFile(sibling, turn(m, 1, 'sibling').join(''));
      hook(sibling, 'stop', m);
      if (m === 'legacy-m') await scan();
    }
    hook(file, 'user-prompt-submit', 'legacy-c');
    expect(JSON.parse(await fs.readFile(marker, 'utf8')).recovery_turn_id).toBe('legacy-n');
    await fs.appendFile(file, c.slice(0, 2).join('') + pad.repeat(17));
    await scan();
    await fs.appendFile(file, c.slice(2).join('') + d.slice(0, 2).join(''));
    hook(file, 'stop', 'legacy-c');
    hook(file, 'user-prompt-submit', first);
    expect(JSON.parse(await fs.readFile(marker, 'utf8')).recovery_turn_id).toBe('legacy-c');
    await scan();
    await fs.appendFile(file, d.slice(2).join(''));
    hook(file, 'stop', first);
    const final = await restart();
    for (let i = 0; i < 10; i++) await final();
    expect(responses).toEqual(['legacy-c', first]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['legacy-c', id(0, 8)])('keeps an unscanned Stop %s when a second Stop arrives', async c => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-unscanned-stop-'));
  try {
    const { file, hook, responses, restart } = await fixture(root);
    await fs.writeFile(file, prefix + pad.repeat(33));
    const scan = await restart();
    await scan();
    await fs.appendFile(file, turn(c, 0, 'C').join(''));
    hook(file, 'stop', c);
    const { bootstrap } = await scan();
    expect(bootstrap.searchOffset).toBeLessThan((await fs.stat(file)).size);
    await fs.appendFile(file, turn('legacy-d', 3, 'D').join(''));
    hook(file, 'stop', 'legacy-d');
    const resumed = await restart();
    for (let i = 0; i < 8; i++) await resumed();
    expect(responses).toEqual([c, 'legacy-d']);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each([
  ['legacy-c', false],
  [id(0, 8), false],
  ['legacy-c', true],
  [id(0, 8), true],
] as const)('keeps a buffered local Stop %s before both writes, inherited by sibling=%s', async (c, inherited) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-buffered-stop-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    await fs.writeFile(file, prefix);
    const scan = await restart();
    await scan();
    hook(file, 'stop', c);
    if (inherited) hook(sibling, 'user-prompt-submit', 'other');
    await scan();
    hook(file, 'stop', first);
    await scan();
    expect(responses).toEqual([]);
    await fs.appendFile(file, turn(c, 0, 'C').join('') + turn(first, 3, 'D').join(''));
    const resumed = await restart();
    for (let i = 0; i < 3; i++) await resumed();
    expect(responses).toEqual([c, first]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('does not rescan a long history on inherited sibling Stops and still recognizes a late local Stop', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-inherited-history-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    const copied = Array.from({ length: 65 }, (_, i) => turn('parent-' + i, -4, 'ancestor').join('')).join('');
    await fs.writeFile(file, prefix + copied + turn('legacy-c', 1, 'C').join(''));
    const scan = await restart();
    await scan();
    const bytes = [];
    for (let i = 0; i < 3; i++) {
      hook(sibling, 'stop', 'sibling-' + i);
      hook(file, 'user-prompt-submit', 'start-' + i);
      bytes.push((await scan()).bytes);
    }
    expect(responses).toEqual([]);
    hook(file, 'stop', 'legacy-c');
    hook(file, 'user-prompt-submit', first);
    const resumed = await restart();
    for (let i = 0; i < 3; i++) await resumed();
    await fs.appendFile(file, turn(first, 3, 'D').join(''));
    hook(file, 'stop', first);
    for (let i = 0; i < 3; i++) await resumed();
    expect(responses).toEqual(['legacy-c', first]);
    expect(bytes).toEqual([0, 0, 0]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

async function seedCandidates(root: string, file: string, count: number) {
  const state = path.join(root, 'state.json');
  const snapshot = JSON.parse(await fs.readFile(state, 'utf8'));
  const bootstrap = snapshot['codex-transcript:' + file].extra.codexTranscript.forkBootstrap;
  const ids: string[] = bootstrap.recoveryCandidates ?? [];
  while (ids.length < count) ids.push('inherited-' + ids.length);
  bootstrap.recoveryCandidates = ids;
  await fs.writeFile(state, JSON.stringify(snapshot));
}

it.each([31, 36])('bounds Stop candidates across partial lines and restart from %i entries', async count => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-stop-cap-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    const c = 'local-C';
    const shared = ['shared-A', 'shared-B', 'shared-C'];
    const starts = shared.map(turn_id => record(-1, 'event_msg', { type: 'task_started', turn_id })).join('');
    await fs.appendFile(sibling, starts);
    await fs.writeFile(file, prefix + starts + turn(c, 0, 'C').join('') + '{"type":"noop"');
    const scan = async () => (await (await restart())()).bootstrap;
    await scan();
    await seedCandidates(root, file, count);
    hook(sibling, 'stop', 'pending-sibling');
    const pending = await scan();
    expect(pending.pendingRecoveryTurnId).toBe('pending-sibling');
    const counts = [pending.recoveryCandidates.length];
    hook(file, 'stop', c);
    counts.push((await scan()).recoveryCandidates.length);
    for (const id of shared) {
      hook(sibling, 'stop', id);
      const { recoveryCandidates } = await scan();
      counts.push(recoveryCandidates.length);
      expect(recoveryCandidates).toContain(id);
    }
    await fs.appendFile(file, '}\n');
    const retry = await scan();
    counts.push(retry.recoveryCandidates.length);
    expect(retry.recoveryCandidates).toEqual(expect.arrayContaining([c, 'pending-sibling', 'shared-C']));
    await scan();
    await scan();
    expect(responses).toEqual([c]);
    expect(counts).toEqual([Math.min(count, 32), 32, 32, 32, 32, 32]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each([
  ['local-C', 'local-E'],
  [id(0, 41), id(0, 42)],
])('keeps local Stops in transcript order under inherited marker pressure (%s)', async (c, e) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-stop-pinned-'));
  try {
    const { file, sibling, hook, responses, restart } = await fixture(root);
    await fs.writeFile(file, prefix);
    const scan = async () => (await (await restart())()).bootstrap;
    await scan();
    hook(sibling, 'stop', 'inherited-0');
    hook(file, 'user-prompt-submit', c);
    await scan();
    // Stop hooks arrive in reverse order while both turns are still buffered.
    hook(file, 'stop', e);
    await scan();
    hook(file, 'stop', c);
    await scan();
    await seedCandidates(root, file, 31);
    for (const n of [31, 32]) {
      hook(sibling, 'stop', 'inherited-' + n);
      hook(file, 'user-prompt-submit', first);
      await scan();
    }
    hook(file, 'stop', first);
    const { recoveryCandidates } = await scan();
    await fs.appendFile(file, [
      ...turn(c, 0, 'C'), ...turn(e, 2, 'E'), ...turn(first, 3, 'D'),
    ].join(''));
    await scan();
    await scan();
    expect(responses).toEqual([c, e, first]);
    expect(recoveryCandidates).toHaveLength(32);
    expect(recoveryCandidates).toEqual(expect.arrayContaining(['inherited-0', c, e, 'inherited-32']));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['original', 'recreated', 'distinct', 'late-start', 'tied', 'window', 'replacement', 'second-revert'])(
  'locates the first local turn after a retained fork prefix (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-retained-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const p = mode === 'tied' ? initial : id(10, 100);
      const q = id(20, 101), a = id(30, 102), b = id(40, 103), c = id(50, 104);
      const firstTurn = turn(p, 10, 'P').join('');
      const nextTurn = turn(q, 20, 'Q').join('');
      const retained = firstTurn + nextTurn;
      // Q lives beyond the first read in one or both files.
      const leading = mode === 'replacement' ? pad.repeat(17) : '';
      const previous = mode === 'window'
        ? pad.repeat(15) + record(0, 'response_item', { text: 'x'.repeat(992 * 1024) }) + firstTurn + pad + nextTurn
        : leading + retained;
      await fs.unlink(marker);
      await fs.writeFile(file, prefix + previous);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', q);
      await (await restart())();
      if (mode === 'window' || leading) await (await restart())();
      expect(responses).toEqual([p, q]);

      // Expiry recreates a marker for A. Reverting PQA to PQBC drops A.
      if (mode !== 'original') await fs.unlink(marker);
      await fs.appendFile(file, turn(a, 30, 'A').join(''));
      hook(file, 'user-prompt-submit', a);
      hook(file, 'stop', a);
      await (await restart())();
      expect(responses).toEqual([p, q, a]);

      const copy = prefix + leading + (mode === 'distinct' ? '' : retained);
      if (mode === 'replacement') {
        await fs.writeFile(sibling, copy);
        for (let i = 0; i < 4; i++) await (await restart())(sibling);
        expect(responses).toEqual([p, q, a]);
        await fs.rename(sibling, sibling + '.old');
      }
      const throughB = copy + turn(b, 40, 'B').join('');
      await fs.writeFile(sibling, throughB + turn(c, 50, 'C').join(''));
      if (mode === 'late-start') {
        await fs.unlink(marker);
        hook(sibling, 'user-prompt-submit', c);
      }
      if (mode === 'recreated') hook(sibling, 'user-prompt-submit', b);
      if (!leading) hook(sibling, 'stop', c); // Keep A's marker unchanged through replacement.
      for (let i = 0; i < (leading ? 5 : 3); i++) await (await restart())(sibling, Boolean(leading));
      expect(responses).toEqual([p, q, a, b, c]);

      if (mode === 'second-revert') {
        const third = sibling.replace('T06-01-00-', 'T06-02-00-');
        const d = id(60, 105);
        await fs.writeFile(third, throughB + turn(d, 60, 'D').join(''));
        hook(third, 'stop', d);
        await (await restart())(third);
        await (await restart())(third);
        expect(responses).toEqual([p, q, a, b, c, d]);
      }
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['interrupted', 'backlog', 'backlog-stop'])(
  'keeps a retained turn on the original rollout across restart (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-interrupted-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), a = id(30, 102), b = id(40, 103);
      const start = prefix + turn(p, 10, 'P').join('');
      const middle = turn(q, 20, 'Q');
      if (mode === 'interrupted') middle.pop(); // A's start closes Q.
      await fs.unlink(marker);
      await fs.writeFile(file, start);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      expect(responses).toEqual([p]);
      await fs.appendFile(file, middle.join('') + turn(a, 30, 'A').join(''));
      hook(file, 'stop', a);
      if (mode === 'interrupted') await (await restart())();

      await fs.writeFile(sibling, start + middle.join('') + turn(b, 40, 'B').join(''));
      if (mode !== 'backlog-stop') {
        await fs.unlink(marker);
        hook(sibling, 'user-prompt-submit', b);
      }
      hook(sibling, 'stop', b);
      await (await restart())(sibling);
      await (await restart())();
      await (await restart())(sibling);
      expect(responses).toEqual(mode === 'interrupted' ? [p, q, a, b] : [p, b, q, a]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['late-stop', 'inherited-stop', 'terminal-origin'])(
  'preserves Stop-only ownership across a retained prefix (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-retained-stop-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const stopOnly = mode === 'terminal-origin';
      const p = stopOnly ? 'legacy-p' : initial;
      const q = id(10, 101), a = id(20, 102), t = 'legacy-t', b = id(40, 104);
      const retained = prefix + turn(p, 0, 'P').join('');
      const middle = turn(q, 10, 'Q').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, retained);
      if (!stopOnly) hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      expect(responses).toEqual([p]);

      if (stopOnly) {
        await fs.appendFile(file, middle);
        hook(file, 'stop', q);
        await (await restart())();
      } else {
        await fs.unlink(marker);
        hook(file, 'user-prompt-submit', a);
      }
      await fs.appendFile(file, turn(a, 20, 'A').join(''));
      hook(file, 'stop', a);
      await (await restart())();

      await fs.writeFile(sibling, retained + (stopOnly ? middle : turn(t, 30, 'T').join('')));
      if (!stopOnly) {
        await (await restart())(sibling);
        hook(sibling, 'stop', t);
      }
      await fs.appendFile(sibling, turn(b, 40, 'B').join(''));
      if (mode === 'inherited-stop') hook(sibling, 'user-prompt-submit', b);
      if (stopOnly) hook(sibling, 'stop', b);
      for (let i = 0; i < 4; i++) await (await restart())(sibling);
      expect(responses).toEqual(stopOnly ? [p, q, a, b] : [p, a, t, b]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['legacy', 'tie', 'no-prefix'])(
  'only recovers an interrupted ambiguous turn after a proven prefix (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-divergence-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const p = id(3, 11), a = id(20, 102), b = id(40, 104);
      const t = mode === 'tie' ? id(0, 103) : 'legacy-t';
      const retained = turn(p, 3, 'P').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, prefix + retained);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      await fs.unlink(marker);
      await fs.appendFile(file, turn(a, 20, 'A').join(''));
      hook(file, 'user-prompt-submit', a);
      hook(file, 'stop', a);
      await (await restart())();

      const copied = mode === 'no-prefix' ? '' : retained;
      const interrupted = turn(t, 24, 'T').slice(0, -1).join('');
      await fs.writeFile(sibling, prefix + copied + interrupted + turn(b, 40, 'B').join(''));
      hook(sibling, 'stop', b);
      await (await restart())(sibling);
      await (await restart())(sibling);
      expect(responses).toEqual(mode === 'no-prefix' ? [p, a, b] : [p, a, t, b]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['local-hook', 'stop-only', 'interrupted'])(
  'collects a divergent turn without waiting for the discarded suffix (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-divergence-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), a = id(30, 102), b = id(40, 103);
      const interrupted = mode === 'interrupted';
      const retained = prefix + turn(p, 10, 'P').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, retained);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // A may close Q at the start of another scan window.
      const pending = interrupted ? turn(q, 20, 'Q').slice(0, -1).join('') : '';
      await fs.appendFile(file, pending + (interrupted ? pad.repeat(17) : '') + turn(a, 30, 'A').join(''));
      hook(file, 'user-prompt-submit', a);
      hook(file, 'stop', a);
      await (await restart())();
      if (interrupted) await (await restart())();
      const previous = interrupted ? [p, q, a] : [p, a];
      expect(responses).toEqual(previous);

      // The earlier rollout can keep growing after the revert.
      await fs.appendFile(file, pad.repeat(17));
      await fs.writeFile(sibling, retained + pending + turn(b, 40, 'B').join(''));
      if (mode !== 'stop-only') {
        await fs.unlink(marker);
        hook(sibling, 'user-prompt-submit', b);
      }
      hook(sibling, 'stop', b);
      if (interrupted) {
        await (await restart())(sibling);
        expect(responses).toEqual(previous);
      }
      await (await restart())(sibling);
      expect(responses).toEqual([...previous, b]);
      await (await restart())(sibling);
      expect(responses).toEqual([...previous, b]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it('does not replay the next retained turn when a terminal arrives late', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-late-terminal-'));
  try {
    const { file, sibling, marker, hook, responses, restart } = await fixture(root);
    const p = id(10, 100), q = id(20, 101), a = id(30, 102), b = id(40, 103);
    const firstTurn = turn(p, 10, 'P');
    const nextTurn = turn(q, 20, 'Q');
    // Q starts before P's task_complete. Both turns are retained on revert.
    const kept = prefix + firstTurn.slice(0, -1).join('') + nextTurn.slice(0, -1).join('')
      + firstTurn.at(-1) + nextTurn.at(-1);
    await fs.unlink(marker);
    await fs.writeFile(file, kept + turn(a, 30, 'A').join(''));
    for (const key of [p, q, a]) {
      hook(file, 'user-prompt-submit', key);
      hook(file, 'stop', key);
    }
    await (await restart())();
    expect(responses).toEqual([p, q, a]);

    await fs.unlink(marker);
    await fs.writeFile(sibling, kept + turn(b, 40, 'B').join(''));
    hook(sibling, 'user-prompt-submit', b);
    hook(sibling, 'stop', b);
    await (await restart())(sibling);
    await (await restart())(sibling);
    expect(responses).toEqual([p, q, a, b]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each([
  'same-window', 'across-windows', 'stop-only', 'first-turn', 'inherited-start',
  'pathless-stop', 'inherited-recovery', 'inherited-initial',
])(
  'leaves an open turn on the original rollout when its terminal arrives after revert (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-open-retained-'));
    try {
      const { file, sibling, marker, hook, responses, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), b = id(40, 103);
      const first = mode === 'first-turn';
      const history = first ? prefix : prefix + turn(p, 10, 'P').join('');
      const parts = turn(q, 20, 'Q');
      await fs.unlink(marker);
      await fs.writeFile(file, history + parts.slice(0, 2).join(''));
      if (!first) {
        hook(file, 'user-prompt-submit', p);
        hook(file, 'stop', p);
      }
      await (await restart())();
      const seen = first ? [] : [p];
      expect(responses).toEqual(seen);

      // Revert copies Q before the old writer has flushed its terminal.
      const middle = parts.slice(2, -1).join('') + (mode === 'across-windows' ? pad.repeat(17) : '');
      await fs.appendFile(file, middle);
      if (!first) await fs.unlink(marker);
      await fs.writeFile(sibling, history + parts.slice(0, 2).join('') + middle + turn(b, 40, 'B').join(''));
      if (mode === 'pathless-stop' || mode === 'inherited-recovery') {
        hook(sibling, 'user-prompt-submit', b);
        hook(mode === 'pathless-stop' ? undefined : file, 'stop', q);
        if (mode === 'inherited-recovery') hook(sibling, 'session-start');
      } else if (mode === 'inherited-initial') {
        hook(file, 'user-prompt-submit', q);
        hook(sibling, 'user-prompt-submit');
        // The Start has no ID of its own. Only the following Stop names B.
        await (await restart())(sibling);
        expect(responses).not.toContain(q);
        hook(sibling, 'stop', b);
      } else {
        if (mode === 'inherited-start') hook(file, 'user-prompt-submit', q);
        if (mode === 'same-window' || mode === 'across-windows') hook(sibling, 'user-prompt-submit', b);
        hook(sibling, 'stop', b);
      }
      const polls = mode === 'across-windows' ? 3 : 1;
      for (let i = 0; i < polls; i++) await (await restart())(sibling);
      const beforeFlush = responses.slice();

      await fs.appendFile(file, parts.slice(-1).join(''));
      for (let i = 0; i < polls; i++) await (await restart())();
      await (await restart())(sibling);
      expect(responses).toEqual([...seen, b, q]);
      expect(beforeFlush).toEqual([...seen, b]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['initial', 'stop-only', 'start', 'late-start', 'late-stop', 'late-stop-context', 'stop-then-next'])(
  'accepts a file-local Hook for an open turn completed only after revert (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-open-local-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), b = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const parts = turn(q, 20, 'Q');
      // Another context must not move the rewind past Q's token usage.
      if (mode === 'late-stop-context') parts.splice(-1, 0, parts[1]);
      await fs.unlink(marker);
      await fs.writeFile(file, history + parts.slice(0, 2).join(''));
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      expect(responses).toEqual([p]);

      // The shared marker can still name P as the initial turn.
      if (mode === 'initial' || mode === 'stop-only') await fs.unlink(marker);
      const next = mode === 'stop-then-next';
      await fs.writeFile(sibling, history + parts.join('') + (next ? turn(b, 40, 'B').join('') : ''));
      if (mode.startsWith('late-')) await (await restart())(sibling);
      hook(sibling, mode === 'initial' || mode.endsWith('start') ? 'user-prompt-submit' : 'stop', q);
      await (await restart())(sibling);
      await (await restart())(sibling);
      expect(responses).toEqual(next ? [p, q, b] : [p, q]);
      expect(totalTokens[1]).toBe(50);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['initial', 'newer', 'stop-only', 'legacy'])(
  'keeps a file-local Stop for a buffered open turn after the next Hook (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-buffered-open-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = mode === 'legacy' ? 'legacy-turn' : id(0, 100);
      const q = id(mode === 'initial' ? 0 : 20, 101), b = id(40, 103);
      const history = prefix + turn(p, 0, 'P').join('');
      const parts = turn(q, 20, 'Q');
      await fs.unlink(marker);
      await fs.writeFile(file, history + parts.slice(0, 2).join(''));
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // Q is still open in the old file. Its local Stop precedes the new file's write.
      if (mode === 'initial' || mode === 'stop-only') await fs.unlink(marker);
      await fs.writeFile(sibling, history);
      if (mode !== 'stop-only') hook(sibling, 'user-prompt-submit', q);
      hook(sibling, 'stop', q);
      await (await restart())(sibling);
      expect(responses).toEqual([p]);

      // An expired marker may be recreated with B as the initial turn.
      const recreate = mode === 'stop-only' || mode === 'legacy';
      if (recreate) await fs.unlink(marker);
      hook(sibling, 'user-prompt-submit', b);
      hook(sibling, 'stop', b);
      if (recreate) {
        await (await restart())(sibling);
        expect(responses).toEqual([p]);
      }
      await fs.appendFile(sibling, parts.join('') + turn(b, 40, 'B').join(''));
      await (await restart())(sibling);
      await (await restart())(sibling);
      expect(responses).toEqual([p, q, b]);
      expect(totalTokens).toEqual([50, 50, 50]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['initial', 'stop-only', 'late-start', 'late-stop', 'late-start-window', 'late-stop-window'])(
  'waits for local ownership after an unwritten sibling tail (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-unwritten-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), b = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const tail = turn(q, 20, 'Q').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      expect(responses).toEqual([p]);

      // The new writer has retained Q before the old writer has flushed even its start.
      const late = mode.startsWith('late-');
      if (!late) await fs.unlink(marker);
      const across = mode.endsWith('-window');
      const gap = across ? pad.repeat(17) : '';
      await fs.writeFile(sibling, history + tail + gap + turn(b, 40, 'B').join(''));
      if (late) await (await restart())(sibling);
      if (mode === 'initial' || mode.startsWith('late-start')) hook(sibling, 'user-prompt-submit', b);
      if (!mode.startsWith('late-start')) hook(sibling, 'stop', b);
      // A late Hook may require a lookback. The same marker must still allow
      // the next window to be read after a restart. A Start defers consumption.
      const polls = (across ? 2 : 1) + (mode.startsWith('late-start') ? 1 : 0);
      for (let i = 0; i < polls; i++) await (await restart())(sibling);
      const beforeFlush = responses.slice();
      await fs.appendFile(file, tail);
      await (await restart())();
      await (await restart())(sibling);
      expect(responses).toEqual([p, b, q]);
      expect(beforeFlush).toEqual([p, b]);
      expect(totalTokens).toEqual([50, 50, 50]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['buffered', 'interrupted', 'across-windows'])(
  'remembers a local Start replaced before the reader reaches it (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-replaced-start-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), b = id(40, 103), d = id(60, 104);
      const history = prefix + turn(p, 10, 'P').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // B is either buffered by the writer or still beyond the next scan window.
      const across = mode === 'across-windows';
      const tail = across ? turn(q, 20, 'Q').join('') : '';
      const parts = turn(b, 40, 'B');
      const body = (mode === 'interrupted' ? parts.slice(0, -1) : parts).join('');
      await fs.writeFile(sibling, history + tail + (across ? pad.repeat(34) + body : ''));
      if (across) await (await restart())(sibling);
      hook(sibling, 'user-prompt-submit', b);
      await (await restart())(sibling);
      expect(responses).toEqual([p]);

      await fs.appendFile(sibling, (across ? '' : body) + turn(d, 60, 'D').join(''));
      hook(sibling, 'stop', d);
      for (let i = 0; i < (across ? 4 : 2); i++) await (await restart())(sibling);
      expect(responses).toEqual([p, b, d]);
      expect(totalTokens).toEqual([50, 50, 50]);
      if (across) {
        await fs.appendFile(file, tail);
        await (await restart())();
        await (await restart())(sibling);
        expect(responses).toEqual([p, b, d, q]);
      }
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it('drops a superseded first turn when Stop recovery advances past it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-advance-'));
  try {
    const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
    const q = id(20, 101), b = 'legacy-b', d = id(60, 105);
    const parts = turn(q, 20, 'Q');
    const retained = prefix + parts.join('');
    await fs.unlink(marker);
    await fs.writeFile(file, prefix + parts.slice(0, 2).join(''));
    await (await restart())();
    await fs.writeFile(sibling, retained);
    hook(sibling, 'user-prompt-submit', q);
    await (await restart())(sibling);
    await fs.appendFile(file, parts.slice(2).join(''));
    await (await restart())();
    const next = turn(b, 40, 'B').join('');
    await fs.appendFile(sibling, next);
    hook(sibling, 'stop', b);
    await (await restart())(sibling);
    await (await restart())(sibling);
    expect(responses).toEqual([q, b]);

    // A second revert must compare B with the file that actually owned it.
    const third = sibling.replace('T06-01-00-', 'T06-02-00-');
    await fs.unlink(marker);
    await fs.writeFile(third, retained + next + turn(d, 60, 'D').join(''));
    hook(third, 'user-prompt-submit', d);
    hook(third, 'stop', d);
    for (let i = 0; i < 3; i++) await (await restart())(third);
    expect(responses).toEqual([q, b, d]);
    expect(totalTokens).toEqual([50, 50, 50]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60000);

it.each(['same-window', 'next-window', 'separate-flushes', 'partial-open', 'later-stop'])(
  'rechecks an ambiguous EOF after sibling growth across restarts (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-sibling-growth-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), a = id(30, 102), b = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const r = id(25, 104), d = id(60, 105);
      const tail = turn(q, 20, 'Q');
      const extra = mode === 'partial-open' ? turn(r, 25, 'R').join('') : '';
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // The old Stop overwrites the new Start before Pilot reads the new file.
      await fs.unlink(marker);
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      await fs.writeFile(sibling, history + tail.join('') + extra + gap + turn(b, 40, 'B').join(''));
      hook(sibling, 'user-prompt-submit', b);
      hook(file, 'stop', a);
      expect(JSON.parse(await fs.readFile(marker, 'utf8')).initial_turn_id).toBe(b);
      if (gap) await (await restart())(sibling);
      const scan = await restart();
      const idle = await scan(sibling);
      expect(idle.bootstrap.searchOffset).toBe((await fs.stat(sibling)).size);
      expect(responses).toEqual([p]);
      expect((await scan(sibling)).bytes).toBe(0);

      if (mode === 'later-stop') {
        await fs.appendFile(sibling, turn(d, 60, 'D').join(''));
        hook(sibling, 'stop', d);
        await (await restart())(sibling);
        expect(responses).toEqual([p]);
      }
      if (mode === 'partial-open') {
        // R may also be copied. An incomplete Q is not proof of a fork.
        await fs.appendFile(file, tail.slice(0, 2).join(''));
        await (await restart())(sibling);
        expect(responses).toEqual([p]);
        await fs.appendFile(file, tail.slice(2).join('') + extra);
      } else {
        await fs.appendFile(file, tail.join(''));
      }
      if (mode === 'separate-flushes') {
        await (await restart())(sibling);
        expect(responses).toEqual([p]);
      }
      await fs.appendFile(file, turn(a, 30, 'A').join(''));
      if (gap) await (await restart())(sibling);
      await (await restart())(sibling);
      await (await restart())();
      await (await restart())(sibling);
      const expected = [p, b, ...(mode === 'later-stop' ? [d] : []), q, ...(extra ? [r] : []), a];
      expect(responses).toEqual(expected);
      expect(totalTokens).toEqual(expected.map(() => 50));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each([
  'same-window', 'next-window', 'copied', 'legacy-state', 'lost-source',
  'archived-copy', 'archived-unflushed', 'archived-diverged',
])(
  'revisits an ambiguous suffix after sibling ownership changes (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-sibling-ownership-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const p = id(10, 100), q = id(20, 101), r = id(30, 102), d = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const shared = turn(q, 20, 'Q').join('');
      const archived = mode.startsWith('archived-');
      const copied = mode === 'copied' || mode === 'lost-source' || mode === 'archived-copy' || mode === 'archived-unflushed';
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // Pilot has seen Q's local Start but not the transcript it owns yet.
      await fs.unlink(marker);
      await fs.writeFile(sibling, history);
      hook(sibling, 'user-prompt-submit', q);
      expect((await (await restart())(sibling)).bootstrap).toBeDefined();
      await fs.appendFile(sibling, shared + turn(r, 30, 'R').join(''));
      await fs.writeFile(newest, history + shared + gap + (copied ? turn(r, 30, 'R') : turn(d, 40, 'D')).join(''));
      await fs.unlink(marker);
      hook(newest, 'user-prompt-submit', copied && mode !== 'archived-unflushed' ? r : d);
      hook(sibling, 'stop', r);
      if (gap) await (await restart())(newest);
      const scan = await restart();
      const waiting = await scan(newest);
      expect(waiting.bootstrap.searchOffset).toBe((await fs.stat(newest)).size);
      expect((await scan(newest)).bytes).toBe(0);
      expect(responses).toEqual([p]);

      if (mode === 'lost-source') {
        // Losing the previous source is not evidence that R belongs here.
        const store = new StateStore(path.join(root, 'state.json'));
        await store.load();
        store.delete('codex-transcript:' + file);
        await store.save();
        await (await restart())(newest);
        expect(responses).toEqual([p]);
        return;
      }
      if (mode === 'legacy-state') {
        const state = path.join(root, 'state.json');
        const snapshot = JSON.parse(await fs.readFile(state, 'utf8'));
        const retained = snapshot['codex-transcript:' + newest].extra.codexTranscript.forkBootstrap.retainedPrefix;
        delete retained.openStartTurnId;
        await fs.writeFile(state, JSON.stringify(snapshot));
      }

      // Only checkpoint ownership changes. None of the three files grows.
      await (await restart())(sibling);
      expect(responses).toEqual([p, q, r]);
      if (archived) {
        // A completed checkpoint can outlive its file. Its absence is not
        // proof that the copied Q or R belongs to the newest rollout.
        await fs.rename(sibling, sibling + '.archived');
        const parked = await restart();
        await parked(newest);
        const quiet = await parked(newest);
        expect(responses).toEqual([p, q, r]);
        expect(quiet.bytes).toBe(0);
        await fs.rename(sibling + '.archived', sibling);
      }
      for (let i = 0; i < 2; i++) await (await restart())(newest);
      const idle = await restart();
      await idle(newest);
      const expected = copied ? [p, q, r] : [p, q, r, d];
      expect(responses).toEqual(expected);
      expect(totalTokens).toEqual(expected.map(() => 50));
      expect((await idle(newest)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

async function openFirstTurn(root: string) {
  const runner = await fixture(root);
  const { file, marker, hook, restart } = runner;
  const q = id(20, 101), parts = turn(q, 20, 'Q');
  const partial = prefix + parts.slice(0, 2).join('');
  await fs.unlink(marker);
  await fs.writeFile(file, partial);
  hook(file, 'user-prompt-submit', q);
  const original = await restart();
  await original();
  await original();
  const state = new StateStore(path.join(root, 'state.json'));
  await state.load();
  expect(state.get('codex-transcript:' + file).extra?.codexTranscript).toMatchObject({
    firstOwnedTurnId: q, activeTurn: { turnId: q },
  });
  return { ...runner, partial, parts, q };
}

it.each(['stop', 'late-start', 'other-file', 'next-window', 'upgrade'])(
  'revisits a later local Hook behind an open first turn (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-open-first-'));
    try {
      const { file, sibling, hook, responses, totalTokens, restart, partial } = await openFirstTurn(root);
      const b = id(40, 103);
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      await fs.writeFile(sibling, partial + gap + turn(b, 40, 'B').join(''));
      if (gap) await (await restart())(sibling);
      const idle = await restart();
      const waited = await idle(sibling);
      expect(waited.bootstrap.searchOffset).toBe((await fs.stat(sibling)).size);
      expect((await idle(sibling)).bytes).toBe(0);
      expect(responses).toEqual([]);

      // The inherited initial is Q. Only a Hook naming this file proves B is local.
      hook(mode === 'other-file' ? file : sibling, mode === 'late-start' ? 'user-prompt-submit' : 'stop', b);
      if (mode === 'upgrade') {
        // Older checkpoints kept B's Stop but never revisited B's records.
        const state = path.join(root, 'state.json');
        const snapshot = JSON.parse(await fs.readFile(state, 'utf8'));
        const bootstrap = snapshot['codex-transcript:' + sibling].extra.codexTranscript.forkBootstrap;
        delete bootstrap.retainedPrefix.openOwners;
        bootstrap.recoveryTurnId = b;
        bootstrap.recoveryCandidates = bootstrap.localRecoveryTurnIds = [b];
        await fs.writeFile(state, JSON.stringify(snapshot));
      }
      await (await restart())(sibling);
      const resumed = await restart();
      await resumed(sibling);
      await resumed(sibling);
      expect(responses).toEqual(mode === 'other-file' ? [] : [b]);
      expect(totalTokens).toEqual(responses.map(() => 50));
      expect((await resumed(sibling)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['diverged', 'copied', 'next-window', 'both-open', 'archived'])(
  'checks a matching owner behind an open first turn (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-two-owners-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart, partial, parts, q } = await openFirstTurn(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const r = id(30, 102), d = id(40, 103);
      const shared = prefix + parts.join('');
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      const completed = shared + gap + turn(r, 30, 'R').join('');
      const pending = mode === 'both-open';
      await fs.writeFile(sibling, pending ? partial : completed);
      hook(sibling, pending ? 'user-prompt-submit' : 'stop', q);
      const middle = await restart();
      await middle(sibling);
      if (gap) await middle(sibling);
      await middle(sibling);
      const state = new StateStore(path.join(root, 'state.json'));
      await state.load();
      expect(state.get('codex-transcript:' + sibling).extra?.codexTranscript).toMatchObject({ firstOwnedTurnId: q });
      expect(responses).toEqual(pending ? [] : [q, r]);

      // The most recent Start was overwritten. Q alone cannot tell the files apart.
      const copied = mode === 'copied' || mode === 'archived';
      if (mode === 'archived') await fs.rename(file, file + '.archived');
      await fs.writeFile(newest, shared + (copied ? turn(r, 30, 'R') : turn(d, 40, 'D')).join(''));
      await fs.unlink(marker);
      hook(newest, 'user-prompt-submit', copied ? r : d);
      hook(sibling, 'stop', r);
      if (pending) {
        for (let i = 0; i < 3; i++) await (await restart())(newest);
        const parked = await restart();
        await parked(newest);
        expect(responses).toEqual([]);
        expect((await parked(newest)).bytes).toBe(0);
        // Only the first file grows. Recheck it even if the second was probed last.
        await fs.appendFile(file, completed.slice(partial.length));
        await (await restart())();
      }
      for (let i = 0; i < 4; i++) await (await restart())(newest);
      const idle = await restart();
      await idle(newest);
      expect(responses).toEqual(copied ? [q, r] : [q, r, d]);
      expect(totalTokens).toEqual(responses.map(() => 50));
      expect((await idle(newest)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['stop', 'start', 'late-stop', 'next-window', 'buffered-stop', 'other-path', 'upgrade', 'upgrade-local', 'unavailable-alias', 'earlier-copy'])(
  'checks file-local Hooks past a buffered sibling initial (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-buffered-initial-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), q = id(20, 101), b = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();

      // A legacy marker cannot tell a local Q from one announced on the old writer.
      const legacy = mode.startsWith('upgrade');
      const unavailable = mode === 'unavailable-alias';
      const local = mode === 'upgrade-local' || unavailable;
      const alias = path.join(root, 'alias');
      if (unavailable) await fs.symlink(root, alias, 'junction');
      const startPath = unavailable ? path.join(alias, path.basename(sibling)) : (local ? sibling : file);
      await fs.unlink(marker);
      hook(startPath, 'user-prompt-submit', q);
      const earlier = mode === 'earlier-copy' ? [id(15, 111)] : [];
      const copied = earlier.map(key => turn(key, 15, 'earlier').join('')).join('') + turn(q, 20, 'Q').join('');
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      const pending = mode === 'buffered-stop';
      const next = turn(b, 40, 'B').join('');
      await fs.writeFile(sibling, history + copied + gap + (pending ? '' : next));
      if (mode === 'late-stop') await (await restart())(sibling);
      hook(mode === 'other-path' ? file : sibling, mode === 'start' ? 'user-prompt-submit' : 'stop', b);
      if (pending) {
        await (await restart())(sibling);
        hook(file, 'stop', q);
        await fs.appendFile(sibling, next);
      }
      if (legacy) {
        const saved = JSON.parse(await fs.readFile(marker, 'utf8'));
        delete saved.initial_transcript_path;
        await fs.writeFile(marker, JSON.stringify(saved));
      }
      if (unavailable) await fs.rename(alias, alias + '.away');
      for (let i = 0; i < 3; i++) await (await restart())(sibling);
      if (unavailable) await fs.rename(alias + '.away', alias);
      const before = responses.slice();
      const a = id(30, 102);
      await fs.appendFile(file, local ? turn(a, 30, 'A').join('') : copied);
      if (legacy || unavailable) await (await restart())(sibling);
      await (await restart())();
      await (await restart())(sibling);
      const expected = mode === 'other-path' ? [p] : [p, b];
      expect(before).toEqual(legacy || unavailable ? [p] : expected);
      expect(responses).toEqual(local ? [p, q, b, a] : [...expected, ...earlier, q]);
      expect(totalTokens).toEqual(responses.map(() => 50));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['missing', 'replaced', 'short', 'unchanged-copy'])(
  'retries a known but unavailable sibling before falling back to UUID time (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-unavailable-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const p = id(10, 100), a = id(30, 102), b = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const original = history + turn(a, 30, 'A').join('');
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'user-prompt-submit', p);
      hook(file, 'stop', p);
      await (await restart())();
      await fs.unlink(marker);
      await fs.writeFile(file, original);
      hook(file, 'user-prompt-submit', a);
      hook(file, 'stop', a);
      await (await restart())();
      expect(responses).toEqual([p, a]);

      const same = mode === 'unchanged-copy';
      await fs.writeFile(sibling, same ? original : history + turn(b, 40, 'B').join(''));
      if (!same) hook(sibling, 'stop', b);
      if (mode === 'short') await fs.truncate(file, Buffer.byteLength(history));
      else await fs.rename(file, file + '.away');
      if (mode === 'replaced') await fs.writeFile(file, original);
      for (let i = 0; i < 2; i++) await (await restart())(sibling);
      const waiting = responses.slice();

      if (mode === 'short') await fs.writeFile(file, original);
      else await fs.rename(file + '.away', file);
      for (let i = 0; i < 3; i++) await (await restart())(sibling);
      expect(waiting).toEqual([p, a]);
      const expected = same ? [p, a] : [p, a, b];
      expect(responses).toEqual(expected);
      expect(totalTokens).toEqual(expected.map(() => 50));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['restart', 'stop', 'next-window'])(
  'preserves buffered local Hooks when an early anchor is revalidated (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-buffered-anchor-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart, parts, q } = await openFirstTurn(root);
      const b = id(40, 103);
      await fs.writeFile(sibling, prefix);
      await fs.unlink(marker);
      for (const start of [q, b]) {
        hook(sibling, start === b && mode === 'stop' ? 'stop' : 'user-prompt-submit', start);
        await (await restart())(sibling);
      }
      // A Start defers consumption. For the Stop case, replace B's Stop
      // with the next Start while its records are still buffered.
      if (mode === 'stop') hook(sibling, 'user-prompt-submit', id(45, 104));
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      await fs.appendFile(sibling, parts.join('') + gap + turn(b, 40, 'B').join(''));
      await (await restart())(sibling);
      expect(responses).toEqual([]);

      // The older writer completes Q and replaces B's marker before the new file is consumed.
      await fs.appendFile(file, parts.slice(2).join(''));
      hook(file, 'stop', q);
      await (await restart())();
      for (let i = 0; i < 4; i++) await (await restart())(sibling);
      expect(responses).toEqual([q, b]);
      expect(totalTokens).toEqual([50, 50]);
      expect((await (await restart())(sibling)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['exact', 'next-window', 'leading-window', 'deeper', 'copied', 'distinct'])(
  'checks other matching owners before accepting a divergent turn (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-shared-history-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart, parts, q: p } = await openFirstTurn(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const r = id(30, 102), q = id(35, 103), d = id(40, 104);
      const common = mode === 'deeper' ? turn(id(25, 105), 25, 'A').join('') : '';
      const shared = prefix + parts.join('') + common;
      const second = turn(q, 35, 'Q').join('');
      const gap = mode === 'next-window' ? pad.repeat(17) : '';
      const leading = mode === 'leading-window' ? pad.repeat(17) : '';
      await fs.writeFile(sibling, prefix + leading + parts.join('') + common + gap + second);
      hook(sibling, 'stop', p);
      const middle = await restart();
      await middle(sibling);
      if (gap || leading) await middle(sibling);
      await middle(sibling);
      const collected = common ? [p, id(25, 105), q] : [p, q];
      expect(responses).toEqual(collected);
      // One older rollout now has P,R and the other P,Q. Only D is new.
      await fs.appendFile(file, parts.slice(2).join('') + common + turn(r, 30, 'R').join(''));
      const copied = mode === 'copied';
      const tail = copied ? '' : turn(d, 40, 'D').join('');
      await fs.writeFile(newest, shared + (mode === 'distinct' ? '' : second) + tail);
      await fs.unlink(marker);
      if (mode === 'distinct') hook(file, 'stop', r);
      else hook(newest, 'user-prompt-submit', copied ? q : d);
      for (let i = 0; i < 5; i++) await (await restart())(newest);
      const idle = await restart();
      await idle(newest);
      expect(responses).toEqual(copied ? collected : [...collected, d]);
      expect(totalTokens).toEqual(responses.map(() => 50));
      expect((await idle(newest)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['diverged', 'across-window', 'copied'])(
  'compares completed and open owners with mixed anchors (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-mixed-anchors-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const p = id(10, 100), q = id(20, 101), r = id(30, 102), d = id(40, 103);
      const history = prefix + turn(p, 10, 'P').join('');
      const shared = turn(q, 20, 'Q');
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'stop', p);
      await (await restart())();
      await fs.unlink(marker);
      await fs.writeFile(sibling, history + shared.slice(0, 2).join(''));
      hook(sibling, 'user-prompt-submit', q);
      for (let i = 0; i < 2; i++) await (await restart())(sibling);
      const state = new StateStore(path.join(root, 'state.json'));
      await state.load();
      expect(state.get('codex-transcript:' + sibling).extra?.codexTranscript).toMatchObject({
        firstOwnedTurnId: q, activeTurn: { turnId: q },
      });
      // The P writer has finished Q and R, while the Q writer still has Q open.
      const gap = mode === 'across-window' ? pad.repeat(17) : '';
      await fs.appendFile(file, gap + shared.join('') + turn(r, 30, 'R').join(''));
      for (let i = 0; i < 2; i++) await (await restart())();
      expect(responses).toEqual([p, q, r]);
      const copied = mode === 'copied';
      await fs.writeFile(newest, history + shared.join('') + (copied ? turn(r, 30, 'R') : turn(d, 40, 'D')).join(''));
      await fs.unlink(marker);
      hook(newest, 'user-prompt-submit', copied ? r : d);
      hook(file, 'stop', r);
      for (let i = 0; i < 6; i++) await (await restart())(newest);
      // A fresh reader first primes its metadata cache. Its next idle
      // poll must not read the copied history again.
      const resumed = await restart();
      const last = await resumed(newest);
      if (copied) expect(last.bootstrap.searchOffset).toBe((await fs.stat(newest)).size);
      expect((await resumed(newest)).bytes).toBe(0);
      const expected = copied ? [p, q, r] : [p, q, r, d];
      expect(responses).toEqual(expected);
      expect(totalTokens).toEqual(expected.map(() => 50));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['missing', 'replaced', 'short', 'distinct'])(
  'retries an unavailable alternative owner before accepting a fork (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-owner-retry-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart, parts, q: p } = await openFirstTurn(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const r = id(30, 102), q = id(35, 103), d = id(40, 104);
      const history = prefix + parts.join(''), second = turn(q, 35, 'Q').join('');
      const original = history + second;
      await fs.writeFile(sibling, original);
      hook(sibling, 'stop', p);
      for (let i = 0; i < 2; i++) await (await restart())(sibling);
      expect(responses).toEqual([p, q]);
      await fs.appendFile(file, parts.slice(2).join('') + turn(r, 30, 'R').join(''));
      // Neither a different inode nor a truncated file can prove that Q is new.
      if (mode === 'short') await fs.writeFile(sibling, history);
      else await fs.rename(sibling, sibling + '.away');
      if (mode === 'replaced') await fs.writeFile(sibling, history + turn(r, 30, 'R').join(''));
      await fs.writeFile(newest, history + (mode === 'distinct' ? '' : second) + turn(d, 40, 'D').join(''));
      await fs.unlink(marker);
      hook(newest, 'user-prompt-submit', d);
      for (let i = 0; i < 3; i++) await (await restart())(newest);
      const waiting = responses.slice();
      if (mode === 'short') await fs.writeFile(sibling, original);
      else await fs.rename(sibling + '.away', sibling);
      for (let i = 0; i < 4; i++) await (await restart())(newest);
      expect(waiting).toEqual([p, q]);
      expect(responses).toEqual([p, q, d]);
      expect(totalTokens).toEqual([50, 50, 50]);
      expect((await (await restart())(newest)).bytes).toBe(0);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);

it.each(['adjacent', 'longer', 'across-window', 'distinct'])(
  'checks completed owners anchored at an intermediate prefix turn (%s)', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-intermediate-'));
    try {
      const { file, sibling, marker, hook, responses, totalTokens, restart } = await fixture(root);
      const newest = path.join(root, 'rollout-2026-06-24T06-02-00-' + owner + '.jsonl');
      const p = id(10, 110), q = id(20, 111), t = id(25, 112);
      const r = id(30, 113), s = id(31, 114), d = id(40, 115), x = id(32, 116);
      const history = prefix + turn(p, 10, 'P').join('');
      const shared = turn(q, 20, 'Q').join('') + (mode === 'adjacent' ? '' : turn(t, 25, 'T').join(''));
      await fs.unlink(marker);
      await fs.writeFile(file, history);
      hook(file, 'stop', p);
      await (await restart())();
      await fs.unlink(marker);
      await fs.writeFile(sibling, history + shared + turn(s, 31, 'S').join(''));
      hook(sibling, 'user-prompt-submit', q);
      for (let i = 0; i < 2; i++) await (await restart())(sibling);
      await fs.appendFile(file, shared + turn(r, 30, 'R').join(''));
      for (let i = 0; i < 2; i++) await (await restart())();
      // Both files have closed Q. Only the file anchored at Q contains S.
      const state = new StateStore(path.join(root, 'state.json'));
      await state.load();
      for (const [source, firstOwnedTurnId] of [[file, p], [sibling, q]]) {
        const saved = state.get('codex-transcript:' + source).extra?.codexTranscript;
        expect(saved).toMatchObject({ firstOwnedTurnId });
        expect(saved).not.toHaveProperty('forkBootstrap');
      }
      expect(responses).toContain(s);
      const before = responses.length;
      const tokensBefore = totalTokens.length;
      const gap = mode === 'across-window' ? pad.repeat(17) : '';
      const next = mode === 'distinct' ? turn(x, 32, 'X') : turn(s, 31, 'S');
      await fs.writeFile(newest, history + shared + gap + next.join('') + turn(d, 40, 'D').join(''));
      await fs.unlink(marker);
      hook(newest, 'user-prompt-submit', d);
      for (let i = 0; i < 7; i++) await (await restart())(newest);
      const expected = mode === 'distinct' ? [x, d] : [d];
      expect(responses.slice(before)).toEqual(expected);
      expect(totalTokens.slice(tokensBefore)).toEqual(expected.map(() => 50));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 60000,
);
