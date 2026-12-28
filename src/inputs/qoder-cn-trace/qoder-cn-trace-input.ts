import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ClientType, CollectionMethod, multimodalUploadIncludesInput } from '../../types/index.js';
import type { AgentActivityEntry } from '../../types/index.js';
import { isPathInsideRoots, isRealPathInsideRoots, mergeAllowedRootPaths } from '../../multimodal/resolve.js';
import { withDeadline } from '../../multimodal/processor.js';
import { PATH_TO_URI_DEADLINE_MS } from '../../multimodal/types.js';
import { enrichCliMultimodal } from '../qoder-trace/qoder-cli-multimodal.js';
import type { QoderTraceInputOptions } from '../qoder-trace/qoder-trace-input.js';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import { resolveHome, directoryExists, ensureDir } from '../../utils/fs-utils.js';
import { getTodayDateString } from '../../utils/fs-utils.js';
import { buildCanonicalHookEntry } from '../base/canonical-hook-record.js';
import { filterBootstrapHistoryTurns } from '../base/bootstrap-turn-filter.js';
import { createHookHistoryStartupCheckpoint } from '../base/hook-history-checkpoint.js';
import { matchesFileIdentity } from '../../utils/file-identity.js';
import { historyFileIdentity, historyRetentionExtra, migrateHistoryRetention, nextHistoryFile } from '../base/history-retention-checkpoint.js';
import { enrichCanonicalEntryWithGit } from '../../normalization/enrich-git-context.js';
import { readSqliteTokensForSession } from './sqlite-token-reader.js';
import type { SqliteRequestModel, SqliteTokenData, SqliteTokenResult } from '../qoder-trace/sqlite-token-reader.js';
import { captureCnIdeImageInputs, enrichCnIdeImages, resolveCnImagePrompt } from './qoder-cn-ide-multimodal.js';
import {
  collectCliExpectedRequestIds,
  discardQoderCustomModelPlaceholder,
  enrichCliFromSegments,
  enrichCliPrimary,
  enrichIdeRequestModels,
  enrichIdeTurn,
  injectTraceId,
} from '../qoder-trace/token-enricher.js';
import { readSegmentTokensForSession, QODER_CN_SEGMENTS_ROOT } from '../qoder-trace/segment-token-reader.js';
import { readInterceptData, type InterceptData } from '../qoder-trace/intercept-token-reader.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import { matchesQoderRepository, QoderTranscriptSource } from '../qoder-trace/transcript-source.js';
import { QoderLegacyHookReader } from '../qoder-trace/legacy-hook-reader.js';
import { hasQoderDesktopDb, resolveQoderDesktopDbPath } from '../qoder-trace/app-transcript-discovery.js';

// Written by the runtime wrapper that launches qoderclicn. Kept separate from
// the international build's file so a machine running both keeps the two
// streams apart.
const CN_INTERCEPT_FILE = 'qoderclicn-intercept.jsonl';

export interface QoderCnTraceInputOptions extends InputOptions {
  logDir?: string;
  dataDir?: string;
  multimodal?: QoderTraceInputOptions['multimodal'];
}

/**
 * Multi-source merge input for the QoderCN product line (IDE + qoderclicn).
 * Reads hook JSONL (content+structure) and, per session, either SQLite (IDE
 * tokens) or session segments plus the runtime intercept (CLI tokens and
 * response timings), then outputs enriched events for both event logs (SLS)
 * and trace conversion (ARMS).
 *
 * Pattern mirrors qoder-trace-input.ts: always emit immediately, never buffer.
 * The token enricher's timestamp fallback handles any unmatched entries
 * (sets token=0), which is safe for downstream consumers.
 */
export class QoderCnTraceInput extends BaseInput {
  readonly id = 'qoder-cn-trace';
  readonly agentType = ClientType.QoderCn;
  readonly collectionMethod = CollectionMethod.HookJsonl;

  private readonly logDir: string;
  private readonly logPrefix = 'qoder-cn';
  private readonly transcriptSource: QoderTranscriptSource;
  private readonly legacyHookReader = new QoderLegacyHookReader();
  private readonly multimodal: QoderCnTraceInputOptions['multimodal'];
  private readonly allowedRootPaths: string[];

  // Persists across collect() cycles: tracks the last anchor turn.id and its
  // max step counter per session so orphan turns from later cycles can be
  // merged into the correct turn.
  private readonly sessionAnchor = new Map<string, { turnId: string; maxStep: number }>();

  constructor(opts: QoderCnTraceInputOptions) {
    super({ ...opts, pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS });
    this.logDir = opts.logDir ?? resolveHome('~/.loongsuite-pilot/logs/qoder-cn/history');
    this.multimodal = opts.multimodal;
    this.allowedRootPaths = opts.multimodal?.enabled ? mergeAllowedRootPaths([], opts.multimodal.allowedRootPaths) : [];
    this.transcriptSource = new QoderTranscriptSource(this.logDir, 'qoder-cn',
      () => this.getInputRuntimeAccumulator(), (message, fields) => this.logger.warn(message, fields),
      opts.dataDir, undefined, () => this.workspacePolicy,
      this.allowedRootPaths.length && this.multimodal?.processor && this.multimodal.uploadMode
        && multimodalUploadIncludesInput(this.multimodal.uploadMode)
        ? (session, request, submitted, first, tools) =>
          resolveCnImagePrompt(session, request, submitted, first, tools, this.getInputRuntimeAccumulator()?.enrichment)
        : undefined);
  }

  override async stop(): Promise<void> {
    this.transcriptSource.stop();
    this.legacyHookReader.reset();
    await super.stop();
  }

  static async checkAvailability(): Promise<boolean> {
    return await directoryExists(resolveHome('~/.qoder-cn')) || hasQoderDesktopDb('qoder-cn');
  }

  static getWatchPaths(): string[] {
    return [
      resolveHome('~/.loongsuite-pilot/logs/qoder-cn/history'),
      path.dirname(resolveQoderDesktopDbPath('qoder-cn')),
    ];
  }

  protected override async onStart(): Promise<void> {
    this.transcriptSource.start();
    if (this.workspacePolicy.repositoryEnabled) return;
    await ensureDir(this.logDir);
    const checkpoint = await createHookHistoryStartupCheckpoint(
      this.getState(),
      this.logDir,
      this.logPrefix,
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

  /** Seam mirroring the international input so tests can observe the join keys. */
  protected readCliSegments(
    sessionId: string,
    expectedRequestIds: readonly string[],
  ): ReturnType<typeof readSegmentTokensForSession> {
    return readSegmentTokensForSession(sessionId, expectedRequestIds, QODER_CN_SEGMENTS_ROOT, this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected readCliIntercept(): Promise<InterceptData> {
    return readInterceptData(undefined, CN_INTERCEPT_FILE, this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected readIdeSqliteTokens(sessionId: string): ReturnType<typeof readSqliteTokensForSession> {
    return readSqliteTokensForSession(sessionId, this.getInputRuntimeAccumulator()?.enrichment);
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    await this.transcriptSource.discoverApp(this.stateStore, this.id, this.workspacePolicy);
    const nativeCheckpointPersisted = this.stateStore.isPersisted(this.id, 'qoderTranscripts');
    // Legacy history and the process-wide intercept have no per-turn repository proof.
    const scoped = this.workspacePolicy.repositoryEnabled;
    const rawEntries = scoped ? [] : await this.readHookJsonl();
    // Only the native transcript parser can establish attachment ownership.
    const legacy = this.multimodal?.enabled && rawEntries.length ? new Set(rawEntries) : undefined;
    for (const entry of rawEntries) delete entry['agent.qoder.attachments'];
    const native = await this.transcriptSource.read(this.getState().extra, nativeCheckpointPersisted);
    for (const record of native.records) {
      if (scoped && !matchesQoderRepository(this.workspacePolicy, record, this.agentType)) continue;
      const entry = await this.transformRecord(record);
      if (entry) rawEntries.push(entry);
    }
    if (rawEntries.length === 0) {
      if (native.changed) this.setState({ extra: { ...this.getState().extra, qoderTranscripts: native.state } });
      return [];
    }

    const turnGroups = this.groupByTurn(rawEntries);

    // Cross-cycle orphan turn merge: turns that have no user input (orphan)
    // are merged into the most recent anchor turn for that session.
    // Because the anchor turn was produced in a previous collect() cycle, we
    // keep its turn.id and step counter in sessionAnchor (instance-level).
    for (const [turnId, entries] of turnGroups) {
      const sessionId = this.extractSessionId(entries);
      if (!sessionId) continue;

      const hasUserInput = entries.some(e =>
        e['event.name'] === 'other' && e['gen_ai.input.messages_delta'],
      );

      if (hasUserInput) {
        // Anchor turn: record it and its max step number for future orphans.
        let maxStep = 0;
        for (const e of entries) {
          const m = ((e['gen_ai.step.id'] as string) || '').match(/:s(\d+)$/);
          if (m) { const n = parseInt(m[1]); if (n > maxStep) maxStep = n; }
        }
        this.sessionAnchor.set(sessionId, { turnId, maxStep });
      } else {
        // Orphan turn: reassign to the last anchor if one exists.
        const anchor = this.sessionAnchor.get(sessionId);
        if (!anchor) continue;

        // Collect orphan step.ids sorted so renumbering is deterministic.
        const orphanStepIds = [...new Set(
          entries.map(e => (e['gen_ai.step.id'] as string) || '').filter(Boolean),
        )].sort();

        const stepRemap = new Map<string, string>();
        for (const sid of orphanStepIds) {
          anchor.maxStep += 1;
          stepRemap.set(sid, `${anchor.turnId}:s${anchor.maxStep}`);
        }

        for (const e of entries) {
          e['gen_ai.turn.id'] = anchor.turnId;
          const sid = e['gen_ai.step.id'] as string | undefined;
          if (sid && stepRemap.has(sid)) {
            e['gen_ai.step.id'] = stepRemap.get(sid)!;
          }
        }
      }
    }

    // Re-group after orphan merge since turn.id may have been mutated.
    const mergedGroups = this.groupByTurn(rawEntries);

    // Deduplicate events within each turn BEFORE enrichment so that
    // enrichIdeTurn only sees canonical events. When the hook processor
    // writes the same turn multiple times (partial retry + complete Stop),
    // dedup keeps only the last event per (step_id, event_name, tool_call_id).
    for (const [, turnEntries] of mergedGroups) {
      dedupeEventsInTurn(turnEntries);
    }

    // Aggregate all turns in the same session: enrichIdeTurn needs SQLite
    // request ordering to match tokens across turns, and the CLI/IDE variant is
    // decided per session rather than per turn.
    // Mirrors qoder-trace-input.ts ideSessionGroups pattern.
    const sessionGroups = new Map<string, AgentActivityEntry[]>();
    const noSessionEntries: AgentActivityEntry[] = [];
    for (const [, turnEntries] of mergedGroups) {
      const sessionId = this.extractSessionId(turnEntries);
      if (sessionId) {
        const sessionEntries = sessionGroups.get(sessionId) ?? [];
        sessionEntries.push(...turnEntries);
        sessionGroups.set(sessionId, sessionEntries);
      } else {
        noSessionEntries.push(...turnEntries);
      }
    }

    const { enabled, processor, uploadMode } = this.multimodal ?? {};
    const collectIdeImages = enabled && processor && uploadMode && this.allowedRootPaths.length > 0
      && multimodalUploadIncludesInput(uploadMode);
    // Preflight the entire batch before resolving any IDE or CLI image.
    if (enabled) this.workspacePolicy.filter(rawEntries, this.agentType);

    // The IDE and qoderclicn share one agentId and therefore one hook history,
    // so the variant has to be recovered here. A CLI session is recognised by
    // the transcript's usage.request_id, surfaced by the hook as
    // agent.client_request_id, which the IDE does not produce. A history
    // collected before the hook shipped that field carries no request id either,
    // so it degrades to the SQLite path instead of losing its tokens.
    //
    // The presence of segments is deliberately NOT part of this decision.
    // Segments are written by the CLI itself and can lag behind the hook record,
    // so gating on them sent a CLI turn whose segments had not landed yet down
    // the IDE path, where its intercept was never read at all. The Hook offset is
    // committed before enrichment, so those tokens were lost for good rather than
    // repaired on a later poll. The cost of dropping segments as a signal is that
    // an IDE build which one day starts carrying a request id would take the CLI
    // path; it would find no exact intercept match and end up with no tokens,
    // which is what gating on segments already produced for real CLI turns.
    let interceptData: InterceptData | null = null;
    for (const [sessionId, sessionEntries] of sessionGroups) {
      const isCliSession = hasClientRequestId(sessionEntries);
      // Handing the reader this batch's exact request ids buys one bounded retry
      // for an id missing from the first snapshot, for the same now-or-never
      // reason: the Hook offset is committed before enrichment.
      const segments = isCliSession
        ? await this.readCliSegments(sessionId, collectCliExpectedRequestIds(sessionEntries))
        : [];

      if (isCliSession) {
        // Tokens come from the runtime intercept rather than from the segments:
        // on this build the segment records and the transcript both report zero
        // token counts and carry only `credits`, same as the international one.
        // The intercept joins on an exact gen_ai.response.id, so its usefulness
        // does not depend on whether segments have landed.
        interceptData ??= scoped ? { systemPrompt: null, tokens: [] } : await this.readCliIntercept();
        enrichCliPrimary(
          sessionEntries,
          interceptData.systemPrompt?.content,
          interceptData.tokens,
        );
        // Segments only supply the response timings, which are the only source of
        // a non-zero LLM duration. Without them the turn keeps a zero duration,
        // but its tokens are already in place above.
        if (segments.length > 0) {
          enrichCliFromSegments(sessionEntries, segments);
        }
      } else {
        // Intentionally ignores matchedDbPath: agent.type must never be derived from
        // which candidate DB matched. See resolveQoderCnDbPaths in sqlite-token-reader.
        const snapshot = await this.readIdeSqliteTokens(sessionId);
        const imageTurns = collectIdeImages && this.running
          ? await enrichCnIdeImages(captureCnIdeImageInputs(sessionId, sessionEntries), {
            enabled, processor, uploadMode, allowedRootPaths: this.allowedRootPaths,
            runtime: this.getInputRuntimeAccumulator()?.enrichment,
            isAllowed: entry => this.running && !legacy?.has(entry) && (this.workspacePolicy.repositoryEnabled
              ? matchesQoderRepository(this.workspacePolicy, entry, this.agentType)
              : this.workspacePolicy.allows(entry, this.agentType)),
          }) : undefined;
        enrichCnIdeSession(sessionEntries, snapshot, imageTurns);
      }

      // Shared by both variants: these repair hook-level artefacts inherited
      // from the one processor both go through (step-less user boundary,
      // 'unknown' model on tool events, container spans ending before their
      // children). They deliberately leave the llm.* / tool.* timestamps the
      // enrichment above just wrote.
      expandContainerTimes(sessionEntries);
      propagateModelToToolEvents(sessionEntries);
      computeToolCallDurations(sessionEntries);
      alignUserBoundaryToFirstLlmRequest(sessionEntries);
    }

    // Aggregate all session entries.
    const allSessionEntries: AgentActivityEntry[] = [];
    for (const sessionEntries of sessionGroups.values()) {
      allSessionEntries.push(...sessionEntries);
    }

    const allTurnGroups = this.groupByTurn(allSessionEntries);
    for (const [, turnEntries] of allTurnGroups) {
      if (this.multimodal?.enabled) await this.enrichCliImages(turnEntries);
      injectTraceId(turnEntries);
    }
    for (const entry of rawEntries) delete entry['agent.qoder.attachments'];

    // No-session entries also get dedup + trace_id injection.
    const noSessionTurnGroups = this.groupByTurn(noSessionEntries);
    for (const [, turnEntries] of noSessionTurnGroups) {
      dedupeEventsInTurn(turnEntries);
      injectTraceId(turnEntries);
    }

    // Return events grouped by turn so all events for the same turn are
    // contiguous. The OTLP flusher flushes a turn when it sees events from
    // a different turn, so interleaved turns cause synthetic events (tool.result,
    // llm.request) to be dropped as "late arrivals" for already-flushed turns.
    const ordered: AgentActivityEntry[] = [];
    for (const [, turnEntries] of allTurnGroups) {
      ordered.push(...turnEntries);
    }
    for (const [, turnEntries] of noSessionTurnGroups) {
      ordered.push(...turnEntries);
    }
    if (native.changed) this.setState({ extra: { ...this.getState().extra, qoderTranscripts: native.state } });
    return ordered;
  }

  private async enrichCliImages(entries: AgentActivityEntry[]): Promise<void> {
    const { processor, uploadMode } = this.multimodal ?? {};
    if (!processor || !uploadMode || !multimodalUploadIncludesInput(uploadMode)) return;
    const inputs = entries.filter(entry => Array.isArray(entry['agent.qoder.attachments']));
    if (!inputs.length || entries.some(entry => !this.workspacePolicy.allows(entry, this.agentType))) return;
    const sessionId = this.extractSessionId(inputs);
    if (!sessionId) return;
    const tmp = resolveHome('~/.qoder-cn/tmp');
    const resolveImage = async (file: string, time?: number) => {
      if (!this.running) return null;
      // Keep the implicit session directory lexical. A redirect must land
      // inside a root the user explicitly allowed.
      const parts = path.relative(tmp, file).split(path.sep);
      const cached = parts.length === 4 && parts[1] === 'images' && parts[2] === sessionId
        && isPathInsideRoots(file, [tmp]);
      const allowedRootPaths = cached ? [path.dirname(file), ...this.allowedRootPaths] : this.allowedRootPaths;
      if (!allowedRootPaths.length) return null;
      if (!isPathInsideRoots(file, allowedRootPaths)) {
        // Configured roots are canonical, but the transcript can use a directory alias.
        const allowed = await withDeadline(isRealPathInsideRoots(path.dirname(file), this.allowedRootPaths),
          PATH_TO_URI_DEADLINE_MS, () => false);
        if (!allowed || !this.running) return null;
      }
      return processor.pathToUri(file, time, { allowedRootPaths });
    };
    // The prompt and its first request share one result per path, even if
    // the file changes or the read fails. The next turn can try again.
    const turnImages = new Map<string, ReturnType<typeof resolveImage>>();
    await enrichCliMultimodal(inputs, {
      uploadMode,
      pathToUri: (file, time) => {
        const existing = turnImages.get(file);
        if (existing) return existing;
        const result = resolveImage(file, time);
        turnImages.set(file, result);
        return result;
      },
    });
  }

  // ─── Hook JSONL reading ─────────────────────────────────────────────────────

  private historyCursor?: string;
  private historyPendingFile?: string;

  private async readHookJsonl(): Promise<AgentActivityEntry[]> {
    const migrated = await migrateHistoryRetention(this.getState(), this.logDir, this.logPrefix);
    if (migrated) this.setState({ extra: migrated });
    const file = await nextHistoryFile(this.getState(), this.logDir, this.logPrefix, this.historyCursor, this.historyPendingFile);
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
    const observed = historyRetentionExtra(this.getState(), this.logDir, this.logPrefix, logFileName, stat, offset);
    if (observed) this.setState({ extra: observed });
    if (stat.size <= offset) return [];
    runtime?.observeBacklog(stat.size - offset);

    const entries: AgentActivityEntry[] = [];
    {
      const batch = await this.legacyHookReader.read(logFile, offset, runtime);
      if (historyFileIdentity(batch.stat) !== historyFileIdentity(stat)) {
        this.legacyHookReader.reset();
        throw new Error('legacy Hook source replaced before read');
      }
      const progress = historyRetentionExtra(this.getState(), this.logDir, this.logPrefix,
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
      // Multi-byte characters break the line.length shortcut for per-record
      // byte accounting, so those batches walk the buffer newline by newline.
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

    return filterBootstrapHistoryTurns(entries);
  }

  // ─── Record transformation ──────────────────────────────────────────────────

  private async transformRecord(record: Record<string, unknown>): Promise<AgentActivityEntry | null> {
    const canonicalEntry = buildCanonicalHookEntry(
      record,
      ClientType.QoderCn,
      undefined,
      { preserveSafeCustomTopLevelFields: true, preserveMissingModels: true },
    );
    if (canonicalEntry) {
      discardQoderCustomModelPlaceholder(canonicalEntry);
      await enrichCanonicalEntryWithGit(canonicalEntry, record, 'qoder-cn');
      return canonicalEntry;
    }
    return null;
  }

  // ─── Grouping ───────────────────────────────────────────────────────────────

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

  private extractSessionId(entries: AgentActivityEntry[]): string | undefined {
    for (const entry of entries) {
      const sid = entry['gen_ai.session.id'] as string;
      if (sid) return sid;
    }
    return undefined;
  }
}

// Keep a verified image turn and its SQLite rows together. Otherwise the
// positional join can borrow usage in either direction when one turn is missing.
function enrichCnIdeSession(
  entries: AgentActivityEntry[], { rows, requestModels }: SqliteTokenResult,
  imageTurns?: Map<string, AgentActivityEntry[]>,
): void {
  if (!imageTurns?.size) {
    enrichIdeTurn(entries, rows);
    enrichIdeRequestModels(entries, requestModels);
    return;
  }
  type Group = { entries: AgentActivityEntry[]; usage: SqliteTokenData[]; models: SqliteRequestModel[] };
  const byRequest = new Map<string, Group>();
  const claimed = new Set<AgentActivityEntry>();
  for (const [id, turn] of imageTurns) {
    byRequest.set(id, { entries: turn, usage: [], models: [] });
    for (const entry of turn) claimed.add(entry);
  }
  const rest: Group = { entries: entries.filter(e => !claimed.has(e)), usage: [], models: [] };
  for (const row of rows) (byRequest.get(row.requestId) ?? rest).usage.push(row);
  for (const row of requestModels ?? []) (byRequest.get(row.requestId) ?? rest).models.push(row);
  for (const group of [...byRequest.values(), rest]) {
    if (!group.entries.length) continue;
    enrichIdeTurn(group.entries, group.usage);
    enrichIdeRequestModels(group.entries, group.models);
  }
}

// A CLI turn's llm.response carries the transcript's usage.request_id, which
// the hook writes as agent.client_request_id. The IDE transcript has no such
// field, so its absence is what keeps IDE sessions on the SQLite path.
function hasClientRequestId(entries: AgentActivityEntry[]): boolean {
  return entries.some(e => {
    const raw = (e as Record<string, unknown>)['agent.client_request_id'];
    return typeof raw === 'string' && raw !== '';
  });
}

// Deduplicate events within a single turn by (step_id, event_name, tool_call_id).
// When the hook processor writes events for the same turn multiple times (e.g.,
// a partial turn from an earlier retry followed by a complete turn from the
// Stop retry), this keeps only the last event for each key — the complete
// version written last.
function dedupeEventsInTurn(entries: AgentActivityEntry[]): void {
  const seen = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const stepId = (e['gen_ai.step.id'] as string) || '';
    const eventName = e['event.name'] as string;
    const toolCallId = (e['gen_ai.tool.call.id'] as string) || '';
    const key = `${stepId}|${eventName}|${toolCallId}`;
    seen.set(key, i);
  }

  const keepIndices = new Set(seen.values());
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!keepIndices.has(i)) {
      entries.splice(i, 1);
    }
  }
}

// Align the 'other' (user-boundary) event to the step-1 llm.request within
//   1. Set time_unix_nano equal to the llm.request time (removes any 1ms gap
//      that would make the converter insert an empty STEP).
//   2. Set gen_ai.step.id to the step-1 step.id. Without a step.id the
//      converter creates a separate 0ms empty STEP container for step-less
//      events, resulting in a "STEP has 0 LLM children" validation error.
function alignUserBoundaryToFirstLlmRequest(entries: AgentActivityEntry[]): void {
  const byTurn = new Map<string, AgentActivityEntry[]>();
  for (const e of entries) {
    const tid = (e['gen_ai.turn.id'] as string) || '';
    if (!tid) continue;
    const list = byTurn.get(tid) ?? [];
    list.push(e);
    byTurn.set(tid, list);
  }
  for (const list of byTurn.values()) {
    const firstReq = list.find(e => e['event.name'] === 'llm.request' && e['gen_ai.step.id']);
    if (!firstReq || !firstReq.time_unix_nano) continue;
    for (const e of list) {
      if (e['event.name'] === 'other' && !e['gen_ai.step.id']) {
        e.time_unix_nano = firstReq.time_unix_nano;
        e['gen_ai.step.id'] = firstReq['gen_ai.step.id'];
        // Propagate model from the real LLM request so 'other' doesn't show 'unknown'
        if (firstReq['gen_ai.request.model'] && firstReq['gen_ai.request.model'] !== 'unknown') {
          e['gen_ai.request.model'] = firstReq['gen_ai.request.model'];
        }
        if (firstReq['gen_ai.provider.name'] && firstReq['gen_ai.provider.name'] !== 'unknown') {
          e['gen_ai.provider.name'] = firstReq['gen_ai.provider.name'];
        }
      }
    }
  }
}

// Propagate model from llm.response to tool.call/tool.result in the same step.
// The hook processor sets tool events' model to 'unknown' because it doesn't
// have visibility into the LLM call's model. Since tool.call/tool.result and
// llm.response are part of the same step (same step_id), they should share
// the same model.
function propagateModelToToolEvents(entries: AgentActivityEntry[]): void {
  const byStep = new Map<string, AgentActivityEntry[]>();
  for (const e of entries) {
    const sid = (e['gen_ai.step.id'] as string) || '';
    if (!sid) continue;
    const list = byStep.get(sid) ?? [];
    list.push(e);
    byStep.set(sid, list);
  }

  for (const list of byStep.values()) {
    const resp = list.find(e => e['event.name'] === 'llm.response');
    if (!resp) continue;
    const model = resp['gen_ai.request.model'] as string | undefined;
    const respModel = resp['gen_ai.response.model'] as string | undefined;
    const provider = resp['gen_ai.provider.name'] as string | undefined;
    if (!model || model === 'unknown') continue;

    for (const e of list) {
      if (e['event.name'] !== 'tool.call' && e['event.name'] !== 'tool.result') continue;
      const curModel = e['gen_ai.request.model'] as string | undefined;
      if (!curModel || curModel === 'unknown') {
        e['gen_ai.request.model'] = model;
        if (respModel && respModel !== 'unknown') e['gen_ai.response.model'] = respModel;
        if (provider && provider !== 'unknown') e['gen_ai.provider.name'] = provider;
      }
    }
  }
}

// Compute gen_ai.tool.call.duration on each tool.result event as
// tool.result.time - tool.call.time (in milliseconds).
// Matches tool.call and tool.result by (step_id, tool.call.id).
function computeToolCallDurations(entries: AgentActivityEntry[]): void {
  // Build a map of tool.call times keyed by (step_id, tool.call.id)
  const callTimes = new Map<string, bigint>();
  for (const e of entries) {
    if (e['event.name'] !== 'tool.call') continue;
    const sid = (e['gen_ai.step.id'] as string) || '';
    const callId = (e['gen_ai.tool.call.id'] as string) || '';
    const t = e.time_unix_nano;
    if (typeof t !== 'string') continue;
    try { callTimes.set(`${sid}|${callId}`, BigInt(t)); } catch { /* skip */ }
  }

  // For each tool.result, compute duration from matching tool.call
  for (const e of entries) {
    if (e['event.name'] !== 'tool.result') continue;
    const sid = (e['gen_ai.step.id'] as string) || '';
    const callId = (e['gen_ai.tool.call.id'] as string) || '';
    const resultTimeStr = e.time_unix_nano;
    if (typeof resultTimeStr !== 'string') continue;
    const callTime = callTimes.get(`${sid}|${callId}`);
    if (callTime === undefined) continue;
    let resultTime: bigint;
    try { resultTime = BigInt(resultTimeStr); } catch { continue; }
    const durationNs = resultTime - callTime;
    if (durationNs < 0n) continue;
    // Convert nanoseconds to milliseconds (integer)
    e['gen_ai.tool.call.duration'] = Number(durationNs / 1_000_000n);
  }
}

// Expand container span times so ENTRY/AGENT spans end at/after their last
// child STEP. The converter derives these spans from event log times; if the
// last event in a turn has an earlier time than earlier events, the generated
// ENTRY/AGENT span ends up with duration=0. We rewrite non-{llm.request,
// tool.call, tool.result} entries in each turn to the max time in that turn.
//
// Why we skip llm.request / tool.call / tool.result:
//   - llm.request  → used as LLM span startTime; bumping would change LLM duration
//   - tool.call    → used as TOOL span startTime; hook processor sets it to
//                    the llm.response time
//   - tool.result  → used as TOOL span endTime; hook processor writes real tool
//                    results with the tool's actual finish time
function expandContainerTimes(entries: AgentActivityEntry[]): void {
  const ms = (e: AgentActivityEntry): bigint => {
    const v = e.time_unix_nano;
    try { return typeof v === 'string' ? BigInt(v) : BigInt(0); } catch { return BigInt(0); }
  };

  const byTurn = new Map<string, AgentActivityEntry[]>();
  for (const e of entries) {
    const tid = (e['gen_ai.turn.id'] as string) || '';
    if (!tid) continue;
    const list = byTurn.get(tid) ?? [];
    list.push(e);
    byTurn.set(tid, list);
  }
  for (const list of byTurn.values()) {
    let max = BigInt(0);
    for (const e of list) {
      const t = ms(e);
      if (t > max) max = t;
    }
    for (const e of list) {
      // Keep these events at their post-enrich times:
      //   - llm.request  → used as LLM span startTime; bumping would change LLM duration
      //   - llm.response → used as LLM span endTime; hook processor sets it to the
      //                    actual PreToolUse/Stop timestamp for each step. Bumping to
      //                    turn max would overwrite step 1's time with step 2's end
      //                    time, causing STEP spans to overlap.
      //   - tool.call    → used as TOOL span startTime; hook processor sets it
      //   - tool.result  → used as TOOL span endTime; hook processor sets it
      //   - other        → user-boundary entry; enrichIdeTurn uses its time as
      //                    step-1 llm.request time; bumping it to turn max would set
      //                    request.time = response.time and collapse LLM duration to 0
      const name = e['event.name'] as string;
      if (name === 'llm.request' || name === 'llm.response' || name === 'tool.call' || name === 'tool.result' || name === 'other') continue;
      if (ms(e) < max) {
        e.time_unix_nano = max.toString();
      }
    }
  }
}
