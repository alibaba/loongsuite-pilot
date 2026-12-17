import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('JournalRecovery');
const MiB = 1024 * 1024;
const migrationFile = 'legacy-bytes-v1.json';

interface Prefix { size: number; ino: number; birth: number }

/**
 * Keep old turn files at their original paths for late continuations and rollback.
 * Only the bytes present at the first over-budget upgrade get an exemption.
 * Recomputing the allowance at every boot would allow unlimited growth.
 */
export class JournalRecovery {
  private readonly legacy = new Map<string, Prefix>();

  constructor(private readonly dir: string) {}

  charged(key: string, file: Stats): number {
    const prefix = this.legacy.get(key);
    if (!prefix || file.ino !== prefix.ino || file.birthtimeMs !== prefix.birth) return file.size;
    return Math.max(0, file.size - prefix.size);
  }

  // Publish a shorter exemption before repairing a torn legacy line. Otherwise
  // the next append could become exempt again after a restart.
  async limitPrefix(key: string, file: Stats, length: number): Promise<void> {
    const prefix = this.legacy.get(key);
    if (!prefix || file.ino !== prefix.ino || file.birthtimeMs !== prefix.birth || length >= prefix.size) return;
    this.legacy.set(key, { ...prefix, size: length });
    try {
      await this.savePrefixes();
    } catch (error) {
      this.legacy.set(key, prefix);
      throw error;
    }
  }

  private async savePrefixes(): Promise<void> {
    const tmp = join(this.dir, '.' + randomUUID() + '.tmp');
    try {
      const file = await fs.open(tmp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(Object.fromEntries(this.legacy)));
        await file.sync();
      } finally { await file.close(); }
      await fs.rename(tmp, join(this.dir, migrationFile));
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /** Metadata only. Never deserialize an oversized journal on the startup path. */
  async plan(defaultLimit?: number): Promise<string[] | undefined> {
    const files = await fs.readdir(this.dir, { withFileTypes: true }).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const sizes = new Map<string, Stats>();
    let bytes = 0;
    for (const file of files) {
      const match = /^codex-turn-([a-f0-9]{64})\.jsonl$/.exec(file.name);
      if (!file.isFile() || !match) continue;
      const stat = await fs.lstat(join(this.dir, file.name));
      if (!stat.isFile()) continue;
      sizes.set(match[1], stat);
      bytes += stat.size;
    }

    const manifest = join(this.dir, migrationFile);
    const existing = files.find(file => file.name === migrationFile);
    if (existing && defaultLimit !== undefined) {
      if (!existing.isFile()) throw new Error('Invalid pending trace migration file');
      const saved: Record<string, Prefix> = JSON.parse(await fs.readFile(manifest, 'utf8'));
      for (const [key, stat] of sizes) {
        const p = saved[key];
        if (p && p.ino === stat.ino && p.birth === stat.birthtimeMs &&
          Number.isSafeInteger(p.size) && p.size > 0) this.legacy.set(key, p);
      }
      if (this.legacy.size === 0) await fs.unlink(manifest);
    } else if (defaultLimit !== undefined && bytes > defaultLimit) {
      // Publish before accepting even one new event. A failed migration is retryable.
      for (const [key, stat] of sizes) {
        this.legacy.set(key, { size: stat.size, ino: stat.ino, birth: stat.birthtimeMs });
      }
      await this.savePrefixes();
      logger.warn('Preserved oversized trace journal for background recovery', { bytes, files: sizes.size, defaultLimit });
    }

    if (bytes < 128 * MiB && sizes.size < 512) return undefined;
    return [...sizes.keys()].sort((a, b) => sizes.get(a)!.mtimeMs - sizes.get(b)!.mtimeMs);
  }
}

interface Retry {
  group?: string;
  due: number;
  attempts: number;
  rejectedTargets?: ReadonlySet<string>;
}

/** One turn at a time, with live traffic taking priority between turns.
 * Queue entries contain no events. The original journal survives process exit. */
export class JournalReplay {
  private readonly queue = new Map<string, Retry>();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private current?: { key: string; item: Retry; failed?: boolean };
  private wakeAt = Infinity;
  private stopped = false;

  constructor(
    private readonly busy: () => boolean,
    private readonly replay: (key: string, group?: string) => Promise<void>,
  ) {}

  defer(keys: string[]): void {
    for (const key of keys) this.queue.set(key, { due: 0, attempts: 0 });
    this.schedule(100);
  }

  retry(key: string, group?: string, failure?: { rejectedTargets?: ReadonlySet<string>; retryable?: boolean }): void {
    if (this.stopped) return;
    const active = this.current?.key === key ? this.current : undefined;
    if (active) active.failed = true;
    // If only permanent HTTP rejections remain, the journal itself is the
    // restart queue. Never retain the payload or poll it while waiting for repair.
    if (failure?.rejectedTargets?.size && !failure.retryable) return;
    const rejectedTargets = failure?.rejectedTargets ?? active?.item.rejectedTargets;
    const attempts = (active?.item.attempts ?? 0) + 1;
    const delay = Math.min(30 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 6));
    this.queue.set(key, { group, attempts, due: Date.now() + delay, rejectedTargets });
    this.schedule(delay);
  }

  // A live continuation rehydrates its own prefix. Do not replay it twice.
  claim(key: string): void { this.queue.delete(key); }

  replaying(key: string): Readonly<Retry> | undefined {
    return this.current?.key === key ? this.current.item : undefined;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.queue.clear();
    await this.active;
  }

  private schedule(delay: number): void {
    if (this.active || this.stopped || !this.queue.size) return;
    // A new failure may be due well before the current backoff expires.
    const wakeAt = Date.now() + delay;
    if (this.timer && this.wakeAt <= wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = wakeAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.busy()) return this.schedule(100);
      const now = Date.now();
      let wait = Infinity;
      for (const [key, item] of this.queue) {
        if (item.due > now) {
          wait = Math.min(wait, item.due - now);
          continue;
        }
        this.queue.delete(key);
        this.current = { key, item };
        this.active = this.replay(key, item.group).catch(() => {
          logger.warn('Pending trace replay failed, retaining journal for retry');
          this.retry(key, item.group);
        }).finally(() => {
          const failed = this.current?.failed;
          this.active = undefined;
          this.current = undefined;
          // Bound repeated conversion and failed-log writes during an outage.
          this.schedule(failed ? 1000 : 100);
        });
        return;
      }
      if (Number.isFinite(wait)) this.schedule(wait);
    }, delay);
    this.timer.unref();
  }
}
