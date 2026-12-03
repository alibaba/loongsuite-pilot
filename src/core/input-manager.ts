import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { ClientType } from '../types/index.js';
import { WorkspacePolicy } from './workspace-policy.js';
import type {
  AgentActivityEntry,
  AgentDetectionEntry,
  AgentsConfig,
  MaskConfig,
} from '../types/index.js';
import type { BaseInput } from '../inputs/base/base-input.js';
import type { InputRuntimeDelta } from '../inputs/base/input-runtime-metrics.js';
import type { BaseFlusher, BatchDelivery } from '../flushers/base-flusher.js';
import type { AlarmManager } from '../metrics/alarm-manager.js';
import { createLogger } from '../utils/logger.js';
import { formatTime } from '../utils/time-utils.js';
import { applyAgentContentPolicy } from '../normalization/agent-content-policy.js';
import { enrichCanonicalEntriesWithGit } from '../normalization/enrich-git-context.js';
import { maskAgentActivityEntry } from '../mask/entry-masker.js';
import { loadMaskPlan } from '../mask/rule-loader.js';
import type { MaskPlan } from '../mask/types.js';
import { UPSTREAM_CORRELATION_HASH_FIELD, type TraceLinker } from './upstream-link/trace-linker.js';
import type { MultimodalProcessor } from '../multimodal/processor.js';
import { TurnBoundaryProcessor } from '../normalization/turn-boundary-processor.js';
import { resolveAgentSystem } from '../normalization/agent-system-map.js';
import { applyInvocationIdentity } from '../normalization/invocation-identity.js';
import { expandAgentInputEvents } from '../normalization/agent-input-dual-write.js';
import type { InterceptResultLinker } from './intercept-result-linker.js';

const logger = createLogger('InputManager');

interface MiniMaxDelivery {
  ids: string[];
  fingerprint: string;
  accept: BatchDelivery;
  accepted: boolean;
}

function batchFingerprint(entries: readonly AgentActivityEntry[]): string {
  // Re-reading a native record gives it a new collector observation time.
  // Include the entire prepared payload and ignore only that top-level stamp.
  const payloads = entries.map(({ observed_time_unix_nano: _observedAt, ...payload }) => payload);
  return createHash('sha256').update(JSON.stringify(payloads)).digest('hex');
}

export interface InputCounter {
  enrichment?: InputRuntimeDelta;
  /** Fixed, bounded source classification for this Input. */
  sourceKind: 'primary';
  /** Actual primary-source file read calls, including repeated scans. */
  rawReadCalls: number;
  /** Actual bytes returned by primary-source reads, including repeats. */
  rawReadBytes: number;
  /** Complete source records presented to parsing/transformation. */
  rawInRecords: number;
  /** Checkpointed source bytes before parsing/transformation. */
  rawInBytes: number;
  /** Largest temporary source-read buffer observed in the current report window. */
  rawInMaxBatchBytes: number;
  /** Largest committed complete record observed in the current report window. */
  rawInMaxRecordBytes: number;
  /** Largest source-size minus committed-offset value in the current window. */
  rawBacklogBytesMax: number;
  parseSuccessRecords: number;
  parseFailedRecords: number;
  /** Cumulative monotonic-clock read wall time. */
  readDurationMs: number;
  /** Cumulative non-read collect wall time; not pure CPU time. */
  processDurationMs: number;
  inEvents: number;
  inBytes: number;
  outEvents: number;
  outFailed: number;
  lastPollTime: string;
  startTime: string;
  /** How this input collects (CollectionMethod) — never an agent name. */
  type: string;
  /**
   * The agent this input collects for, straight from the input itself. Reporting
   * rolls ingress up by agent, and this is the only source that is right for
   * every input, mapped or not.
   */
  agentType: string;
  lastActiveTime: number;
}

/**
 * Manages input lifecycles and routes produced entries to flushers.
 *
 * Responsibilities:
 *   1. Register / start / stop inputs
 *   2. Listen for 'entries' events from each input
 *   3. Enrich entries with user.id
 *   4. Fill missing root-turn lifecycle boundaries
 *   5. Forward to flusher(s) for output
 */
export class InputManager extends EventEmitter {
  private readonly inputs: Map<string, BaseInput> = new Map();
  private readonly counters: Map<string, InputCounter> = new Map();
  private readonly entryQueues: Map<string, Promise<void>> = new Map();
  private readonly entryAbortControllers = new Map<string, AbortController>();
  private readonly minimaxDeliveries = new Map<string, MiniMaxDelivery[]>();
  private flusher: BaseFlusher | null = null;
  private alarmManager: AlarmManager | null = null;
  private userId: string = '';
  private configuredUserId: string = '';
  private maskConfig: MaskConfig = {
    mode: 'none',
    types: [],
    replacementMode: 'placeholder',
  };
  private maskPlan: MaskPlan = {
    rules: [],
    piiTypes: new Set(),
    replacementMode: 'placeholder',
  };
  private traceLinker: TraceLinker | null = null;
  private interceptResultLinker: InterceptResultLinker | null = null;
  private multimodalProcessor: MultimodalProcessor | null = null;
  private readonly turnBoundaryProcessor = new TurnBoundaryProcessor();

  private workspacePolicy = new WorkspacePolicy();

  setWorkspacePolicy(policy: WorkspacePolicy): void {
    this.workspacePolicy = policy;
    for (const input of this.inputs.values()) input.setWorkspacePolicy(policy);
  }

  setFlusher(flusher: BaseFlusher): void {
    if (this.flusher !== flusher) this.minimaxDeliveries.clear();
    this.flusher = flusher;
  }

  setAlarmManager(alarmManager: AlarmManager): void {
    this.alarmManager = alarmManager;
  }

  setUserId(userId: string): void {
    this.userId = userId;
  }

  setConfiguredUserId(userId: string): void {
    this.configuredUserId = userId;
  }

  private agentsConfig: AgentsConfig = {};

  setAgentsConfig(config: AgentsConfig): void {
    this.agentsConfig = config;
  }

  setMaskConfig(config: MaskConfig): void {
    this.maskConfig = config;
    this.maskPlan = loadMaskPlan(config);
  }

  setTraceLinker(linker: TraceLinker): void {
    this.traceLinker = linker;
  }

  /** Native delegation needs the final upstream context before a parent turn
   * finishes. Reuse the same claims/cache as ordinary output processing. */
  async stampTraceContext(entries: AgentActivityEntry[]): Promise<void> {
    // Collection may be retried before its first output is accepted. A miss
    // here must not seal the normal publication-time correlation window.
    await this.traceLinker?.stamp(entries, { cacheMisses: false });
  }

  setInterceptResultLinker(linker: InterceptResultLinker): void {
    this.interceptResultLinker = linker;
  }

  /** Process-scoped; reject replacing a different live instance. */
  setMultimodalProcessor(processor: MultimodalProcessor): void {
    if (this.multimodalProcessor && this.multimodalProcessor !== processor) {
      logger.warn('multimodal processor already set; ignoring replacement');
      return;
    }
    this.multimodalProcessor = processor;
  }

  registerInput(input: BaseInput): void {
    if (this.inputs.has(input.id)) {
      logger.warn('input already registered', { id: input.id });
      return;
    }
    input.setWorkspacePolicy(this.workspacePolicy);
    this.inputs.set(input.id, input);
    const isAntigravity = resolveAgentSystem(input.agentType) === 'antigravity';
    if (input.agentType === ClientType.CodexCliHook || input.agentType === ClientType.Hermes ||
        input.agentType === ClientType.MiniMaxCode || isAntigravity || input.id === 'qwen-work-cn-collaboration') {
      this.entryAbortControllers.set(input.id, new AbortController());
    }
    this.counters.set(input.id, {
      sourceKind: 'primary',
      rawReadCalls: 0,
      rawReadBytes: 0,
      rawInRecords: 0,
      rawInBytes: 0,
      rawInMaxBatchBytes: 0,
      rawInMaxRecordBytes: 0,
      rawBacklogBytesMax: 0,
      parseSuccessRecords: 0,
      parseFailedRecords: 0,
      readDurationMs: 0,
      processDurationMs: 0,
      inEvents: 0,
      inBytes: 0,
      outEvents: 0,
      outFailed: 0,
      lastPollTime: '',
      startTime: '',
      type: input.collectionMethod,
      agentType: input.agentType,
      lastActiveTime: 0,
    });
    input.on('input-runtime-delta', (delta: InputRuntimeDelta) => {
      this.handleInputRuntimeDelta(input.id, delta);
    });
    input.on('entries', (entries: AgentActivityEntry[]) => {
      // Streaming inputs can emit again inside a collect that was already in
      // flight when an earlier output failed. Keep the cursor frozen for recovery.
      if (input.checkpointFailed) return;
      const previous = this.entryQueues.get(input.id) ?? Promise.resolve();
      const handling = previous
        .catch(() => undefined)
        .then(() => this.handleEntries(input.id, entries));
      if (input.id === 'qwen-work-cn-collaboration' || input.agentType === ClientType.MiniMaxCode) {
        const controller = this.entryAbortControllers.get(input.id);
        const retained = handling.catch(error => {
          if (!controller?.signal.aborted) throw error;
          (input as BaseInput & { restoreAbortedDelivery(): void }).restoreAbortedDelivery();
        });
        input.holdCheckpointUntil(retained);
      } else if (input.agentType === ClientType.CodexCliHook || input.agentType === ClientType.Hermes ||
        (isAntigravity && this.flusher?.hasDurableTraceJournal(input.agentType))) {
        input.holdCheckpointUntil(handling);
      }
      const next = handling.catch(err => {
        logger.error('entry handling failed', { inputId: input.id, error: String(err) });
      });
      this.entryQueues.set(input.id, next);
      void next.finally(() => {
        if (this.entryQueues.get(input.id) === next) this.entryQueues.delete(input.id);
      });
    });
    logger.info('input registered', { id: input.id });
  }

  private handleInputRuntimeDelta(inputId: string, delta: InputRuntimeDelta): void {
    const primary = this.counters.get(inputId);
    if (!primary) return;
    if (delta.sourceKind === 'enrichment' && !primary.enrichment) {
      primary.enrichment = { ...delta };
      return;
    }
    const counter = delta.sourceKind === 'enrichment' ? primary.enrichment! : primary;

    const count = (value: number): number => Number.isFinite(value)
      ? Math.max(0, Math.trunc(value))
      : 0;
    const duration = (value: number): number => Number.isFinite(value)
      ? Math.max(0, value)
      : 0;

    counter.rawReadCalls += count(delta.rawReadCalls);
    counter.rawReadBytes += count(delta.rawReadBytes);
    counter.rawInRecords += count(delta.rawInRecords);
    counter.rawInBytes += count(delta.rawInBytes);
    counter.rawInMaxBatchBytes = Math.max(
      counter.rawInMaxBatchBytes,
      count(delta.rawInMaxBatchBytes),
    );
    counter.rawInMaxRecordBytes = Math.max(
      counter.rawInMaxRecordBytes,
      count(delta.rawInMaxRecordBytes),
    );
    counter.rawBacklogBytesMax = Math.max(
      counter.rawBacklogBytesMax,
      count(delta.rawBacklogBytesMax),
    );
    counter.parseSuccessRecords += count(delta.parseSuccessRecords);
    counter.parseFailedRecords += count(delta.parseFailedRecords);
    counter.readDurationMs += duration(delta.readDurationMs);
    counter.processDurationMs += duration(delta.processDurationMs);
  }

  async startInput(id: string): Promise<void> {
    const input = this.inputs.get(id);
    if (!input) {
      logger.warn('cannot start unknown input', { id });
      return;
    }
    if (this.entryAbortControllers.get(id)?.signal.aborted) {
      this.entryAbortControllers.set(id, new AbortController());
    }
    await input.start();
    logger.info('input started', { id });
  }

  async stopInput(id: string): Promise<void> {
    const input = this.inputs.get(id);
    if (!input) return;
    this.entryAbortControllers.get(id)?.abort();
    await input.stop();
    await this.drainInputQueue(id);
    logger.info('input stopped', { id });
  }

  /** Recovery must first drain the actual Hermes source and output queue. */
  async confirmHermesSourceDrained(sourceToken: string): Promise<boolean> {
    const input = this.inputs.get('hermes-agent-log') as (BaseInput & {
      confirmSourceDrained?: (token: string) => Promise<boolean>;
    }) | undefined;
    return input?.confirmSourceDrained ? input.confirmSourceDrained(sourceToken) : false;
  }

  /** Called before discovery drains starts that may themselves await output. */
  cancelPendingOutputs(): void {
    for (const controller of this.entryAbortControllers.values()) controller.abort();
  }

  async stopAll(): Promise<void> {
    this.cancelPendingOutputs();
    for (const [id, input] of this.inputs) {
      if (input.running) {
        await input.stop();
      }
    }
    await this.drainAllEntryQueues();
    this.minimaxDeliveries.clear();
    if (this.multimodalProcessor) {
      try {
        await this.multimodalProcessor.shutdown();
      } catch (err) {
        logger.warn('multimodal processor shutdown failed', { error: String(err) });
      }
      this.multimodalProcessor = null;
    }
  }

  private async drainInputQueue(id: string): Promise<void> {
    while (true) {
      const queue = this.entryQueues.get(id);
      if (!queue) return;
      await queue;
      if (this.entryQueues.get(id) === queue) {
        this.entryQueues.delete(id);
        return;
      }
    }
  }

  private async drainAllEntryQueues(): Promise<void> {
    while (this.entryQueues.size > 0) {
      await Promise.all([...this.entryQueues.keys()].map(id => this.drainInputQueue(id)));
    }
  }

  getInput(id: string): BaseInput | undefined {
    return this.inputs.get(id);
  }

  getInputCounters(): Map<string, InputCounter> {
    return this.counters;
  }

  /**
   * Snapshot cumulative counters and atomically open the next max-value window.
   * JavaScript execution is single-threaded here, so cloning and reset cannot be
   * interleaved with an emitted runtime delta.
   */
  takeInputCounterSnapshot(): Map<string, InputCounter> {
    const snapshot = new Map<string, InputCounter>();
    for (const [id, counter] of this.counters) {
      snapshot.set(id, { ...counter, ...(counter.enrichment && { enrichment: { ...counter.enrichment } }) });
      if (counter.enrichment) {
        counter.enrichment.rawInMaxBatchBytes = 0;
        counter.enrichment.rawInMaxRecordBytes = 0;
        counter.enrichment.rawBacklogBytesMax = 0;
      }
      counter.rawInMaxBatchBytes = 0;
      counter.rawInMaxRecordBytes = 0;
      counter.rawBacklogBytesMax = 0;
    }
    return snapshot;
  }

  getActiveInputIds(): string[] {
    return Array.from(this.inputs.entries())
      .filter(([, input]) => input.running)
      .map(([id]) => id);
  }

  getInputIdleMinutes(id: string): number {
    const counter = this.counters.get(id);
    if (!counter || counter.lastActiveTime === 0) return -1;
    return Math.floor((Date.now() - counter.lastActiveTime) / 60_000);
  }

  /**
   * Build a AgentDetectionEntry for use with AgentDiscoveryService.
   */
  buildDetectionEntry(
    input: BaseInput,
    opts: {
      watchPaths: string[];
      isAvailable: () => Promise<boolean>;
      enabled: () => boolean;
      pollIntervalMs?: number;
      unavailableThreshold?: number;
    },
  ): AgentDetectionEntry {
    return {
      id: input.id,
      type: input.collectionMethod,
      watchPaths: opts.watchPaths,
      isAvailable: opts.isAvailable,
      enabled: opts.enabled,
      start: () => this.startInput(input.id),
      stop: () => this.stopInput(input.id),
      pollIntervalMs: opts.pollIntervalMs ?? 300_000,
      ...(opts.unavailableThreshold != null ? { unavailableThreshold: opts.unavailableThreshold } : {}),
    };
  }

  private async handleEntries(
    inputId: string,
    entries: AgentActivityEntry[],
  ): Promise<void> {
    entries = this.workspacePolicy.filter(entries, this.inputs.get(inputId)?.agentType);
    if (entries.length === 0) return;

    // Join while entries still carry the agent-native session id.
    if (this.interceptResultLinker) {
      try {
        // Only collection waits for the worker FIFO barrier; hook HTTP never waits for this thread.
        await this.interceptResultLinker.sync(entries).catch(error => {
          logger.warn('interceptor verdict sync failed; using available cache', { inputId, error: String(error) });
        });
        this.interceptResultLinker.enrich(entries);
      } catch (err) {
        logger.warn('interceptor result linking failed (skipped)', {
          inputId,
          error: String(err),
        });
      }
    }

    try {
      await enrichCanonicalEntriesWithGit(entries as Record<string, unknown>[]);
    } catch (err) {
      logger.warn('git context enrichment failed (skipped)', {
        inputId,
        error: String(err),
      });
    }

    const counter = this.counters.get(inputId);
    if (counter) {
      counter.inEvents += entries.length;
      for (const entry of entries) {
        const b = Buffer.byteLength(JSON.stringify(entry));
        counter.inBytes += b;
      }
      counter.lastPollTime = formatTime(new Date());
      counter.lastActiveTime = Date.now();
      if (!counter.startTime) counter.startTime = formatTime(new Date());
    }

    // Upstream trace linking: stamp trace_id / parent_span_id from correlation
    // store while entries still carry their agent-native session id. Invocation
    // identity is customer-facing and may replace gen_ai.session.id, but the
    // correlation files are keyed by the native id. Fully fail-open.
    if (this.traceLinker) {
      try {
        await this.traceLinker.stamp(entries);
      } catch (err) {
        logger.warn('trace linker stamp failed (skipped)', { inputId, error: String(err) });
      }
    }

    // The TRAE hash is source-side correlation metadata, even when the
    // current collector has upstream linking turned off.
    if (inputId === 'trae-cn-log') {
      for (const entry of entries) delete entry[UPSTREAM_CORRELATION_HASH_FIELD];
    }
    this.applyIdentity(entries);

    // Fill-only lifecycle enrichment. It never changes record order/count or
    // existing boundary markers, and must not block the normal output path.
    try {
      this.turnBoundaryProcessor.enrich(entries);
    } catch (err) {
      logger.warn('turn boundary enrichment failed (skipped)', {
        inputId,
        error: String(err),
      });
    }

    const expandedEntries = expandAgentInputEvents(this.applyPolicyAndMask(entries));
    let outputBatchBytes = 0;
    // Reuse the existing serialization; only retain its numeric results.
    const logicalBytes = expandedEntries.map(entry => {
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      outputBatchBytes += bytes;
      return bytes;
    });

    logger.info('dispatching entries', { inputId, count: expandedEntries.length });
    await this.dispatchEntries(inputId, expandedEntries, outputBatchBytes, logicalBytes);
  }

  /**
   * Flush entries that did not come from an Input. Reuses git enrichment,
   * invocation identity, content policy, and mask, then the same flusher.
   */
  async flushPreparedEntries(entries: AgentActivityEntry[], signal?: AbortSignal): Promise<void> {
    // Apply privacy policy before invocation identity replaces native session/agent keys.
    entries = this.workspacePolicy.filter(entries);
    if (entries.length === 0) return;
    signal?.throwIfAborted();
    const inputId = 'interceptor';
    try {
      await enrichCanonicalEntriesWithGit(entries as Record<string, unknown>[]);
    } catch (err) {
      logger.warn('git context enrichment failed (skipped)', {
        inputId,
        error: String(err),
      });
    }

    signal?.throwIfAborted();
    this.applyIdentity(entries);
    const prepared = this.applyPolicyAndMask(entries);
    let outputBatchBytes = 0;
    const logicalBytes = prepared.map(entry => {
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      outputBatchBytes += bytes;
      return bytes;
    });
    logger.info('dispatching entries', { inputId, count: prepared.length });
    await this.dispatchEntries(inputId, prepared, outputBatchBytes, logicalBytes, signal);
  }

  private applyIdentity(entries: AgentActivityEntry[]): void {
    for (const entry of entries) {
      applyInvocationIdentity(entry, this.configuredUserId, this.userId);
    }
  }

  /** Recheck retained output against current workspace and mask rules without rewriting its identity. */
  prepareRestoredEntries(entries: AgentActivityEntry[]): AgentActivityEntry[] {
    const allowed = this.workspacePolicy.filter(entries);
    return this.applyPolicyAndMask(!this.workspacePolicy.enabled ? allowed : allowed.filter(entry =>
      resolveAgentSystem(entry['gen_ai.agent.type']) !== 'antigravity' ||
      (Array.isArray(entry.workspace_roots) && entry.workspace_roots.length > 0 &&
        entry.workspace_roots.every(root => typeof root === 'string' && root.length > 0)),
    ));
  }

  private applyPolicyAndMask(entries: AgentActivityEntry[]): AgentActivityEntry[] {
    const policyAppliedEntries = entries.map(entry =>
      applyAgentContentPolicy(entry, this.agentsConfig),
    );
    if (this.maskPlan.rules.length === 0 && this.maskPlan.piiTypes.size === 0) {
      return policyAppliedEntries;
    }
    return policyAppliedEntries.map(entry =>
      maskAgentActivityEntry(entry, this.maskConfig, this.maskPlan),
    );
  }

  markInputStarted(id: string): void {
    const counter = this.counters.get(id);
    if (counter && !counter.startTime) {
      counter.startTime = formatTime(new Date());
    }
  }

  private minimaxDelivery(
    flusher: BaseFlusher, inputId: string, entries: AgentActivityEntry[], logicalBytes?: readonly number[],
  ): BatchDelivery {
    const incoming = new Map(entries.map(entry => [entry['event.id'], entry]));
    const pending = (this.minimaxDeliveries.get(inputId) ?? []).filter(batch => {
      const replayed = batch.ids.map(id => incoming.get(id));
      // Retry receipts refer to the already prepared payload. Reapply current
      // policy if privacy filtering or masking changed it after the pause.
      return replayed.every(entry => entry !== undefined) && batch.fingerprint === batchFingerprint(replayed);
    });
    // A resumed cycle can contain newer turns as well as the interrupted
    // batch. Keep receipts for the replayed entries and enqueue only new ones.
    for (const batch of pending) for (const id of batch.ids) incoming.delete(id);
    const indices = entries.flatMap((entry, i) => incoming.has(entry['event.id']) ? [i] : []);
    if (indices.length) {
      const remaining = indices.map(i => entries[i]);
      pending.push({
        ids: remaining.map(entry => entry['event.id']),
        fingerprint: batchFingerprint(remaining),
        accept: flusher.createBatchDelivery(remaining, logicalBytes && indices.map(i => logicalBytes[i]),
          undefined, { requireAcceptance: true }),
        accepted: false,
      });
    }
    this.minimaxDeliveries.set(inputId, pending);
    return async signal => {
      for (const batch of pending) {
        if (batch.accepted) continue;
        signal?.throwIfAborted();
        await batch.accept(signal);
        batch.accepted = true;
      }
      this.minimaxDeliveries.delete(inputId);
    };
  }

  private async dispatchEntries(inputId: string, entries: AgentActivityEntry[], batchBytes: number, logicalBytes?: readonly number[], signalOverride?: AbortSignal): Promise<void> {
    const requireAcceptance = this.inputs.get(inputId)?.agentType === ClientType.MiniMaxCode;
    const requireDelivery = inputId === 'qwen-work-cn-collaboration' || requireAcceptance;
    if (!this.flusher) {
      logger.warn('no flusher set, dropping entries', { count: entries.length });
      this.alarmManager?.record(
        'DISPATCH_DROP_ALARM', '3',
        `dropped ${entries.length} entries from ${inputId}: no flusher`,
        { input_name: inputId },
      );
      if (inputId === 'qwen-work-cn-collaboration') throw new Error('no flusher for collaboration input');
      if (requireDelivery) throw new Error(`no flusher for ${inputId}`);
      return;
    }

    const counter = this.counters.get(inputId);
    const signal = signalOverride ?? this.entryAbortControllers.get(inputId)?.signal;
    try {
      const deliver = requireAcceptance
        ? this.minimaxDelivery(this.flusher, inputId, entries, logicalBytes)
        : this.flusher.createBatchDelivery(entries, logicalBytes, signal);
      let quotaAlarmed = false;
      let deliveryRetryMs = 1000;
      while (true) {
        try {
          await deliver(signal);
          break;
        } catch (error) {
          if (requireDelivery && !signal?.aborted) {
            // Keep the source checkpoint behind this same fan-out delivery.
            // Its already-accepted destinations are not sent the batch again.
            await delay(deliveryRetryMs, undefined, signal ? { signal } : undefined);
            deliveryRetryMs = Math.min(deliveryRetryMs * 2, 30_000);
            continue;
          }
          const quota = (error as Error & { cause?: Error }).cause?.name === 'CodexTurnJournalCapacityError';
          if (!quota || signal?.aborted) throw error;
          if (!quotaAlarmed) {
            this.alarmManager?.record('FLUSH_QUOTA_ALARM', '3',
              `Trace journal capacity exhausted for ${inputId}; retrying without advancing its checkpoint`, { input_name: inputId });
            quotaAlarmed = true;
          }
          await delay(1000, undefined, signal ? { signal } : undefined);
        }
      }
      if (counter) counter.outEvents += entries.length;
      this.emit('flushed', { count: entries.length, bytes: batchBytes });
    } catch (err) {
      if (counter) counter.outFailed += entries.length;
      if (signal?.aborted) throw err;
      logger.error('dispatch failed', { count: entries.length, error: String(err) });
      if (requireDelivery) throw err;
      if (['CodexTurnJournalError', 'CodexOutputDurabilityError'].includes((err as Error)?.name)) {
        const quota = (err as Error & { cause?: Error }).cause?.name === 'CodexTurnJournalCapacityError';
        this.alarmManager?.record(quota ? 'FLUSH_QUOTA_ALARM' : 'FLUSH_SEND_ALARM', '3',
          `Output durability blocked for ${inputId}; source checkpoint retained: ${String(err)}`,
          { input_name: inputId });
        throw err;
      }
    }
  }
}
