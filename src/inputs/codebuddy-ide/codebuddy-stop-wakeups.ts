import { constants, watch, type Dir, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { dict, epochMs, NATIVE_FILE_ID, WORKSPACE_ID } from './codebuddy-source.js';
import type { CodeBuddyEdition } from './codebuddy-edition.js';

const SLOT = /^(?:[a-f0-9]{2}|[a-f0-9]{32})\.json$/;
const TEMPORARY = /^\.wakeup-[a-f0-9-]{36}\.tmp$/;
const RETRY_WINDOW_MS = 75_000;
const ROLLOUT_WINDOW_MS = 7 * 86_400_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;
// Match the Hook writer: a single native project component can contain interior dots.
const PROJECT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,254}$/;
const MAX_VERSIONS = 8192;
const MAX_BYTES = 1024;

export interface CodeBuddyStopNotice {
  edition?: CodeBuddyEdition;
  account: string;
  workspace: string;
  session: string;
  request: string;
  at: number;
}

export interface CodeBuddyRolloutNotice {
  edition?: CodeBuddyEdition;
  project: string;
  session: string;
  request: string;
  at: number;
  stop: boolean;
}

type Notice = CodeBuddyStopNotice | CodeBuddyRolloutNotice;
const longLived = (n: Notice) => 'project' in n || n.edition !== undefined;
const lifetime = (n: Notice) => longLived(n) ? ROLLOUT_WINDOW_MS : RETRY_WINDOW_MS;

interface Pending {
  slot: string;
  notice: Notice;
  next: number;
  backoff: number;
}

function noticeFrom(value: unknown, slot: string): Notice | undefined {
  const rec = dict(value);
  if (!rec) return undefined;
  const { account, workspace, session, request } = rec;
  const at = epochMs(rec.at);
  if (typeof session !== 'string' || !NATIVE_FILE_ID.test(session)
    || typeof request !== 'string' || !NATIVE_FILE_ID.test(request) || at === undefined) return undefined;
  const edition = rec.edition === 'cn' || rec.edition === 'intl' ? rec.edition : undefined;
  const routed = rec.schema === 3 && edition !== undefined && slot.length === 37;
  if ((routed || (rec.schema === 2 && rec.edition === undefined && slot.length === 37))
    && typeof rec.project === 'string' && PROJECT.test(rec.project) && typeof rec.stop === 'boolean') {
    return { edition, project: rec.project, session, request, at, stop: rec.stop };
  }
  if (!(routed || (rec.schema === 1 && rec.edition === undefined && slot.length === 7))
    || rec.project !== undefined || typeof account !== 'string' || !NATIVE_FILE_ID.test(account)
    || typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace)) return undefined;
  return { edition, account, workspace, session, request, at };
}

/** Bounded inbox for hints only. It deliberately has no source cursor/ACK. */
export class CodeBuddyStopWakeups {
  private readonly pending = new Map<string, Pending>();
  private readonly dirty = new Set<string>();
  private readonly versions = new Map<string, { value: string; expires: number }>();
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private rescan = true;
  private dirVersion = '';
  private sweptAt = 0;
  private catalog?: Dir;

  constructor(private readonly dir: string, private readonly signal: () => void) {}

  async start(): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(this.dir)).isDirectory()) return;
      this.watcher = watch(this.dir, { persistent: false }, (_event, name) => {
        if (!name) this.rescan = true;
        else if (SLOT.test(name)) {
          if (this.dirty.size < 1024) this.dirty.add(name);
          else this.rescan = true;
        }
        else return;
        this.signal();
      });
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = undefined; });
    } catch { /* periodic native history still works */ }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.dirty.clear();
    this.versions.clear();
    void this.catalog?.close().catch(() => {});
    this.catalog = undefined;
    this.rescan = true;
    this.dirVersion = '';
    this.sweptAt = 0;
  }

  async due(now: number, periodic: boolean, limit: number): Promise<Pending[]> {
    if (periodic || this.rescan) await this.discover(now);
    for (const slot of [...this.dirty]) {
      this.dirty.delete(slot);
      await this.loadSlot(slot, now);
    }
    for (const [slot, item] of this.pending) {
      if (item.notice.at + lifetime(item.notice) < now) this.pending.delete(slot);
    }
    return [...this.pending.values()].filter(item => item.next <= now)
      .sort((left, right) => left.next - right.next).slice(0, limit);
  }

  again(item: Pending, now: number): void {
    item.next = now + item.backoff;
    item.backoff = Math.min(item.backoff * 2, longLived(item.notice) && now - item.notice.at > RETRY_WINDOW_MS ? 30_000 : 4000);
  }

  complete(item: Pending): void { this.pending.delete(item.slot); }

  plan(now: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const next = Math.min(...[...this.pending.values()].map(item => item.next));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.signal(); }, Math.max(100, next - now));
    this.timer.unref();
  }

  private async discover(now: number): Promise<void> {
    try {
      if (!this.catalog) {
        const stat = await fs.lstat(this.dir);
        if (!stat.isDirectory()) return;
        const version = [stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
        if (!this.rescan && version === this.dirVersion && now - this.sweptAt < SWEEP_INTERVAL_MS) return;
        this.catalog = await fs.opendir(this.dir);
        this.dirVersion = version;
        this.sweptAt = now;
        this.rescan = false;
      }
      // Continue across polling cycles rather than never visiting entries
      // after a fixed directory prefix in larger IDE installations.
      for (let visited = 0; visited < 256; visited++) {
        const entry = await this.catalog.read();
        if (!entry) { await this.catalog.close(); this.catalog = undefined; return; }
        if (!entry.isFile()) continue;
        if (SLOT.test(entry.name)) this.dirty.add(entry.name);
        else if (TEMPORARY.test(entry.name)) {
          const file = path.join(this.dir, entry.name);
          const age = await fs.lstat(file).then(s => now - s.mtimeMs, () => 0);
          if (age > 5 * 60_000) await fs.unlink(file).catch(() => {});
        }
      }
    } catch {
      void this.catalog?.close().catch(() => {});
      this.catalog = undefined;
      this.rescan = true;
    }
  }

  private async loadSlot(slot: string, now: number): Promise<void> {
    const file = path.join(this.dir, slot);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_BYTES) return;
      const version = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
      const cached = this.versions.get(slot);
      if (version === cached?.value && now <= cached.expires) return;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let notice: Notice | undefined;
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || actual.ino !== stat.ino || actual.size !== stat.size) return;
        const bytes = Buffer.alloc(MAX_BYTES);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size) return;
        notice = noticeFrom(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')), slot);
      } finally { await handle.close(); }
      if (!notice || notice.at > now + 5000) return;
      const expires = longLived(notice) ? notice.at + ROLLOUT_WINDOW_MS : Infinity;
      this.versions.set(slot, { value: version, expires });
      if (this.versions.size > MAX_VERSIONS) this.versions.delete(this.versions.keys().next().value!);
      if (notice.at + lifetime(notice) < now) {
        if (longLived(notice) && (await fs.lstat(file)).ino === stat.ino) {
          await fs.unlink(file).catch(() => {});
          this.versions.delete(slot);
        }
        return;
      }
      if (this.pending.size >= MAX_VERSIONS && !this.pending.has(slot)) {
        // Leave the on-disk notice retryable without owning an unbounded RAM queue.
        this.versions.delete(slot);
        this.rescan = true;
        return;
      }
      this.pending.set(slot, { slot, notice, next: now, backoff: 400 });
    } catch { /* raced an atomic replacement or an incomplete local read */ }
  }
}
