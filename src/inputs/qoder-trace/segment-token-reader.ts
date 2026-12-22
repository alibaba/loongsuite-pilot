import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { readSourceChunk } from '../base/measured-source.js';
import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import { resolveHome } from '../../utils/fs-utils.js';
import { createLogger } from '../../utils/logger.js';

const logger = createLogger('SegmentTokenReader');

const READ_CHUNK_SIZE = 1024 * 1024;
// Skip records above this payload size even if they contain valid JSON.
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const EXPECTED_ID_RETRY_DELAY_MS = 25;
const SESSION_IDLE_MS = 60_000;
const SESSION_MAX_SIZE = 50;

/** Sessions root of the international build. */
export const QODER_SEGMENTS_ROOT = '~/.qoder/logs/sessions';
/** Sessions root of the QoderCN build. */
export const QODER_CN_SEGMENTS_ROOT = '~/.qoder-cn/logs/sessions';

function getSessionsDir(segmentsRoot: string): string {
  return resolveHome(segmentsRoot);
}

/**
 * Key the in-memory index by root as well as session id. The two product lines
 * mint session ids independently, so one id can exist under both roots; keying
 * by session id alone would apply one line's per-file offsets to the other
 * line's files.
 */
function segmentStateKey(segmentsRoot: string, sessionId: string): string {
  return `${segmentsRoot}::${sessionId}`;
}

interface SegmentEvent {
  type: string;
  ts: number;
  requestId?: string;
  loopId?: string;
  data?: Record<string, unknown>;
}

interface SegmentFileState {
  dev: number;
  ino: number;
  committedOffset: number;
  skippingLine?: boolean;
  incomplete?: SegmentFileSnapshot;
  events: SegmentEvent[];
}

interface SegmentSessionState {
  files: Map<string, SegmentFileState>;
  data: SegmentTokenData[];
  lastAccessMs: number;
}

interface SegmentFileSnapshot {
  filePath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface SegmentFileScan {
  files: SegmentFileSnapshot[];
  complete: boolean;
  retryable: boolean;
  stableFailure: boolean;
}

interface SegmentReadAttempt {
  data: SegmentTokenData[];
  retryable: boolean;
}

const sessionStates = new Map<string, SegmentSessionState>();

export interface SegmentTokenData {
  requestId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  requestStartTs: number;
  responseEndTs: number;
  toolFinishedTs: number;
  stopReason: string;
  model: string;
}

/**
 * Read the segment index for one session.
 *
 * The parsed index is kept in memory, but freshness never depends on its age:
 * every lookup inspects the current files and reads bytes appended after each
 * file's last complete JSONL record. A process restart simply rebuilds the
 * requested session once; persisting offsets without the parsed events would
 * make all records before those offsets impossible to match.
 */
export async function readSegmentTokensForSession(
  sessionId: string,
  expectedRequestIds: readonly string[] = [],
  segmentsRoot: string = QODER_SEGMENTS_ROOT,
  runtime?: InputRuntimeAccumulator | null,
): Promise<SegmentTokenData[]> {
  const first = await readSegmentTokensOnce(sessionId, segmentsRoot, runtime);
  let missing = missingExpectedRequestIds(expectedRequestIds, first.data);
  if (missing.length === 0 || !first.retryable) return first.data;

  // The Hook offset is committed before enrichment, so the current batch is
  // the last opportunity to attach this segment to its Hook entries. Retry
  // once only when an exact request id proves the first snapshot is incomplete.
  await delay(EXPECTED_ID_RETRY_DELAY_MS);
  const second = await readSegmentTokensOnce(sessionId, segmentsRoot, runtime);
  missing = missingExpectedRequestIds(expectedRequestIds, second.data);
  if (missing.length > 0) {
    logger.warn('expected segment requests remain unavailable after one bounded retry', {
      sessionId,
      segmentsRoot,
      missingRequestIds: [...new Set(missing)],
      missingCount: missing.length,
    });
  }
  return second.data;
}

async function readSegmentTokensOnce(
  sessionId: string,
  segmentsRoot: string,
  runtime?: InputRuntimeAccumulator | null,
): Promise<SegmentReadAttempt> {
  const now = Date.now();
  const stateKey = segmentStateKey(segmentsRoot, sessionId);
  evictIdleSessions(stateKey, now);

  const scan = await findSegmentFilesForSession(sessionId, segmentsRoot);
  let state = sessionStates.get(stateKey);
  if (!state && scan.files.length === 0) {
    return { data: [], retryable: scan.retryable && !scan.stableFailure };
  }

  if (!state) {
    evictOldestSessionIfFull();
    state = { files: new Map(), data: [], lastAccessMs: now };
    sessionStates.set(stateKey, state);
  }
  state.lastAccessMs = now;

  let changed = false;
  let stableFailure = scan.stableFailure;
  const livePaths = new Set(scan.files.map(file => file.filePath));

  for (const file of scan.files) {
    let fileState = state.files.get(file.filePath);
    if (
      !fileState
      || fileState.dev !== file.dev
      || fileState.ino !== file.ino
      || file.size < fileState.committedOffset
    ) {
      fileState = {
        dev: file.dev,
        ino: file.ino,
        committedOffset: 0,
        events: [],
      };
      state.files.set(file.filePath, fileState);
      changed = true;
    }

    // ctime provides an extra invalidation signal on filesystems where a
    // rewrite can preserve mtime. Identity, size and mtime remain checked
    // independently on platforms that report a stable ctime.
    const incomplete = fileState.incomplete;
    if (file.size > fileState.committedOffset && !(incomplete
      && incomplete.dev === file.dev && incomplete.ino === file.ino
      && incomplete.size === file.size && incomplete.mtimeMs === file.mtimeMs
      && incomplete.ctimeMs === file.ctimeMs)) {
      const read = await readAppendedEvents(file, fileState, sessionId, runtime);
      changed = read.changed || changed;
      stableFailure = read.stableFailure || stableFailure;
    }
  }

  // Only an authoritative scan may remove vanished files. If a directory or
  // stat failed, retaining the previous index is safer than treating an
  // unreadable path as an empty session.
  if (scan.complete) {
    for (const filePath of state.files.keys()) {
      if (!livePaths.has(filePath)) {
        state.files.delete(filePath);
        changed = true;
      }
    }
  }

  if (changed) state.data = buildSegmentData(state.files);
  return { data: state.data, retryable: scan.retryable && !stableFailure };
}

async function readAppendedEvents(
  snapshot: SegmentFileSnapshot,
  state: SegmentFileState,
  sessionId: string,
  runtime?: InputRuntimeAccumulator | null,
): Promise<{ changed: boolean; stableFailure: boolean }> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(snapshot.filePath, 'r');
  } catch (err) {
    logger.info('segment file unavailable; keeping the previously parsed prefix', {
      sessionId,
      filePath: snapshot.filePath,
      error: String(err),
    });
    return { changed: false, stableFailure: !isTransientSegmentError(err) };
  }

  const startOffset = state.committedOffset;
  runtime?.observeBacklog(snapshot.size - startOffset);
  let position = startOffset;
  let committedOffset = startOffset;
  let lineStartOffset = startOffset;
  let parts: Buffer[] = [];
  let lineBytes = 0;
  let skippingLine = state.skippingLine ?? false;
  state.incomplete = undefined;
  const appendedEvents: SegmentEvent[] = [];
  const batch = { bytes: 0, records: 0, maxRecordBytes: 0, parseSuccessRecords: 0, parseFailedRecords: 0 };
  let stableFailure = false;

  try {
    while (position < snapshot.size) {
      const length = Math.min(READ_CHUNK_SIZE, snapshot.size - position);
      const chunk = Buffer.alloc(length);
      const bytesRead = await readSourceChunk(handle, chunk, 0, length, position, runtime);
      if (bytesRead <= 0) {
        logger.debug('segment file stopped before the stat snapshot; keeping the unread suffix', {
          sessionId,
          filePath: snapshot.filePath,
          expectedEnd: snapshot.size,
          actualEnd: position,
        });
        break;
      }
      const chunkStart = position;
      position += bytesRead;
      // Retained slices must not pin the full requested allocation on short reads.
      const data = bytesRead === chunk.length ? chunk : Buffer.from(chunk.subarray(0, bytesRead));
      let cursor = 0;
      while (cursor < data.length) {
        const newline = data.indexOf(0x0a, cursor);
        const end = newline < 0 ? data.length : newline + 1;
        if (!skippingLine) {
          const part = data.subarray(cursor, end);
          lineBytes += part.length;
          const recordBytes = lineBytes - (newline >= 0 ? 1 : 0);
          if (recordBytes > MAX_RECORD_BYTES) {
            skippingLine = true;
            batch.records++;
            parts = [];
            logger.warn('oversized segment JSONL record; skipping it', {
              sessionId, filePath: snapshot.filePath, offset: lineStartOffset,
              maxRecordBytes: MAX_RECORD_BYTES, recordBytes,
            });
          } else {
            parts.push(part);
          }
        }
        if (newline >= 0) {
          if (!skippingLine) {
            const text = (parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes)).toString('utf8').trim();
            if (text) {
              batch.records++;
              batch.maxRecordBytes = Math.max(batch.maxRecordBytes, lineBytes);
              try {
                const record: unknown = JSON.parse(text);
                if (record && typeof record === 'object' && !Array.isArray(record)) {
                  batch.parseSuccessRecords++;
                  const event = toSegmentEvent(record as Record<string, unknown>);
                  if (event) appendedEvents.push(event);
                }
              } catch (err) {
                logger.warn('invalid complete segment JSONL record; skipping it', {
                  sessionId, filePath: snapshot.filePath, offset: lineStartOffset, error: String(err),
                });
              }
            }
          }
          parts = [];
          lineBytes = 0;
          skippingLine = false;
          committedOffset = chunkStart + end;
          lineStartOffset = committedOffset;
        } else if (skippingLine) {
          committedOffset = position;
        }
        cursor = end;
      }
    }
  } catch (err) {
    stableFailure = !isTransientSegmentError(err);
    logger.info('segment read interrupted; keeping the unread suffix for the next lookup', {
      sessionId,
      filePath: snapshot.filePath,
      offset: committedOffset,
      error: String(err),
    });
  } finally {
    try {
      await handle.close();
    } catch (err) {
      // Closing does not change which prefix was successfully read. Treat a
      // close failure like the other best-effort diagnostics instead of
      // failing the whole Hook batch after useful data has been collected.
      logger.info('segment file close failed after reading', {
        sessionId,
        filePath: snapshot.filePath,
        error: String(err),
      });
    }
  }

  if (position === snapshot.size && committedOffset < position) state.incomplete = snapshot;
  state.skippingLine = skippingLine;
  if (committedOffset === startOffset) return { changed: false, stableFailure };
  state.events.push(...appendedEvents);
  state.committedOffset = committedOffset;
  batch.bytes = committedOffset - startOffset;
  batch.parseFailedRecords = batch.records - batch.parseSuccessRecords;
  runtime?.observeCommittedBatch(batch);
  return { changed: true, stableFailure };
}

function toSegmentEvent(record: Record<string, unknown>): SegmentEvent | null {
  const type = typeof record.type === 'string' ? record.type : '';
  if (
    type !== 'model.request.started'
    && type !== 'model.response.completed'
    && type !== 'tool.execution.finished'
    && type !== 'loop.iteration.started'
    && type !== 'model.request.attempt_failed'
  ) {
    return null;
  }

  const requestId = typeof record.request_id === 'string' && record.request_id
    ? record.request_id
    : undefined;
  const loopId = typeof record.loop_id === 'string' && record.loop_id
    ? record.loop_id
    : undefined;
  const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined;

  return { type, ts: parseTs(record.ts), requestId, loopId, data };
}

function buildSegmentData(files: Map<string, SegmentFileState>): SegmentTokenData[] {
  const allEvents: SegmentEvent[] = [];
  for (const [, file] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    allEvents.push(...file.events);
  }
  // Stable sorting preserves the order within a file for events sharing one
  // millisecond while removing any dependency on multi-process file names.
  allEvents.sort((a, b) => a.ts - b.ts);

  const requestStarts = new Map<string, number>();
  const loopStarts = new Map<string, number>();
  const attemptFailures = new Map<string, number>();
  const results: SegmentTokenData[] = [];

  for (const evt of allEvents) {
    if (evt.type === 'model.request.started' && evt.requestId && evt.ts > 0) {
      requestStarts.set(evt.requestId, evt.ts);
    }
    if (evt.type === 'loop.iteration.started' && evt.loopId && evt.ts > 0) {
      loopStarts.set(evt.loopId, evt.ts);
    }
    if (evt.type === 'model.request.attempt_failed' && evt.loopId && evt.ts > 0) {
      attemptFailures.set(evt.loopId, evt.ts);
    }
    if (evt.type !== 'model.response.completed' || !evt.requestId) continue;

    const data = evt.data ?? {};
    const start = resolveRequestStart(evt, requestStarts, attemptFailures, loopStarts);
    if (start.anchor === 'attempt_failed' && evt.loopId) {
      attemptFailures.delete(evt.loopId);
    }
    results.push({
      requestId: evt.requestId,
      inputTokens: finiteNum(data.input_tokens) ?? 0,
      outputTokens: finiteNum(data.output_tokens) ?? 0,
      cacheReadTokens: finiteNum(data.cache_read_input_tokens) ?? 0,
      cacheCreationTokens: finiteNum(data.cache_creation_input_tokens) ?? 0,
      requestStartTs: start.ts,
      responseEndTs: evt.ts,
      toolFinishedTs: 0,
      stopReason: typeof data.stop_reason === 'string' ? data.stop_reason : '',
      model: typeof data.model === 'string' ? data.model : '',
    });
  }

  for (let i = 0; i < results.length; i++) {
    const currentEnd = results[i].responseEndTs;
    const next = i + 1 < results.length ? results[i + 1] : undefined;
    const nextStart = next
      ? (next.requestStartTs > 0 ? next.requestStartTs : next.responseEndTs)
      : Infinity;
    let lastToolFinish = 0;
    for (const evt of allEvents) {
      if (evt.type === 'tool.execution.finished' && evt.ts > currentEnd && evt.ts <= nextStart) {
        lastToolFinish = Math.max(lastToolFinish, evt.ts);
      }
    }
    results[i].toolFinishedTs = lastToolFinish;
  }

  return results;
}

function resolveRequestStart(
  evt: { requestId?: string; loopId?: string; ts: number },
  requestStarts: Map<string, number>,
  attemptFailures: Map<string, number>,
  loopStarts: Map<string, number>,
): { ts: number; anchor: 'exact' | 'attempt_failed' | 'loop_iteration' | 'none' } {
  if (evt.requestId) {
    const exact = requestStarts.get(evt.requestId);
    if (exact !== undefined) return { ts: exact, anchor: 'exact' };
  }
  if (!evt.loopId) return { ts: 0, anchor: 'none' };

  const failedAttempt = attemptFailures.get(evt.loopId);
  if (failedAttempt !== undefined) return { ts: failedAttempt, anchor: 'attempt_failed' };

  const loopStart = loopStarts.get(evt.loopId);
  if (loopStart !== undefined) return { ts: loopStart, anchor: 'loop_iteration' };
  return { ts: 0, anchor: 'none' };
}

async function findSegmentFilesForSession(
  sessionId: string,
  segmentsRoot: string,
): Promise<SegmentFileScan> {
  let cwdDirs: Dirent[];
  try {
    cwdDirs = await fs.readdir(getSessionsDir(segmentsRoot), { withFileTypes: true });
  } catch (err) {
    if (!isMissingPath(err)) {
      logger.info('qoder sessions root unavailable; keeping any previously parsed segment data', {
        dir: getSessionsDir(segmentsRoot),
        error: String(err),
      });
    }
    return {
      files: [],
      complete: isMissingPath(err),
      retryable: isTransientSegmentError(err),
      stableFailure: !isMissingPath(err) && !isTransientSegmentError(err),
    };
  }

  const files: SegmentFileSnapshot[] = [];
  let complete = true;
  let retryable = false;
  let stableFailure = false;
  for (const cwdDir of cwdDirs) {
    if (!cwdDir.isDirectory()) continue;
    const segDir = path.join(getSessionsDir(segmentsRoot), cwdDir.name, sessionId, 'segments');
    let entries: Dirent[];
    try {
      entries = await fs.readdir(segDir, { withFileTypes: true });
      retryable = true;
    } catch (err) {
      if (isMissingPath(err)) continue;
      complete = false;
      if (isTransientSegmentError(err)) retryable = true;
      else stableFailure = true;
      logger.info('segment directory unavailable; keeping any previously parsed data', {
        sessionId,
        dir: segDir,
        error: String(err),
      });
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const filePath = path.join(segDir, entry.name);
      try {
        const stat = await fs.stat(filePath);
        files.push({
          filePath,
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
        });
      } catch (err) {
        if (!isMissingPath(err)) {
          complete = false;
          if (isTransientSegmentError(err)) retryable = true;
          else stableFailure = true;
          logger.info('segment file could not be inspected; keeping any previously parsed prefix', {
            sessionId,
            filePath,
            error: String(err),
          });
        }
      }
    }
  }

  files.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return { files, complete, retryable, stableFailure };
}

function missingExpectedRequestIds(
  expectedRequestIds: readonly string[],
  data: readonly SegmentTokenData[],
): string[] {
  if (expectedRequestIds.length === 0) return [];
  const available = new Map<string, number>();
  for (const segment of data) {
    available.set(segment.requestId, (available.get(segment.requestId) ?? 0) + 1);
  }

  const missing: string[] = [];
  for (const requestId of expectedRequestIds) {
    const count = available.get(requestId) ?? 0;
    if (count > 0) available.set(requestId, count - 1);
    else missing.push(requestId);
  }
  return missing;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function evictIdleSessions(currentStateKey: string, now: number): void {
  for (const [stateKey, state] of sessionStates) {
    if (stateKey !== currentStateKey && now - state.lastAccessMs > SESSION_IDLE_MS) {
      sessionStates.delete(stateKey);
    }
  }
}

function evictOldestSessionIfFull(): void {
  if (sessionStates.size < SESSION_MAX_SIZE) return;
  let oldestKey: string | undefined;
  let oldestAccess = Infinity;
  for (const [stateKey, state] of sessionStates) {
    if (state.lastAccessMs < oldestAccess) {
      oldestKey = stateKey;
      oldestAccess = state.lastAccessMs;
    }
  }
  if (oldestKey) sessionStates.delete(oldestKey);
}

function isMissingPath(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function isTransientSegmentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EAGAIN'
    || code === 'EBUSY'
    || code === 'EINTR'
    || code === 'EMFILE'
    || code === 'ENFILE'
    || code === 'ESTALE';
}

function parseTs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const date = Date.parse(value);
    if (!Number.isNaN(date)) return date;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return 0;
}

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
