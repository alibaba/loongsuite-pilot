import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('JournalRecovery');
const MiB = 1024 * 1024;
const migrationFile = 'legacy-bytes-v1.json';

interface Prefix { size: number; ino: number; birth: number; backfill?: boolean }

/**
 * Keep old turn files at their original paths for late continuations and rollback.
 * Only the bytes present at the first over-budget upgrade get an exemption.
 * Recomputing the allowance at every boot would allow unlimited growth.
 */
export class JournalRecovery {
  private legacy = new Map<string, Prefix>();
  private recorded = false;
  private candidates?: Map<string, Prefix>;
  private startup?: Map<string, Prefix>;
  private granted = 0;

  constructor(private readonly dir: string) {}

  charged(key: string, file: Stats): number {
    const candidate = this.startup?.get(key) ?? this.candidates?.get(key);
    if (candidate && (file.ino !== candidate.ino || file.birthtimeMs !== candidate.birth)) {
      this.forget(key);
    } else if (candidate) {
      candidate.size = Math.min(candidate.size, file.size);
    }
    const prefix = this.legacy.get(key);
    if (!prefix || file.ino !== prefix.ino || file.birthtimeMs !== prefix.birth) return file.size;
    return Math.max(0, file.size - prefix.size);
  }

  // Publish a shorter exemption before repairing a torn legacy line. Otherwise
  // the next append could become exempt again after a restart.
  async limitPrefix(key: string, file: Stats, length: number): Promise<void> {
    const candidate = this.startup?.get(key) ?? this.candidates?.get(key);
    if (candidate) candidate.size = Math.min(candidate.size, length);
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

  private async savePrefixes(prefixes = this.legacy): Promise<void> {
    const tmp = join(this.dir, '.' + randomUUID() + '.tmp');
    try {
      const file = await fs.open(tmp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(Object.fromEntries(prefixes)));
        await file.sync();
      } finally { await file.close(); }
      await fs.rename(tmp, join(this.dir, migrationFile));
      this.recorded = true;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  get checkingOwners(): boolean { return !!this.candidates; }

  forget(key: string): void {
    this.candidates?.delete(key);
    this.startup?.delete(key);
  }

  canBackfill(key: string): boolean { return !!this.startup?.has(key); }

  // A native rollout can have many ordinary batches between the durable
  // cursor and its terminal. Freeze only verified, pre-start Codex bytes.
  // Charge every subsequent append, including across process restarts.
  async reserveBackfill(owners: ReadonlyMap<string, string>, maxCredit: number): Promise<number> {
    if (!this.startup) return 0;
    const saved = new Map(this.legacy);
    let credit = 0;
    for (const [key, file] of this.startup) {
      if (owners.get(key) !== 'codex') continue;
      const old = saved.get(key)?.size ?? 0;
      const extra = Math.min(maxCredit - this.granted - credit, file.size - old);
      if (extra <= 0) continue;
      saved.set(key, { size: old + extra, ino: file.ino, birth: file.birth, backfill: true });
      credit += extra;
      if (this.granted + credit === maxCredit) break;
    }
    if (!credit) return 0;
    await this.savePrefixes(saved);
    this.legacy = saved;
    this.granted += credit;
    this.candidates = undefined;
    // Live input can arrive before background replay has classified large
    // files. Keep the original inventory for later verified prefixes only.
    for (const key of saved.keys()) this.startup.delete(key);
    if (this.granted === maxCredit || !this.startup.size) this.startup = undefined;
    logger.warn('Reserved space for native Codex rollout recovery', { bytes: credit });
    return credit;
  }

  finishClassification(): void { this.candidates = undefined; }

  // Called in the journal's write queue, only after verified producers alone
  // exceed the shared pool. Keep their private allowances charged and exempt
  // just enough old bytes to restore close-out room. Unclassified bytes still
  // count against the shared pool, never against another producer's reserve.
  async restoreCloseOut(
    owners: ReadonlyMap<string, string>, sharedLimit: number, reserve: number,
  ): Promise<Map<string, number> | undefined> {
    if (!this.candidates) return;
    const byOwner = new Map<string, number>();
    let unknown = 0;
    for (const [key, file] of this.candidates) {
      const owner = owners.get(key);
      if (owner) byOwner.set(owner, (byOwner.get(owner) ?? 0) + file.size);
      else unknown += file.size;
    }
    let confirmed = 0;
    for (const [owner, bytes] of byOwner) {
      const charge = Math.max(0, bytes - reserve);
      byOwner.set(owner, charge);
      confirmed += charge;
    }
    if (confirmed <= sharedLimit) return;

    // At least one producer has used its full reserve. With six producers the
    // most we can discount is therefore 568 - 512 - 8 = 48 MiB.
    const excess = confirmed + unknown - sharedLimit;
    let remaining = excess;
    const saved = new Map<string, Prefix>();
    const credits = new Map<string, number>();
    for (const [key, file] of this.candidates) {
      const owner = owners.get(key);
      if (!owner) continue;
      const available = byOwner.get(owner)!;
      const size = Math.min(remaining, file.size, available);
      if (!size) continue;
      saved.set(key, { size, ino: file.ino, birth: file.birth });
      credits.set(owner, (credits.get(owner) ?? 0) + size);
      byOwner.set(owner, available - size);
      remaining -= size;
      if (!remaining) break;
    }
    await this.savePrefixes(saved);
    this.legacy = saved;
    this.candidates = undefined;
    logger.warn('Restored close-out capacity for inherited trace backlog', { bytes: excess });
    return credits;
  }

  // Mark the first use before appending. Restart must never turn newly
  // borrowed close-out space into a fresh migration allowance.
  async markCloseOut(): Promise<void> {
    if (!this.recorded) await this.savePrefixes();
    this.candidates = undefined;
  }

  /** Metadata only. Never deserialize an oversized journal on the startup path. */
  async plan(defaultLimit?: number, ordinaryLimit = defaultLimit, sharedLimit?: number): Promise<string[] | undefined> {
    const files = await fs.readdir(this.dir, { withFileTypes: true }).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const sizes = new Map<string, Prefix & { mtimeMs: number }>();
    let bytes = 0;
    for (const file of files) {
      const match = /^codex-turn-([a-f0-9]{64})\.jsonl$/.exec(file.name);
      if (!file.isFile() || !match) continue;
      const stat = await fs.lstat(join(this.dir, file.name));
      if (!stat.isFile()) continue;
      sizes.set(match[1], { size: stat.size, ino: stat.ino, birth: stat.birthtimeMs, mtimeMs: stat.mtimeMs });
      bytes += stat.size;
    }

    const manifest = join(this.dir, migrationFile);
    const existing = files.find(file => file.name === migrationFile);
    if (existing && defaultLimit !== undefined) {
      if (!existing.isFile()) throw new Error('Invalid pending trace migration file');
      const saved: Record<string, Prefix> = JSON.parse(await fs.readFile(manifest, 'utf8'));
      for (const [key, stat] of sizes) {
        const p = saved[key];
        if (p && p.ino === stat.ino && p.birth === stat.birth &&
          Number.isSafeInteger(p.size) && p.size > 0) this.legacy.set(key, p);
      }
      // An empty manifest marks legitimate use of the close-out reserve.
      if (!this.legacy.size && bytes <= (ordinaryLimit ?? defaultLimit)) await fs.unlink(manifest);
      else this.recorded = true;
    } else if (defaultLimit !== undefined && bytes > defaultLimit) {
      // Publish before accepting even one new event. A failed migration is retryable.
      for (const [key, stat] of sizes) {
        this.legacy.set(key, { size: stat.size, ino: stat.ino, birth: stat.birth });
      }
      await this.savePrefixes();
      logger.warn('Preserved oversized trace journal for background recovery', { bytes, files: sizes.size, defaultLimit });
    } else if (ordinaryLimit !== undefined && bytes > ordinaryLimit) {
      // A mixed backlog can fit even when a single producer would be over
      // budget. Reuse the normal replay's verified owners, never scan payloads here.
      this.candidates = sizes;
    }

    if (sharedLimit !== undefined && defaultLimit !== undefined && bytes >= sharedLimit && bytes <= defaultLimit
      && ![...this.legacy.values()].some(prefix => prefix.backfill)) {
      this.startup = sizes;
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
