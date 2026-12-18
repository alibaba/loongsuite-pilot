import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  AgentDefinition,
  AgentHookConfig,
  DeployResult,
  DeployStrategy,
  DeployedAgentRecord,
} from '../types/index.js';
import { HookManager, type HookDefinition } from '../hooks/hook-manager.js';
import {
  withClaudeSettingsLock,
  quoteClaudeHookPath as quotePosixHookPath,
  legacyClaudeHookPaths as legacyPosixHookPaths,
} from '../hooks/claude-settings.js';
import {
  fileExists,
  readJsonFile,
  writeJsonFile,
  writeTextFileAtomic,
  resolveHome,
  ensureDir,
} from '../utils/fs-utils.js';
import { readJsonDocument } from '../utils/json-document.js';
import { configJsonPath } from '../utils/data-dir.js';
import { detectAgent } from './detect-utils.js';
import { reconcileQoderTokenUsageDefaults } from './qoder-token-usage.js';
import { createLogger } from '../utils/logger.js';
import { INTERCEPTOR_EVENT_TIMEOUT_SEC } from '../interceptor/types.js';
import {
  CODEX_HOOK_EVENT_KEYS,
  type InstalledCodexCommandHandler,
  type InstalledCodexHookLocation,
  installedHookStateKey,
  writeTrustedHashes,
  removeTrustBlock,
  verifyTrustHashes,
} from './codex-trust-writer.js';

const logger = createLogger('HookStrategy');

/**
 * 把 hook event 名(JSON 中的 PascalCase,如 "SessionStart") → mjs handler 期望的
 * subcommand 名(kebab-case,如 "session-start")。两端必须保持一致,否则 trust hash
 * 会因 command 字符串差异而对不上。
 */
function eventToSubcommand(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

/**
 * On Windows, .ps1 scripts must be invoked via `powershell -File` for stdin
 * piping to work correctly.  Bare `.ps1` paths fail to receive stdin when
 * spawned through cmd.exe / child_process.
 * Retained only for matching historical commands during migration.
 */
function wrapLegacyPs1Command(cmd: string): string {
  if (process.platform !== 'win32') return cmd;
  const parts = cmd.split(' ');
  const script = parts[0];
  if (!script.endsWith('.ps1')) return cmd;
  const args = parts.slice(1).join(' ');
  const wrapped = `powershell -NoProfile -ExecutionPolicy Bypass -File ${script}`;
  return args ? `${wrapped} ${args}` : wrapped;
}

const WORKBUDDY_HOOK_AGENTS: readonly string[] = ['workbuddy', 'workbuddy-ai'];

/** Bare or quoted command names. A path is one of these only when the next token is an argument. */
const PS1_LAUNCHERS: ReadonlySet<string> = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
]);

function powershellFilePrefix(agentId: string): string {
  return ['codex', 'grok-build', 'trae-cn', 'zcode', ...WORKBUDDY_HOOK_AGENTS].includes(agentId)
    ? 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass'
    : 'powershell -NoProfile -ExecutionPolicy Bypass';
}

/**
 * Quote a bare `.ps1` path. Commands that are already invocations must be
 * filtered out before this runs; otherwise `-File` swallows the expression.
 */
function quoteBarePs1Path(cmd: string, agentId: string): string {
  const match = cmd.match(/^(?:"([^"]+\.ps1)"|(.+?\.ps1))(?:\s+(.*))?$/i);
  if (!match) return cmd;
  const script = match[1] ?? match[2];
  const args = match[3] ?? '';
  const wrapped = `${powershellFilePrefix(agentId)} -File "${script}"`;
  return args ? `${wrapped} ${args}` : wrapped;
}

/**
 * Arguments of a path-qualified powershell/cmd. `User/probe.ps1` continues a
 * spaced profile path. A switch (`-nop`, `/File`, `/c/path`), a quoted or
 * rooted path, and `hooks/probe.ps1` after a real pwsh.exe do not.
 * `/hooks/probe.ps1` continues a path.
 */
function isInterpreterArgument(rest: string, executablePath: string): boolean {
  // `C:/Users/pwsh.exe -User Team/...ps1` is a profile directory cut at the
  // space. The next word is the rest of that path, not a switch.
  if (/(?:^|[\\/])Users[\\/][^\\/]+$/i.test(executablePath)) return false;
  if (!rest) return true;
  const token = /^\S+/.exec(rest)?.[0] ?? '';
  // `-nop`, `-File:C:/hook.ps1`, `/c`, `/c/path`, `/NoProfile`.
  // `-User/probe.ps1` still belongs to the path.
  const isSwitch = /^-[A-Za-z][A-Za-z0-9]*(?::|$)/i.test(token)
    || /^\/[A-Za-z](?![A-Za-z0-9])/i.test(token)
    || /^\/[A-Za-z][A-Za-z0-9]*(?::|$)/i.test(token);
  if (isSwitch) return true;
  if (/^\\/.test(rest)) return true;
  if (/^["']/.test(rest)) return true;
  if (/^[a-z]:[\\/]/i.test(rest)) return true;
  if (/^\.{1,2}[\\/]/.test(rest)) return true;
  if (/^[^\\/\s]+\.ps1(?:\s|$)/i.test(rest)) return true;
  // cmd has no default -File. powershell/pwsh do.
  const name = path.win32.basename(executablePath).toLowerCase();
  if (name === 'cmd' || name === 'cmd.exe') return false;
  return /^(?:[^\\/\s]+[\\/])+[^\\/\s]+\.ps1(?:\s|$)/i.test(rest);
}

/**
 * True when the command already selects an interpreter or call operator.
 * `call`/`start` count only as the first word, so `C:/Users/Start User/...ps1`
 * stays a script path.
 */
function isExistingPs1Invocation(command: string): boolean {
  if (/^(?:&|\.(?:\s|$)|(?:call|start)(?:\s|$))/i.test(command)) return true;
  const executable = command.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/);
  if (!executable) return false;
  const executablePath = executable[1] ?? executable[2] ?? executable[3] ?? '';
  const quoted = executable[1] !== undefined || executable[2] !== undefined;
  const name = path.win32.basename(executablePath).toLowerCase();
  if (!PS1_LAUNCHERS.has(name)) return false;
  // A bare or quoted name is the whole executable. A path token can be a
  // directory fragment cut at the first space, so require real arguments.
  if (quoted || !/[\\/]/.test(executablePath)) return true;
  return isInterpreterArgument(command.slice(executable[0].length).trimStart(), executablePath);
}

function wrapPs1Command(cmd: string, agentId: string): string {
  if (process.platform !== 'win32') return cmd;
  const command = cmd.trimStart();
  if (isExistingPs1Invocation(command)) return cmd;
  const quoted = quoteBarePs1Path(command, agentId);
  return quoted === command ? cmd : quoted;
}

/**
 * Shape produced when the first whitespace token's basename was treated as a
 * launcher. `C:/Users/Start ...ps1` stayed bare, and dot-source or indented
 * `&` expressions were stored as `-File` paths. Match those registrations so
 * they can be replaced; do not install them again.
 */
function wrapMisdetectedLauncherCommand(cmd: string, agentId: string): string {
  if (process.platform !== 'win32') return cmd;
  if (cmd.startsWith('&')) return cmd;
  const executable = cmd.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/);
  const executablePath = executable?.[1] ?? executable?.[2] ?? executable?.[3] ?? '';
  const launcher = path.win32.basename(executablePath).toLowerCase();
  if (['&', 'call', 'start', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe'].includes(launcher)) {
    return cmd;
  }
  return quoteBarePs1Path(cmd, agentId);
}

function appendEventSubcommand(
  command: string,
  event: string,
  style: AgentHookConfig['eventSubcommand'],
): string {
  if (style === 'kebab-case') {
    return `${command} ${eventToSubcommand(event)}`;
  }
  if (style === 'as-is') {
    return `${command} ${event}`;
  }
  return command;
}

function usesQuotedPosixHookPath(agentId: string): boolean {
  return process.platform !== 'win32' && ['claude-code', 'trae-cn', 'codebuddy-ide', 'zcode'].includes(agentId);
}

/**
 * 拼 hooks.json 中实际写入的 command 字符串。
 * 必须与 codex trust hash 算用的字符串完全一致。
 */
function formatHookCommand(
  hookCommand: string,
  event: string,
  style: AgentHookConfig['eventSubcommand'],
  agentId: string,
): string {
  if (process.platform !== 'win32' && WORKBUDDY_HOOK_AGENTS.includes(agentId)) {
    const match = hookCommand.match(/^(.*?\.sh)(?:\s+(.*))?$/);
    if (match) {
      const script = quotePosixHookPath(match[1]);
      return appendEventSubcommand(match[2] ? `${script} ${match[2]}` : script, event, style);
    }
  }
  if (usesQuotedPosixHookPath(agentId)) {
    return appendEventSubcommand(quotePosixHookPath(hookCommand), event, style);
  }
  return appendEventSubcommand(wrapPs1Command(hookCommand, agentId), event, style);
}

function legacyHookCommands(
  hookCommand: string,
  event: string,
  style: AgentHookConfig['eventSubcommand'],
  agentId: string,
): string[] {
  if (usesQuotedPosixHookPath(agentId)) {
    return legacyPosixHookPaths(hookCommand).map(command => appendEventSubcommand(command, event, style));
  }
  if (process.platform !== 'win32') {
    if (!WORKBUDDY_HOOK_AGENTS.includes(agentId)) return [];
    const legacy = appendEventSubcommand(hookCommand, event, style);
    return legacy === formatHookCommand(hookCommand, event, style, agentId) ? [] : [legacy];
  }
  const current = formatHookCommand(hookCommand, event, style, agentId);
  return [...new Set([
    appendEventSubcommand(hookCommand, event, style),
    appendEventSubcommand(wrapLegacyPs1Command(hookCommand), event, style),
    appendEventSubcommand(wrapMisdetectedLauncherCommand(hookCommand, agentId), event, style),
  ])].filter(command => command !== current);
}

export interface HookStrategyOptions {
  /**
   * Install agent-declared interceptor hooks.
   * Default false: uninstall any already-installed interceptor hooks and do
   * not install them. Collection hooks are unchanged. `undeploy` always
   * removes interceptor hooks, whether or not this flag is set.
   */
  deployInterceptorHooks?: boolean;
}

function cursorConfigLocation(): string {
  return JSON.stringify({
    path: path.resolve(configJsonPath()),
    implicitDefault: !(process.env.AGENT_DATA_COLLECTION_CONFIG ?? '').trim(),
  });
}

export class HookStrategy implements DeployStrategy {
  private readonly hookManager: HookManager;
  private readonly deployInterceptorHooks: boolean;

  constructor(hookManager: HookManager, options?: HookStrategyOptions) {
    this.hookManager = hookManager;
    this.deployInterceptorHooks = options?.deployInterceptorHooks ?? false;
  }

  async detect(def: AgentDefinition): Promise<boolean> {
    // System registration is explicitly provisioned before any identity home exists.
    if (def.hook?.scope === 'system') return true;
    return detectAgent(def.detection);
  }

  async needsDeploy(def: AgentDefinition, _record?: DeployedAgentRecord, options?: { preserveInterceptorOrder?: boolean }): Promise<boolean> {
    if (def.hook?.scope === 'system') {
      const { systemTomlHooksInstalled } = await import('./system-toml-hooks.js');
      return !(await systemTomlHooksInstalled(def));
    }
    if ((def.id === 'cursor' || def.id === 'cursor-cli') && def.hook?.hookCommand) {
      const hookDir = path.dirname(resolveHome(def.hook.hookCommand));
      try {
        const deployedPath = await fs.readFile(path.join(hookDir, 'cursor-config-path'), 'utf8');
        if (deployedPath.trim() !== cursorConfigLocation()) return true;
      } catch {
        return true;
      }
    }
    if (await this.needsSettingsRepairForCodex(def)) {
      return true;
    }

    if (def.hook?.kiroAgent) {
      return this.kiroAgentNeedsDeploy(def);
    }

    const interceptorDefs = this.buildInterceptorDefinitions(def, options?.preserveInterceptorOrder);
    for (const hookDef of interceptorDefs) {
      // Off: any leftover command needs a deploy so it can be removed. The
      // strict installed check would miss entries moved off head, retimed, or
      // missing shell, and leave them in settings forever.
      const needs = this.deployInterceptorHooks
        ? !(await this.hookManager.isHookInstalled(hookDef))
        : await this.hookManager.isHookPresent(hookDef);
      if (needs) return true;
    }
    for (const hookDef of this.buildHookDefinitions(def)) {
      if (!(await this.hookManager.isHookInstalled(hookDef))) {
        return true;
      }
    }
    if (def.hook?.requiresEnabledFlag) {
      const settings = await readJsonFile<{ hooks?: { enabled?: boolean } }>(resolveHome(def.hook.settingsPath));
      if (settings?.hooks?.enabled !== true) return true;
    }
    for (const retiredDef of this.buildRetiredHookDefinitions(def)) {
      // Retired commands need cleanup even when they do not match the new format.
      if (await this.hookManager.isHookPresent(retiredDef)) {
        return true;
      }
    }
    if (await this.needsTrustRepairForCodex(def)) {
      return true;
    }
    return reconcileQoderTokenUsageDefaults(def, false);
  }

  private async needsSettingsRepairForCodex(def: AgentDefinition): Promise<boolean> {
    const settingsPath = def.hook?.settingsPath;
    if (!settingsPath) return false;

    const isCodexHooksJson = settingsPath.endsWith('hooks.json') && settingsPath.includes('.codex');
    if (!isCodexHooksJson) return false;

    const existing = await readJsonFile<Record<string, unknown>>(settingsPath);
    return existing?.version !== undefined;
  }

  private async needsTrustRepairForCodex(def: AgentDefinition): Promise<boolean> {
    const cfg = def.hook?.trustToml;
    if (!cfg || !def.hook) return false;
    try {
      const locations = await this.resolveInstalledCodexHooks(def);
      return !verifyTrustHashes({
        configPath: resolveHome(cfg.configPath),
        hooksJsonAbsPath: path.resolve(resolveHome(def.hook.settingsPath)),
        locations,
        marker: cfg.marker,
      }).valid;
    } catch (err) {
      logger.warn('could not resolve installed Codex hooks for trust verification', {
        agentId: def.id,
        error: String(err),
      });
      return true;
    }
  }

  async deploy(def: AgentDefinition, options?: { preserveInterceptorOrder?: boolean }): Promise<DeployResult> {
    const hookConfig = def.hook;
    if (!hookConfig) {
      return { success: false, agentId: def.id, deployMode: 'hook', error: 'missing hook config' };
    }

    try {
      if (hookConfig.scope === 'system') {
        const { updateSystemTomlHooks } = await import('./system-toml-hooks.js');
        await updateSystemTomlHooks(def, true);
        return { success: true, agentId: def.id, deployMode: 'hook' };
      }
      if ((def.id === 'cursor' || def.id === 'cursor-cli') && hookConfig.hookCommand) {
        const hookDir = path.dirname(resolveHome(hookConfig.hookCommand));
        await writeTextFileAtomic(path.join(hookDir, 'cursor-config-path'), cursorConfigLocation());
      }
      const ensureSettings = () => this.ensureSettingsFile(hookConfig.settingsPath);
      if (def.id === 'claude-code') await withClaudeSettingsLock(hookConfig.settingsPath, ensureSettings);
      else await ensureSettings();

      // Kiro CLI: settingsPath 是整个 Agent 定义 JSON，需要顶层 name + tools +
      // hooks:<event>:[{command, matcher}]（flat，无 type 字段）。
      // NOTE: this branch returns early — it does NOT run retiredEvents cleanup
      // or env injection (applyEnvToSettings). kiro-cli.json currently declares
      // neither field, so this is a no-op today; if retiredEvents/env are added
      // later, deployKiroAgent must handle them explicitly (or route through the
      // standard flow) — don't assume the shared path covers them.
      if (hookConfig.kiroAgent) {
        await this.deployKiroAgent(def);
        logger.info('hooks deployed', { agentId: def.id, events: hookConfig.events.length });
        return { success: true, agentId: def.id, deployMode: 'hook' };
      }

      // Agents declaring requiresEnabledFlag (zcode) gate hook execution
      // behind a global hooks.enabled switch in their config. Fresh installs
      // and users who previously disabled hooks need this set. Preserve
      // existing user config — only write if absent or false.
      if (hookConfig.requiresEnabledFlag) {
        await this.ensureHooksEnabledSwitch(hookConfig.settingsPath);
      }

      const retiredHookDefs = this.buildRetiredHookDefinitions(def);
      let retiredTrustKeys: string[] = [];
      if (hookConfig.trustToml && retiredHookDefs.length > 0) {
        try {
          const retiredEvents = retiredHookDefs.map(
            definition => definition.hookJsonPath.at(-1)!,
          );
          const locations = await this.resolveInstalledCodexHooks(def, retiredEvents, true);
          const hooksJsonAbsPath = path.resolve(resolveHome(hookConfig.settingsPath));
          retiredTrustKeys = Object.values(locations).map(
            location => installedHookStateKey(hooksJsonAbsPath, location),
          );
        } catch (err) {
          // Cleanup must be conservative: if ownership cannot be proven from the
          // installed handler, leave stale state behind rather than deleting a
          // third-party hook's position-based trust entry.
          logger.warn('could not resolve retired Codex hook trust ownership', {
            agentId: def.id,
            error: String(err),
          });
        }
      }
      // Non-Codex agents have no trust transaction to protect. Preserve their
      // existing cleanup-before-install order; Codex cleanup is deferred until
      // the unified current+retired trust reconciliation succeeds below.
      if (!hookConfig.trustToml) {
        for (const retiredHookDef of retiredHookDefs) {
          const removed = await this.hookManager.uninstallHook(retiredHookDef);
          if (!removed) {
            return { success: false, agentId: def.id, deployMode: 'hook', error: 'failed to remove retired hook event' };
          }
        }
      }

      if (hookConfig.env) {
        try {
          const updateEnv = () => this.applyEnvToSettings(hookConfig.settingsPath, hookConfig.env!);
          if (def.id === 'claude-code') await withClaudeSettingsLock(hookConfig.settingsPath, updateEnv);
          else await updateEnv();
        } catch (err) {
          // env injection failure must not block hook deployment — pilot can still
          // collect the basic transcript-based events without preload.
          logger.warn('settings.env merge failed (non-blocking)', {
            agentId: def.id,
            error: String(err),
          });
        }
      }

      // Collection can register the same event. Reconcile interception after
      // those registrations so PostToolUse really is the final entry.
      const hookDefs = this.buildHookDefinitions(def);
      for (const hookDef of hookDefs) {
        const installed = await this.hookManager.isHookInstalled(hookDef);
        if (!installed) {
          const ok = await this.hookManager.installHook(hookDef);
          if (!ok) {
            return { success: false, agentId: def.id, deployMode: 'hook', error: `failed to install hook for event` };
          }
        }
      }

      const interceptorDefs = this.buildInterceptorDefinitions(def, options?.preserveInterceptorOrder);
      if (this.deployInterceptorHooks) {
        for (const hookDef of interceptorDefs) {
          const installed = await this.hookManager.isHookInstalled(hookDef);
          if (!installed) {
            const ok = await this.hookManager.installHook(hookDef);
            if (!ok) {
              return { success: false, agentId: def.id, deployMode: 'hook', error: `failed to install hook for event` };
            }
          }
        }
      } else {
        // A failed removal must not block the collection hook; needsDeploy keeps
        // reporting the leftover, so the next deploy retries it.
        for (const hookDef of interceptorDefs) {
          if (!(await this.hookManager.isHookPresent(hookDef))) continue;
          if (!(await this.hookManager.uninstallHook(hookDef))) {
            logger.warn('failed to uninstall interceptor hook', {
              agentId: def.id,
              event: hookDef.hookJsonPath.at(-1),
            });
          }
        }
      }

      // Codex 类 hook 需要写 trust hash 到 config.toml。
      // Hook trust bypass 仅是 Codex 进程级 CLI 参数，不是合法的 config.toml 字段；
      // Pilot 不拥有 Codex 启动入口，因此这里不能提供 bypass 通道。
      if (hookConfig.trustToml) {
        await this.writeCodexTrust(def, retiredTrustKeys);
        // Keep retired hooks installed until config.toml has been reconciled and
        // re-read successfully. A failed trust repair then preserves the only
        // runtime evidence from which their position-based keys can be proven.
        for (const retiredHookDef of retiredHookDefs) {
          const removed = await this.hookManager.uninstallHook(retiredHookDef);
          if (!removed) {
            return { success: false, agentId: def.id, deployMode: 'hook', error: 'failed to remove retired hook event' };
          }
        }
      }

      await reconcileQoderTokenUsageDefaults(def, true);

      logger.info('hooks deployed', { agentId: def.id, events: hookConfig.events.length });

      if (hookConfig.trustToml) {
        logger.info(
          'Codex desktop app note: if hooks show as "Untrusted" in the desktop UI, ' +
          'please manually trust them once via the desktop hook review prompt. ' +
          'CLI codex will trust them automatically via trusted_hash.',
          { agentId: def.id },
        );
      }
      return { success: true, agentId: def.id, deployMode: 'hook' };
    } catch (err) {
      return { success: false, agentId: def.id, deployMode: 'hook', error: String(err) };
    }
  }

  /**
   * 写 Codex trust hash + 立即自洽性校验(Q8)。
   * 定位、写入或本地校验失败时必须阻止 deploy 成功，避免产生“hook 存在但不可执行”
   * 的静默部署状态。
   *
   * 注:command 字符串必须与 HookManager.installHook 写入 hooks.json 时一致,否则 hash 对不上。
   * HookManager nested format 写入的 command 就是原始 def.hook.hookCommand + 末尾空格 + subcommand
   * (subcommand 在我们 buildHookDefinitions 里没拼,因为 mjs handler 是单入口、subcommand 当 argv)。
   * 这里 trust hash 算的是 `bash <hookCommand> <subcommand>` — 与实际 hooks.json 中条目对齐。
   *
   * 重要:HookManager 写 hooks.json 时把 hookCommand 整体作为 command(不会拼 subcommand),
   * 所以**每个 event** 的 hooks.json 条目共享同一个 hookCommand 字符串。但 codex 上游 trust hash
   * 是基于 hooks.json 中 entry 的精确 command 算的;hooks.json 里写 `bash $entryPath` 而 trust 算
   * `bash $entryPath <sub>` 会对不上。
   *
   * 解决:HookManager 已支持每事件独立 hookCommand(我们在 buildHookDefinitions 里拼了 subcommand),
   * 见下方 buildHookDefinitions 改动。
   */
  private async writeCodexTrust(
    def: AgentDefinition,
    retiredKeys: readonly string[] = [],
  ): Promise<void> {
    const cfg = def.hook!.trustToml!;
    const configPath = resolveHome(cfg.configPath);
    const hooksJsonAbsPath = path.resolve(resolveHome(def.hook!.settingsPath));
    const locations = await this.resolveInstalledCodexHooks(def);

    const changed = writeTrustedHashes({
      configPath,
      hooksJsonAbsPath,
      locations,
      retiredKeys,
      marker: cfg.marker,
    });

    const verify = verifyTrustHashes({
      configPath,
      hooksJsonAbsPath,
      locations,
      retiredKeys,
      marker: cfg.marker,
    });
    if (!verify.valid) {
      throw new Error(`codex trust hash verification failed: ${verify.mismatches.join('; ')}`);
    }
    logger.info('codex trust block self-check passed', { agentId: def.id, changed });
  }

  async undeploy(def: AgentDefinition): Promise<boolean> {
    if (def.hook?.scope === 'system') {
      try {
        const { updateSystemTomlHooks } = await import('./system-toml-hooks.js');
        await updateSystemTomlHooks(def, false);
        return true;
      } catch (error) {
        logger.error('System hook removal failed', { error: String(error) });
        return false;
      }
    }
    // Mirror deploy(): also remove retiredEvents (e.g. codex's PreToolUse/
    // PostToolUse from an older version). Otherwise disabling a codex agent
    // that was first deployed by an old build leaves those retired hooks
    // firing, since current events don't cover them.
    const retiredHookDefs = this.buildRetiredHookDefinitions(def);
    const hookDefs = [
      ...this.buildInterceptorDefinitions(def),
      ...this.buildHookDefinitions(def),
      ...retiredHookDefs,
    ];
    let ownedTrustKeys: string[] = [];
    if (def.hook?.trustToml) {
      try {
        const events = hookDefs.map(hookDef => hookDef.hookJsonPath.at(-1)!);
        const locations = await this.resolveInstalledCodexHooks(def, events, true);
        const hooksJsonAbsPath = path.resolve(resolveHome(def.hook.settingsPath));
        ownedTrustKeys = Object.values(locations).map(
          location => installedHookStateKey(hooksJsonAbsPath, location),
        );
      } catch (err) {
        logger.warn('could not resolve Codex hook trust ownership before undeploy', {
          agentId: def.id,
          error: String(err),
        });
      }
    }
    let allOk = true;
    for (const hookDef of hookDefs) {
      const ok = await this.hookManager.uninstallHook(hookDef);
      if (!ok) allOk = false;
    }

    if (def.hook?.trustToml) {
      try {
        const cfg = def.hook.trustToml;
        const configPath = resolveHome(cfg.configPath);
        removeTrustBlock(configPath, cfg.marker, ownedTrustKeys);
      } catch (err) {
        logger.warn('codex trust cleanup failed (non-blocking)', { error: String(err) });
      }
    }

    // Disable the hooks.enabled switch on undeploy (agents declaring
    // requiresEnabledFlag, e.g. zcode) — but ONLY when no user-managed hook
    // entries remain. Unconditionally writing enabled=false would also turn
    // off third-party hooks that survive in the same config (review fix).
    if (def.hook?.requiresEnabledFlag && def.hook?.settingsPath) {
      try {
        const resolvedPath = resolveHome(def.hook.settingsPath);
        const existing = await readJsonFile<Record<string, unknown>>(resolvedPath);
        const hooks = existing?.hooks;
        if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
          const hooksObj = hooks as Record<string, unknown>;
          const hasRemainingHookEntries = Object.entries(hooksObj)
            .filter(([k]) => k !== 'enabled')
            .some(([, v]) =>
              (Array.isArray(v) && v.length > 0) ||
              (v && typeof v === 'object' && Object.values(v as Record<string, unknown>)
                .some((vv) => Array.isArray(vv) && vv.length > 0)));
          if (!hasRemainingHookEntries && hooksObj.enabled === true) {
            hooksObj.enabled = false;
            await writeJsonFile(resolvedPath, existing!);
            logger.info('zcode hooks.enabled set to false on undeploy (no user hooks remain)', { settingsPath: resolvedPath });
          }
        }
      } catch (err) {
        logger.warn('zcode hooks.enabled cleanup failed (non-blocking)', { error: String(err) });
      }
    }

    return allOk;
  }

  /** Resolve each exact installed Pilot handler. Ambiguity is unsafe for trust. */
  private async resolveInstalledCodexHooks(
    def: AgentDefinition,
    eventNames: readonly string[] = def.hook!.events,
    allowMissing = false,
  ): Promise<Record<string, InstalledCodexHookLocation>> {
    const result: Record<string, InstalledCodexHookLocation> = {};
    const hookCommand = resolveHome(def.hook!.hookCommand);
    const settingsPath = resolveHome(def.hook!.settingsPath);
    const settings = await readJsonFile<Record<string, unknown>>(settingsPath);
    const hooks = (settings as { hooks?: Record<string, unknown> } | null)?.hooks;
    if (!hooks || typeof hooks !== 'object') {
      throw new Error(`installed hooks object missing: ${settingsPath}`);
    }

    for (const eventName of eventNames) {
      const eventKey = CODEX_HOOK_EVENT_KEYS[eventName];
      if (!eventKey) throw new Error(`Unknown hook event: ${eventName}`);
      const groups = hooks[eventName];
      if (!Array.isArray(groups)) {
        if (allowMissing) continue;
        throw new Error(`installed hook event missing: ${eventName}`);
      }
      const command = formatHookCommand(
        hookCommand, eventName, def.hook!.eventSubcommand, def.id,
      );
      const matches: InstalledCodexHookLocation[] = [];
      groups.forEach((rawGroup, groupIndex) => {
        if (!rawGroup || typeof rawGroup !== 'object') return;
        const group = rawGroup as Record<string, unknown>;
        const handlers = Array.isArray(group.hooks) ? group.hooks : [group];
        handlers.forEach((rawHandler, handlerIndex) => {
          if (!rawHandler || typeof rawHandler !== 'object') return;
          const handler = rawHandler as Record<string, unknown>;
          if (handler.command !== command) return;
          if (handler.type !== undefined && handler.type !== 'command') return;
          const installed: InstalledCodexCommandHandler = {
            type: 'command',
            command,
            ...(typeof handler.commandWindows === 'string'
              ? { commandWindows: handler.commandWindows }
              : typeof handler.command_windows === 'string'
                ? { commandWindows: handler.command_windows }
                : {}),
            ...(typeof handler.timeout === 'number' ? { timeout: handler.timeout } : {}),
            ...(typeof handler.async === 'boolean' ? { async: handler.async } : {}),
            ...(typeof handler.statusMessage === 'string' ? { statusMessage: handler.statusMessage } : {}),
            ...(typeof handler.additionalContextLimit === 'number'
              ? { additionalContextLimit: handler.additionalContextLimit }
              : {}),
          };
          matches.push({
            eventName,
            eventKey,
            groupIndex,
            handlerIndex: Array.isArray(group.hooks) ? handlerIndex : 0,
            ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}),
            handler: installed,
          });
        });
      });
      if (matches.length === 0 && allowMissing) continue;
      if (matches.length !== 1) {
        throw new Error(
          `expected exactly one installed Pilot handler for ${eventName}; found ${matches.length}`,
        );
      }
      result[eventName] = matches[0]!;
    }
    return result;
  }

  private interceptorTimeout(event: string, timeout?: number | Record<string, number>): number | undefined {
    if (typeof timeout === 'number') return timeout;
    if (timeout && typeof timeout[event] === 'number') return timeout[event];
    if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'PostToolUse') {
      return INTERCEPTOR_EVENT_TIMEOUT_SEC[event];
    }
    return undefined;
  }

  private buildInterceptorDefinitions(def: AgentDefinition, preserveOrder = false): HookDefinition[] {
    const hookConfig = def.hook;
    const interceptor = hookConfig?.interceptor;
    if (!hookConfig || !interceptor) return [];

    return interceptor.events.map(event => ({
      agentId: def.id,
      settingsPath: hookConfig.settingsPath,
      settingsSyntax: hookConfig.settingsSyntax,
      hookJsonPath: ['hooks', event],
      hookCommand: formatHookCommand(
        interceptor.hookCommand, event, hookConfig.eventSubcommand, def.id,
      ),
      matcher: interceptor.eventMatchers?.[event] ?? interceptor.matcher ?? hookConfig.matcher,
      useNestedFormat: hookConfig.format === 'nested',
      shell: process.platform === 'win32' ? hookConfig.winShell : undefined,
      timeout: this.interceptorTimeout(event, interceptor.timeout),
      insert: interceptor.eventInsert?.[event] ?? interceptor.insert ?? 'head',
      ...(preserveOrder ? { reconcilePosition: false } : {}),
      replaceHookCommands: [
        ...(interceptor.replaceHookCommands ?? []),
        ...legacyHookCommands(
          interceptor.hookCommand, event, hookConfig.eventSubcommand, def.id,
        ),
      ],
    }));
  }

  private buildHookDefinitions(def: AgentDefinition): HookDefinition[] {
    const hookConfig = def.hook;
    if (!hookConfig) return [];

    // eventsRoot lets agents with strict schemas (zcode.cjs hkn) place hook
    // entries under `hooks.events.<event>` instead of the default
    // `hooks.<event>`. Default behavior unchanged for all other agents.
    const eventsRoot = hookConfig.eventsRoot;
    const hookJsonPath = eventsRoot
      ? (event: string) => ['hooks', eventsRoot, event]
      : (event: string) => ['hooks', event];

    return hookConfig.events.map(event => ({
      agentId: def.id,
      settingsPath: hookConfig.settingsPath,
      settingsSyntax: hookConfig.settingsSyntax,
      hookJsonPath: hookJsonPath(event),
      hookCommand: formatHookCommand(
        hookConfig.hookCommand, event, hookConfig.eventSubcommand, def.id,
      ),
      matcher: hookConfig.eventMatchers?.[event] ?? hookConfig.matcher,
      useNestedFormat: hookConfig.format === 'nested',
      timeout: hookConfig.timeout,
      shell: process.platform === 'win32' ? hookConfig.winShell : undefined,
      replaceHookCommands: [
        ...(hookConfig.replaceHookCommands ?? []),
        ...legacyHookCommands(
          hookConfig.hookCommand, event, hookConfig.eventSubcommand, def.id,
        ),
      ],
    }));
  }

  private buildRetiredHookDefinitions(def: AgentDefinition): HookDefinition[] {
    const hookConfig = def.hook;
    if (!hookConfig?.retiredEvents?.length) return [];
    const currentEvents = new Set(hookConfig.events);
    const eventsRoot = hookConfig.eventsRoot;
    const hookJsonPath = eventsRoot
      ? (event: string) => ['hooks', eventsRoot, event]
      : (event: string) => ['hooks', event];
    return [...new Set(hookConfig.retiredEvents)]
      .filter(event => !currentEvents.has(event))
      .map(event => ({
        agentId: def.id,
        settingsPath: hookConfig.settingsPath,
        settingsSyntax: hookConfig.settingsSyntax,
        hookJsonPath: hookJsonPath(event),
        hookCommand: formatHookCommand(
          hookConfig.hookCommand, event, hookConfig.eventSubcommand, def.id,
        ),
        matcher: hookConfig.eventMatchers?.[event] ?? hookConfig.matcher,
        useNestedFormat: hookConfig.format === 'nested',
        replaceHookCommands: [
          ...(hookConfig.replaceHookCommands ?? []),
          ...legacyHookCommands(
            hookConfig.hookCommand, event, hookConfig.eventSubcommand, def.id,
          ),
        ],
      }));
  }

  /**
   * Merge env entries from the agent hook config into the settings file's
   * top-level `env` block. Supports `$PILOT_DATA` token expansion.
   *
   * Idempotency:
   *   - Regular keys overwrite if already present.
   *   - `BUN_OPTIONS` is treated as a space-separated flag list. If the
   *     existing value already contains the same `--preload=<path>` we are
   *     about to add, the write is skipped (allows coexistence with user's
   *     own preload scripts).
   *
   * Failure here is non-fatal — caller in deploy() wraps in try/catch.
   */
  private async applyEnvToSettings(
    settingsPath: string,
    env: Record<string, string>,
  ): Promise<void> {
    // NOTE: $PILOT_DATA tokens in `env` values are already resolved by
    // AgentDefLoader.resolveVariables() before the config reaches here
    // (see agent-def-loader.ts), so no further expansion is needed.
    const existing =
      (await readJsonFile<Record<string, unknown>>(settingsPath)) ?? {};
    const envBlock =
      (existing.env as Record<string, string> | undefined) ?? {};
    let changed = false;

    for (const [key, value] of Object.entries(env)) {
      if (key === 'BUN_OPTIONS') {
        const current = envBlock[key];
        if (typeof current === 'string' && current.length > 0) {
          // Match against full whitespace-delimited tokens to avoid a
          // superstring false-positive (e.g., `...intercept.mjs-debug`
          // would otherwise be treated as already containing our path).
          const ourTokens = value.split(/\s+/).filter(Boolean);
          const currentTokens = current.split(/\s+/).filter(Boolean);
          if (ourTokens.every((t) => currentTokens.includes(t))) {
            continue; // already injected (exact tokens present)
          }
          envBlock[key] = `${current} ${value}`.trim();
          changed = true;
          continue;
        }
      }

      if (envBlock[key] !== value) {
        envBlock[key] = value;
        changed = true;
      }
    }

    if (!changed) return;
    existing.env = envBlock;
    await writeJsonFile(settingsPath, existing);
    logger.info('settings.env merged', { settingsPath, keys: Object.keys(env) });
  }

  /**
   * Kiro CLI Agent 定义 JSON（~/.kiro/agents/<name>.json）专用 deploy。
   *
   * 文件结构（round3 实证，hook.rs Hook 扁平结构无 type 字段）：
   *   { "name": "...", "tools": [...], "hooks": { "<event>": [{"command": "..."}] } }
   * 每个 hook 条目是 flat {command, matcher?}（无 type 字段，否则 Kiro loader 拒绝）。
   */
  private async deployKiroAgent(def: AgentDefinition): Promise<void> {
    const hookConfig = def.hook!;
    const settingsPath = resolveHome(hookConfig.settingsPath);
    const agent = hookConfig.kiroAgent!;
    const hookCommandBase = resolveHome(hookConfig.hookCommand);

    await ensureDir(path.dirname(settingsPath));
    const existing = (await readJsonFile<Record<string, unknown>>(settingsPath)) ?? {};

    const merged: Record<string, unknown> = { ...existing };
    merged['name'] = agent.name;
    merged['tools'] = agent.tools;

    const hooks = (merged['hooks'] && typeof merged['hooks'] === 'object')
      ? { ...(merged['hooks'] as Record<string, unknown>) }
      : {};

    for (const event of hookConfig.events) {
      const cmd = formatHookCommand(hookCommandBase, event, hookConfig.eventSubcommand, def.id);
      const entry: Record<string, unknown> = { command: cmd };
      if (hookConfig.matcher) entry['matcher'] = hookConfig.matcher;

      const arr = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      // Match exact Pilot commands so third-party arguments remain untouched.
      const commands = [
        cmd,
        ...(hookConfig.replaceHookCommands ?? []),
        ...legacyHookCommands(hookCommandBase, event, hookConfig.eventSubcommand, def.id),
      ];
      const filtered = arr.filter((e) => !commands.includes((e as { command?: string })?.command ?? ''));
      filtered.push(entry);
      hooks[event] = filtered;
    }

    merged['hooks'] = hooks;
    await writeJsonFile(settingsPath, merged);

    // Make pilot-kiro the default agent so users can run `kiro-cli` without
    // `--agent pilot-kiro`. Only set when missing — don't override a user's
    // explicit choice (they can still pass --agent for a one-off override).
    await this.setKiroDefaultAgentIfMissing(agent.name, resolveHome(hookConfig.settingsPath));
  }

  /**
   * Set `chat.defaultAgent = <agentName>` in `<home>/settings/cli.json` when not
   * already set, so kiro-cli launches with the pilot agent by default.
   * Home is the parent of the agent file's `agents/` directory, so `--home`
   * and the default `~/.kiro` stay on the same tree.
   */
  private async setKiroDefaultAgentIfMissing(agentName: string, agentSettingsPath: string): Promise<void> {
    const agentsDir = path.dirname(agentSettingsPath);
    const kiroRoot = path.basename(agentsDir) === 'agents' ? path.dirname(agentsDir) : path.dirname(agentSettingsPath);
    const cliSettingsPath = path.join(kiroRoot, 'settings', 'cli.json');
    try {
      await ensureDir(path.dirname(cliSettingsPath));
      const cli = (await readJsonFile<Record<string, unknown>>(cliSettingsPath)) ?? {};
      const cur = cli['chat.defaultAgent'];
      if (typeof cur === 'string' && cur.length > 0) return; // respect existing choice
      cli['chat.defaultAgent'] = agentName;
      await writeJsonFile(cliSettingsPath, cli);
      logger.info('kiro default agent set', { path: cliSettingsPath, agent: agentName });
    } catch (err) {
      logger.warn('failed to set kiro default agent', { error: String(err) });
    }
  }

  private async kiroAgentNeedsDeploy(def: AgentDefinition): Promise<boolean> {
    const hookConfig = def.hook!;
    const settings = await readJsonFile<Record<string, unknown>>(resolveHome(hookConfig.settingsPath));
    if (!settings) return true;
    const hooks = settings['hooks'] as Record<string, unknown> | undefined;
    if (!hooks || typeof hooks !== 'object') return true;
    const base = resolveHome(hookConfig.hookCommand);
    for (const event of hookConfig.events) {
      const cmd = formatHookCommand(base, event, hookConfig.eventSubcommand, def.id);
      const arr = hooks[event];
      if (!Array.isArray(arr)) return true;
      const legacy = [
        ...(hookConfig.replaceHookCommands ?? []),
        ...legacyHookCommands(base, event, hookConfig.eventSubcommand, def.id),
      ];
      if (arr.some((e) => legacy.includes((e as { command?: string })?.command ?? ''))) return true;
      const matches = arr.filter((e) => (e as { command?: string })?.command === cmd);
      if (matches.length !== 1) return true;
    }
    return false;
  }

  /**
   * Ensure the settings file exists with a valid structure.
   * Cursor's hooks.json requires a `version` field; Codex's does NOT
   * (Codex uses `#[serde(deny_unknown_fields)]` and only allows `hooks`).
   */
  private async ensureSettingsFile(settingsPath: string): Promise<void> {
    const isHooksJson = settingsPath.endsWith('hooks.json');
    if (!isHooksJson) return;

    const needsVersion = isHooksJson && settingsPath.includes('.cursor');
    const existed = await fileExists(settingsPath);
    const existing = await readJsonFile<Record<string, unknown>>(settingsPath);
    if (existed && !existing) {
      const raw = await fs.readFile(settingsPath, 'utf8');
      if (raw.trim() !== '') {
        throw new Error(`refusing to overwrite invalid settings: ${settingsPath}`);
      }

      const initial: Record<string, unknown> = { hooks: {} };
      if (needsVersion) {
        initial.version = 1;
      }
      await writeTextFileAtomic(
        settingsPath,
        `${JSON.stringify(initial, null, 2)}\n`,
        { expected: { exists: true, content: raw } },
      );
      return;
    }
    if (!existing) {
      const initial: Record<string, unknown> = { hooks: {} };
      if (needsVersion) {
        initial.version = 1;
      }
      await writeJsonFile(settingsPath, initial);
    } else if (needsVersion && existing.version === undefined) {
      existing.version = 1;
      await writeJsonFile(settingsPath, existing);
    } else if (isHooksJson && settingsPath.includes('.codex') && existing.version !== undefined) {
      // Clean up stale `version` field previously injected by older pilot versions.
      // Codex uses #[serde(deny_unknown_fields)] and rejects any key other than `hooks`.
      delete existing.version;
      await writeJsonFile(settingsPath, existing);
    }
  }

  /**
   * Ensure the agent's config has hooks.enabled=true.
   *
   * Agents declaring `hook.requiresEnabledFlag` (zcode) gate hook execution
   * behind this switch in their user-level config — without it the Stop hook
   * never fires even though the hook command is registered. This method
   * reads the existing config, sets the flag if missing or false, and
   * writes back preserving all other user settings.
   *
   * Idempotent: skips write if already true.
   * Safe: preserves existing user config keys.
   */
  private async ensureHooksEnabledSwitch(settingsPath: string): Promise<void> {
    const resolvedPath = resolveHome(settingsPath);
    const document = await readJsonDocument<Record<string, unknown>>(resolvedPath);
    if (document.status === 'error') {
      throw new Error('refusing to overwrite invalid settings: ' + document.error.message);
    }
    const existing = document.status === 'ok' ? document.data : {};
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new Error('expected agent settings to be a JSON object');
    }

    // Guard: existing.hooks may be a non-object (e.g. boolean from user config).
    // Only reuse if it's a plain object; otherwise start fresh.
    const rawHooks = existing.hooks;
    const hooks: Record<string, unknown> =
      (rawHooks && typeof rawHooks === 'object' && !Array.isArray(rawHooks))
        ? { ...(rawHooks as Record<string, unknown>) }
        : {};
    if (hooks.enabled === true) return; // already enabled

    hooks.enabled = true;
    existing.hooks = hooks;
    await writeTextFileAtomic(resolvedPath, JSON.stringify(existing, null, 2) + '\n', {
      expected: document.status === 'missing' ? { exists: false } : { exists: true, content: document.raw },
    });
    logger.info('hooks.enabled set to true', { settingsPath: resolvedPath });
  }
}
