import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { fileIdentity, matchesFileIdentity } from '../../utils/file-identity.js';
import { PROMPT_CORRELATION_FIELD } from '../../interceptor/prompt-verdict.js';
import * as path from 'node:path';
import { enrichCanonicalEntryWithGit } from '../../normalization/enrich-git-context.js';
import { mergeAllowedRootPaths } from '../../multimodal/resolve.js';
import type { MultimodalProcessor } from '../../multimodal/processor.js';
import { ClientType, CollectionMethod } from '../../types/index.js';
import type { AgentActivityEntry, InputState, MultimodalUploadMode } from '../../types/index.js';
import { directoryExists, ensureDir, getTodayDateString, resolveHome } from '../../utils/fs-utils.js';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import { filterBootstrapHistoryTurns } from '../base/bootstrap-turn-filter.js';
import { createHookHistoryStartupCheckpoint } from '../base/hook-history-checkpoint.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import { enrichFlashModelSteps, readFlashSessionBindings, type QwenWorkCNFlashSource, type QwenWorkCNModelStep } from './qwen-work-cn-flash-usage.js';
import { enrichQwenWorkCNMultimodal } from './qwen-work-cn-multimodal.js';
import { resolveQwenWorkCNDatabase, resolveQwenWorkCNRoot } from './qwen-work-cn-sqlite-input.js';
import { collectQwenWorkCNNative, nativeStartupState, retainQwenWorkCNHooks, type QwenWorkCNNativeState } from './qwen-work-cn-native.js';

const NANO_PER_MILLI = 1_000_000n;
const SEGMENT_TIMING_TOLERANCE_MS = 5 * 60 * 1000;
const SEGMENT_STATE_TTL_MS = 60 * 60 * 1000;
const HOOK_OFFSET_MAP_KEY = 'hookLogOffsets';
const MAX_HOOK_READ_BYTES = 16 * 1024 * 1024;
const HOOK_TAIL_WAIT_MS = 10_000;

type HookOffsetMap = Record<string, number>;
type HookTail = { offset: number; since: number };
type WaitingPrompt = { sessionId: string; at: number };

export function qwenWorkCNDefaultAllowedRootPaths(): string[] {
  return [
    resolveHome('~/.qwenworkcn/workspace'),
    resolveHome('~/.qwenworkcn/tmp'),
  ];
}

export function resolveQwenWorkCNAllowedRootPaths(userPaths?: string[]): string[] {
  return mergeAllowedRootPaths(qwenWorkCNDefaultAllowedRootPaths(), userPaths);
}

export class QwenWorkCNTraceInput extends BaseInput {
  readonly id = 'qwen-work-cn-trace';
  readonly agentType = ClientType.QwenWorkCN;
  readonly collectionMethod = CollectionMethod.HookJsonl;

  private readonly logDir: string;
  private readonly segmentsRoot: string;
  private readonly flashSource: QwenWorkCNFlashSource;
  private readonly defaultDesktopDb: boolean;
  private stagedCheckpoint?: InputState;
  private queuedPrevious?: InputState;
  private segmentBatch?: {
    offsets: Map<string, InputState>;
    rollback: Array<() => void>;
  };
  private readonly lastWarning = new Map<string, number>();
  private readonly multimodal: {
    uploadMode: MultimodalUploadMode;
    processor: MultimodalProcessor;
    allowedRootPaths: string[];
  } | null;
  private multimodalStopped = false;
  private readonly segmentPairs = new Map<string, SegmentLlmPair[]>();
  private readonly segmentToolTimings = new Map<string, Map<string, SegmentToolTiming>>();
  private readonly subagentTurns = new Map<string, Map<string, number>>();
  private readonly inFlightPairs = new Map<string, Map<string, InFlightPair>>();
  private readonly segmentDirBySession = new Map<string, CachedSegmentDir>();

  constructor(opts: QwenWorkCNTraceInputOptions) {
    super({ ...opts, pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS });
    this.logDir = opts.logDir ?? resolveHome('~/.loongsuite-pilot/logs/qwen-work-cn/history');
    this.segmentsRoot = opts.segmentsRoot ?? resolveHome('~/.qwenworkcn/logs/sessions');
    this.flashSource = {
      desktopDb: opts.flashSource?.desktopDb ?? path.join(resolveQwenWorkCNRoot(), 'data', 'agents.db'),
      flashDb: path.resolve(opts.flashSource?.flashDb ?? resolveHome('~/.qwenworkcn/.harness/flash-cli/qwenwork/qwenwork.db')),
    };
    this.defaultDesktopDb = !opts.flashSource?.desktopDb;
    const uploadMode = opts.multimodal?.uploadMode ?? 'none';
    const processor = opts.multimodal?.processor;
    this.multimodal = opts.multimodal?.enabled === true && processor && uploadMode !== 'none'
      ? {
          uploadMode,
          processor,
          allowedRootPaths: resolveQwenWorkCNAllowedRootPaths(opts.multimodal.allowedRootPaths),
        }
      : null;
  }

  override async stop(): Promise<void> {
    this.multimodalStopped = true;
    await super.stop();
  }

  static async checkAvailability(): Promise<boolean> {
    return directoryExists(resolveHome('~/.qwenworkcn'));
  }

  static getWatchPaths(opts: QwenWorkCNTraceWatchPaths = {}): string[] {
    return [
      opts.logDir ?? resolveHome('~/.loongsuite-pilot/logs/qwen-work-cn/history'),
      opts.segmentsRoot ?? resolveHome('~/.qwenworkcn/logs/sessions'),
    ];
  }

  protected override async onStart(): Promise<void> {
    this.multimodalStopped = false;
    const extra = { ...this.getState().extra };
    if (this.workspacePolicy.repositoryEnabled) {
      if (extra.nativeFlash) {
        delete extra.nativeFlash;
        this.stateStore.set(this.id, { ...this.getState(), extra });
      }
    } else if (!extra.nativeFlash) {
      this.setState({ extra: { ...extra, nativeFlash: nativeStartupState(this.flashSource.flashDb) } });
    }
    await ensureDir(this.logDir);
    const checkpoint = await createHookHistoryStartupCheckpoint(
      this.getState(),
      this.logDir,
      'qwen-work-cn',
    );
    if (!checkpoint) return;
    this.setState(checkpoint.state);
    if (checkpoint.skippedExistingBytes > 0) {
      this.logger.warn('history checkpoint missing, baselining existing file without replay', {
        skippedBytes: checkpoint.skippedExistingBytes,
      });
    }
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    this.stagedCheckpoint = undefined;
    this.queuedPrevious = undefined;
    this.segmentBatch = undefined;
    try {
      const strictRepo = this.workspacePolicy.repositoryEnabled;
      const hook = await this.readHookJsonl();
      let rawEntries = hook.entries;
      let next = hook.state;
      const nativeState = strictRepo ? undefined : next.extra?.nativeFlash as QwenWorkCNNativeState | undefined;
      if (this.defaultDesktopDb && (nativeState || rawEntries.length)) this.flashSource.desktopDb = await resolveQwenWorkCNDatabase();
      let nativeEntries: AgentActivityEntry[] = [];
      if (nativeState) {
        const native = await collectQwenWorkCNNative(this.flashSource, nativeState, rawEntries, message => {
          const now = Date.now();
          if (now - (this.lastWarning.get(message) ?? 0) < 60_000) return;
          this.lastWarning.set(message, now);
          this.logger.warn(message);
        }, hook.waiting).catch(error => {
          this.logger.warn('could not read QwenWorkCN native fallback; preserving progress', { error: String(error) });
          return retainQwenWorkCNHooks(nativeState, rawEntries);
        });
        rawEntries = native.hooks;
        nativeEntries = native.entries;
        next = { ...next, extra: { ...next.extra, nativeFlash: native.state } };
      }
      // The normal Hook filters before writing, but unread pre-policy history
      // can still reach this input. Decide before any attachment processing.
      const candidates = [...filterBootstrapHistoryTurns(rawEntries), ...nativeEntries];
      const entries = this.workspacePolicy.filter(candidates, this.agentType);
      const hookEntries = entries.filter(entry => entry['agent.source'] !== 'qwen-work-cn-native');
      const flashBindings = await this.readFlashBindings(hookEntries);

      if (hookEntries.length) this.beginSegmentBatch(hookEntries);
      for (const [sessionId, cwd] of this.collectSessionCwd(hookEntries)) {
        await this.readSegmentsForSession(sessionId, cwd);
      }

      const output: AgentActivityEntry[] = [];
      for (const turnEntries of this.groupByTurn(entries).values()) {
        const repo = strictRepo && turnEntries[0]
          ? this.workspacePolicy.resolveRepository(turnEntries[0], this.agentType) : undefined;
        // Legacy history and history from before a project rebind do not
        // automatically acquire the current project's repository identity.
        if (strictRepo && (!repo || turnEntries.some(entry => entry['agent.transcript.repository_key'] !== repo.key))) continue;
        if (turnEntries[0]?.['agent.source'] !== 'qwen-work-cn-native') await this.enrichTurn(turnEntries, flashBindings);
        this.injectTraceId(turnEntries);
        for (const entry of turnEntries) {
          (entry as Record<string, unknown>)['gen_ai.agent.type'] = ClientType.QwenWorkCN;
          delete entry['agent.transcript.repository_key'];
          if (repo) {
            entry['git.repo'] = repo.repo;
            entry['git.domain'] = repo.domain;
          } else {
            await enrichCanonicalEntryWithGit(entry, entry, 'qwen-work-cn');
          }
        }
        const multimodal = this.multimodal;
        if (!this.multimodalStopped && multimodal) {
          try {
            await enrichQwenWorkCNMultimodal(turnEntries, {
              uploadMode: multimodal.uploadMode,
              pathToUri: async (filePath, timeUnixMs) => {
                if (this.multimodalStopped) return null;
                if (strictRepo && turnEntries.some(entry =>
                  !this.workspacePolicy.allows(entry, this.agentType) ||
                  this.workspacePolicy.resolveRepository(entry, this.agentType)?.key !== repo?.key
                )) return null;
                return multimodal.processor.pathToUri(filePath, timeUnixMs, {
                  allowedRootPaths: multimodal.allowedRootPaths,
                });
              },
            });
          } catch (err) {
            this.logger.warn('qwen-work-cn multimodal enrich failed; continuing without media', {
              error: String(err),
            });
          }
        }
        output.push(...turnEntries);
      }
      if (output.length) this.stagedCheckpoint = next;
      else {
        if (next !== this.getState()) this.stateStore.set(this.id, next);
        this.commitSegmentOffsets();
        this.segmentBatch = undefined;
      }
      return output;
    } catch (error) {
      this.restoreAbortedDelivery();
      throw error;
    } finally {
      this.evictStaleState();
    }
  }

  protected override onEntriesQueued(): void {
    if (!this.stagedCheckpoint) return;
    this.queuedPrevious = this.getState();
    this.stateStore.set(this.id, this.stagedCheckpoint);
    this.commitSegmentOffsets();
    this.stagedCheckpoint = undefined;
  }

  restoreAbortedDelivery(): void {
    if (this.queuedPrevious) this.stateStore.set(this.id, this.queuedPrevious);
    this.segmentBatch?.rollback.forEach(restore => restore());
    this.segmentBatch = undefined;
    this.stagedCheckpoint = undefined;
    this.queuedPrevious = undefined;
  }

  private beginSegmentBatch(entries: AgentActivityEntry[]): void {
    const rollback: Array<() => void> = [];
    const snapshot = <T>(map: Map<string, T>, id: string) => {
      const before = structuredClone(map.get(id));
      rollback.push(() => {
        if (before === undefined) map.delete(id);
        else map.set(id, before);
      });
    };
    for (const id of new Set(entries.map(entry => entry['gen_ai.session.id']))) {
      if (!id) continue;
      snapshot(this.segmentPairs, id);
      snapshot(this.inFlightPairs, id);
      snapshot(this.segmentToolTimings, id);
      snapshot(this.subagentTurns, id);
    }
    this.segmentBatch = { offsets: new Map(), rollback };
  }

  private commitSegmentOffsets(): void {
    if (!this.segmentBatch) return;
    for (const [key, next] of this.segmentBatch.offsets) {
      const previous = this.stateStore.get(key);
      this.segmentBatch.rollback.push(() => this.stateStore.set(key, previous));
      this.stateStore.set(key, next);
    }
  }

  private async readHookJsonl(): Promise<{ state: InputState; entries: AgentActivityEntry[]; waiting?: WaitingPrompt[] }> {
    const today = getTodayDateString();
    const state = this.getState();
    const fileNames = await this.listHookFiles();
    if (fileNames.length === 0) return { state, entries: [] };

    const persistedOffsets = this.getHookOffsetMap(state.extra?.[HOOK_OFFSET_MAP_KEY]);
    const offsets = persistedOffsets
      ? { ...persistedOffsets }
      : await this.seedHookOffsets(fileNames, state.lastFile, state.lastOffset, today);
    const identities: Record<string, string> = {};
    const previousIdentities = state.extra?.hookLogIdentities as Record<string, string> | undefined;
    for (const fileName of fileNames) {
      if (previousIdentities?.[fileName] !== undefined) identities[fileName] = previousIdentities[fileName];
      const stat = await fs.lstat(path.join(this.logDir, fileName)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat?.isFile()) continue;
      const identity = fileIdentity(stat);
      if (previousIdentities?.[fileName] !== undefined && !matchesFileIdentity(previousIdentities[fileName], stat)) offsets[fileName] = 0;
      identities[fileName] = identity;
    }
    const candidates = (await this.getHookCandidates(fileNames, offsets)).filter(file => identities[file] !== undefined);
    const entries: AgentActivityEntry[] = [];
    const previousTails = state.extra?.hookTails as Record<string, HookTail> | undefined;
    const tails: Record<string, HookTail> = {};
    const waiting: WaitingPrompt[] = [];

    for (const fileName of candidates) {
      const previous = previousIdentities?.[fileName] === identities[fileName] ? previousTails?.[fileName] : undefined;
      const result = await this.readHookFile(fileName, offsets[fileName] ?? 0, previous);
      if (result.tail) {
        tails[fileName] = { offset: result.offset, since: result.tail.since };
        waiting.push(result.tail.prompt);
      }
      offsets[fileName] = result.offset;
      entries.push(...result.entries);
    }

    const liveFiles = new Set(fileNames);
    const prunedOffsets: HookOffsetMap = {};
    for (const [fileName, offset] of Object.entries(offsets)) {
      if (liveFiles.has(fileName)) prunedOffsets[fileName] = offset;
    }

    const checkpointFile = candidates[candidates.length - 1] ?? fileNames[fileNames.length - 1];
    if (checkpointFile && (
      !persistedOffsets
      || state.lastFile !== checkpointFile
      || state.lastOffset !== (prunedOffsets[checkpointFile] ?? 0)
      || !this.sameHookOffsets(persistedOffsets, prunedOffsets)
      || JSON.stringify(previousTails ?? {}) !== JSON.stringify(tails)
      || JSON.stringify(previousIdentities) !== JSON.stringify(identities)
    )) {
      const next = {
        ...state,
        lastFile: checkpointFile,
        lastOffset: prunedOffsets[checkpointFile] ?? 0,
        extra: {
          ...(state.extra ?? {}),
          [HOOK_OFFSET_MAP_KEY]: prunedOffsets,
          hookLogIdentities: identities,
          hookTails: tails,
          hookLogDir: path.resolve(this.logDir),
          hookLogPrefix: 'qwen-work-cn',
        },
      };
      return { state: next, entries, waiting };
    }
    return { state, entries, waiting };
  }

  private async readHookFile(
    fileName: string,
    startOffset: number,
    previous?: HookTail,
  ): Promise<{ entries: AgentActivityEntry[]; offset: number; tail?: { since: number; prompt: WaitingPrompt } }> {
    const logFile = path.join(this.logDir, fileName);
    let stat;
    try {
      stat = await fs.stat(logFile);
    } catch {
      return { entries: [], offset: startOffset };
    }

    let offset = startOffset;
    if (offset > 0 && stat.size < offset) offset = 0;
    if (stat.size <= offset) return { entries: [], offset: stat.size };

    const handle = await fs.open(logFile, 'r');
    const entries: AgentActivityEntry[] = [];
    try {
      const readSize = Math.min(stat.size - offset, MAX_HOOK_READ_BYTES);
      const buffer = Buffer.alloc(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
      const chunk = buffer.subarray(0, bytesRead);
      // Never advance beyond a complete JSONL row. This also protects a UTF-8
      // sequence split at the read boundary because decoding stops at '\n'.
      const lastNewLine = chunk.lastIndexOf(0x0a);
      if (lastNewLine < 0) return { entries, offset };
      const consumedBytes = lastNewLine + 1;
      const text = chunk.subarray(0, lastNewLine).toString('utf-8');
      let lineOffset = offset;
      let tailOffset = offset;
      for (const line of text.split('\n')) {
        const start = lineOffset;
        lineOffset += Buffer.byteLength(line) + 1;
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as AgentActivityEntry;
          delete record.version;
          if (record['event.name']) {
            entries.push(record);
            tailOffset = start;
          }
        } catch {
          this.logger.warn('invalid QwenWorkCN history JSONL line');
        }
      }
      const last = entries.at(-1);
      const native = this.getState().extra?.nativeFlash as QwenWorkCNNativeState | undefined;
      if (last?.['event.name'] === 'other' && last['gen_ai.turn.id'] && !last[PROMPT_CORRELATION_FIELD]
        && native && !this.workspacePolicy.repositoryEnabled) {
        const sessionId = last['gen_ai.session.id'];
        const at = Number(last.time_unix_nano) / 1e6;
        const now = Date.now();
        const since = previous?.offset === tailOffset ? previous.since : now;
        if (sessionId && Number.isFinite(at) && at > 0 && at >= native.since && now >= since && now - since < HOOK_TAIL_WAIT_MS) {
          entries.pop();
          return { entries, offset: tailOffset, tail: { since, prompt: { sessionId, at } } };
        }
      }
      return { entries, offset: offset + consumedBytes };
    } finally {
      await handle.close();
    }
  }

  private async listHookFiles(): Promise<string[]> {
    let fileNames: string[];
    try {
      fileNames = await fs.readdir(this.logDir);
    } catch {
      return [];
    }
    return fileNames
      .filter(fileName => /^qwen-work-cn-\d{4}-\d{2}-\d{2}\.jsonl$/.test(fileName))
      .sort();
  }

  private async getHookCandidates(fileNames: string[], offsets: HookOffsetMap): Promise<string[]> {
    const candidates: string[] = [];
    for (const fileName of fileNames) {
      try {
        const size = (await fs.stat(path.join(this.logDir, fileName))).size;
        // A greater offset means the file was truncated/replaced and must be
        // replayed from zero. A smaller offset means it still has unread data.
        if ((offsets[fileName] ?? 0) !== size) candidates.push(fileName);
      } catch {
        // A concurrently rotated file will be retried if it reappears.
      }
    }
    return candidates;
  }

  private getHookOffsetMap(raw: unknown): HookOffsetMap | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const offsets: HookOffsetMap = {};
    for (const [fileName, offset] of Object.entries(raw)) {
      if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) {
        offsets[fileName] = offset;
      }
    }
    return Object.keys(offsets).length > 0 ? offsets : null;
  }

  private async seedHookOffsets(
    fileNames: string[],
    lastFile: string | undefined,
    lastOffset: number | undefined,
    today: string,
  ): Promise<HookOffsetMap> {
    const offsets: HookOffsetMap = {};
    for (const fileName of fileNames) {
      try {
        offsets[fileName] = (await fs.stat(path.join(this.logDir, fileName))).size;
      } catch {
        offsets[fileName] = 0;
      }
    }

    if (lastFile && fileNames.includes(lastFile)) {
      // Legacy checkpoint migration: resume the checkpoint file, baseline
      // older history, and consume every date file created after it. This
      // preserves data across multi-day downtime, not only one midnight.
      offsets[lastFile] = lastOffset ?? 0;
      for (const fileName of fileNames) {
        if (fileName > lastFile) offsets[fileName] = 0;
      }
    } else {
      // True cold start follows the existing no-replay policy.
      const todayFile = `qwen-work-cn-${today}.jsonl`;
      if (fileNames.includes(todayFile)) offsets[todayFile] = 0;
    }
    return offsets;
  }

  private sameHookOffsets(left: HookOffsetMap, right: HookOffsetMap): boolean {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && rightKeys.every(fileName => left[fileName] === right[fileName]);
  }

  private collectSessionCwd(entries: AgentActivityEntry[]): Map<string, string> {
    const sessions = new Map<string, string>();
    for (const entry of entries) {
      const sessionId = entry['gen_ai.session.id'] as string | undefined;
      const cwd = entry['agent.qwenworkcn.cwd'] as string | undefined;
      if (sessionId && cwd && !sessions.has(sessionId)) sessions.set(sessionId, cwd);
    }
    return sessions;
  }

  private encodeWorkspace(cwd: string): string {
    return cwd.replace(/\//g, '-').replace(/\./g, '-');
  }

  private async readSegmentsForSession(sessionId: string, cwd: string): Promise<void> {
    const segmentDir = await this.resolveSegmentsDir(sessionId, cwd);
    if (!segmentDir) return;
    let files: string[];
    try {
      files = (await fs.readdir(segmentDir, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => path.join(segmentDir, entry.name))
        .sort();
    } catch {
      return;
    }
    for (const file of files) await this.readSegmentFile(sessionId, file);
  }

  private async resolveSegmentsDir(sessionId: string, cwd: string): Promise<string | undefined> {
    const cached = this.segmentDirBySession.get(sessionId);
    if (cached) {
      cached.seenAtMs = Date.now();
      return cached.path;
    }

    const preferred = path.join(this.segmentsRoot, this.encodeWorkspace(cwd), sessionId, 'segments');
    if (await isDirectory(preferred)) {
      this.segmentDirBySession.set(sessionId, { path: preferred, seenAtMs: Date.now() });
      return preferred;
    }

    let workspaceDirs: import('node:fs').Dirent[];
    try {
      workspaceDirs = await fs.readdir(this.segmentsRoot, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const workspaceDir of workspaceDirs) {
      if (!workspaceDir.isDirectory()) continue;
      const candidate = path.join(this.segmentsRoot, workspaceDir.name, sessionId, 'segments');
      if (await isDirectory(candidate)) {
        this.segmentDirBySession.set(sessionId, { path: candidate, seenAtMs: Date.now() });
        return candidate;
      }
    }
    return undefined;
  }

  private async readSegmentFile(sessionId: string, filePath: string): Promise<void> {
    const stateKey = `${this.id}:segment:${filePath}`;
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return;
    }
    const inode = (stat as unknown as { ino: number }).ino;
    const current = this.segmentBatch?.offsets.get(stateKey) ?? this.stateStore.get(stateKey);
    const previousInode = current.extra?.inode;
    const stage = (lastOffset: number) => {
      const next = { ...current, lastOffset, extra: { ...current.extra, inode } };
      if (this.segmentBatch) this.segmentBatch.offsets.set(stateKey, next);
      else this.stateStore.set(stateKey, next);
    };
    let offset = previousInode !== undefined && previousInode !== inode ? 0 : current.lastOffset ?? 0;
    if (offset > 0 && stat.size < offset) offset = 0;
    if (stat.size <= offset) {
      stage(offset);
      return;
    }

    const handle = await fs.open(filePath, 'r');
    let text = '';
    try {
      const readSize = Math.min(stat.size - offset, 16 * 1024 * 1024);
      const buffer = Buffer.alloc(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
      const chunk = buffer.subarray(0, bytesRead);
      // Segment files are live JSONL streams. Never checkpoint bytes beyond a
      // complete row, even when this read reached the current end of file.
      const lastNewLine = chunk.lastIndexOf(0x0a);
      if (lastNewLine < 0) {
        stage(offset);
        return;
      }
      const consumedBytes = lastNewLine + 1;
      text = chunk.subarray(0, lastNewLine).toString('utf-8');
      stage(offset + consumedBytes);
    } finally {
      await handle.close();
    }

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        this.handleSegmentEvent(sessionId, JSON.parse(line) as SegmentEvent);
      } catch {
        this.logger.warn('invalid QwenWorkCN segment JSONL line');
      }
    }
  }

  private handleSegmentEvent(sessionId: string, event: SegmentEvent): void {
    const seenAtMs = Date.now();
    if (event.type === 'turn.started') {
      if (event.turn_id && (event.data?.is_subagent === true || isIgnoredTurn(event.turn_id))) {
        const turns = this.subagentTurns.get(sessionId) ?? new Map<string, number>();
        turns.set(event.turn_id, seenAtMs);
        this.subagentTurns.set(sessionId, turns);
      }
      return;
    }

    if (event.type === 'model.request.started') {
      if (!event.turn_id || !event.request_id || !event.ts || this.shouldSkipTurn(sessionId, event.turn_id)) return;
      const startNano = isoToNano(event.ts);
      if (!startNano) return;
      const pairs = this.inFlightPairs.get(sessionId) ?? new Map<string, InFlightPair>();
      pairs.set(event.request_id, {
        turnId: event.turn_id,
        startNano,
        model: event.data?.model || '',
        seenAtMs,
      });
      this.inFlightPairs.set(sessionId, pairs);
      return;
    }

    if (event.type === 'model.response.completed') {
      if (!event.turn_id || !event.request_id || !event.ts || this.shouldSkipTurn(sessionId, event.turn_id)) return;
      const inFlight = this.inFlightPairs.get(sessionId)?.get(event.request_id);
      const endNano = isoToNano(event.ts);
      if (!inFlight || !endNano) return;
      this.inFlightPairs.get(sessionId)?.delete(event.request_id);
      const pairs = this.segmentPairs.get(sessionId) ?? [];
      pairs.push({
        turnId: inFlight.turnId,
        startNano: inFlight.startNano,
        endNano,
        model: event.data?.model || inFlight.model,
        usage: extractUsage(event.data),
        seenAtMs,
      });
      this.segmentPairs.set(sessionId, pairs);
      return;
    }

    if (event.type === 'tool.requested' || event.type === 'tool.execution.finished') {
      if (!event.turn_id || !event.tool_call_id || !event.ts || this.shouldSkipTurn(sessionId, event.turn_id)) return;
      const timestampNano = isoToNano(event.ts);
      if (!timestampNano) return;
      const timings = this.segmentToolTimings.get(sessionId) ?? new Map<string, SegmentToolTiming>();
      const timing = timings.get(event.tool_call_id) ?? { turnId: event.turn_id, seenAtMs };
      timing.seenAtMs = seenAtMs;
      if (event.type === 'tool.requested') timing.requestedNano = timestampNano;
      else timing.finishedNano = timestampNano;
      timings.set(event.tool_call_id, timing);
      this.segmentToolTimings.set(sessionId, timings);
    }
  }

  private shouldSkipTurn(sessionId: string, turnId: string): boolean {
    return isIgnoredTurn(turnId) || this.subagentTurns.get(sessionId)?.has(turnId) === true;
  }

  private async readFlashBindings(entries: AgentActivityEntry[]): Promise<Map<string, string>> {
    const sessionIds = [...new Set(entries
      .filter(entry => entry['event.name'] === 'llm.request')
      .map(entry => entry['gen_ai.session.id']).filter(Boolean))];
    try {
      return await readFlashSessionBindings(this.flashSource, sessionIds);
    } catch (error) {
      this.logger.warn('could not read QwenWorkCN Flash session bindings', { code: (error as NodeJS.ErrnoException).code });
      return new Map();
    }
  }

  private async enrichTurn(entries: AgentActivityEntry[], flashBindings: Map<string, string>): Promise<void> {
    const sessionId = entries.find(entry => entry['gen_ai.session.id'])?.['gen_ai.session.id'] as string | undefined;
    const turnId = entries.find(entry => entry['gen_ai.turn.id'])?.['gen_ai.turn.id'] as string | undefined;
    const steps = this.groupByStep(entries);
    const stepOrder = [...steps.keys()].filter((key): key is string => key !== undefined);
    const nativeSessionId = sessionId ? flashBindings.get(sessionId) : undefined;
    const flashSteps: QwenWorkCNModelStep[] = [];

    if (sessionId) {
      for (const stepId of stepOrder) {
        const stepEntries = steps.get(stepId);
        if (!stepEntries) continue;
        const request = stepEntries.find(entry => entry['event.name'] === 'llm.request');
        const response = stepEntries.find(entry => entry['event.name'] === 'llm.response');
        if (request && response) {
          const pair = this.takeSegmentPair(sessionId, turnId, request, response);
          if (pair) {
            (request as Record<string, unknown>).time_unix_nano = pair.startNano;
            (response as Record<string, unknown>).time_unix_nano = pair.endNano;
            if (pair.model) {
              for (const entry of stepEntries) {
                if (!entry['gen_ai.request.model']
                  || entry['gen_ai.request.model'] === 'auto'
                  || entry['gen_ai.request.model'] === 'unknown') {
                  (entry as Record<string, unknown>)['gen_ai.request.model'] = pair.model;
                }
                if (entry['event.name'] === 'llm.response') {
                  (entry as Record<string, unknown>)['gen_ai.response.model'] = pair.model;
                }
              }
            }
            this.applyUsage(response, pair.usage);
          }
          if (nativeSessionId) {
            const toolIds = stepEntries.filter(entry => entry['event.name'] === 'tool.call')
              .map(entry => entry['gen_ai.tool.call.id'] ?? '');
            flashSteps.push({ request, response, toolIds });
          }
        }
        this.applyToolTiming(sessionId, stepEntries);
      }
    }

    if (nativeSessionId && flashSteps.length > 0) {
      try {
        await enrichFlashModelSteps(this.flashSource.flashDb, nativeSessionId, flashSteps);
      } catch (error) {
        this.logger.warn('could not read QwenWorkCN Flash model calls', { code: (error as NodeJS.ErrnoException).code });
      }
    }

    for (let index = 0; index < stepOrder.length - 1; index++) {
      const current = steps.get(stepOrder[index]);
      const next = steps.get(stepOrder[index + 1]);
      const nextRequest = next?.find(entry => entry['event.name'] === 'llm.request');
      const nextStart = nextRequest?.time_unix_nano as string | undefined;
      if (!current || !nextStart) continue;
      const nextStartNano = BigInt(nextStart);
      for (const entry of current) {
        const timestamp = entry.time_unix_nano as string | undefined;
        if (entry['event.name'] === 'tool.result' && timestamp && BigInt(timestamp) > nextStartNano) {
          (entry as Record<string, unknown>).time_unix_nano = String(nextStartNano - NANO_PER_MILLI);
        }
      }
    }
  }

  private applyUsage(response: AgentActivityEntry, usage: TokenUsage): void {
    const inputTokens = positiveNumber(usage.inputTokens);
    const outputTokens = positiveNumber(usage.outputTokens);
    const cacheReadTokens = positiveNumber(usage.cacheReadInputTokens);
    const cacheCreationTokens = positiveNumber(usage.cacheCreationInputTokens);
    const target = response as Record<string, unknown>;
    if (inputTokens) target['gen_ai.usage.input_tokens'] = inputTokens;
    if (outputTokens) target['gen_ai.usage.output_tokens'] = outputTokens;
    if (inputTokens || outputTokens) target['gen_ai.usage.total_tokens'] = (inputTokens ?? 0) + (outputTokens ?? 0);
    if (cacheReadTokens) target['gen_ai.usage.cache_read.input_tokens'] = cacheReadTokens;
    if (cacheCreationTokens) target['gen_ai.usage.cache_creation.input_tokens'] = cacheCreationTokens;
  }

  private takeSegmentPair(
    sessionId: string,
    turnId: string | undefined,
    request: AgentActivityEntry,
    response: AgentActivityEntry,
  ): SegmentLlmPair | undefined {
    const pairs = this.segmentPairs.get(sessionId);
    if (!pairs?.length) return undefined;
    let index = turnId ? pairs.findIndex(pair => pair.turnId === turnId) : -1;
    if (index < 0) {
      index = pairs.findIndex(pair => isCompatiblePair(pair, request, response));
    }
    if (index < 0) return undefined;
    const [pair] = pairs.splice(index, 1);
    if (pairs.length === 0) this.segmentPairs.delete(sessionId);
    return pair;
  }

  private applyToolTiming(sessionId: string, entries: AgentActivityEntry[]): void {
    const timings = this.segmentToolTimings.get(sessionId);
    if (!timings) return;
    for (const entry of entries) {
      const callId = entry['gen_ai.tool.call.id'] as string | undefined;
      const timing = callId ? timings.get(callId) : undefined;
      if (!timing) continue;
      if (entry['event.name'] === 'tool.call' && timing.requestedNano) {
        (entry as Record<string, unknown>).time_unix_nano = timing.requestedNano;
      } else if (entry['event.name'] === 'tool.result' && timing.finishedNano) {
        (entry as Record<string, unknown>).time_unix_nano = timing.finishedNano;
      }
    }
  }

  private groupByStep(entries: AgentActivityEntry[]): Map<string | undefined, AgentActivityEntry[]> {
    const groups = new Map<string | undefined, AgentActivityEntry[]>();
    for (const entry of entries) {
      const stepId = (entry['gen_ai.step.id'] as string) || undefined;
      const group = groups.get(stepId) ?? [];
      group.push(entry);
      groups.set(stepId, group);
    }
    return groups;
  }

  private groupByTurn(entries: AgentActivityEntry[]): Map<string, AgentActivityEntry[]> {
    const groups = new Map<string, AgentActivityEntry[]>();
    for (const entry of entries) {
      const turnId = (entry['gen_ai.turn.id'] as string) || 'unknown';
      const group = groups.get(turnId) ?? [];
      group.push(entry);
      groups.set(turnId, group);
    }
    return groups;
  }

  private injectTraceId(entries: AgentActivityEntry[]): void {
    const native = entries.find(entry => entry['agent.source'] === 'qwen-work-cn-native');
    const traceId = native
      ? crypto.createHash('sha256').update(JSON.stringify(['qwen-work-cn-native', native['gen_ai.session.id'], native['gen_ai.turn.id']])).digest('hex').slice(0, 32)
      : crypto.randomBytes(16).toString('hex');
    for (const entry of entries) (entry as Record<string, unknown>).trace_id = traceId;
  }

  private evictStaleState(): void {
    const cutoff = Date.now() - SEGMENT_STATE_TTL_MS;
    evictArrayMap(this.segmentPairs, pair => pair.seenAtMs >= cutoff);
    evictNestedMap(this.segmentToolTimings, timing => timing.seenAtMs >= cutoff);
    evictNestedMap(this.subagentTurns, seenAtMs => seenAtMs >= cutoff);
    evictNestedMap(this.inFlightPairs, pair => pair.seenAtMs >= cutoff);
    for (const [sessionId, cached] of this.segmentDirBySession) {
      if (cached.seenAtMs < cutoff) this.segmentDirBySession.delete(sessionId);
    }
  }
}

export interface QwenWorkCNTraceInputOptions extends InputOptions {
  logDir?: string;
  segmentsRoot?: string;
  flashSource?: QwenWorkCNFlashSource;
  /** Cached multimodal policy. Omitted means collection stays text-only. */
  multimodal?: {
    enabled: boolean;
    uploadMode?: MultimodalUploadMode;
    processor?: MultimodalProcessor;
    allowedRootPaths?: string[];
  };
}

export type QwenWorkCNTraceWatchPaths = Pick<
  QwenWorkCNTraceInputOptions,
  'logDir' | 'segmentsRoot'
>;

interface SegmentEvent {
  ts?: string;
  type?: string;
  turn_id?: string;
  request_id?: string;
  tool_call_id?: string;
  data?: {
    model?: string;
    is_subagent?: boolean;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface InFlightPair {
  turnId: string;
  startNano: string;
  model: string;
  seenAtMs: number;
}

interface SegmentLlmPair extends InFlightPair {
  endNano: string;
  usage: TokenUsage;
}

interface SegmentToolTiming {
  turnId: string;
  requestedNano?: string;
  finishedNano?: string;
  seenAtMs: number;
}

interface CachedSegmentDir {
  path: string;
  seenAtMs: number;
}

function extractUsage(data: SegmentEvent['data']): TokenUsage {
  return {
    inputTokens: positiveNumber(data?.input_tokens),
    outputTokens: positiveNumber(data?.output_tokens),
    cacheReadInputTokens: positiveNumber(data?.cache_read_input_tokens),
    cacheCreationInputTokens: positiveNumber(data?.cache_creation_input_tokens),
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isoToNano(value: string): string | undefined {
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? undefined : String(BigInt(millis) * NANO_PER_MILLI);
}

function isCompatiblePair(
  pair: SegmentLlmPair,
  request: AgentActivityEntry,
  response: AgentActivityEntry,
): boolean {
  const requestNano = request.time_unix_nano as string | undefined;
  const responseNano = response.time_unix_nano as string | undefined;
  return !!requestNano && !!responseNano
    && isWithinTolerance(pair.startNano, requestNano)
    && isWithinTolerance(pair.endNano, responseNano);
}

function isWithinTolerance(left: string, right: string): boolean {
  try {
    const delta = BigInt(left) - BigInt(right);
    const absolute = delta < 0n ? -delta : delta;
    return absolute <= BigInt(SEGMENT_TIMING_TOLERANCE_MS) * NANO_PER_MILLI;
  } catch {
    return false;
  }
}

function isIgnoredTurn(turnId: string): boolean {
  return turnId.startsWith('qoderwork-memory-sink');
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

function evictArrayMap<T>(map: Map<string, T[]>, keep: (value: T) => boolean): void {
  for (const [key, values] of map) {
    const retained = values.filter(keep);
    if (retained.length) map.set(key, retained);
    else map.delete(key);
  }
}

function evictNestedMap<T>(map: Map<string, Map<string, T>>, keep: (value: T) => boolean): void {
  for (const [key, values] of map) {
    for (const [nestedKey, value] of values) {
      if (!keep(value)) values.delete(nestedKey);
    }
    if (values.size === 0) map.delete(key);
  }
}
