import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { queryReadonly } from '../../utils/node-sqlite.js';
import { SqliteIdlePoll } from '../base/sqlite-idle-poll.js';
import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { publishQoderWakeup, type QoderAppNotice } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

type QoderEdition = 'qoder' | 'qoder-cn';
const PAGE_SIZE = 32;
const RETRY_PAGE_SIZE = 16;
const MAX_PENDING = 128;
const RETRY_WINDOW_MS = 5 * 60_000;
const MAX_ID_LENGTH = 512;
const MAX_CWD_LENGTH = 4096;

interface AppMessageKey {
  rowid: number;
  sessionId: string;
  messageId: string;
}

interface AppMessage extends AppMessageKey {
  requestSetId: string | null;
  role: string | null;
  stream: string | null;
  cwd: string | null;
}

interface PendingMessage extends AppMessageKey {
  expiresAt: number;
}

interface DiscoveryState {
  schema: 1;
  identity: string;
  frontier: AppMessageKey;
  pending: PendingMessage[];
}

const EMPTY_FRONTIER = { rowid: 0, sessionId: '', messageId: '' };
const KEY_COLUMNS = 'm.rowid, substr(m.session_id, 1, 513) AS sessionId, substr(m.message_id, 1, 513) AS messageId';
const MESSAGE_QUERY = `SELECT ${KEY_COLUMNS}, substr(m.turn_id, 1, 513) AS requestSetId,
  m.role, m.message_stream AS stream, substr(s.cwd, 1, 4097) AS cwd
  FROM chat_session_messages m LEFT JOIN chat_sessions s ON s.session_id = m.session_id`;

export function resolveQoderDesktopDbPath(edition: QoderEdition): string {
  const home = os.homedir();
  const root = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(root, edition === 'qoder' ? 'com.qoder.app.stable' : 'com.qodercn.app.stable', 'main.sqlite');
}

export async function hasQoderDesktopDb(edition: QoderEdition): Promise<boolean> {
  return fs.stat(resolveQoderDesktopDbPath(edition)).then(stat => stat.isFile(), () => false);
}

function validKey(value: unknown): value is AppMessageKey {
  if (!value || typeof value !== 'object') return false;
  const key = value as AppMessageKey;
  return Number.isSafeInteger(key.rowid) && key.rowid >= 0
    && typeof key.sessionId === 'string' && key.sessionId.length <= MAX_ID_LENGTH + 1
    && typeof key.messageId === 'string' && key.messageId.length <= MAX_ID_LENGTH + 1;
}

function readState(value: unknown): DiscoveryState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const state = value as DiscoveryState;
  return state.schema === 1 && typeof state.identity === 'string' && validKey(state.frontier)
    && Array.isArray(state.pending) && state.pending.length <= MAX_PENDING
    && state.pending.every(item => validKey(item) && Number.isSafeInteger((item as PendingMessage).expiresAt)) ? state : undefined;
}

function sameMessage(left: AppMessageKey, right: AppMessageKey): boolean {
  return left.rowid === right.rowid && left.sessionId === right.sessionId && left.messageId === right.messageId;
}

function keyFor({ rowid, sessionId, messageId }: AppMessageKey): AppMessageKey {
  return { rowid, sessionId, messageId };
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class QoderAppTranscriptDiscovery {
  private readonly idle = new SqliteIdlePoll();
  private warningAt = new Map<string, number>();
  // null means the poll failed. It must not clear a source's known wait.
  private unread?: { after: number; through: number; pending: PendingMessage[] } | null;
  private savedPending: PendingMessage[] = [];
  private readonly overflow = new Map<string, QoderAppNotice[]>();

  constructor(private readonly edition: QoderEdition, private readonly dataDir: string,
    private readonly report: (message: string, fields: Record<string, unknown>) => void) {}

  async poll(saved: unknown, allowWorkspace: (cwd: string) => boolean, runtime?: InputRuntimeAccumulator | null): Promise<DiscoveryState | undefined> {
    const previous = readState(saved);
    this.savedPending = previous?.pending ?? [];
    this.overflow.clear();
    this.unread = null;
    const file = resolveQoderDesktopDbPath(this.edition);
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return undefined;
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      // Pending transcripts can appear without a database write.
      const poll = await this.idle.probe(file, previous, { stat });
      if (poll.skip) {
        this.unread = undefined;
        return undefined;
      }
      const read = <Row>(sql: string, params: unknown[] = []) => queryReadonly<Row>(file, sql, params, runtime);
      const baseline = async (): Promise<DiscoveryState> => {
        const [frontier] = await read<AppMessageKey>(`SELECT ${KEY_COLUMNS} FROM chat_session_messages m ORDER BY m.rowid DESC LIMIT 1`);
        this.unread = undefined;
        return { schema: 1, identity, frontier: frontier ?? EMPTY_FRONTIER, pending: [] };
      };
      if (!previous || previous.identity !== identity) {
        if (previous) this.warn('database-replaced');
        return await baseline();
      }
      // Read one lookahead row in addition to the frontier witness. Only a
      // partial page needs a high-water mark and per-session checks.
      const batch = await read<AppMessage>(`${MESSAGE_QUERY} WHERE m.rowid >= ? ORDER BY m.rowid LIMIT ${PAGE_SIZE + 2}`, [previous.frontier.rowid]);
      const first = batch[0];
      if (previous.frontier.rowid > 0 && (!first || first.rowid === previous.frontier.rowid && !sameMessage(first, previous.frontier))) {
        this.warn('database-rowid-rewound');
        return await baseline();
      }
      const fresh = batch.filter(item => item.rowid > previous.frontier.rowid);
      const through = fresh.length > PAGE_SIZE
        ? (await read<{ rowid: number }>('SELECT max(rowid) AS rowid FROM chat_session_messages'))[0]?.rowid
        : fresh.at(-1)?.rowid;
      const retry = previous.pending.slice(0, RETRY_PAGE_SIZE);
      const rows = retry.length ? await read<AppMessage>(`${MESSAGE_QUERY} WHERE m.rowid IN (${retry.map(() => '?').join(',')})`,
        retry.map(item => item.rowid)) : [];
      const after = await fs.stat(file);
      if (`${after.dev}:${after.ino}:${after.birthtimeMs}` !== identity) return undefined;
      const now = Date.now();
      const pending = previous.pending.slice(RETRY_PAGE_SIZE);
      const byRow = new Map(rows.map(row => [row.rowid, row]));
      for (const item of retry) {
        const row = byRow.get(item.rowid);
        if (!row || !sameMessage(row, item)) continue;
        if (await this.observe(row, allowWorkspace)) continue;
        if (item.expiresAt > now) pending.push(item);
        else this.warn('transcript-not-available');
      }
      let frontier = previous.frontier;
      for (const row of fresh.slice(0, PAGE_SIZE)) {
        if (pending.length === MAX_PENDING) {
          this.warn('pending-transcript-capacity');
          break;
        }
        if (!await this.observe(row, allowWorkspace)) pending.push({ ...keyFor(row), expiresAt: now + RETRY_WINDOW_MS });
        frontier = keyFor(row);
      }
      this.unread = pending.length || (through && through > frontier.rowid)
        ? { after: frontier.rowid, through: through ?? frontier.rowid, pending } : undefined;
      if (!fresh.length && !previous.pending.length) poll.markIdle();
      if (frontier === previous.frontier && pending.length === previous.pending.length
        && pending.every((item, index) => item === previous.pending[index])) return undefined;
      return { ...previous, frontier, pending };
    } catch (error) {
      this.idle.reset();
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warn('database-read-deferred');
      return undefined;
    }
  }

  /** null defers this source. A saved retry can predate its first file cursor. */
  noticesFor(key: string, sessionId: string, awaitingApp?: boolean): QoderAppNotice[] | null | undefined {
    if (this.unread === null) {
      return awaitingApp || this.savedPending.some(item => item.sessionId === sessionId) ? null : undefined;
    }
    return this.overflow.get(key);
  }

  /** The frontier can pass a row before its native file exists. Include the
   * bounded retry queue, even for checkpoints written before this change. */
  async hasUnreadTurns(sessionId: string, requests?: string[], runtime?: InputRuntimeAccumulator | null): Promise<boolean> {
    if (!this.unread) return false;
    const { after, through, pending } = this.unread;
    const retry = pending.filter(item => item.sessionId === sessionId);
    if (!retry.length && through <= after) return false;
    const params = [sessionId, after, through, ...retry.map(item => item.rowid), ...(requests ?? [])];
    const rows = await queryReadonly(resolveQoderDesktopDbPath(this.edition),
      `SELECT 1 FROM chat_session_messages WHERE session_id = ? AND role = 'user'
       AND ((rowid > ? AND rowid <= ?) ${retry.length ? `OR rowid IN (${retry.map(() => '?')})` : ''})
       AND message_stream IS NOT 'voice'
       ${requests?.length ? `AND turn_id IN (${requests.map(() => '?')})` : ''} LIMIT 1`, params, runtime);
    return rows.length > 0;
  }

  private async observe(row: AppMessage, allowWorkspace: (cwd: string) => boolean): Promise<boolean> {
    if (row.role !== 'user' || row.stream === 'voice' || !/^[a-zA-Z0-9_-]{1,512}$/.test(row.sessionId)) return true;
    if (!row.requestSetId || !row.cwd) return false;
    if (row.requestSetId.length > MAX_ID_LENGTH || row.cwd.length > MAX_CWD_LENGTH
      || !path.isAbsolute(row.cwd) || !allowWorkspace(row.cwd)) return true;
    try {
      const projects = await fs.realpath(path.join(os.homedir(), this.edition === 'qoder' ? '.qoder' : '.qoder-cn', 'projects'));
      const file = await fs.realpath(path.join(projects, row.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${row.sessionId}.jsonl`));
      if (!inside(projects, file)) return true;
      const stat = await fs.stat(file);
      if (!stat.isFile() || !stat.size) return false;
      return publishQoderWakeup({ session_id: row.sessionId, request_set_id: row.requestSetId, transcript_path: file,
        cwd: row.cwd, hook_event_name: 'UserPromptSubmit', parent_business_info: { product: 'app' } },
      {
        dataDir: this.dataDir, agentId: this.edition, appDatabase: true,
        // Keep the row pending until publication succeeds. A full queue must
        // not prevent the native reader from draining the very same queue.
        // At most one page plus one retry batch is staged per poll.
        onAppCapacity: notice => {
          const notices = this.overflow.get(notice.key) ?? [];
          notices.push(notice);
          this.overflow.set(notice.key, notices);
        },
      });
    } catch {
      return false;
    }
  }

  private warn(reason: string): void {
    const now = Date.now();
    if (now - (this.warningAt.get(reason) ?? -Infinity) < 60_000) return;
    this.warningAt.set(reason, now);
    this.report('Qoder App transcript discovery deferred', { reason, agent: this.edition });
  }
}
