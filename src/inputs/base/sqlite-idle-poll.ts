import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileIdentity } from '../../utils/file-identity.js';

const FIRST_RECHECK_MS = 60_000;
const MAX_RECHECK_MS = 15 * 60_000;

function stamp(file: Stats): string {
  return [fileIdentity(file), file.size, file.mtimeMs, file.ctimeMs].join(':');
}

async function fingerprint(path: string, known?: Stats) {
  const db = known ?? await stat(path);
  if (!db.isFile()) throw new Error('Not a database file');
  // Readers can touch -shm and create an empty WAL. Neither carries new rows.
  const wal = await stat(path + '-wal').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  return [path, stamp(db), wal?.size ? stamp(wal) : null];
}

/** One volatile hint per serialized input. Cursors must be immutable. */
export class SqliteIdlePoll {
  private last?: { cursor: unknown; signature: string; at: number; delay: number; checked: number };

  reset(): void { this.last = undefined; }

  /**
   * Sample before SQL, so a write racing the query invalidates the next poll.
   * Only mark a successful empty read (or a rotation of stalled work) idle.
   * A failed, partial or abandoned read leaves no hint.
   */
  async probe(path: string, cursor: unknown, options: { stat?: Stats; relatedDb?: string; pending?: number } = {}) {
    const previous = this.last;
    this.reset();
    const pending = options.pending ?? 0;
    const now = Date.now();
    const signature = await Promise.all([
      fingerprint(path, options.stat),
      options.relatedDb && fingerprint(options.relatedDb),
    ]).then(parts => JSON.stringify(parts), () => undefined);
    const same = previous && previous.cursor === cursor && previous.signature === signature;
    const complete = same && previous.checked >= pending;
    if (complete && now >= previous.at && now - previous.at < previous.delay) {
      this.last = previous;
      return { skip: true } as const;
    }
    // Periodically query even on coarse timestamps. An unchanged pending
    // queue must make a full rotation before the next backoff starts.
    const delay = same ? Math.min(MAX_RECHECK_MS, previous.delay * (complete ? 2 : 1)) : FIRST_RECHECK_MS;
    const checked = same && !complete ? previous.checked : 0;
    return {
      skip: false,
      markIdle: (next = cursor, visited = 0) => {
        if (signature) this.last = { cursor: next, signature, at: now, delay, checked: checked + visited };
      },
    } as const;
  }

  async readRows<T>(path: string, cursor: string | number, read: () => Promise<T[]>): Promise<T[]> {
    const poll = await this.probe(path, cursor);
    if (poll.skip) return [];
    const rows = await read();
    if (rows.length === 0) poll.markIdle();
    return rows;
  }
}
