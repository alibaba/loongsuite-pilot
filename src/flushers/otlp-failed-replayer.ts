import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Resource } from '@opentelemetry/resources';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { parseOtlpSpanJsonRecord } from './otlp-json-serializer.js';
import { withJsonlFileLock } from '../utils/segmented-jsonl-writer.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('otlp-failed-replayer');

const MAX_LINES_PER_CHUNK = 500;
const MAX_CHUNKS_PER_FILE = 100_000;
const PART_RE = /^(.*)\.part-[0-9a-f]{32}-(?:\d{4}-\d{2}-\d{2}|all)\.jsonl$/;
const DATED_RE = /^(.*)-(\d{4}-\d{2}-\d{2}|all)\.jsonl$/;

export type FailedLogReplaySendResult = 'ok' | 'failed' | 'rejected';

export interface FailedLogReplaySummary {
  filesScanned: number;
  filesReplayed: number;
  filesPartial: number;
  linesReplayed: number;
  linesFailed: number;
  linesMalformed: number;
  bytesReplayed: number;
}

export interface FailedLogReplayOptions {
  failedDir: string;
  serviceName: string;
  endpoints: readonly string[];
  maxBatchBytes: number;
  shouldStop?: () => boolean;
  send: (input: {
    endpointName: string;
    agentType: string;
    spans: ReadableSpan[];
  }) => Promise<FailedLogReplaySendResult>;
}

interface ReplayEntry {
  rawLine: string;
  span: ReadableSpan;
  agentType: string;
  bytes: number;
}

interface FailedLogChunk {
  entries: ReplayEntry[];
  malformed: number;
  reachedEof: boolean;
}

/** Match the exact sanitization used when failed-log files are written. */
export function sanitizeFailedEndpointName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Resolve a failed-log filename to the configured backend that produced it.
 * Handles active dated files, rotated `.part-<id>-<date>` segments, and legacy
 * undated files. An agent type parsed from the filename is returned as a
 * fallback; replay also trusts `gen_ai.agent.type` from each persisted span.
 */
export function matchFailedLogTarget(
  fileName: string,
  serviceName: string,
  endpointNames: readonly string[],
): { endpointName: string; agentType?: string } | undefined {
  if (!fileName.endsWith('.jsonl')) return undefined;
  const prefix = failedLogPrefix(fileName);
  if (!prefix) return undefined;
  const markers = endpointNames
    .map((name) => ({ name, marker: `__${sanitizeFailedEndpointName(name)}` }))
    .sort((a, b) => b.marker.length - a.marker.length);
  const matched = markers.find(({ marker }) => prefix.endsWith(marker));
  if (!matched) return undefined;
  // Distinct backend names can sanitize to the same filename token (for
  // example "team/primary" and "team primary"). Never guess a destination.
  if (markers.filter(({ marker }) => marker === matched.marker).length > 1) return undefined;
  const head = prefix.slice(0, -matched.marker.length);
  const agentPrefix = `${serviceName}-`;
  const agentType = head.startsWith(agentPrefix) && head.length > agentPrefix.length
    ? head.slice(agentPrefix.length)
    : undefined;
  return { endpointName: matched.name, ...(agentType ? { agentType } : {}) };
}

/**
 * Replay persisted failed OTLP trace records through the normal export path.
 *
 * Delivery is best-effort at-least-once: a record is removed only after its
 * batch succeeds, and removal happens under the same file lock as appends and
 * retention cleanup. Malformed lines stay on disk for inspection/retention.
 * A failing backend stops that backend for the rest of the current cycle.
 */
export async function replayFailedLogFiles(options: FailedLogReplayOptions): Promise<FailedLogReplaySummary> {
  const summary: FailedLogReplaySummary = {
    filesScanned: 0,
    filesReplayed: 0,
    filesPartial: 0,
    linesReplayed: 0,
    linesFailed: 0,
    linesMalformed: 0,
    bytesReplayed: 0,
  };
  let names: string[];
  try {
    names = await fs.readdir(options.failedDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return summary;
    logger.warn('Could not read OTLP failed-log directory', {
      dir: options.failedDir,
      error: String(error),
    });
    return summary;
  }

  const files: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const fullPath = path.join(options.failedDir, name);
    try {
      const stat = await fs.lstat(fullPath);
      if (!stat.isFile()) continue;
      files.push({ name, fullPath, mtimeMs: stat.mtimeMs });
    } catch {
      // A concurrent retention pass may remove the file between readdir and lstat.
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  const ambiguousEndpoints = findAmbiguousEndpointNames(options.endpoints);
  if (ambiguousEndpoints.length > 0) {
    logger.warn('Skipping OTLP failed-log files for endpoints with colliding sanitized names', {
      endpoints: ambiguousEndpoints,
    });
  }
  const failedEndpoints = new Set<string>();
  for (const file of files) {
    if (options.shouldStop?.()) break;
    const target = matchFailedLogTarget(file.name, options.serviceName, options.endpoints);
    if (!target) {
      logger.debug('Skipping unrecognized OTLP failed-log file', { file: file.name });
      continue;
    }
    if (failedEndpoints.has(target.endpointName)) continue;
    summary.filesScanned++;
    const outcome = await replaySingleFile(
      options,
      file.fullPath,
      file.name,
      target,
      summary,
    );
    if (outcome === 'failed' || outcome === 'rejected') failedEndpoints.add(target.endpointName);
  }

  if (summary.filesScanned > 0 || summary.linesReplayed > 0) {
    logger.info('OTLP failed-log replay finished', { ...summary });
  }
  return summary;
}

async function replaySingleFile(
  options: FailedLogReplayOptions,
  fullPath: string,
  fileName: string,
  target: { endpointName: string; agentType?: string },
  summary: FailedLogReplaySummary,
): Promise<'ok' | 'partial' | 'failed' | 'rejected' | 'skipped' | 'local-error'> {
  let processedAny = false;
  let malformedLogged = false;
  let outcome: 'ok' | 'partial' | 'failed' | 'rejected' | 'skipped' | 'local-error' = 'skipped';
  const canContinue = () => !options.shouldStop?.();
  const maxBatchBytes = options.maxBatchBytes > 0 ? options.maxBatchBytes : 1;

  for (let chunk = 0; chunk < MAX_CHUNKS_PER_FILE; chunk++) {
    if (!canContinue()) {
      outcome = processedAny ? 'partial' : 'skipped';
      break;
    }
    let parsedChunk: FailedLogChunk;
    try {
      parsedChunk = await readFailedLogChunk(
        fullPath,
        target.agentType,
        maxBatchBytes,
        canContinue,
        () => {
          if (malformedLogged) return;
          malformedLogged = true;
          logger.warn('Skipping malformed OTLP failed-log records', { file: fileName });
        },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        outcome = processedAny ? 'ok' : 'skipped';
        break;
      }
      // A local read problem is file-scoped; other files for the same backend
      // remain eligible during this pass.
      logger.warn('Could not read OTLP failed-log file', { file: fileName, error: String(error) });
      outcome = processedAny ? 'partial' : 'local-error';
      break;
    }

    const { entries, malformed, reachedEof } = parsedChunk;
    if (malformed > 0) summary.linesMalformed += malformed;
    if (entries.length === 0) {
      outcome = processedAny ? 'partial' : outcome;
      break;
    }
    if (!canContinue()) {
      outcome = processedAny ? 'partial' : 'skipped';
      break;
    }

    const batches = batchEntries(entries, maxBatchBytes);
    const delivered: ReplayEntry[] = [];
    let failedBatch: ReplayEntry[] | undefined;
    let stopped = false;
    let rejected = false;
    for (const batch of batches) {
      if (!canContinue()) {
        stopped = true;
        break;
      }
      let result: FailedLogReplaySendResult;
      try {
        result = await options.send({
          endpointName: target.endpointName,
          agentType: batch[0].agentType,
          spans: batch.map((entry) => entry.span),
        });
      } catch (error) {
        logger.warn('OTLP failed-log replay send failed', {
          file: fileName,
          endpoint: target.endpointName,
          error: String(error),
        });
        result = 'failed';
      }
      if (result === 'ok') {
        delivered.push(...batch);
        continue;
      }
      failedBatch = batch;
      rejected = result === 'rejected';
      break;
    }

    if (delivered.length > 0) {
      processedAny = true;
      try {
        const removed = await removeFailedLines(fullPath, delivered);
        summary.linesReplayed += removed;
        if (removed > 0) {
          summary.bytesReplayed += delivered.reduce((total, entry) => total + entry.bytes, 0);
        }
        if (removed < delivered.length) {
          logger.warn('OTLP failed-log replay removed fewer lines than delivered', {
            file: fileName,
            delivered: delivered.length,
            removed,
          });
        }
        if (removed === 0) {
          outcome = 'partial';
          break;
        }
      } catch (error) {
        logger.warn('Could not remove replayed OTLP failed-log records', {
          file: fileName,
          error: String(error),
        });
        outcome = 'partial';
        break;
      }
    }

    if (stopped) {
      outcome = processedAny ? 'partial' : 'skipped';
      break;
    }
    if (failedBatch) {
      summary.linesFailed += failedBatch.length;
      outcome = rejected ? 'rejected' : 'failed';
      break;
    }
    if (reachedEof) {
      outcome = 'ok';
      break;
    }
  }

  if (processedAny) {
    const exists = await fileExists(fullPath);
    if (!exists) {
      summary.filesReplayed++;
      outcome = 'ok';
    } else {
      summary.filesPartial++;
      if (outcome === 'ok') outcome = 'partial';
    }
  }
  return outcome;
}

async function readFailedLogChunk(
  filePath: string,
  fileAgentType: string | undefined,
  maxBatchBytes: number,
  canContinue: () => boolean,
  onMalformed: () => void,
): Promise<FailedLogChunk> {
  const entries: ReplayEntry[] = [];
  let malformed = 0;
  let bytes = 0;
  let reachedEof = false;
  const resourceCache = new Map<string, Resource>();
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const iterator = reader[Symbol.asyncIterator]();
  try {
    while (true) {
      if (!canContinue()) break;
      const next = await iterator.next();
      if (next.done) {
        reachedEof = true;
        break;
      }
      const rawLine = next.value;
      if (rawLine.trim().length === 0) continue;
      const span = parseOtlpSpanJsonRecord(rawLine, resourceCache);
      if (!span) {
        malformed++;
        onMalformed();
        continue;
      }
      const lineBytes = Buffer.byteLength(rawLine, 'utf8');
      if (entries.length > 0 && (bytes + lineBytes > maxBatchBytes || entries.length >= MAX_LINES_PER_CHUNK)) {
        // The line remains in the file; the next pass starts from the top.
        break;
      }
      const agentType = agentTypeOfSpan(span) ?? fileAgentType ?? 'unknown';
      entries.push({ rawLine, span, agentType, bytes: lineBytes });
      bytes += lineBytes;
      if (entries.length >= MAX_LINES_PER_CHUNK) break;
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return { entries, malformed, reachedEof };
}

function batchEntries(entries: ReplayEntry[], maxBatchBytes: number): ReplayEntry[][] {
  const batches: ReplayEntry[][] = [];
  let current: ReplayEntry[] = [];
  let currentAgent: string | undefined;
  let currentBytes = 0;
  for (const entry of entries) {
    const size = entry.bytes + 512;
    if (current.length > 0 && (entry.agentType !== currentAgent || currentBytes + size > maxBatchBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentAgent = entry.agentType;
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

async function removeFailedLines(filePath: string, entries: ReplayEntry[]): Promise<number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.rawLine, (counts.get(entry.rawLine) ?? 0) + 1);
  }
  return withJsonlFileLock(filePath, async () => {
    let stat;
    try {
      stat = await fs.lstat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
    if (!stat.isFile()) return 0;
    const tmp = `${filePath}.replay-${randomUUID()}.tmp`;
    const mode = stat.mode & 0o777;
    let removed = 0;
    const input = createReadStream(filePath, { encoding: 'utf8' });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      const remainingLines = async function* () {
        for await (const line of reader) {
          const remaining = counts.get(line);
          if (remaining) {
            counts.set(line, remaining - 1);
            removed++;
            continue;
          }
          yield `${line}\n`;
        }
      };
      await pipeline(
        Readable.from(remainingLines()),
        createWriteStream(tmp, { flags: 'wx', mode }),
      );
      if (removed === 0) {
        await fs.rm(tmp, { force: true });
        return 0;
      }
      await fs.chmod(tmp, mode);
      const remainingStat = await fs.stat(tmp);
      if (remainingStat.size === 0) {
        await fs.rm(tmp, { force: true });
        await fs.unlink(filePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        return removed;
      }
      await fs.rename(tmp, filePath);
      return removed;
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      reader.close();
      input.destroy();
    }
  });
}

function agentTypeOfSpan(span: ReadableSpan): string | undefined {
  const resourceAttributes = span.resource?.attributes as Record<string, unknown> | undefined;
  const resourceAgent = resourceAttributes?.['gen_ai.agent.type'];
  if (typeof resourceAgent === 'string' && resourceAgent.trim().length > 0) return resourceAgent;
  const attributes = span.attributes as Record<string, unknown>;
  const spanAgent = attributes['gen_ai.agent.type'];
  if (typeof spanAgent === 'string' && spanAgent.trim().length > 0) return spanAgent;
  return undefined;
}

function findAmbiguousEndpointNames(endpointNames: readonly string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const name of endpointNames) {
    const marker = `__${sanitizeFailedEndpointName(name)}`;
    const group = groups.get(marker);
    if (group) group.push(name);
    else groups.set(marker, [name]);
  }
  return [...groups.values()].filter(group => group.length > 1).flat();
}

function failedLogPrefix(fileName: string): string | undefined {
  const part = PART_RE.exec(fileName);
  if (part) return part[1];
  const dated = DATED_RE.exec(fileName);
  if (dated) return dated[1];
  if (fileName.endsWith('.jsonl')) return fileName.slice(0, -'.jsonl'.length);
  return undefined;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}
