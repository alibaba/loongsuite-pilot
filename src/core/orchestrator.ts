import { detectAgent } from '../deployment/detect-utils.js';
import { WorkspacePolicy } from './workspace-policy.js';
import { EventEmitter } from 'node:events';
import { ClientType } from '../types/index.js';
import type { AnalyticsConfig, AgentDetectionConfig, AgentDetectionEntry, AgentStopReason } from '../types/index.js';
import { AgentControlManager } from './agent-control-manager.js';
import { AgentDiscoveryService } from './agent-discovery-service.js';
import { InputManager } from './input-manager.js';
import { InterceptResultLinker } from './intercept-result-linker.js';
import { StateStore } from '../checkpoints/state-store.js';
import { interceptorToolVerdictPath } from '../interceptor/paths.js';
import { shouldDeployInterceptorHooks } from '../interceptor/config.js';
import { clearInterceptorRuntime } from '../interceptor/daemon/runtime.js';
import { ToolVerdictStore } from '../interceptor/tool-verdict-store.js';
import { startInterceptorWorker, type InterceptorWorkerService } from '../interceptor/worker-service.js';
import { InterceptorAlarmReporter } from '../interceptor/diagnostics.js';
import { unavailableInterceptorStatus, type InterceptorStatus } from '../interceptor/status.js';
import { HookManager } from '../hooks/hook-manager.js';
import { DeploymentManager } from '../deployment/deployment-manager.js';
import { resolveDeploymentScope, type DeploymentScopeMode } from '../deployment/deployment-scope.js';
import { hookInstallAlarmKey, shouldRelayHookInstallAlarm } from '../deployment/hook-install-alarm.js';
import { hookInstallResultPath, hookInstallSignalPath, markHookInstallAlarmSent, type HookInstallReport } from '../deployment/hook-install-service.js';
import { readContainerIdentity } from '../utils/container-identity.js';
import { areSystemHookAssetsHealthy, restoreSystemHookAssets } from '../deployment/system-hook-assets.js';
import { supportsSystemTomlHooks } from '../deployment/system-toml-hooks.js';
import {
  isAgentGatedEnabled as isAgentGatedEnabledIn,
  resolvePilotDir as resolvePilotDirIn,
} from '../deployment/deploy-command.js';
import {
  ensureRegisteredPiSdkWrappers,
  isPiSdkRegistryBusyError,
} from '../pi-sdk/pi-sdk-agent-registry.js';
import { GlobalAttributesProvider } from '../normalization/global-attributes.js';
import { createLogger } from '../utils/logger.js';
import { resolveHome, ensureDir, directoryExists, readJsonFile, writeJsonFile, fileExists, readInstalledVersion, cleanStaleTmpFiles } from '../utils/fs-utils.js';
import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { fileURLToPath } from 'node:url';

// Flushers
import { BaseFlusher } from '../flushers/base-flusher.js';
import { SlsFlusher, type EndpointCounter } from '../flushers/sls-flusher.js';
import { JsonlFlusher } from '../flushers/jsonl-flusher.js';
import { HttpFlusher } from '../flushers/http-flusher.js';
import { MultiFlusher } from '../flushers/multi-flusher.js';
import { buildOtlpTraceConfig } from './config-loader.js';

// Concrete inputs
import { QoderCnSqliteInput } from '../inputs/qoder-cn-sqlite/qoder-cn-sqlite-input.js';
import { QoderCnInput } from '../inputs/qoder-cn/qoder-cn-input.js';
import { QoderCnTraceInput } from '../inputs/qoder-cn-trace/qoder-cn-trace-input.js';
import { QoderWorkInput } from '../inputs/qoder-work/qoder-work-input.js';
import { QoderWorkLogInput, resolveQoderWorkRoot } from '../inputs/qoder-work-log/qoder-work-log-input.js';
import { QoderWorkTraceInput as QoderWorkCNTraceInput } from '../inputs/qoder-work-log/qoder-work-trace-input.js';
import { QoderWorkSqliteInput } from '../inputs/qoder-work-sqlite/qoder-work-sqlite-input.js';
import { QoderWorkTraceInput } from '../inputs/qoder-work-trace/qoder-work-trace-input.js';
import { QwenWorkCNInput } from '../inputs/qwen-work-cn/qwen-work-cn-input.js';
import { QwenWorkCNTraceInput } from '../inputs/qwen-work-cn/qwen-work-cn-trace-input.js';
import { QwenWorkCNSqliteInput } from '../inputs/qwen-work-cn/qwen-work-cn-sqlite-input.js';
import { QwenWorkCNCollaborationInput } from '../inputs/qwen-work-cn/qwen-work-cn-collaboration-input.js';
import { QoderTraceInput } from '../inputs/qoder-trace/qoder-trace-input.js';
import { CursorHookInput } from '../inputs/cursor-hook/cursor-hook-input.js';
import { ClaudeCodeLogInput } from '../inputs/claude-code-log/claude-code-log-input.js';
import { GrokBuildLogInput } from '../inputs/grok-build-log/grok-build-log-input.js';
import { CodexTranscriptInput, type CodexTranscriptInputOptions } from '../inputs/codex-transcript/codex-transcript-input.js';
import { KiroCliLogInput } from '../inputs/kiro-cli-log/kiro-cli-log-input.js';
import { KiroCliSessionInput } from '../inputs/kiro-cli-session/kiro-cli-session-input.js';
import { CopilotLogInput } from '../inputs/copilot-log/copilot-log-input.js';
import { OpenCodeLogInput } from '../inputs/opencode-log/opencode-log-input.js';
import { PiCodingAgentLogInput, ensurePiCodingAgentLogDir } from '../inputs/pi-coding-agent-log/pi-coding-agent-log-input.js';
import { MimoCodeLogInput } from '../inputs/mimo-code-log/mimo-code-log-input.js';
import { QwenCodeCliLogInput } from '../inputs/qwen-code-cli-log/qwen-code-cli-log-input.js';
import { HermesLogInput } from '../inputs/hermes-log/hermes-log-input.js';
import { TraeCnLogInput } from '../inputs/trae-cn-log/trae-cn-log-input.js';
import { DshLogInput, ensureDshLogDir } from '../inputs/dsh-log/dsh-log-input.js';
import { OpenClawPluginInput, ensureOpenClawPluginLogDir } from '../inputs/openclaw-plugin/openclaw-plugin-input.js';
import { WukongInput } from '../inputs/wukong/wukong-input.js';
import { TraeAgentTrajectoryInput } from '../inputs/trae-agent-trajectory/trae-agent-trajectory-input.js';
import { WorkBuddyInput } from '../inputs/workbuddy/workbuddy-input.js';
import { CodeBuddyIdeInput } from '../inputs/codebuddy-ide/codebuddy-input.js';
import {
  CODEBUDDY_IDE_CLIENTS, hasCodeBuddyApp, writeCodeBuddyHookRoutes, type CodeBuddyIdeClient,
} from '../inputs/codebuddy-ide/codebuddy-edition.js';
import { DoubaoWorkInput } from '../inputs/doubao-work/doubao-work-input.js';
import { doubaoAppUsesLegacySource, resolveDoubaoAppEnabled, type DoubaoClient } from '../utils/doubao-work-paths.js';
import { AntigravityInput, type AntigravityClientType } from '../inputs/antigravity/antigravity-input.js';
import { CodeBuddyInput } from '../inputs/codebuddy/codebuddy-input.js';
import { CodeBuddyHistoryInput } from '../inputs/codebuddy/codebuddy-history-input.js';
import { CodeBuddyRolloutInput } from '../inputs/codebuddy/codebuddy-rollout-input.js';
import { migrateAntigravityHistory } from '../inputs/antigravity/checkpoint-history.js';

import { LogRetentionService } from './log-retention-service.js';
import { CorrelationStore } from './upstream-link/correlation-store.js';
import { TraceLinker } from './upstream-link/trace-linker.js';
import { AcpCorrelateRetentionService } from './upstream-link/acp-correlate-retention-service.js';
import {
  anyAgentMultimodalEnabled,
  createDelegatedOssUploader,
  createUploader,
  isAgentMultimodalEnabled,
  MultimodalProcessor,
} from '../multimodal/index.js';
import { LegacySlsFailedLogCleanupService } from './legacy-sls-failed-log-cleanup-service.js';
import { HookWatchdog, type PluginCheckTarget, type InterceptCheckTarget } from './hook-watchdog.js';
import { UpdaterWatchdog } from './updater-watchdog.js';
import { installedVersionDir } from '../updater/hook-asset-repair.js';
import type { ResolveTask } from '../normalization/task-attributes.js';
import { PipelineManager } from '../pipeline/pipeline-manager.js';
import { MetricsWriter } from '../metrics/metrics-writer.js';
import { AlarmManager } from '../metrics/alarm-manager.js';
import { LocalWorkerActivationService } from '../local-workers/local-worker-activation-service.js';
import type { DataflowSnapshot, FlusherEndpointStats, InputStats } from '../metrics/metrics-collector.js';
import type { OtlpEndpointCounter } from '../flushers/otlp-trace-flusher.js';
import { RuntimeWriter, MetricsSummaryWriter, StatusBarAppManager } from '../status-bar/index.js';
import { DashboardServer } from '../dashboard/index.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { resolveLocalIp } from '../utils/network-utils.js';

const logger = createLogger('Orchestrator');

const DEFAULT_DATA_DIR = '~/.loongsuite-pilot';

/**
 * Central orchestrator — the entry point that wires all sub-systems together.
 *
 * Startup sequence:
 *   1. Load configuration & state
 *   2. Build flushers (SLS + JSONL + HTTP)
 *   3. Install hooks into agent config files
 *   4. Register all inputs
 *   5. Start AgentDiscoveryService (fs.watch + polling)
 *   6. Emit 'started'
 */
export class Orchestrator extends EventEmitter {
  /**
   * Listener id → the agent it belongs to, which is also the key `config.agents`
   * gates on. Both roles are why the values are what they are and not simply the
   * input's own `agentType`: several agents deliberately roll several listeners up
   * to one agent name, and renaming a value here would silently re-point a gate.
   *
   * A listener missing from this map is not an error — snapshot reporting falls
   * back to the input's `agentType`. Entries exist for listeners whose agent name
   * differs from that, plus the ones a gate looks up.
   */
  private static readonly LISTENER_AGENT_MAP: Record<string, string> = {
    'qoder-trace': 'qoder',
    'qoder-cn-trace': 'qoder-cn',
    'qoder-cn-sqlite': 'qoder-cn',
    'qoder-cn': 'qoder-cn',
    'qoder-work': 'qoder-work',
    'qoder-work-trace': 'qoder-work',
    'qoder-work-log': 'qoder-work',
    'qoder-work-sqlite': 'qoder-work',
    'qoder-work-cn-trace': 'qoder-work-cn',
    'qoder-work-cn-hook': 'qoder-work-cn',
    'qoder-work-cn-log': 'qoder-work-cn',
    'qoder-work-cn-sqlite': 'qoder-work-cn',
    'qwen-work-cn-trace': 'qwen-work-cn',
    'qwen-work-cn-hook': 'qwen-work-cn',
    'qwen-work-cn-sqlite': 'qwen-work-cn',
    'qwen-work-cn-collaboration': 'qwen-work-cn',
    'cursor-hook': 'cursor',
    'claude-code-log': 'claude-code',
    'grok-build-log': 'grok-build',
    'codex-transcript': 'codex',
    'kiro-cli-log': 'kiro-cli',
    'kiro-cli-session': 'kiro-cli',
    'copilot-log': 'copilot',
    'opencode-log': 'opencode',
    'pi-coding-agent-log': 'pi-coding-agent',
    'mimo-code-log': 'mimo-code',
    'qwen-code-cli-log': 'qwen-code-cli',
    'hermes-agent-log': 'hermes-agent',
    'openclaw-plugin-log': 'openclaw',
    'trae-cn-log': 'trae-cn',
    'wukong': 'wukong',
    'workbuddy': 'workbuddy',
    'workbuddy-ai': 'workbuddy-ai',
    'codebuddy-ide': 'codebuddy-ide',
    'codebuddy-ide-intl': 'codebuddy-ide-intl',
    'doubao-work': 'doubao-work',
    doubao: 'doubao',
    'codebuddy': 'codebuddy',
    'codebuddy-history': 'codebuddy',
    'codebuddy-rollout': 'codebuddy',
    'dsh-log': 'dsh',
    'antigravity': 'antigravity',
    'antigravity-cli': 'antigravity-cli',
    'trae-agent-trajectory': 'trae-agent',
  };

  private readonly config: AnalyticsConfig;
  private readonly dataDir: string;
  private agentControlManager!: AgentControlManager;
  private agentDiscoveryService!: AgentDiscoveryService;
  private inputManager!: InputManager;
  private stateStore!: StateStore;
  private flusher!: BaseFlusher;
  private maintainCodexRollouts?: CodexTranscriptInputOptions['maintainRollouts'];
  private logRetentionService!: LogRetentionService;
  private acpCorrelateRetentionService?: AcpCorrelateRetentionService;
  private legacySlsFailedLogCleanupService: LegacySlsFailedLogCleanupService | null = null;
  private hookWatchdog!: HookWatchdog;
  private hookWatchdogTargetKey = '';
  private deploymentScope: DeploymentScopeMode = 'auto';
  /** Agents a named install actually wrote. Raced deployAll records are not in this set. */
  private recordedAgentIds = new Set<string>();
  private hookInstallSignalTimer: ReturnType<typeof setInterval> | null = null;
  private hookInstallSignalMtime = 0;
  private hookInstallSignalEpoch = 0;
  private hookInstallSignalPoll: Promise<void> | null = null;
  private readonly relayedHookInstallAlarms = new Set<string>();
  private updaterWatchdog: UpdaterWatchdog | null = null;
  private deploymentManager!: DeploymentManager;
  private localWorkerActivationService: LocalWorkerActivationService | null = null;
  private pipelineManager: PipelineManager | null = null;
  private metricsWriter!: MetricsWriter;
  private alarmManager!: AlarmManager;
  private interceptorAlarmReporter!: InterceptorAlarmReporter;
  private runtimeWriter: RuntimeWriter | null = null;
  private metricsSummaryWriter: MetricsSummaryWriter | null = null;
  private dashboardServer: DashboardServer | null = null;
  private interceptorService: InterceptorWorkerService | null = null;
  private lastInterceptorStatus: InterceptorStatus | null = null;
  private verdictStore: ToolVerdictStore | null = null;
  private statusBarAppManager: StatusBarAppManager | null = null;
  private globalAttributesProvider!: GlobalAttributesProvider;
  private isRunning = false;
  /** Shared multimodal processor (null when disabled). */
  private multimodalProcessor: MultimodalProcessor | null = null;

  constructor(config: AnalyticsConfig) {
    super();
    this.config = config;
    this.dataDir = resolveHome(config.dataDir || DEFAULT_DATA_DIR);
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn('already running');
      return;
    }

    logger.info('starting orchestrator');
    this.emit('starting');

    // 1. Ensure data directories
    await ensureDir(this.dataDir);
    await ensureDir(path.join(this.dataDir, 'logs'));
    await cleanStaleTmpFiles(path.join(this.dataDir, 'logs'));

    // 2. Load state & agent-control config
    this.stateStore = new StateStore(path.join(this.dataDir, 'logs', 'input-state.json'), { incremental: true });
    await this.stateStore.load(migrateAntigravityHistory);

    this.agentControlManager = new AgentControlManager(
      path.join(this.dataDir, 'agent-control.json'),
    );
    await this.agentControlManager.load();

    // Journal replay during flusher startup must use the current privacy rules.
    this.inputManager = new InputManager();
    this.inputManager.setConfiguredUserId(this.config.userId);
    const workspacePolicy = new WorkspacePolicy(
      this.config.privacy?.excludeWorkspaces,
      path.join(this.dataDir, 'state', 'workspace-exclusions'),
      this.config.privacy?.includeRepositories,
    );
    this.inputManager.setWorkspacePolicy(workspacePolicy);
    this.inputManager.setAgentsConfig(this.config.agents);
    this.inputManager.setMaskConfig(
      this.config.mask ?? {
        mode: 'none',
        types: [],
        replacementMode: 'placeholder',
      },
    );

    // 3. Build flushers
    this.globalAttributesProvider = new GlobalAttributesProvider(
      this.config.globalSpanAttributes ?? {},
      path.join(this.dataDir, 'span-attributes.json'),
    );
    const packageVersion = this.readPackageVersion();
    // Most starts have no Multica journal entries. Keep normal pipeline startup
    // in step 12, but let replay start the same manager before its first lookup.
    let pipelineStart: Promise<void> | undefined;
    const ensurePipelines = () => pipelineStart ??= this.startPipelines(workspacePolicy);
    try {
      this.flusher = await this.buildFlusher(packageVersion, async (workspace, id, needName) => {
        await ensurePipelines();
        return this.pipelineManager?.resolveMulticaTask(workspace, id, needName);
      });
    } catch (error) {
      await this.pipelineManager?.stop();
      throw error;
    }

    // 4. Build InputManager & AlarmManager
    const version = readInstalledVersion(this.dataDir);
    this.alarmManager = new AlarmManager({ ip: resolveLocalIp(), version, userId: this.config.userId });
    this.interceptorAlarmReporter = new InterceptorAlarmReporter(this.alarmManager);
    this.lastInterceptorStatus = null;

    this.inputManager.setFlusher(this.flusher);
    this.inputManager.setAlarmManager(this.alarmManager);

    // Register before any input starts, including when all outputs are disabled.
    const metricsSummaryWriter = new MetricsSummaryWriter(this.dataDir, this.config.statusBar, packageVersion);
    this.metricsSummaryWriter = metricsSummaryWriter;
    this.inputManager.setLocalUsageRecorder(entries => metricsSummaryWriter.observeEntries(entries));
    this.verdictStore = new ToolVerdictStore(interceptorToolVerdictPath(this.dataDir));
    this.verdictStore.restore();
    const interceptorEnabled = shouldDeployInterceptorHooks(this.config.interceptor);
    this.inputManager.setInterceptResultLinker(
      new InterceptResultLinker(
        this.verdictStore,
        interceptorEnabled,
        () => this.interceptorService?.syncVerdicts() ?? Promise.resolve(),
      ),
    );

    // Upstream trace linking (opt-in): stamp trace_id/parent_span_id from the
    // acp-correlate store so agent spans reparent under the upstream span.
    if (this.config.upstreamLink?.enabled) {
      const correlateDir = path.join(this.dataDir, 'acp-correlate');
      await ensureDir(correlateDir);
      const store = new CorrelationStore(correlateDir);
      const traceLinker = new TraceLinker(store);
      this.inputManager.setTraceLinker(traceLinker);
      this.acpCorrelateRetentionService = new AcpCorrelateRetentionService(this.dataDir, this.config.upstreamLink, traceLinker);
      this.acpCorrelateRetentionService.start();
      // Adapters/env hooks must write records under this exact path; a custom
      // config.json dataDir that diverges from where they write silently yields
      // no linking, so surface the resolved dir for diagnosis.
      logger.info('upstream trace linking enabled', { correlateDir, ttlMs: this.config.upstreamLink.ttlMs });
    }

    const multimodalConfig = this.config.multimodal;
    const agentsWantMultimodal = anyAgentMultimodalEnabled(this.config.agents);
    this.multimodalProcessor = null;
    if (agentsWantMultimodal && !multimodalConfig) {
      logger.warn('agents enable multimodal but global multimodal infra is missing; inputs will not convert media to uri');
    } else if (multimodalConfig && agentsWantMultimodal) {
      try {
        let processor: MultimodalProcessor;
        if (multimodalConfig.storage.type === 'delegatedOss') {
          const runtime = createDelegatedOssUploader(
            multimodalConfig.storage,
            multimodalConfig.storageBasePath,
          );
          const eventBase = await runtime.resolveStorageBase();
          processor = new MultimodalProcessor(
            eventBase.ok ? eventBase.storageBasePath : undefined,
            runtime.uploader,
            runtime.resolveStorageBase,
          );
          if (eventBase.ok) {
            logger.info('multimodal processor enabled', {
              type: multimodalConfig.storage.type,
              mode: multimodalConfig.storage.auth.mode,
              storageBasePath: eventBase.storageBasePath,
            });
          } else {
            logger.warn('multimodal processor waiting for delegatedOss bucket', {
              error: eventBase.error,
            });
          }
        } else {
          const uploader = createUploader(multimodalConfig);
          processor = new MultimodalProcessor(multimodalConfig.storageBasePath, uploader);
          logger.info('multimodal processor enabled', {
            type: multimodalConfig.storage.type,
            mode: multimodalConfig.storage.auth.mode,
            storageBasePath: multimodalConfig.storageBasePath,
          });
        }
        this.inputManager.setMultimodalProcessor(processor);
        this.multimodalProcessor = processor;
      } catch (err) {
        logger.error('multimodal init failed; disabled for process', { error: String(err) });
      }
    }

    // 5. Deploy agent collection capabilities (hooks + plugins, best-effort)
    const pilotDir = this.resolvePilotDir();
    await this.restoreRegisteredPiSdkWrappers();
    this.deploymentManager = new DeploymentManager({
      dataDir: this.dataDir,
      pilotDir,
      installedBy: 'daemon',
      deployInterceptorHooks: shouldDeployInterceptorHooks(this.config.interceptor),
      doubaoWork: this.config.listeners['doubao-work'],
      doubao: this.config.listeners.doubao,
    });
    await this.deploymentManager.loadDefinitions();
    await this.refreshDeploymentScope();
    await this.syncCodeBuddyHookRoutes();
    await this.reconcileRecordedAgents();
    if (this.deploymentScope === 'auto') {
      await this.deploymentManager.deployAll(def => this.isDeploymentGatedEnabled(def.id));
    } else {
      logger.info('recorded deployment scope; skipping deployAll');
    }

    // Build the watchdog immediately after deployment so its constructor records
    // the exact post-deploy Codex config.toml fingerprint. The watchdog itself is
    // started later, after discovery and retention services are ready.
    this.hookWatchdog = this.createHookWatchdog();

    this.localWorkerActivationService = new LocalWorkerActivationService({
      dataDir: this.dataDir,
      pilotDir,
      definitions: this.deploymentManager.getDefinitions(),
    });
    await this.localWorkerActivationService.start();

    // 6. Register inputs & build detection entries
    const detectionEntries = await this.registerAllInputs();

    // 7. Build deployment detection entries for dynamic discovery
    const deployDetectionEntries = this.buildDeployDetectionEntries();

    // 8. Start AgentDiscoveryService (input entries + deploy detection entries)
    this.agentDiscoveryService = new AgentDiscoveryService([...detectionEntries, ...deployDetectionEntries]);
    this.agentDiscoveryService.on('agent:started', (id: string) => {
      logger.info('agent detected and started', { id });
    });
    this.agentDiscoveryService.on('agent:stopped', (id: string, reason: AgentStopReason) => {
      if (reason === 'unexpected') {
        logger.warn('agent stopped unexpectedly', { id });
        this.alarmManager.record(
          'INPUT_STOP_ALARM', '3',
          `input ${id} stopped unexpectedly (reason=unexpected)`,
          { input_name: id },
        );
      } else {
        logger.debug('agent stopped', { id, reason });
      }
    });
    await this.agentDiscoveryService.start();

    // 9. Start log retention service
    this.logRetentionService = new LogRetentionService(this.dataDir, this.config.retention, this.stateStore,
      token => this.flusher?.hasPendingHermesSource(token) ?? false);
    this.logRetentionService.start();

    // 10. Start hook watchdog (periodically restores hooks overwritten by other tools)
    this.hookWatchdog.start();
    this.startHookInstallSignalWatch();

    // 11. The process stays up when version checks or hook tamper repair is on.
    // Both off means it exits, and a missing pid is the expected state.
    const updaterExpected = ((this.config.autoUpdate?.enabled ?? false) || this.config.hookWatchdog.tamperProtection)
      && installedVersionDir(import.meta.url) !== null;
    if (updaterExpected) {
      this.updaterWatchdog = new UpdaterWatchdog({
        enabled: true,
        dataDir: this.dataDir,
        alarmManager: this.alarmManager,
      });
      this.updaterWatchdog.start();
    }

    // 12. Start pipelines unless a journal lookup already started them.
    await ensurePipelines();

    // 13. Prepare metrics writer; its first L1 follows the interceptor startup attempt.
    const slsFlusher = this.getSlsFlusher();
    if (slsFlusher) slsFlusher.setAlarmManager(this.alarmManager);
    this.metricsWriter = new MetricsWriter({
      dataDir: this.dataDir,
      version,
      userId: this.config.userId,
      canaryPolicy: this.config.autoUpdate?.canaryPolicy ?? '',
      getSnapshot: () => this.buildDataflowSnapshot(),
      getTraceRuntimeSnapshot: () => this.flusher?.getTraceRuntimeSnapshot() ?? [],
      getInterceptorStatus: () => this.readInterceptorStatus(),
      alarmManager: this.alarmManager,
      agentsConfig: this.config.agents,
      slsEndpoints: this.config.flushers.sls?.endpoints ?? [],
      cmsWorkspace: this.config.cms?.workspace ?? '',
      hostSn: this.config.hostSn,
      hostIdentityTags: this.config.hostIdentityTags,
      updaterExpected: updaterExpected,
    });
    // 14. Always publish runtime health for service managers. The status bar UI
    // may be disabled, but Windows Task Scheduler still needs runtime.json to
    // distinguish a healthy collector from a task whose child process died.
    const packageGitCommit = this.readPackageGitCommit();
    this.runtimeWriter = new RuntimeWriter(
      this.dataDir,
      this.config.statusBar,
      packageVersion,
      packageGitCommit,
    );
    this.runtimeWriter.start();

    metricsSummaryWriter.start();

    // The opt-in dashboard shares the collector lifecycle and is non-fatal when
    // its loopback port is unavailable. It never opens the system browser.
    if (this.config.dashboard.enabled) {
      this.dashboardServer = new DashboardServer({
        dataDir: this.dataDir,
        assetPath: path.join(pilotDir, 'assets', 'dashboard', 'index.html'),
        port: this.config.dashboard.port,
      });
      await this.dashboardServer.start().catch(err => {
        logger.warn('dashboard start failed (non-fatal)', { error: String(err) });
      });
    }

    // The startup mode gates the entire interceptor, including cached local rules.
    if (this.config.interceptor.mode === 'all') {
      this.interceptorService = await startInterceptorWorker({
        dataDir: this.dataDir,
        version: packageVersion,
        gitCommit: packageGitCommit || undefined,
        verdictStore: this.verdictStore ?? undefined,
        mode: this.config.interceptor.mode,
        emitBlockedPrompt: (entry, signal) => this.inputManager.flushPreparedEntries([entry], signal),
        onDiagnostic: this.interceptorAlarmReporter.record,
      }).catch(err => {
        logger.warn('interceptor start failed (non-fatal)', { error: String(err) });
        return null;
      });
    } else {
      clearInterceptorRuntime(this.dataDir);
    }

    // Report the interceptor startup outcome once, including disabled or failed starts.
    await this.metricsWriter.start();

    // The native macOS menu bar app has its own switch.
    if (this.config.statusBar.enabled) {
      if (process.platform === 'darwin') {
        this.statusBarAppManager = new StatusBarAppManager({ dataDir: this.dataDir, packageVersion });
        await this.statusBarAppManager.syncDesiredState(true).catch(err => {
          logger.warn('status bar app start failed (non-fatal)', { error: String(err) });
        });
      }
    }

    this.isRunning = true;
    this.emit('started');
    logger.info('orchestrator started', {
      inputs: detectionEntries.length,
    });

    this.legacySlsFailedLogCleanupService = new LegacySlsFailedLogCleanupService(this.dataDir);
    this.legacySlsFailedLogCleanupService.start();
  }

  private async restoreRegisteredPiSdkWrappers(): Promise<void> {
    try {
      const restoredWrappers = await ensureRegisteredPiSdkWrappers(this.dataDir);
      if (restoredWrappers > 0) {
        logger.info('restored generated PI SDK Agent wrappers', { count: restoredWrappers });
      }
    } catch (err) {
      // Keep unrelated Agent integrations available when a retained PI SDK
      // registration cannot be restored. The registry helper already bounded
      // retries for transient lock contention; surface the final degradation
      // through both local diagnostics and the normal Pilot alarm pipeline.
      const registryBusy = isPiSdkRegistryBusyError(err);
      logger.error('failed to restore generated PI SDK Agent wrappers', {
        error: String(err),
        registryBusy,
      });
      this.alarmManager.record(
        'DEGRADED_STARTUP_ALARM',
        '2',
        registryBusy
          ? 'PI SDK Agent wrapper restore skipped because the registry remained busy after bounded retries'
          : 'PI SDK Agent wrapper restore failed during startup; inspect local Pilot logs and run agent doctor',
        { input_name: 'pi-coding-agent-log' },
      );
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    logger.info('stopping orchestrator');

    // Cancel signal work before the first shutdown await. An old poll may be
    // waiting on deployment I/O and must never restart the stopped watchdog.
    this.hookWatchdog?.stop();
    await this.stopHookInstallSignalWatch();

    try {
      await this.drainAndStopServices();
    } finally {
      // The last input batches and the OTLP drain can still resolve task links.
      await this.pipelineManager?.stop();
      this.pipelineManager = null;
    }

    this.isRunning = false;
    this.emit('stopped');
    logger.info('orchestrator stopped');
  }

  private async drainAndStopServices(): Promise<void> {
    await this.statusBarAppManager?.stop('orchestrator-shutdown').catch(err => {
      logger.warn('status bar app stop failed during orchestrator shutdown', { error: String(err) });
    });
    await this.dashboardServer?.stop();
    this.dashboardServer = null;
    this.runtimeWriter?.stop();
    this.updaterWatchdog?.stop();
    this.updaterWatchdog = null;
    this.legacySlsFailedLogCleanupService?.stop();
    this.legacySlsFailedLogCleanupService = null;
    this.logRetentionService?.stop();
    this.acpCorrelateRetentionService?.stop();
    await this.localWorkerActivationService?.stop();
    await this.deploymentManager?.stopWorkers();
    this.inputManager?.cancelPendingOutputs();
    await this.agentDiscoveryService?.stop();
    await this.inputManager?.stopAll();
    // Drain native requests before the worker's final checkpoint: enrichment
    // can still establish anonymous prompt ownership while inputs are stopping.
    await this.interceptorService?.stop().catch(err => {
      logger.warn('interceptor stop failed during orchestrator shutdown', { error: String(err) });
    });
    try {
      if (this.interceptorService?.getStatus) this.lastInterceptorStatus = await this.interceptorService.getStatus();
    } catch {
      this.lastInterceptorStatus = unavailableInterceptorStatus(this.config.interceptor.mode === 'all');
      logger.warn('final interceptor status unavailable');
    }
    // The runtime writer has exited; stop has also saved any unconfirmed mirror bindings.
    this.interceptorService = null;
    this.verdictStore = null;
    const finalLocalSummary = this.metricsSummaryWriter?.stop().catch(err => {
      logger.warn('local metrics summary stop failed during orchestrator shutdown', { error: String(err) });
    });
    try {
      // The final dataflow window must see the drained entries while the
      // flusher counters are still available.
      try {
        await this.metricsWriter?.stop();
      } catch (err) {
        logger.warn('metrics writer stop failed during orchestrator shutdown', {
          error: String(err),
        });
      }
      await this.flusher?.shutdown();
      await this.stateStore?.save();
      await this.stateStore?.compact();
    } finally {
      // Wait for the local snapshot even when the flusher or checkpoint fails.
      await finalLocalSummary;
    }
  }

  getInputManager(): InputManager {
    return this.inputManager;
  }

  private async readInterceptorStatus(): Promise<InterceptorStatus> {
    if (this.interceptorService?.getStatus) return this.interceptorService.getStatus();
    return this.lastInterceptorStatus ?? unavailableInterceptorStatus(this.config.interceptor.mode === 'all');
  }

  getAgentControlManager(): AgentControlManager {
    return this.agentControlManager;
  }

  getAgentDiscoveryService(): AgentDiscoveryService {
    return this.agentDiscoveryService;
  }

  getDeploymentManager(): DeploymentManager {
    return this.deploymentManager;
  }

  /**
   * Set a fallback user id (typically resolved asynchronously).
   */
  setUserId(userId: string): void {
    this.inputManager?.setUserId(userId);
  }

  private scopeAllows(agentId: string): boolean {
    if (this.deploymentScope !== 'recorded') return true;
    // Both edition listeners belong to the same physical settings/Hook owner.
    if (agentId === ClientType.CodeBuddyIdeIntl) agentId = ClientType.CodeBuddyIde;
    return this.recordedAgentIds.has(agentId);
  }

  private async refreshDeploymentScope(cancelled: () => boolean = () => false): Promise<void> {
    const result = await readJsonFile<HookInstallReport>(hookInstallResultPath(this.dataDir));
    if (cancelled()) return;
    this.deploymentScope = resolveDeploymentScope(readContainerIdentity(), result);
    this.recordedAgentIds = this.deploymentScope === 'recorded'
      ? this.allowListForRecorded(result)
      : new Set();
    await this.relayHookInstallAlarm(result, cancelled);
  }

  /** Named successes, plus image-build records. Daemon records from a raced deployAll stay out. */
  private allowListForRecorded(result: HookInstallReport | null): Set<string> {
    const allowed = new Set<string>();
    for (const agent of result?.agents ?? []) {
      if (agent.status === 'ok' || agent.status === 'up-to-date') allowed.add(agent.id);
    }
    for (const def of this.deploymentManager.getDefinitions()) {
      if (this.deploymentManager.recordInstalledBy(def.id) === 'build') allowed.add(def.id);
    }
    return allowed;
  }

  private async relayHookInstallAlarm(result: HookInstallReport | null, cancelled: () => boolean = () => false): Promise<void> {
    if (cancelled() || !shouldRelayHookInstallAlarm(result, this.relayedHookInstallAlarms) || !result) return;
    const marked = await markHookInstallAlarmSent(hookInstallResultPath(this.dataDir), result.ts);
    if (marked === 'stale') return;
    this.relayedHookInstallAlarms.add(hookInstallAlarmKey(result));
    if (marked !== 'marked') return;
    const failed = result.agents.filter(agent => agent.status === 'failed').map(agent => agent.id).join(',');
    this.alarmManager.record(
      'HOOK_INSTALL_ALARM',
      '2',
      `hook install failed identity=${result.identity} ts=${result.ts} agents=${failed}`,
    );
  }

  /**
   * Remove daemon records that raced ahead of a named install, and agents this
   * named result no longer counts as installed. A later install keeps earlier
   * successes in the result file, so those ids stay in the allow list and are
   * not uninstalled. Build records are in the allow list as well.
   */
  private async reconcileRecordedAgents(cancelled: () => boolean = () => false): Promise<void> {
    if (this.deploymentScope !== 'recorded') return;
    for (const def of this.deploymentManager.getDefinitions()) {
      if (cancelled()) return;
      if (!this.deploymentManager.hasRecord(def.id)) continue;
      if (this.recordedAgentIds.has(def.id)) continue;
      if (this.deploymentManager.recordInstalledBy(def.id) === 'build') continue;
      try {
        await this.deploymentManager.undeployAgent(def);
      } catch (err) {
        logger.warn('failed to remove agent outside recorded scope', { agentId: def.id, error: String(err) });
      }
    }
    if (cancelled()) return;
    await this.agentDiscoveryService?.refresh('recorded-scope');
  }

  private startHookInstallSignalWatch(): void {
    const signal = hookInstallSignalPath(this.dataDir);
    const epoch = ++this.hookInstallSignalEpoch;
    const tick = () => { void this.pollHookInstallSignal(signal, epoch); };
    tick();
    this.hookInstallSignalTimer = setInterval(tick, 1000);
    this.hookInstallSignalTimer.unref?.();
  }

  private async stopHookInstallSignalWatch(): Promise<void> {
    this.hookInstallSignalEpoch++;
    if (this.hookInstallSignalTimer) clearInterval(this.hookInstallSignalTimer);
    this.hookInstallSignalTimer = null;
    const inFlight = this.hookInstallSignalPoll;
    this.hookInstallSignalPoll = null;
    if (!inFlight) return;
    // The current filesystem operation may be stalled. Drain it when possible,
    // but keep collector shutdown bounded; the epoch invalidates its continuation.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        inFlight,
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 5000); timeout.unref?.(); }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private pollHookInstallSignal(signal: string, epoch = this.hookInstallSignalEpoch): Promise<void> {
    if (epoch !== this.hookInstallSignalEpoch) return Promise.resolve();
    if (this.hookInstallSignalPoll) return this.hookInstallSignalPoll;
    const poll = this.handleHookInstallSignal(signal, epoch);
    this.hookInstallSignalPoll = poll;
    const clear = () => { if (this.hookInstallSignalPoll === poll) this.hookInstallSignalPoll = null; };
    void poll.then(clear, clear);
    return poll;
  }

  private async handleHookInstallSignal(signal: string, epoch: number): Promise<void> {
    const cancelled = () => epoch !== this.hookInstallSignalEpoch;
    let mtime = 0;
    try {
      mtime = fsSync.statSync(signal).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.hookInstallSignalMtime) return;
    try {
      await this.deploymentManager.reloadState();
      if (cancelled()) return;
      await this.refreshDeploymentScope(cancelled);
      if (cancelled()) return;
      await this.syncCodeBuddyHookRoutes();
      if (cancelled()) return;
      await this.reconcileRecordedAgents(cancelled);
      if (cancelled()) return;
      if (this.hookWatchdog && this.currentHookWatchdogTargetKey() !== this.hookWatchdogTargetKey) {
        const next = this.createHookWatchdog();
        this.hookWatchdog.stop();
        this.hookWatchdog = next;
        this.hookWatchdog.start();
      }
      this.hookInstallSignalMtime = mtime;
    } catch (err) {
      logger.warn('hook install signal handling failed', { error: String(err) });
    }
  }

  /**
   * Build detection entries for agent definitions that haven't been deployed yet.
   * When a new agent is discovered at runtime, triggers deploySingle().
   */
  private buildDeployDetectionEntries(): AgentDetectionEntry[] {
    const defs = this.deploymentManager.getDefinitions();
    const entries: AgentDetectionEntry[] = [];

    for (const def of defs) {
      const watchPaths = def.detection.paths.map(p =>
        p.startsWith('~') ? resolveHome(p) : p,
      );
      if (watchPaths.length === 0) continue;

      const entryId = `deploy:${def.id}`;
      entries.push({
        id: entryId,
        type: 'deploy-detection',
        watchPaths,
        isAvailable: async () => {
          if (this.deploymentScope === 'recorded') return false;
          return this.deploymentManager.isAgentDetected(def);
        },
        enabled: () => this.isDeploymentGatedEnabled(def.id),
        start: async () => {
          if (this.deploymentScope === 'recorded') return;
          logger.info('new agent discovered, deploying', { agentId: def.id });
          await this.deploymentManager.deploySingle(def);
        },
        stop: async () => {},
        pollIntervalMs: 300_000,
      });
    }

    return entries;
  }

  private currentHookWatchdogTargetKey(): string {
    return JSON.stringify(this.deploymentManager.getDefinitions().filter(def => def.hook).map(def => {
      const hook = this.deploymentManager.effectiveDefinition(def).hook!;
      return [def.id, hook.scope ?? 'user', hook.settingsPath];
    }));
  }

  private createHookWatchdog(): HookWatchdog {
    const watchdog = new HookWatchdog(this.config.hookWatchdog, this.buildHookWatchdogTargets(), [
      ...HookWatchdog.defaultInterceptTargets(this.dataDir, id => this.isAgentGatedEnabled(id) && this.scopeAllows(id)),
      ...this.buildGrokBuildInterceptTargets(),
      ...this.buildPluginInjectInterceptTargets(),
      ...this.buildDirectoryPluginInterceptTargets(),
      ...this.buildCopilotPluginInterceptTargets(),
      ...this.buildDshYamlPatchInterceptTargets(),
    ]);
    this.hookWatchdogTargetKey = this.currentHookWatchdogTargetKey();
    return watchdog;
  }

  private buildHookWatchdogTargets(): PluginCheckTarget[] {
    const defs = this.deploymentManager.getDefinitions();
    const targets: PluginCheckTarget[] = [];

    for (const def of defs) {
      if (def.deployMode !== 'hook' || !def.hook) continue;
      // Grok Build uses snake_case event keys and a multi-file hook runtime.
      // Its exact config and asset checks run through a dedicated intercept target.
      if (def.id === 'grok-build' || this.deploymentManager.effectiveDefinition(def).hook?.scope === 'system') continue;

      // Match the complete script path before stripping trailing event arguments.
      const command = def.hook.hookCommand;
      const script = command.match(/^(?:"([^"]+\.(?:sh|ps1))"|(.+?\.(?:sh|ps1)))(?:\s+.*)?$/i);
      const scriptPath = script?.[1] ?? script?.[2] ?? command.split(/\s+/, 1)[0];
      const scriptName = (process.platform === 'win32' ? path.win32 : path).basename(scriptPath);
      targets.push({
        agentId: def.id,
        settingsPath: def.hook.settingsPath,
        settingsSyntax: def.hook.settingsSyntax,
        expectedHooks: def.hook.events,
        markers: [scriptName],
        // Runtime gate: a user who has turned this agent off (config.agents[id]
        // .enabled === false) must never have its hook re-injected. Evaluated on
        // each check so a config change takes effect without rebuilding targets.
        enabled: () => this.isDeploymentGatedEnabled(def.id),
        // A background repair may restore missing collection hooks, but must
        // not compete with another integration for interceptor hook position.
        repairFn: () => this.deploymentManager.deploySingle(def, {
          preserveInterceptorOrder: true,
        }).then(r => r.success),
        ...(def.id === 'codex' && def.hook.trustToml ? {
          changeWatchPath: resolveHome(def.hook.trustToml.configPath),
          // Reuse the deployment strategy's exact hook/trust inspection. The
          // watchdog only decides when to run it; it owns no TOML logic.
          needsRepairOnChange: () => this.deploymentManager.needsRedeploy(def),
        } : {}),
      });
    }

    return targets;
  }

  /** Native TOML and multi-file runtime checks cannot use a JSON watchdog. */
  private buildGrokBuildInterceptTargets(): InterceptCheckTarget[] {
    const pilotDir = this.resolvePilotDir();
    return this.deploymentManager.getDefinitions()
      .filter(def => supportsSystemTomlHooks(def.id) && def.hook
        && (def.id === 'grok-build' || this.deploymentManager.effectiveDefinition(def).hook?.scope === 'system'))
      .map(def => ({
        id: `hook:${def.id}`,
        enabled: () => this.isAgentGatedEnabled(def.id) && this.scopeAllows(def.id),
        precondition: () => this.deploymentManager.isAgentDetected(def),
        check: async () =>
          !(await this.deploymentManager.needsRedeploy(def))
          && await areSystemHookAssetsHealthy(def.id, pilotDir, this.dataDir),
        repair: async () => {
          await restoreSystemHookAssets(def.id, pilotDir, this.dataDir);
          const result = await this.deploymentManager.repairHookSettings(def);
          if (!result.success || await this.deploymentManager.needsRedeploy(def)) {
            throw new Error(result.error ?? `Failed to restore ${def.id} hook`);
          }
        },
        cleanup: async () => {
          if (!(await this.deploymentManager.undeployAgent(def))) {
            throw new Error(`Failed to remove ${def.id} hook`);
          }
        },
      }));
  }

  /**
   * Self-heal targets for plugin-inject agents (currently OpenCode).
   *
   * Unlike hook agents, these write a plugin spec into the agent's own config
   * file (not a shared settings.json), so they use the intercept mechanism:
   * an arbitrary check/repair pair rather than the hook-array-shaped
   * PluginCheckTarget. The intercept runner also gives us cooldown + a daily
   * repair cap, which bounds config rewrites (relevant because re-injecting
   * into a JSONC config strips comments).
   */
  private buildPluginInjectInterceptTargets(): InterceptCheckTarget[] {
    const defs = this.deploymentManager.getDefinitions();
    const targets: InterceptCheckTarget[] = [];

    for (const def of defs) {
      if (def.deployMode !== 'plugin-inject' || !def.pluginInject) continue;

      const pluginPath = this.resolvePluginSpecPath(def.pluginInject.pluginSpec);

      targets.push({
        id: `plugin-inject:${def.id}`,
        enabled: () => this.isAgentGatedEnabled(def.id) && this.scopeAllows(def.id),
        precondition: async () => {
          // Only self-heal when the plugin asset is actually deployed AND the
          // agent is present. Otherwise repair would inject a spec pointing at
          // a missing asset, or fail repeatedly when no config file exists.
          if (
            pluginPath
            && !(await fileExists(pluginPath))
            && !(await directoryExists(pluginPath))
          ) return false;
          return this.deploymentManager.isAgentDetected(def);
        },
        check: async () => {
          // Healthy == spec still present in the agent's config file.
          return !(await this.deploymentManager.needsRedeploy(def));
        },
        repair: async () => {
          const result = await this.deploymentManager.deploySingle(def);
          if (result.skipped && result.reason === 'not-detected') {
            throw new Error(`Agent disappeared before plugin repair for ${def.id}`);
          }
          if (!result.success) {
            throw new Error(result.error ?? `re-inject failed for ${def.id}`);
          }
        },
        cleanup: async () => {
          const removed = await this.deploymentManager.undeployAgent(def);
          if (!removed) throw new Error(`failed to remove injected plugin for ${def.id}`);
        },
      });
    }

    return targets;
  }

  private buildCopilotPluginInterceptTargets(): InterceptCheckTarget[] {
    if (process.platform === 'win32') return [];
    return this.deploymentManager.getDefinitions()
      .filter(def => def.deployMode === 'copilot-plugin' && def.copilotPlugin)
      .map(def => ({
        id: `copilot-plugin:${def.id}`,
        enabled: () => this.isAgentGatedEnabled(def.id),
        precondition: () => this.deploymentManager.isAgentDetected(def),
        check: async () => !(await this.deploymentManager.needsRedeploy(def)),
        repair: async () => {
          const result = await this.deploymentManager.deploySingle(def);
          if (!result.success || result.skipped) throw new Error(result.error ?? 'Copilot disappeared before plugin repair');
        },
        cleanup: async () => {
          if (!this.deploymentManager.hasRecord(def.id)) return;
          if (!(await this.deploymentManager.undeployAgent(def))) throw new Error('Copilot plugin cleanup incomplete');
        },
      }));
  }

  /** Self-heal managed native plugin directories, such as Hermes plugins. */
  private buildDirectoryPluginInterceptTargets(): InterceptCheckTarget[] {
    const defs = this.deploymentManager.getDefinitions();
    const targets: InterceptCheckTarget[] = [];

    for (const def of defs) {
      if (def.deployMode !== 'directory-plugin' || !def.directoryPlugin) continue;

      targets.push({
        id: `directory-plugin:${def.id}`,
        enabled: () => this.isAgentGatedEnabled(def.id) && this.scopeAllows(def.id),
        precondition: async () =>
          (await directoryExists(def.directoryPlugin!.sourceDir))
          && (await this.deploymentManager.isAgentDetected(def)),
        check: async () => !(await this.deploymentManager.needsRedeploy(def)),
        repair: async () => {
          const result = await this.deploymentManager.deploySingle(def);
          if (result.skipped && result.reason === 'not-detected') {
            throw new Error(`Agent disappeared before directory plugin repair for ${def.id}`);
          }
          if (!result.success) {
            throw new Error(result.error ?? `directory plugin repair failed for ${def.id}`);
          }
        },
        ...(def.id === 'hermes-agent' && def.directoryPlugin.hermesProfiles ? {
          cleanup: async () => {
            if (!this.deploymentManager.hasRecord(def.id)) return;
            if (!await this.deploymentManager.undeployAgent(def)) throw new Error('Hermes profile cleanup incomplete');
          },
        } : {}),
      });
    }

    return targets;
  }

  /** Self-heal the DSH YAML patch and its collection-enabled marker. */
  private buildDshYamlPatchInterceptTargets(): InterceptCheckTarget[] {
    const defs = this.deploymentManager.getDefinitions();
    const targets: InterceptCheckTarget[] = [];

    for (const def of defs) {
      if (def.deployMode !== 'dsh-yaml-patch' || !def.dshYamlPatch) continue;
      const pluginPath = resolveHome(def.dshYamlPatch.pluginSource);
      targets.push({
        id: `dsh-yaml-patch:${def.id}`,
        enabled: () => this.isAgentGatedEnabled(def.id) && this.scopeAllows(def.id),
        precondition: async () =>
          (await fileExists(pluginPath))
          && (await this.deploymentManager.isAgentDetected(def)),
        check: async () => !(await this.deploymentManager.needsRedeploy(def)),
        repair: async () => {
          const result = await this.deploymentManager.deploySingle(def);
          // Process discovery is intentionally best-effort. If DSH exits
          // between precondition() and repair(), deploySingle reports a
          // successful not-detected skip for deployAll compatibility. Surface
          // that transient miss here so the watchdog does not consume its
          // cooldown or daily repair budget without writing the patch.
          if (result.skipped && result.reason === 'not-detected') {
            throw new Error(`DSH disappeared before YAML patch repair for ${def.id}`);
          }
          if (!result.success) {
            throw new Error(result.error ?? `DSH YAML patch repair failed for ${def.id}`);
          }
        },
        cleanup: async () => {
          const removed = await this.deploymentManager.undeployAgent(def);
          if (!removed) throw new Error(`failed to remove DSH YAML patch for ${def.id}`);
        },
      });
    }

    return targets;
  }

  /**
   * Resolve a plugin spec to a local filesystem path for existence checks.
   * Returns null for non-file specs (e.g. npm package names), which skips the
   * plugin-asset precondition gate.
   */
  private resolvePluginSpecPath(spec: string): string | null {
    const resolved = spec.replace(/\$PILOT_DATA/g, this.dataDir);
    if (resolved.startsWith('file://')) return resolved.slice('file://'.length);
    return path.isAbsolute(resolved) ? resolved : null;
  }

  private async startPipelines(workspacePolicy: WorkspacePolicy): Promise<void> {
    if (!workspacePolicy.repositoryEnabled && (this.config.pipeline.enabled || this.config.pipeline.multica?.discoverLocalSources)) {
      this.pipelineManager = new PipelineManager({
        configDir: path.join(this.dataDir, 'configs', 'local'),
        stateDir: path.join(this.dataDir, 'state', 'pipeline'),
        failedLogDir: path.join(this.dataDir, 'logs', 'pipeline-failed'),
        dataDir: this.dataDir,
        pipelineConfig: this.config.pipeline,
        sls: this.config.flushers.sls,
        workspacePolicy,
        hostSn: this.config.hostSn,
        hostIdentityTags: this.config.hostIdentityTags,
      });
      await this.pipelineManager.start();
    } else {
      logger.info('pipeline subsystem disabled, skipping');
    }
  }

  private async buildFlusher(pilotVersion: string, resolveMulticaTask: ResolveTask): Promise<BaseFlusher> {
    const flushers: BaseFlusher[] = [];
    const cfg = this.config.flushers;

    if (cfg.sls?.enabled && this.config.collectLog !== false) {
      const r = new SlsFlusher(cfg.sls, this.dataDir, pilotVersion, this.config.hostSn, this.config.hostIdentityTags);
      await r.start().catch(err => logger.warn('sls flusher start failed', { error: String(err) }));
      flushers.push(r);
    }

    if (cfg.jsonl?.enabled) {
      const r = new JsonlFlusher(cfg.jsonl);
      await r.start().catch(err => logger.warn('jsonl flusher start failed', { error: String(err) }));
      flushers.push(r);
    }

    if (cfg.http?.enabled) {
      const r = new HttpFlusher(cfg.http);
      await r.start().catch(err => logger.warn('http flusher start failed', { error: String(err) }));
      flushers.push(r);
    }

    try {
      const otlpTraceCfg = buildOtlpTraceConfig(this.config);
      if (otlpTraceCfg?.enabled && otlpTraceCfg.endpoints.length > 0) {
        const { OtlpTraceFlusher } = await import('../flushers/otlp-trace-flusher.js');
        const { CodexTurnJournal } = await import('../flushers/codex-turn-journal.js');
        const r = new OtlpTraceFlusher(
          { ...otlpTraceCfg, dataDir: this.dataDir },
          this.globalAttributesProvider,
          undefined,
          new CodexTurnJournal(path.join(this.dataDir, 'logs', 'codex-pending-turns'), 10_000,
            ['codex', 'claude-code', 'hermes', 'openclaw', 'antigravity', 'antigravity-cli', 'trae-agent']),
          entries => this.inputManager!.prepareRestoredEntries(entries),
          sourceToken => this.inputManager!.confirmHermesSourceDrained(sourceToken),
          resolveMulticaTask,
        );
        await r.start();
        this.maintainCodexRollouts = probe => r.maintainCodexRollouts(probe);
        flushers.push(r);
      }
    } catch (err) {
      // Losing a retained Codex turn is not a malformed-config fallback.
      if ((err as Error)?.name === 'CodexTurnJournalError') throw err;
      // Never let a malformed trace config take down the other flushers.
      logger.warn('OtlpTraceFlusher unavailable, skipping', { error: String(err) });
    }

    if (flushers.length === 0) {
      logger.warn('no flushers enabled, collected events will not be exported');
    }

    return flushers.length === 1 ? flushers[0] : new MultiFlusher(flushers);
  }

  /**
   * Install hook scripts into agent configuration files.
   * Only installs if the target agent is present on disk.
   */
  private async installHooks(): Promise<void> {
    const hookManager = new HookManager(
      path.join(this.dataDir, 'hooks'),
      path.join(this.dataDir, 'logs'),
    );

    // --- Cursor hooks ---
    const cursorDir = resolveHome('~/.cursor');
    if (await directoryExists(cursorDir)) {
      const cursorHooksPath = resolveHome('~/.cursor/hooks.json');
      const existing = await readJsonFile<Record<string, unknown>>(cursorHooksPath);
      if (!existing) {
        await writeJsonFile(cursorHooksPath, { version: 1, hooks: {} });
      } else if (existing.version === undefined) {
        existing.version = 1;
        await writeJsonFile(cursorHooksPath, existing);
      }

      const defs = HookManager.buildCursorHooks(this.dataDir);
      for (const def of defs) {
        const installed = await hookManager.isHookInstalled(def);
        if (!installed) {
          const ok = await hookManager.installHook(def);
          if (ok) {
            const event = def.hookJsonPath[def.hookJsonPath.length - 1];
            logger.info('cursor hook registered', { event });
          } else {
            this.alarmManager.record('HOOK_INSTALL_ALARM', '2',
              `cursor hook install failed: ${def.hookJsonPath.join('.')}`,
              { input_name: 'cursor-hook' });
          }
        }
      }
    }

    // --- Qoder CLI hooks ---
    // The hook writes the JSONL that qoder-trace merges, so availability is the
    // same `~/.qoder` probe the trace input uses; keep them reading from one
    // definition so the hook cannot be skipped for an agent we then collect.
    const qoderCliAvailable = await QoderTraceInput.checkAvailability();
    if (qoderCliAvailable) {
      const defs = HookManager.buildQoderCliHooks(this.dataDir);
      for (const def of defs) {
        const installed = await hookManager.isHookInstalled(def);
        if (!installed) {
          const ok = await hookManager.installHook(def);
          if (ok) {
            const event = def.hookJsonPath[def.hookJsonPath.length - 1];
            logger.info('qoder-cli hook registered', { event });
          } else {
            this.alarmManager.record('HOOK_INSTALL_ALARM', '2',
              `qoder-cli hook install failed: ${def.hookJsonPath.join('.')}`,
              { input_name: 'qoder-trace' });
          }
        }
      }
    }

    const qoderWorkAvailable = await QoderWorkInput.checkAvailability();
    if (qoderWorkAvailable) {
      const defs = HookManager.buildQoderWorkHooks(this.dataDir);
      for (const def of defs) {
        const installed = await hookManager.isHookInstalled(def);
        if (!installed) {
          const ok = await hookManager.installHook(def);
          if (ok) {
            const event = def.hookJsonPath[def.hookJsonPath.length - 1];
            logger.info('qoder-work hook registered', { event });
          } else {
            this.alarmManager.record('HOOK_INSTALL_ALARM', '2',
              `qoder-work hook install failed: ${def.hookJsonPath.join('.')}`,
              { input_name: 'qoder-work' });
          }
        }
      }
    }

    const qoderWorkCNAvailable = await directoryExists(resolveHome('~/.qoderworkcn'));
    if (qoderWorkCNAvailable) {
      const defs = HookManager.buildQoderWorkCNHooks(this.dataDir);
      for (const def of defs) {
        const installed = await hookManager.isHookInstalled(def);
        if (!installed) {
          const ok = await hookManager.installHook(def);
          if (ok) {
            const event = def.hookJsonPath[def.hookJsonPath.length - 1];
            logger.info('qoder-work-cn hook registered', { event });
          } else {
            this.alarmManager.record('HOOK_INSTALL_ALARM', '2',
              `qoder-work-cn hook install failed: ${def.hookJsonPath.join('.')}`,
              { input_name: 'qoder-work-cn' });
          }
        }
      }
    }

    const qwenWorkCNAvailable = await QwenWorkCNInput.checkAvailability();
    if (qwenWorkCNAvailable) {
      const defs = HookManager.buildQwenWorkCNHooks(this.dataDir);
      for (const def of defs) {
        const installed = await hookManager.isHookInstalled(def);
        if (!installed) {
          const ok = await hookManager.installHook(def);
          if (ok) {
            logger.info('qwen-work-cn hook registered');
          } else {
            this.alarmManager.record('HOOK_INSTALL_ALARM', '2',
              'qwen-work-cn hook install failed',
              { input_name: 'qwen-work-cn' });
          }
        }
      }
    }
  }

  /**
   * Register all built-in inputs. Returns detection entries for the
   * AgentDiscoveryService.
   *
   * To add a new agent: create a input class, add registration here.
   */
  private async registerAllInputs(): Promise<AgentDetectionEntry[]> {
    const entries: AgentDetectionEntry[] = [];
    const listenerCfg = this.config.listeners;

    // --- Qoder Work CN Trace (multi-source merge, supersedes hook/log/sqlite) ---
    const qoderWorkTraceInput = new QoderWorkTraceInput({
      stateStore: this.stateStore,
      logDir: path.join(this.dataDir, 'logs', 'qoder-work', 'history'),
      pollIntervalMs: listenerCfg['qoder-work-trace']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkTraceInput);
    const qoderWorkTraceEnabled = () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-trace']) &&
      this.agentControlManager.resolveEnabled(
        'qoder-work-trace',
        listenerCfg['qoder-work-trace']?.enabled ?? true,
      );
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkTraceInput, {
        watchPaths: QoderWorkTraceInput.getWatchPaths(),
        isAvailable: QoderWorkTraceInput.checkAvailability,
        enabled: qoderWorkTraceEnabled,
        pollIntervalMs: listenerCfg['qoder-work-trace']?.pollInterval,
      }),
    );

    // QoderCN trace input mutual exclusion closure
    const qoderCnTraceEnabled = () =>
      this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-cn-trace']) &&
      this.agentControlManager.resolveEnabled(
        'qoder-cn-trace',
        listenerCfg['qoder-cn-trace']?.enabled ?? true,
      );

    // --- QoderCN (SQLite token usage polling, fallback when trace is disabled) ---
    const qoderCnSqliteInput = new QoderCnSqliteInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['qoder-cn-sqlite']?.pollInterval });
    this.inputManager.registerInput(qoderCnSqliteInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderCnSqliteInput, {
        watchPaths: QoderCnSqliteInput.getWatchPaths(),
        isAvailable: QoderCnSqliteInput.checkAvailability,
        enabled: () => this.config.privacy?.includeRepositories === undefined && !qoderCnTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-cn-sqlite']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-cn-sqlite',
            listenerCfg['qoder-cn-sqlite']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-cn-sqlite']?.pollInterval,
      }),
    );

    // --- QoderCN (IDE snapshot — file history + ai_tracker) — disabled when qoder-cn-trace is enabled ---
    const qoderCnInput = new QoderCnInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['qoder-cn']?.pollInterval });
    this.inputManager.registerInput(qoderCnInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderCnInput, {
        watchPaths: QoderCnInput.getWatchPaths(),
        isAvailable: QoderCnInput.checkAvailability,
        enabled: () => this.config.privacy?.includeRepositories === undefined && !qoderCnTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-cn']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-cn',
            listenerCfg['qoder-cn']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-cn']?.pollInterval,
      }),
    );

    // --- QoderCN Trace (multi-source merge, supersedes sqlite/ide) ---
    const qoderCnLogDir = path.join(this.dataDir, 'logs', 'qoder-cn', 'history');
    const qoderCnAgentCfg = this.config.agents['qoder-cn'] ?? { captureMessageContent: true };
    const qoderCnTraceInput = new QoderCnTraceInput({
      stateStore: this.stateStore,
      dataDir: this.dataDir,
      logDir: qoderCnLogDir,
      pollIntervalMs: listenerCfg['qoder-cn-trace']?.pollInterval,
      multimodal: {
        enabled: !!this.multimodalProcessor && isAgentMultimodalEnabled('qoder-cn', qoderCnAgentCfg),
        uploadMode: qoderCnAgentCfg.multimodal?.uploadMode ?? 'none',
        allowedRootPaths: qoderCnAgentCfg.multimodal?.allowedRootPaths,
        ...(this.multimodalProcessor ? { processor: this.multimodalProcessor } : {}),
      },
    });
    this.inputManager.registerInput(qoderCnTraceInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderCnTraceInput, {
        watchPaths: QoderCnTraceInput.getWatchPaths(),
        isAvailable: QoderCnTraceInput.checkAvailability,
        enabled: qoderCnTraceEnabled,
        pollIntervalMs: listenerCfg['qoder-cn-trace']?.pollInterval,
      }),
    );

    // --- Qoder Work (Hook JSONL) — disabled when CN trace is active ---
    const qoderWorkLogDir = path.join(this.dataDir, 'logs', 'qoder-work', 'history');
    const qoderWorkInput = new QoderWorkInput({
      stateStore: this.stateStore,
      logDir: qoderWorkLogDir,
      pollIntervalMs: listenerCfg['qoder-work']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkInput, {
        watchPaths: QoderWorkInput.getWatchPaths(),
        isAvailable: QoderWorkInput.checkAvailability,
        enabled: () => !qoderWorkTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work',
            listenerCfg['qoder-work']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work']?.pollInterval,
      }),
    );

    // --- Qoder Work (SDK Log tail) — disabled when CN trace is active ---
    const qoderWorkLogInput = new QoderWorkLogInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['qoder-work-log']?.pollInterval });
    this.inputManager.registerInput(qoderWorkLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkLogInput, {
        watchPaths: QoderWorkLogInput.getWatchPaths(),
        isAvailable: QoderWorkLogInput.checkAvailability,
        enabled: () => !qoderWorkTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-log']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work-log',
            listenerCfg['qoder-work-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work-log']?.pollInterval,
      }),
    );

    // --- Qoder Work (SQLite agents.db) — disabled when CN trace is active ---
    const qoderWorkSqliteInput = new QoderWorkSqliteInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['qoder-work-sqlite']?.pollInterval });
    this.inputManager.registerInput(qoderWorkSqliteInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkSqliteInput, {
        watchPaths: QoderWorkSqliteInput.getWatchPaths(),
        isAvailable: QoderWorkSqliteInput.checkAvailability,
        enabled: () => !qoderWorkTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-sqlite']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work-sqlite',
            listenerCfg['qoder-work-sqlite']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work-sqlite']?.pollInterval,
      }),
    );

    // --- Qoder Work CN ---
    const qoderWorkCNDataRoot = resolveQoderWorkRoot('cn');
    const qoderWorkCNLogDir = path.join(this.dataDir, 'logs', 'qoder-work-cn', 'history');
    const qoderWorkCNDetectionPath = resolveHome('~/.qoderworkcn');

    // --- Qoder Work CN (Trace: SDK Log + SQLite aggregation) ---
    const qoderWorkCNTraceInput = new QoderWorkCNTraceInput({
      stateStore: this.stateStore,
      agentType: ClientType.QoderWorkCN,
      dataRoot: qoderWorkCNDataRoot,
      pollIntervalMs: listenerCfg['qoder-work-cn-trace']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkCNTraceInput);
    const qoderWorkCNTraceEnabled = () =>
      this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-cn-trace']) &&
      this.agentControlManager.resolveEnabled(
        'qoder-work-cn-trace',
        listenerCfg['qoder-work-cn-trace']?.enabled ?? true,
      );
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkCNTraceInput, {
        watchPaths: [path.join(qoderWorkCNDataRoot, 'logs')],
        isAvailable: () => directoryExists(path.join(qoderWorkCNDataRoot, 'logs')),
        enabled: qoderWorkCNTraceEnabled,
        pollIntervalMs: listenerCfg['qoder-work-cn-trace']?.pollInterval,
      }),
    );

    // --- Qoder Work CN (Hook JSONL) — disabled when CN trace is active ---
    const qoderWorkCNHookInput = new QoderWorkInput({
      stateStore: this.stateStore,
      agentType: ClientType.QoderWorkCN,
      logDir: qoderWorkCNLogDir,
      pollIntervalMs: listenerCfg['qoder-work-cn-hook']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkCNHookInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkCNHookInput, {
        watchPaths: [qoderWorkCNDetectionPath],
        isAvailable: () => directoryExists(qoderWorkCNDetectionPath),
        enabled: () => !qoderWorkCNTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-cn-hook']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work-cn-hook',
            listenerCfg['qoder-work-cn-hook']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work-cn-hook']?.pollInterval,
      }),
    );

    // --- Qoder Work CN (SDK Log tail) — disabled when CN trace is active ---
    const qoderWorkCNLogInput = new QoderWorkLogInput({
      stateStore: this.stateStore,
      agentType: ClientType.QoderWorkCN,
      dataRoot: qoderWorkCNDataRoot,
      pollIntervalMs: listenerCfg['qoder-work-cn-log']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkCNLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkCNLogInput, {
        watchPaths: [path.join(qoderWorkCNDataRoot, 'logs')],
        isAvailable: () => directoryExists(path.join(qoderWorkCNDataRoot, 'logs')),
        enabled: () => !qoderWorkCNTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-cn-log']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work-cn-log',
            listenerCfg['qoder-work-cn-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work-cn-log']?.pollInterval,
      }),
    );

    // --- Qoder Work CN (SQLite agents.db) — disabled when CN trace is active ---
    const qoderWorkCNSqliteInput = new QoderWorkSqliteInput({
      stateStore: this.stateStore,
      agentType: ClientType.QoderWorkCN,
      dataRoot: qoderWorkCNDataRoot,
      pollIntervalMs: listenerCfg['qoder-work-cn-sqlite']?.pollInterval,
    });
    this.inputManager.registerInput(qoderWorkCNSqliteInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderWorkCNSqliteInput, {
        watchPaths: [path.join(qoderWorkCNDataRoot, 'data')],
        isAvailable: () => fileExists(path.join(qoderWorkCNDataRoot, 'data', 'agents.db')),
        enabled: () => !qoderWorkCNTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-work-cn-sqlite']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-work-cn-sqlite',
            listenerCfg['qoder-work-cn-sqlite']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-work-cn-sqlite']?.pollInterval,
      }),
    );

    const qwenWorkCNLogDir = path.join(this.dataDir, 'logs', 'qwen-work-cn', 'history');
    const qwenWorkCNSegmentsRoot = resolveHome('~/.qwenworkcn/logs/sessions');
    const qwenWorkCNAgentCfg = this.config.agents['qwen-work-cn'] ?? {};
    const qwenWorkCNMultimodalEnabled = !!this.multimodalProcessor
      && isAgentMultimodalEnabled('qwen-work-cn', qwenWorkCNAgentCfg);
    const qwenWorkCNTraceInput = new QwenWorkCNTraceInput({
      stateStore: this.stateStore,
      logDir: qwenWorkCNLogDir,
      segmentsRoot: qwenWorkCNSegmentsRoot,
      pollIntervalMs: listenerCfg['qwen-work-cn-trace']?.pollInterval,
      multimodal: {
        enabled: qwenWorkCNMultimodalEnabled,
        uploadMode: qwenWorkCNAgentCfg.multimodal?.uploadMode ?? 'none',
        allowedRootPaths: qwenWorkCNAgentCfg.multimodal?.allowedRootPaths,
        ...(this.multimodalProcessor ? { processor: this.multimodalProcessor } : {}),
      },
    });
    this.inputManager.registerInput(qwenWorkCNTraceInput);
    const qwenWorkCNTraceEnabled = () =>
      this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qwen-work-cn-trace']) &&
      this.agentControlManager.resolveEnabled(
        'qwen-work-cn-trace',
        listenerCfg['qwen-work-cn-trace']?.enabled ?? true,
      );
    entries.push(
      this.inputManager.buildDetectionEntry(qwenWorkCNTraceInput, {
        watchPaths: QwenWorkCNTraceInput.getWatchPaths({
          logDir: qwenWorkCNLogDir,
          segmentsRoot: qwenWorkCNSegmentsRoot,
        }),
        isAvailable: QwenWorkCNTraceInput.checkAvailability,
        enabled: qwenWorkCNTraceEnabled,
        pollIntervalMs: listenerCfg['qwen-work-cn-trace']?.pollInterval,
      }),
    );

    // Keep the standalone Hook listener as an explicit fallback when the
    // richer trace merger is disabled. This mirrors the QoderWorkCN lifecycle
    // and makes the qwen-work-cn-hook listener setting effective.
    const qwenWorkCNHookInput = new QwenWorkCNInput({
      stateStore: this.stateStore,
      logDir: qwenWorkCNLogDir,
      pollIntervalMs: listenerCfg['qwen-work-cn-hook']?.pollInterval,
    });
    this.inputManager.registerInput(qwenWorkCNHookInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qwenWorkCNHookInput, {
        watchPaths: [qwenWorkCNLogDir],
        isAvailable: QwenWorkCNInput.checkAvailability,
        enabled: () => this.config.privacy?.includeRepositories === undefined && !qwenWorkCNTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qwen-work-cn-hook']) &&
          this.agentControlManager.resolveEnabled(
            'qwen-work-cn-hook',
            listenerCfg['qwen-work-cn-hook']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qwen-work-cn-hook']?.pollInterval,
      }),
    );

    const qwenWorkCNSqliteInput = new QwenWorkCNSqliteInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['qwen-work-cn-sqlite']?.pollInterval });
    this.inputManager.registerInput(qwenWorkCNSqliteInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qwenWorkCNSqliteInput, {
        watchPaths: QwenWorkCNSqliteInput.getWatchPaths(),
        isAvailable: QwenWorkCNSqliteInput.checkAvailability,
        enabled: () => this.config.privacy?.includeRepositories === undefined && !qwenWorkCNTraceEnabled() &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qwen-work-cn-sqlite']) &&
          this.agentControlManager.resolveEnabled(
            'qwen-work-cn-sqlite',
            listenerCfg['qwen-work-cn-sqlite']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qwen-work-cn-sqlite']?.pollInterval,
      }),
    );

    // Collaboration messages are a separate IM projection and do not use Stop hooks.
    const qwenWorkCNCollaborationInput = new QwenWorkCNCollaborationInput({
      stateStore: this.stateStore,
      pollIntervalMs: listenerCfg['qwen-work-cn-collaboration']?.pollInterval,
      includeConversationIds: listenerCfg['qwen-work-cn-collaboration']?.includeConversationIds,
    });
    this.inputManager.registerInput(qwenWorkCNCollaborationInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qwenWorkCNCollaborationInput, {
        watchPaths: QwenWorkCNCollaborationInput.getWatchPaths(),
        isAvailable: QwenWorkCNCollaborationInput.checkAvailability,
        enabled: () => this.config.privacy?.includeRepositories === undefined &&
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qwen-work-cn-collaboration']) &&
          this.agentControlManager.resolveEnabled(
            'qwen-work-cn-collaboration',
            listenerCfg['qwen-work-cn-collaboration']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qwen-work-cn-collaboration']?.pollInterval,
      }),
    );

    // --- Qoder Trace (sole Qoder collection path: merges hook JSONL, native
    // session segments and SQLite token usage into one turn-buffered trace) ---
    const qoderCliLogDir = path.join(this.dataDir, 'logs', 'qoder', 'history');
    const qoderAgentCfg = this.config.agents.qoder ?? { captureMessageContent: true };
    const qoderMultimodalEnabled = !!this.multimodalProcessor
      && isAgentMultimodalEnabled('qoder', qoderAgentCfg);
    const qoderTraceInput = new QoderTraceInput({
      stateStore: this.stateStore,
      resolveTraceContext: entries => this.inputManager.stampTraceContext(entries),
      dataDir: this.dataDir,
      logDir: qoderCliLogDir,
      pollIntervalMs: listenerCfg['qoder-trace']?.pollInterval,
      multimodal: {
        enabled: qoderMultimodalEnabled,
        uploadMode: qoderAgentCfg.multimodal?.uploadMode ?? 'none',
        allowedRootPaths: qoderAgentCfg.multimodal?.allowedRootPaths,
        ...(this.multimodalProcessor ? { processor: this.multimodalProcessor } : {}),
      },
    });
    this.inputManager.registerInput(qoderTraceInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qoderTraceInput, {
        watchPaths: QoderTraceInput.getWatchPaths(),
        isAvailable: QoderTraceInput.checkAvailability,
        // No fallback listener behind this one any more: disabling qoder-trace
        // disables Qoder collection outright, which is deliberate — the former
        // hook/session/sqlite listeners produced a second, competing turn stream
        // for the same session.
        enabled: () =>
          this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qoder-trace']) &&
          this.agentControlManager.resolveEnabled(
            'qoder-trace',
            listenerCfg['qoder-trace']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qoder-trace']?.pollInterval,
      }),
    );

    // --- Cursor Hook (Hook JSONL) ---
    const cursorHookLogDir = path.join(this.dataDir, 'logs', 'cursor', 'history');
    const cursorHookInput = new CursorHookInput({
      stateStore: this.stateStore,
      logDir: cursorHookLogDir,
      pollIntervalMs: listenerCfg['cursor-hook']?.pollInterval,
    });
    this.inputManager.registerInput(cursorHookInput);
    entries.push(
      this.inputManager.buildDetectionEntry(cursorHookInput, {
        watchPaths: [cursorHookLogDir],
        isAvailable: async () => directoryExists(cursorHookLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['cursor-hook']) &&
          this.agentControlManager.resolveEnabled(
            'cursor-hook',
            listenerCfg['cursor-hook']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['cursor-hook']?.pollInterval,
      }),
    );

    // --- Claude Code Log (OTel plugin JSONL) ---
    const claudeCodeLogDir = this.resolveClaudeCodeLogDir();
    const claudeCodePendingStopsDir = ClaudeCodeLogInput.pendingStopsDir(this.dataDir);
    const claudeCodeLogInput = new ClaudeCodeLogInput({
      stateStore: this.stateStore,
      dataDir: this.dataDir,
      logDir: claudeCodeLogDir,
      nativeOtlpEndpoint: listenerCfg['claude-code-log']?.nativeOtlpEndpoint,
      pollIntervalMs: listenerCfg['claude-code-log']?.pollInterval,
    });
    this.inputManager.registerInput(claudeCodeLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(claudeCodeLogInput, {
        watchPaths: [claudeCodeLogDir, claudeCodePendingStopsDir],
        isAvailable: async () => claudeCodeLogInput.nativeEnabled || (await directoryExists(claudeCodeLogDir)) || directoryExists(claudeCodePendingStopsDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['claude-code-log']) &&
          this.agentControlManager.resolveEnabled(
            'claude-code-log',
            listenerCfg['claude-code-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['claude-code-log']?.pollInterval,
      }),
    );

    // --- Grok Build Log (three-source transcript fusion via Hook JSONL) ---
    const grokBuildLogDir = path.join(this.dataDir, 'logs', 'grok-build');
    const grokBuildLogInput = new GrokBuildLogInput({
      stateStore: this.stateStore,
      logDir: grokBuildLogDir,
      pollIntervalMs: listenerCfg['grok-build-log']?.pollInterval,
    });
    this.inputManager.registerInput(grokBuildLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(grokBuildLogInput, {
        watchPaths: [grokBuildLogDir],
        isAvailable: async () => directoryExists(grokBuildLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['grok-build-log']) &&
          this.agentControlManager.resolveEnabled(
            'grok-build-log',
            listenerCfg['grok-build-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['grok-build-log']?.pollInterval,
      }),
    );

    // --- Kiro CLI Log (sqlite transcript + hook JSONL) ---
    const kiroCliLogDir = this.resolveKiroCliLogDir();
    // Eagerly create the log dir so kiro-cli-log's availability check
    // (directoryExists) passes on first boot. Without this, the input
    // never starts because the dir is only created later by the
    // delayedCollect subprocess — a chicken-egg problem.
    await ensureDir(kiroCliLogDir);
    const kiroCliLogInput = new KiroCliLogInput({
      stateStore: this.stateStore,
      logDir: kiroCliLogDir,
      pollIntervalMs: listenerCfg['kiro-cli-log']?.pollInterval,
    });
    this.inputManager.registerInput(kiroCliLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(kiroCliLogInput, {
        watchPaths: [kiroCliLogDir],
        isAvailable: async () => directoryExists(kiroCliLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['kiro-cli-log']) &&
          this.agentControlManager.resolveEnabled(
            'kiro-cli-log',
            listenerCfg['kiro-cli-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['kiro-cli-log']?.pollInterval,
      }),
    );

    // --- Kiro CLI Session (delayed sidecar scan, runs hook processor delayedCollect) ---
    const kiroCliHookProcessorPath = path.join(
      this.dataDir,
      'hooks',
      'kiro-cli-hook-processor.mjs',
    );
    const kiroCliSessionWatchPaths = KiroCliSessionInput.getWatchPaths(this.dataDir);
    const kiroCliSessionInput = new KiroCliSessionInput({
      stateStore: this.stateStore,
      hookProcessorPath: kiroCliHookProcessorPath,
      dataDir: this.dataDir,
      pollIntervalMs: listenerCfg['kiro-cli-session']?.pollInterval,
    });
    this.inputManager.registerInput(kiroCliSessionInput);
    entries.push(
      this.inputManager.buildDetectionEntry(kiroCliSessionInput, {
        watchPaths: kiroCliSessionWatchPaths,
        isAvailable: async () => KiroCliSessionInput.checkAvailability(kiroCliHookProcessorPath),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['kiro-cli-session']) &&
          this.agentControlManager.resolveEnabled(
            'kiro-cli-session',
            listenerCfg['kiro-cli-session']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['kiro-cli-session']?.pollInterval,
      }),
    );

    // --- Codex rollout transcript (completed and interrupted turns) ---
    const codexAgentCfg = this.config.agents.codex ?? { captureMessageContent: true };
    const codexMultimodalEnabled = !!this.multimodalProcessor
      && isAgentMultimodalEnabled('codex', codexAgentCfg);
    const codexWakeupDir = path.join(this.dataDir, 'state', 'codex', 'transcript-wakeups');
    const codexSpanContextDir = path.join(this.dataDir, 'state', 'codex', 'transcript-span-contexts');
    await ensureDir(codexWakeupDir);
    const codexTranscriptInput = new CodexTranscriptInput({
      toolCatalog: codexAgentCfg,
      maintainRollouts: this.maintainCodexRollouts,
      stateStore: this.stateStore,
      wakeupDir: codexWakeupDir,
      pollIntervalMs: listenerCfg['codex-transcript']?.pollInterval,
      spanContextDir: codexSpanContextDir,
      multimodal: {
        enabled: codexMultimodalEnabled,
        uploadMode: codexAgentCfg.multimodal?.uploadMode ?? 'none',
        ...(this.multimodalProcessor ? { processor: this.multimodalProcessor } : {}),
      },
    });
    this.inputManager.registerInput(codexTranscriptInput);
    entries.push(
      this.inputManager.buildDetectionEntry(codexTranscriptInput, {
        watchPaths: CodexTranscriptInput.getWatchPaths(codexWakeupDir),
        isAvailable: () => CodexTranscriptInput.checkAvailability(codexWakeupDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['codex-transcript']) &&
          this.agentControlManager.resolveEnabled(
            'codex-transcript',
            listenerCfg['codex-transcript']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['codex-transcript']?.pollInterval,
      }),
    );

    // --- Copilot CLI (session events.jsonl polling) ---
    const copilotLogInput = new CopilotLogInput({
      stateStore: this.stateStore,
      pollIntervalMs: listenerCfg['copilot-log']?.pollInterval,
      dataDir: this.config.dataDir,
    });
    this.inputManager.registerInput(copilotLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(copilotLogInput, {
        watchPaths: CopilotLogInput.getWatchPaths(),
        isAvailable: CopilotLogInput.checkAvailability,
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['copilot-log']) &&
          this.agentControlManager.resolveEnabled(
            'copilot-log',
            listenerCfg['copilot-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['copilot-log']?.pollInterval,
      }),
    );

    // --- OpenCode Log (event_t plugin JSONL) ---
    // Plugin-inject agents (opencode, qwen-code-cli) don't create their log dirs
    // during hook deployment (unlike cursor/claude/codex whose shell hooks mkdir -p).
    // Pre-create here so fs.watch in AgentDiscoveryService succeeds immediately,
    // avoiding a 5-minute polling fallback delay after fresh install with --purge.
    const opencodeLogDir = path.join(this.dataDir, 'logs', 'opencode');
    await ensureDir(opencodeLogDir);
    const opencodeLogInput = new OpenCodeLogInput({
      stateStore: this.stateStore,
      logDir: opencodeLogDir,
      pollIntervalMs: listenerCfg['opencode-log']?.pollInterval,
    });
    this.inputManager.registerInput(opencodeLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(opencodeLogInput, {
        watchPaths: [opencodeLogDir],
        isAvailable: async () => directoryExists(opencodeLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['opencode-log']) &&
          this.agentControlManager.resolveEnabled(
            'opencode-log',
            listenerCfg['opencode-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['opencode-log']?.pollInterval,
      }),
    );

    // --- Pi Coding Agent Log (Pi extension JSONL) ---
    const piCodingAgentLogDir = path.join(this.dataDir, 'logs', 'pi-coding-agent');
    await ensurePiCodingAgentLogDir(piCodingAgentLogDir);
    const piCodingAgentLogInput = new PiCodingAgentLogInput({
      stateStore: this.stateStore,
      logDir: piCodingAgentLogDir,
      pollIntervalMs: listenerCfg['pi-coding-agent-log']?.pollInterval,
      // The physical JSONL stream is shared by the built-in PI integration and
      // every registered high-level SDK Agent. Admission therefore has to be
      // checked against the identity on each record, not only once for the
      // shared input, or disabling one Agent would still export its records
      // while another PI integration keeps the input alive.
      agentEnabled: agentType => this.isAgentGatedEnabled(agentType),
    });
    this.inputManager.registerInput(piCodingAgentLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(piCodingAgentLogInput, {
        watchPaths: [piCodingAgentLogDir],
        isAvailable: async () => directoryExists(piCodingAgentLogDir),
        enabled: () => this.isAnyPiSdkAgentEnabled() &&
          this.agentControlManager.resolveEnabled(
            'pi-coding-agent-log',
            listenerCfg['pi-coding-agent-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['pi-coding-agent-log']?.pollInterval,
      }),
    );

    // --- MiMo Code Log (event_t plugin JSONL) ---
    // Plugin-inject agent (same shape as opencode). Pre-create log dir so
    // fs.watch in AgentDiscoveryService succeeds immediately after install.
    const mimoCodeLogDir = path.join(this.dataDir, 'logs', 'mimo-code');
    await ensureDir(mimoCodeLogDir);
    const mimoCodeLogInput = new MimoCodeLogInput({
      stateStore: this.stateStore,
      logDir: mimoCodeLogDir,
      pollIntervalMs: listenerCfg['mimo-code-log']?.pollInterval,
    });
    this.inputManager.registerInput(mimoCodeLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(mimoCodeLogInput, {
        watchPaths: [mimoCodeLogDir],
        isAvailable: async () => directoryExists(mimoCodeLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['mimo-code-log']) &&
          this.agentControlManager.resolveEnabled(
            'mimo-code-log',
            listenerCfg['mimo-code-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['mimo-code-log']?.pollInterval,
      }),
    );

    // --- Qwen Code CLI Log (transcript-driven hook JSONL) ---
    const qwenCodeCliLogDir = path.join(this.dataDir, 'logs', 'qwen-code-cli');
    // Pre-create log dir so fs.watch in AgentDiscoveryService succeeds immediately.
    await ensureDir(qwenCodeCliLogDir);
    const qwenCodeCliLogInput = new QwenCodeCliLogInput({
      stateStore: this.stateStore,
      logDir: qwenCodeCliLogDir,
      pollIntervalMs: listenerCfg['qwen-code-cli-log']?.pollInterval,
    });
    this.inputManager.registerInput(qwenCodeCliLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(qwenCodeCliLogInput, {
        watchPaths: [qwenCodeCliLogDir],
        isAvailable: async () => directoryExists(qwenCodeCliLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['qwen-code-cli-log']) &&
          this.agentControlManager.resolveEnabled(
            'qwen-code-cli-log',
            listenerCfg['qwen-code-cli-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['qwen-code-cli-log']?.pollInterval,
      }),
    );

    // --- OpenClaw Plugin Log (event_t plugin JSONL) ---
    const openClawPluginLogDir = path.join(this.dataDir, 'logs', 'openclaw');
    await ensureOpenClawPluginLogDir(openClawPluginLogDir);
    const openClawPluginInput = new OpenClawPluginInput({
      stateStore: this.stateStore,
      logDir: openClawPluginLogDir,
      pollIntervalMs: listenerCfg['openclaw-plugin-log']?.pollInterval,
    });
    this.inputManager.registerInput(openClawPluginInput);
    entries.push(
      this.inputManager.buildDetectionEntry(openClawPluginInput, {
        watchPaths: [openClawPluginLogDir],
        isAvailable: async () => directoryExists(openClawPluginLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['openclaw-plugin-log']) &&
          this.agentControlManager.resolveEnabled(
            'openclaw-plugin-log',
            listenerCfg['openclaw-plugin-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['openclaw-plugin-log']?.pollInterval,
      }),
    );

    // --- Hermes Agent (native Python directory plugin JSONL) ---
    const hermesLogDir = path.join(this.dataDir, 'logs', 'hermes-agent');
    await ensureDir(hermesLogDir);
    const hermesLogInput = new HermesLogInput({
      stateStore: this.stateStore,
      sessionDir: hermesLogDir,
      pollIntervalMs: listenerCfg['hermes-agent-log']?.pollInterval,
    });
    this.inputManager.registerInput(hermesLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(hermesLogInput, {
        watchPaths: [hermesLogDir],
        isAvailable: async () => directoryExists(hermesLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['hermes-agent-log']) &&
          this.agentControlManager.resolveEnabled(
            'hermes-agent-log',
            listenerCfg['hermes-agent-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['hermes-agent-log']?.pollInterval,
      }),
    );

    // --- TRAE-CN (Hook JSONL + best-effort ai-agent log aux source) ---
    const traeCnLogDir = path.join(this.dataDir, 'logs', 'trae-cn', 'history');
    await ensureDir(traeCnLogDir);
    const traeCnLogInput = new TraeCnLogInput({
      stateStore: this.stateStore,
      sessionDir: traeCnLogDir,
      captureMessageContent: this.config.agents['trae-cn']?.captureMessageContent === true,
      pollIntervalMs: listenerCfg['trae-cn-log']?.pollInterval,
    });
    this.inputManager.registerInput(traeCnLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(traeCnLogInput, {
        watchPaths: [traeCnLogDir],
        isAvailable: async () => directoryExists(traeCnLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['trae-cn-log']) &&
          this.agentControlManager.resolveEnabled(
            'trae-cn-log',
            listenerCfg['trae-cn-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['trae-cn-log']?.pollInterval,
      }),
    );

    // --- DeepSeek Harness (plugin-inject via YAML patch layer; BaseSessionInput consumer) ---
    const dshLogDir = path.join(this.dataDir, 'logs', 'dsh');
    await ensureDshLogDir(dshLogDir);
    const dshLogInput = new DshLogInput({
      stateStore: this.stateStore,
      sessionDir: dshLogDir,
      pollIntervalMs: listenerCfg['dsh-log']?.pollInterval,
    });
    this.inputManager.registerInput(dshLogInput);
    entries.push(
      this.inputManager.buildDetectionEntry(dshLogInput, {
        watchPaths: [dshLogDir],
        isAvailable: async () => directoryExists(dshLogDir),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['dsh-log']) &&
          this.agentControlManager.resolveEnabled(
            'dsh-log',
            listenerCfg['dsh-log']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['dsh-log']?.pollInterval,
      }),
    );

    // --- trae-agent (log-watch: trajectory JSON polling) ---
    // trae-agent's TrajectoryRecorder rewrites a trajectory JSON on every
    // record_* call; no shell hook is installed. The input reads the file,
    // dedups by step_number, and emits the 5-layer span tree via
    // assets/collectors/trae-agent/trajectory-converter.mjs.
    // P1-1: trae-agent defaults to a TIMESTAMPED `trajectory_<ts>.json` under a
    // CWD-relative `trajectories/` dir, so a single hardcoded path misses real
    // runs. Discovery processes every matching file oldest-first each cycle;
    // per-run checkpoints suppress already-consumed steps. Operators can override
    // via listeners['trae-agent-trajectory']:
    //   - workspaceRoot  → explicit project root and default trajectory directory
    //   - trajectoryDir  → override the directory to scan
    //   - trajectoryFile → pin one exact file (skips discovery; testing/advanced)
    // The converter path is the pilot install root + the per-agent asset subdir
    // so it resolves in both dev (project root) and installed
    // (dataDir/versions/<v>) layouts.
    const traePilotDir = this.resolvePilotDir();
    const traeConverterPath = path.join(traePilotDir, 'assets', 'collectors', 'trae-agent', 'trajectory-converter.mjs');
    const traeDefinition = await readJsonFile<{ detection: AgentDetectionConfig }>(
      path.join(traePilotDir, 'agents.d', 'trae-agent.json'),
    );
    if (traeDefinition && await fileExists(traeConverterPath)) {
      const traeListenerCfg = listenerCfg['trae-agent-trajectory'];
      const traeWorkspaceRoot = traeListenerCfg?.workspaceRoot;
      const traeDefaultDir = TraeAgentTrajectoryInput.getDefaultTrajectoryDir(traeWorkspaceRoot);
      const traeExplicitFile = traeListenerCfg?.trajectoryFile
        ? resolveHome(traeListenerCfg.trajectoryFile, { preservePathSegments: true })
        : undefined;
      const traeTrajectoryDir = traeListenerCfg?.trajectoryDir
        ? resolveHome(traeListenerCfg.trajectoryDir, { preservePathSegments: true })
        : traeDefaultDir;
      // When an explicit file is pinned, poll exactly it (no dir discovery);
      // otherwise pass the dir as the required fallback path and let
      // resolveTrajectoryFiles() discover every match each cycle.
      const traeWatchDir = traeExplicitFile ? path.dirname(traeExplicitFile) : traeTrajectoryDir;
      const traeAgentTrajectoryInput = new TraeAgentTrajectoryInput({
        stateStore: this.stateStore,
        trajectoryFile: traeExplicitFile ?? traeTrajectoryDir,
        trajectoryDir: traeExplicitFile ? undefined : traeTrajectoryDir,
        workspaceRoot: traeWorkspaceRoot,
        converterPath: traeConverterPath,
        pollIntervalMs: traeListenerCfg?.pollInterval,
      });
      this.inputManager.registerInput(traeAgentTrajectoryInput);
      entries.push(
        this.inputManager.buildDetectionEntry(traeAgentTrajectoryInput, {
          watchPaths: [traeWatchDir],
          isAvailable: async () => await directoryExists(traeWatchDir) &&
            detectAgent(traeDefinition.detection),
          enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['trae-agent-trajectory']) &&
            this.agentControlManager.resolveEnabled(
              'trae-agent-trajectory',
              traeListenerCfg?.enabled ?? true,
            ),
          pollIntervalMs: traeListenerCfg?.pollInterval,
        }),
      );
    }

    // --- Wukong (CLI API polling) ---
    const wukongInput = new WukongInput({ stateStore: this.stateStore, pollIntervalMs: listenerCfg['wukong']?.pollInterval });
    this.inputManager.registerInput(wukongInput);
    entries.push(
      this.inputManager.buildDetectionEntry(wukongInput, {
        watchPaths: WukongInput.getWatchPaths(),
        isAvailable: WukongInput.checkAvailability,
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['wukong']) &&
          this.agentControlManager.resolveEnabled(
            'wukong',
            listenerCfg['wukong']?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['wukong']?.pollInterval,
        unavailableThreshold: 3,
      }),
    );

    // WorkBuddy CN and WorkBuddy AI share a reader, not a profile or checkpoint.
    for (const agentType of [ClientType.WorkBuddy, ClientType.WorkBuddyAI] as const) {
      const config = listenerCfg[agentType];
      const root = WorkBuddyInput.defaultRoot(agentType);
      const input = new WorkBuddyInput({
        agentType,
        stateStore: this.stateStore,
        workBuddyRoot: root,
        hookEventDir: path.join(this.dataDir, 'state', agentType, 'hook-events'),
        pollIntervalMs: config?.pollInterval,
      });
      this.inputManager.registerInput(input);
      entries.push(this.inputManager.buildDetectionEntry(input, {
        watchPaths: WorkBuddyInput.getWatchPaths(root),
        isAvailable: () => WorkBuddyInput.checkAvailability(root),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP[agentType]) &&
          this.agentControlManager.resolveEnabled(agentType, config?.enabled ?? true),
        pollIntervalMs: config?.pollInterval,
      }));
    }

    // --- CodeBuddy IDE (CN / International; one shared Hook, separate inputs) ---
    for (const client of CODEBUDDY_IDE_CLIENTS) {
      if (!CodeBuddyIdeInput.defaultPaths(client)) continue;
      const config = listenerCfg[client];
      const input = new CodeBuddyIdeInput({ stateStore: this.stateStore, pollIntervalMs: config?.pollInterval,
        client, hookEventDir: path.join(this.dataDir, 'state', client, 'wakeups') });
      this.inputManager.registerInput(input);
      entries.push(this.inputManager.buildDetectionEntry(input, {
        watchPaths: CodeBuddyIdeInput.getWatchPaths(client),
        isAvailable: () => CodeBuddyIdeInput.checkAvailability(client),
        enabled: () => this.isCodeBuddyEditionEnabled(client),
        pollIntervalMs: config?.pollInterval,
      }));
    }

    // --- Doubao Work (passive frontend client-message lifecycle; no host injection) ---
    const doubaoWorkEnabled = () => this.isAgentGatedEnabled('doubao-work')
      && this.agentControlManager.resolveEnabled('doubao-work', listenerCfg['doubao-work']?.enabled ?? true);
    const doubaoAppEnabled = () => this.isAgentGatedEnabled('doubao')
      && this.agentControlManager.resolveEnabled(
        'doubao', listenerCfg.doubao?.enabled ?? resolveDoubaoAppEnabled(listenerCfg, this.config.agents),
      )
      && !doubaoAppUsesLegacySource(listenerCfg);
    const resourceShare = doubaoWorkEnabled() && doubaoAppEnabled() ? 2 : 1;
    for (const id of ['doubao-work', 'doubao'] as const) {
      if (id === 'doubao' && doubaoAppUsesLegacySource(listenerCfg)) continue;
      const client: DoubaoClient = id === 'doubao' ? 'doubao' : listenerCfg[id]?.client ?? 'doubao-work';
      const logDir = listenerCfg[id]?.logDir;
      const input = new DoubaoWorkInput({ stateStore: this.stateStore, inputId: id, client, logDir, resourceShare,
        pollIntervalMs: listenerCfg[id]?.pollInterval });
      this.inputManager.registerInput(input);
      entries.push(this.inputManager.buildDetectionEntry(input, {
        watchPaths: DoubaoWorkInput.getWatchPaths(logDir, client),
        isAvailable: () => DoubaoWorkInput.checkAvailability(logDir, client),
        enabled: id === 'doubao-work' ? doubaoWorkEnabled : doubaoAppEnabled,
        pollIntervalMs: listenerCfg[id]?.pollInterval,
      }));
    }

    // --- Antigravity App / new IDE share one data root and listener. CLI has its own. ---
    const antigravityVariants: AntigravityClientType[] = [
      ClientType.Antigravity,
      ClientType.AntigravityCli,
    ];
    for (const clientType of antigravityVariants) {
      const variantCfg = listenerCfg[clientType];
      const agyAgentCfg = this.config.agents[clientType] ?? {};
      const agyMultimodalEnabled = !!this.multimodalProcessor
        && isAgentMultimodalEnabled(clientType, agyAgentCfg);
      const agyInput = new AntigravityInput({
        stateStore: this.stateStore,
        clientType,
        pollIntervalMs: variantCfg?.pollInterval,
        multimodal: {
          enabled: agyMultimodalEnabled,
          uploadMode: agyAgentCfg.multimodal?.uploadMode ?? 'none',
          allowedRootPaths: agyAgentCfg.multimodal?.allowedRootPaths,
          ...(this.multimodalProcessor ? { processor: this.multimodalProcessor } : {}),
        },
      });
      this.inputManager.registerInput(agyInput);
      entries.push(
        this.inputManager.buildDetectionEntry(agyInput, {
          watchPaths: AntigravityInput.getWatchPaths(clientType),
          isAvailable: () => AntigravityInput.checkAvailability(clientType),
          enabled: () =>
            this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP[clientType]) &&
            this.agentControlManager.resolveEnabled(clientType, variantCfg?.enabled ?? true),
          pollIntervalMs: variantCfg?.pollInterval,
        }),
      );
    }

    // --- CodeBuddy (legacy CodeBuddy clients, e.g. CodeBuddy CN / genie) ---
    // Shares WorkBuddy's hook contract; hook writer redirects events to
    // state/codebuddy/hook-events. Hook metadata only — no transcript files.
    const codeBuddyInput = new CodeBuddyInput({
      stateStore: this.stateStore,
      hookEventDir: path.join(this.dataDir, 'state', 'codebuddy', 'hook-events'),
      pollIntervalMs: listenerCfg.codebuddy?.pollInterval,
    });
    this.inputManager.registerInput(codeBuddyInput);
    entries.push(
      this.inputManager.buildDetectionEntry(codeBuddyInput, {
        watchPaths: CodeBuddyInput.getWatchPaths(),
        isAvailable: CodeBuddyInput.checkAvailability,
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP.codebuddy) &&
          this.agentControlManager.resolveEnabled(
            'codebuddy',
            listenerCfg.codebuddy?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg.codebuddy?.pollInterval,
      }),
    );

    // --- CodeBuddy History (message bodies + token usage) ---
    // Reads the extension's persisted conversation store under
    // <cacheBase>/CodeBuddyExtension/Data/**/history/<workspace>/<conversation>.
    // Supplies what the hook contract cannot: message content and usage. Joins
    // the hook input on gen_ai.session.id (conversationId).
    const codeBuddyHistoryInput = new CodeBuddyHistoryInput({
      stateStore: this.stateStore,
      dataRoots: CodeBuddyHistoryInput.candidateDataRoots(),
      pollIntervalMs: listenerCfg['codebuddy-history']?.pollInterval ?? listenerCfg.codebuddy?.pollInterval,
    });
    this.inputManager.registerInput(codeBuddyHistoryInput);
    entries.push(
      this.inputManager.buildDetectionEntry(codeBuddyHistoryInput, {
        watchPaths: CodeBuddyHistoryInput.getWatchPaths(),
        isAvailable: CodeBuddyHistoryInput.checkAvailability,
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['codebuddy-history']) &&
          this.agentControlManager.resolveEnabled(
            'codebuddy-history',
            listenerCfg['codebuddy-history']?.enabled ?? listenerCfg.codebuddy?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['codebuddy-history']?.pollInterval ?? listenerCfg.codebuddy?.pollInterval,
        unavailableThreshold: 3,
      }),
    );

    // --- CodeBuddy CLI Rollout (message bodies + token usage for the CLI) ---
    // The CLI persists sessions as append-only JSONL rollouts under
    // ~/.codebuddy/projects/<cwd-slug>/<sessionId>.jsonl (same layout on
    // Windows / macOS / Linux), with per-turn W3C traceparents and normalized
    // usage. Synthesizes the same conversation shape as the history store and
    // reuses its builder, so turn sealing and cancelled-turn capture (hook
    // boundary evidence joined on the session id) behave identically.
    const codeBuddyRolloutInput = new CodeBuddyRolloutInput({
      stateStore: this.stateStore,
      pollIntervalMs: listenerCfg['codebuddy-rollout']?.pollInterval ?? listenerCfg.codebuddy?.pollInterval,
    });
    this.inputManager.registerInput(codeBuddyRolloutInput);
    entries.push(
      this.inputManager.buildDetectionEntry(codeBuddyRolloutInput, {
        watchPaths: CodeBuddyRolloutInput.getWatchPaths(),
        isAvailable: () => CodeBuddyRolloutInput.checkAvailability(),
        enabled: () => this.isAgentGatedEnabled(Orchestrator.LISTENER_AGENT_MAP['codebuddy-rollout']) &&
          this.agentControlManager.resolveEnabled(
            'codebuddy-rollout',
            listenerCfg['codebuddy-rollout']?.enabled ?? listenerCfg.codebuddy?.enabled ?? true,
          ),
        pollIntervalMs: listenerCfg['codebuddy-rollout']?.pollInterval ?? listenerCfg.codebuddy?.pollInterval,
        unavailableThreshold: 3,
      }),
    );

    return entries;
  }

  private resolveClaudeCodeLogDir(): string {
    try {
      const configPath = path.join(os.homedir(), '.claude', 'otel-config.json');
      const raw = fs.readFileSync(configPath, 'utf-8');
      const cfg = JSON.parse(raw);
      if (cfg.log_dir && typeof cfg.log_dir === 'string') {
        return cfg.log_dir.replace(/^~/, os.homedir());
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('failed to read otel-config.json', { error: String(err) });
      }
    }
    return path.join(this.dataDir, 'logs', 'claude-code');
  }

  private resolveKiroCliLogDir(): string {
    return path.join(this.dataDir, 'logs', 'kiro-cli');
  }

  /**
   * Check whether an agent is allowed to run based on config.agents gate.
   * - No config.agents or empty: always true (backward compat)
   * - Otherwise: only if config.agents[agentId].enabled !== false
   */
  private isAgentGatedEnabled(agentId: string): boolean {
    return this.scopeAllows(agentId) && isAgentGatedEnabledIn(this.config, agentId);
  }

  private isCodeBuddyEditionEnabled(client: CodeBuddyIdeClient): boolean {
    return this.isAgentGatedEnabled(client)
      && this.agentControlManager.resolveEnabled(client, this.config.listeners[client]?.enabled ?? true);
  }

  private isDeploymentGatedEnabled(agentId: string): boolean {
    if (agentId !== ClientType.CodeBuddyIde) return this.isAgentGatedEnabled(agentId);
    return CODEBUDDY_IDE_CLIENTS.some(client => this.isCodeBuddyEditionEnabled(client) && hasCodeBuddyApp(client));
  }

  private async syncCodeBuddyHookRoutes(): Promise<void> {
    if (process.platform !== 'darwin') return;
    try {
      await writeCodeBuddyHookRoutes(this.dataDir, {
        cn: this.isCodeBuddyEditionEnabled(ClientType.CodeBuddyIde),
        intl: this.isCodeBuddyEditionEnabled(ClientType.CodeBuddyIdeIntl),
      });
    } catch (err) {
      logger.warn('could not persist CodeBuddy IDE route policy', { error: String(err) });
    }
  }

  /**
   * The PI JSONL input is shared by the built-in PI CLI and every registered
   * high-level PI SDK Agent. Keep it alive when at least one of those logical
   * Agents is enabled; tying it only to `pi-coding-agent` would drop custom
   * Agent records when the built-in integration is disabled.
   */
  private isAnyPiSdkAgentEnabled(): boolean {
    const definitions = this.deploymentManager?.getDefinitions?.() ?? [];
    const piDefinitions = definitions.filter(def => def.id === 'pi-coding-agent' || def.piSdk?.schemaVersion === 1);
    if (piDefinitions.length === 0) return this.isAgentGatedEnabled('pi-coding-agent');
    return piDefinitions.some(def => this.isAgentGatedEnabled(def.id));
  }

  /**
   * Resolve the package installation directory by reading the `current` pointer file.
   * Falls back to dataDir if the versioned layout is not in use.
   */
  private readPackageVersion(): string {
    try {
      const pilotDir = this.resolvePilotDir();
      const versionFile = path.join(pilotDir, 'VERSION');
      if (fsSync.existsSync(versionFile)) {
        const content = fsSync.readFileSync(versionFile, 'utf8');
        const match = content.match(/^version=(.+)$/m);
        if (match) return match[1].trim();
      }
    } catch {
      // ignore
    }
    return 'unknown';
  }

  private readPackageGitCommit(): string {
    try {
      const pilotDir = this.resolvePilotDir();
      const versionFile = path.join(pilotDir, 'VERSION');
      if (fsSync.existsSync(versionFile)) {
        const content = fsSync.readFileSync(versionFile, 'utf8');
        const match = content.match(/^git_commit=(.+)$/m);
        if (match) return match[1].trim();
      }
    } catch {
      // ignore
    }
    return '';
  }

  private resolvePilotDir(moduleUrl: string = import.meta.url): string {
    return resolvePilotDirIn(this.dataDir, moduleUrl);
  }

  private buildDataflowSnapshot(): DataflowSnapshot {
    const inputCounters = this.inputManager.takeInputCounterSnapshot();
    const activeIds = this.inputManager.getActiveInputIds();

    // Ingress only. The instance's egress is measured where the writes actually
    // happen — the flusher counters below — so it is not summed from the inputs.
    let inEventsTotal = 0;
    let inBytesTotal = 0;
    for (const counter of inputCounters.values()) {
      inEventsTotal += counter.inEvents;
      inBytesTotal += counter.inBytes;
    }

    // One entry per write destination, keyed by family plus the configured
    // destination name — unique per flusher, and only ever a map key: the name is
    // process-local ('user-sls', 'internal-cms'), so what identifies a row to a
    // consumer is project + logstore, never the alias.
    const flushers = new Map<string, FlusherEndpointStats>();

    const slsFlusher = this.getSlsFlusher();
    if (slsFlusher) {
      for (const [name, counter] of slsFlusher.getEndpointCounters()) {
        flushers.set(`sls:${name}`, {
          kind: 'sls',
          project: counter.project,
          logstore: counter.logstore,
          mode: counter.mode,
          // SLS serializes the payload here, so these are real bytes.
          bytesBasis: 'measured',
          inEntries: counter.inEntries,
          inBytes: counter.inBytes,
          outEntries: counter.outEntries,
          outBytes: counter.outBytes,
          outFailed: counter.outFailed,
          totalDelayMs: counter.totalDelayMs,
          lastFlushTime: counter.lastFlushTime,
          startTime: counter.startTime,
        });
      }
    }

    // OTLP spans: ARMS/CMS backends are their own family, everything else is
    // plain otlp. A CMS destination resolves to a project and ARMS's fixed trace
    // logstore, so its bytes sit on the same billing axis as an SLS row; a plain
    // OTLP backend has no project of ours, so its row carries the family alone.
    const otlpCounters = this.getOtlpEndpointCounters();
    if (otlpCounters) {
      for (const [name, counter] of otlpCounters) {
        flushers.set(`${counter.isCms ? 'cms' : 'otlp'}:${name}`, {
          kind: counter.isCms ? 'cms' : 'otlp',
          project: counter.project,
          logstore: counter.logstore,
          mode: '',
          // The OTLP exporter owns the encoding and reports no wire size, so these
          // bytes are a per-span estimate — flagged, not passed off as measured.
          bytesBasis: 'estimated',
          inEntries: counter.inSpans,
          inBytes: counter.inBytes,
          outEntries: counter.outSpans,
          outBytes: counter.outBytes,
          outFailed: counter.outFailed,
          totalDelayMs: counter.totalDelayMs,
          lastFlushTime: counter.lastFlushTime,
          startTime: counter.startTime,
        });
      }
    }

    const inputs = new Map<string, InputStats & { type: string; agent: string; running: boolean }>();
    const inputIdleMinutes = new Map<string, number>();
    const runningIds = new Set(activeIds);
    for (const [id, counter] of inputCounters) {
      // L2 rolls ingress up by owning agent; several inputs can share one agent.
      // The map wins where it rolls several listeners into one agent; otherwise the
      // input's own agentType is the answer. Never counter.type — that is the
      // collection method, and reporting 'hook-jsonl' as an agent merges every
      // unmapped hook input into one meaningless row.
      const agent = Orchestrator.LISTENER_AGENT_MAP[id] ?? counter.agentType ?? id;
      // `running` is what makes the owning agent count as installed: discovery only
      // starts an input once it has detected the agent on this host.
      inputs.set(id, { ...counter, agent, running: runningIds.has(id) });
      inputIdleMinutes.set(id, this.inputManager.getInputIdleMinutes(id));
    }

    return {
      inEventsTotal,
      inBytesTotal,
      inputs,
      flushers,
      inputIdleMinutes,
    };
  }

  /**
   * Duck-typed on purpose: OtlpTraceFlusher is imported lazily so a missing
   * OpenTelemetry dependency can't break startup, and a static `instanceof`
   * import here would defeat that.
   */
  private getOtlpEndpointCounters(): Map<string, OtlpEndpointCounter> | null {
    const candidates = this.flusher instanceof MultiFlusher
      ? this.flusher.getFlushers()
      : [this.flusher];
    for (const f of candidates) {
      if (f.name !== 'otlp-trace') continue;
      const getter = (f as { getEndpointCounters?: unknown }).getEndpointCounters;
      if (typeof getter === 'function') {
        return (getter as () => Map<string, OtlpEndpointCounter>).call(f);
      }
    }
    return null;
  }

  private getSlsFlusher(): SlsFlusher | null {
    if (this.flusher instanceof SlsFlusher) return this.flusher;
    if (this.flusher instanceof MultiFlusher) {
      for (const f of this.flusher.getFlushers()) {
        if (f instanceof SlsFlusher) return f;
      }
    }
    return null;
  }

  getAlarmManager(): AlarmManager {
    return this.alarmManager;
  }
}
