import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JournalRecovery, JournalReplay } from '../../../src/flushers/journal-recovery.js';
import { exportFailure, isRetryableFailure } from '../../../src/flushers/trace-delivery.js';

let root: string;
const key = 'a'.repeat(64);
const path = () => join(root, 'codex-turn-' + key + '.jsonl');
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'pilot-upgrade-')); });
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

it('exempts only the original bytes of an oversized installation across repeated starts', async () => {
  await fs.writeFile(path(), 'a'.repeat(1024));
  const upgrade = new JournalRecovery(root);
  await upgrade.plan(512);
  expect(upgrade.charged(key, await fs.stat(path()))).toBe(0);
  const marker = join(root, 'legacy-bytes-v1.json');
  const original = await fs.readFile(marker, 'utf8');
  for (let n = 1; n <= 3; n++) {
    await fs.appendFile(path(), 'b'.repeat(100));
    const restart = new JournalRecovery(root);
    await restart.plan(512);
    expect(restart.charged(key, await fs.stat(path()))).toBe(n * 100);
    expect(await fs.readFile(marker, 'utf8')).toEqual(original);
  }
  // Explicit operator budgets are hard caps even after a previous migration.
  const strict = new JournalRecovery(root);
  await strict.plan();
  expect(strict.charged(key, await fs.stat(path()))).toBe(1324);
  await fs.rename(path(), join(root, 'retired'));
  await fs.writeFile(path(), 'x'.repeat(45));
  const next = new JournalRecovery(root);
  await next.plan(512);
  expect(next.charged(key, await fs.stat(path()))).toBe(45);
  expect(await fs.readdir(root)).not.toContain('legacy-bytes-v1.json');
});

it('charges replacement bytes after a torn legacy tail is repaired and restarted', async () => {
  await fs.writeFile(path(), 'a'.repeat(600) + '\n' + 'b'.repeat(50));
  const upgrade = new JournalRecovery(root);
  await upgrade.plan(512);
  await upgrade.limitPrefix(key, await fs.stat(path()), 601);
  await fs.truncate(path(), 601);
  await fs.appendFile(path(), 'c'.repeat(100));
  const next = new JournalRecovery(root);
  await next.plan(512);
  expect(next.charged(key, await fs.stat(path()))).toBe(100);
});

it('does not count the journal metadata, unrelated files or small backlogs as inherited', async () => {
  await fs.writeFile(join(root, 'codex-other.jsonl'), 'x'.repeat(2048));
  await fs.writeFile(path(), 'a'.repeat(512));
  const upgrade = new JournalRecovery(root);
  expect(await upgrade.plan(512)).toBeUndefined();
  expect(upgrade.charged(key, await fs.stat(path()))).toBe(512);
  expect(await fs.readdir(root)).toHaveLength(2);
});

it('paces recovery, respects live work, backs off failures and stops between turns', async () => {
  vi.useFakeTimers();
  let busy = true;
  const seen: string[] = [];
  const replay = new JournalReplay(() => busy, async key => {
    seen.push(key);
    if (key === 'failed') throw new Error('temporary read error');
  });
  replay.defer(['claimed', 'failed', 'next']);
  replay.claim('claimed');
  await vi.advanceTimersByTimeAsync(1000);
  expect(seen).toEqual([]);
  busy = false;
  await vi.advanceTimersByTimeAsync(1100);
  expect(seen).toEqual(['failed', 'next']);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(seen).toEqual(['failed', 'next', 'failed']);
  await replay.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(seen).toHaveLength(3);
});

it('keeps gRPC status codes without leaking details and retries only transient failures', () => {
  const denied = Object.assign(new Error('secret'), { code: 7, details: 'secret' });
  expect(exportFailure(1, denied, 'grpc')).toEqual({ code: 1, grpcStatus: 7, message: 'gRPC 7' });
  expect(exportFailure(1, denied)).toEqual({ code: 1, message: 'export failed' });
  const statuses = Array.from({ length: 16 }, (_, i) => i + 1);
  expect(statuses.filter(grpcStatus => isRetryableFailure({ grpcStatus }))).toEqual([1, 4, 10, 11, 14, 15]);
});

it('only automatically retries the OTLP retryable HTTP statuses', () => {
  const statuses = Array.from({ length: 200 }, (_, i) => 400 + i);
  expect(statuses.filter(httpStatus => isRetryableFailure({ httpStatus }))).toEqual([408, 429, 502, 503, 504]);
});

it('retains safe HTTP and network classifications without error bodies or credentials', () => {
  const e = new Error('access token should not be printed');
  expect(exportFailure(1, Object.assign(e, { code: 403, data: 'secret' }))).toEqual({
    code: 1, httpStatus: 403, message: 'HTTP 403',
  });
  expect(exportFailure(1, new Error('', { cause: { code: 'ECONNREFUSED' } }))).toEqual({
    code: 1, networkCode: 'ECONNREFUSED', message: 'ECONNREFUSED',
  });
  expect(exportFailure(1, new Error(''))).toEqual({ code: 1, message: 'export failed' });
});

it('wakes for a new failure while an older turn is on a longer backoff', async () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const replay = new JournalReplay(() => false, async key => {
    seen.push(key);
    if (key === 'older') throw new Error('transient');
  });
  replay.retry('older');
  await vi.advanceTimersByTimeAsync(32_000);
  replay.retry('new');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(seen).toEqual(['older', 'new']);
  await replay.stop();
});

it('retires old backfill credits without opening a second shared pool', async () => {
  await fs.writeFile(path(), 'a'.repeat(1024));
  const stat = await fs.stat(path());
  const marker = join(root, 'legacy-bytes-v1.json');
  await fs.writeFile(marker, JSON.stringify({ [key]: {
    ino: stat.ino, birth: stat.birthtimeMs, size: 900, backfill: true,
  } }));
  const recovery = new JournalRecovery(root);
  await recovery.plan(568, 520);
  expect(recovery.charged(key, stat)).toBe(520);
  await fs.appendFile(path(), 'more');
  const restart = new JournalRecovery(root);
  await restart.plan(568, 520);
  expect(restart.charged(key, await fs.stat(path()))).toBe(524);
  expect(await fs.readFile(marker, 'utf8')).not.toContain('backfill');
});
