import { mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { StateStore } from '../../../checkpoints/state-store.js';
import { writeJsonFile } from '../../../utils/fs-utils.js';
import { createLogger } from '../../../utils/logger.js';
import type { FilePipelineOptions, Pipeline } from '../../types.js';
import { resolveMulticaDestination, type MulticaDestination, type MulticaSlsDefaults, type MulticaSlsFlusherConfig } from './destination.js';
import { sendMulticaRecords } from './sender.js';
import { errorKind, fetchBounded, readApiToken, SourceError } from './http.js';
import { MulticaActivationGate, type MulticaActivationResult, type MulticaCollectionMode } from './activation.js';
import { digest, envelope } from './records.js';
import { localPodIp, sourcePodLabels } from './pod-labels.js';
import { collectPprof } from './pprof.js';
import type { TaskMetadata } from '../../../normalization/task-attributes.js';
import { MulticaTasks, TaskSource } from './task-metadata.js';
import { collectApi, collectDaemonHealth, collectFileStat, collectLog, collectMetrics, type ApiSource } from './sources.js';
import { validateMulticaConfig, type CollectionResult, type MulticaInputConfig, type MulticaRecord, type SourceCheckpoint } from './types.js';

const logger = createLogger('MulticaPipeline');
type WorkspaceApi = Omit<ApiSource, 'workspace'>;
const issues: WorkspaceApi = {name: 'issues', path: '/api/issues', recordType: 'issue_snapshot', key: 'issues', pagination: 'offset'};
const agents: WorkspaceApi = {name: 'agents', path: '/api/agents', recordType: 'agent_snapshot', discover: true};
const activeTasks: WorkspaceApi = {name: 'active_tasks', path: '/api/agent-task-snapshot', recordType: 'task_snapshot'};
const taskHistory = (agent: string, includeUsage = true): WorkspaceApi => ({
  name: `tasks:${agent}`, path: `/api/agents/${encodeURIComponent(agent)}/tasks?include_usage=${includeUsage}`,
  recordType: 'task_snapshot', pagination: 'cursor',
});
const INITIAL_SNAPSHOT_MS = 1000;
const pendingFile = (name: string) => `${digest(name)}.json`;

interface PendingBatch { records: MulticaRecord[]; checkpoint?: SourceCheckpoint }
type MulticaPipelineOptions = Omit<FilePipelineOptions, 'config'> & {
  config: Omit<FilePipelineOptions['config'], 'flushers'> & { flushers?: MulticaSlsFlusherConfig[] };
  sls?: MulticaSlsDefaults;
  serviceNamePrefix?: string;
  collectionEnabled?: boolean;
  collectReferenceTaskTypes?: boolean;
  daemonProfile?: string;
};
export interface CollectionSummary {
  successfulSources: number;
  failedSources: number;
  collectionEnabled: boolean;
  collectionMode: MulticaCollectionMode;
  activationReason: string;
  detectionMisses: number;
  collectionStopped: boolean;
}

export class MulticaPipeline implements Pipeline {
  private readonly input: MulticaInputConfig;
  private readonly state: StateStore;
  private readonly spoolDir: string;
  private readonly destination: MulticaDestination;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private loaded = false;
  private inFlight?: Promise<CollectionSummary>;
  private background?: Promise<void>;
  private readonly activation: MulticaActivationGate;
  private lastActivation?: string;
  private readonly pendingProfiles = new Map<string, CollectionResult>();
  private initialSnapshot?: Promise<void>;
  private releaseInitialSnapshot?: () => void;
  private taskSource?: TaskSource;
  private taskMetadata = new Map<string, MulticaTasks>();
  private readonly pprofFailures = new Map<string, {count: number; retryAt: number}>();

  constructor(private readonly opts: MulticaPipelineOptions, defaultMode?: MulticaCollectionMode) {
    const input = opts.config.inputs[0] as MulticaInputConfig;
    this.input = {...input, PodIp: input.PodIp ?? (process.env.POD_IP || localPodIp()), Instance: opts.serviceNamePrefix?.trim() || input.Instance};
    if (this.input.Type !== 'input_multica') throw new Error('Expected input_multica');
    validateMulticaConfig(this.input);
    this.activation = new MulticaActivationGate(this.input, defaultMode);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(opts.config.configName)) throw new Error('Invalid configName');
    this.destination = resolveMulticaDestination(opts.config.flushers?.[0], opts.sls);
    const {Endpoint, Project, Logstore, isCname} = this.destination;
    const destinationParts = [Endpoint, Project, Logstore];
    if (opts.workspacePolicy?.repositoryEnabled) {
      // Platform metrics, health and API snapshots are independent of Git.
      // Do not read unscoped files, capture profiles or replay their batches.
      delete this.input.LogFiles;
      delete this.input.StatFiles;
      delete this.input.PprofBaseUrl;
      destinationParts.push('platform-only');
    }
    // Preserve the existing checkpoint key for the project-prefixed route.
    if (isCname === true) destinationParts.push('cname');
    const destinationId = digest(JSON.stringify(destinationParts));
    // A configuration change must not replay another destination's pending data
    // or reuse its log offsets. Legacy unscoped state is deliberately not adopted.
    const stateName = `${opts.config.configName}.${destinationId}.multica`;
    this.state = new StateStore(path.join(opts.stateDir, `${stateName}.json`));
    this.spoolDir = path.join(opts.stateDir, `${stateName}-pending`);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    if (this.input.ApiBase || this.opts.daemonProfile) {
      // Only lookups wait for the first poll. Share one deadline across all
      // replayed turns so a slow API or SLS ACK cannot stall startup indefinitely.
      this.initialSnapshot = new Promise<void>(resolve => {
        const timer = setTimeout(() => this.releaseInitialSnapshot?.(), INITIAL_SNAPSHOT_MS);
        this.releaseInitialSnapshot = () => {
          clearTimeout(timer);
          this.initialSnapshot = undefined;
          this.releaseInitialSnapshot = undefined;
          resolve();
        };
      });
    }
    this.schedule(0);
  }

  private schedule(delayMs = (this.input.IntervalSeconds ?? 30) * 1000): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.background = this.collectOnce().then(() => {}, error => {
        logger.error('Multica collection cycle failed', {configName: this.opts.config.configName, error_kind: errorKind(error)});
      }).finally(() => {
        this.releaseInitialSnapshot?.();
        this.background = undefined;
        this.schedule();
      });
    }, delayMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.releaseInitialSnapshot?.();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await (this.background ?? this.inFlight);
    this.taskSource = undefined;
    this.taskMetadata.clear();
  }

  private selectTaskSource(base: string, token: string): void {
    if (this.taskSource?.matches(base, token)) return;
    this.taskMetadata.clear();
    this.taskSource = new TaskSource(base, token);
  }

  resolveTask(workspace: string, id: string, needName = true): Promise<TaskMetadata | undefined> | undefined {
    if (this.initialSnapshot) {
      return this.initialSnapshot.then(() => this.running ? this.resolveTask(workspace, id, needName) : undefined);
    }
    const snapshot = this.taskMetadata.get(workspace);
    if (!snapshot) return undefined;
    return snapshot.resolve(id, needName).then(task => {
      // The lookup can outlive its poll, credentials or the activation gate.
      const current = this.taskMetadata.get(workspace);
      if (current === snapshot) return snapshot.source.active ? task : undefined;
      return current?.source === snapshot.source ? current.cached(id, false) : undefined;
    });
  }

  cachedTask(workspace: string, id: string, needName: boolean): TaskMetadata | undefined {
    return this.taskMetadata.get(workspace)?.cached(id, needName);
  }

  collectOnce(): Promise<CollectionSummary> {
    if (!this.inFlight) this.inFlight = this.cycle().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async cycle(): Promise<CollectionSummary> {
    const activation: MulticaActivationResult = this.opts.collectionEnabled === false
      ? {enabled: false, mode: 'off', reason: 'pipeline_disabled', consecutiveMisses: 0, stopped: false}
      : await this.activation.evaluate();
    const summary: CollectionSummary = {successfulSources: 0, failedSources: 0,
      collectionEnabled: activation.enabled, collectionMode: activation.mode, activationReason: activation.reason,
      detectionMisses: activation.consecutiveMisses, collectionStopped: activation.stopped};
    const signature = JSON.stringify(activation);
    if (signature !== this.lastActivation) {
      logger.info('Multica collection activation', {configName: this.opts.config.configName, ...activation});
      this.lastActivation = signature;
    }
    // Gate before loading checkpoints or replaying pending batches as well as collecting new data.
    if (activation.stopped || activation.mode === 'off') this.running = false;
    if (!activation.enabled) {
      this.taskSource = undefined;
      this.taskMetadata.clear();
      return summary;
    }
    if (!this.loaded) { await mkdir(this.spoolDir, {recursive: true, mode: 0o700}); await this.state.load(); this.loaded = true; }
    const run = async (name: string, collect: () => Promise<CollectionResult>, onReplay?: () => void) => {
      const success = await this.source(name, collect, onReplay);
      summary[success ? 'successfulSources' : 'failedSources']++;
      return success;
    };
    // Take the directory snapshot before any ACK can remove pending files.
    const pending = !this.taskSource && (this.input.ApiBase || this.opts.daemonProfile)
      ? new Set(await readdir(this.spoolDir).catch(() => [])) : undefined;
    const localSources = (async () => {
      for (const url of this.input.MetricsUrls ?? []) await run(`metrics:${url}`, () => collectMetrics(this.input, url));
      for (const url of this.input.DaemonHealthUrls ?? []) await run(`health:${url}`, () => collectDaemonHealth(this.input, url));
      for (const file of this.input.StatFiles ?? []) await run(`stat:${file}`, () => collectFileStat(file));
      for (const file of this.input.LogFiles ?? []) await run(`log:${file}`, () => collectLog(this.input, file, this.checkpoint(`log:${file}`)));
    })();
    // Preserve normal ordering, but start recovery alongside local SLS retries.
    if (!pending?.size) await localSources;
    let apiInput = this.input;
    let profileToken: string | undefined;
    let workspaces = this.input.WorkspaceIds ?? [];
    if (this.opts.daemonProfile) {
      try {
        const profile = JSON.parse(await readFile(this.opts.daemonProfile, 'utf8'));
        const token: unknown = profile.token;
        if (typeof token !== 'string' || !token.trim()) throw new SourceError('missing_api_token');
        const base = new URL(profile.server_url);
        if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
          throw new SourceError('invalid_profile_url');
        }
        const apiBase = base.href.replace(/\/$/, '');
        apiInput = {...this.input, ApiBase: apiBase};
        profileToken = token.trim();
        // Workspace discovery itself may be slow. Never serve the last account while it runs.
        this.selectTaskSource(apiBase, profileToken);
        const response = await fetchBounded(apiInput.ApiBase + '/api/workspaces', apiInput, undefined, profileToken);
        const rows: unknown = JSON.parse(response.text);
        if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string' || !/^[a-z0-9_-]+$/i.test(row.id))) {
          throw new SourceError('unexpected_response_shape');
        }
        workspaces = [...new Set<string>(rows.map(row => row.id))];
        summary.successfulSources++;
      } catch (error) {
        this.taskSource = undefined;
        workspaces = [];
        summary.failedSources++;
        logger.warn('Multica workspace discovery failed', {configName: this.opts.config.configName, error_kind: errorKind(error)});
      }
    } else if (apiInput.ApiBase) {
      const token = await readApiToken(apiInput).catch(() => undefined);
      if (token) this.selectTaskSource(apiInput.ApiBase, token);
      else this.taskSource = undefined; // API sources still report their individual failures.
    }
    // Keep serving complete snapshots while collecting the next ones. A newly
    // discovered workspace can resolve short tasks on demand during its first poll.
    const serving = new Map<string, MulticaTasks>();
    const next = new Map<string, MulticaTasks>();
    const taskSource = this.taskSource;
    if (apiInput.ApiBase && taskSource) {
      for (const workspace of workspaces) {
        const previous = this.taskMetadata.get(workspace);
        const create = () => new MulticaTasks(workspace, apiInput, taskSource, profileToken, this.opts.collectReferenceTaskTypes);
        serving.set(workspace, previous ?? create());
        next.set(workspace, create());
      }
    }
    // Drop removed workspaces before polling their successors.
    this.taskMetadata = serving;
    // Start independently of SLS delivery. A slow ACK must not consume the
    // startup window for a journal waiting on an already completed task.
    const recovery = pending?.size && serving.size
      ? this.recoverPendingTasks(pending, serving, apiInput, profileToken).catch(error => {
        logger.warn('Multica task recovery failed', {error_kind: errorKind(error)});
      }) : undefined;
    await localSources;
    if (apiInput.ApiBase) for (const workspace of workspaces) {
      const replayed = new Set<string>();
      const api = async (source: WorkspaceApi) => {
        const name = `api:${workspace}:${source.name}`;
        const includeDiagnostics = !this.opts.workspacePolicy?.repositoryEnabled;
        await run(name, () => collectApi(apiInput, {...source, workspace, includeDiagnostics}, profileToken, next.get(workspace)),
          () => replayed.add(source.name));
      };
      if (this.input.CollectEntityNames !== false) {
        await api({name: 'workspace', path: `/api/workspaces/${encodeURIComponent(workspace)}`, recordType: 'workspace_snapshot', single: true});
        await api({name: 'projects', path: '/api/projects', recordType: 'project_snapshot', key: 'projects', pagination: 'offset'});
      }
      await api(issues);
      await api({name: 'issue_statuses', path: '/api/issue-statuses', recordType: 'issue_status_snapshot', key: 'statuses'});
      await api(agents);
      await api({name: 'runtimes', path: '/api/runtimes', recordType: 'runtime_snapshot'});
      await api(activeTasks);
      await api({name: 'autopilots', path: '/api/autopilots', recordType: 'autopilot_snapshot', key: 'autopilots', discover: true});
      await api({name: 'autopilot_quota', path: '/api/autopilots/usage', recordType: 'usage_snapshot', single: true, extra: {report_type: 'autopilot_quota'}});
      for (const agent of this.checkpoint(`api:${workspace}:agents`).entityIds ?? []) {
        await api(taskHistory(agent));
      }
      for (const autopilot of this.checkpoint(`api:${workspace}:autopilots`).entityIds ?? []) {
        await api({name: `triggers:${autopilot}`, path: `/api/autopilots/${encodeURIComponent(autopilot)}/runs`, recordType: 'trigger_snapshot', key: 'runs', pagination: 'offset', extra: {autopilot_id: autopilot}});
      }
      for (const report of ['usage/daily', 'usage/by-agent', 'agent-runtime', 'runtime/daily', 'failures/daily', 'failures/by-agent']) {
        await api({name: `dashboard:${report}`, path: `/api/dashboard/${report}?days=${this.input.UsageDays ?? 7}&tz=UTC`, recordType: 'usage_snapshot', extra: {report_type: report}});
      }
      for (const report of ['agent-activity-30d', 'agent-run-counts']) {
        await api({name: report, path: `/api/${report}`, recordType: 'usage_snapshot', extra: {report_type: report}});
      }
      await recovery;
      const previous = serving.get(workspace);
      if (previous) next.get(workspace)?.retainReplayed(previous, replayed);
    }
    this.taskMetadata = next;
    this.releaseInitialSnapshot?.();
    // Profiling is explicitly configured and much less frequent than business
    // polling. Capture after normal sources; ACKed checkpoints survive restart.
    // Failed delivery replays the existing profile batch without taking it again.
    if (this.input.PprofBaseUrl) for (const kind of this.input.PprofTypes ?? ['cpu', 'allocs']) {
      const name = `pprof:${this.input.PprofBaseUrl}:${kind}`;
      if ((this.checkpoint(name).pprofNextCaptureAtMs ?? 0) > Date.now()
        || (this.pprofFailures.get(name)?.retryAt ?? 0) > Date.now()) continue;
      const delivered = await run(name, async () => {
        // If spooling fails, retry the same bounded result instead of profiling
        // the application again. Durable pending data still takes precedence.
        const pending = this.pendingProfiles.get(name);
        if (pending) return pending;
        try {
          const profile = await collectPprof(this.input, kind);
          this.pendingProfiles.set(name, profile);
          this.pprofFailures.delete(name);
          return profile;
        } catch (error) {
          const count = Math.min((this.pprofFailures.get(name)?.count ?? 0) + 1, 4);
          this.pprofFailures.set(name, {count, retryAt: Date.now() + Math.min(300_000, 60_000 * 2 ** (count - 1))});
          throw error;
        }
      });
      if (delivered) this.pendingProfiles.delete(name);
    }
    logger.info('collection cycle complete', {...summary});
    return summary;
  }

  // Use only the pending filenames to identify skipped sources. Old SLS
  // records cannot establish current visibility or reconstruct all task links.
  private async recoverPendingTasks(pending: Set<string>, snapshots: Map<string, MulticaTasks>,
    input: MulticaInputConfig, token?: string): Promise<void> {
    const deadline = Date.now() + INITIAL_SNAPSHOT_MS;
    for (const [workspace, tasks] of snapshots) {
      if (Date.now() >= deadline || !tasks.source.active) break;
      const skipped = (name: string) => pending.has(pendingFile(`api:${workspace}:${name}`));
      const knownAgents = this.checkpoint(`api:${workspace}:agents`).entityIds;
      const history = skipped(agents.name) || knownAgents?.some(id => skipped(`tasks:${id}`));
      const refresh = (source: WorkspaceApi) =>
        collectApi(input, {...source, workspace}, token, tasks, deadline).catch(error => {
          logger.warn('Multica task recovery failed', {source: source.name, error_kind: errorKind(error)});
          return undefined;
        });
      const titles = input.CollectEntityNames !== false && skipped(issues.name) ? refresh(issues) : undefined;
      if (history || skipped(activeTasks.name)) {
        // A fresh restriction takes precedence over per-agent history.
        const active = await refresh(activeTasks);
        if (history && active) {
          const visible = await refresh(agents);
          for (const id of visible?.checkpoint?.entityIds ?? []) {
            if (Date.now() >= deadline || !tasks.source.active) break;
            if (skipped(`tasks:${id}`)) await refresh(taskHistory(id, false));
          }
        }
      }
      await titles;
    }
  }

  private checkpoint(name: string): SourceCheckpoint {
    return (this.state.get(name).extra?.checkpoint ?? {}) as SourceCheckpoint;
  }

  private async send(records: MulticaRecord[]): Promise<void> {
    if (!records.length) return;
    // Pending batches keep the environment they were collected in, including legacy batches.
    await sendMulticaRecords(this.destination, records, records[0].multica_env ?? records[0].instance);
  }

  private async source(name: string, collect: () => Promise<CollectionResult>, onReplay?: () => void): Promise<boolean> {
    const observed = Date.now();
    const labels = sourcePodLabels(this.input, name);
    const pendingPath = path.join(this.spoolDir, pendingFile(name));
    try {
      let pending: PendingBatch;
      try {
        pending = JSON.parse(await readFile(pendingPath, 'utf8')) as PendingBatch;
        if (!Array.isArray(pending.records)) throw new Error('Invalid pending batch');
        onReplay?.();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const result = await collect();
        const rows = result.records.map(row => {
          const identity = row.log_identity;
          const record = {...row}; delete record.log_identity;
          return envelope(this.input, name, observed, record, identity, labels);
        });
        rows.push(envelope(this.input, name, observed, {record_type: 'collection_status', source_type: 'collector',
          success: 'true', record_count: String(result.records.length), truncated: String(result.truncated ?? false),
          duration_ms: String(Date.now() - observed), entity_id: name}, undefined, labels));
        pending = {records: rows, checkpoint: result.checkpoint};
        // A durable, sanitized batch makes retries across process restarts use identical IDs.
        await writeJsonFile(pendingPath, pending);
      }
      await this.send(pending.records);
      if (pending.checkpoint) this.state.update(name, {extra: {checkpoint: pending.checkpoint}});
      await this.state.save();
      await unlink(pendingPath);
      return true;
    } catch (error) {
      const kind = errorKind(error);
      logger.warn('source collection failed', {source: name, error_kind: kind});
      try {
        await this.send([envelope(this.input, name, observed, {record_type: 'collection_status', source_type: 'collector',
          success: 'false', error_kind: kind, duration_ms: String(Date.now() - observed), entity_id: name}, undefined, labels)]);
      } catch { /* The pending source batch remains on disk until SLS accepts it. */ }
      return false;
    }
  }
}
