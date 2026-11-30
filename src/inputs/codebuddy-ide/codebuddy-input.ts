import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientType, CollectionMethod, type AgentActivityEntry } from '../../types/index.js';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { buildCodeBuddyEvents } from './codebuddy-events.js';
import {
  canReadUnattributedCodeBuddyCnHistory, codeBuddyAppData, codeBuddyAppPaths, codeBuddyEdition, hasCodeBuddyApp,
  type CodeBuddyIdeClient,
} from './codebuddy-edition.js';
import { buildAttachedCodeBuddyEvents } from './codebuddy-rollout-events.js';
import { fillCodeBuddyRolloutToolTiming, parseCodeBuddyRollout, type CodeBuddyRollout } from './codebuddy-rollout-source.js';
import { CodeBuddyStopWakeups, type CodeBuddyRolloutNotice } from './codebuddy-stop-wakeups.js';
import {
  NATIVE_FILE_ID, WORKSPACE_ID, dict, fillEvidence, parseEvidence, parseMessage, parseTurns, workspaceHash,
  type NativeEvidence, type NativeMessage, type NativeTurn,
} from './codebuddy-source.js';

const DAY_MS = 86_400_000;
const HISTORY_WINDOW_MS = 7 * DAY_MS;
const INDEX_SETTLE_MS = 1_500;
// The IDE's diagnostic writer can buffer final notifications past the time the
// terminal history index appears. Keep the request pending briefly rather than
// permanently exporting it before its usage and failure evidence arrives.
const DIAGNOSTIC_GRACE_MS = 35_000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TURN_BYTES = 32 * 1024 * 1024;
const MAX_MESSAGES_PER_TURN = 4_096;
const LOG_TAIL_BYTES = 4 * 1024 * 1024;
const IDE_LOG_TAIL_BYTES = 512 * 1024;
const MAX_SCAN_TICKS = 64;
const MAX_ATTEMPTS_PER_POLL = 4;
const MAX_SEEN_REQUESTS = 16_384;
const MAX_INDEX_CACHE = 4_096;
const ROLLOUT_TAIL_BYTES = 8 * 1024 * 1024;
const ROLLOUT_CHILD_TAIL_BYTES = 2 * 1024 * 1024;
const CHILD_WAIT_MS = 6000;
const ROLLOUT_LOG_WAIT_MS = 3000;
const MAX_ATTACHED_CHILDREN = 8;

interface SourcePaths { data: string; logs: string; workspaces: string; ideLogs?: string; rollouts?: string; rolloutLogs?: string }
interface Session { dir: string; scope: string; workspaceId: string; sessionId: string }
interface Checkpoint { schema: 1; sinceMs: number; seen: Record<string, number>; sharedProfile?: true }

function lru<T>(map: Map<string, T>, key: string, value: T, limit = MAX_INDEX_CACHE): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

async function* dirs(parent: string, pattern: RegExp, onError?: () => void): AsyncGenerator<string | undefined> {
  // Yield even for an empty directory or an entry that does not match, so
  // filtering and discovery are covered by the same per-poll budget.
  yield undefined;
  try {
    const dir = await fs.opendir(parent);
    for await (const entry of dir) yield entry.isDirectory() && pattern.test(entry.name) ? entry.name : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') onError?.();
  }
}

async function* scanSessions(root: string, onError: () => void): AsyncGenerator<Session | undefined> {
  // The two account folders have the same ID in the observed IDE layout. The
  // product component explicitly excludes WorkBuddy and CLI history.
  for await (const account of dirs(root, NATIVE_FILE_ID, onError)) {
    if (!account) { yield undefined; continue; }
    const history = path.join(root, account, 'CodeBuddyIDE', account, 'history');
    try {
      if (await fs.realpath(history) !== history) { yield undefined; continue; }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) onError();
      yield undefined;
      continue;
    }
    for await (const workspaceId of dirs(history, WORKSPACE_ID, onError)) {
      if (!workspaceId) { yield undefined; continue; }
      const workspace = path.join(history, workspaceId);
      for await (const sessionId of dirs(workspace, NATIVE_FILE_ID, onError)) {
        yield sessionId ? { dir: path.join(workspace, sessionId), scope: `${account}/${workspaceId}`, workspaceId, sessionId } : undefined;
      }
    }
  }
}

class ReadBudget extends Error {}

async function readFileBounded(file: string, bytes: number, tail = false, stats?: InputRuntimeAccumulator | null): Promise<Buffer> {
  const started = stats?.now() ?? 0;
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let length = 0;
  let read = 0;
  try {
    const before = await fh.stat();
    if (!before.isFile()) throw new Error('not a regular CodeBuddy source file');
    if (!tail && before.size > bytes) throw new ReadBudget('source file exceeds byte budget');
    length = Math.min(Math.floor(bytes), before.size);
    const offset = before.size - length;
    const buffer = Buffer.allocUnsafe(length);
    while (read < length) {
      const { bytesRead } = await fh.read(buffer, read, length - read, offset + read);
      if (!bytesRead) throw new Error('CodeBuddy source truncated while reading');
      read += bytesRead;
    }
    if (!tail) {
      const after = await fh.stat();
      if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new Error('CodeBuddy source changed while reading');
      return buffer;
    }
    const firstBreak = offset === 0 ? -1 : buffer.indexOf(10);
    const lastBreak = buffer.lastIndexOf(10);
    return lastBreak > firstBreak && (!offset || firstBreak !== -1)
      ? buffer.subarray(firstBreak + 1, lastBreak + 1) : Buffer.alloc(0);
  } finally {
    await fh.close();
    stats?.observeRead(read, length, stats.now() - started);
  }
}

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function needsDiagnostics(evidence: NativeEvidence, messages: NativeMessage[]): boolean {
  if (!evidence.terminal) return true;
  if (evidence.terminal.state !== 'complete') return false;
  return messages.some(m => m.role === 'assistant' && m.parts.length && !m.helper && !m.cancelled
    && !evidence.steps.get(m.id)?.usage && evidence.steps.get(m.id)?.failedAt === undefined
    && typeof m.lastUsage?.inputTokens !== 'number');
}

/** Hook wakeups + read-only native history/diagnostics for CodeBuddy IDE Craft. */
export class CodeBuddyIdeInput extends BaseInput {
  readonly id: CodeBuddyIdeClient;
  readonly agentType: CodeBuddyIdeClient;
  readonly collectionMethod = CollectionMethod.IdeSnapshotPolling;
  private readonly paths: SourcePaths | undefined;
  private readonly allowUnattributedHistory: () => boolean;
  private readonly settled = new Map<string, string>();
  private readonly lastAttempt = new Map<string, string>();
  private readonly diagnosticWaitSince = new Map<string, number>();
  private readonly workspacePaths = new Map<string, string>();
  private readonly rolloutVersions = new Map<string, string>();
  private readonly wakeups?: CodeBuddyStopWakeups;
  private nativeSweepRequested = true;
  private scan: AsyncGenerator<Session | undefined> | undefined;
  private queue: { key: string; startedAt: number } | undefined;
  private warnAt = 0;

  constructor(opts: InputOptions & {
    paths?: SourcePaths;
    hookEventDir?: string;
    client?: CodeBuddyIdeClient;
    allowUnattributedHistory?: () => boolean;
  }) {
    super(opts);
    this.id = this.agentType = opts.client ?? ClientType.CodeBuddyIde;
    this.paths = opts.paths ?? CodeBuddyIdeInput.defaultPaths(this.agentType);
    this.allowUnattributedHistory = opts.allowUnattributedHistory ?? canReadUnattributedCodeBuddyCnHistory;
    if (opts.hookEventDir) this.wakeups = new CodeBuddyStopWakeups(opts.hookEventDir, () => this.requestCollection(true));
  }

  static defaultPaths(client: CodeBuddyIdeClient = ClientType.CodeBuddyIde): SourcePaths | undefined {
    if (process.platform !== 'darwin') return undefined;
    const support = path.join(os.homedir(), 'Library', 'Application Support');
    const root = path.join(support, 'CodeBuddyExtension');
    const appData = codeBuddyAppData(client);
    return { data: path.join(root, 'Data'), logs: path.join(root, 'Logs', 'CodeBuddyIDE'),
      workspaces: path.join(appData, 'User', 'workspaceStorage'), ideLogs: path.join(appData, 'logs'),
      rollouts: path.join(os.homedir(), '.codebuddy', 'projects'), rolloutLogs: path.join(os.homedir(), '.codebuddy', 'logs') };
  }

  static getWatchPaths(client: CodeBuddyIdeClient = ClientType.CodeBuddyIde): string[] {
    const paths = CodeBuddyIdeInput.defaultPaths(client);
    return paths ? [...codeBuddyAppPaths(client), paths.workspaces, path.dirname(paths.workspaces)] : [];
  }

  static async checkAvailability(client: CodeBuddyIdeClient = ClientType.CodeBuddyIde): Promise<boolean> {
    const paths = CodeBuddyIdeInput.defaultPaths(client);
    if (!paths) return false;
    // Shared projects/history are not evidence that either desktop edition is installed.
    if (hasCodeBuddyApp(client)) return true;
    try {
      return (await fs.lstat(paths.workspaces)).isDirectory();
    } catch { return false; }
  }

  private canReadUnattributedHistory(): boolean {
    if (this.agentType !== ClientType.CodeBuddyIde) return false;
    const checkpoint = this.checkpoint(Date.now());
    if (checkpoint.sharedProfile) return false;
    if (this.allowUnattributedHistory()) return true;
    // Removing an app does not remove its shared history. Do not begin
    // passively assigning those records to CN after a later uninstall.
    this.stateStore.update(this.id, { extra: { codeBuddyIde: { ...checkpoint, sharedProfile: true } } });
    return false;
  }

  private warn(reason: string): void {
    const now = Date.now();
    if (now < this.warnAt) return;
    this.warnAt = now + 60_000;
    this.logger.warn('CodeBuddy IDE source temporarily deferred', { reason });
  }

  private checkpoint(now: number): Checkpoint {
    const state = this.stateStore.get(this.id).extra?.codeBuddyIde as Checkpoint | undefined;
    if (state?.schema === 1 && Number.isSafeInteger(state.sinceMs) && dict(state.seen)) return state;
    const initial: Checkpoint = { schema: 1, sinceMs: now, seen: {} };
    this.stateStore.update(this.id, { extra: { codeBuddyIde: initial } });
    return initial;
  }

  private remember(key: string, startedAt: number): void {
    const state = this.checkpoint(Date.now());
    const cutoff = Math.max(state.sinceMs, Date.now() - HISTORY_WINDOW_MS);
    let seen = Object.entries(state.seen).filter(([, t]) => t >= cutoff);
    let sinceMs = cutoff;
    if (seen.length >= MAX_SEEN_REQUESTS) {
      // Keep the replay floor monotonic: eviction must not turn emitted rows
      // into fresh events. Report the shortened recovery window under load.
      sinceMs = Math.min(...seen.map(([, t]) => t)) + 1;
      seen = seen.filter(([, t]) => t >= sinceMs);
      this.warn('request checkpoint capacity shortened the recovery window');
    }
    const next = Object.fromEntries(seen);
    if (startedAt >= sinceMs) next[key] = startedAt;
    this.stateStore.update(this.id, { extra: { codeBuddyIde: { ...state, sinceMs, seen: next } } });
  }

  protected override onEntriesQueued(): void {
    if (!this.queue) return;
    this.remember(this.queue.key, this.queue.startedAt);
    this.queue = undefined;
  }

  protected override async onStart(): Promise<void> {
    this.nativeSweepRequested = true;
    await this.wakeups?.start();
  }

  protected override onPoll(): void {
    this.nativeSweepRequested = true;
    this.requestCollection(true);
  }

  protected override async onStop(): Promise<void> {
    this.wakeups?.stop();
    await this.scan?.return(undefined);
    this.scan = undefined;
    this.settled.clear();
    this.lastAttempt.clear();
    this.diagnosticWaitSince.clear();
    this.workspacePaths.clear();
    this.rolloutVersions.clear();
    this.queue = undefined;
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    if (!this.paths) return [];
    const now = Date.now();
    const checkpoint = this.checkpoint(now);
    const periodic = !this.wakeups || this.nativeSweepRequested;
    this.nativeSweepRequested = false;
    try {
      // A periodic tick still services the broader native history first;
      // traffic with no Stop Hook must not starve behind hooked requests.
      if (periodic && this.canReadUnattributedHistory()) {
        const events = await this.collectHistory(now, checkpoint);
        if (events.length) return events;
      } else if (periodic && this.scan) {
        await this.scan.return(undefined);
        this.scan = undefined;
      }
      return await this.collectStopWakeups(now, checkpoint, periodic);
    } finally { this.wakeups?.plan(Date.now()); }
  }

  private async collectStopWakeups(now: number, checkpoint: Checkpoint, periodic: boolean): Promise<AgentActivityEntry[]> {
    if (!this.wakeups || !this.paths) return [];
    const items = await this.wakeups.due(now, periodic, MAX_ATTEMPTS_PER_POLL);
    if (!items.length) return [];
    const root = items.some(item => 'account' in item.notice)
      ? await fs.realpath(this.paths.data).catch(() => undefined) : undefined;
    const floor = Math.max(checkpoint.sinceMs, now - HISTORY_WINDOW_MS);
    for (const item of items) {
      const h = item.notice;
      if (h.edition !== undefined ? h.edition !== codeBuddyEdition(this.agentType) : !this.canReadUnattributedHistory()) {
        this.wakeups.complete(item);
        continue;
      }
      if ('project' in h) {
        const key = this.turnKey({ dir: '', scope: `rollout/${h.project}`, workspaceId: '', sessionId: h.session }, h.request);
        if (h.at < floor || Object.hasOwn(this.checkpoint(now).seen, key)) { this.wakeups.complete(item); continue; }
        this.wakeups.again(item, now);
        const result = await this.collectRollout(h, key, floor, now);
        if (!result) continue;
        if (!result.events.length) { this.remember(key, result.startedAt); this.wakeups.complete(item); continue; }
        this.wakeups.complete(item);
        this.queue = { key, startedAt: result.startedAt };
        return result.events;
      }
      const session: Session = {
        dir: root ? path.join(root, h.account, 'CodeBuddyIDE', h.account, 'history', h.workspace, h.session) : '',
        scope: `${h.account}/${h.workspace}`, workspaceId: h.workspace, sessionId: h.session,
      };
      const key = this.turnKey(session, h.request);
      if (h.at < floor || Object.hasOwn(this.checkpoint(now).seen, key)) {
        this.wakeups.complete(item);
        continue;
      }
      this.wakeups.again(item, now);
      try {
        if (!root || await fs.realpath(session.dir) !== session.dir) continue;
        const index = path.join(session.dir, 'index.json');
        const stamp = await fs.lstat(index);
        if (!stamp.isFile() || now - stamp.mtimeMs < INDEX_SETTLE_MS) continue;
        const turns = parseTurns(JSON.parse((await readFileBounded(index, MAX_FILE_BYTES, false, this.getInputRuntimeAccumulator())).toString('utf8')));
        const turn = turns?.find(candidate => candidate.id === h.request);
        // Stop can precede the index update or be followed by another Stop
        // in a feedback loop. It is never a substitute for native terminal state.
        if (!turn) continue;
        if (turn.startedAt < floor) { this.wakeups.complete(item); continue; }
        const events = await this.readTurn(session, turn, key, now, Math.trunc(stamp.mtimeMs));
        if (events === 'excluded') { this.remember(key, turn.startedAt); this.wakeups.complete(item); continue; }
        if (events?.length) {
          this.wakeups.complete(item);
          this.queue = { key, startedAt: turn.startedAt };
          return events;
        }
      } catch { /* missing or half-written native evidence: retry the same request */ }
    }
    return [];
  }

  private async collectRollout(h: CodeBuddyRolloutNotice, key: string, floor: number, now: number):
    Promise<{ events: AgentActivityEntry[]; startedAt: number } | undefined> {
    if (!this.paths?.rollouts) return undefined;
    try {
      const root = await fs.realpath(this.paths.rollouts);
      const project = path.join(root, h.project);
      if (await fs.realpath(project) !== project) return undefined;
      const file = path.join(project, `${h.session}.jsonl`);
      const stat = await fs.lstat(file);
      if (!stat.isFile()) return undefined;
      const version = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
      if (this.rolloutVersions.get(key) === version) return undefined;
      const stats = this.getInputRuntimeAccumulator();
      const tail = await readFileBounded(file, ROLLOUT_TAIL_BYTES, true, stats);
      const parsed = parseCodeBuddyRollout(tail.toString('utf8'), h.request, h.session);
      if (!parsed) { lru(this.rolloutVersions, key, version); return undefined; }
      const { turn, evidence } = parsed;
      if (turn.startedAt < floor || !this.workspacePolicy.allows({ 'workspace.path': evidence.workspace, 'gen_ai.session.id': h.session }, this.agentType)) {
        return { events: [], startedAt: turn.startedAt };
      }
      const logRoot = this.paths.rolloutLogs;
      let diagnosticTails: Promise<string[]> | undefined;
      const fillToolTiming = async (run: CodeBuddyRollout): Promise<boolean> => {
        const hasUndatedTool = () => [...run.evidence.tools.values()].some(t => t.observedCompletionAt !== undefined);
        if (!logRoot || !evidence.workspace || !hasUndatedTool()) return true;
        diagnosticTails ??= this.readLogTails(workspaceHash(evidence.workspace), turn.startedAt, evidence.terminal!.at, logRoot);
        fillCodeBuddyRolloutToolTiming(run, await diagnosticTails);
        return !hasUndatedTool() || now - evidence.terminal!.at >= ROLLOUT_LOG_WAIT_MS;
      };
      if (!await fillToolTiming(parsed)) return undefined;
      const scope = `rollout/${h.project}`;
      const events = buildCodeBuddyEvents(parsed.session, scope, turn, parsed.messages, evidence, now, true, this.agentType);
      if (!events.length) return undefined;
      const childUses = new Map<string, number>();
      for (const ref of parsed.delegations) childUses.set(ref.fileId, (childUses.get(ref.fileId) ?? 0) + 1);
      if (parsed.delegations.length) {
        const dir = path.join(project, h.session, 'subagents');
        const trustedDir = await fs.realpath(dir).then(value => value === dir, () => false);
        const children: Array<{ ref: CodeBuddyRollout['delegations'][number]; rollout: CodeBuddyRollout }> = [];
        for (const ref of parsed.delegations.slice(0, MAX_ATTACHED_CHILDREN)) {
          if (childUses.get(ref.fileId) !== 1) continue;
          const childFile = path.join(dir, `${ref.fileId}.jsonl`);
          const childTail = trustedDir ? await readFileBounded(childFile, ROLLOUT_CHILD_TAIL_BYTES, true, stats).catch(() => undefined) : undefined;
          const child = childTail && parseCodeBuddyRollout(childTail.toString('utf8'), ref.childRequest, undefined, ref, h.request);
          if (!child || child.session === parsed.session || child.evidence.workspace !== evidence.workspace) {
            if (now - evidence.terminal!.at < CHILD_WAIT_MS) return undefined;
            continue;
          }
          if (!await fillToolTiming(child)) return undefined;
          children.push({ ref, rollout: child });
        }
        return { events: buildAttachedCodeBuddyEvents(events, parsed, children, scope, now, this.agentType), startedAt: turn.startedAt };
      }
      return { events, startedAt: turn.startedAt };
    } catch { /* a partial append, replacement or late sidecar never advances the cursor */ }
    return undefined;
  }

  private async collectHistory(now: number, checkpoint: Checkpoint): Promise<AgentActivityEntry[]> {
    const paths = this.paths!;
    if (!this.scan) {
      const root = await fs.realpath(paths.data).catch(() => undefined);
      if (!root) return [];
      this.scan = scanSessions(root, () => this.warn('cannot enumerate part of the source history'));
    }
    let attempts = 0;
    let indexReads = 0;
    for (let i = 0; i < MAX_SCAN_TICKS && attempts < MAX_ATTEMPTS_PER_POLL && indexReads < 8; i++) {
      let next: IteratorResult<Session | undefined>;
      try { next = await this.scan.next(); } catch {
        this.scan = undefined;
        this.warn('cannot enumerate the source history');
        break;
      }
      if (next.done) { this.scan = undefined; break; }
      const session = next.value;
      if (!session) continue;
      try {
        const index = path.join(session.dir, 'index.json');
        const stamp = await fs.lstat(index);
        if (!stamp.isFile() || stamp.mtimeMs < Math.max(checkpoint.sinceMs, now - HISTORY_WINDOW_MS)
          || now - stamp.mtimeMs < INDEX_SETTLE_MS) continue;
        const version = [stamp.ino, stamp.mtimeMs, stamp.ctimeMs, stamp.size].join(':');
        if (this.settled.get(session.dir) === version) continue;
        indexReads++;
        const turns = parseTurns(JSON.parse((await readFileBounded(index, MAX_FILE_BYTES, false, this.getInputRuntimeAccumulator())).toString('utf8')));
        if (!turns) continue;
        const floor = Math.max(checkpoint.sinceMs, now - HISTORY_WINDOW_MS);
        const pending = turns.map(turn => ({ turn, key: this.turnKey(session, turn.id) }))
          .filter(({ turn, key }) => turn.startedAt >= floor && !Object.hasOwn(checkpoint.seen, key));
        if (!pending.length) {
          lru(this.settled, session.dir, version);
          continue;
        }
        const last = pending.findIndex(p => p.turn.id === this.lastAttempt.get(session.dir));
        for (let offset = 1; offset <= pending.length && attempts < MAX_ATTEMPTS_PER_POLL; offset++) {
          const { turn, key } = pending[(last + offset) % pending.length];
          attempts++;
          lru(this.lastAttempt, session.dir, turn.id);
          const events = await this.readTurn(session, turn, key, now, Math.trunc(stamp.mtimeMs));
          if (events === 'excluded') { this.remember(key, turn.startedAt); continue; }
          if (events?.length) {
            this.queue = { key, startedAt: turn.startedAt };
            return events;
          }
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          this.warn(error instanceof ReadBudget ? 'read budget exceeded' : 'index snapshot unavailable');
        }
      }
    }
    return [];
  }

  private turnKey(session: Session, request: string): string {
    return createHash('sha256').update(JSON.stringify([session.scope, session.sessionId, request])).digest('hex').slice(0, 32);
  }

  private async findWorkspace(id: string): Promise<string | undefined> {
    const cached = this.workspacePaths.get(id);
    if (cached) return cached;
    if (!this.paths) return undefined;
    try {
      let remaining = 256;
      for await (const dir of dirs(this.paths.workspaces, NATIVE_FILE_ID)) {
        if (--remaining <= 0) break;
        if (!dir) continue;
        try {
          const meta = dict(JSON.parse((await readFileBounded(path.join(this.paths.workspaces, dir, 'workspace.json'), 64 * 1024)).toString()));
          if (typeof meta?.folder !== 'string') continue;
          const folder = fileURLToPath(meta.folder);
          if (workspaceHash(folder) === id) {
            lru(this.workspacePaths, id, folder, 256);
            return folder;
          }
        } catch { /* workspace entries can be stale or contain a remote URI */ }
      }
    } catch { /* the same workspace can be identified by a native history log */ }
    return undefined;
  }

  private async readTurn(session: Session, turn: NativeTurn, key: string, now: number, snapshotAt: number): Promise<AgentActivityEntry[] | 'excluded' | undefined> {
    const record = { 'gen_ai.session.id': session.sessionId, 'workspace.path': await this.findWorkspace(session.workspaceId) };
    if (!this.workspacePolicy.allows(record, this.agentType)) return 'excluded';
    let left = MAX_TURN_BYTES;
    const messages: NativeMessage[] = [];
    try {
      if (turn.messages.length > MAX_MESSAGES_PER_TURN) throw new ReadBudget('turn exceeds message count budget');
      const messageDir = path.join(session.dir, 'messages');
      if (await fs.realpath(messageDir) !== messageDir) return undefined;
      for (const id of turn.messages) {
        const file = path.join(messageDir, `${id}.json`);
        if (left <= 0) throw new ReadBudget('turn exceeds byte budget');
        const source = await readFileBounded(file, Math.min(MAX_FILE_BYTES, left), false, this.getInputRuntimeAccumulator());
        left -= source.length;
        const message = parseMessage(JSON.parse(source.toString()), id, turn.id);
        if (!message) return undefined; // no checkpoint for a partial or ambiguous snapshot
        messages.push(message);
      }
    } catch (error) {
      if (error instanceof ReadBudget) this.warn('turn message read budget exceeded');
      return undefined;
    }
    const latest = messages.reduce((ms, m) => Math.max(ms, m.at), turn.startedAt);
    if (now - latest < INDEX_SETTLE_MS) return undefined;
    const through = Math.max(latest, snapshotAt);
    const waitSince = this.diagnosticWaitSince.get(key) ?? Math.min(now, through);
    let evidence = parseEvidence(await this.readLogTails(session.workspaceId, turn.startedAt, through),
      session.workspaceId, session.sessionId, turn, messages, through);
    if (needsDiagnostics(evidence, messages)) {
      evidence = fillEvidence(evidence, parseEvidence(await this.readIdeOutputLogTails(turn.startedAt),
        session.workspaceId, session.sessionId, turn, messages, through));
    }
    if (needsDiagnostics(evidence, messages) && now - waitSince < DIAGNOSTIC_GRACE_MS) {
      lru(this.diagnosticWaitSince, key, waitSince);
      return undefined;
    }
    this.diagnosticWaitSince.delete(key);
    evidence.workspace ??= record['workspace.path'];
    if (evidence.workspace) lru(this.workspacePaths, session.workspaceId, evidence.workspace, 256);
    if (!this.workspacePolicy.allows({ ...record, 'workspace.path': evidence.workspace }, this.agentType)) return 'excluded';
    return buildCodeBuddyEvents(session.sessionId, session.scope, turn, messages, evidence, now, false, this.agentType);
  }

  private async readLogTails(id: string, start: number, end: number, root = this.paths?.logs): Promise<string[]> {
    if (!root) return [];
    const dates = new Set([localDay(start), localDay(end)]);
    for (let i = 1; i < 7 && start + i * DAY_MS < end; i++) dates.add(localDay(start + i * DAY_MS));
    const result: string[] = [];
    let remaining = LOG_TAIL_BYTES;
    for (const date of [...dates].sort().reverse()) {
      if (remaining <= 0) break;
      const directory = path.join(root, date);
      try {
        const files = await fs.opendir(directory);
        let count = 0;
        for await (const file of files) {
          if (++count > 512 || remaining <= 0) break;
          if (!file.isFile() || !file.name.endsWith(`__${id}.log`)) continue;
          const limit = Math.min(remaining, Math.floor(LOG_TAIL_BYTES / dates.size));
          remaining -= limit;
          const buffer = await readFileBounded(path.join(directory, file.name), limit, true, this.getInputRuntimeAccumulator());
          result.push(buffer.toString('utf8'));
        }
      } catch { /* diagnostics may be disabled, rotated or temporarily missing */ }
    }
    return result;
  }

  private async readIdeOutputLogTails(startedAt: number): Promise<string[]> {
    const root = this.paths?.ideLogs;
    if (!root) return [];
    const runs: string[] = [];
    let remaining = 64;
    for await (const run of dirs(root, /^\d{8}T\d{6}$/)) {
      if (run) runs.push(run);
      if (--remaining <= 0) break;
    }
    const candidates: Array<{ file: string; updatedAt: number }> = [];
    for (const run of runs.sort().reverse().slice(0, 2)) {
      let windows = 32;
      const appRun = path.join(root, run);
      for await (const window of dirs(appRun, /^window\d+$/)) {
        if (--windows <= 0) break;
        if (!window) continue;
        const file = path.join(appRun, window, 'exthost', 'Tencent-Cloud.coding-copilot', '腾讯云代码助手.log');
        try {
          const stat = await fs.lstat(file);
          if (stat.isFile() && stat.mtimeMs >= startedAt) candidates.push({ file, updatedAt: stat.mtimeMs });
        } catch { /* An IDE window can close while its output log is being read. */ }
      }
    }
    const logs: string[] = [];
    for (const candidate of candidates.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)) {
      try {
        const buffer = await readFileBounded(candidate.file, IDE_LOG_TAIL_BYTES, true, this.getInputRuntimeAccumulator());
        logs.push(buffer.toString('utf8'));
      } catch { /* Another window may still contain the exact request ID. */ }
    }
    return logs;
  }
}
