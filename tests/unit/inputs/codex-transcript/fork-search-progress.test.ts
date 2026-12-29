import { it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexTranscriptInput } from '../../../../src/inputs/codex-transcript/codex-transcript-input.js';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { InputRuntimeAccumulator } from '../../../../src/inputs/base/input-runtime-metrics.js';

it.each([true, false])('advances across a large fork record; initially terminated=%s', async terminated => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-search-progress-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const large = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(17 * 1024 * 1024) } });
    await fs.writeFile(file, large + (terminated ? '\n' : ''));
    const input = new CodexTranscriptInput({ stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: path.join(root, 'wakeups') });
    // Exercise bootstrap in isolation: the owned turn follows copied history.
    const probe = input as any;
    const checkpoint: any = { scanOffset: 0, forkBootstrap: { state: 'live-pending', searchOffset: 0, initialTurnId: 'owned' } };
    const prepare = async () => {
      probe.activeRuntimeAccumulator = new InputRuntimeAccumulator();
      const stat = await fs.stat(file);
      const result = await probe.prepareCopiedTranscript(file, stat.size, { threadId: 'fork' }, checkpoint);
      return { result, metrics: probe.activeRuntimeAccumulator.finish(0) };
    };
    await prepare();
    if (terminated) expect(checkpoint.forkBootstrap.searchOffset).toBe(Buffer.byteLength(large) + 1);
    const quiet = await prepare();
    expect(quiet.metrics.rawReadBytes).toBe(0);
    // Completing a partial line must wake the search; it must not skip the anchor.
    await fs.appendFile(file, (terminated ? '' : '\n') + JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'owned' } }) + '\n');
    let resumed = await prepare();
    if (!resumed.result.ready) resumed = await prepare();
    expect(resumed.result.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(Buffer.byteLength(large) + 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const owner = '019a1234-1000-7001-8000-000000000001';
const first = '019a1234-1000-7001-8000-000000000002';
const later = '019a1234-1001-7001-8000-000000000003';
const start = (turn_id: string) =>
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id } }) + '\n';

it.each([
  { name: 'sibling still on its first turn', thread: owner, initial: 'old', recovery: 'old', expected: first },
  { name: 'stale Hook with UUIDv7', thread: owner, initial: 'old', recovery: later, expected: first },
  { name: 'stale Hook with terminal evidence', thread: 'fork', initial: 'old', recovery: later, expected: later },
  { name: 'exact Hook after a UUIDv7 candidate', thread: owner, initial: later, recovery: first, expected: later },
  { name: 'no ownership evidence', thread: 'fork', initial: 'old', recovery: '', expected: '' },
])('checks copied rollout ownership for $name', async ({ thread, initial, recovery, expected }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-shared-marker-'));
  try {
    const file = path.join(root, 'rollout-new.jsonl');
    const prefix = start('019a1234-0fff-7001-8000-000000000000');
    await fs.writeFile(file, prefix + start(first) + start(later).trimEnd());
    await fs.writeFile(path.join(root, thread + '.json'), JSON.stringify({
      session_id: thread, initial_turn_id: initial, recovery_turn_id: recovery,
      transcript_path: path.join(root, 'rollout-old.jsonl'), hook_event: 'stop',
    }));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    });
    const checkpoint: any = { scanOffset: 0 };
    const prepare = async () => (input as any).prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: thread, forkedFromId: 'parent' }, checkpoint,
    );
    // The final partial record may still contain the exact initial turn.
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.scanOffset).toBe(0);
    await fs.appendFile(file, '\n');
    expect((await prepare()).ready).toBe(Boolean(expected));
    expect(checkpoint.scanOffset).toBe(expected
      ? Buffer.byteLength(prefix + (expected === later ? start(first) : ''))
      : 0);
    if (expected) expect(checkpoint.forkBootstrap?.initialTurnId).toBe(initial === expected ? initial : undefined);
    else expect((await prepare()).changed).toBe(false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each([
  { name: 'exact turn in the next window', initial: first, evidence: first, expectedInPrefix: false },
  { name: 'earlier confirmed terminal', initial: 'old', evidence: first, expectedInPrefix: true },
  { name: 'late terminal behind the cursor', initial: 'old', evidence: '', expectedInPrefix: true },
])('preserves $name when recovery changes', async ({ initial, evidence, expectedInPrefix }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-changing-terminal-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const prefix = start('copied');
    const head = prefix + (expectedInPrefix ? start(first) : '');
    const window = 16 * 1024 * 1024;
    const pad = (n: number) => JSON.stringify({ type: 'response_item', text: 'x'.repeat(n) }) + '\n';
    await fs.writeFile(file, head + pad(window - Buffer.byteLength(head + pad(0))) + start(expectedInPrefix ? 'other' : first));
    const mark = (recovery: string) => fs.writeFile(path.join(root, 'fork.json'), JSON.stringify({
      session_id: 'fork', initial_turn_id: initial, recovery_turn_id: recovery,
      transcript_path: file, hook_event: 'stop',
    }));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    });
    const checkpoint: any = { scanOffset: 0 };
    const prepare = async () => (input as any).prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: 'fork', forkedFromId: 'parent' }, checkpoint,
    );
    await mark(evidence);
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.forkBootstrap.searchOffset).toBe(window);
    expect(checkpoint.scanOffset).toBe(0);
    await fs.appendFile(file, start(later));
    await mark(evidence ? later : first);
    let result = await prepare();
    // Only a late terminal with no prior evidence needs another pass.
    if (!evidence) {
      if (!result.ready) result = await prepare();
      if (!result.ready) result = await prepare();
    }
    expect(result.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(expectedInPrefix ? Buffer.byteLength(prefix) : window);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each([true, false])('keeps the older terminal on handoff, start Hook=%s', async startHook => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-terminal-handoff-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const prefix = start('019a1234-0fff-7001-8000-000000000000');
    const mark = (hook: string, terminal: string) => fs.writeFile(path.join(root, owner + '.json'), JSON.stringify({
      session_id: owner, initial_turn_id: 'old', recovery_turn_id: terminal, transcript_path: file, hook_event: hook,
    }));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    });
    const checkpoint: any = { scanOffset: 0 };
    const prepare = async () => (input as any).prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: owner, forkedFromId: 'parent' }, checkpoint,
    );
    await fs.writeFile(file, prefix + start('legacy') + (startHook ? start(later) : start(later).trimEnd()));
    await mark(startHook ? 'user-prompt-submit' : 'stop', startHook ? 'legacy' : 'old');
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.scanOffset).toBe(startHook ? Buffer.byteLength(prefix) : 0);
    if (!startHook) await fs.appendFile(file, '\n');
    await mark('stop', startHook ? later : 'legacy');
    let result = await prepare();
    if (!result.ready) result = await prepare();
    expect(result.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(Buffer.byteLength(prefix));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['legacy', 'older', 'rewritten', 'initial'])('reuses a completed UUID search but rechecks %s evidence', async scenario => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-search-eof-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const older = '019a1234-0fff-7001-8000-000000000000';
    const prefix = start('parent');
    const target = scenario === 'legacy' ? 'non-uuid' : older;
    await fs.writeFile(file, prefix + start(target));
    const probe = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    }) as any;
    let checkpoint: any = { inode: (await fs.stat(file)).ino, scanOffset: 0 };
    const prepare = async (terminal: string, initial = 'stale') => {
      await fs.writeFile(path.join(root, owner + '.json'), JSON.stringify({
        session_id: owner, initial_turn_id: initial, recovery_turn_id: terminal, transcript_path: file, hook_event: 'stop',
      }));
      probe.activeRuntimeAccumulator = new InputRuntimeAccumulator();
      const result = await probe.prepareCopiedTranscript(file, (await fs.stat(file)).size, { threadId: owner }, checkpoint);
      probe.saveCheckpoint(file, checkpoint);
      checkpoint = probe.readCheckpoint(file);
      return { ready: result.ready, bytes: probe.activeRuntimeAccumulator.finish(0).rawReadBytes };
    };
    expect((await prepare('old')).ready).toBe(false);
    expect(await prepare(first)).toEqual({ ready: false, bytes: 0 });
    expect(await prepare(later)).toEqual({ ready: false, bytes: 0 });
    if (scenario === 'rewritten') {
      await fs.writeFile(file, prefix + start(first));
      await fs.utimes(file, new Date(0), new Date(0));
    }
    const found = scenario === 'initial' ? await prepare(later, target)
      : await prepare(scenario === 'rewritten' ? first : target);
    expect(found.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(Buffer.byteLength(prefix));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const next = '019a1234-1002-7001-8000-000000000004';
const tied = '019a1234-1000-7001-8000-000000000005';
it.each([
  { name: 'user prompt', owned: [later] },
  { name: 'subagent', subagent: true, owned: [later] },
  { name: 'next start', start: next, recovery: later, owned: [later, next] },
  { name: 'next stop', stop: next, owned: [later, next] },
  { name: 'batched start', batched: true, start: next, recovery: later, owned: [later, next] },
  { name: 'batched stop', batched: true, stop: next, owned: [later, next] },
  { name: 'recreated marker', recreated: true, start: next, owned: [later, next] },
  { name: 'sibling start', sibling: true, start: next, recovery: later, owned: [later] },
  { name: 'missing initial, newer UUID', start: next, recovery: later, owned: [next] },
  { name: 'missing initial, tied terminal', stop: tied, owned: [tied] },
])('waits for buffered fork turns across restarts: $name', async scenario => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-buffered-initial-'));
  try {
    const file = path.join(root, 'rollout-2026-06-24T06-00-00-' + owner + '.jsonl');
    const marker = path.join(root, owner + '.json');
    const record = (delta: number, type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: new Date(0x019a12341000 + delta).toISOString(), type, payload }) + '\n';
    const turn = (id: string, delta: number) => [
      record(delta, 'event_msg', { type: 'task_started', turn_id: id }),
      record(delta, 'turn_context', { turn_id: id, cwd: root, model: 'gpt-5.5' }),
      record(delta, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ask' }] }),
      record(delta, 'event_msg', { type: 'agent_message', message: 'ok', phase: 'final' }),
      record(delta, 'event_msg', { type: 'token_count', info: {
        last_token_usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
      } }),
      record(delta, 'event_msg', { type: 'task_complete', turn_id: id, last_agent_message: 'ok' }),
    ].join('');
    const parent = '019a1230-1000-7001-8000-000000000000';
    const prefix = record(0, 'session_meta', {
      id: owner, forked_from_id: parent, thread_source: 'user', model_provider: 'openai',
    }) + record(-1000, 'session_meta', { id: parent, model_provider: 'openai' }) + turn(first, 0);
    const mark = (hook: string, id: string, recovery?: string) => fs.writeFile(marker, JSON.stringify({
      session_id: owner, turn_id: id, recovery_turn_id: recovery, hook_event: hook,
      transcript_path: scenario.sibling && id === next ? file + '.sibling' : file,
      initial_turn_id: scenario.recreated ? id : later,
    }));
    const responses: unknown[] = [];
    const scan = async () => {
      const stateStore = new StateStore(path.join(root, 'state.json'));
      await stateStore.load();
      const input = new CodexTranscriptInput({ stateStore, sessionDir: root, wakeupDir: root, spanContextDir: root });
      input.on('entries', batch => {
        for (const entry of batch) {
          if (entry['event.name'] === 'llm.response') responses.push(entry['agent.codex.transcript_turn_id']);
        }
      });
      await (input as any).processFile(file);
      await stateStore.save();
      return stateStore.get('codex-transcript:' + file).extra?.codexTranscript;
    };
    // A copied turn can share the owner's UUIDv7 millisecond. Even a complete
    // line at EOF doesn't prove the Hook's initial turn belongs to another file.
    await fs.writeFile(file, prefix);
    const pending = { scanOffset: 0, forkBootstrap: { initialTurnId: later, searchOffset: Buffer.byteLength(prefix) } };
    if (!scenario.batched) {
      await mark(scenario.subagent ? 'subagent-start' : 'user-prompt-submit', later);
      expect(await scan()).toMatchObject(pending);
      await fs.unlink(marker);
      expect(await scan()).toMatchObject(pending);
      await mark(scenario.subagent ? 'subagent-stop' : 'stop', later, later);
      expect(await scan()).toMatchObject(pending);
    }
    if (scenario.start || scenario.stop) {
      if (scenario.recreated) await fs.unlink(marker);
      if (scenario.start) await mark('user-prompt-submit', scenario.start, scenario.recovery);
      if (scenario.stop) await mark('stop', scenario.stop, scenario.stop);
      expect(await scan()).toMatchObject(pending);
      await fs.unlink(marker);
      expect(await scan()).toMatchObject(pending);
    }
    expect(responses).toEqual([]);
    const { owned } = scenario;
    await fs.appendFile(file, owned.map(id => turn(id, id === tied ? 0 : id === later ? 1 : 2)).join(''));
    expect(await scan()).toMatchObject({ firstOwnedTurnId: owned[0] });
    expect(await scan()).toMatchObject({ firstOwnedTurnId: owned[0] });
    expect(responses).toEqual(owned);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('rechecks a tied sibling candidate when a local Hook arrives between windows', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-local-marker-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const mark = (transcript_path: string) => fs.writeFile(path.join(root, owner + '.json'), JSON.stringify({
      session_id: owner, initial_turn_id: later, turn_id: next, recovery_turn_id: next, transcript_path, hook_event: 'stop',
    }));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    });
    const checkpoint: any = { scanOffset: 0 };
    const prepare = async () => (input as any).prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: owner }, checkpoint,
    );
    const window = 16 * 1024 * 1024;
    const pad = (n: number) => JSON.stringify({ type: 'response_item', text: 'x'.repeat(n) }) + '\n';
    const head = start(first);
    await fs.writeFile(file, head + pad(window - Buffer.byteLength(head + pad(0))) + start(next));
    await mark(file + '.sibling');
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.forkBootstrap).toMatchObject({ searchOffset: window, fallbackOffset: null });
    // Older collectors could persist a tentative tie in the first window.
    checkpoint.forkBootstrap.fallbackOffset = 0;
    await mark(file);
    let result = await prepare();
    if (!result.ready) result = await prepare();
    expect(result.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(window);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['sibling', 'legacy', 'confirmed'])('defers an ambiguous copied tie before a local Hook: %s', async scenario => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-before-local-'));
  try {
    const file = path.join(root, 'rollout-new.jsonl');
    const marker = path.join(root, owner + '.json');
    const prior = { session_id: owner, initial_turn_id: later };
    const prefix = start(first);
    await fs.writeFile(file, prefix);
    await fs.writeFile(marker, JSON.stringify(scenario === 'legacy' ? prior : {
      ...prior, transcript_path: file + '.old', hook_event: 'stop', turn_id: later, recovery_turn_id: later,
    }));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    });
    const checkpoint: any = { scanOffset: 0 };
    const prepare = async () => (input as any).prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: owner, forkedFromId: 'parent' }, checkpoint,
    );
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.scanOffset).toBe(0);
    expect(checkpoint.firstOwnedTurnId).toBeUndefined();
    const owned = scenario === 'confirmed' ? first : next;
    if (owned === next) await fs.appendFile(file, start(owned));
    if (scenario !== 'legacy') await fs.writeFile(marker, JSON.stringify({
      ...prior, transcript_path: file, hook_event: 'stop', turn_id: owned, recovery_turn_id: owned,
    }));
    expect((await prepare()).ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(owned === first ? 0 : Buffer.byteLength(prefix));
    expect(checkpoint.firstOwnedTurnId).toBe(owned);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('keeps an already anchored live checkpoint on upgrade', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-live-upgrade-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const offset = 16 * 1024 * 1024;
    const pad = (n: number) => JSON.stringify({ type: 'response_item', text: 'x'.repeat(n) }) + '\n';
    await fs.writeFile(file, pad(offset - Buffer.byteLength(pad(0))) + start(first));
    const checkpoint: any = {
      scanOffset: offset,
      forkBootstrap: { state: 'live-pending', searchOffset: offset, initialTurnId: first },
    };
    const probe = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    }) as any;
    probe.activeRuntimeAccumulator = new InputRuntimeAccumulator();
    const result = await probe.prepareCopiedTranscript(
      file, (await fs.stat(file)).size, { threadId: owner, forkedFromId: 'parent' }, checkpoint,
    );
    expect(result.ready).toBe(true);
    expect(checkpoint.scanOffset).toBe(offset);
    expect(checkpoint.firstOwnedTurnId).toBe(first);
    expect(probe.activeRuntimeAccumulator.finish(0).rawReadBytes).toBeLessThan(1024 * 1024);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['blank', 'long-blank', 'long-invalid', 'long-scalar'])(
  'bounds a saved fallback recheck and keeps the next valid turn after %s records', async scenario => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-recheck-bound-'));
    try {
      const file = path.join(root, 'rollout.jsonl');
      const mib = 1024 * 1024;
      const blank = ' '.repeat(mib - 1) + '\n';
      const first = scenario === 'long-invalid' ? '{' : scenario === 'long-scalar' ? '1' : ' ';
      const expected = scenario === 'blank' ? 16 : 17;
      const gap = scenario === 'blank'
        ? blank.repeat(17)
        : first + ' '.repeat(17 * mib - 2) + '\n' + blank.repeat(3);
      const prefix = gap + start(next);
      const tail = '{}\n';
      await fs.writeFile(file, prefix + tail);
      const probe = new CodexTranscriptInput({
        stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
      }) as any;
      const checkpoint: any = {
        scanOffset: 0,
        forkBootstrap: {
          state: 'live-pending', initialTurnId: later, searchOffset: Buffer.byteLength(prefix), fallbackOffset: 0,
        },
      };
      const prepare = () => probe.prepareCopiedTranscript(
        file, Buffer.byteLength(prefix + tail), { threadId: owner }, checkpoint,
      );
      probe.activeRuntimeAccumulator = new InputRuntimeAccumulator();
      expect((await prepare()).ready).toBe(false);
      const bytes = probe.activeRuntimeAccumulator.finish(0).rawReadBytes;
      expect(bytes).toBeLessThanOrEqual(expected * mib + Buffer.byteLength(tail));
      expect(checkpoint.forkBootstrap.searchOffset).toBe(expected * mib);
      expect((await prepare()).ready).toBe(true);
      expect(checkpoint.scanOffset).toBe(Buffer.byteLength(gap));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  },
);

it('revalidates a fallback start record larger than one search window', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-recheck-long-record-'));
  try {
    const file = path.join(root, 'rollout.jsonl');
    const large = JSON.stringify({
      type: 'event_msg', payload: { type: 'task_started', turn_id: next, text: 'x'.repeat(17 * 1024 * 1024) },
    }) + '\n';
    await fs.writeFile(file, large + '{}\n');
    const probe = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(root, 'state.json')), sessionDir: root, wakeupDir: root,
    }) as any;
    const checkpoint: any = {
      scanOffset: 0, forkBootstrap: { state: 'live-pending', initialTurnId: later, searchOffset: 0 },
    };
    const prepare = () => probe.prepareCopiedTranscript(
      file, Buffer.byteLength(large) + 3, { threadId: owner }, checkpoint,
    );
    expect((await prepare()).ready).toBe(false);
    expect(checkpoint.forkBootstrap).toMatchObject({ searchOffset: Buffer.byteLength(large), fallbackOffset: 0 });
    expect((await prepare()).ready).toBe(true);
    expect(checkpoint.firstOwnedTurnId).toBe(next);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
