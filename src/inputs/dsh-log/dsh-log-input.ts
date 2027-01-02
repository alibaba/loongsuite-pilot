import { producerReadFlags } from '../../utils/producer-log-dir.js';
import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import { fileIdentity, matchesFileIdentity } from '../../utils/file-identity.js';
import * as path from 'node:path';
import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry, InputState } from '../../types/index.js';
import type { CommittedInputBatch } from '../base/input-runtime-metrics.js';
import { directoryExists, resolveHome } from '../../utils/fs-utils.js';
import { createLogger } from '../../utils/logger.js';
import {
  BaseSessionInput,
  type SessionInputOptions,
} from '../base/base-session-input.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import { DshDelegations, linkDshDelegations } from './dsh-delegations.js';
import {
  transformDshRecordEntries,
  newState,
  parseDshRequestHeader,
  type DshEventAggregatorState,
} from '../dsh/dsh-event-transform.js';

const DEFAULT_SESSION_DIR = '~/.loongsuite-pilot/logs/dsh';
const DEFAULT_FILE_PATTERN = 'dsh-*.jsonl';
const DSH_STATE_VERSION = 1;
const READ_BUDGET_BYTES = 8 * 1024 * 1024;
// Allow one record to cross the normal poll budget, while bounding decoding.
const MAX_RECORD_BYTES = 2 * READ_BUDGET_BYTES;
const READ_CHUNK_BYTES = 256 * 1024;
const SEGMENT = /\.segment-(\d{12})-[a-f0-9]{32}\.jsonl$/;
const LEGACY_SCAN_BYTES = 4 * 1024 * 1024;
const logger = createLogger('DshLogInput');

interface DshFileRuntimeState {
  aggregator: DshEventAggregatorState;
  delegations: DshDelegations;
  inode: number;
  backlogged?: boolean;
  predecessor?: string;
  boundSessionId?: string;
  activeTurnStartOffset?: number;
  lastHeaderOffset?: number;
  lastSystemOffset?: number;
  incompleteTail?: { size: number; mtimeMs: number; ctimeMs: number };
}

interface DshBatch {
  entries: AgentActivityEntry[];
  metrics: CommittedInputBatch;
  checkpoint?: InputState;
}

interface DshScanResult {
  offset: number;
  readEnd: number;
  discardedLineStart?: number;
}

export interface DshLogInputOptions
  extends Omit<SessionInputOptions, 'sessionDir' | 'filePattern'> {
  sessionDir?: string;
  filePattern?: string;
}

function systemRecord(record: Record<string, unknown>) {
  if (record.type === 'system/message') return record;
  const message = (record.data as Record<string, unknown> | undefined)?.rotatedSystemMessage;
  if (record.type === 'request/header' && message) return { ...record, type: 'system/message', data: { message } };
}

/** Collect raw dsh session events emitted by the Pilot plugin. */
export class DshLogInput extends BaseSessionInput {
  readonly id = 'dsh-log';
  readonly agentType = ClientType.Dsh;
  private readonly fileStates = new Map<string, DshFileRuntimeState>();
  private discoveryComplete = true;

  constructor(opts: DshLogInputOptions) {
    super({
      stateStore: opts.stateStore,
      sessionDir: opts.sessionDir ?? resolveHome(DEFAULT_SESSION_DIR),
      filePattern: opts.filePattern ?? DEFAULT_FILE_PATTERN,
      pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    });
  }

  static async checkAvailability(): Promise<boolean> {
    return directoryExists(resolveHome(DEFAULT_SESSION_DIR));
  }

  static getWatchPaths(): string[] {
    return [resolveHome(DEFAULT_SESSION_DIR)];
  }

  /**
   * DSH keeps cross-line request/tool state and may reuse one request header
   * across completed turns. This DSH-local loop records byte-accurate recovery
   * offsets without changing BaseSessionInput for other agents.
   */
  protected async collect(): Promise<AgentActivityEntry[]> {
    const files = await this.discoverSessionFiles();
    const batches = new Map<string, DshBatch>();
    const deferred = new Set<string>();
    const unreadableWriters = new Set<string>();
    const present = new Set(files);
    const prefix = `${this.id}:`;
    const reclaimed = new Set(this.stateStore.keys().filter(key => key.startsWith(prefix))
      .map(key => key.slice(prefix.length)).filter(file => !present.has(file)));
    // Files are sorted by writer and zero-padded segment number. Retention
    // can reclaim a closed file between polls, leaving its checkpoint here.
    const segments = new Map<string, string>();
    const sessions = new Map<string, DshFileRuntimeState>();
    for (const file of reclaimed) segments.set(segmentKey(file), file);
    for (const filePath of files) {
      const segment = SEGMENT.exec(filePath);
      const key = segmentKey(filePath);
      if (!segments.has(key)) segments.set(key, filePath);
      const prior = segment ? segments.get(segmentKey(filePath, -1)) : undefined;
      // Only the first read can migrate a segment. A discovered predecessor
      // that failed to load must be retried, unlike a reclaimed checkpoint.
      if (prior && present.has(prior)) {
        const previous = sessions.get(prior);
        if (previous?.backlogged || (!previous && this.stateStore.getOffset(prefix + filePath) === 0)) {
          // On a cold start only the successor may identify the missing writer.
          // Use its header to delay children, never as proof of a dispatch.
          const sid = previous?.boundSessionId ?? this.stateStore.get(prefix + prior).extra?.dshBoundSessionId
            ?? (await this.readRecordAtOffset(filePath, 0, MAX_RECORD_BYTES).catch(() => undefined))?.sid;
          if (typeof sid === 'string') deferred.add(sid);
          segments.set(key, prior);
          continue;
        }
      }
      try {
        const batch = await this.processDshFile(filePath, prior);
        if (batch) batches.set(filePath, batch);
        const runtime = this.fileStates.get(filePath);
        if (!runtime || (segment && !runtime.boundSessionId)) continue;
        // The dispatch can still be beyond this poll's budget, even without rotation.
        if (runtime.backlogged && runtime.boundSessionId) deferred.add(runtime.boundSessionId);
        // Keep only the latest verified segment in the cross-session join.
        // Other writers with the same SID must still make the join ambiguous.
        if (prior && runtime.predecessor
          && runtime.predecessor === this.stateStore.get(prefix + prior).extra?.sourceIdentity) {
          sessions.delete(prior);
        }
        segments.set(key, filePath);
        sessions.set(filePath, runtime);
      } catch (err) {
        const permissionDenied = this.isUnreadableError(err);
        if (permissionDenied) {
          // An unreadable file (ownership mismatch) must not abort the whole
          // cycle — diagnose it once and keep collecting the remaining files.
          await this.diagnoseUnreadablePath(filePath, 'event file');
        } else if (!['ENOENT', 'EIO', 'EBUSY', 'ESTALE'].includes((err as NodeJS.ErrnoException).code ?? '')) {
          throw err;
        }
        const sid = this.fileStates.get(filePath)?.boundSessionId ?? this.stateStore.get(prefix + filePath).extra?.dshBoundSessionId;
        if (typeof sid === 'string') {
          deferred.add(sid);
        } else if (!permissionDenied) {
          // Before the first checkpoint only the plugin's filename is available.
          // It can delay a candidate child, never establish a link.
          const writer = path.basename(filePath.replace(SEGMENT, '.jsonl'), '.jsonl');
          unreadableWriters.add(writer);
          unreadableWriters.add(writer.replace(/-uid\d+$/, ''));
        }
        this.fileStates.delete(filePath);
      }
    }

    // Propagate before committing any offsets, regardless of file order.
    if (deferred.size || unreadableWriters.size) {
      const children = new Map<string, string[]>();
      for (const { boundSessionId, delegations } of sessions.values()) {
        const parent = delegations.state.parent;
        if (!parent || !boundSessionId) continue;
        if (unreadableWriters.size && unreadableWriters.has(`dsh-${parent.replace(/[^a-zA-Z0-9_-]/g, '_')}`)) {
          deferred.add(parent);
        }
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent)!.push(boundSessionId);
      }
      // Set iteration visits newly deferred descendants exactly once.
      for (const parent of deferred) {
        for (const child of children.get(parent) ?? []) deferred.add(child);
      }
    }

    // A child may sort before its parent. Its first export freezes the link,
    // so leave its offset untouched until the parent's dispatches are available.
    const entries: AgentActivityEntry[] = [];
    for (const [file, batch] of batches) {
      const parent = this.fileStates.get(file)?.delegations.state.parent;
      if (parent && deferred.has(parent)) {
        this.fileStates.delete(file);
        sessions.delete(file);
        // Retry from the original delegation state even if retention removed the file.
        const prior = segments.get(segmentKey(file, -1));
        if (prior) {
          this.fileStates.delete(prior);
          reclaimed.delete(prior);
        }
        continue;
      }
      if (batch.checkpoint) this.stateStore.update(prefix + file, batch.checkpoint);
      this.getInputRuntimeAccumulator()?.observeCommittedBatch(batch.metrics);
      entries.push(...batch.entries);
    }

    if (this.discoveryComplete) {
      for (const filePath of reclaimed) {
        this.stateStore.delete(prefix + filePath);
        this.fileStates.delete(filePath);
      }
    }
    linkDshDelegations(entries, sessions, (file, state) => {
      this.stateStore.update(`${this.id}:${file}`, { extra: { dshDelegations: structuredClone(state) } });
    });
    return entries;
  }

  protected async discoverSessionFiles(): Promise<string[]> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(this.sessionDir, { withFileTypes: true });
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      // A temporarily missing/unreadable directory is not proof that the
      // previously tracked files were deleted. Preserve checkpoints so a
      // remount/recreate does not replay their full history.
      this.discoveryComplete = false;
      if (this.isUnreadableError(err)) {
        // Ownership mismatch on the session dir — diagnose once, same contract
        // as the per-file path, instead of a generic warn.
        await this.diagnoseUnreadablePath(this.sessionDir, 'session directory');
      } else if (!missing) {
        logger.warn('failed to discover dsh event logs', {
          sessionDir: this.sessionDir,
          error: String(err),
        });
      }
      return [];
    }
    this.discoveryComplete = true;

    return entries
      .filter(entry => entry.isFile() && matchesFilePattern(entry.name, this.filePattern))
      .map(entry => path.join(this.sessionDir, entry.name))
      .sort();
  }

  protected async processSessionLine(
    record: Record<string, unknown>,
    filePath: string,
  ): Promise<AgentActivityEntry | null> {
    const runtime = this.fileStates.get(filePath) ?? {
      aggregator: newState(),
      delegations: new DshDelegations(),
      inode: 0,
    };
    this.fileStates.set(filePath, runtime);
    return this.processRecord(record, filePath, 0, runtime).at(-1) ?? null;
  }

  private async processDshFile(filePath: string, prior?: string): Promise<DshBatch | undefined> {
    const stateKey = `${this.id}:${filePath}`;
    const stat = await fs.stat(filePath);

    const inode = Number((stat as { ino?: number }).ino ?? 0);
    const persisted = this.stateStore.get(stateKey);
    if (persisted.extra?.sourceIdentity !== fileIdentity(stat) || persisted.extra.sourceUid !== stat.uid) {
      this.stateStore.update(stateKey, {
        extra: { sourceIdentity: fileIdentity(stat), sourceBirthtimeMs: stat.birthtimeMs, sourceUid: stat.uid },
      });
    }
    const persistedInode = typeof persisted.extra?.inode === 'number'
      ? persisted.extra.inode
      : undefined;
    let offset = this.stateStore.getOffset(stateKey);
    const replaced = (persistedInode !== undefined && persistedInode !== inode)
      || (persisted.extra?.sourceIdentity !== undefined && !matchesFileIdentity(persisted.extra.sourceIdentity, stat))
      || (persisted.extra?.sourceIdentity === undefined && (process.platform === 'darwin' || process.platform === 'win32')
        && persisted.extra?.sourceBirthtimeMs !== undefined && persisted.extra.sourceBirthtimeMs !== stat.birthtimeMs);
    const truncated = offset > 0 && stat.size < offset;
    if (replaced || truncated) {
      logger.info('dsh event file replaced or truncated, resetting state', {
        file: filePath,
        recorded: offset,
        actual: stat.size,
        replaced,
      });
      offset = 0;
      this.fileStates.delete(filePath);
      const reset = this.checkpoint(stateKey, 0, inode);
      if (reset) this.stateStore.update(stateKey, reset);
    }

    const discardedLineStart = persisted.extra?.dshDiscardedLineStartOffset;
    const discarding = !replaced && !truncated
      && typeof discardedLineStart === 'number' && Number.isSafeInteger(discardedLineStart)
      && discardedLineStart >= 0 && discardedLineStart < offset
      ? discardedLineStart
      : undefined;
    let runtime = this.fileStates.get(filePath);
    if (!runtime || runtime.inode !== inode) {
      // A skip cursor may sit inside a huge line. Replay only the completed
      // records before that line, then resume the scan at the saved cursor.
      runtime = await this.restoreRuntime(filePath, stateKey, inode, discarding ?? offset);
      this.fileStates.set(filePath, runtime);
    }

    const metrics = this.getInputRuntimeAccumulator();
    metrics?.observeBacklog(stat.size - offset);
    runtime.backlogged = false;
    const tail = runtime.incompleteTail;
    if (stat.size <= offset || (tail?.size === stat.size
      && tail.mtimeMs === stat.mtimeMs && tail.ctimeMs === stat.ctimeMs)) {
      const checkpoint = this.checkpoint(stateKey, offset, inode, runtime, discarding);
      if (checkpoint) this.stateStore.update(stateKey, checkpoint);
      return;
    }

    const segment = offset === 0 ? SEGMENT.exec(filePath) : null;
    const published = segment && await publishedSegment(filePath, segment, stat.uid);
    const entries: AgentActivityEntry[] = [];
    const batch = { bytes: 0, records: 0, parseSuccessRecords: 0, parseFailedRecords: 0, maxRecordBytes: 0 };
    runtime.incompleteTail = undefined;
    const result = await this.scanLines(
      filePath, offset, Math.min(stat.size, offset + READ_BUDGET_BYTES),
      (line, lineOffset, recordBytes) => {
        if (line !== undefined && !line.trim()) return;
        batch.records++;
        batch.maxRecordBytes = Math.max(batch.maxRecordBytes, recordBytes);
        if (line === undefined) {
          batch.parseFailedRecords++;
          logger.warn('oversized dsh session line skipped', { file: filePath, recordBytes });
          return;
        }
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
          if (!record || typeof record !== 'object' || Array.isArray(record)) {
            batch.parseFailedRecords++;
            return;
          }
          batch.parseSuccessRecords++;
        } catch {
          batch.parseFailedRecords++;
          logger.warn('invalid dsh session JSON', { file: filePath, lineOffset });
          return;
        }
        try {
          // The DSH plugin prefixes a rotated turn with its request header.
          // Only delegation evidence crosses files, never offsets or turn state.
          if (prior && published && lineOffset === 0 && !replaced && !truncated && parseDshRequestHeader(record)) {
            const extra = this.stateStore.get(`${this.id}:${prior}`).extra;
            const previous = this.fileStates.get(prior);
            if (extra?.sourceUid === stat.uid && typeof extra.sourceIdentity === 'string'
              && record.sid && record.sid === (previous?.boundSessionId ?? extra.dshBoundSessionId)) {
              runtime.predecessor = extra.sourceIdentity;
              runtime.delegations = previous?.delegations ?? new DshDelegations(extra.dshDelegations);
            }
          }
          entries.push(...this.processRecord(record, filePath, lineOffset, runtime));
        } catch (err) {
          logger.warn('invalid dsh session line', { file: filePath, error: String(err) });
        }
      },
      { extendedEnd: Math.min(stat.size, offset + MAX_RECORD_BYTES), discardedLineStart: discarding },
    );
    // A writer may have copied the header but not yet published its pointer.
    // Do not consume that prefix or let an abandoned segment shadow a live one.
    if (segment && published !== 'active' && batch.records === 1 && runtime.lastHeaderOffset === 0
      && result.offset === stat.size) {
      this.fileStates.delete(filePath);
      return;
    }
    runtime.backlogged = result.readEnd < stat.size;
    if (result.readEnd === stat.size && result.offset < stat.size) {
      runtime.incompleteTail = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
    }
    batch.bytes = result.offset - offset;
    const checkpoint = this.checkpoint(stateKey, result.offset, inode, runtime, result.discardedLineStart);
    return { entries, metrics: batch, checkpoint };
  }

  private async restoreRuntime(
    filePath: string,
    stateKey: string,
    inode: number,
    offset: number,
  ): Promise<DshFileRuntimeState> {
    const extra = this.stateStore.get(stateKey).extra ?? {};
    const runtime: DshFileRuntimeState = {
      aggregator: newState(),
      delegations: new DshDelegations(extra.dshDelegations),
      predecessor: typeof extra.dshPredecessor === 'string' ? extra.dshPredecessor : undefined,
      inode,
      boundSessionId: typeof extra.dshBoundSessionId === 'string'
        ? extra.dshBoundSessionId
        : undefined,
    };

    const hasHeaderOffset = Object.prototype.hasOwnProperty.call(extra, 'dshLastHeaderOffset');
    if (typeof extra.dshLastHeaderOffset === 'number') {
      const headerOffset = extra.dshLastHeaderOffset;
      const headerRecord = Number.isInteger(headerOffset) && headerOffset >= 0 && headerOffset < offset
        ? await this.readRecordAtOffset(filePath, headerOffset, offset)
        : undefined;
      if (!headerRecord || !this.restoreHeader(headerRecord, headerOffset, runtime)) {
        logger.warn('invalid dsh last-header checkpoint; dropping cached header', {
          file: filePath,
          headerOffset,
        });
      }
    } else if (!hasHeaderOffset && offset > 0) {
      const legacyHeader = await this.findLegacyRecord(
        filePath,
        offset,
        runtime.boundSessionId,
        record => !!parseDshRequestHeader(record),
      );
      if (legacyHeader) {
        this.restoreHeader(legacyHeader.record, legacyHeader.offset, runtime);
      }
    }

    // Keep prompt text out of checkpoints. Older checkpoints only tracked headers.
    const systemOffset = extra.dshLastSystemOffset;
    if (typeof systemOffset === 'number' && Number.isSafeInteger(systemOffset)
      && systemOffset >= 0 && systemOffset < offset) {
      const record = await this.readRecordAtOffset(filePath, systemOffset, offset);
      const system = record && systemRecord(record);
      if (system && system.sid === runtime.boundSessionId) {
        this.processRecord(system, filePath, systemOffset, runtime);
      }
    } else if (systemOffset === undefined && offset > 0 && runtime.boundSessionId
      && runtime.aggregator.lastKnownHeader?.system === undefined) {
      const legacy = await this.findLegacyRecord(filePath, offset, runtime.boundSessionId,
        record => !!systemRecord(record));
      if (legacy) this.processRecord(systemRecord(legacy.record)!, filePath, legacy.offset, runtime);
    }

    let replayStart: number | undefined;
    if (
      extra.dshStateVersion === DSH_STATE_VERSION
      && typeof extra.dshActiveTurnStartOffset === 'number'
    ) {
      replayStart = extra.dshActiveTurnStartOffset;
    } else if (
      offset > 0
      && !Object.prototype.hasOwnProperty.call(extra, 'dshActiveTurnStartOffset')
    ) {
      replayStart = await this.findLegacyActiveTurnStart(filePath, offset);
    }

    if (replayStart !== undefined && replayStart >= 0 && replayStart < offset) {
      await this.scanLines(filePath, replayStart, offset, (line, lineOffset) => {
        if (!line?.trim()) return;
        try {
          const record = JSON.parse(line) as Record<string, unknown>;
          // Replay only rebuilds correlation state. Already checkpointed entries
          // are deliberately discarded so restart does not duplicate telemetry.
          this.processRecord(record, filePath, lineOffset, runtime, true);
        } catch (err) {
          logger.warn('invalid dsh replay line', { file: filePath, error: String(err) });
        }
      });
    }
    return runtime;
  }

  private processRecord(
    record: Record<string, unknown>,
    filePath: string,
    lineOffset: number,
    runtime: DshFileRuntimeState,
    replay = false,
  ): AgentActivityEntry[] {
    const sid = typeof record.sid === 'string' && record.sid.length > 0
      ? record.sid
      : undefined;
    if (sid) {
      if (!runtime.boundSessionId) runtime.boundSessionId = sid;
      if (runtime.boundSessionId !== sid) {
        logger.warn('dsh session id changed within one event file; skipping record', {
          file: filePath,
          expectedSessionId: runtime.boundSessionId,
          actualSessionId: sid,
        });
        return [];
      }
    }

    if (record.type === 'turn/start' && sid) {
      runtime.activeTurnStartOffset = lineOffset;
    }
    if (sid && parseDshRequestHeader(record)) {
      runtime.lastHeaderOffset = lineOffset;
    }
    const previousSystem = runtime.aggregator.systemMessage;
    const entries = transformDshRecordEntries(record, ClientType.Dsh, runtime.aggregator);
    runtime.delegations.observe(record, runtime.aggregator, entries, replay);
    if (record.type === 'turn/end') {
      runtime.activeTurnStartOffset = undefined;
    }
    if (record.type === 'request/header') {
      const system = systemRecord(record);
      if (system) transformDshRecordEntries(system, ClientType.Dsh, runtime.aggregator);
    }
    if (previousSystem !== runtime.aggregator.systemMessage) {
      runtime.lastSystemOffset = runtime.aggregator.systemMessage === undefined ? undefined : lineOffset;
    }
    return entries;
  }

  private checkpoint(
    stateKey: string,
    offset: number,
    inode: number,
    runtime?: DshFileRuntimeState,
    discardedLineStart?: number,
  ): InputState | undefined {
    const current = this.stateStore.get(stateKey);
    const extra = {
      inode,
      dshStateVersion: DSH_STATE_VERSION,
      dshPredecessor: runtime?.predecessor ?? null,
      dshActiveTurnStartOffset: runtime?.activeTurnStartOffset ?? null,
      dshLastHeaderOffset: runtime?.lastHeaderOffset ?? null,
      dshLastSystemOffset: runtime?.lastSystemOffset ?? null,
      dshBoundSessionId: runtime?.boundSessionId ?? null,
      dshDiscardedLineStartOffset: discardedLineStart ?? null,
    };
    const previous = current.extra;
    if ((current.lastOffset ?? 0) === offset
      && previous?.inode === extra.inode
      && previous.dshStateVersion === extra.dshStateVersion
      && (previous.dshPredecessor ?? null) === extra.dshPredecessor
      && previous.dshActiveTurnStartOffset === extra.dshActiveTurnStartOffset
      && previous.dshLastHeaderOffset === extra.dshLastHeaderOffset
      && previous.dshLastSystemOffset === extra.dshLastSystemOffset
      && previous.dshBoundSessionId === extra.dshBoundSessionId
      && (previous.dshDiscardedLineStartOffset ?? null) === extra.dshDiscardedLineStartOffset) {
      return;
    }
    const saved = runtime?.delegations.state;
    const dshDelegations = saved?.parent || saved?.dispatches?.length ? structuredClone(saved) : null;
    return { lastOffset: offset, extra: { ...extra, dshDelegations } };
  }

  private restoreHeader(
    record: Record<string, unknown>,
    lineOffset: number,
    runtime: DshFileRuntimeState,
  ): boolean {
    const sid = typeof record.sid === 'string' && record.sid.length > 0
      ? record.sid
      : undefined;
    const header = parseDshRequestHeader(record);
    if (!sid || !header || (runtime.boundSessionId && runtime.boundSessionId !== sid)) {
      return false;
    }
    runtime.boundSessionId ??= sid;
    runtime.lastHeaderOffset = lineOffset;
    runtime.aggregator.lastKnownHeader = header;
    return true;
  }

  private async readRecordAtOffset(
    filePath: string,
    lineOffset: number,
    committedOffset: number,
  ): Promise<Record<string, unknown> | undefined> {
    let record: Record<string, unknown> | undefined;
    await this.scanLines(filePath, lineOffset, Math.min(committedOffset, lineOffset + MAX_RECORD_BYTES),
      line => {
        if (line !== undefined) {
          try {
            const value: unknown = JSON.parse(line);
            if (value && typeof value === 'object' && !Array.isArray(value)) {
              record = value as Record<string, unknown>;
            }
          } catch { /* Ignore a malformed cached header. */ }
        }
        return false;
      });
    return record;
  }

  private async findLegacyRecord(
    filePath: string,
    offset: number,
    boundSessionId: string | undefined,
    matches: (record: Record<string, unknown>) => boolean,
  ): Promise<{ offset: number; record: Record<string, unknown> } | undefined> {
    const start = Math.max(0, offset - LEGACY_SCAN_BYTES);
    const handle = await fs.open(filePath, producerReadFlags());
    try {
      const bytes = Buffer.alloc(offset - start);
      const bytesRead = await this.readChunk(handle, bytes, start);
      const data = bytes.subarray(0, bytesRead);
      let cursor = 0;
      if (start > 0) {
        const newline = data.indexOf(0x0a);
        if (newline < 0) return undefined;
        cursor = newline + 1;
      }
      let last: { offset: number; record: Record<string, unknown> } | undefined;
      while (cursor < data.length) {
        const newline = data.indexOf(0x0a, cursor);
        if (newline < 0) break;
        const lineOffset = start + cursor;
        try {
          const record = JSON.parse(data.subarray(cursor, newline).toString('utf-8')) as Record<string, unknown>;
          const sid = typeof record.sid === 'string' && record.sid.length > 0
            ? record.sid
            : undefined;
          if (
            matches(record)
            && sid
            && (!boundSessionId || boundSessionId === sid)
          ) {
            last = { offset: lineOffset, record };
          }
        } catch { /* Ignore malformed historical lines during bounded migration. */ }
        cursor = newline + 1;
      }
      return last;
    } finally {
      await handle.close();
    }
  }

  private async findLegacyActiveTurnStart(filePath: string, offset: number): Promise<number | undefined> {
    const start = Math.max(0, offset - LEGACY_SCAN_BYTES);
    const handle = await fs.open(filePath, producerReadFlags());
    try {
      const bytes = Buffer.alloc(offset - start);
      const bytesRead = await this.readChunk(handle, bytes, start);
      const data = bytes.subarray(0, bytesRead);
      let cursor = 0;
      if (start > 0) {
        const newline = data.indexOf(0x0a);
        if (newline < 0) return undefined;
        cursor = newline + 1;
      }
      let lastBoundary: { type: string; offset: number } | undefined;
      while (cursor < data.length) {
        const newline = data.indexOf(0x0a, cursor);
        if (newline < 0) break;
        const lineOffset = start + cursor;
        try {
          const record = JSON.parse(data.subarray(cursor, newline).toString('utf-8')) as Record<string, unknown>;
          if (record.type === 'turn/start' || record.type === 'turn/end') {
            lastBoundary = { type: record.type, offset: lineOffset };
          }
        } catch { /* Ignore malformed historical lines during bounded migration. */ }
        cursor = newline + 1;
      }
      return lastBoundary?.type === 'turn/start' ? lastBoundary.offset : undefined;
    } finally {
      await handle.close();
    }
  }

  private async readChunk(handle: fs.FileHandle, buffer: Buffer, position: number): Promise<number> {
    const metrics = this.getInputRuntimeAccumulator();
    const startedAt = metrics?.now();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (metrics && startedAt !== undefined) {
      metrics.observeRead(bytesRead, buffer.length, metrics.now() - startedAt);
    }
    return bytesRead;
  }

  private async scanLines(
    filePath: string,
    start: number,
    end: number,
    visit: (line: string | undefined, lineOffset: number, recordBytes: number) => boolean | void,
    options: { extendedEnd?: number; discardedLineStart?: number } = {},
  ): Promise<DshScanResult> {
    const handle = await fs.open(filePath, producerReadFlags());
    let readEnd = start;
    let offset = start;
    let discardedLineStart = options.discardedLineStart;
    let lineStart = discardedLineStart ?? start;
    let parts: Buffer[] = [];
    try {
      while (readEnd < end) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, end - readEnd));
        const bytesRead = await this.readChunk(handle, chunk, readEnd);
        if (bytesRead === 0) break;
        const data = chunk.subarray(0, bytesRead);
        const chunkStart = readEnd;
        readEnd += bytesRead;
        let cursor = 0;
        while (cursor < bytesRead) {
          const newline = data.indexOf(0x0a, cursor);
          const segmentEnd = newline < 0 ? bytesRead : newline + 1;
          const recordBytes = chunkStart + segmentEnd - lineStart;
          if (discardedLineStart === undefined) {
            if (recordBytes > MAX_RECORD_BYTES || (recordBytes === MAX_RECORD_BYTES && newline < 0)) {
              discardedLineStart = lineStart;
              parts = [];
            } else {
              parts.push(data.subarray(cursor, newline < 0 ? bytesRead : newline));
            }
          }
          if (newline >= 0) {
            const line = discardedLineStart === undefined
              ? (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf-8')
              : undefined;
            offset = chunkStart + segmentEnd;
            if (visit(line, lineStart, recordBytes) === false) return { offset, readEnd };
            lineStart = offset;
            discardedLineStart = undefined;
            parts = [];
          } else if (discardedLineStart !== undefined) {
            // Persist progress through the oversized line so the next poll or
            // restart can resume discarding without re-reading its prefix.
            offset = readEnd;
          }
          cursor = segmentEnd;
        }
        if (readEnd === end && offset === start && options.extendedEnd !== undefined) {
          // Finish a single line that blocked the normal read window.
          end = options.extendedEnd;
        }
      }
      return { offset, readEnd, discardedLineStart };
    } finally {
      await handle.close();
    }
  }
}

function segmentKey(file: string, delta = 0): string {
  const match = SEGMENT.exec(file);
  const base = match ? file.slice(0, match.index) + '.jsonl' : file;
  return `${base}:${Number(match?.[1] ?? 0) + delta}`;
}

async function publishedSegment(file: string, match: RegExpExecArray, uid: number): Promise<'active' | 'closed' | undefined> {
  const base = file.slice(0, match.index) + '.jsonl';
  const pointer = base + '.active';
  let handle;
  try {
    if (!(await fs.lstat(pointer)).isFile()) return;
    handle = await fs.open(pointer, producerReadFlags());
    if ((await handle.stat()).uid !== uid) return;
    const buffer = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(buffer);
    const name = buffer.toString('utf8', 0, bytesRead);
    if (name === path.basename(file)) return 'active';
    const active = SEGMENT.exec(name);
    if (active && active[1] > match[1] && name.replace(SEGMENT, '.jsonl') === path.basename(base)) return 'closed';
  } catch { /* Missing or invalid pointers cannot establish continuity. */ }
  finally { await handle?.close(); }
}

export async function ensureDshLogDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

function matchesFilePattern(fileName: string, pattern: string): boolean {
  const regexSource = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${regexSource}$`).test(fileName);
}
