import { constants, watch, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { dict, epochMs, NATIVE_FILE_ID, WORKSPACE_ID } from './codebuddy-source.js';

const SLOT = /^[a-f0-9]{2}\.json$/;
const TEMPORARY = /^\.wakeup-[a-f0-9-]{36}\.tmp$/;
const RETRY_WINDOW_MS = 75_000;
const MAX_BYTES = 1024;

export interface CodeBuddyStopNotice {
  account: string;
  workspace: string;
  session: string;
  request: string;
  at: number;
}

interface Pending {
  slot: string;
  notice: CodeBuddyStopNotice;
  next: number;
  backoff: number;
}

function noticeFrom(value: unknown): CodeBuddyStopNotice | undefined {
  const rec = dict(value);
  if (rec?.schema !== 1) return undefined;
  const { account, workspace, session, request } = rec;
  const at = epochMs(rec.at);
  if (typeof account !== 'string' || !NATIVE_FILE_ID.test(account)
    || typeof workspace !== 'string' || !WORKSPACE_ID.test(workspace)
    || typeof session !== 'string' || !NATIVE_FILE_ID.test(session)
    || typeof request !== 'string' || !NATIVE_FILE_ID.test(request) || at === undefined) return undefined;
  return { account, workspace, session, request, at };
}

/** Bounded inbox for hints only. It deliberately has no source cursor/ACK. */
export class CodeBuddyStopWakeups {
  private readonly pending = new Map<string, Pending>();
  private readonly dirty = new Set<string>();
  private readonly versions = new Map<string, string>();
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private rescan = true;
  private dirVersion = '';

  constructor(private readonly dir: string, private readonly signal: () => void) {}

  async start(): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(this.dir)).isDirectory()) return;
      this.watcher = watch(this.dir, { persistent: false }, (_event, name) => {
        if (!name) this.rescan = true;
        else if (SLOT.test(name)) this.dirty.add(name);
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
    this.rescan = true;
    this.dirVersion = '';
  }

  async due(now: number, periodic: boolean, limit: number): Promise<Pending[]> {
    if (periodic || this.rescan) await this.discover(now);
    for (const slot of [...this.dirty]) {
      this.dirty.delete(slot);
      await this.loadSlot(slot, now);
    }
    for (const [slot, item] of this.pending) {
      if (item.notice.at + RETRY_WINDOW_MS < now) this.pending.delete(slot);
    }
    return [...this.pending.values()].filter(item => item.next <= now)
      .sort((left, right) => left.next - right.next).slice(0, limit);
  }

  again(item: Pending, now: number): void {
    item.next = now + item.backoff;
    item.backoff = Math.min(item.backoff * 2, 4000);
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
      const stat = await fs.lstat(this.dir);
      if (!stat.isDirectory()) return;
      const version = [stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
      if (!this.rescan && version === this.dirVersion) return;
      const handle = await fs.opendir(this.dir);
      let visited = 0;
      for await (const entry of handle) {
        if (++visited > 1024) return;
        if (!entry.isFile()) continue;
        if (SLOT.test(entry.name)) this.dirty.add(entry.name);
        else if (TEMPORARY.test(entry.name)) {
          const file = path.join(this.dir, entry.name);
          const age = await fs.lstat(file).then(s => now - s.mtimeMs, () => 0);
          if (age > 5 * 60_000) await fs.unlink(file).catch(() => {});
        }
      }
      this.dirVersion = version;
      this.rescan = false;
    } catch { /* don't commit a directory version on an incomplete read */ }
  }

  private async loadSlot(slot: string, now: number): Promise<void> {
    const file = path.join(this.dir, slot);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_BYTES) return;
      const version = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
      if (version === this.versions.get(slot)) return;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let notice: CodeBuddyStopNotice | undefined;
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || actual.ino !== stat.ino || actual.size !== stat.size) return;
        const bytes = Buffer.alloc(MAX_BYTES);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size) return;
        notice = noticeFrom(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
      } finally { await handle.close(); }
      if (!notice) return;
      this.versions.set(slot, version);
      if (notice.at > now + 5000 || notice.at + RETRY_WINDOW_MS < now) return;
      this.pending.set(slot, { slot, notice, next: now, backoff: 400 });
    } catch { /* raced an atomic replacement or an incomplete local read */ }
  }
}
