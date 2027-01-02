import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteIdlePoll } from '../../../src/inputs/base/sqlite-idle-poll.js';

let root: string;
let db: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-idle-'));
  db = path.join(root, 'test.db');
  await fs.writeFile(db, 'db');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('backs off only confirmed empty reads, bounds the delay and rechecks on clock rollback', async () => {
  const idle = new SqliteIdlePoll();
  const read = vi.fn(async () => [] as number[]);
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const poll = () => idle.readRows(db, 0, read);
  await poll();
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    read.mockClear();
    now += minutes * 60_000 - 1;
    await poll();
    expect(read).not.toHaveBeenCalled();
    now++;
    await poll();
    expect(read).toHaveBeenCalledTimes(1);
  }
  now -= 5000;
  await poll();
  expect(read).toHaveBeenCalledTimes(2);
});

it('ignores reader echoes but detects a changing WAL, a DB replacement and a restored cursor', async () => {
  const idle = new SqliteIdlePoll();
  const read = vi.fn(async () => []);
  const poll = (cursor = 1) => idle.readRows(db, cursor, read);
  await poll();
  await fs.writeFile(db + '-shm', 'reader');
  await fs.writeFile(db + '-wal', '');
  await poll();
  expect(read).toHaveBeenCalledTimes(1);
  await fs.writeFile(db + '-wal', 'abc');
  await poll();
  await fs.utimes(db + '-wal', 1, 1);
  await poll();
  await fs.unlink(db + '-wal');
  await poll();
  await fs.rename(db, db + '.old');
  await fs.writeFile(db, 'db');
  await poll();
  await poll(0);
  expect(read).toHaveBeenCalledTimes(6);
});

it('does not cache a failed query, nonempty page, missing file, or concurrent append', async () => {
  const idle = new SqliteIdlePoll();
  const read = vi.fn(async () => [] as number[]);
  const poll = () => idle.readRows(db, 1, read);
  read.mockRejectedValueOnce(new Error('locked')).mockResolvedValueOnce([2])
    .mockImplementationOnce(async () => { await fs.appendFile(db, 'write'); return []; });
  await expect(poll()).rejects.toThrow('locked');
  expect(await poll()).toEqual([2]);
  await poll();
  await poll();
  await poll();
  expect(read).toHaveBeenCalledTimes(4);
  await fs.unlink(db);
  await poll();
  await poll();
  expect(read).toHaveBeenCalledTimes(6);
});
