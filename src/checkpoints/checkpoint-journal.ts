import { createHash } from 'node:crypto';
import { constants, createReadStream, promises as fs } from 'node:fs';
import type { InputState } from '../types/index.js';
import { writeTextFileAtomic } from '../utils/fs-utils.js';
import { changes, replay, type Edit } from './checkpoint-delta.js';

type Snapshot = Record<string, InputState>;
const MIN_SNAPSHOT = 64 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_COMMITS = 512;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

// Bind to the actual bytes, not a re-serialization of a deep-equal object:
// a no-op update can reorder keys without replacing the snapshot.
async function fingerprint(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function frame(value: unknown): Buffer {
  const text = JSON.stringify(value);
  return Buffer.from(digest(text) + ' ' + text + '\n');
}

/**
 * Single writer under collector.lock. The final LF commits one complete
 * StateStore revision (including deletes). Only the unterminated tail may be
 * discarded. Never start from a stale snapshot on a journal read/parse error.
 */
export class CheckpointJournal {
  private readonly path: string;
  private base = '';
  private bytes = 0;
  private count = 0;
  private snapshotBytes = 0;
  private sealed = false;

  constructor(private readonly file: string) {
    this.path = file + '.changes';
  }

  async recover(state: Snapshot | null): Promise<void> {
    this.base = '';
    this.sealed = false;
    this.bytes = this.count = 0;
    this.snapshotBytes = state ? (await fs.stat(this.file)).size : 0;
    let stat;
    try {
      stat = await fs.lstat(this.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES + 1024
      || !state || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('Invalid checkpoint journal or missing snapshot');
    }
    const buf = await fs.readFile(this.path);
    this.base = await fingerprint(this.file);
    const records: Edit[][] = [];
    let generation: string | undefined;
    let offset = 0;
    while (offset < buf.length) {
      const end = buf.indexOf(10, offset);
      if (end < 0) break;
      const body = buf.subarray(offset + 65, end);
      if (buf[offset + 64] !== 32 || digest(body) !== buf.toString('utf8', offset, offset + 64)) {
        throw new Error('Checkpoint journal checksum mismatch');
      }
      let record;
      try { record = JSON.parse(body.toString()); }
      catch { throw new Error('Invalid checkpoint journal JSON'); }
      if (!Array.isArray(record) || record.length !== 4 || record[0] !== 1 || typeof record[1] !== 'string'
        || record[2] !== records.length + 1 || (generation !== undefined && record[1] !== generation)) {
        throw new Error('Invalid checkpoint journal sequence');
      }
      generation = record[1];
      offset = end + 1;
      // A seal precedes the atomic replacement. A crash can leave either
      // snapshot alongside it. Only the exact old or new hash is acceptable.
      if (typeof record[3] === 'string') {
        if (offset !== buf.length) throw new Error('Invalid checkpoint seal');
        if (record[3] === this.base) {
          await fs.unlink(this.path);
          this.bytes = 0;
          return;
        }
        if (record[1] !== this.base) throw new Error('Checkpoint seal mismatch');
        break;
      }
      if (records.length >= MAX_COMMITS) throw new Error('Checkpoint journal exceeds record limit');
      records.push(record[3]);
      this.bytes = offset;
    }
    if (generation !== undefined && generation !== this.base) throw new Error('Checkpoint journal snapshot mismatch');
    for (const edits of records) replay(state, edits);
    this.count = records.length;
    if (!this.bytes) await fs.unlink(this.path);
    else if (this.bytes !== buf.length) await fs.truncate(this.path, this.bytes);
  }

  private async append(data: Buffer): Promise<void> {
    const flags = constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)
      | (this.bytes ? 0 : constants.O_CREAT);
    const handle = await fs.open(this.path, flags, 0o600);
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size < this.bytes) throw new Error('Checkpoint journal changed');
      // Discard a partial append or seal left by our own failed write.
      if (st.size !== this.bytes) await handle.truncate(this.bytes);
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  }

  async write(before: Snapshot, after: Snapshot, migration: boolean): Promise<void> {
    if (this.sealed) await this.retireSeal();
    if (!migration && this.snapshotBytes >= MIN_SNAPSHOT && this.count < MAX_COMMITS) {
      const edits = changes(before, after);
      if (edits) {
        if (!edits.length) return;
        this.base ||= await fingerprint(this.file);
        const data = frame([1, this.base, this.count + 1, edits]);
        const limit = Math.min(MAX_BYTES, Math.max(1024 * 1024, this.snapshotBytes));
        if (data.length < this.snapshotBytes && this.bytes + data.length <= limit) {
          await this.append(data);
          this.bytes += data.length;
          this.count++;
          return;
        }
      }
    }
    await this.snapshot(after);
    // The rename is the commit point. If the old journal cannot be removed
    // yet, the new state is still durable. Retry cleanup before any append
    // and require it to succeed before handing off to a legacy reader.
    if (this.sealed) await this.retireSeal().catch(() => {});
  }

  async compact(state: Snapshot): Promise<void> {
    if (this.bytes) await this.snapshot(state);
    if (this.sealed) await this.retireSeal();
  }

  private async retireSeal(): Promise<void> {
    await fs.unlink(this.path);
    this.sealed = false;
  }

  private async snapshot(state: Snapshot): Promise<void> {
    const text = JSON.stringify(state) + '\n';
    if (this.bytes) await this.append(frame([1, this.base, this.count + 1, digest(text)]));
    await writeTextFileAtomic(this.file, text, { mode: 0o600 });
    this.sealed = this.bytes > 0;
    this.base = '';
    this.bytes = this.count = 0;
    this.snapshotBytes = Buffer.byteLength(text);
  }
}
