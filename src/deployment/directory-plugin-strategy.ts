import * as crypto from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentDefinition,
  DeployResult,
  DeployStrategy,
  DeployedAgentRecord,
  DirectoryPluginActivationConfig,
  DirectoryPluginConfig,
} from '../types/index.js';
import { detectAgent } from './detect-utils.js';
import { hermesCliCandidatePaths } from './agent-def-loader.js';
import { createLogger } from '../utils/logger.js';
import { rootTriggerEnabled } from '../utils/producer-log-dir.js';
import { agentConfigOwner, ensureAgentConfigDirectory } from './agent-config-owner.js';
import { hermesProfileTargets, type HermesProfileTarget } from './hermes-profile-targets.js';

const logger = createLogger('DirectoryPluginStrategy');

const DEFAULT_MARKER_FILE = '.loongsuite-pilot-managed.json';
const MARKER_SCHEMA_VERSION = 1;
const MARKER_OWNER = 'loongsuite-pilot';
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const DEFAULT_ACTIVATION_TIMEOUT_MS = 30_000;
const execFile = promisify(execFileCallback);

interface DirectoryPluginMarker {
  schemaVersion: typeof MARKER_SCHEMA_VERSION;
  owner: typeof MARKER_OWNER;
  agentId: string;
  sourceHash: string;
  dataDir?: string;
  activationHash?: string;
  activationStatus?: 'activated' | 'unsupported';
  hermesProfile?: string;
}

interface ActivationCommandOutput {
  stdout: string;
  stderr: string;
}
type ActivationIdentity = { uid: number; gid: number } | undefined;

type TargetState =
  | { kind: 'missing' }
  | { kind: 'empty' }
  | { kind: 'managed'; marker: DirectoryPluginMarker }
  | { kind: 'unmanaged' };

export class DirectoryPluginStrategy implements DeployStrategy {
  private readonly dataDir?: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ? path.resolve(dataDir) : undefined;
  }

  async detect(def: AgentDefinition): Promise<boolean> {
    const command = def.directoryPlugin?.activation?.command;
    // Hermes may be installed under ~/.local/bin without a ~/.hermes directory
    // or an entry on the collector service's PATH. Its CLI is the detection gate.
    if (def.id === 'hermes-agent' && command) {
      return (await this.resolveActivationCommand(def)) !== null;
    }
    if (!(await detectAgent(def.detection))) return false;
    return !command || (await this.resolveActivationCommand(def)) !== null;
  }

  private async resolveActivationCommand(def: AgentDefinition): Promise<string | null> {
    const command = def.directoryPlugin?.activation?.command;
    if (!command) return null;

    if (def.id === 'hermes-agent') {
      const candidates = hermesCliCandidatePaths(def.detection.paths[0] ?? '~/.hermes');
      const defaultName = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
      const explicitOverride = Boolean(process.env.HERMES_CLI);
      const isDefaultCommand = command === defaultName
        || candidates.some(candidate => path.normalize(candidate) === path.normalize(command));
      if (!explicitOverride && isDefaultCommand) {
        for (const candidate of [...candidates, defaultName]) {
          if (await this.commandAvailable(candidate)) return candidate;
        }
        return null;
      }
    }
    return await this.commandAvailable(command) ? command : null;
  }

  private async commandAvailable(command: string): Promise<boolean> {
    // A home directory can outlive the CLI. Check the command we will actually
    // spawn, without using the generic detection cache in a long-running agent.
    if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
      try {
        const stat = await fs.stat(command);
        if (!stat.isFile()) return false;
        await fs.access(command, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
    try {
      await execFile(process.platform === 'win32' ? 'where.exe' : 'which', [command], {
        timeout: 2000,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async needsDeploy(
    def: AgentDefinition,
    _record?: DeployedAgentRecord,
  ): Promise<boolean> {
    if (!this.deploysHermesProfiles(def)) return this.needsDeployAt(def);
    try {
      const { targets, failures } = await hermesProfileTargets(def.directoryPlugin!.targetDir);
      if (failures.length) return true;
      for (const target of targets) {
        if (await this.needsDeployAt(this.atTarget(def, target), target)) return true;
      }
      return false;
    } catch (error) {
      logger.warn('failed to discover Hermes profiles', { error: String(error) });
      return true;
    }
  }

  private deploysHermesProfiles(def: AgentDefinition): boolean {
    return def.id === 'hermes-agent' && def.directoryPlugin?.hermesProfiles === true;
  }

  private atTarget(def: AgentDefinition, target: HermesProfileTarget): AgentDefinition {
    return { ...def, directoryPlugin: { ...def.directoryPlugin!, targetDir: target.targetDir } };
  }

  private async needsDeployAt(def: AgentDefinition, target?: HermesProfileTarget): Promise<boolean> {
    const config = def.directoryPlugin;
    if (!config) return true;

    try {
      const markerFile = this.resolveMarkerFile(config);
      const targetState = await this.inspectTarget(config.targetDir, markerFile, def.id);
      if (targetState.kind !== 'managed') return true;

      const sourceHash = await this.hashDirectory(config.sourceDir, markerFile);
      if (targetState.marker.sourceHash !== sourceHash) return true;
      if (this.dataDir && targetState.marker.dataDir !== this.dataDir) return true;
      if (targetState.marker.activationHash !== this.hashActivation(config.activation)) return true;
      if (target && (targetState.marker.hermesProfile !== target.name
        || (target.name !== 'default' && targetState.marker.activationStatus !== 'activated'))) return true;

      const targetHash = await this.hashDirectory(
        config.targetDir,
        markerFile,
        config.sourceDir,
      );
      return targetHash !== targetState.marker.sourceHash;
    } catch (err) {
      logger.warn('failed to inspect directory plugin', {
        agentId: def.id,
        error: String(err),
      });
      return true;
    }
  }

  async deploy(def: AgentDefinition): Promise<DeployResult> {
    if (!this.deploysHermesProfiles(def)) return this.deployAt(def);
    const result: DeployResult = { agentId: def.id, deployMode: 'directory-plugin', success: true };
    try {
      const { targets, failures } = await hermesProfileTargets(def.directoryPlugin!.targetDir);
      let changed = false;
      // Hermes serializes plugin admission against the installation's shared
      // package-manager state. Keep the CLI operations serial even though the
      // target files, config and runtime plugin registries are per profile.
      for (const target of targets) {
        const scoped = this.atTarget(def, target);
        if (!(await this.needsDeployAt(scoped, target))) continue;
        const attempt = await this.deployAt(scoped, target);
        if (!attempt.success) failures.push(`${target.name}: ${attempt.error}`);
        changed = true;
      }
      if (failures.length) return { ...result, success: false, cleanupRequired: targets.length > 0,
        error: `Hermes profile deployment incomplete: ${failures.join('; ')}` };
      return changed ? result : { ...result, skipped: true, reason: 'up-to-date' };
    } catch (error) {
      return { ...result, success: false, error: String(error) };
    }
  }

  private async deployAt(def: AgentDefinition, target?: HermesProfileTarget): Promise<DeployResult> {
    const config = def.directoryPlugin;
    if (!config) {
      return {
        success: false,
        agentId: def.id,
        deployMode: 'directory-plugin',
        error: 'missing directoryPlugin config',
      };
    }

    let stagingDir: string | undefined;
    try {
      const markerFile = this.resolveMarkerFile(config);
      const sourceDir = path.resolve(config.sourceDir);
      const targetDir = path.resolve(config.targetDir);
      this.assertNonOverlappingPaths(sourceDir, targetDir);
      await this.assertDirectory(sourceDir, 'sourceDir');

      const targetState = await this.inspectTarget(targetDir, markerFile, def.id);
      if (targetState.kind === 'unmanaged') {
        throw new Error(`refusing to overwrite unmanaged non-empty directory: ${targetDir}`);
      }
      if (target && targetState.kind === 'managed' && !this.markerBelongsToPilot(targetState.marker)) {
        throw new Error('plugin belongs to a different Pilot data directory');
      }

      const sourceHash = await this.hashDirectory(sourceDir, markerFile);
      const parentDir = path.dirname(targetDir);
      await ensureAgentConfigDirectory(parentDir);
      stagingDir = await fs.mkdtemp(
        path.join(parentDir, `.${path.basename(targetDir)}.loongsuite-pilot-`),
      );

      await this.copyDirectoryContents(sourceDir, stagingDir);
      const stagedHash = await this.hashDirectory(stagingDir, markerFile);
      if (stagedHash !== sourceHash) {
        throw new Error('source directory changed while it was being copied');
      }

      const marker: DirectoryPluginMarker = {
        schemaVersion: MARKER_SCHEMA_VERSION,
        owner: MARKER_OWNER,
        agentId: def.id,
        sourceHash,
        ...(this.dataDir ? { dataDir: this.dataDir } : {}),
        ...(target ? { hermesProfile: target.name } : {}),
      };
      await this.writeMarker(stagingDir, markerFile, marker);
      // mkdtemp is 0700. Root-triggered installation must leave managed plugin
      // code readable when the business process subsequently drops privileges.
      if (process.getuid?.() === 0 && rootTriggerEnabled()) await fs.chmod(stagingDir, 0o755);

      if (targetState.kind === 'missing') {
        await fs.rename(stagingDir, targetDir);
      } else {
        await this.replaceExistingTarget(
          targetDir,
          stagingDir,
          markerFile,
          def.id,
          targetState.kind,
        );
      }
      stagingDir = undefined;

      const activationHash = this.hashActivation(config.activation);
      let activationStatus: DirectoryPluginMarker['activationStatus'];
      if (config.activation && activationHash) {
        const command = await this.resolveActivationCommand(def);
        activationStatus = await this.activate(command
          ? { ...config.activation, command }
          : config.activation, await this.activationIdentity(def, target?.home), target);
        if (target && target.name !== 'default' && activationStatus !== 'activated') {
          throw new Error('Hermes CLI does not support native plugin activation for this profile');
        }
        marker.activationHash = activationHash;
        marker.activationStatus = activationStatus;
        await this.writeMarker(targetDir, markerFile, marker);
      }

      logger.info('directory plugin deployed', {
        agentId: def.id,
        targetDir,
        sourceHash,
        activationStatus: activationStatus ?? 'not-configured',
      });
      return { success: true, agentId: def.id, deployMode: 'directory-plugin' };
    } catch (err) {
      return {
        success: false,
        agentId: def.id,
        deployMode: 'directory-plugin',
        error: String(err),
      };
    } finally {
      if (stagingDir) {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async undeploy(def: AgentDefinition): Promise<boolean> {
    if (!this.deploysHermesProfiles(def)) return this.undeployAt(def);
    return this.undeployHermesProfiles(def);
  }

  async undeployHermesProfiles(
    def: AgentDefinition,
    recordedTargetDir?: string,
    discoveredOnly = false,
  ): Promise<boolean> {
    if (!def.directoryPlugin) return false;
    let ok = true;
    const seen = new Set<string>();
    const primary = new Set([def.directoryPlugin.targetDir, recordedTargetDir]
      .filter((value): value is string => typeof value === 'string' && path.isAbsolute(value)).map(p => path.resolve(p)));
    for (const dir of primary) {
      try {
        const { targets, failures } = await hermesProfileTargets(dir, true);
        if (failures.length) {
          logger.warn('Hermes profile cleanup discovery incomplete', { failures });
          ok = false;
        }
        for (const target of targets) {
          if (seen.has(target.targetDir) || (discoveredOnly && (!target.discovered || primary.has(target.targetDir)))) continue;
          seen.add(target.targetDir);
          if (!await this.undeployAt(this.atTarget(def, target), target, discoveredOnly)) ok = false;
        }
      } catch (error) {
        ok = false;
        logger.warn('failed to discover Hermes profile cleanup targets', { error: String(error) });
      }
    }
    return ok;
  }

  private markerBelongsToPilot(marker: DirectoryPluginMarker): boolean {
    return !this.dataDir || marker.dataDir === undefined
      || (typeof marker.dataDir === 'string' && path.resolve(marker.dataDir) === this.dataDir);
  }

  private async undeployAt(def: AgentDefinition, target?: HermesProfileTarget, discoveredOnly = false): Promise<boolean> {
    const config = def.directoryPlugin;
    if (!config) return false;

    try {
      const markerFile = this.resolveMarkerFile(config);
      const targetState = await this.inspectTarget(config.targetDir, markerFile, def.id);
      if (targetState.kind === 'missing') return true;
      if (targetState.kind !== 'managed') {
        logger.warn('refusing to remove unmanaged directory plugin', {
          agentId: def.id,
          targetDir: config.targetDir,
        });
        return Boolean(target); // Scoped cleanup preserves other plugins and continues.
      }
      if (target && (!this.markerBelongsToPilot(targetState.marker)
        || (discoveredOnly && targetState.marker.hermesProfile !== target.name))) return true;

      if (config.activation?.disableArgs?.length) {
        try {
          const command = await this.resolveActivationCommand(def);
          await this.deactivate(command
            ? { ...config.activation, command }
            : config.activation, await this.activationIdentity(def, target?.home), target);
        } catch (err) {
          logger.warn('failed to deactivate directory plugin before removal', {
            agentId: def.id,
            error: String(err),
          });
        }
      }

      await fs.rm(config.targetDir, { recursive: true, force: true });
      logger.info('directory plugin removed', {
        agentId: def.id,
        targetDir: config.targetDir,
      });
      return true;
    } catch (err) {
      logger.warn('failed to remove directory plugin', {
        agentId: def.id,
        targetDir: config.targetDir,
        error: String(err),
      });
      return false;
    }
  }

  protected async copyDirectoryContents(sourceDir: string, targetDir: string): Promise<void> {
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    entries.sort((left, right) => this.compareEntryNames(left.name, right.name));

    for (const entry of entries) {
      await fs.cp(
        path.join(sourceDir, entry.name),
        path.join(targetDir, entry.name),
        {
          recursive: true,
          force: false,
          errorOnExist: true,
          preserveTimestamps: true,
        },
      );
    }
  }

  protected async runActivationCommand(
    command: string,
    args: string[],
    timeoutMs = DEFAULT_ACTIVATION_TIMEOUT_MS,
    identity?: ActivationIdentity,
    env?: NodeJS.ProcessEnv,
  ): Promise<ActivationCommandOutput> {
    const result = await execFile(command, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env,
      ...identity,
    });
    return {
      stdout: String(result.stdout),
      stderr: String(result.stderr),
    };
  }

  private async activationIdentity(def: AgentDefinition, targetHome?: string): Promise<ActivationIdentity> {
    if (process.getuid?.() !== 0 || !rootTriggerEnabled() || !def.directoryPlugin) return undefined;
    // The CLI can update auth, install locks and configuration while enabling
    // a plugin. Use the declared configuration root's owner, never a guessed
    // future process uid and never a root CLI against another user's home.
    for (const root of (targetHome ? [targetHome] : def.detection.paths ?? [])) {
      const relative = path.relative(path.resolve(root), path.resolve(def.directoryPlugin.targetDir));
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
      const owner = await agentConfigOwner(root);
      return { uid: owner.uid, gid: owner.gid };
    }
    return undefined;
  }

  private hashActivation(config?: DirectoryPluginActivationConfig): string | undefined {
    if (!config) return undefined;
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify({
      command: config.command,
      probeArgs: config.probeArgs ?? [],
      timeoutMs: config.timeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS,
      enableArgs: config.enableArgs,
      optionalEnableArgs: config.optionalEnableArgs ?? [],
      disableArgs: config.disableArgs ?? [],
    }));
    return `sha256:${hash.digest('hex')}`;
  }

  private async activate(
    config: DirectoryPluginActivationConfig,
    identity?: ActivationIdentity,
    target?: HermesProfileTarget,
  ): Promise<'activated' | 'unsupported'> {
    const prepared = await this.prepareActivation(config, identity, target);
    const probeOutput = prepared.probeOutput;
    if (probeOutput === null) return 'unsupported';
    const optionalArgs = (config.optionalEnableArgs ?? [])
      .filter(arg => probeOutput.includes(arg));
    await this.runActivationCommand(
      config.command,
      [...prepared.prefix, ...config.enableArgs, ...optionalArgs],
      this.resolveActivationTimeout(config),
      identity,
      prepared.env,
    );
    return 'activated';
  }

  private async deactivate(config: DirectoryPluginActivationConfig, identity?: ActivationIdentity,
    target?: HermesProfileTarget): Promise<void> {
    if (!config.disableArgs?.length) return;
    const prepared = await this.prepareActivation(config, identity, target);
    if (prepared.probeOutput === null) return;
    await this.runActivationCommand(
      config.command,
      [...prepared.prefix, ...config.disableArgs],
      this.resolveActivationTimeout(config),
      identity,
      prepared.env,
    );
  }

  private async prepareActivation(config: DirectoryPluginActivationConfig, identity?: ActivationIdentity,
    target?: HermesProfileTarget): Promise<{ probeOutput: string | null; prefix: string[]; env?: NodeJS.ProcessEnv }> {
    let prefix: string[] = [];
    let env: NodeJS.ProcessEnv | undefined;
    if (target) {
      // A named HERMES_HOME is itself authoritative. A root HERMES_HOME is
      // not: Hermes may redirect a bare command via its active_profile file.
      env = { ...process.env, HERMES_HOME: target.home };
      delete env.HERMES_PROFILE;
      delete env.HERMES_PROFILE_NAME;
      if (target.name === 'default') prefix = ['--profile', 'default'];
    }
    try {
      return { probeOutput: await this.probeActivation(config, identity, prefix, env), prefix, env };
    } catch (error) {
      // Old pre-profile Hermes had the plugin CLI without --profile. Only
      // retry when there is no sticky home to accidentally write instead.
      if (prefix.length && target && /unrecognized arguments:[^\n]*--profile\b/i.test(this.commandErrorText(error))) {
        try { await fs.lstat(path.join(target.home, 'active_profile')); }
        catch (statError) {
          if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
          return { probeOutput: await this.probeActivation(config, identity, [], env), prefix: [], env };
        }
      }
      throw error;
    }
  }

  private async probeActivation(config: DirectoryPluginActivationConfig, identity: ActivationIdentity,
    prefix: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
    if (!config.probeArgs?.length) return '';
    try {
      const result = await this.runActivationCommand(
        config.command,
        [...prefix, ...config.probeArgs],
        this.resolveActivationTimeout(config),
        identity,
        env,
      );
      return `${result.stdout}\n${result.stderr}`;
    } catch (err) {
      if (!this.isExplicitUnsupportedError(err)) throw err;
      logger.info('directory plugin activation is unsupported by target CLI', {
        command: config.command,
      });
      return null;
    }
  }

  private resolveActivationTimeout(config: DirectoryPluginActivationConfig): number {
    const value = config.timeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS;
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`directory plugin activation timeoutMs must be positive: ${value}`);
    }
    return value;
  }

  private isExplicitUnsupportedError(err: unknown): boolean {
    const details = err as NodeJS.ErrnoException & {
      stderr?: string | Buffer;
      stdout?: string | Buffer;
      killed?: boolean;
      signal?: string;
    };
    if (
      details.code === 'ENOENT'
      || details.code === 'EACCES'
      || details.code === 'ETIMEDOUT'
      || details.killed
      || details.signal
    ) {
      return false;
    }
    return /(?:unknown|unrecognized|unsupported|invalid)\s+(?:command|subcommand|choice)|no such command/i
      .test(this.commandErrorText(details));
  }

  private commandErrorText(err: unknown): string {
    const details = err as {message?: string; stderr?: string | Buffer; stdout?: string | Buffer};
    return [
      details.message,
      details.stderr?.toString(),
      details.stdout?.toString(),
    ].filter(Boolean).join('\n');
  }

  private async writeMarker(
    directory: string,
    markerFile: string,
    marker: DirectoryPluginMarker,
  ): Promise<void> {
    const markerPath = path.join(directory, markerFile);
    await fs.writeFile(
      markerPath,
      `${JSON.stringify(marker, null, 2)}\n`,
      'utf8',
    );
    // This marker contains only Pilot metadata and the data directory path.
    // The Agent must read it after the root installer drops privileges.
    if (process.getuid?.() === 0 && rootTriggerEnabled()) await fs.chmod(markerPath, 0o644);
  }

  private resolveMarkerFile(config: DirectoryPluginConfig): string {
    const markerFile = config.markerFile ?? DEFAULT_MARKER_FILE;
    if (
      !markerFile
      || markerFile === '.'
      || path.isAbsolute(markerFile)
      || path.basename(markerFile) !== markerFile
    ) {
      throw new Error(`markerFile must be a file name inside targetDir: ${markerFile}`);
    }
    return markerFile;
  }

  private assertNonOverlappingPaths(sourceDir: string, targetDir: string): void {
    if (this.isSameOrDescendant(sourceDir, targetDir)
      || this.isSameOrDescendant(targetDir, sourceDir)) {
      throw new Error('sourceDir and targetDir must not overlap');
    }
  }

  private isSameOrDescendant(parentDir: string, candidate: string): boolean {
    const relative = path.relative(parentDir, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  private async assertDirectory(directory: string, label: string): Promise<void> {
    let stat;
    try {
      stat = await fs.stat(directory);
    } catch {
      throw new Error(`${label} does not exist: ${directory}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} is not a directory: ${directory}`);
    }
  }

  private async inspectTarget(
    targetDir: string,
    markerFile: string,
    agentId: string,
  ): Promise<TargetState> {
    let stat;
    try {
      stat = await fs.lstat(targetDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      throw err;
    }

    if (!stat.isDirectory()) return { kind: 'unmanaged' };

    const entries = await fs.readdir(targetDir);
    if (entries.length === 0) return { kind: 'empty' };

    const marker = await this.readOwnedMarker(
      path.join(targetDir, markerFile),
      agentId,
    );
    return marker ? { kind: 'managed', marker } : { kind: 'unmanaged' };
  }

  private async readOwnedMarker(
    markerPath: string,
    agentId: string,
  ): Promise<DirectoryPluginMarker | undefined> {
    try {
      if (!(await fs.lstat(markerPath)).isFile()) return undefined;
      const value = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Partial<DirectoryPluginMarker>;
      if (
        value.schemaVersion !== MARKER_SCHEMA_VERSION
        || value.owner !== MARKER_OWNER
        || value.agentId !== agentId
        || typeof value.sourceHash !== 'string'
        || !SHA256_PATTERN.test(value.sourceHash)
        || (
          value.activationHash !== undefined
          && (typeof value.activationHash !== 'string' || !SHA256_PATTERN.test(value.activationHash))
        )
      ) {
        return undefined;
      }
      return value as DirectoryPluginMarker;
    } catch {
      return undefined;
    }
  }

  private async hashDirectory(
    directory: string,
    markerFile: string,
    managedSourceDir?: string,
  ): Promise<string> {
    await this.assertDirectory(directory, 'directory');
    const hash = crypto.createHash('sha256');
    await this.hashEntries(hash, directory, directory, markerFile, managedSourceDir);
    return `sha256:${hash.digest('hex')}`;
  }

  private async hashEntries(
    hash: crypto.Hash,
    rootDir: string,
    currentDir: string,
    markerFile: string,
    managedSourceDir?: string,
  ): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((left, right) => this.compareEntryNames(left.name, right.name));

    for (const entry of entries) {
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = path.relative(rootDir, absolutePath).split(path.sep).join('/');
      if (relativePath === markerFile) continue;
      const ignoreRuntimeArtifact =
        managedSourceDir
        && this.isPythonRuntimeArtifact(entry)
        && !await this.sourceEntryExists(managedSourceDir, relativePath);
      if (ignoreRuntimeArtifact) {
        if (entry.isDirectory()) {
          await this.hashEntries(
            hash,
            rootDir,
            absolutePath,
            markerFile,
            managedSourceDir,
          );
        }
        continue;
      }

      if (entry.isDirectory()) {
        this.updateHashRecord(hash, 'directory', relativePath);
        await this.hashEntries(
          hash,
          rootDir,
          absolutePath,
          markerFile,
          managedSourceDir,
        );
      } else if (entry.isFile()) {
        this.updateHashRecord(hash, 'file', relativePath, await fs.readFile(absolutePath));
      } else if (entry.isSymbolicLink()) {
        this.updateHashRecord(
          hash,
          'symlink',
          relativePath,
          Buffer.from(await fs.readlink(absolutePath), 'utf8'),
        );
      } else {
        throw new Error(`unsupported directory entry: ${absolutePath}`);
      }
    }
  }

  private isPythonRuntimeArtifact(entry: { name: string; isDirectory(): boolean; isFile(): boolean }): boolean {
    return (entry.isDirectory() && entry.name === '__pycache__')
      || (entry.isFile() && (entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')));
  }

  private async sourceEntryExists(sourceDir: string, relativePath: string): Promise<boolean> {
    try {
      await fs.lstat(path.join(sourceDir, relativePath));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private updateHashRecord(
    hash: crypto.Hash,
    type: string,
    relativePath: string,
    content: Buffer = Buffer.alloc(0),
  ): void {
    for (const field of [Buffer.from(type, 'utf8'), Buffer.from(relativePath, 'utf8'), content]) {
      const length = Buffer.allocUnsafe(8);
      length.writeBigUInt64BE(BigInt(field.length));
      hash.update(length);
      hash.update(field);
    }
  }

  private compareEntryNames(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  private async replaceExistingTarget(
    targetDir: string,
    stagingDir: string,
    markerFile: string,
    agentId: string,
    expectedKind: 'empty' | 'managed',
  ): Promise<void> {
    const backupDir = `${stagingDir}.previous`;
    let originalMoved = false;
    let replacementInstalled = false;

    try {
      await fs.rename(targetDir, backupDir);
      originalMoved = true;

      const capturedState = await this.inspectTarget(backupDir, markerFile, agentId);
      if (capturedState.kind !== expectedKind) {
        throw new Error(`target directory changed during deployment: ${targetDir}`);
      }

      await fs.rename(stagingDir, targetDir);
      replacementInstalled = true;
    } catch (err) {
      if (originalMoved && !replacementInstalled) {
        try {
          await fs.rename(backupDir, targetDir);
          originalMoved = false;
        } catch (rollbackErr) {
          throw new Error(
            `${String(err)}; rollback failed (${String(rollbackErr)}); original preserved at ${backupDir}`,
          );
        }
      }
      throw err;
    }

    if (originalMoved) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch((err) => {
        logger.warn('failed to clean previous directory plugin', {
          agentId,
          backupDir,
          error: String(err),
        });
      });
    }
  }
}
