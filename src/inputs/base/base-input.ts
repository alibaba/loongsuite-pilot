import { EventEmitter } from 'node:events';
import { WorkspacePolicy } from '../../core/workspace-policy.js';
import * as fs from 'node:fs/promises';
import type { AgentActivityEntry, InputState } from '../../types/index.js';
import { ClientType, CollectionMethod } from '../../types/index.js';
import { type BoundLogger, createLogger } from '../../utils/logger.js';
import { resolvePollIntervalMs, DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import type { StateStore } from '../../checkpoints/state-store.js';
import {
  InputRuntimeAccumulator,
} from './input-runtime-metrics.js';

export type OutputAdmission = (entries: AgentActivityEntry[]) => boolean | Promise<boolean>;

export interface InputOptions {
  stateStore: StateStore;
  pollIntervalMs?: number;
}

/**
 * Upper bound on per-path ownership warnings remembered for dedup. The set is
 * keyed by path and the condition is stable, so in practice it holds a handful
 * of entries; the cap only guards against unbounded growth if a writer keeps
 * recreating files under fresh names.
 */
const OWNERSHIP_WARN_CAP = 512;

/**
 * Abstract base for every input.
 * Subclass one of the specialised bases (IdeInput, SqliteInput, etc.)
 * rather than this directly, unless you need a fully custom lifecycle.
 */
export abstract class BaseInput extends EventEmitter {
  abstract readonly id: string;
  abstract readonly agentType: ClientType;
  abstract readonly collectionMethod: CollectionMethod;

  protected readonly logger: BoundLogger;
  protected readonly stateStore: StateStore;
  protected pollIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cyclePromise: Promise<void> | null = null;
  private collectionQueued = false;
  private releaseCheckpointWait: (() => void) | null = null;
  private releaseStartupWait: (() => void) | null = null;
  private _running = false;
  protected workspacePolicy = new WorkspacePolicy();

  setWorkspacePolicy(policy: WorkspacePolicy): void { this.workspacePolicy = policy; }

  /** Optional, read-only scheduling hint while output is blocked on quota. */
  setOutputAdmission?(fits: OutputAdmission): void;

  /** InputManager uses this for the Codex trace journal's durable acceptance. */
  private readonly pendingOutputs = new Set<Promise<void>>();
  holdCheckpointUntil(promise: Promise<void>, file?: string, cycleWait = promise): void {
    this.stateStore.holdSaveUntil(promise, file ? { root: this.id, file } : this.id);
    // A parked rollout releases the poll, never its durable checkpoint.
    this.pendingOutputs.add(cycleWait);
    void cycleWait.then(() => this.pendingOutputs.delete(cycleWait), () => this.pendingOutputs.delete(cycleWait));
  }
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private activeRuntimeAccumulator: InputRuntimeAccumulator | null = null;
  /** Paths already reported by diagnoseUnreadablePath (dedup across cycles). */
  private readonly ownershipWarned = new Set<string>();

  constructor(opts: InputOptions) {
    super();
    this.stateStore = opts.stateStore;
    this.pollIntervalMs = resolvePollIntervalMs(opts.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    this.logger = createLogger(this.constructor.name);
  }

  get running(): boolean {
    return this._running;
  }

  get checkpointFailed(): boolean { return this.stateStore.hasSaveFailure(this.id); }

  start(): Promise<void> {
    // A restart must not create resources before the preceding stop has drained them.
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    if (this.startPromise) return this.startPromise;
    if (this._running) return Promise.resolve();
    this._running = true;
    this.startPromise = this.startOnce().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    this.logger.info('starting');
    try {
      await this.onStart();
      if (!this._running) return;
      const outputWait = new Promise<void>(resolve => { this.releaseStartupWait = resolve; });
      const firstCycle = this.runCycle();
      // Watchers may already have started a cycle during onStart. Readiness
      // must not wait for its checkpoint, but cyclePromise still owns it.
      if (this.releaseCheckpointWait) this.releaseStartupWait?.();
      await Promise.race([firstCycle, outputWait]);
      if (!this._running) return;
      this.timer = setInterval(() => this.onPoll(), this.pollIntervalMs);
    } catch (error) {
      this._running = false;
      // A concurrent stop owns cleanup after this startup settles.
      if (!this.stopPromise) await this.onStop();
      throw error;
    } finally {
      this.releaseStartupWait = null;
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (!this._running && !this.startPromise) return Promise.resolve();
    this._running = false;
    this.collectionQueued = false;
    if (this.stateStore.waitingForOutput) this.releaseCheckpointWait?.();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopPromise = this.stopOnce().finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    // onStart may still install a watcher after an await. Drain it before onStop.
    await this.startPromise?.catch(() => undefined);
    await this.cyclePromise;
    await this.onStop();
    this.logger.info('stopped');
  }

  /** Override to implement collection logic; return agent activity entries. */
  protected abstract collect(): Promise<AgentActivityEntry[]>;

  getAgentVersion?(): string;

  /** Optional hook called once on start. */
  protected async onStart(): Promise<void> {}
  /** Optional hook called once on stop. */
  protected async onStop(): Promise<void> {}

  protected onPoll(): void {
    void this.runCycle();
  }
  /** Commit source progress only after the batch has entered the shared output queue. */
  protected onEntriesQueued(): void | Promise<void> {}

  /** Request a serialized collection cycle, optionally retaining one wake-up while busy. */
  protected requestCollection(queueIfBusy = false): void {
    if (!this._running) return;
    if (queueIfBusy && this.cyclePromise) {
      this.collectionQueued = true;
      return;
    }
    void this.runCycle();
  }

  private runCycle(): Promise<void> {
    if (this.cyclePromise) return this.cyclePromise;
    // A terminal output failure freezes the shared cursor until restart. Do
    // not keep reading into a queue whose checkpoint can no longer progress.
    if (this.checkpointFailed) return Promise.resolve();
    this.cyclePromise = this.runCycleOnce().finally(() => {
      this.cyclePromise = null;
      if (this.collectionQueued) {
        this.collectionQueued = false;
        this.requestCollection();
      }
    });
    return this.cyclePromise;
  }

  /** Give streaming producers the same interruptible wait as the end of a poll. */
  protected waitForPendingOutputs(): Promise<void | void[]> {
    return Promise.race([
      Promise.all([...this.pendingOutputs]),
      new Promise<void>(resolve => {
        this.releaseCheckpointWait = resolve;
        this.releaseStartupWait?.();
        if (!this._running) resolve();
      }),
    ]);
  }

  private async runCycleOnce(): Promise<void> {
    const runtime = new InputRuntimeAccumulator();
    this.activeRuntimeAccumulator = runtime;
    const collectStartedAt = runtime.now();
    try {
      const entries = this.workspacePolicy.filter(await this.collect(), this.agentType);
      if (entries.length > 0) {
        this.emit('entries', entries);
        await this.onEntriesQueued();
        this.logger.debug('cycle produced entries', { count: entries.length });
      }
      if (this.pendingOutputs.size) await this.waitForPendingOutputs();
      // A shared checkpoint may wait for another input's HTTP recovery. Stop
      // must still drain our collect/onStop without waiting for that network;
      // StateStore retains the save and its output holds until actual ACK.
      await Promise.race([
        this.stateStore.save(),
        new Promise<void>(resolve => {
          this.releaseCheckpointWait = resolve;
          this.releaseStartupWait?.();
          if (!this._running && this.stateStore.waitingForOutput) resolve();
        }),
      ]);
    } catch (err) {
      this.logger.error('collection cycle failed', { error: String(err) });
      this.emit('collect-error', err);
    } finally {
      this.releaseCheckpointWait = null;
      const collectDurationMs = runtime.now() - collectStartedAt;
      this.activeRuntimeAccumulator = null;
      this.emit('input-runtime-delta', runtime.finish(collectDurationMs));
      const enrichment = runtime.finishEnrichment();
      if (enrichment && (enrichment.rawReadCalls || enrichment.readDurationMs || enrichment.rawInRecords)) {
        this.emit('input-runtime-delta', enrichment);
      }
    }
  }

  protected getState(): InputState {
    return this.stateStore.get(this.id);
  }

  protected setState(state: Partial<InputState>): void {
    this.stateStore.update(this.id, state);
  }

  /** Startup reads precede the first collect cycle and carry no consumed rows. */
  protected async measureBaseline<T>(read: (runtime: InputRuntimeAccumulator) => Promise<T>): Promise<T> {
    const runtime = new InputRuntimeAccumulator();
    const start = runtime.now();
    try { return await read(runtime); }
    finally { this.emit('input-runtime-delta', runtime.finish(runtime.now() - start)); }
  }

  /** Current collect cycle's scalar-only observer. */
  protected getInputRuntimeAccumulator(): InputRuntimeAccumulator | null {
    return this.activeRuntimeAccumulator;
  }

  /** Whether an error is a permission failure (EACCES/EPERM) on a path. */
  protected isUnreadableError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EACCES' || code === 'EPERM';
  }

  /**
   * Diagnose an EACCES/EPERM on an input path by comparing the path's owner uid
   * with this daemon's own uid, and warn at most once per path.
   *
   * The ownership invariant behind this: the in-process plugin writes its event
   * files 0600 inside whatever process loaded it, so every process loading the
   * plugin must run as the same uid as this daemon — otherwise the daemon can
   * neither list the session directory nor read the files. A mismatch means a
   * second, differently-privileged process (in practice: a root helper or a
   * second gateway that never dropped privileges) loaded the plugin. Nothing
   * this daemon does after the fact fixes that; the remediation is dropping the
   * offending process's privileges, and the warning says exactly that.
   *
   * Lives on BaseInput (not just BaseSessionInput) because inputs that override
   * collect() with their own fs.open (dsh-log, qoder-work-*) need the same
   * contain-and-diagnose behaviour instead of aborting the whole cycle.
   */
  protected async diagnoseUnreadablePath(
    targetPath: string,
    kind: 'event file' | 'session directory',
  ): Promise<void> {
    const warnKey = `${kind}:${targetPath}`;
    if (this.ownershipWarned.has(warnKey)) return;
    if (this.ownershipWarned.size >= OWNERSHIP_WARN_CAP) {
      // Evict the single oldest entry (Set iterates in insertion order) rather
      // than clearing the whole set: clear() would let every still-unreadable
      // path be re-warned on the next cycle, the exact log/SLS-cardinality
      // explosion the cap exists to prevent.
      const oldest = this.ownershipWarned.values().next();
      if (!oldest.done) this.ownershipWarned.delete(oldest.value);
    }
    this.ownershipWarned.add(warnKey);

    let ownerUid: number | undefined;
    try {
      ownerUid = (await fs.stat(targetPath)).uid;
    } catch {
      // Path vanished between the failed read and this stat; warn without the
      // owner detail rather than not at all.
    }
    const daemonUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const meta = { path: targetPath, kind, ownerUid, daemonUid };

    if (daemonUid === undefined) {
      this.logger.warn(
        `ownership-mismatch: cannot read ${kind} (EACCES); this platform exposes no ` +
          'process uid, so ensure the process writing agent events runs as the same user as this daemon',
        meta,
      );
      return;
    }
    if (ownerUid !== undefined && ownerUid !== daemonUid) {
      this.logger.warn(
        `ownership-mismatch: cannot read ${kind} (EACCES): owned by uid ${ownerUid}, but this ` +
          `daemon runs as uid ${daemonUid}. A process running as a different uid loaded the pilot ` +
          'plugin and writes event files this daemon cannot read. Fix: run every process that loads ' +
          `the plugin as uid ${daemonUid} (drop the privileges of the uid-${ownerUid} process, ` +
          'e.g. via su or runAsUser)',
        meta,
      );
      return;
    }
    this.logger.warn(
      `ownership-mismatch: cannot read ${kind} (EACCES) despite matching uid ${daemonUid}; ` +
        'check the surrounding directory permissions or security modules (SELinux/AppArmor/ACLs)',
      meta,
    );
  }
}
