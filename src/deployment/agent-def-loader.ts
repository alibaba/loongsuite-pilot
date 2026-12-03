import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentDefinition, ListenerConfig } from '../types/index.js';
import { isReservedPiSdkAgentId, isValidPiSdkAgentId } from '../pi-sdk/pi-sdk-agent-identity.js';
import { resolveHome } from '../utils/fs-utils.js';
import { doubaoAppUsesLegacySource, resolveDoubaoAppEnabled, resolveDoubaoWorkPaths } from '../utils/doubao-work-paths.js';
import { createLogger } from '../utils/logger.js';
import { resolvePiCodingAgentDir, resolveGrokHome, resolveDshHome } from './env-agent-dirs.js';
import { minimaxCodeProfileDir } from '../inputs/minimax-code-session/minimax-code-session-source.js';

const logger = createLogger('AgentDefLoader');

const REQUIRED_FIELDS: (keyof AgentDefinition)[] = ['id', 'displayName', 'deployMode', 'detection'];

/** Locations supported by the bundled Hermes definition, in its existing priority order. */
export function hermesCliCandidatePaths(hermesHome: string): string[] {
  const executable = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
  const bundledCli = resolveHome(path.join(
    hermesHome,
    'hermes-agent',
    'venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    executable,
  ));
  const homeDir = process.platform === 'win32'
    ? process.env.USERPROFILE || resolveHome('~')
    : process.env.HOME || resolveHome('~');
  return [bundledCli, path.join(homeDir, '.local', 'bin', executable)];
}

export interface AgentDefLoaderOptions {
  builtinDir: string;
  localDir: string;
  pilotDir: string;
  dataDir: string;
  doubaoWork?: Partial<ListenerConfig>;
  doubao?: Partial<ListenerConfig>;
}

export class AgentDefLoader {
  private readonly builtinDir: string;
  private readonly localDir: string;
  private readonly pilotDir: string;
  private readonly dataDir: string;
  private readonly doubaoWork: AgentDefLoaderOptions['doubaoWork'];
  private readonly doubao: AgentDefLoaderOptions['doubao'];

  constructor(opts: AgentDefLoaderOptions) {
    this.builtinDir = opts.builtinDir;
    this.localDir = opts.localDir;
    this.pilotDir = opts.pilotDir;
    this.dataDir = opts.dataDir;
    this.doubaoWork = opts.doubaoWork ? { ...opts.doubaoWork } : undefined;
    this.doubao = opts.doubao ? { ...opts.doubao } : undefined;
  }

  async load(): Promise<AgentDefinition[]> {
    const builtin = await this.loadFromDir(this.builtinDir);
    const local = await this.loadFromDir(this.localDir);

    const merged = new Map<string, AgentDefinition>();
    for (const def of builtin) {
      merged.set(def.id, def);
    }
    for (const def of local) {
      merged.set(def.id, def);
    }

    const sources = { 'doubao-work': this.doubaoWork ?? {}, ...(this.doubao ? { doubao: this.doubao } : {}) };
    const result = [...merged.values()].filter(def => (!def.platforms || def.platforms.includes(process.platform))
      && (def.id !== 'doubao' || (resolveDoubaoAppEnabled(sources) && !doubaoAppUsesLegacySource(sources))));
    logger.info('agent definitions loaded', {
      builtin: builtin.length,
      local: local.length,
      total: result.length,
    });
    return result;
  }

  private async loadFromDir(dir: string): Promise<AgentDefinition[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      logger.debug('agent definition directory not found', { dir });
      return [];
    }

    const defs: AgentDefinition[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json') || path.basename(entry).startsWith('._')) continue;
      const filePath = path.join(dir, entry);
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        // The official standalone CLI profile is verified on POSIX. Windows
        // Desktop uses a distinct product surface.
        if (parsed.id === 'minimax-code' && (process.platform === 'win32' || !minimaxCodeProfileDir())) continue;
        const resolved = this.resolveVariables(parsed) as unknown as AgentDefinition;

        if (!this.validate(resolved, filePath)) continue;

        defs.push(resolved);
      } catch (err) {
        logger.warn('failed to parse agent definition', { file: filePath, error: String(err) });
      }
    }
    return defs;
  }

  private validate(def: unknown, filePath: string): def is AgentDefinition {
    if (!def || typeof def !== 'object') {
      logger.warn('invalid agent definition: not an object', { file: filePath });
      return false;
    }
    const obj = def as Record<string, unknown>;
    for (const field of REQUIRED_FIELDS) {
      if (obj[field] === undefined || obj[field] === null) {
        logger.warn('invalid agent definition: missing required field', { file: filePath, field });
        return false;
      }
    }
    if (obj.platforms !== undefined && (!Array.isArray(obj.platforms) || !obj.platforms.length
      || obj.platforms.some(p => typeof p !== 'string' || !p))) {
      logger.warn('invalid agent platforms', { file: filePath });
      return false;
    }
    const mode = obj.deployMode;
    if (
      mode !== 'hook'
      && mode !== 'plugin-probe'
      && mode !== 'plugin-inject'
      && mode !== 'directory-plugin'
      && mode !== 'detection-only'
      && mode !== 'dsh-yaml-patch'
      && mode !== 'copilot-plugin'
    ) {
      logger.warn('invalid agent definition: unknown deployMode', { file: filePath, deployMode: mode });
      return false;
    }
    if (mode === 'dsh-yaml-patch') {
      const cfg = obj.dshYamlPatch as Record<string, unknown> | null;
      if (!cfg || typeof cfg !== 'object') {
        logger.warn('invalid dsh-yaml-patch definition: missing dshYamlPatch', { file: filePath });
        return false;
      }
      for (const field of ['pluginSource', 'entryId', 'marker'] as const) {
        const v = cfg[field];
        if (typeof v !== 'string' || v.length === 0) {
          logger.warn('invalid dsh-yaml-patch definition: field must be non-empty string', { file: filePath, field });
          return false;
        }
      }
      if (cfg.patchPath !== undefined && (typeof cfg.patchPath !== 'string' || cfg.patchPath.length === 0)) {
        logger.warn('invalid dsh-yaml-patch definition: patchPath must be non-empty string', { file: filePath });
        return false;
      }
    }
    if (obj.piSdk !== undefined) {
      const piSdk = obj.piSdk as Record<string, unknown> | null;
      const pluginInject = obj.pluginInject as Record<string, unknown> | null;
      const id = obj.id;
      const normalizedDataDir = this.dataDir.replace(/\\/g, '/').replace(/\/$/, '');
      if (
        mode !== 'plugin-inject'
        || !isValidPiSdkAgentId(id)
        || isReservedPiSdkAgentId(id)
        || !piSdk
        || piSdk.schemaVersion !== 1
        || typeof piSdk.agentDir !== 'string'
        || piSdk.agentDir.length === 0
        || !pluginInject
        || pluginInject.configKey !== 'extensions'
        || pluginInject.pluginId !== `loongsuite-pilot-pi-sdk-${id}`
        || pluginInject.pluginSpec !== `${normalizedDataDir}/plugins/pi-coding-agent/agents/${id}.mjs`
      ) {
        logger.warn('invalid PI SDK Agent definition', { file: filePath });
        return false;
      }
    }
    return true;
  }

  private resolveVariables(obj: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = this.resolveValue(value);
    }
    return result;
  }

  private resolveValue(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.resolveString(value);
    }
    if (Array.isArray(value)) {
      return value.map(v => this.resolveValue(v));
    }
    if (value && typeof value === 'object') {
      return this.resolveVariables(value as Record<string, unknown>);
    }
    return value;
  }

  private resolveString(s: string): string {
    const hermesHome = process.env.HERMES_HOME || '~/.hermes';
    const hermesCli = this.resolveHermesCli(hermesHome);
    const piCodingAgentDir = resolvePiCodingAgentDir();
    const grokHome = resolveGrokHome();
    const dshHome = resolveDshHome();
    let result = s
      .replace(/\$PILOT_DIR/g, this.pilotDir)
      .replace(/\$PILOT_DATA/g, this.dataDir)
      .replace(/\$DOUBAO_LOG_DIR/g, () => this.doubaoWork?.logDir
        ? path.resolve(resolveHome(this.doubaoWork.logDir))
        : resolveDoubaoWorkPaths(this.doubaoWork?.client).logDir ?? '$DOUBAO_LOG_DIR')
      .replace(/\$DOUBAO_APP_LOG_DIR/g, () => this.doubao?.logDir
        ? path.resolve(resolveHome(this.doubao.logDir))
        : resolveDoubaoWorkPaths('doubao').logDir ?? '$DOUBAO_APP_LOG_DIR')
      .replace(/\$DOUBAO_WORK_DATA/g, () => resolveDoubaoWorkPaths().userDataRoot ?? '$DOUBAO_WORK_DATA')
      .replace(/\$DOUBAO_APP_DATA/g, () => resolveDoubaoWorkPaths('doubao').userDataRoot ?? '$DOUBAO_APP_DATA')
      .replace(/\$HERMES_CLI/g, hermesCli)
      .replace(/\$HERMES_HOME/g, hermesHome)
      .replace(/\$MINIMAX_CODE_PROFILE/g, () => minimaxCodeProfileDir() ?? '$MINIMAX_CODE_PROFILE')
      .replace(/\$PI_CODING_AGENT_DIR/g, piCodingAgentDir)
      .replace(/\$GROK_HOME/g, grokHome)
      .replace(/\$DSH_HOME/g, dshHome);

    result = resolveHome(result);

    if (process.platform === 'win32') {
      result = result.replace(/\\/g, '/');
      result = result.replace(/\.sh(?=\s|$)/, '.ps1');
    }
    return result;
  }

  private resolveHermesCli(hermesHome: string): string {
    if (process.env.HERMES_CLI) return process.env.HERMES_CLI;
    for (const candidate of hermesCliCandidatePaths(hermesHome)) {
      if (existsSync(candidate)) return candidate;
    }
    return process.platform === 'win32' ? 'hermes.exe' : 'hermes';
  }
}
