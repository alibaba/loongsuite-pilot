import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ClientType, CollectionMethod } from '../../types/index.js';
import type { AgentActivityEntry, MultimodalUploadMode } from '../../types/index.js';
import { mergeAllowedRootPaths } from '../../multimodal/resolve.js';
import type { MultimodalProcessor } from '../../multimodal/processor.js';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import { resolveHome, directoryExists, ensureDir } from '../../utils/fs-utils.js';
import { buildCanonicalHookEntry } from '../base/canonical-hook-record.js';
import { filterBootstrapHistoryTurns } from '../base/bootstrap-turn-filter.js';
import { createHookHistoryStartupCheckpoint } from '../base/hook-history-checkpoint.js';
import { matchesFileIdentity } from '../../utils/file-identity.js';
import { historyFileIdentity, historyRetentionExtra, migrateHistoryRetention, nextHistoryFile } from '../base/history-retention-checkpoint.js';
import { enrichCanonicalEntryWithGit } from '../../normalization/enrich-git-context.js';
import { QODER_SEGMENTS_ROOT, readSegmentTokensForSession } from './segment-token-reader.js';
import { readSqliteTokensForSession, isIdeaDbPath, resolveQoderAppRoot, type SqliteTokenResult } from './sqlite-token-reader.js';
import { readInterceptData, type InterceptData } from './intercept-token-reader.js';
import {
  collectCliExpectedRequestIds,
  discardQoderCustomModelPlaceholder,
  enrichCliFromSegments,
  enrichCliPrimary,
  enrichIdeRequestModels,
  enrichIdeTurn,
  injectTraceId,
  needsCliSegmentFallback,
} from './token-enricher.js';
import { enrichCliMultimodal } from './qoder-cli-multimodal.js';
import { clearAttachedImagePathsCache, enrichIdeMultimodal } from './qoder-ide-multimodal.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import { matchesQoderRepository, QoderTranscriptSource } from './transcript-source.js';
import { QoderIdeDelegations } from './ide-delegations.js';
import { QoderLegacyHookReader } from './legacy-hook-reader.js';
import { hasQoderDesktopDb, resolveQoderDesktopDbPath } from './app-transcript-discovery.js';

export interface QoderTraceInputOptions extends InputOptions {
  logDir?: string;
  dataDir?: string;
  resolveTraceContext?: (entries: AgentActivityEntry[]) => Promise<void>;
  /** Cached multimodal policy; IDE + CLI extraction when enabled. */
  multimodal?: {
    enabled: boolean;
    uploadMode?: MultimodalUploadMode;
    processor?: MultimodalProcessor;
    allowedRootPaths?: string[];
  };
}

const QODER_ATTACHMENTS_FIELD = 'agent.qoder.attachments';
const IDE_SQLITE_RETRY_DELAY_MS = 1_000;

function needsIdeSqliteRetry(entries: AgentActivityEntry[]): boolean {
  return entries.some(entry => {
    if (entry['event.name'] !== 'llm.response') return false;
    const inputTokens = entry['gen_ai.usage.input_tokens'];
    const outputTokens = entry['gen_ai.usage.output_tokens'];
    // The SQLite reader only returns rows with positive input or output usage.
    // Unmatched responses may already have zero-filled usage, so field presence
    // alone cannot tell us whether the current batch was enriched.
    return !entry['gen_ai.response.id'] || !(
      (typeof inputTokens === 'number' && inputTokens > 0) ||
      (typeof outputTokens === 'number' && outputTokens > 0)
    );
  });
}

function stripQoderAttachmentCarrier(entries: AgentActivityEntry[]): void {
  for (const entry of entries) {
    delete (entry as Record<string, unknown>)[QODER_ATTACHMENTS_FIELD];
  }
}

function isQoderIdeaSession(entries: AgentActivityEntry[]): boolean {
  return entries.some(e => {
    const agentType = e['gen_ai.agent.type'] as string;
    return agentType === ClientType.QoderIdea || agentType === 'qoder-idea';
  });
}

const QODER_IDE_IMAGES_TAIL = path.join('SharedClientCache', 'cache', 'images');

export function qoderDefaultAllowedRootPaths(): string[] {
  const appRoot = resolveQoderAppRoot();
  const roots = [
    resolveHome('~/.qoder/tmp'),
    resolveHome('~/.qoder/vibe_images'),
    path.join(appRoot, QODER_IDE_IMAGES_TAIL),
  ];
  let names: string[];
  try {
    names = fsSync.readdirSync(appRoot);
  } catch {
    return roots;
  }
  for (const name of names) {
    if (name === 'SharedClientCache') continue;
    roots.push(path.join(appRoot, name, QODER_IDE_IMAGES_TAIL));
  }
  return roots;
}

export function resolveQoderAllowedRootPaths(userPaths?: string[]): string[] {
  return mergeAllowedRootPaths(qoderDefaultAllowedRootPaths(), userPaths);
}

interface QoderSources {
  id: 'qoder' | 'qoder-cn';
  segmentsRoot: string;
  interceptFile: string;
  readSqliteTokensForSession: typeof readSqliteTokensForSession;
}

export interface QoderBatch {
  entries: AgentActivityEntry[];
  turns: Map<string, AgentActivityEntry[]>;
  cli: AgentActivityEntry[][];
  ide: Map<string, AgentActivityEntry[]>;
}

/** One instance per installed edition. Cursors, history and native notices are never shared. */
export abstract class BaseQoderTraceInput extends BaseInput {
  readonly id: string;
  readonly agentType: ClientType;
  readonly collectionMethod = CollectionMethod.HookJsonl;

  private readonly logDir: string;
  protected readonly multimodalUploadMode: MultimodalUploadMode;
  private readonly multimodalProcessor: MultimodalProcessor | null;
  protected readonly allowedRootPaths: string[];
  private multimodalStopped = false;
  private readonly transcriptSource: QoderTranscriptSource;
  private readonly legacyHookReader = new QoderLegacyHookReader();
  private readonly ideDelegations?: QoderIdeDelegations;

  protected constructor(opts: QoderTraceInputOptions, private readonly sources: QoderSources) {
    super({ ...opts, pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS });
    const logPrefix = sources.id;
    this.id = logPrefix + '-trace';
    this.agentType = logPrefix === 'qoder' ? ClientType.QoderCli : ClientType.QoderCn;
    this.logDir = opts.logDir ?? resolveHome(`~/.loongsuite-pilot/logs/${logPrefix}/history`);
    this.transcriptSource = new QoderTranscriptSource(this.logDir, logPrefix,
      () => this.getInputRuntimeAccumulator(), (message, fields) => this.logger.warn(message, fields),
      opts.dataDir, opts.resolveTraceContext, () => this.workspacePolicy);
    if (logPrefix === 'qoder') {
      this.ideDelegations = new QoderIdeDelegations(undefined,
        (reason, details) => this.logger.warn('Qoder IDE delegation deferred', { reason, ...details }));
    }
    this.multimodalUploadMode = opts.multimodal?.uploadMode ?? 'none';
    this.multimodalProcessor = opts.multimodal?.enabled ? opts.multimodal.processor ?? null : null;
    // CN only trusts explicitly configured paths and its own per-session cache.
    this.allowedRootPaths = !this.multimodalProcessor ? [] : logPrefix === 'qoder'
      ? resolveQoderAllowedRootPaths(opts.multimodal?.allowedRootPaths)
      : mergeAllowedRootPaths([], opts.multimodal?.allowedRootPaths);
  }

  override async stop(): Promise<void> {
    this.multimodalStopped = true;
    this.transcriptSource.stop();
    this.legacyHookReader.reset();
    await super.stop();
  }

  protected override async onStart(): Promise<void> {
    this.multimodalStopped = false;
    this.transcriptSource.start();
    if (this.workspacePolicy.repositoryEnabled) return;
    await ensureDir(this.logDir);
    const checkpoint = await createHookHistoryStartupCheckpoint(
      this.getState(),
      this.logDir,
      this.sources.id,
    );
    if (!checkpoint) return;
    this.setState(checkpoint.state);
    if (checkpoint.skippedExistingBytes > 0) {
      this.logger.warn('history checkpoint missing, baselining existing file without replay', {
        skippedBytes: checkpoint.skippedExistingBytes,
      });
    } else {
      this.logger.info('history checkpoint initialized before first hook record');
    }
  }

  protected override async onStop(): Promise<void> {
    if (this.sources.id === 'qoder' && this.multimodalProcessor) clearAttachedImagePathsCache();
  }

  protected readCliIntercept(): Promise<InterceptData> {
    return readInterceptData(undefined, this.sources.interceptFile, this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected readCliSegments(
    sessionId: string,
    expectedRequestIds: readonly string[],
  ): ReturnType<typeof readSegmentTokensForSession> {
    return readSegmentTokensForSession(sessionId, expectedRequestIds, this.sources.segmentsRoot,
      this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected readIdeSqliteTokens(sessionId: string): Promise<SqliteTokenResult> {
    return this.sources.readSqliteTokensForSession(sessionId, this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    const repositoryScoped = this.workspacePolicy.repositoryEnabled;
    // IDE association state and transcript cursors share the normal durable
    // output/checkpoint boundary. A failed save must not consume new parents.
    const delegations = repositoryScoped ? undefined : this.ideDelegations;
    if (delegations && !this.stateStore.isPersisted(this.id, 'qoderIdeDelegations')
      && this.getState().extra?.qoderIdeDelegations) return [];
    await this.transcriptSource.discoverApp(this.stateStore, this.id, this.workspacePolicy);
    const nativeCheckpointPersisted = this.stateStore.isPersisted(this.id, 'qoderTranscripts');
    // 1. Read new hook JSONL lines
    // Legacy canonical logs do not carry the native prompt/Stop ownership.
    const rawEntries = repositoryScoped ? [] : await this.readHookJsonl();
    // CN attachment ownership can only be established from a native prompt.
    if (this.sources.id === 'qoder-cn') stripQoderAttachmentCarrier(rawEntries);
    const native = await this.transcriptSource.read(this.getState().extra, nativeCheckpointPersisted);
    const ide = delegations && this.stateStore.isPersisted(this.id, 'qoderIdeDelegations')
      ? await delegations.collect(native.records, this.getState().extra?.qoderIdeDelegations, this.getInputRuntimeAccumulator()?.enrichment)
      : { records: [], state: this.getState().extra?.qoderIdeDelegations, changed: false };
    const saveNative = () => {
      if (native.changed || ide.changed) this.setState({ extra: { ...this.getState().extra,
        ...(native.changed ? { qoderTranscripts: native.state } : {}),
        ...(ide.changed ? { qoderIdeDelegations: ide.state } : {}) } });
    };
    for (const record of [...native.records, ...ide.records]) {
      if (repositoryScoped && !this.isAllowedRepositoryRecord(record)) continue;
      const entry = await this.transformRecord(record);
      if (entry) rawEntries.push(entry);
    }
    if (rawEntries.length === 0) {
      saveNative();
      return [];
    }

    const batch = this.prepareBatch(rawEntries);
    const { turns: turnGroups, cli: cliTurns, ide: ideSessionGroups } = batch;
    // Intercept files are edition-specific and have no per-turn repository proof.
    const intercept = cliTurns.length > 0 && !repositoryScoped ? await this.readCliIntercept() : undefined;
    const cliFallbackGroups = new Map<string, AgentActivityEntry[][]>();
    for (const entries of cliTurns) {
      enrichCliPrimary(entries, intercept?.systemPrompt?.content, intercept?.tokens);
      if (!needsCliSegmentFallback(entries, this.sources.id)) continue;
      const sessionId = this.extractSessionId(entries);
      if (!sessionId) continue;
      const fallbackTurns = cliFallbackGroups.get(sessionId) ?? [];
      fallbackTurns.push(entries);
      cliFallbackGroups.set(sessionId, fallbackTurns);
    }

    // Read once per session after seeing the whole Hook batch. The expected-id
    // list lets the reader spend one short retry only when this batch's exact
    // segment records are not visible yet.
    for (const [sessionId, fallbackTurns] of cliFallbackGroups) {
      const expectedRequestIds = fallbackTurns.flatMap(collectCliExpectedRequestIds);
      const segments = await this.readCliSegments(sessionId, expectedRequestIds);
      for (const turnEntries of fallbackTurns) {
        enrichCliFromSegments(turnEntries, segments);
      }
    }

    const ideSqliteSnapshots = new Map<string, {
      result: SqliteTokenResult;
      enrichedEntries: AgentActivityEntry[];
    }>();
    const ideRetrySessions: string[] = [];
    for (const [sessionId, sessionEntries] of ideSessionGroups) {
      const result = await this.readIdeSqliteTokens(sessionId);
      // Only the international IDE retries and may relabel a JetBrains session.
      // CN has no second read, so avoid copying its events and keeping snapshots.
      if (this.sources.id === 'qoder-cn') {
        enrichIdeTurn(sessionEntries, result.rows);
        enrichIdeRequestModels(sessionEntries, result.requestModels);
        continue;
      }
      // Enrichment only changes top-level fields. Probe shallow copies so a
      // retry does not reuse modified timestamps or partially written usage.
      const probeEntries = sessionEntries.map(entry => ({ ...entry }));
      enrichIdeTurn(probeEntries, result.rows);
      enrichIdeRequestModels(probeEntries, result.requestModels);
      ideSqliteSnapshots.set(sessionId, { result, enrichedEntries: probeEntries });
      if (needsIdeSqliteRetry(probeEntries)) ideRetrySessions.push(sessionId);
    }

    if (ideRetrySessions.length > 0 && !this.multimodalStopped) {
      // One shared asynchronous wait per batch, even with several IDE sessions.
      await new Promise<void>(resolve => setTimeout(resolve, IDE_SQLITE_RETRY_DELAY_MS));
      for (const sessionId of ideRetrySessions) {
        if (this.multimodalStopped) break;
        const retryResult = await this.readIdeSqliteTokens(sessionId);
        // A transient failure or disappearing DB must not discard rows already
        // available on the first read. Session snapshots normally only grow.
        const previous = ideSqliteSnapshots.get(sessionId)!.result;
        if (retryResult.rows.length > previous.rows.length ||
          (retryResult.rows.length === previous.rows.length &&
            (retryResult.requestModels?.length ?? 0) >= (previous.requestModels?.length ?? 0))) {
          const enrichedEntries = ideSessionGroups.get(sessionId)!.map(entry => ({ ...entry }));
          enrichIdeTurn(enrichedEntries, retryResult.rows);
          enrichIdeRequestModels(enrichedEntries, retryResult.requestModels);
          ideSqliteSnapshots.set(sessionId, { result: retryResult, enrichedEntries });
        }
      }
    }

    for (const [sessionId, { result: { matchedDbPath }, enrichedEntries }] of ideSqliteSnapshots) {
      const sessionEntries = ideSessionGroups.get(sessionId)!;
      for (let i = 0; i < sessionEntries.length; i++) {
        const entry = sessionEntries[i];
        const enriched = enrichedEntries[i];
        Object.assign(entry, enriched);
        // Model-only enrichment can remove a placeholder from the snapshot.
        // Object.assign cannot carry that deletion back to the original event.
        if (Object.hasOwn(entry, 'gen_ai.response.model') && !Object.hasOwn(enriched, 'gen_ai.response.model')) {
          delete entry['gen_ai.response.model'];
        }
      }

      // Fix agent type when hook processor couldn't detect qoder-idea (Node < 22 fallback).
      // If all entries are labeled 'qoder' but tokens came from the IntelliJ-specific DB, relabel.
      const needsRelabel = sessionEntries.every(
        e => (e['gen_ai.agent.type'] as string) === ClientType.Qoder,
      );
      if (needsRelabel && isIdeaDbPath(matchedDbPath)) {
        for (const entry of sessionEntries) {
          entry['gen_ai.agent.type'] = ClientType.QoderIdea;
        }
      }
    }

    this.finishEnrichment(batch);
    this.workspacePolicy.filter(batch.entries, this.agentType);
    if (this.multimodalProcessor) await this.enrichMultimodal(batch, this.multimodalProcessor);
    stripQoderAttachmentCarrier(batch.entries);

    // 4. Inject trace_id per turn
    for (const turnEntries of turnGroups.values()) {
      injectTraceId(turnEntries);
    }

    saveNative();
    return batch.entries;
  }

  /** International records identify the client per turn. CN shares one type across clients. */
  protected prepareBatch(entries: AgentActivityEntry[]): QoderBatch {
    const turns = this.groupByTurn(entries);
    const ide = new Map<string, AgentActivityEntry[]>();
    const cli: AgentActivityEntry[][] = [];
    for (const turn of turns.values()) {
      const sessionId = this.extractSessionId(turn);
      if (!sessionId) continue;
      if (this.inferTurnVariant(turn) === 'qoder-cli') {
        cli.push(turn);
      } else {
        const session = ide.get(sessionId) ?? [];
        session.push(...turn);
        ide.set(sessionId, session);
      }
    }
    return { entries, turns, cli, ide };
  }

  protected finishEnrichment(_batch: QoderBatch): void {}

  protected async enrichMultimodal(batch: QoderBatch, processor: MultimodalProcessor): Promise<void> {
    const { turns: turnGroups, cli: cliTurns, ide: ideSessionGroups } = batch;
    const repositoryScoped = this.workspacePolicy.repositoryEnabled;
    const pathToUri = (entries: AgentActivityEntry[]) => async (filePath: string, timeUnixMs?: number) => {
      if (this.multimodalStopped) return null;
      if (repositoryScoped && entries.some(entry => !this.isAllowedRepositoryRecord(entry))) return null;
      return processor.pathToUri(filePath, timeUnixMs, {
        allowedRootPaths: this.allowedRootPaths,
      });
    };
    for (const sessionEntries of ideSessionGroups.values()) {
      if (sessionEntries.some(entry => !this.workspacePolicy.allows(entry, this.agentType))) continue;
      // JetBrains shares this input but has no multimodal extractor yet.
      if (isQoderIdeaSession(sessionEntries)) continue;
      if (this.multimodalStopped) break;
      const before = sessionEntries.length;
      await enrichIdeMultimodal(sessionEntries, {
        runtime: this.getInputRuntimeAccumulator()?.enrichment,
        uploadMode: this.multimodalUploadMode,
        pathToUri: pathToUri(sessionEntries),
      });
      for (let i = before; i < sessionEntries.length; i++) {
        const entry = sessionEntries[i];
        insertBeforeMatchingResponse(batch.entries, entry);
        const turnId = (entry['gen_ai.turn.id'] as string) || 'unknown';
        const group = turnGroups.get(turnId);
        if (group) insertBeforeMatchingResponse(group, entry);
      }
    }
    for (const turnEntries of cliTurns) {
      if (turnEntries.some(entry => !this.workspacePolicy.allows(entry, this.agentType))) continue;
      if (this.multimodalStopped) break;
      await enrichCliMultimodal(turnEntries, {
        uploadMode: this.multimodalUploadMode,
        pathToUri: pathToUri(turnEntries),
      });
    }
  }

  // ─── Hook JSONL reading (adapted from BaseHookInput) ────────────────────────

  private historyCursor?: string;
  private historyPendingFile?: string;

  private async readHookJsonl(): Promise<AgentActivityEntry[]> {
    const migrated = await migrateHistoryRetention(this.getState(), this.logDir, this.sources.id);
    if (migrated) this.setState({ extra: migrated });
    const file = await nextHistoryFile(this.getState(), this.logDir, this.sources.id, this.historyCursor, this.historyPendingFile);
    if (!file) return [];
    this.historyCursor = file;
    this.historyPendingFile = undefined;
    return this.readHookFile(file);
  }

  private async readHookFile(logFileName: string): Promise<AgentActivityEntry[]> {
    const runtime = this.getInputRuntimeAccumulator();
    const logFile = path.join(this.logDir, logFileName);

    let stat;
    try {
      stat = await fs.stat(logFile);
    } catch {
      return [];
    }

    const state = this.getState();
    const identities = state.extra?.hookLogIdentities as Record<string, string> | undefined;
    const offsets = state.extra?.hookLogOffsets as Record<string, number> | undefined;
    let offset = matchesFileIdentity(identities?.[logFileName], stat)
      ? offsets?.[logFileName] ?? 0 : 0;

    if (offset > 0 && stat.size < offset) {
      this.logger.info('file truncated, resetting offset', { file: logFile, recorded: offset, actual: stat.size });
      offset = 0;
    }
    const observed = historyRetentionExtra(this.getState(), this.logDir, this.sources.id, logFileName, stat, offset);
    if (observed) this.setState({ extra: observed });
    if (stat.size <= offset) return [];
    runtime?.observeBacklog(stat.size - offset);

    let entries: AgentActivityEntry[] = [];
    {
      const batch = await this.legacyHookReader.read(logFile, offset, runtime);
      if (historyFileIdentity(batch.stat) !== historyFileIdentity(stat)) {
        this.legacyHookReader.reset();
        throw new Error('legacy Hook source replaced before read');
      }
      const progress = historyRetentionExtra(this.getState(), this.logDir, this.sources.id,
        logFileName, batch.stat, batch.nextOffset, batch.quarantine.length > 0);
      if (progress) this.setState({ extra: progress });
      if (batch.scanPending) this.historyPendingFile = logFileName;
      const completeBytes = batch.buffer;
      const completeLength = batch.nextOffset - offset;
      const skipped = batch.quarantine.filter(record => record.to !== null);
      const skippedMax = Math.max(0, ...skipped.map(record => record.bytes));
      if (batch.quarantine.length) {
        const previous = Array.isArray(state.extra?.qoderLegacyQuarantine) ? state.extra.qoderLegacyQuarantine : [];
        this.setState({ extra: { ...this.getState().extra,
          qoderLegacyQuarantine: [...previous, ...batch.quarantine.map(record => ({ file: logFileName, ...record }))].slice(-32) } });
        for (const record of batch.quarantine) this.logger.warn('oversized legacy Hook record quarantined; source retained', { file: logFile, ...record });
      }
      if (completeLength) this.setState({ lastFile: logFileName, lastOffset: batch.nextOffset });
      if (!completeBytes.length) {
        if (completeLength) runtime?.observeCommittedBatch({ records: skipped.length,
          bytes: completeLength, parseSuccessRecords: 0, parseFailedRecords: skipped.length, maxRecordBytes: skippedMax });
        return [];
      }

      const completeText = completeBytes.toString('utf-8');
      const asciiBatch = completeText.length === completeBytes.length;
      const lines = completeText.split('\n');
      let records = skipped.length;
      let parseSuccessRecords = 0;
      let parseFailedRecords = skipped.length;
      let maxRecordBytes = skippedMax;
      let recordStartOffset = 0;

      for (const line of lines) {
        let recordBytes = line.length + 1;
        if (!asciiBatch) {
          const newline = completeBytes.indexOf(0x0a, recordStartOffset);
          if (newline < 0) break;
          recordBytes = newline - recordStartOffset + 1;
          recordStartOffset = newline + 1;
        }
        if (!line.trim()) continue;
        records++;
        maxRecordBytes = Math.max(maxRecordBytes, recordBytes);
        let record: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            parseFailedRecords++;
            continue;
          }
          record = parsed as Record<string, unknown>;
          parseSuccessRecords++;
        } catch (err) {
          parseFailedRecords++;
          this.logger.warn('invalid JSONL line', { error: String(err) });
          continue;
        }

        try {
          const entry = await this.transformRecord(record);
          if (entry) entries.push(entry);
        } catch (err) {
          this.logger.warn('invalid JSONL line', { error: String(err) });
        }
      }
      runtime?.observeCommittedBatch({
        records,
        bytes: completeLength,
        parseSuccessRecords,
        parseFailedRecords,
        maxRecordBytes,
      });
    }

    entries = filterBootstrapHistoryTurns(entries);

    return entries;
  }

  // ─── Record transformation (canonical passthrough) ──────────────────────────

  private async transformRecord(record: Record<string, unknown>): Promise<AgentActivityEntry | null> {
    const canonicalEntry = buildCanonicalHookEntry(
      record,
      this.agentType,
      undefined,
      { preserveSafeCustomTopLevelFields: true, preserveMissingModels: true },
    );
    if (canonicalEntry) {
      if (this.sources.id === 'qoder-cn') discardQoderCustomModelPlaceholder(canonicalEntry);
      await enrichCanonicalEntryWithGit(canonicalEntry, record, this.sources.id);
      return canonicalEntry;
    }
    return null;
  }

  protected isAllowedRepositoryRecord(record: Record<string, unknown>): boolean {
    return matchesQoderRepository(this.workspacePolicy, record, this.agentType);
  }

  // ─── Grouping and variant detection ─────────────────────────────────────────

  protected groupByTurn(entries: AgentActivityEntry[]): Map<string, AgentActivityEntry[]> {
    // NOTE: 'unknown' fallback can merge unrelated events if turn.id is missing (legacy JSONL).
    // Current hook processor always injects turn.id, so this only affects pre-existing data.
    const groups = new Map<string, AgentActivityEntry[]>();
    for (const entry of entries) {
      const turnId = (entry['gen_ai.turn.id'] as string) || 'unknown';
      const group = groups.get(turnId) ?? [];
      group.push(entry);
      groups.set(turnId, group);
    }
    return groups;
  }

  private inferTurnVariant(entries: AgentActivityEntry[]): 'qoder-cli' | 'qoder' | 'qoder-idea' {
    for (const entry of entries) {
      const agentType = entry['gen_ai.agent.type'] as string;
      if (agentType === ClientType.QoderCli || agentType === ClientType.QoderApp) return 'qoder-cli';
      if (agentType === ClientType.QoderIdea || agentType === 'qoder-idea') return 'qoder-idea';
      if (agentType === ClientType.Qoder || agentType === 'qoder') return 'qoder';
    }
    return 'qoder-cli';
  }

  protected extractSessionId(entries: AgentActivityEntry[]): string | undefined {
    for (const entry of entries) {
      const sid = entry['gen_ai.session.id'] as string;
      if (sid) return sid;
    }
    return undefined;
  }
}

export class QoderTraceInput extends BaseQoderTraceInput {
  constructor(opts: QoderTraceInputOptions) {
    super(opts, {
      id: 'qoder', segmentsRoot: QODER_SEGMENTS_ROOT,
      interceptFile: 'qodercli-intercept.jsonl', readSqliteTokensForSession,
    });
  }

  static async checkAvailability(): Promise<boolean> {
    return await directoryExists(resolveHome('~/.qoder')) || hasQoderDesktopDb('qoder');
  }

  static getWatchPaths(): string[] {
    return [
      resolveHome('~/.loongsuite-pilot/logs/qoder/history'),
      resolveHome('~/.qoder/logs/sessions'),
      path.dirname(resolveQoderDesktopDbPath('qoder')),
    ];
  }
}

function insertBeforeMatchingResponse(
  target: AgentActivityEntry[],
  request: AgentActivityEntry,
): void {
  const requestId = request['gen_ai.request.id'];
  const idx = target.findIndex(e =>
    e['event.name'] === 'llm.response' && e['gen_ai.request.id'] === requestId,
  );
  if (idx >= 0) target.splice(idx, 0, request);
  else target.push(request);
}
