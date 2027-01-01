import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { PipelineConfig, PipelineManagerOptions, PipelineToggle, Pipeline } from './types.js';
import { FilePipeline } from './input/file/file-pipeline.js';
import { QoderApiPipeline } from './input/qoder-api/qoder-api-pipeline.js';
import type { TaskMetadata } from '../normalization/task-attributes.js';
import { MulticaPipeline } from './input/multica/multica-pipeline.js';
import { daemonProfile, discoverLocalMulticaDaemons, type LocalDaemonConfig } from './input/multica/local-daemon.js';
import { validateMulticaConfig } from './input/multica/types.js';
import { resolveMulticaDestination } from './input/multica/destination.js';
import { SleepDetector, type WakeEvent } from './sleep-detector.js';
import { createLogger } from '../utils/logger.js';
import { ensureDir } from '../utils/fs-utils.js';

const logger = createLogger('PipelineManager');

const RESCAN_INTERVAL_MS = 60_000;
const VALID_CONFIG_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export class PipelineManager {
  private readonly configDir: string;
  private readonly stateDir: string;
  private readonly failedLogDir: string;
  private readonly dataDir: string;
  private readonly pipelineConfig: PipelineToggle;
  private readonly pipelines: Map<string, Pipeline> = new Map();
  private readonly configHashes: Map<string, string> = new Map();
  private watcher: fs.FSWatcher | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sleepDetector = new SleepDetector();
  private running = false;
  private rescanInProgress = false;
  private rescanQueued = false;

  constructor(private readonly opts: PipelineManagerOptions) {
    this.configDir = opts.configDir;
    this.stateDir = opts.stateDir;
    this.failedLogDir = opts.failedLogDir;
    this.dataDir = opts.dataDir;
    this.pipelineConfig = opts.pipelineConfig;
  }

  async resolveMulticaTask(workspace: string, id: string, needName = true): Promise<TaskMetadata | undefined> {
    const pipelines: MulticaPipeline[] = [];
    for (const pipeline of this.pipelines.values()) {
      if (!(pipeline instanceof MulticaPipeline)) continue;
      const cached = pipeline.cachedTask(workspace, id, needName);
      if (cached) return cached;
      pipelines.push(pipeline);
    }
    const lookups: Promise<TaskMetadata | undefined>[] = [];
    for (const pipeline of pipelines) {
      const lookup = pipeline.resolveTask(workspace, id, needName);
      if (lookup) lookups.push(lookup);
    }
    if (lookups.length <= 1) return lookups[0];
    // Multiple daemons can serve one workspace. An empty result must not win
    // the race, and each candidate already bounds its HTTP requests.
    return Promise.any(lookups.map(async lookup => (await lookup) || Promise.reject()))
      .catch(() => undefined);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await ensureDir(this.configDir);
    await this.migrateStateDir();
    await this.migrateFailedLogDir();
    await ensureDir(this.stateDir);
    await ensureDir(this.failedLogDir);

    await this.fullRescan();

    try {
      this.watcher = fs.watch(this.configDir, (_event, filename) => {
        if (filename && filename.endsWith('.json')) {
          void this.fullRescan();
        }
      });
      this.watcher.on('error', (err) => {
        logger.warn('config dir watcher error, relying on rescan', {
          error: String(err),
        });
        this.watcher?.close();
        this.watcher = null;
      });
    } catch (err) {
      logger.warn('failed to watch config dir, relying on rescan', {
        error: String(err),
      });
    }

    this.rescanTimer = setInterval(
      () => void this.fullRescan(),
      RESCAN_INTERVAL_MS,
    );

    if (process.platform === 'darwin') {
      this.sleepDetector.on('wake', (event: WakeEvent) => void this.handleWake(event));
      this.sleepDetector.start();
    }

    logger.info('started', {
      configDir: this.configDir,
      pipelines: this.pipelines.size,
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    this.sleepDetector.stop();

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.rescanTimer) {
      clearInterval(this.rescanTimer);
      this.rescanTimer = null;
    }

    const stopTasks = Array.from(this.pipelines.entries()).map(
      async ([name, pipeline]) => {
        try {
          await pipeline.stop();
        } catch (err) {
          logger.error('error stopping pipeline', {
            configName: name,
            error: String(err),
          });
        }
      },
    );
    await Promise.all(stopTasks);
    this.pipelines.clear();
    this.configHashes.clear();

    logger.info('stopped');
  }

  /**
   * One-time migration: if the old state/file-collection/ directory exists and
   * state/pipeline/ does not, rename it so existing file-pipeline checkpoints
   * are preserved across the upgrade.
   */
  private async migrateStateDir(): Promise<void> {
    const oldDir = this.stateDir.replace(/[/\\]pipeline$/, '/file-collection');
    if (oldDir === this.stateDir) return;

    try {
      const oldExists = await fsPromises.access(oldDir).then(() => true).catch(() => false);
      const newExists = await fsPromises.access(this.stateDir).then(() => true).catch(() => false);

      if (oldExists && !newExists) {
        await fsPromises.rename(oldDir, this.stateDir);
        logger.info('migrated state directory', { from: oldDir, to: this.stateDir });
      }
    } catch (err) {
      logger.warn('state directory migration failed', {
        from: oldDir,
        to: this.stateDir,
        error: String(err),
      });
    }
  }

  /**
   * One-time migration: if the old logs/file-collection-failed/ directory exists
   * and logs/pipeline-failed/ does not, rename it so existing failed logs are
   * not orphaned after the upgrade.
   */
  private async migrateFailedLogDir(): Promise<void> {
    const oldDir = this.failedLogDir.replace(/[/\\]pipeline-failed$/, '/file-collection-failed');
    if (oldDir === this.failedLogDir) return;

    try {
      const oldExists = await fsPromises.access(oldDir).then(() => true).catch(() => false);
      const newExists = await fsPromises.access(this.failedLogDir).then(() => true).catch(() => false);

      if (oldExists && !newExists) {
        await fsPromises.rename(oldDir, this.failedLogDir);
        logger.info('migrated failed-log directory', { from: oldDir, to: this.failedLogDir });
      }
    } catch (err) {
      logger.warn('failed-log directory migration failed', {
        from: oldDir,
        to: this.failedLogDir,
        error: String(err),
      });
    }
  }

  private async handleWake(event: WakeEvent): Promise<void> {
    if (!this.running) return;
    logger.info('handling system wake, recovering pipelines', {
      sleepDurationMs: event.sleepDurationMs,
      pipelines: this.pipelines.size,
    });

    const wakeTasks = Array.from(this.pipelines.entries()).map(
      async ([name, pipeline]) => {
        try {
          await pipeline.handleWake?.(event);
        } catch (err) {
          logger.error('wake recovery failed for pipeline', {
            configName: name,
            error: String(err),
          });
        }
      },
    );
    await Promise.all(wakeTasks);

    void this.fullRescan();
  }

  private async fullRescan(): Promise<void> {
    if (this.rescanInProgress) {
      this.rescanQueued = true;
      return;
    }
    this.rescanInProgress = true;
    this.rescanQueued = false;

    try {
      await this.doRescan();
    } finally {
      this.rescanInProgress = false;
      if (this.rescanQueued && this.running) {
        this.rescanQueued = false;
        void this.fullRescan();
      }
    }
  }

  private async doRescan(): Promise<void> {
    if (!this.running) return;

    const diskConfigs = await this.scanConfigDir();
    const configs = this.pipelineConfig.enabled ? diskConfigs : [];
    const hasExplicitMultica = diskConfigs.some(config => config.inputs[0].Type === 'input_multica');
    if (this.pipelineConfig.multica?.discoverLocalSources && !hasExplicitMultica) {
      const discovered: PipelineConfig[] = await discoverLocalMulticaDaemons();
      // The activation gate fingerprints the backend before sampling pprof.
      const metricsPort = process.env.METRICS_ADDR?.match(/:(\d+)$/)?.[1] ?? '9090';
      const apiPort = process.env.PORT || '8080';
      const loopback = (port: string, fallback: number) =>
        'http://127.0.0.1:' + (/^\d+$/.test(port) && +port > 0 && +port <= 65535 ? Number(port) : fallback);
      discovered.push({
        configName: 'multica-local-backend',
        inputs: [{Type: 'input_multica', CollectionMode: 'on',
          BackendIdentityUrl: loopback(apiPort, 8080) + '/api/config',
          MetricsUrls: [loopback(metricsPort, 9090) + '/metrics'], PprofBaseUrl: 'http://127.0.0.1:6060'}],
        flushers: [],
      });
      const names = new Set(diskConfigs.map(config => config.configName));
      for (const config of discovered) {
        if (!names.has(config.configName) && this.validateConfig(config, config.configName)) configs.push(config);
      }
    }
    const desiredNames = new Set(configs.map(config => config.configName));

    for (const [name] of this.pipelines) {
      if (!desiredNames.has(name)) {
        await this.destroyPipeline(name);
      }
    }

    for (const config of configs) {
      const profile = (config as Partial<LocalDaemonConfig>)[daemonProfile];
      const configJson = stableStringify({config, profile});
      const existingHash = this.configHashes.get(config.configName);

      if (!this.running) return;

      if (!this.pipelines.has(config.configName)) {
        await this.createPipeline(config, profile);
        this.configHashes.set(config.configName, configJson);
      } else if (existingHash !== configJson) {
        logger.info('config changed, recreating pipeline', {
          configName: config.configName,
        });
        await this.destroyPipeline(config.configName);
        await this.createPipeline(config, profile);
        this.configHashes.set(config.configName, configJson);
      }
    }
  }

  private async scanConfigDir(): Promise<PipelineConfig[]> {
    let entries: string[];
    try {
      entries = await fsPromises.readdir(this.configDir);
    } catch {
      return [];
    }

    const configs: PipelineConfig[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const filePath = path.join(this.configDir, entry);
      try {
        const raw = await fsPromises.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw) as PipelineConfig;
        // Repository scope excludes independent Agent inputs on every scan.
        // Multica still requires its own opt-in and platform identity check.
        if (this.opts.workspacePolicy?.repositoryEnabled && parsed.inputs?.[0]?.Type !== 'input_multica') continue;
        if (!this.validateConfig(parsed, entry)) continue;
        configs.push(parsed);
      } catch (err) {
        logger.warn('failed to parse config file', {
          file: entry,
          error: String(err),
        });
      }
    }
    return configs;
  }

  private validateConfig(config: PipelineConfig, fileName: string): boolean {
    if (!config.configName) {
      logger.warn('config missing configName', { file: fileName });
      return false;
    }
    if (!VALID_CONFIG_NAME.test(config.configName)) {
      logger.warn('config has invalid configName (must match [a-zA-Z0-9._-])', {
        file: fileName,
        configName: config.configName,
      });
      return false;
    }
    if (!config.inputs || config.inputs.length === 0) {
      logger.warn('config missing inputs', { file: fileName });
      return false;
    }
    if (config.inputs[0].Type !== 'input_multica' && (!config.flushers || config.flushers.length === 0)) {
      logger.warn('config missing flushers', { file: fileName });
      return false;
    }

    const input = config.inputs[0];
    const flusher = config.flushers?.[0];
    if (input.Type !== 'input_multica' && (!flusher.Endpoint || !flusher.Project || !flusher.Logstore)) {
      logger.warn('config flusher missing required fields', { file: fileName });
      return false;
    }

    switch (input.Type) {
      case 'input_multica': {
        try { validateMulticaConfig(input); resolveMulticaDestination(flusher, this.opts.sls); return true; }
        catch { logger.warn('invalid Multica input config', {file: fileName}); return false; }
      }
      case 'input_file': {
        if (!input.FilePaths || input.FilePaths.length === 0) {
          logger.warn('config input missing FilePaths', { file: fileName });
          return false;
        }
        return true;
      }
      case 'input_qoder_api': {
        if (!input.ApiKey || !input.OrgId) {
          logger.warn('config input missing ApiKey or OrgId', { file: fileName });
          return false;
        }
        return true;
      }
      default:
        logger.warn('unknown input type', { file: fileName, type: (input as Record<string, unknown>).Type });
        return false;
    }
  }

  private async createPipeline(config: PipelineConfig, profile?: string): Promise<void> {
    const inputType = config.inputs[0].Type;

    // Check sub-switch
    if (inputType === 'input_multica' && this.pipelineConfig.multica?.enabled === false) return;
    if (inputType === 'input_file' && !this.pipelineConfig.file.enabled) {
      logger.info('file pipeline disabled, skipping', { configName: config.configName });
      return;
    }
    if (inputType === 'input_qoder_api' && !this.pipelineConfig.qoderApi.enabled) {
      logger.info('qoder-api pipeline disabled, skipping', { configName: config.configName });
      return;
    }

    try {
      let pipeline: Pipeline;
      const opts = {
        config,
        workspacePolicy: this.opts.workspacePolicy,
        stateDir: this.stateDir,
        failedLogDir: this.failedLogDir,
        dataDir: this.dataDir,
        hostSn: this.opts.hostSn,
        hostIdentityTags: this.opts.hostIdentityTags,
      };

      switch (inputType) {
        case 'input_multica':
          pipeline = new MulticaPipeline({...opts, daemonProfile: profile, sls: this.opts.sls,
            collectReferenceTaskTypes: this.pipelineConfig.multica?.collectReferenceTaskTypes,
            serviceNamePrefix: this.pipelineConfig.multica?.serviceNamePrefix}, this.pipelineConfig.multica?.mode);
          break;
        case 'input_file':
          pipeline = new FilePipeline(opts);
          break;
        case 'input_qoder_api':
          pipeline = new QoderApiPipeline(opts);
          break;
        default:
          logger.warn('unsupported input type, skipping', {
            configName: config.configName,
            type: inputType,
          });
          return;
      }

      await pipeline.start();
      this.pipelines.set(config.configName, pipeline);
      logger.info('pipeline created', { configName: config.configName, type: inputType });
    } catch (err) {
      logger.error('failed to create pipeline', {
        configName: config.configName,
        error: String(err),
      });
    }
  }

  private async destroyPipeline(configName: string): Promise<void> {
    const pipeline = this.pipelines.get(configName);
    if (!pipeline) return;
    try {
      await pipeline.stop();
    } catch (err) {
      logger.error('error stopping pipeline', {
        configName,
        error: String(err),
      });
    }
    this.pipelines.delete(configName);
    this.configHashes.delete(configName);
    logger.info('pipeline destroyed', { configName });
  }
}

function stableStringify(obj: unknown): string {
  return JSON.stringify(obj, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value).sort().reduce<Record<string, unknown>>((sorted, k) => {
        sorted[k] = (value as Record<string, unknown>)[k];
        return sorted;
      }, {});
    }
    return value;
  });
}
