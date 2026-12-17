import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream, readdirSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import type { AutoUpdateConfig } from '../types/index.js';
import { createLogger } from '../utils/logger.js';
import { resolveDataDir } from '../utils/data-dir.js';
import { readJsonFile, writeJsonFile, resolveHome } from '../utils/fs-utils.js';
import { getUpgradeMarkerPath, hookUpgradeInProgress, repairHookAssets } from './hook-asset-repair.js';
import {
  extractTarGz,
  makeTarStagingDir,
  replaceDirWith,
} from '../utils/win-archive.js';
import {
  describeRestartCommandError,
  isRestartCommandTimeout,
  isRestartFailureFresh,
  readRestartFailure,
  summarizeRestartFailure,
  writeRestartFailure,
  type RestartFailureBreadcrumb,
} from '../utils/restart-breadcrumb.js';
import { fetchUpdaterReleaseUrl, releaseDependenciesBaseUrl, resolveOssReleaseUrl, updaterReleaseUrlForLog } from '../internal/release-url.js';
import { NODE_SQLITE_PROBE } from '../utils/node-sqlite.js';
import { compareVersions, computeSha256, deterministicBucket } from './version-utils.js';
import type { UpdaterMetrics } from './updater-metrics.js';
import { updaterRuntimePath, type UpdaterRuntimeState } from './runtime-state.js';
import { isInstallationInProgress } from './installation-state.js';

const execFileAsync = promisify(execFile);
const logger = createLogger('Updater');

const FETCH_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const NPM_INSTALL_TIMEOUT_MS = 2 * 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
const MANIFEST_CONFIG_RETRY_MS = 15 * 60_000;
const MANIFEST_ALARM_INTERVAL_MS = 60 * 60_000;

// Only sanitized failure categories reach the updater's event and alarm channels.
class ManifestFailure extends Error {
  constructor(reason: string, readonly status?: number) {
    super(`manifest fetch failed (${reason})`);
  }
} // 6 hours
export const HOOK_ASSET_REPAIR_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 10;
const MAX_VERSION_GC_REMOVALS_PER_CHECK = 1;
const MIN_VERSION_GC_AGE_MS = 60 * 60_000;
// Matches UpdaterWatchdog's cap: restart-collector polls for the collector's heartbeat
// instead of sleeping a second and guessing, and killing it early would throw away both
// the restart and the diagnostics it was about to write.
const COLLECTOR_COMMAND_TIMEOUT_MS = 90_000;
const COLLECTOR_HEALTH_TIMEOUT_MS = 30_000;
const COLLECTOR_HEALTH_POLL_MS = 500;

// ── Managed Node.js runtime (mirrors deploy/installer-opensource.sh) ──
// Existing installs that predate the managed runtime run the updater (and hence
// this deploy path) on the system node — process.execPath is the system node,
// the node-bin pin points at it, and no runtime/ directory exists. Adopting the
// managed runtime here lets an auto-upgrade migrate such installs onto the
// pinned node + prebuilt node_modules, and keeps the node ABI consistent with
// the prebuilt native addons. When the platform has no managed artifact (or a
// download/verify step fails) we fall back to the running node + npm install,
// i.e. the historical behaviour. Overridable via the same env vars the
// installer honours. App-versioned modules follow the configured release channel;
// the independently published Node runtime stays in its shared directory.
const MANAGED_NODE_VERSION = process.env.LOONGSUITE_PILOT_NODE_VERSION ?? '22.22.2';
const DEFAULT_MANAGED_DEPS_BASE = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps';
const MANAGED_NODE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000; // mirrors installer curl --max-time 600
const ARCHIVE_EXTRACT_TIMEOUT_MS = 2 * 60_000;

/**
 * Build an env for child processes that ensures node/npm are on PATH.
 * Only the spawned child sees the modified PATH; current process is untouched.
 * Defaults to the running node; pass the managed node bin to prefer it (its
 * directory also holds the matching npm, so `npm` resolves to the right one).
 */
function buildChildEnv(nodeBin: string = process.execPath): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const nodeDir = path.dirname(nodeBin);
  const currentPath = env.PATH ?? '';
  if (!currentPath.split(path.delimiter).includes(nodeDir)) {
    env.PATH = nodeDir + path.delimiter + currentPath;
  }
  return env;
}

export interface VersionManifest {
  version: string;
  git_commit: string;
  package_url: string;
  released_at?: string;
  sha256?: string;
}

export interface CanaryManifest extends VersionManifest {
  rollout_percentage: number;
  hotfix_version?: number;
}

export interface LatestManifest extends VersionManifest {
  canary?: CanaryManifest;
}

export interface LocalVersion {
  version: string;
  gitCommit: string;
}

export interface UpdaterPaths {
  cacheDir: string;
  dataDir: string;
  versionsDir: string;
  currentFile: string;
  previousFile: string;
  bootstrapDir: string;
  loongsuitePilotBin: string;
  runtimeFile: string;
  collectorRuntimeFile: string;
  // Where the CLI wrapper reads the pinned node runtime (its NODE_PIN_FILE).
  nodePinFile: string;
}

function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? os.homedir();
}

function pilotBinPath(): string {
  const home = homeDir();
  // On Windows deploy as loongsuite-pilot-service.ps1 (not loongsuite-pilot.ps1):
  // a bare `loongsuite-pilot` resolves an on-PATH .ps1 (ExternalScript) BEFORE the
  // .cmd shim, and a directly-run .ps1 obeys the session ExecutionPolicy (often
  // Restricted) instead of the shim's -ExecutionPolicy Bypass. A non-colliding
  // name keeps the .cmd the only match for the bare command name. Source in the
  // package remains scripts/loongsuite-pilot.ps1; only the installed basename changes.
  if (process.platform === 'win32') {
    return path.join(home, '.local', 'bin', 'loongsuite-pilot-service.ps1');
  }
  return path.join(home, '.local', 'bin', 'loongsuite-pilot');
}

function defaultPaths(): UpdaterPaths {
  const home = homeDir();
  const defaultDir = path.join(home, '.loongsuite-pilot');
  // The daemon bootstraps load from this cache. Use the same control directory
  // for pointers and the asset lock even when the shared hooks live elsewhere.
  const cacheDir = resolveHome(process.env.LOONGSUITE_PILOT_CACHE_DIR || defaultDir, { homedir: () => home });
  const dataDir = resolveDataDir();
  return {
    cacheDir,
    dataDir,
    versionsDir: path.join(cacheDir, 'versions'),
    currentFile: path.join(cacheDir, 'current'),
    previousFile: path.join(cacheDir, 'previous'),
    bootstrapDir: path.join(cacheDir, 'bin'),
    loongsuitePilotBin: pilotBinPath(),
    runtimeFile: updaterRuntimePath(dataDir),
    collectorRuntimeFile: path.join(dataDir, 'logs', 'runtime.json'),
    nodePinFile: path.join(cacheDir, 'node-bin'),
  };
}

export function buildPaths(baseDir: string): UpdaterPaths {
  return {
    cacheDir: baseDir,
    dataDir: baseDir,
    versionsDir: path.join(baseDir, 'versions'),
    currentFile: path.join(baseDir, 'current'),
    previousFile: path.join(baseDir, 'previous'),
    bootstrapDir: path.join(baseDir, 'bin'),
    loongsuitePilotBin: pilotBinPath(),
    runtimeFile: updaterRuntimePath(baseDir),
    collectorRuntimeFile: path.join(baseDir, 'logs', 'runtime.json'),
    nodePinFile: path.join(baseDir, 'node-bin'),
  };
}

export interface ResolvedTarget {
  manifest: VersionManifest;
  channel: 'stable' | 'canary';
  hotfixVersion?: number;
}

interface CollectorRuntimeRecord {
  status?: unknown;
  packageVersion?: unknown;
  gitCommit?: unknown;
  pid?: unknown;
  updatedAt?: unknown;
}

const DEFAULT_CONFIG_PATH = '~/.loongsuite-pilot/config.json';

export class Updater {
  private timer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private publicationMarker?: string;
  private pendingHandoff?: { current: string; requestedAt: number };
  private consecutiveFailures = 0;
  private nextCheckAt = 0;
  private lastManifestAlarm?: { message: string; at: number };
  private lastHookRepairAt = 0;
  private readonly paths: UpdaterPaths;
  private metrics: UpdaterMetrics | null = null;
  private readonly configPath: string;

  constructor(
    private config: AutoUpdateConfig,
    baseDir?: string,
  ) {
    this.paths = baseDir ? buildPaths(baseDir) : defaultPaths();
    this.configPath = resolveHome(
      process.env.AGENT_DATA_COLLECTION_CONFIG ?? DEFAULT_CONFIG_PATH,
    );
  }

  setMetrics(metrics: UpdaterMetrics): void {
    this.metrics = metrics;
  }

  start(): void {
    if (!this.config.enabled) {
      logger.info('auto-update disabled, hook repair only');
    } else {
      logger.info('updater started', {
        intervalMs: this.config.checkIntervalMs,
        manifestUrl: updaterReleaseUrlForLog(this.config.manifestUrl, this.config.ossEndpoint),
      });
      void this.metrics?.writeEvent('updater_started');
    }

    void this.writeHeartbeat();
    this.heartbeatTimer = setInterval(() => void this.writeHeartbeat(), 30_000);
    this.heartbeatTimer.unref();

    setTimeout(() => void this.check(), 60_000);

    this.timer = setInterval(
      () => void this.check(),
      this.config.checkIntervalMs,
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    logger.info('updater stopped');
    void this.metrics?.writeEvent('updater_stopped');
  }

  async check(): Promise<void> {
    if (this.checking) return;

    this.checking = true;
    let published = false;

    try {
      if (await isInstallationInProgress(this.paths.cacheDir)) return;
      try {
        if (this.pendingHandoff && await this.retryBlockedHandoff()) return;
        if (this.config.enabled && Date.now() >= this.nextCheckAt) {
          const latestManifest = await this.fetchManifest() as LatestManifest | null;
          if (latestManifest) {
            // A working manifest ends the outage. A subsequent download or
            // deployment failure gets its own normal retry schedule.
            if (this.lastManifestAlarm) {
              this.lastManifestAlarm = undefined;
              this.consecutiveFailures = 0;
              this.nextCheckAt = 0;
            }
            await this.ensureInstallId();
            const { manifest: target, channel, hotfixVersion } = this.resolveTargetVersion(latestManifest);

            const local = await this.readLocalVersion();
            if (await isInstallationInProgress(this.paths.cacheDir)) return;
            if (!this.needsUpdate(local, target, channel)) {
              logger.debug('already up to date', {
                local: local?.version ?? 'unknown',
                remote: target.version,
                channel,
              });
              const activeVersion: LocalVersion = local ?? {
                version: target.version,
                gitCommit: target.git_commit,
              };
              const collectorRecovered = await this.recoverCurrentCollectorIfNeeded(activeVersion);
              if (collectorRecovered) {
                void this.metrics?.writeEvent('collector_restarted', {
                  latest_version: activeVersion.version,
                });
              }
              this.consecutiveFailures = 0;
              this.nextCheckAt = 0;
              await this.gcOldVersions();
              await this.writeHeartbeat();
              if (collectorRecovered) await this.scheduleUpdaterRestart();
            } else {
              logger.info('new version available', {
                current: local?.version ?? 'unknown',
                latest: target.version,
                commit: target.git_commit,
                channel,
              });
              void this.metrics?.writeEvent('new_version_available', {
                current_version: local?.version ?? 'unknown',
                latest_version: target.version,
              });

              const packageUrl = target.package_url || this.config.packageUrl;
              if (packageUrl) {
                void this.metrics?.writeEvent('downloading', {
                  latest_version: target.version,
                });
                if (!await this.downloadAndDeploy(packageUrl, target)) return;
                published = true;
                void this.metrics?.writeEvent('deployed', {
                  latest_version: target.version,
                });

                await this.restartCollector(
                  target.version,
                  local?.version === target.version,
                  target.git_commit,
                );
                void this.metrics?.writeEvent('collector_restarted', {
                  latest_version: target.version,
                });

                if (channel === 'canary') {
                  await this.persistCanaryState(hotfixVersion ?? 0);
                  this.config = { ...this.config, canaryHotfixVersion: hotfixVersion ?? 0 };
                }

                await this.gcOldVersions();
                this.consecutiveFailures = 0;
                this.nextCheckAt = 0;
                await this.writeHeartbeat();
                await this.scheduleUpdaterRestart();
              } else {
                logger.warn('no package URL in manifest or config');
              }
            }
          }
        } else if (this.config.enabled) {
          logger.debug('skipping check due to backoff', {
            nextCheckAt: new Date(this.nextCheckAt).toISOString(),
          });
        }
      } catch (err) {
        this.consecutiveFailures++;
        const persistent = err instanceof ManifestFailure && (err.status === 403 || err.status === 404);
        const firstRetry = Math.max(2 * this.config.checkIntervalMs, persistent ? MANIFEST_CONFIG_RETRY_MS : 0);
        const backoffMs = Math.min(firstRetry * 2 ** (this.consecutiveFailures - 1), MAX_BACKOFF_MS);
        this.nextCheckAt = Date.now() + backoffMs;
        logger.warn('update check failed', {
          error: String(err),
          consecutiveFailures: this.consecutiveFailures,
          nextRetryIn: `${Math.round(backoffMs / 1000)}s`,
        });

        void this.metrics?.writeEvent('update_failure', {
          error: String(err),
          consecutive_failures: this.consecutiveFailures,
        });
        if (!(err instanceof ManifestFailure) || this.lastManifestAlarm?.message !== err.message
          || Date.now() - this.lastManifestAlarm.at >= MANIFEST_ALARM_INTERVAL_MS) {
          if (err instanceof ManifestFailure) this.lastManifestAlarm = { message: err.message, at: Date.now() };
          void this.metrics?.writeAlarm(
            'UPDATER_FAILURE_ALARM', '2',
            `update check failed (attempt ${this.consecutiveFailures}): ${String(err)}`,
          );
        }

        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          logger.error('too many consecutive failures, updater entering degraded retry');
          void this.metrics?.writeEvent('updater_stopped_max_failures', {
            error: `${MAX_CONSECUTIVE_FAILURES} consecutive failures; degraded retry continues`,
            consecutive_failures: this.consecutiveFailures,
          });
        }
        await this.writeHeartbeat();
      }
      // Serial with the version check above, and at most once per six hours.
      // A publish restarts this process, and the new updater scans on its first check.
      // This process still has the previous manifest, so it must not write hook scripts
      // over the release it just published.
      if (
        this.config.tamperProtection
        && !published
        && Date.now() - this.lastHookRepairAt >= HOOK_ASSET_REPAIR_INTERVAL_MS
        && !await isInstallationInProgress(this.paths.cacheDir)
      ) {
        try {
          const finished = await repairHookAssets({
            cacheDir: this.paths.cacheDir,
            dataDir: this.paths.dataDir,
            manifestUrl: this.config.manifestUrl,
            packageUrl: this.config.packageUrl,
            ossEndpoint: this.config.ossEndpoint,
          });
          if (finished) this.lastHookRepairAt = Date.now();
        } catch (err) {
          logger.warn('hook asset repair failed', { error: String(err) });
        }
      }
    } finally {
      if (this.publicationMarker) {
        const marker = path.join(this.paths.cacheDir, 'installation-in-progress', this.publicationMarker);
        await fs.rm(marker, { force: true }).catch(err => {
          logger.warn('failed to clear publication marker', { error: String(err) });
        });
        this.publicationMarker = undefined;
      }
      this.checking = false;
    }
  }

  private async fetchManifest(): Promise<VersionManifest | null> {
    const configured = this.config.manifestUrl;
    if (!configured) {
      logger.debug('no manifest URL configured');
      return null;
    }
    const url = updaterReleaseUrlForLog(configured, this.config.ossEndpoint)?.split(/[?#]/, 1)[0];
    let resp: Response;
    try {
      resp = await fetchUpdaterReleaseUrl(configured, FETCH_TIMEOUT_MS, this.config.ossEndpoint);
    } catch {
      logger.debug('manifest fetch error', { url });
      throw new ManifestFailure('network');
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      logger.warn('manifest fetch failed', { status: resp.status, url });
      throw new ManifestFailure(`HTTP ${resp.status}`, resp.status);
    }
    const manifest = await resp.json().catch(() => null) as VersionManifest | null;
    if (typeof manifest?.version !== 'string' || !manifest.version.trim()) {
      throw new ManifestFailure('invalid manifest');
    }
    return manifest;
  }

  private async readLocalVersion(): Promise<LocalVersion | null> {
    const currentDir = await this.resolveCurrentVersionDir();
    if (!currentDir) return null;

    const versionFile = path.join(currentDir, 'VERSION');
    try {
      const content = await fs.readFile(versionFile, 'utf-8');
      const version = content.match(/^version=(.+)$/m)?.[1] ?? '';
      const gitCommit = content.match(/^git_commit=(.+)$/m)?.[1] ?? '';
      return { version, gitCommit };
    } catch {
      return null;
    }
  }

  needsUpdate(local: LocalVersion | null, manifest: VersionManifest, channel: 'stable' | 'canary' = 'stable'): boolean {
    if (!local) return true;
    const cmp = compareVersions(manifest.version, local.version);
    if (cmp > 0) return true;
    if (cmp < 0) {
      logger.debug('remote version is older than local, skipping', {
        local: local.version,
        remote: manifest.version,
      });
      return false;
    }

    if (channel === 'canary') {
      const remoteHotfix = (manifest as CanaryManifest).hotfix_version ?? 0;
      const localHotfix = this.config.canaryHotfixVersion ?? 0;
      if (remoteHotfix > localHotfix) return true;
    }

    if (manifest.git_commit && local.gitCommit !== manifest.git_commit) return true;
    return false;
  }

  resolveTargetVersion(latest: LatestManifest): ResolvedTarget {
    try {
      const canary = latest.canary;
      if (!canary || typeof canary.rollout_percentage !== 'number') {
        logger.info('rollout resolved: channel=stable (no canary in manifest)', {
          stableVersion: latest.version,
          stableCommit: latest.git_commit,
        });
        return { manifest: latest, channel: 'stable' };
      }

      const canaryInfo = {
        canaryVersion: canary.version,
        canaryCommit: canary.git_commit,
        canaryHotfix: canary.hotfix_version ?? 0,
        rolloutPercentage: canary.rollout_percentage,
        stableVersion: latest.version,
        stableCommit: latest.git_commit,
      };

      if (this.config.canaryPolicy === 'off') {
        logger.info('rollout resolved: channel=stable (canary policy=off)', {
          ...canaryInfo,
          target: latest.version,
        });
        return { manifest: latest, channel: 'stable' };
      }

      if (this.config.canaryPolicy === 'latest') {
        logger.info('rollout resolved: channel=canary (canary policy=latest)', {
          ...canaryInfo,
          target: canary.version,
        });
        return { manifest: canary, channel: 'canary', hotfixVersion: canary.hotfix_version };
      }

      const installId = this.config.installId;
      if (!installId) {
        logger.warn('rollout resolved: channel=stable (no installId for bucketing)', canaryInfo);
        return { manifest: latest, channel: 'stable' };
      }
      const bucket = deterministicBucket(installId, canary.version);

      if (bucket < canary.rollout_percentage) {
        logger.info('rollout resolved: channel=canary', {
          ...canaryInfo,
          target: canary.version,
          installId,
          bucket,
        });
        return { manifest: canary, channel: 'canary', hotfixVersion: canary.hotfix_version };
      }

      logger.info('rollout resolved: channel=stable', {
        ...canaryInfo,
        target: latest.version,
        installId,
        bucket,
      });
      return { manifest: latest, channel: 'stable' };
    } catch (err) {
      logger.warn('canary resolution failed, falling back to stable', {
        error: String(err),
        stableVersion: latest.version,
        hasCanary: !!latest.canary,
      });
      return { manifest: latest, channel: 'stable' };
    }
  }

  private async ensureInstallId(): Promise<void> {
    if (this.config.installId) return;

    const id = crypto.randomUUID();
    this.config = { ...this.config, installId: id };

    try {
      const configFile = await readJsonFile<Record<string, unknown>>(this.configPath) ?? {};
      configFile.installId = id;
      await writeJsonFile(this.configPath, configFile);
      logger.info('generated installId', { installId: id });
    } catch (err) {
      logger.warn('failed to persist installId', { error: String(err) });
    }
  }

  private async persistCanaryState(hotfixVersion: number): Promise<void> {
    try {
      const configFile = await readJsonFile<Record<string, unknown>>(this.configPath) ?? {};
      const existing = (configFile.canary as Record<string, unknown>) ?? {};
      configFile.canary = { ...existing, hotfix_version: hotfixVersion };
      await writeJsonFile(this.configPath, configFile);
    } catch (err) {
      logger.warn('failed to persist canary state', { error: String(err) });
    }
  }

  private async downloadAndDeploy(
    packageUrl: string,
    manifest: VersionManifest,
  ): Promise<boolean> {
    const { cacheDir, versionsDir } = this.paths;
    // The tarball is unpacked with tar.exe, which cannot address a non-ASCII path
    // (see utils/win-archive.ts), so under C:\Users\<CJK name> the download staging
    // moves to an ASCII root. The extracted tree is copied into stagingDir below
    // with fs.cp, which is Unicode-safe.
    const tmpDir = await makeTarStagingDir(path.join(cacheDir, 'download-tmp'));
    const tarball = path.join(tmpDir, 'package.tar.gz');
    const baseDirName = `${manifest.version}_${manifest.git_commit}`;
    let dirName = baseDirName;
    let targetDir = path.join(versionsDir, dirName);
    const stagingDir = path.join(versionsDir, `${baseDirName}.candidate`);
    let activated = false;

    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(stagingDir, { recursive: true, force: true });
      await fs.mkdir(tmpDir, { recursive: true });

      logger.info('downloading update', {
        version: manifest.version,
        ...(this.config.ossEndpoint ? { url: updaterReleaseUrlForLog(packageUrl, this.config.ossEndpoint) } : {}),
      });
      const resp = await fetchUpdaterReleaseUrl(packageUrl, DOWNLOAD_TIMEOUT_MS, this.config.ossEndpoint);
      if (!resp.ok) {
        throw new Error(`download failed: ${resp.status} ${resp.statusText}`);
      }
      if (!resp.body) {
        throw new Error('download returned empty body');
      }

      const writeStream = createWriteStream(tarball);
      await pipeline(Readable.fromWeb(resp.body as any), writeStream);

      if (manifest.sha256) {
        const actual = await computeSha256(tarball);
        if (actual !== manifest.sha256) {
          throw new Error(
            `SHA-256 mismatch: expected ${manifest.sha256}, got ${actual}`,
          );
        }
        logger.info('SHA-256 verified');
        void this.metrics?.writeEvent('download_verified', {
          latest_version: manifest.version,
        });
      } else {
        logger.warn('manifest missing sha256, skipping integrity check');
      }

      logger.info('extracting update');
      await extractTarGz(tarball, tmpDir, ARCHIVE_EXTRACT_TIMEOUT_MS);

      const extractedDir = await this.findExtractedPackage(tmpDir);
      if (!extractedDir) {
        throw new Error('extracted package has no package.json');
      }

      const distIndex = path.join(extractedDir, 'dist', 'index.js');
      const hasDist = await fs.access(distIndex).then(() => true).catch(() => false);
      if (!hasDist) {
        throw new Error('extracted package missing dist/index.js');
      }

      // Claim the same guard as the installer before provisioning shared Node.
      // Keep it through publication and restart handoff, including failed installs.
      const owners = path.join(cacheDir, 'installation-in-progress');
      await fs.mkdir(owners, { recursive: true });
      await fs.writeFile(path.join(owners, String(process.pid)), '');
      this.publicationMarker = String(process.pid);
      if (await isInstallationInProgress(cacheDir, this.publicationMarker)) return false;
      await fs.mkdir(versionsDir, { recursive: true });
      await fs.cp(extractedDir, stagingDir, { recursive: true });

      // Provision the managed Node.js runtime when the platform supports it, so an
      // auto-upgrade migrates a system-node install onto the pinned runtime. When
      // unavailable, managedNodeBin is null and we keep using the running node.
      const managedNodeBin = await this.ensureManagedNode();
      const nodeBin = managedNodeBin ?? process.execPath;
      const childEnv = buildChildEnv(nodeBin);

      const selector = path.join(stagingDir, 'scripts', 'select-trae-agent.mjs');
      if (await fs.access(selector).then(() => true, () => false)) {
        await execFileAsync(nodeBin, [selector, stagingDir, cacheDir], { env: childEnv, timeout: 30_000 });
      }

      // Prebuilt node_modules are ABI-tied to the managed node, so only adopt them
      // once the managed runtime is in place; otherwise fall back to npm install.
      let usedPrebuiltModules = false;
      if (managedNodeBin) {
        usedPrebuiltModules = await this.ensureNodeModules(stagingDir, manifest.version);
      }

      if (!usedPrebuiltModules) {
        if (this.config.ossEndpoint) {
          throw new Error('configured OSS update requires the managed Node runtime and prebuilt node_modules');
        }
        logger.info('running npm install', { node: nodeBin, PATH: childEnv.PATH });
        await execFileAsync('npm', ['install', '--production', '--no-optional'], {
          cwd: stagingDir,
          // npm also runs this package's postinstall. Give it disposable data
          // so lifecycle scripts can run without updating the active assets.
          env: { ...childEnv, LOONGSUITE_PILOT_DATA_DIR: path.join(tmpDir, 'npm-data') },
          timeout: NPM_INSTALL_TIMEOUT_MS,
          shell: process.platform === 'win32',
        });
      }

      // The node that will actually run the new version (managed runtime when
      // provisioning succeeded, otherwise this process). The probe require()s
      // node:sqlite with no version bypass. Failure throws before current is
      // written, so the previous version stays.
      //
      // Cross-version upgrade: a deployed updater from before this migration
      // runs `require('sqlite3')` instead. The compat shim at compat/sqlite3/
      // makes that probe succeed (exit 0) so old updaters can activate new
      // versions. The shim is just `module.exports = {}`.
      logger.info('checking node:sqlite runtime', { node: nodeBin });
      await execFileAsync(nodeBin, ['-e', NODE_SQLITE_PROBE], {
        cwd: stagingDir,
        env: childEnv,
        timeout: 30_000,
      });

      if (await hookUpgradeInProgress(cacheDir)) {
        throw new Error('a prior hook asset publication may still be running');
      }

      const { currentFile, previousFile } = this.paths;
      const oldCurrent = await this.readPointerFile(currentFile);
      // The active collector can append until restart, even when there is no
      // journal yet. Downgrades to a legacy reader need the stopped installer.
      if (oldCurrent && await supportsCheckpointJournal(path.join(this.paths.versionsDir, oldCurrent))
        && !await supportsCheckpointJournal(stagingDir)) {
        throw new Error('Update lacks incremental checkpoint support. Use the installer to downgrade.');
      }
      const oldPrevious = await this.readPointerFile(previousFile);
      if (await isInstallationInProgress(cacheDir, this.publicationMarker)) return false;
      const marker = getUpgradeMarkerPath(cacheDir);
      // A postinstall subprocess can briefly outlive an updater crash.
      await fs.writeFile(marker, `${Date.now()}\n`);
      let publishedAssets = false;
      try {
        publishedAssets = await this.runPackagePostinstall(stagingDir, nodeBin, childEnv);
        // Keep the active installation intact if the same version is redeployed.
        if (await fs.access(targetDir).then(() => true).catch(() => false)) {
          const suffix = `${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)}_${Math.floor(Math.random() * 9000) + 1000}`;
          dirName = `${baseDirName}_${suffix}`;
          targetDir = path.join(versionsDir, dirName);
        }
        await fs.rename(stagingDir, targetDir);

        if (oldCurrent && oldCurrent !== dirName) {
          await this.writePointerFile(previousFile, oldCurrent);
        }

        await this.writePointerFile(currentFile, dirName);
        await this.syncInstalledScripts(targetDir);
        // Repin only after activation. A failure restores the previous installation.
        if (managedNodeBin) await this.pinNodeRuntime(managedNodeBin);
        activated = true;
      } catch (err) {
        logger.warn('failed to finalize update, restoring previous installation', { error: String(err) });
        await this.restorePointers(oldCurrent, oldPrevious);
        if (oldCurrent) {
          if (publishedAssets) {
            await this.runPackagePostinstall(path.join(versionsDir, oldCurrent), nodeBin, childEnv);
          }
          await this.syncInstalledScriptsForPointer(oldCurrent).catch((restoreErr) => {
            logger.warn('failed to restore installed scripts', { error: String(restoreErr) });
          });
        }
        throw err;
      } finally {
        await fs.rm(marker, { force: true }).catch((err) => {
          logger.warn('failed to clear hook upgrade marker', { error: String(err) });
        });
      }

      logger.info('update deployed', { version: manifest.version, dir: dirName });
      return true;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      if (!activated) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Republish hooks, skills and plugins from the exact package. The script
  // reports partial asset failures even when the npm lifecycle must exit zero.
  private async runPackagePostinstall(versionDir: string, nodeBin: string, childEnv: NodeJS.ProcessEnv): Promise<boolean> {
    const script = path.join(versionDir, 'scripts', 'postinstall.js');
    if (!await fs.access(script).then(() => true).catch(() => false)) return false;
    try {
      const { stdout, stderr } = await execFileAsync(nodeBin, [script], {
        cwd: versionDir,
        env: { ...childEnv, LOONGSUITE_PILOT_DATA_DIR: this.paths.dataDir },
        timeout: 30_000,
      });
      const output = `${stdout ?? ''}${stderr ?? ''}`.trim();
      if (/failed asset tree/.test(output)) {
        logger.warn('postinstall reported failed asset trees', { output });
      } else if (output) {
        logger.info('postinstall completed', { output });
      }
    } catch (err) {
      logger.warn('postinstall failed, continuing', { error: String(err) });
    }
    return true;
  }

  private async findExtractedPackage(dir: string): Promise<string | null> {
    const entries = await fs.readdir(dir);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      const stat = await fs.stat(fullPath);
      if (stat.isDirectory() && entry !== '.' && entry !== '..') {
        const has = await fs.access(path.join(fullPath, 'package.json'))
          .then(() => true).catch(() => false);
        if (has) return fullPath;
      }
    }
    const hasRoot = await fs.access(path.join(dir, 'package.json'))
      .then(() => true).catch(() => false);
    return hasRoot ? dir : null;
  }

  // ── Managed Node.js runtime helpers (mirror deploy/installer-opensource.sh) ──

  /**
   * Resolve the managed-node OS/arch tuple, or null when this platform has no
   * managed artifact (win-arm64, linux-musl, or anything outside the matrix) —
   * in which case the caller falls back to the running node + npm install.
   */
  private managedNodePlatform(): { os: string; arch: string } | null {
    let os: string;
    switch (process.platform) {
      case 'darwin': os = 'darwin'; break;
      case 'linux': os = 'linux'; break;
      case 'win32': os = 'win'; break;
      default:
        logger.info('managed node: unsupported platform, using system node', { platform: process.platform });
        return null;
    }
    let arch: string;
    switch (process.arch) {
      case 'arm64': arch = 'arm64'; break;
      case 'x64': arch = 'x64'; break;
      default:
        logger.info('managed node: unsupported arch, using system node', { arch: process.arch });
        return null;
    }
    if (os === 'win' && arch === 'arm64') {
      logger.info('managed node: no win-arm64 artifact, using system node');
      return null;
    }
    if (os === 'linux' && this.isMuslLibc()) {
      logger.info('managed node: no linux-musl artifact, using system node');
      return null;
    }
    return { os, arch };
  }

  private isMuslLibc(): boolean {
    try {
      const header = (process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } })?.header;
      if (header) return !header.glibcVersionRuntime;
    } catch { /* fall through to loader probe */ }
    try {
      return readdirSync('/lib').some((f) => f.startsWith('ld-musl-'));
    } catch {
      return false;
    }
  }

  /**
   * Ensure the pinned managed Node.js runtime exists under <dataDir>/runtime and
   * return its node binary, or null to signal "use the system node". Idempotent:
   * a present runtime of the right version is reused without re-downloading.
   */
  private async ensureManagedNode(): Promise<string | null> {
    const platform = this.managedNodePlatform();
    if (!platform) return null;
    const { os: osName, arch } = platform;

    const runtimeDir = path.join(this.paths.dataDir, 'runtime');
    const nodeDir = path.join(runtimeDir, `node-v${MANAGED_NODE_VERSION}-${osName}-${arch}`);
    let tmp = '';
    let stage = '';

    try {
      const existing = await this.resolveManagedNodeBin(nodeDir, osName);
      if (existing && await this.nodeReportsVersion(existing, `v${MANAGED_NODE_VERSION}`)) {
        return existing;
      }

      const ext = osName === 'win' ? 'zip' : 'tar.gz';
      const archive = `node-v${MANAGED_NODE_VERSION}-${osName}-${arch}.${ext}`;
      const base = `${this.managedDependencyBase('node')}/${MANAGED_NODE_VERSION}`;
      tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-node-'));

      logger.info('downloading managed node', { version: MANAGED_NODE_VERSION, os: osName, arch });
      await this.downloadFile(`${base}/${archive}`, path.join(tmp, archive));
      await this.downloadFile(`${base}/SHASUMS256.txt`, path.join(tmp, 'SHASUMS256.txt'));
      if (!await this.verifyChecksum(path.join(tmp, archive), path.join(tmp, 'SHASUMS256.txt'), archive)) {
        return null;
      }

      // Never delete a runtime that node-bin may still reference, even if
      // validation failed. A legacy installer may have finished during download.
      const ready = await this.resolveManagedNodeBin(nodeDir, osName);
      if (ready) return await this.nodeReportsVersion(ready, `v${MANAGED_NODE_VERSION}`) ? ready : null;
      await fs.mkdir(runtimeDir, { recursive: true });
      stage = await fs.mkdtemp(path.join(runtimeDir, '.pilot-node-'));
      await this.extractArchive(path.join(tmp, archive), stage, ext);
      const stagedDir = path.join(stage, path.basename(nodeDir));
      const stagedBin = await this.resolveManagedNodeBin(stagedDir, osName);
      if (!stagedBin) {
        logger.warn('managed node: extracted archive has no usable node binary, using system node', { nodeDir });
        return null;
      }
      if (osName === 'darwin') {
        await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', stagedDir]).catch(() => {});
      }
      await fs.rename(stagedDir, nodeDir);
      const bin = path.join(nodeDir, path.relative(stagedDir, stagedBin));
      logger.info('managed node ready', { bin });
      return bin;
    } catch (err) {
      logger.warn('managed node provisioning failed, using system node', { error: String(err) });
      return null;
    } finally {
      if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
      if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Download and unpack prebuilt node_modules into <versionDir>/node_modules,
   * returning true on success. false means the caller should npm install instead.
   */
  private async ensureNodeModules(versionDir: string, appVersion: string): Promise<boolean> {
    const platform = this.managedNodePlatform();
    if (!platform) return false;
    const { os: osName, arch } = platform;

    const modulesDir = path.join(versionDir, 'node_modules');
    const stamp = `${appVersion} ${osName} ${arch}`;
    const archive = `node-modules-${osName}-${arch}.tar.gz`;
    const base = `${this.managedDependencyBase('node-modules')}/${appVersion}`;
    let tmp = '';

    try {
      // Stage inside versionsDir (same filesystem as versionDir) so the final rename
      // can't hit EXDEV across a separate tmpfs. Exception: a non-ASCII versionsDir
      // (C:\Users\<CJK name>\...) is invisible to tar.exe, so staging then moves to an
      // ASCII root and replaceDirWith below handles the possible cross-volume move.
      tmp = await makeTarStagingDir(path.join(this.paths.versionsDir, `.pilot-nm-${process.pid}`));

      logger.info('downloading prebuilt node_modules', { appVersion, os: osName, arch });
      await this.downloadFile(`${base}/${archive}`, path.join(tmp, archive));
      await this.downloadFile(`${base}/SHASUMS256.txt`, path.join(tmp, 'SHASUMS256.txt'));
      if (!await this.verifyChecksum(path.join(tmp, archive), path.join(tmp, 'SHASUMS256.txt'), archive)) {
        return false;
      }

      const stage = path.join(tmp, 'stage');
      await fs.mkdir(stage, { recursive: true });
      await extractTarGz(path.join(tmp, archive), stage, ARCHIVE_EXTRACT_TIMEOUT_MS);
      const stagedModules = path.join(stage, 'node_modules');
      if (!await fs.access(stagedModules).then(() => true).catch(() => false)) {
        logger.warn('prebuilt node_modules archive has no node_modules/');
        return false;
      }
      await fs.writeFile(path.join(stagedModules, '.pilot-modules-version'), stamp + '\n');
      await replaceDirWith(stagedModules, modulesDir);
      logger.info('prebuilt node_modules installed', { appVersion });
      return true;
    } catch (err) {
      logger.warn('prebuilt node_modules provisioning failed', { error: String(err) });
      return false;
    } finally {
      if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async resolveManagedNodeBin(nodeDir: string, osName: string): Promise<string | null> {
    // Prefer the bin/ layout; official Node.js win zips put node.exe at the root.
    const candidates = osName === 'win'
      ? [path.join(nodeDir, 'bin', 'node.exe'), path.join(nodeDir, 'node.exe')]
      : [path.join(nodeDir, 'bin', 'node')];
    for (const c of candidates) {
      if (await fs.access(c).then(() => true).catch(() => false)) return c;
    }
    return null;
  }

  private async nodeReportsVersion(nodeBin: string, want: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(nodeBin, ['--version'], { timeout: 10_000 });
      return stdout.trim() === want;
    } catch {
      return false;
    }
  }

  private managedDependencyBase(kind: 'node' | 'node-modules'): string {
    const derived = kind === 'node-modules'
      ? releaseDependenciesBaseUrl(this.config.packageUrl, this.config.manifestUrl)
      : undefined;
    const defaultBase = this.config.ossEndpoint
      ? `${this.config.ossEndpoint}/loongsuite-pilot/deps`
      : DEFAULT_MANAGED_DEPS_BASE;
    return `${derived ?? defaultBase}/${kind}`;
  }

  private async downloadFile(url: string, dest: string): Promise<void> {
    const requestedUrl = this.config.ossEndpoint ? resolveOssReleaseUrl(url, this.config.ossEndpoint) : url;
    let resp: Response;
    try {
      resp = await fetchUpdaterReleaseUrl(url, MANAGED_NODE_DOWNLOAD_TIMEOUT_MS, this.config.ossEndpoint);
    } catch (err) {
      throw new Error(`download failed (${requestedUrl}): ${String(err)}`);
    }
    const requestUrl = resp.url || requestedUrl;
    if (!resp.ok) throw new Error(`download failed: ${resp.status} ${resp.statusText} (${requestUrl})`);
    if (!resp.body) throw new Error(`download returned empty body (${requestUrl})`);
    await pipeline(Readable.fromWeb(resp.body as any), createWriteStream(dest));
  }

  /**
   * Verify <archive> against a "<sha256>  <name>" line in <shasumsFile>. Accepts
   * sha256sum binary-mode lines ("<hash> *<name>"). Returns false (never throws)
   * so a bad/missing sum degrades to the system-node fallback.
   */
  private async verifyChecksum(archive: string, shasumsFile: string, name: string): Promise<boolean> {
    try {
      const content = await fs.readFile(shasumsFile, 'utf-8');
      let expected: string | null = null;
      for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        const sep = line.search(/\s/);
        if (sep < 0) continue;
        let file = line.slice(sep).trim();
        if (file.startsWith('*')) file = file.slice(1);
        if (file === name) {
          expected = line.slice(0, sep);
          break;
        }
      }
      if (!expected) {
        logger.warn('managed node: SHASUMS256.txt has no entry', { name });
        return false;
      }
      const actual = await computeSha256(archive);
      if (expected !== actual) {
        logger.warn('managed node: sha256 mismatch', { name, expected, actual });
        return false;
      }
      return true;
    } catch (err) {
      logger.warn('managed node: checksum verification error', { name, error: String(err) });
      return false;
    }
  }

  private async extractArchive(archive: string, destDir: string, ext: string): Promise<void> {
    if (ext === 'zip') {
      // Expand-Archive is always available on Windows; mirrors installer .ps1.
      const q = (s: string) => s.replace(/'/g, "''");
      await execFileAsync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Expand-Archive -LiteralPath '${q(archive)}' -DestinationPath '${q(destDir)}' -Force`,
      ], { timeout: ARCHIVE_EXTRACT_TIMEOUT_MS });
    } else {
      // Windows only ever takes the zip branch above, which is why a non-ASCII
      // destDir (<dataDir>/runtime under a CJK profile) is safe here: Expand-Archive
      // is Unicode-safe, tar.exe would not be. extractTarGz still routes through
      // System32\tar.exe so a Git-for-Windows GNU tar on PATH cannot capture it.
      await extractTarGz(archive, destDir, ARCHIVE_EXTRACT_TIMEOUT_MS);
    }
  }

  private async pinNodeRuntime(nodeBin: string): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.paths.nodePinFile), { recursive: true });
      await this.writePointerFile(this.paths.nodePinFile, nodeBin);
      logger.info('pinned managed node runtime', { nodeBin, pin: this.paths.nodePinFile });
    } catch (err) {
      // The freshly activated version ships node_modules compiled against the managed
      // node ABI. If the CLI wrapper cannot be repointed at that runtime, the collector
      // restarts on the old (system) node and crash-loops on ABI-mismatched native
      // addons — a state the version-only self-heal cannot detect or repair. Surface it
      // (event + alarm) and rethrow so the caller rolls the pointers back to the
      // previous, ABI-consistent install rather than marking the upgrade successful.
      void this.metrics?.writeEvent('managed_node_pin_failed', {
        error: String(err),
        node_bin: nodeBin,
        pin: this.paths.nodePinFile,
      });
      void this.metrics?.writeAlarm(
        'UPDATER_NODE_PIN_ALARM', '2',
        `failed to pin managed node runtime at ${this.paths.nodePinFile}: ${String(err)}`,
      );
      logger.error('failed to pin managed node runtime, aborting activation', {
        error: String(err),
        pin: this.paths.nodePinFile,
      });
      throw err;
    }
  }

  private async writeHeartbeat(): Promise<void> {
    try {
      const currentName = await this.readPointerFile(this.paths.currentFile);
      let local: LocalVersion | null = null;
      if (currentName) {
        const versionFile = path.join(this.paths.versionsDir, currentName, 'VERSION');
        try {
          const content = await fs.readFile(versionFile, 'utf-8');
          const version = content.match(/^version=(.+)$/m)?.[1] ?? 'unknown';
          const gitCommit = content.match(/^git_commit=(.+)$/m)?.[1] ?? '';
          local = { version, gitCommit };
        } catch {
          local = null;
        }
      }

      const state: UpdaterRuntimeState = {
        status: this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? 'degraded' : 'running',
        pid: process.pid,
        version: local?.version ?? 'unknown',
        versionDir: currentName,
        updatedAt: new Date().toISOString(),
        consecutiveFailures: this.consecutiveFailures,
      };
      if (local?.gitCommit) state.gitCommit = local.gitCommit;
      if (this.nextCheckAt > 0) {
        state.nextCheckAt = new Date(this.nextCheckAt).toISOString();
      }

      await writeJsonFile(this.paths.runtimeFile, state);
    } catch (err) {
      logger.warn('failed to write updater heartbeat', { error: String(err) });
    }
  }

  private async syncInstalledScripts(versionDir: string): Promise<void> {
    const { bootstrapDir, loongsuitePilotBin } = this.paths;
    const srcDir = path.join(versionDir, 'scripts');

    await fs.mkdir(bootstrapDir, { recursive: true });
    for (const name of ['collector-daemon.js', 'updater-daemon.js']) {
      const src = path.join(srcDir, name);
      const dst = path.join(bootstrapDir, name);
      await this.copyFileAtomic(src, dst);
    }

    const cliExt = process.platform === 'win32' ? '.ps1' : '.sh';
    const cliScript = path.join(srcDir, `loongsuite-pilot${cliExt}`);
    await fs.mkdir(path.dirname(loongsuitePilotBin), { recursive: true });
    await this.copyFileAtomic(cliScript, loongsuitePilotBin, 0o755);

    // Remove any stale same-name script from older installs that would shadow the
    // .cmd shim. Destination is already -service.ps1 on win32 (see pilotBinPath);
    // without this cleanup the first post-upgrade sync would leave the legacy
    // loongsuite-pilot.ps1 in place and re-break bare-command resolution.
    if (process.platform === 'win32') {
      const legacyPs1 = path.join(path.dirname(loongsuitePilotBin), 'loongsuite-pilot.ps1');
      await fs.rm(legacyPs1, { force: true }).catch(() => undefined);
    }

    logger.info('installed scripts synced');
  }

  private async syncInstalledScriptsForPointer(versionName: string): Promise<void> {
    const dir = path.join(this.paths.versionsDir, versionName);
    const exists = await fs.access(dir).then(() => true).catch(() => false);
    if (!exists) return;
    await this.syncInstalledScripts(dir);
  }

  private async copyFileAtomic(src: string, dst: string, mode?: number): Promise<void> {
    const srcContent = await fs.readFile(src);
    const dstContent = await fs.readFile(dst).catch(() => null);
    if (dstContent && srcContent.equals(dstContent)) {
      if (mode !== undefined) {
        const stat = await fs.stat(dst);
        if ((stat.mode & 0o777) !== mode) {
          await fs.chmod(dst, mode);
        }
      }
      return;
    }
    const tmp = dst + '.tmp';
    await fs.copyFile(src, tmp);
    if (mode !== undefined) {
      await fs.chmod(tmp, mode);
    }
    await fs.rename(tmp, dst);
  }

  private async writePointerFile(filePath: string, value: string): Promise<void> {
    const tmp = filePath + '.tmp';
    await fs.writeFile(tmp, value + '\n');
    await fs.rename(tmp, filePath);
  }

  private async restorePointers(currentValue: string | null, previousValue: string | null): Promise<void> {
    const { currentFile, previousFile } = this.paths;
    if (currentValue) {
      await this.writePointerFile(currentFile, currentValue);
    } else {
      await fs.rm(currentFile, { force: true });
    }

    if (previousValue) {
      await this.writePointerFile(previousFile, previousValue);
    } else {
      await fs.rm(previousFile, { force: true });
    }
  }

  private async restartCollector(
    targetVersion: string,
    requireNewPid: boolean,
    targetGitCommit = '',
  ): Promise<void> {
    logger.info('restarting collector service');
    const previousRuntime = requireNewPid ? await this.readCollectorRuntime() : null;
    const previousPid = typeof previousRuntime?.pid === 'number' ? previousRuntime.pid : null;
    const restartStartedAt = Date.now();
    let recoveryAttempted = false;
    let diagnosed: {
      detail: string;
      diagnosis: string;
      stage: string;
      breadcrumb: RestartFailureBreadcrumb | null;
    } | null = null;

    try {
      await this.runCollectorCommand('restart-collector');
    } catch (err: unknown) {
      diagnosed = await this.diagnoseCollectorRestartFailure(restartStartedAt, err);
      logger.warn('collector restart failed', {
        error: diagnosed.detail,
        stage: diagnosed.stage,
        initType: diagnosed.breadcrumb?.init_type,
        diag: diagnosed.breadcrumb?.diag,
      });
      try {
        await this.startCollectorForRecovery(err);
        recoveryAttempted = true;
      } catch (recoveryErr) {
        // Alarm only when recovery also failed: a start-collector rescue after a
        // timed-out restart is the #328 path working, not a stuck collector.
        void this.metrics?.writeAlarm(
          'UPDATER_FAILURE_ALARM', '2',
          `collector restart command failed: ${diagnosed.detail} | ${diagnosed.diagnosis}`,
        );
        throw recoveryErr;
      }
    }

    try {
      await this.waitForCollectorHealth(
        targetVersion,
        restartStartedAt,
        previousPid,
        targetGitCommit,
      );
    } catch (healthErr) {
      if (recoveryAttempted) {
        const first = diagnosed
          ? `${diagnosed.detail} | ${diagnosed.diagnosis}`
          : 'restart-collector failed';
        const healthReason = healthErr instanceof Error ? healthErr.message : String(healthErr);
        void this.metrics?.writeAlarm(
          'UPDATER_FAILURE_ALARM', '2',
          `collector restart command failed: ${first}; health check failed after start-collector recovery: ${healthReason}`,
        );
        throw healthErr;
      }
      logger.warn('collector failed post-restart health check; attempting start-only recovery', {
        error: String(healthErr),
      });
      await this.startCollectorForRecovery(healthErr);
      await this.waitForCollectorHealth(
        targetVersion,
        restartStartedAt,
        previousPid,
        targetGitCommit,
      );
    }

    logger.info('collector restarted and healthy', { targetVersion });
  }

  private async runCollectorCommand(
    command: 'restart-collector' | 'start-collector' | 'schedule-updater-restart',
  ): Promise<void> {
    const bin = this.paths.loongsuitePilotBin;
    const commandArgs = command === 'restart-collector'
      ? [command, '--defer-updater-restart']
      : [command];
    let result: { stdout: string; stderr: string };
    if (process.platform === 'win32') {
      result = await execFileAsync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bin, ...commandArgs,
      ], { timeout: COLLECTOR_COMMAND_TIMEOUT_MS });
    } else {
      result = await execFileAsync(bin, commandArgs, { timeout: COLLECTOR_COMMAND_TIMEOUT_MS });
    }
    const output = (result.stdout || '').trim();
    if (output) logger.info(`${command} output`, { output });
  }

  private async startCollectorForRecovery(cause: unknown): Promise<void> {
    try {
      await this.runCollectorCommand('start-collector');
    } catch (recoveryErr) {
      throw new Error(
        `collector restart failed (${this.formatCommandFailure(cause)}); `
          + `start-only recovery also failed (${this.formatCommandFailure(recoveryErr)})`,
      );
    }
  }

  private async diagnoseCollectorRestartFailure(
    attemptStartedAt: number,
    err: unknown,
  ): Promise<{
    detail: string;
    diagnosis: string;
    stage: string;
    breadcrumb: RestartFailureBreadcrumb | null;
  }> {
    const detail = describeRestartCommandError(err);
    if (isRestartCommandTimeout(err)) {
      writeRestartFailure(this.paths.dataDir, 'collector', {
        stage: 'timeout',
        detail: 'restart command killed by timeout before it reported a stage',
      });
    }
    let breadcrumb: RestartFailureBreadcrumb | null = null;
    try {
      breadcrumb = await readRestartFailure(this.paths.dataDir, 'collector');
      if (breadcrumb && !isRestartFailureFresh(breadcrumb, attemptStartedAt)) breadcrumb = null;
    } catch {
      breadcrumb = null;
    }
    const diagnosis = breadcrumb
      ? summarizeRestartFailure(breadcrumb)
      : isRestartCommandTimeout(err)
        ? 'stage=timeout reason="restart command killed by timeout before it reported a stage"'
        : 'stage=unknown reason="restart command left no diagnostics"';
    return {
      detail,
      diagnosis,
      stage: breadcrumb?.stage ?? (isRestartCommandTimeout(err) ? 'timeout' : 'unknown'),
      breadcrumb,
    };
  }

  private formatCommandFailure(error: unknown): string {
    const err = error as {
      message?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
    };
    const fields = [`error=${String(err?.message ?? error)}`];
    if (err?.stdout !== undefined && String(err.stdout).trim()) {
      fields.push(`stdout=${JSON.stringify(String(err.stdout).trim())}`);
    }
    if (err?.stderr !== undefined && String(err.stderr).trim()) {
      fields.push(`stderr=${JSON.stringify(String(err.stderr).trim())}`);
    }
    if (err?.code !== undefined) fields.push(`code=${String(err.code)}`);
    if (err?.killed !== undefined) fields.push(`killed=${String(err.killed)}`);
    if (err?.signal !== undefined) fields.push(`signal=${String(err.signal)}`);
    return fields.join(', ');
  }

  // The delayed command can wake up during a manual install that then fails
  // preflight. Retry only the rejected handoff in this still-running updater.
  private async retryBlockedHandoff(): Promise<boolean> {
    const pending = this.pendingHandoff;
    if (!pending) return false;
    const failure = await readRestartFailure(this.paths.dataDir, 'updater');
    if (failure?.stage !== 'service-manager-refused' || failure.detail !== 'Pilot installation in progress'
      || !isRestartFailureFresh(failure, pending.requestedAt, 0)) return false;
    const pid = await this.readPointerFile(path.join(this.paths.dataDir, 'loongsuite-pilot-updater.pid'));
    if (pid !== String(process.pid) || await this.readPointerFile(this.paths.currentFile) !== pending.current) {
      this.pendingHandoff = undefined;
      return false;
    }
    if (!await isInstallationInProgress(this.paths.cacheDir)) {
      // Consume this refusal once, even if queuing the new command fails.
      this.pendingHandoff = undefined;
      await this.scheduleUpdaterRestart();
    }
    return true;
  }

  private async scheduleUpdaterRestart(): Promise<void> {
    // Defer the updater handoff until collector health and success bookkeeping
    // are complete, otherwise a slow startup could kill this verification.
    try {
      const current = await this.readPointerFile(this.paths.currentFile);
      const requestedAt = Date.now();
      await this.runCollectorCommand('schedule-updater-restart');
      this.pendingHandoff = current ? { current, requestedAt } : undefined;
    } catch (err) {
      logger.warn('failed to schedule updater restart', { error: String(err) });
    }
  }

  private async readCollectorRuntime(): Promise<CollectorRuntimeRecord | null> {
    return readJsonFile<CollectorRuntimeRecord>(this.paths.collectorRuntimeFile);
  }

  private async recoverCurrentCollectorIfNeeded(target: LocalVersion): Promise<boolean> {
    const runtime = await this.readCollectorRuntime();
    if (await isInstallationInProgress(this.paths.cacheDir)) return false;
    const healthFailure = this.collectorHealthFailure(
      runtime,
      target.version,
      0,
      null,
      target.gitCommit,
    );
    if (!healthFailure) return false;

    const livePid = this.liveCollectorPid(runtime);
    if (livePid !== null) {
      logger.warn('current version is installed but a stale collector is still alive; restarting it', {
        targetVersion: target.version,
        targetGitCommit: target.gitCommit || undefined,
        collectorPid: livePid,
        error: healthFailure,
      });
      await this.restartCollector(target.version, true, target.gitCommit);
      return true;
    }

    logger.warn('current version is installed but collector is not running; attempting start-only recovery', {
      targetVersion: target.version,
      targetGitCommit: target.gitCommit || undefined,
      error: healthFailure,
    });
    const recoveryStartedAt = Date.now();
    await this.startCollectorForRecovery(new Error(healthFailure));
    await this.waitForCollectorHealth(
      target.version,
      recoveryStartedAt,
      null,
      target.gitCommit,
    );
    logger.info('collector recovered and healthy', { targetVersion: target.version });
    return true;
  }

  private liveCollectorPid(runtime: CollectorRuntimeRecord | null): number | null {
    const pid = runtime?.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
    try {
      process.kill(pid as number, 0);
      return pid as number;
    } catch {
      return null;
    }
  }

  private async waitForCollectorHealth(
    targetVersion: string,
    notBeforeMs: number,
    previousPid: number | null,
    targetGitCommit = '',
  ): Promise<void> {
    const deadline = Date.now() + COLLECTOR_HEALTH_TIMEOUT_MS;
    let lastFailure = 'runtime record not found';

    while (true) {
      const runtime = await this.readCollectorRuntime();
      lastFailure = this.collectorHealthFailure(
        runtime,
        targetVersion,
        notBeforeMs,
        previousPid,
        targetGitCommit,
      );
      if (!lastFailure) return;
      if (Date.now() >= deadline) break;
      await new Promise<void>((resolve) => setTimeout(resolve, COLLECTOR_HEALTH_POLL_MS));
    }

    throw new Error(
      `collector did not become healthy within ${COLLECTOR_HEALTH_TIMEOUT_MS}ms: ${lastFailure}`,
    );
  }

  private collectorHealthFailure(
    runtime: CollectorRuntimeRecord | null,
    targetVersion: string,
    notBeforeMs: number,
    previousPid: number | null,
    targetGitCommit = '',
  ): string {
    if (!runtime) return 'runtime record not found';
    if (runtime.status !== 'active') return `runtime status is ${String(runtime.status)}`;
    if (runtime.packageVersion !== targetVersion) {
      return `runtime version is ${String(runtime.packageVersion)}, expected ${targetVersion}`;
    }
    if (targetGitCommit && runtime.gitCommit !== targetGitCommit) {
      return `runtime git commit is ${String(runtime.gitCommit)}, expected ${targetGitCommit}`;
    }

    const updatedAtMs = typeof runtime.updatedAt === 'string' ? Date.parse(runtime.updatedAt) : NaN;
    if (!Number.isFinite(updatedAtMs) || updatedAtMs < notBeforeMs) {
      return 'runtime record predates restart';
    }

    const pid = runtime.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 0) return 'runtime PID is invalid';
    if (previousPid !== null && pid === previousPid) return 'collector PID did not change';
    if (this.liveCollectorPid(runtime) === null) return `collector PID ${String(pid)} is not alive`;
    return '';
  }

  private async gcOldVersions(): Promise<void> {
    const { versionsDir, currentFile, previousFile } = this.paths;
    try {
      if (await isInstallationInProgress(this.paths.cacheDir, this.publicationMarker)) return;
      const currentName = await this.readPointerFile(currentFile);
      if (!currentName) {
        logger.debug('skipping version gc: current pointer missing');
        return;
      }
      const previousName = await this.readPointerFile(previousFile);

      let entries: string[];
      try {
        entries = await fs.readdir(versionsDir);
      } catch {
        return;
      }

      const staleVersions: Array<{ entry: string; fullPath: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        if (entry === currentName || entry === previousName) continue;
        const fullPath = path.join(versionsDir, entry);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (stat?.isDirectory() && Date.now() - stat.mtimeMs >= MIN_VERSION_GC_AGE_MS) {
          staleVersions.push({ entry, fullPath, mtimeMs: stat.mtimeMs });
        }
      }

      staleVersions.sort((a, b) => a.mtimeMs - b.mtimeMs || a.entry.localeCompare(b.entry));
      for (const version of staleVersions.slice(0, MAX_VERSION_GC_REMOVALS_PER_CHECK)) {
        const latestCurrent = await this.readPointerFile(currentFile);
        const latestPrevious = await this.readPointerFile(previousFile);
        if (!latestCurrent || version.entry === latestCurrent || version.entry === latestPrevious) continue;
        const latestStat = await fs.stat(version.fullPath).catch(() => null);
        if (!latestStat?.isDirectory() || !(Date.now() - latestStat.mtimeMs >= MIN_VERSION_GC_AGE_MS)) continue;
        if (await isInstallationInProgress(this.paths.cacheDir, this.publicationMarker)) return;
        logger.info('removing old version', {
          dir: version.entry,
          remaining: staleVersions.length - 1,
        });
        await fs.rm(version.fullPath, { recursive: true, force: true });
      }
    } catch (err) {
      logger.debug('gc failed', { error: String(err) });
    }
  }

  private async resolveCurrentVersionDir(): Promise<string | null> {
    const { versionsDir, currentFile, cacheDir } = this.paths;
    const name = await this.readPointerFile(currentFile);
    if (name) {
      const dir = path.join(versionsDir, name);
      const exists = await fs.access(dir).then(() => true).catch(() => false);
      if (exists) return dir;
    }

    // Legacy fallback
    const legacyDir = path.join(cacheDir, 'package');
    const legacyExists = await fs.access(path.join(legacyDir, 'dist', 'index.js'))
      .then(() => true).catch(() => false);
    return legacyExists ? legacyDir : null;
  }

  private async readPointerFile(filePath: string): Promise<string | null> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const trimmed = content.trim();
      return trimmed || null;
    } catch {
      return null;
    }
  }
}

async function supportsCheckpointJournal(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(dir, 'dist', 'checkpoint-export.cjs'))).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
