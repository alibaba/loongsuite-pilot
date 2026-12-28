import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentActivityEntry, OtlpTraceProtocol } from '../../src/types/index.js';
import { CODEX_PENDING_MAX_BYTES, CodexTurnJournal, codexTurnJournalGroupKey } from '../../src/flushers/codex-turn-journal.js';
import { targetId } from '../../src/flushers/trace-delivery.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';

let root: string;
const active = new Set<OtlpTraceFlusher>();
beforeEach(async () => { root = await fs.mkdtemp(path.join(tmpdir(), 'pilot-delivery-')); });
afterEach(async () => {
  vi.useRealTimers();
  for (const f of active) await f.shutdown();
  active.clear();
  await fs.rm(root, { recursive: true, force: true });
});

function turn(key: string, stable = true): AgentActivityEntry[] {
  return ['llm.request', 'llm.response'].map((name, i) => ({
    'user.id': 'test', 'gen_ai.agent.type': 'codex', 'gen_ai.turn.id': key, 'gen_ai.session.id': 'session',
    'event.id': key + i, 'event.name': name, 'gen_ai.request.model': 'demo', 'gen_ai.step.id': 'step',
    'gen_ai.response.id': 'response', time_unix_nano: String(1700000000000000000n + BigInt(i) * 1000000n),
    ...(stable ? { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) } : {}),
    ...(i ? { 'agent.codex.turn_status': 'completed', 'gen_ai.turn.end': true,
      'gen_ai.response.finish_reasons': ['stop'], 'gen_ai.usage.input_tokens': 7,
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'done' }] }] }
      : { 'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: 'private fixture' }] }] }),
  })) as AgentActivityEntry[];
}

function setup(names = ['a', 'b'], protocol: OtlpTraceProtocol = 'http/protobuf') {
  const dir = path.join(root, 'journal');
  const received: string[] = [];
  const control = { fail: true, calls: 0, reject: 0, status: 403, transient: false };
  function boot(split = false, changed = false) {
    const journal = new CodexTurnJournal(dir);
    const output = new OtlpTraceFlusher({
      enabled: true, protocol: 'http/protobuf', serviceName: 'recovery', dataDir: root,
      maxExportBatchBytes: split ? 1 : undefined,
      endpoints: names.map(name => ({
        name, serviceName: split ? name : undefined,
        endpoint: name === 'b' && protocol === 'grpc' ? 'http://unused:4317' : 'http://unused/' + name,
        protocol: name === 'b' ? protocol : undefined,
        headers: { 'x-cms-workspace': changed && name === 'a' ? 'new-route' : 'secret' },
      })),
    }, undefined, ({ name }) => ({
      export(spans, done) {
        received.push(name);
        if (name === 'b' && control.fail && (!control.reject || ++control.calls === control.reject)) {
          done({ code: 1, error: Object.assign(new Error(''), { code: control.status, data: 'private error' }) });
        } else if (name === 'c' && control.transient) {
          done({ code: 1, error: new Error('connection reset') });
        } else done({ code: 0 });
      },
      shutdown: async () => {},
    }), journal);
    active.add(output);
    return { output, journal, stop: async () => { await output.shutdown(); active.delete(output); } };
  }
  return { dir, received, control, boot };
}

it.each([true, false])('restores progress after a restart with stable span IDs = %s', async stable => {
  const { dir, received, control, boot } = setup();
  const entries = turn('turn', stable);
  const first = boot();
  await first.output.sendBatch(entries);
  await first.stop();
  expect(received.sort()).toEqual(['a', 'b']);
  const receipt = (await fs.readdir(dir)).find(x => x.startsWith('codex-delivered-'))!;
  const hashes = (await fs.readFile(path.join(dir, receipt), 'utf8')).split('\n').filter(Boolean);
  // A single batch needs only a whole-turn receipt for the successful target.
  expect(hashes).toHaveLength(1);
  for (const hash of hashes) expect(hash).toMatch(/^[a-f0-9]{64}$/);
  // Simulate a crash in the middle of appending the other target's receipt.
  await fs.appendFile(path.join(dir, receipt), 'a'.repeat(19));
  const failedDir = path.join(root, 'logs', 'otlp-failed');
  const line = (await fs.readFile(path.join(failedDir, (await fs.readdir(failedDir))[0]), 'utf8')).split('\n')[0];
  expect(JSON.parse(line)._error).toEqual({ code: 1, httpStatus: 403, message: 'HTTP 403' });
  expect(line).not.toContain('private error');

  received.length = 0;
  const again = boot();
  await again.output.start();
  expect(received).toEqual(['b']);
  expect(await again.journal.isAcknowledged(entries[0])).toBe(false);
  await again.stop();

  control.fail = false;
  const healthy = boot();
  await healthy.output.start();
  expect(received).toEqual(['b', 'b']);
  expect(await healthy.journal.isAcknowledged(entries[0])).toBe(true);
  expect(await fs.readdir(dir)).toEqual([expect.stringMatching(/^codex-done-/)]);
  await healthy.stop();
  await boot().output.start();
  expect(received).toEqual(['b', 'b']);
});

it('retries only a failed batch across separate service names', async () => {
  const { received, control, boot } = setup();
  control.reject = 2;
  const first = boot(true);
  await first.output.sendBatch(turn('partial'));
  await first.stop();
  expect(received.filter(x => x === 'b').length).toBeGreaterThan(2);
  received.length = 0;
  control.fail = false;
  await boot(true).output.start();
  expect(received).toEqual(['b']);
});

it('does not transfer success to a changed destination under the same name', async () => {
  const { received, boot } = setup();
  const first = boot();
  await first.output.sendBatch(turn('moved'));
  await first.stop();
  received.length = 0;
  await boot(false, true).output.start();
  expect(received.sort()).toEqual(['a', 'b']);
});

async function sendWithClock(output: OtlpTraceFlusher, rows: AgentActivityEntry[]) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let finished = false;
  const sending = output.sendBatch(rows).then(() => { finished = true; });
  await vi.waitFor(() => expect(finished).toBe(true));
  await sending;
}

it.each([
  { protocol: 'http/protobuf', status: 400 },
  { protocol: 'http/protobuf', status: 403 },
  { protocol: 'grpc', status: 7 },
] as const)('retains $protocol status $status without rereading the turn until restart', async ({ protocol, status }) => {
  const { received, control, boot } = setup(['a', 'b'], protocol);
  control.status = status;
  const { output, journal, stop } = boot();
  const rows = turn('rejected');
  await sendWithClock(output, rows);
  const load = vi.spyOn(journal, 'loadBatches');
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  expect(load).not.toHaveBeenCalled();
  expect(await journal.isAcknowledged(rows[0])).toBe(false);
  vi.useRealTimers();
  control.fail = false;
  await stop();
  const repaired = boot();
  await repaired.output.start();
  expect(await repaired.journal.isAcknowledged(rows[0])).toBe(true);
  expect(received.sort()).toEqual(['a', 'b', 'b']);
});

it('retries a transient target independently of another target rejecting the same turn', async () => {
  const { received, control, boot } = setup(['a', 'b', 'c']);
  control.transient = true;
  const { output, journal, stop } = boot();
  const rows = turn('mixed');
  await sendWithClock(output, rows);
  control.transient = false;
  await vi.advanceTimersByTimeAsync(30_100);
  await vi.waitFor(() => expect(received.filter(x => x === 'c')).toHaveLength(2));
  expect(await journal.isAcknowledged(rows[0])).toBe(false);
  vi.useRealTimers();
  await stop();
  expect(received.sort()).toEqual(['a', 'b', 'c', 'c']);
  control.fail = false;
  const repaired = boot();
  await repaired.output.start();
  expect(received.at(-1)).toBe('b');
  expect(await repaired.journal.isAcknowledged(rows[0])).toBe(true);
});

it.each([
  { protocol: 'http/protobuf', status: 503 },
  { protocol: 'grpc', status: 14 },
] as const)('retries only the $protocol target after status $status and backoff', async ({ protocol, status }) => {
  const { received, control, boot } = setup(['a', 'b'], protocol);
  control.status = status;
  const { output, journal, stop } = boot();
  const rows = turn('retry');
  await sendWithClock(output, rows);
  expect(await journal.isAcknowledged(rows[0])).toBe(false);
  control.fail = false;
  await vi.advanceTimersByTimeAsync(28_000);
  expect(received).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(2_100);
  await vi.waitFor(async () => expect(await journal.isAcknowledged(rows[0])).toBe(true));
  vi.useRealTimers();
  expect(received.filter(x => x === 'a')).toHaveLength(1);
  expect(received.filter(x => x === 'b')).toHaveLength(2);
  await stop();
});

it('defers a large upgrade, lets live turns proceed, and does not replay a claimed prefix twice', async () => {
  const { boot, received, control, dir } = setup();
  const { journal, output, stop } = boot();
  control.fail = false;
  const [prefix, terminal] = turn('continuation');
  await journal.append([prefix, ...turn('backlog')]);
  // Separate the real turns from the 510 placeholders even on coarse filesystems.
  // Ties would let the replay worker spend 51 seconds on empty files first.
  for (const file of await fs.readdir(dir)) await fs.utimes(path.join(dir, file), 1_700_000_000, 1_700_000_000);
  // Many small JSONL files trigger the same deferred path without large CI files.
  await Promise.all(Array.from({ length: 510 }, (_, i) =>
    fs.writeFile(path.join(dir, 'codex-turn-' + i.toString(16).padStart(64, '0') + '.jsonl'), '')));
  const load = vi.spyOn(journal, 'loadBatches');
  await output.start();
  expect(load).not.toHaveBeenCalled();
  await output.sendBatch([terminal]);
  expect(await journal.isAcknowledged(prefix)).toBe(true);
  await output.sendBatch(turn('live'));
  expect(await journal.isAcknowledged(turn('live')[0])).toBe(true);
  await vi.waitFor(async () => expect(await journal.isAcknowledged(turn('backlog')[0])).toBe(true), { timeout: 3000 });
  await stop();
  expect(received.filter(name => name === 'a')).toHaveLength(3);
  expect(received.filter(name => name === 'b')).toHaveLength(3);
});

it.skipIf(process.platform === 'win32')('keeps the shared pool charged across oversized upgrades and protects live private space', async () => {
  const { dir } = setup();
  await fs.mkdir(dir);
  // Sparse files exercise real metadata and accounting without reading the payload.
  async function sparse(id: string, size: number) {
    const file = path.join(dir, 'codex-turn-' + id.repeat(64) + '.jsonl');
    await fs.writeFile(file, '');
    await fs.truncate(file, size);
    return file;
  }
  const reserve = 8 * 1024 * 1024;
  const maximum = CODEX_PENDING_MAX_BYTES + 2 * reserve; // one producer and the shared close-out margin
  const legacy = await sparse('c', maximum);
  await new CodexTurnJournal(dir).planRecovery();
  expect(await fs.readdir(dir)).not.toContain('legacy-bytes-v1.json');
  await fs.truncate(legacy, maximum + 1);
  const first = new CodexTurnJournal(dir);
  expect(await first.planRecovery()).toEqual(['c'.repeat(64)]);
  const live = turn('live1');
  // A completely unclassified backlog still consumes shared capacity.
  // The live producer can use exactly its existing private allowance.
  live[0]['gen_ai.input.messages'] = '';
  const overhead = live.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 1, 0);
  live[0]['gen_ai.input.messages'] = 'x'.repeat(reserve - overhead + 1);
  await expect(first.append(live)).rejects.toMatchObject({ name: 'CodexTurnJournalCapacityError' });
  live[0]['gen_ai.input.messages'] = 'x'.repeat(reserve - overhead);
  await first.append(live);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8'));
  expect(manifest['c'.repeat(64)].size).toBe(reserve + 1);
  const restarted = new CodexTurnJournal(dir);
  await restarted.planRecovery();
  const loaded: string[] = [];
  for await (const batch of restarted.loadBatches(codexTurnJournalGroupKey(live[0]))) {
    loaded.push(...batch.entries.map(e => e['event.id']));
  }
  expect(loaded).toEqual(live.map(e => e['event.id']));
  const blocked = await restarted.append(turn('live2')).catch(e => e);
  expect(blocked).toMatchObject({ name: 'CodexTurnJournalCapacityError' });
  expect(blocked.capacityChanged.aborted).toBe(false);
  await restarted.acknowledge(live);
  expect(blocked.capacityChanged.aborted).toBe(true);
  await restarted.append(turn('live2'));
  expect((await fs.stat(legacy)).size).toBe(maximum + 1);
  const strict = new CodexTurnJournal(dir, 10000, CODEX_PENDING_MAX_BYTES);
  await strict.planRecovery();
  await expect(strict.append(turn('live3'))).rejects.toMatchObject({ name: 'CodexTurnJournalCapacityError' });
});

it('does not treat an unrecognized journal as a workspace-filtered turn', async () => {
  const { dir, boot, received } = setup();
  await fs.mkdir(dir);
  const file = path.join(dir, 'codex-turn-' + 'b'.repeat(64) + '.jsonl');
  const data = 'damaged\n{"future":true}\n';
  await fs.writeFile(file, data);
  await boot().output.start();
  expect(received).toEqual([]);
  expect(await fs.readFile(file, 'utf8')).toBe(data);
});

it('matches existing full-content receipts when paging a spilled Codex journal after restart', async () => {
  const { boot, received, control } = setup();
  const entries = turn('paged-turn');
  const all: AgentActivityEntry[] = [];
  for (let i = 0; i < 18; i++) {
    for (const entry of entries) {
      const r = { ...entry, 'gen_ai.step.id': 's' + i, 'gen_ai.response.id': 'r' + i,
        'event.id': entry['event.id'] + '-' + i, span_id: (i + 1).toString(16).padStart(16, '0') };
      if (i !== 17) delete r['gen_ai.turn.end'];
      if (r['event.name'] === 'llm.request') {
        r['gen_ai.input.messages'] = [{ role: 'user', parts: [{ type: 'text', content: 'x'.repeat(512 * 1024) }] }];
      }
      all.push(r);
    }
  }
  const first = boot();
  await first.output.sendBatch(all);
  expect(await first.journal.isAcknowledged(all[0])).toBe(false);
  const [metrics] = first.output.getTraceRuntimeSnapshot();
  expect(metrics.codex_recovery_records_total).toBe(all.length);
  expect(metrics.codex_deferred_bytes_total).toBeGreaterThan(8 * 1024 * 1024);
  expect(metrics.codex_largest_restore_step_bytes).toBeLessThan(1024 * 1024);
  expect(metrics.codex_restore_rss_max_bytes).toBeGreaterThan(0);
  expect(metrics.codex_convert_heap_max_bytes).toBeGreaterThan(0);
  expect(metrics.codex_export_rss_max_bytes).toBeGreaterThan(0);
  expect(metrics.codex_batch_fallback_total ?? 0).toBe(0);
  const receipts = await first.journal.delivery(codexTurnJournalGroupKey(all[0]), all);
  // The old whole-record digest must still find the successful target.
  const id = targetId('http://unused/a/v1/traces', { 'x-cms-workspace': 'secret' }, 'recovery-codex');
  const send = vi.fn(async () => false);
  expect(await receipts.deliver(id, [], send, true)).toBe(true);
  expect(send).not.toHaveBeenCalled();
  await first.stop();
  received.length = 0;
  control.fail = false;
  const retry = boot();
  await retry.output.start();
  expect(new Set(received)).toEqual(new Set(['b']));
  expect(await retry.journal.isAcknowledged(all[0])).toBe(true);
});
