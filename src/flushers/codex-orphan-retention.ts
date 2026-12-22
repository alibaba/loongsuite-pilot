import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { deliveryFile } from './trace-delivery.js';
import { sourceHash, type RolloutProbe } from '../inputs/codex-transcript/rollout-probe.js';
import { join } from 'node:path';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('CodexOrphanRetention');
const DAY = 86_400_000;
// Both deadlines run from the first confirmed absence.
const QUARANTINE = 3 * DAY;
const DEFAULT_RETENTION_DAYS = 7;
const HASH = /^[a-f0-9]{64}$/;

interface Missing {
  source: string;
  since: number;
  signature: string;
  bytes: number;
  isolated: boolean;
}

/** Journal bytes remain in place, charged against the disk cap. Only a
 * verified absence of a known rollout can start the retention clock. */
export class CodexOrphanRetention {
  private readonly missing = new Map<string, Missing>();
  private readonly sources = new Map<string, string>();
  private readonly manifest: string;
  private dirty = false;
  private nextCheck = 0;
  private readonly expireAfter: number;
  private dropped = 0;
  private droppedBytes = 0;

  constructor(private readonly dir: string) {
    this.manifest = join(dir, 'codex-orphans-v1.json');
    const days = Number(process.env.LOONGSUITE_CODEX_ORPHAN_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS);
    this.expireAfter = Number.isSafeInteger(days) && days >= DEFAULT_RETENTION_DAYS ? days * DAY : Infinity;
  }

  due(): boolean { return Date.now() >= this.nextCheck && (this.sources.size > 0 || this.dirty); }

  private async version(key: string) {
    const stat = await fs.lstat(join(this.dir, 'codex-turn-' + key + '.jsonl'));
    if (!stat.isFile()) return;
    return { signature: [stat.dev, stat.ino, stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs, stat.size].join('/'),
      bytes: stat.size };
  }

  async restore(): Promise<string[]> {
    let saved: Record<string, Missing>;
    try {
      const stat = await fs.lstat(this.manifest);
      if (!stat.isFile()) return [];
      saved = JSON.parse(await fs.readFile(this.manifest, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('Ignoring unreadable Codex retention metadata');
      return [];
    }
    const isolated: string[] = [];
    for (const [key, m] of Object.entries(saved ?? {})) {
      if (!HASH.test(key) || !m || !HASH.test(m.source) || !Number.isSafeInteger(m.since)
        || m.since <= 0 || m.since > Date.now() || typeof m.isolated !== 'boolean') continue;
      const current = await this.version(key).catch(() => undefined);
      if (!current || current.signature !== m.signature || current.bytes !== m.bytes) continue;
      this.missing.set(key, m);
      this.sources.set(key, m.source);
      if (m.isolated) isolated.push(key);
    }
    return isolated;
  }

  track(key: string, session: string): void {
    if (!this.sources.has(key)) this.sources.set(key, sourceHash(session));
  }

  forget(key: string): void {
    this.sources.delete(key);
    if (this.missing.delete(key)) this.dirty = true;
  }

  matches(key: string, session: string): boolean { return this.sources.get(key) === sourceHash(session); }

  isolated(key: string): boolean { return this.missing.get(key)?.isolated === true; }

  snapshot() {
    let count = 0, bytes = 0;
    for (const m of this.missing.values()) {
      if (m.isolated) { count++; bytes += m.bytes; }
    }
    if (!count && !this.dropped) return;
    return {
      codex_quarantined_turns: count, codex_quarantined_bytes: bytes,
      codex_evicted_turns_total: this.dropped, codex_evicted_bytes_total: this.droppedBytes,
      ...(this.dropped ? { codex_eviction_reason: 'rollout_missing' } : {}),
    };
  }

  // Called only on complete source discovery.
  // No extra poller, no directory walk and no payload reads on idle checks.
  async check(probe: RolloutProbe, expire: (key: string, unchanged: () => Promise<boolean>) => Promise<boolean>): Promise<void> {
    const now = Date.now();
    if (!this.due()) return;
    this.nextCheck = now + 3600_000;
    for (const [key, source] of this.sources) {
      const status = await probe(source);
      const previous = this.missing.get(key);
      if (status !== 'missing') {
        if (previous && this.missing.delete(key)) this.dirty = true;
        continue;
      }
      const current = await this.version(key).catch(() => undefined);
      if (!current) { this.forget(key); continue; }
      if (!previous || current.signature !== previous.signature || previous.since > now) {
        this.missing.set(key, { ...current, source, since: now, isolated: false });
        this.dirty = true;
        continue;
      }
      const age = now - previous.since;
      if (age < QUARANTINE) continue;
      if (!previous.isolated) {
        previous.isolated = true;
        this.dirty = true;
        logger.warn('Quarantined incomplete Codex turn with missing rollout', { bytes: current.bytes });
        continue;
      }
      if (age < this.expireAfter) continue;
      // Receipts are evidence of delivery work, never orphan cleanup targets.
      const noReceipt = async () => fs.lstat(deliveryFile(this.dir, key))
        .then(() => false, error => error.code === 'ENOENT');
      if (!await noReceipt() || !await expire(key, async () =>
        this.missing.get(key) === previous && await probe(source) === 'missing' && await noReceipt()
        && (await this.version(key))?.signature === previous.signature)) continue;
      this.forget(key);
      this.dropped++;
      this.droppedBytes += current.bytes;
      logger.warn('Expired incomplete Codex turn', { reason: 'rollout_missing', bytes: current.bytes });
    }
    if (!this.dirty) return;
    if (!this.missing.size) await fs.rm(this.manifest, { force: true });
    else {
      const tmp = join(this.dir, '.' + randomUUID() + '.tmp');
      try {
        await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(this.missing)), { mode: 0o600, flag: 'wx' });
        await fs.rename(tmp, this.manifest);
      } finally { await fs.rm(tmp, { force: true }); }
    }
    this.dirty = false;
  }
}
