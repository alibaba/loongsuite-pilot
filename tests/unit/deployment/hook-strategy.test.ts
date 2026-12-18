import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { HookStrategy } from '../../../src/deployment/hook-strategy.js';
import type { HookManager } from '../../../src/hooks/hook-manager.js';
import type { AgentDefinition, DeployedAgentRecord } from '../../../src/types/index.js';

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...actual,
    readFile: vi.fn(),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../../src/deployment/detect-utils.js', () => ({
  detectAgent: vi.fn(),
}));

vi.mock('../../../src/deployment/qoder-token-usage.js', () => ({
  reconcileQoderTokenUsageDefaults: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../../src/utils/fs-utils.js', () => ({
  fileExists: vi.fn(),
  readJsonFile: vi.fn(),
  writeJsonFile: vi.fn(),
  writeTextFileAtomic: vi.fn(),
  resolveHome: vi.fn((p: string) => p),
  ensureDir: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/deployment/codex-trust-writer.js', () => ({
  CODEX_HOOK_EVENT_KEYS: {
    SessionStart: 'session_start',
    UserPromptSubmit: 'user_prompt_submit',
    SubagentStart: 'subagent_start',
    SubagentStop: 'subagent_stop',
    Stop: 'stop',
    PreToolUse: 'pre_tool_use',
    PostToolUse: 'post_tool_use',
  },
  installedHookStateKey: vi.fn((hooksPath: string, location: { eventKey: string; groupIndex: number; handlerIndex: number }) =>
    `${hooksPath}:${location.eventKey}:${location.groupIndex}:${location.handlerIndex}`),
  writeTrustedHashes: vi.fn(),
  removeTrustBlock: vi.fn(),
  removeTrustStateKeys: vi.fn(),
  verifyTrustHashes: vi.fn(() => ({ valid: true, mismatches: [] })),
}));

import { detectAgent } from '../../../src/deployment/detect-utils.js';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import {
  fileExists,
  readJsonFile,
  writeJsonFile,
  writeTextFileAtomic,
} from '../../../src/utils/fs-utils.js';
import {
  removeTrustBlock,
  verifyTrustHashes,
  writeTrustedHashes,
} from '../../../src/deployment/codex-trust-writer.js';

function makeDef(overrides?: Partial<AgentDefinition>): AgentDefinition {
  return {
    id: 'test-hook-agent',
    displayName: 'Test Hook Agent',
    deployMode: 'hook',
    detection: { paths: ['/home/.test'], commands: [] },
    hook: {
      settingsPath: '/home/.test/hooks.json',
      events: ['Stop', 'PostToolUse'],
      hookCommand: '/opt/pilot/hooks/test.sh',
      format: 'flat',
    },
    ...overrides,
  };
}

describe('HookStrategy', () => {
  let mockHookManager: {
    isHookInstalled: ReturnType<typeof vi.fn>;
    isHookPresent: ReturnType<typeof vi.fn>;
    installHook: ReturnType<typeof vi.fn>;
    uninstallHook: ReturnType<typeof vi.fn>;
  };
  let strategy: HookStrategy;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fileExists).mockResolvedValue(false);
    mockHookManager = {
      isHookInstalled: vi.fn(),
      isHookPresent: vi.fn().mockResolvedValue(false),
      installHook: vi.fn(),
      uninstallHook: vi.fn(),
    };
    strategy = new HookStrategy(mockHookManager as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('detect', () => {
    it('delegates to detectAgent', async () => {
      vi.mocked(detectAgent).mockResolvedValue(true);
      const def = makeDef();
      const result = await strategy.detect(def);
      expect(result).toBe(true);
      expect(detectAgent).toHaveBeenCalledWith(def.detection);
    });

    it('returns false when agent not found', async () => {
      vi.mocked(detectAgent).mockResolvedValue(false);
      expect(await strategy.detect(makeDef())).toBe(false);
    });
  });

  describe('needsDeploy', () => {
    it.each(['cursor', 'cursor-cli'])('repairs a missing or stale %s config path even when hooks are installed', async (id) => {
      vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', '/custom/policy.json');
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      const def = makeDef({ id });
      vi.mocked(fs.readFile).mockRejectedValueOnce(new Error('missing'));
      expect(await strategy.needsDeploy(def)).toBe(true);
      vi.mocked(fs.readFile).mockResolvedValueOnce('/old/policy.json');
      expect(await strategy.needsDeploy(def)).toBe(true);
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify({ path: path.resolve('/custom/policy.json'), implicitDefault: false }));
      expect(await strategy.needsDeploy(def)).toBe(false);
    });

    it('returns true when any hook is not installed', async () => {
      mockHookManager.isHookInstalled
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      const result = await strategy.needsDeploy(makeDef());
      expect(result).toBe(true);
    });

    it('returns false when all hooks are installed', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);

      const result = await strategy.needsDeploy(makeDef());
      expect(result).toBe(false);
      expect(mockHookManager.isHookInstalled).toHaveBeenCalledTimes(2);
    });

    it('returns true when Codex hooks.json has a stale version field', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 1, hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(true);

      const result = await strategy.needsDeploy(makeDef({
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
        },
      }));

      expect(result).toBe(true);
      expect(mockHookManager.isHookInstalled).not.toHaveBeenCalled();
    });

    it('returns true when Codex hook exists but its trust state is invalid', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh stop' }] }],
        },
      });
      vi.mocked(verifyTrustHashes).mockReturnValue({
        valid: false,
        mismatches: ['missing trust state'],
      });
      mockHookManager.isHookInstalled.mockResolvedValue(true);

      const result = await strategy.needsDeploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(result).toBe(true);
      expect(verifyTrustHashes).toHaveBeenCalledOnce();
    });

    it('verifies trust with the installed matcher and non-zero group/handler indices', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          SubagentStart: [
            { matcher: '*', hooks: [{ type: 'command', command: 'third-party' }] },
            {
              matcher: '*',
              hooks: [
                { type: 'command', command: 'another-handler' },
                {
                  type: 'command',
                  command: '/opt/pilot/hooks/codex-hook.sh subagent-start',
                  timeout: 12,
                  async: true,
                  statusMessage: 'starting',
                },
              ],
            },
          ],
        },
      });
      vi.mocked(verifyTrustHashes).mockReturnValue({ valid: true, mismatches: [] });
      mockHookManager.isHookInstalled.mockResolvedValue(true);

      const result = await strategy.needsDeploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['SubagentStart'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(result).toBe(false);
      expect(verifyTrustHashes).toHaveBeenCalledWith(expect.objectContaining({
        locations: {
          SubagentStart: expect.objectContaining({
            matcher: '*',
            groupIndex: 1,
            handlerIndex: 1,
            handler: expect.objectContaining({ timeout: 12, async: true, statusMessage: 'starting' }),
          }),
        },
      }));
    });

    it('refuses ambiguous duplicate installed commands instead of trusting index zero', async () => {
      const command = '/opt/pilot/hooks/codex-hook.sh stop';
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: { Stop: [{ hooks: [{ type: 'command', command }, { type: 'command', command }] }] },
      });
      mockHookManager.isHookInstalled.mockResolvedValue(true);

      const result = await strategy.needsDeploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(result).toBe(true);
      expect(verifyTrustHashes).not.toHaveBeenCalled();
    });

    it('builds correct hook definitions from agent config', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      const def = makeDef();
      await strategy.needsDeploy(def);

      const firstCall = mockHookManager.isHookInstalled.mock.calls[0][0];
      expect(firstCall).toMatchObject({
        agentId: 'test-hook-agent',
        settingsPath: '/home/.test/hooks.json',
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: '/opt/pilot/hooks/test.sh',
        useNestedFormat: false,
      });

      const secondCall = mockHookManager.isHookInstalled.mock.calls[1][0];
      expect(secondCall.hookJsonPath).toEqual(['hooks', 'PostToolUse']);
    });

    it.each(['Test User', 'Start User', 'Call User', 'cmd user', 'PowerShell User', 'pwsh User', 'cmd.exe User', 'powershell.exe User', 'cmd.exe -User', 'powershell.exe -User', 'pwsh.exe -User Team'])('quotes Codex paths under %s and migrates the previous command', async (user) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        vi.mocked(readJsonFile).mockResolvedValue({ hooks: {} });
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const script = `C:/Users/${user}/.loongsuite-pilot/hooks/codex-loongsuite-pilot-hook.ps1`;
        const def = makeDef({
          id: 'codex',
          hook: {
            settingsPath: 'C:/Users/Test User/.codex/hooks.json',
            events: ['Stop'],
            hookCommand: script,
            format: 'nested',
            matcher: '*',
            eventSubcommand: 'kebab-case',
          },
        });

        await strategy.needsDeploy(def);

        expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({
          hookCommand: 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass '
            + `-File "${script}" stop`,
          replaceHookCommands: [`${script} stop`],
        });
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('quotes Grok Build PowerShell paths and preserves snake_case event names', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const script = 'C:/Users/Test User/pilot data/hooks/grok-build-loongsuite-pilot-hook.ps1';
        const def = makeDef({
          id: 'grok-build',
          hook: {
            settingsPath: 'C:/Users/Test User/.grok/hooks/loongsuite-pilot.json',
            events: ['stop_failure'],
            hookCommand: script,
            format: 'nested',
            eventSubcommand: 'as-is',
          },
        });

        await strategy.needsDeploy(def);

        expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({
          hookJsonPath: ['hooks', 'stop_failure'],
          hookCommand: 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass '
            + `-File "${script}" stop_failure`,
          replaceHookCommands: [`${script} stop_failure`],
        });
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('quotes legacy Windows paths and migrates unquoted commands without changing arguments', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const def = makeDef({
          id: 'claude-code',
          hook: {
            settingsPath: 'C:/Users/test/.claude/settings.json',
            events: ['Stop'],
            hookCommand: 'C:/Users/test/.loongsuite-pilot/hooks/claude-code-hook.ps1',
            format: 'nested',
            eventSubcommand: 'kebab-case',
          },
        });

        await strategy.needsDeploy(def);

        expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({
          hookCommand: 'powershell -NoProfile -ExecutionPolicy Bypass '
            + '-File "C:/Users/test/.loongsuite-pilot/hooks/claude-code-hook.ps1" stop',
          replaceHookCommands: [
            'C:/Users/test/.loongsuite-pilot/hooks/claude-code-hook.ps1 stop',
            'powershell -NoProfile -ExecutionPolicy Bypass '
              + '-File C:/Users/test/.loongsuite-pilot/hooks/claude-code-hook.ps1 stop',
          ],
        });
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it.each([
      ['C:/Users/a b/hooks/probe.PS1 --label "a b"', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/a b/hooks/probe.PS1" --label "a b" stop'],
      ['"C:/Users/a b/hooks/probe.ps1" --label "a b"', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/a b/hooks/probe.ps1" --label "a b" stop'],
      ['powershell.exe -File "C:/Users/a b/hooks/probe.ps1"', 'powershell.exe -File "C:/Users/a b/hooks/probe.ps1" stop'],
      ['pwsh -File "C:/Users/a b/hooks/probe.ps1"', 'pwsh -File "C:/Users/a b/hooks/probe.ps1" stop'],
      ['& "C:/Users/a b/hooks/probe.ps1" -Label "a b"', '& "C:/Users/a b/hooks/probe.ps1" -Label "a b" stop'],
      ['cmd.exe /d /c powershell.exe -File "C:/Users/a b/hooks/probe.ps1"', 'cmd.exe /d /c powershell.exe -File "C:/Users/a b/hooks/probe.ps1" stop'],
      ['. C:/hooks/probe.ps1', '. C:/hooks/probe.ps1 stop'],
      ['. "C:/Users/a b/hooks/probe.ps1"', '. "C:/Users/a b/hooks/probe.ps1" stop'],
      ['  & C:/hooks/probe.ps1', '  & C:/hooks/probe.ps1 stop'],
      ['\t. C:/hooks/probe.ps1', '\t. C:/hooks/probe.ps1 stop'],
      ['&C:/hooks/probe.ps1', '&C:/hooks/probe.ps1 stop'],
      ['  powershell.exe -File C:/hooks/probe.ps1', '  powershell.exe -File C:/hooks/probe.ps1 stop'],
      ['call C:/hooks/probe.ps1', 'call C:/hooks/probe.ps1 stop'],
      ['START powershell.exe -File C:/hooks/probe.ps1', 'START powershell.exe -File C:/hooks/probe.ps1 stop'],
      ['  C:/Users/a b/hooks/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/a b/hooks/probe.ps1" stop'],
      ['./Start User/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "./Start User/probe.ps1" stop'],
      ['.\\Call User\\probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File ".\\Call User\\probe.ps1" stop'],
      ['C:\\Users\\cmd user\\probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\cmd user\\probe.ps1" stop'],
      ['//server/Start User/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "//server/Start User/probe.ps1" stop'],
      ['C:/Users/cmd.exe User/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/cmd.exe User/probe.ps1" stop'],
      ['C:/Users/Start User/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/Start User/probe.ps1" stop'],
      ['C:/Users/cmd /hooks/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/cmd /hooks/probe.ps1" stop'],
      ['C:/Users/powershell /hooks/probe.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/Users/powershell /hooks/probe.ps1" stop'],
      ['node "C:/Users/a b/hooks/probe.mjs"', 'node "C:/Users/a b/hooks/probe.mjs" stop'],
    ])('preserves arguments, extension case, and existing wrappers: %s', async (command, expected) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        await strategy.needsDeploy(makeDef({
          hook: {
            settingsPath: '/test/settings.json',
            events: ['Stop'],
            hookCommand: command,
            format: 'nested',
            eventSubcommand: 'kebab-case',
          },
        }));
        expect(mockHookManager.isHookInstalled.mock.calls[0][0].hookCommand).toBe(expected);
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    });

    it.each(['claude-code', 'codex'])(
      'preserves existing absolute and quoted PowerShell interpreters for %s',
      async (id) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
          const commands = [
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -File C:/hooks/probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/hooks/probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell -File C:/hooks/probe.ps1',
            'C:/Windows/System32/cmd /d /c powershell.exe -File C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe \\hooks\\probe.ps1',
            'C:/tools/pwsh.exe -NoProfile \\hooks\\probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass C:/hooks/probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -ExecutionPolicy Bypass .\\probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe /NoProfile /ExecutionPolicy Bypass /File C:/hooks/probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -File:C:/hooks/probe.ps1',
            'C:/Windows/System32/cmd.exe /c/hooks/probe.ps1',
            'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -File C:/hooks/probe.ps1',
            '"C:/Program Files/PowerShell/7/pwsh.exe" -NoProfile -File "C:/hooks/probe.ps1"',
            "'C:/Program Files/PowerShell/7/pwsh.exe' -File C:/hooks/probe.ps1",
            '"powershell.exe" -File C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe probe.ps1',
            'C:/tools/powershell.exe probe.ps1',
            'C:/tools/pwsh.exe -NoProfile -File hooks/probe.ps1',
            'C:/Windows/System32/cmd.exe /d /c powershell.exe -File C:/hooks/probe.ps1',
            '"C:/Windows/System32/cmd.exe" /d /c powershell.exe -File C:/hooks/probe.ps1',
            '  "C:/Program Files/PowerShell/7/pwsh.exe" -File C:/hooks/probe.ps1',
          ];
          mockHookManager.isHookInstalled.mockResolvedValue(true);
          for (const command of commands) {
            mockHookManager.isHookInstalled.mockClear();
            await strategy.needsDeploy(makeDef({
              id,
              hook: {
                settingsPath: '/test/settings.json',
                events: ['Stop'],
                hookCommand: command,
                format: 'nested',
                eventSubcommand: 'kebab-case',
              },
            }));
            expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({
              hookCommand: `${command} stop`,
              replaceHookCommands: command.startsWith('  ') ? [
                `${id === 'codex' ? 'powershell.exe -NoProfile -NonInteractive' : 'powershell -NoProfile'} -ExecutionPolicy Bypass -File "${command}" stop`,
              ] : [],
            });
          }
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it.each(['claude-code', 'codex'])(
      'keeps pwsh aliases and relative scripts, and still quotes spaced profile paths for %s',
      async (id) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
          const prefix = id === 'codex'
            ? 'powershell.exe -NoProfile -NonInteractive'
            : 'powershell -NoProfile';
          const wrapped = (script: string) => `${prefix} -ExecutionPolicy Bypass -File "${script}" stop`;
          const preserved = [
            'C:/tools/pwsh.exe -nop -File C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe -f C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe -f:C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe -noni -File C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe -ep Bypass -File C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe /nop /f C:/hooks/probe.ps1',
            'C:/tools/pwsh.exe hooks/probe.ps1',
            'C:/tools/powershell.exe hooks/probe.ps1',
            'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe hooks\\probe.ps1',
          ];
          const spacedProfiles = [
            'C:/Users/Start User/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/Call User/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/cmd user/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/powershell.exe User/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/pwsh.exe -User Team/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/powershell.exe -User Team/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/cmd.exe -User Team/.loongsuite-pilot/hooks/probe.ps1',
            'C:/Users/cmd.exe -User/probe.ps1',
            'C:/Users/pwsh.exe hooks/probe.ps1',
            'C:/Users/cmd /hooks/probe.ps1',
            'C:/Users/powershell /hooks/probe.ps1',
          ];
          mockHookManager.isHookInstalled.mockResolvedValue(true);
          for (const command of preserved) {
            mockHookManager.isHookInstalled.mockClear();
            await strategy.needsDeploy(makeDef({
              id,
              hook: {
                settingsPath: '/test/settings.json',
                events: ['Stop'],
                hookCommand: command,
                format: 'nested',
                eventSubcommand: 'kebab-case',
              },
            }));
            expect(mockHookManager.isHookInstalled.mock.calls[0][0], command).toMatchObject({
              hookCommand: `${command} stop`,
              replaceHookCommands: [],
            });
          }
          for (const script of spacedProfiles) {
            mockHookManager.isHookInstalled.mockClear();
            await strategy.needsDeploy(makeDef({
              id,
              hook: {
                settingsPath: '/test/settings.json',
                events: ['Stop'],
                hookCommand: script,
                format: 'nested',
                eventSubcommand: 'kebab-case',
              },
            }));
            expect(mockHookManager.isHookInstalled.mock.calls[0][0], script).toMatchObject({
              hookCommand: wrapped(script),
              replaceHookCommands: [`${script} stop`],
            });
          }
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it('requests cleanup for retired Windows commands that do not match the new format', async () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        mockHookManager.isHookPresent.mockImplementation(async (def: { replaceHookCommands: string[] }) =>
          def.replaceHookCommands.includes('C:/Users/a b/hooks/probe.ps1 old-event'));
        await expect(strategy.needsDeploy(makeDef({
          hook: {
            settingsPath: '/test/settings.json',
            events: ['Stop'],
            retiredEvents: ['OldEvent'],
            hookCommand: 'C:/Users/a b/hooks/probe.ps1',
            format: 'nested',
            eventSubcommand: 'kebab-case',
          },
        }))).resolves.toBe(true);
        expect(mockHookManager.isHookPresent).toHaveBeenCalledWith(expect.objectContaining({
          hookJsonPath: ['hooks', 'OldEvent'],
          replaceHookCommands: ['C:/Users/a b/hooks/probe.ps1 old-event'],
        }));
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    });

    it('passes replaceHookCommands to hook definitions', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      const def = makeDef({
        hook: {
          settingsPath: '/home/.test/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
          replaceHookCommands: ['/old/hook.sh'],
        },
      });

      await strategy.needsDeploy(def);
      const call = mockHookManager.isHookInstalled.mock.calls[0][0];
      expect(call.useNestedFormat).toBe(true);
      expect(call.replaceHookCommands).toEqual(['/old/hook.sh']);
    });

    it('emits winShell as def.shell on Windows', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const def = makeDef({
          id: 'qoder',
          hook: {
            settingsPath: 'C:/Users/test/.qoder/settings.json',
            events: ['Stop'],
            hookCommand: 'C:/Users/test/.loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.ps1',
            format: 'nested',
            matcher: '*',
            winShell: 'powershell',
          },
        });

        await strategy.needsDeploy(def);
        expect(mockHookManager.isHookInstalled.mock.calls[0][0].shell).toBe('powershell');
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('ignores winShell on non-Windows platforms', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const def = makeDef({
          id: 'qoder',
          hook: {
            settingsPath: '/home/.qoder/settings.json',
            events: ['Stop'],
            hookCommand: '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh',
            format: 'nested',
            matcher: '*',
            winShell: 'powershell',
          },
        });

        await strategy.needsDeploy(def);
        expect(mockHookManager.isHookInstalled.mock.calls[0][0].shell).toBeUndefined();
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('leaves def.shell undefined when winShell is not set (e.g. codex)', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        mockHookManager.isHookInstalled.mockResolvedValue(true);
        const def = makeDef({
          id: 'codex',
          hook: {
            settingsPath: 'C:/Users/test/.codex/hooks.json',
            events: ['Stop'],
            hookCommand: 'C:/Users/test/.loongsuite-pilot/hooks/codex-loongsuite-pilot-hook.ps1',
            format: 'nested',
            matcher: '*',
          },
        });

        await strategy.needsDeploy(def);
        expect(mockHookManager.isHookInstalled.mock.calls[0][0].shell).toBeUndefined();
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('uses per-event matchers when configured', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      await strategy.needsDeploy(makeDef({
        hook: {
          settingsPath: '/home/.workbuddy/settings.json',
          events: ['SessionStart', 'PreToolUse'],
          hookCommand: '/opt/pilot/hooks/workbuddy.sh',
          format: 'nested',
          eventMatchers: { PreToolUse: '.*' },
        },
      }));
      expect(mockHookManager.isHookInstalled.mock.calls[0][0].matcher).toBeUndefined();
      expect(mockHookManager.isHookInstalled.mock.calls[1][0].matcher).toBe('.*');
    });

    it('passes JSONC settings syntax to Qwen hook definitions', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      const def = makeDef({
        id: 'qwen-code-cli',
        hook: {
          settingsPath: '/home/.qwen/settings.json',
          settingsSyntax: 'jsonc',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/qwen.sh',
          format: 'nested',
        },
      });

      await strategy.needsDeploy(def);

      expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({
        agentId: 'qwen-code-cli',
        settingsSyntax: 'jsonc',
        settingsPath: '/home/.qwen/settings.json',
      });
    });
  });

  describe('deploy', () => {
    it('records whether the config path was selected implicitly', async () => {
      vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', '');
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.installHook.mockResolvedValue(true);
      expect((await strategy.deploy(makeDef({ id: 'cursor' }))).success).toBe(true);
      const location = JSON.parse(vi.mocked(writeTextFileAtomic).mock.calls[0][1]);
      expect(location.implicitDefault).toBe(true);
      expect(path.isAbsolute(location.path)).toBe(true);
    });

    it('does not write a config marker for a shared-hook declaration with no command', async () => {
      const def = makeDef({ id: 'cursor-cli', hook: {
        settingsPath: '/home/.cursor/hooks.json', events: [], hookCommand: '', format: 'flat',
      } });
      vi.mocked(readJsonFile).mockResolvedValue(null);
      expect(await strategy.needsDeploy(def)).toBe(false);
      expect((await strategy.deploy(def)).success).toBe(true);
      expect(writeTextFileAtomic).not.toHaveBeenCalled();
    });

    it.each(['cursor', 'cursor-cli'])('passes the collector config path to %s hooks', async (id) => {
      vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', '/custom/policy.json');
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      expect((await strategy.deploy(makeDef({ id }))).success).toBe(true);
      expect(writeTextFileAtomic).toHaveBeenCalledWith(
        path.join('/opt/pilot/hooks', 'cursor-config-path'),
        JSON.stringify({ path: path.resolve('/custom/policy.json'), implicitDefault: false }),
      );
    });

    it('returns error when hook config is missing', async () => {
      const def = makeDef({ hook: undefined });
      const result = await strategy.deploy(def);
      expect(result.success).toBe(false);
      expect(result.error).toBe('missing hook config');
    });

    it('creates settings file for hooks.json that does not exist', async () => {
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(makeDef());

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/hooks.json',
        { hooks: {} },
      );
    });

    it.skipIf(process.platform === 'win32')('registers one nested CodeBuddy Stop with a bounded timeout and quoted path', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      const def = makeDef({ id: 'codebuddy-ide', hook: {
        settingsPath: '/home/.codebuddy/settings.json', events: ['Stop'], format: 'nested', matcher: '', timeout: 2,
        hookCommand: '/custom directory/hooks/codebuddy-ide-loongsuite-pilot-hook.sh',
      } });
      expect((await strategy.deploy(def)).success).toBe(true);
      expect(mockHookManager.installHook).toHaveBeenCalledTimes(1);
      expect(mockHookManager.installHook).toHaveBeenCalledWith(expect.objectContaining({
        hookJsonPath: ['hooks', 'Stop'], useNestedFormat: true, matcher: '', timeout: 2,
        hookCommand: "'/custom directory/hooks/codebuddy-ide-loongsuite-pilot-hook.sh'",
      }));
    });

    it('creates settings file with version for Cursor hooks.json', async () => {
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.cursor/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.cursor/hooks.json',
        { version: 1, hooks: {} },
      );
    });

    it('adds version field to existing Cursor hooks.json without one', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.cursor/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.cursor/hooks.json',
        { version: 1, hooks: {} },
      );
    });

    it('does not add version to Codex hooks.json', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('removes stale version field from Codex hooks.json', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 1, hooks: { Stop: [] } });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.codex/hooks.json',
        { hooks: { Stop: [] } },
      );
    });

    it('creates Codex hooks.json without version when file does not exist', async () => {
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.codex/hooks.json',
        { hooks: {} },
      );
    });

    it('does not overwrite version on existing hooks.json that already has one', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 2, hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.cursor/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('skips settings file creation for non-hooks.json paths', async () => {
      vi.mocked(readJsonFile).mockResolvedValue(null);
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.test/settings.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
        },
      });
      await strategy.deploy(def);

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('does not replace an existing invalid strict hooks.json file', async () => {
      vi.mocked(fileExists).mockResolvedValue(true);
      vi.mocked(readJsonFile).mockResolvedValue(null);
      vi.mocked(fs.readFile).mockResolvedValue('{ "hooks": ');

      const result = await strategy.deploy(makeDef());

      expect(result.success).toBe(false);
      expect(result.error).toContain('refusing to overwrite invalid settings');
      expect(writeJsonFile).not.toHaveBeenCalled();
      expect(mockHookManager.installHook).not.toHaveBeenCalled();
    });

    it('initializes an existing whitespace-only Cursor hooks.json safely', async () => {
      vi.mocked(fileExists).mockResolvedValue(true);
      vi.mocked(readJsonFile).mockResolvedValue(null);
      vi.mocked(fs.readFile).mockResolvedValue('  \n');
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const def = makeDef({
        hook: {
          settingsPath: '/home/.cursor/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
        },
      });
      const result = await strategy.deploy(def);

      expect(result.success).toBe(true);
      expect(writeTextFileAtomic).toHaveBeenCalledWith(
        '/home/.cursor/hooks.json',
        '{\n  "hooks": {},\n  "version": 1\n}\n',
        { expected: { exists: true, content: '  \n' } },
      );
      expect(writeJsonFile).not.toHaveBeenCalled();
      expect(mockHookManager.installHook).toHaveBeenCalled();
    });

    it('installs only hooks not already installed', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 1, hooks: {} });
      mockHookManager.isHookInstalled
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const result = await strategy.deploy(makeDef());

      expect(result.success).toBe(true);
      expect(mockHookManager.installHook).toHaveBeenCalledTimes(1);
    });

    it('removes retired hook events before installing the current definition', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 1, hooks: {} });
      mockHookManager.uninstallHook.mockResolvedValue(true);
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      const def = makeDef({
        hook: {
          settingsPath: '/home/.test/hooks.json',
          events: ['Stop'],
          retiredEvents: ['SessionStart', 'PreToolUse'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'flat',
          eventSubcommand: 'kebab-case',
          replaceHookCommands: ['/old/codex-hook.sh'],
        },
      });

      const result = await strategy.deploy(def);

      expect(result.success).toBe(true);
      expect(mockHookManager.uninstallHook).toHaveBeenCalledTimes(2);
      expect(mockHookManager.uninstallHook.mock.calls.map(([definition]) => definition.hookJsonPath)).toEqual([
        ['hooks', 'SessionStart'],
        ['hooks', 'PreToolUse'],
      ]);
      expect(mockHookManager.uninstallHook.mock.calls[0]?.[0].hookCommand).toBe(
        '/opt/pilot/hooks/test.sh session-start',
      );
      expect(mockHookManager.uninstallHook.mock.calls[0]?.[0].replaceHookCommands).toEqual([
        '/old/codex-hook.sh',
      ]);
    });

    it('returns failure if installHook returns false', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({ version: 1, hooks: {} });
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(false);

      const result = await strategy.deploy(makeDef());

      expect(result.success).toBe(false);
      expect(result.error).toContain('failed to install hook');
    });

    it('returns failure on exception', async () => {
      vi.mocked(readJsonFile).mockRejectedValue(new Error('disk error'));

      const result = await strategy.deploy(makeDef());

      expect(result.success).toBe(false);
      expect(result.error).toContain('disk error');
    });

    it('returns failure when Codex trust writing fails', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh stop' }] }],
          PreToolUse: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh pre-tool-use' }] }],
        },
      });
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.uninstallHook.mockResolvedValue(true);
      vi.mocked(writeTrustedHashes).mockImplementationOnce(() => {
        throw new Error('trust write failed');
      });

      const result = await strategy.deploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          retiredEvents: ['PreToolUse'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(result.success).toBe(false);
      expect(result.error).toContain('trust write failed');
      expect(mockHookManager.uninstallHook).not.toHaveBeenCalled();
    });

    it('reconciles Codex trust before removing retired hooks and checks removal', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh stop' }] }],
          PreToolUse: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh pre-tool-use' }] }],
        },
      });
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.uninstallHook.mockResolvedValue(false);

      const result = await strategy.deploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          retiredEvents: ['PreToolUse'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(writeTrustedHashes).toHaveBeenCalledWith(expect.objectContaining({
        retiredKeys: [`${path.resolve('/home/.codex/hooks.json')}:pre_tool_use:0:0`],
      }));
      expect(vi.mocked(writeTrustedHashes).mock.invocationCallOrder[0]).toBeLessThan(
        mockHookManager.uninstallHook.mock.invocationCallOrder[0],
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('failed to remove retired hook event');
    });

    it('returns failure when Codex trust self-check fails', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh stop' }] }],
        },
      });
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      vi.mocked(verifyTrustHashes).mockReturnValueOnce({
        valid: false,
        mismatches: ['hash mismatch key=stop'],
      });

      const result = await strategy.deploy(makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      }));

      expect(result.success).toBe(false);
      expect(result.error).toContain('codex trust hash verification failed');
      expect(result.error).toContain('hash mismatch key=stop');
    });

  });

  describe('env injection (settings.env merge)', () => {
    // Helper: build a def whose hook block carries an env directive.
    // Uses settings.json (not hooks.json) so ensureSettingsFile is a no-op
    // and the only writeJsonFile we observe comes from applyEnvToSettings.
    const envHookDef = (env: Record<string, string> | undefined) =>
      makeDef({
        hook: {
          settingsPath: '/home/.test/settings.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/test.sh',
          format: 'nested',
          ...(env ? { env } : {}),
        },
      });

    beforeEach(() => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
    });

    it('hook config without env → no settings write', async () => {
      vi.mocked(readJsonFile).mockResolvedValue(null);

      await strategy.deploy(envHookDef(undefined));

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    // NOTE: applyEnvToSettings does NOT itself expand $PILOT_DATA — that's
    // done upstream by AgentDefLoader.resolveVariables() at load time.
    // These tests pass already-resolved paths to mirror real input shape.
    const RESOLVED_PRELOAD = '--preload=/home/.loongsuite-pilot/hooks/intercept.mjs';

    it('first-time injection: value written as-is into a fresh env block', async () => {
      // No existing settings file
      vi.mocked(readJsonFile).mockResolvedValue(null);

      await strategy.deploy(envHookDef({
        BUN_OPTIONS: RESOLVED_PRELOAD,
      }));

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/settings.json',
        { env: { BUN_OPTIONS: RESOLVED_PRELOAD } },
      );
    });

    it('BUN_OPTIONS idempotency: existing value already contains our preload → skip write', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { BUN_OPTIONS: RESOLVED_PRELOAD },
      });

      await strategy.deploy(envHookDef({ BUN_OPTIONS: RESOLVED_PRELOAD }));

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('BUN_OPTIONS token-boundary match: superstring is NOT treated as already injected', async () => {
      // Existing token is our preload path with a `-debug` suffix — must not
      // false-positive as "already injected" (regression guard for substring
      // match bug; comment 3 in code review).
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { BUN_OPTIONS: '--preload=/home/.loongsuite-pilot/hooks/intercept.mjs-debug' },
      });

      await strategy.deploy(envHookDef({ BUN_OPTIONS: RESOLVED_PRELOAD }));

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/settings.json',
        {
          env: {
            BUN_OPTIONS:
              '--preload=/home/.loongsuite-pilot/hooks/intercept.mjs-debug ' + RESOLVED_PRELOAD,
          },
        },
      );
    });

    it('BUN_OPTIONS coexistence: append our preload alongside user\'s own', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { BUN_OPTIONS: '--preload=/user/own/script.js' },
      });

      await strategy.deploy(envHookDef({ BUN_OPTIONS: RESOLVED_PRELOAD }));

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/settings.json',
        {
          env: {
            BUN_OPTIONS: '--preload=/user/own/script.js ' + RESOLVED_PRELOAD,
          },
        },
      );
    });

    it('non-BUN_OPTIONS key overwrites existing value', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { OTHER_KEY: 'old_value' },
      });

      await strategy.deploy(envHookDef({ OTHER_KEY: 'new_value' }));

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/settings.json',
        { env: { OTHER_KEY: 'new_value' } },
      );
    });

    it('preserves unrelated env keys and other top-level settings', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { ANTHROPIC_AUTH_TOKEN: 'secret' },
        otherTopLevel: 'preserved',
      });

      await strategy.deploy(envHookDef({ BUN_OPTIONS: RESOLVED_PRELOAD }));

      expect(writeJsonFile).toHaveBeenCalledWith(
        '/home/.test/settings.json',
        {
          env: {
            ANTHROPIC_AUTH_TOKEN: 'secret',
            BUN_OPTIONS: RESOLVED_PRELOAD,
          },
          otherTopLevel: 'preserved',
        },
      );
    });

    it('same value re-deploy → no write (general idempotency)', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        env: { CUSTOM_KEY: 'same_value' },
      });

      await strategy.deploy(envHookDef({ CUSTOM_KEY: 'same_value' }));

      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('env merge failure must not block hook deploy (returns success)', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({});
      vi.mocked(writeJsonFile).mockRejectedValueOnce(new Error('disk full'));

      const result = await strategy.deploy(envHookDef({ BUN_OPTIONS: RESOLVED_PRELOAD }));

      expect(result.success).toBe(true);
      // Hook installation still attempted normally
      expect(mockHookManager.installHook).toHaveBeenCalled();
    });
  });

  describe('undeploy', () => {
    it('uninstalls all hooks', async () => {
      mockHookManager.uninstallHook.mockResolvedValue(true);

      const result = await strategy.undeploy(makeDef());
      expect(result).toBe(true);
      expect(mockHookManager.uninstallHook).toHaveBeenCalledTimes(2);
    });

    it('returns false if any uninstall fails', async () => {
      mockHookManager.uninstallHook
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      const result = await strategy.undeploy(makeDef());
      expect(result).toBe(false);
    });

    it('removes only exact Codex trust keys resolved before uninstall', async () => {
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: 'third-party' }] },
            { hooks: [{ type: 'command', command: '/opt/pilot/hooks/codex-hook.sh stop' }] },
          ],
        },
      });
      mockHookManager.uninstallHook.mockResolvedValue(true);
      const def = makeDef({
        id: 'codex',
        hook: {
          settingsPath: '/home/.codex/hooks.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/codex-hook.sh',
          format: 'nested',
          eventSubcommand: 'kebab-case',
          trustToml: {
            configPath: '/home/.codex/config.toml',
            trustAlgo: 'v1',
            marker: 'otel-codex-hook',
          },
        },
      });

      const result = await strategy.undeploy(def);

      expect(result).toBe(true);
      expect(removeTrustBlock).toHaveBeenCalledWith(
        '/home/.codex/config.toml',
        'otel-codex-hook',
        [`${path.resolve('/home/.codex/hooks.json')}:stop:1:0`],
      );
      expect(mockHookManager.uninstallHook).toHaveBeenCalledOnce();
    });
  });

  describe('kiro agent default-agent config', () => {
    const kiroDef = (overrides?: Partial<AgentDefinition>): AgentDefinition => makeDef({
      id: 'kiro-cli',
      hook: {
        settingsPath: '/home/.kiro/agents/pilot-kiro.json',
        events: ['userPromptSubmit', 'preToolUse', 'postToolUse', 'stop'],
        hookCommand: '/opt/pilot/hooks/kiro.sh',
        format: 'flat',
        matcher: '*',
        eventSubcommand: 'as-is',
        kiroAgent: { name: 'pilot-kiro', tools: ['read', 'write', 'shell'] },
        ...overrides,
      },
    });

    it('sets chat.defaultAgent=pilot-kiro in cli.json when missing', async () => {
      // pilot-kiro.json: empty; cli.json: no chat.defaultAgent
      vi.mocked(readJsonFile).mockResolvedValue({} as any);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(kiroDef());

      // writeJsonFile should be called with cli.json containing chat.defaultAgent
      const calls = vi.mocked(writeJsonFile).mock.calls;
      const cliCall = calls.find((c: any) => String(c[0]).includes(path.join('settings', 'cli.json')));
      expect(cliCall).toBeTruthy();
      expect((cliCall![1] as any)['chat.defaultAgent']).toBe('pilot-kiro');
    });

    it('does not override an existing chat.defaultAgent', async () => {
      // cli.json already has a different defaultAgent
      vi.mocked(readJsonFile).mockResolvedValue({ 'chat.defaultAgent': 'my-custom-agent' } as any);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(kiroDef());

      const cliCall = vi.mocked(writeJsonFile).mock.calls
        .find((c: any) => String(c[0]).includes(path.join('settings', 'cli.json')));
      // Should not write cli.json (defaultAgent already set, respected)
      expect(cliCall).toBeUndefined();
    });
  });

  // ─── ZCode lifecycle: hooks.enabled management (review fix #3) ───

  describe('zcode hooks.enabled lifecycle', () => {
    const zcodeDef = (script = '/opt/pilot/hooks/zcode-loongsuite-pilot-hook.sh'): AgentDefinition => makeDef({
      id: 'zcode',
      hook: {
        settingsPath: '/home/.zcode/cli/config.json',
        events: ['Stop'],
        hookCommand: script,
        format: 'nested',
        eventsRoot: 'events',
        requiresEnabledFlag: true,
        eventSubcommand: 'kebab-case',
      },
    });

    it.each([
      { raw: null, expected: { exists: false } },
      { raw: ' \n', expected: { exists: true, content: ' \n' } },
    ])('enables hooks before installing into a missing or empty config ($raw)', async ({ raw, expected }) => {
      if (raw === null) vi.mocked(fs.readFile).mockRejectedValueOnce({ code: 'ENOENT' });
      else vi.mocked(fs.readFile).mockResolvedValueOnce(raw);
      mockHookManager.installHook.mockResolvedValue(true);

      expect((await strategy.deploy(zcodeDef())).success).toBe(true);

      const [settingsPath, text, options] = vi.mocked(writeTextFileAtomic).mock.calls[0];
      expect(settingsPath).toBe('/home/.zcode/cli/config.json');
      expect(JSON.parse(text)).toEqual({ hooks: { enabled: true } });
      expect(options?.expected).toEqual(expected);
      expect(vi.mocked(writeTextFileAtomic).mock.invocationCallOrder[0])
        .toBeLessThan(mockHookManager.installHook.mock.invocationCallOrder[0]);
    });

    it('adds hooks.enabled=true while preserving existing user keys', async () => {
      const userConfig = { theme: 'dark', editor: { fontSize: 14 } };
      vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(userConfig));
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(zcodeDef());

      const writeCall = vi.mocked(writeTextFileAtomic).mock.calls
        .find(([settingsPath]) => settingsPath.includes('.zcode/cli/config.json'));
      expect(writeCall).toBeTruthy();
      const written = JSON.parse(writeCall![1]);
      expect(written.hooks.enabled).toBe(true);
      // Preserves existing user config — only the flag is added.
      expect(written.theme).toBe('dark');
      expect(written.editor.fontSize).toBe(14);
    });

    it('deploy re-enables hooks when the user previously set enabled=false', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce('{"hooks":{"enabled":false}}');
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(zcodeDef());

      const writeCall = vi.mocked(writeTextFileAtomic).mock.calls
        .find(([settingsPath]) => settingsPath.includes('.zcode/cli/config.json'));
      expect(writeCall).toBeTruthy();
      expect(JSON.parse(writeCall![1]).hooks.enabled).toBe(true);
    });

    it('deploy skips the write when hooks.enabled is already true', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce('{"hooks":{"enabled":true}}');
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.installHook.mockResolvedValue(true);

      await strategy.deploy(zcodeDef());

      expect(writeTextFileAtomic).not.toHaveBeenCalled();
    });

    it('refuses invalid settings before adding the hook', async () => {
      vi.mocked(fs.readFile).mockResolvedValueOnce('{"hooks":');
      expect((await strategy.deploy(zcodeDef())).error).toContain('refusing to overwrite invalid settings');
      expect(writeTextFileAtomic).not.toHaveBeenCalled();
      expect(mockHookManager.installHook).not.toHaveBeenCalled();
    });

    it('repairs an installed Stop hook whose config has hooks disabled', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      vi.mocked(readJsonFile).mockResolvedValueOnce({ hooks: { enabled: false } });
      expect(await strategy.needsDeploy(zcodeDef())).toBe(true);
      vi.mocked(readJsonFile).mockResolvedValueOnce({ hooks: { enabled: true } });
      expect(await strategy.needsDeploy(zcodeDef())).toBe(false);
    });

    it.each([
      {
        platform: 'darwin',
        script: '/opt/Pilot data/hooks/zcode-loongsuite-pilot-hook.sh',
        command: "'/opt/Pilot data/hooks/zcode-loongsuite-pilot-hook.sh' stop",
      },
      {
        platform: 'win32',
        script: 'C:\\Pilot data\\hooks\\zcode-loongsuite-pilot-hook.ps1',
        command: 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Pilot data\\hooks\\zcode-loongsuite-pilot-hook.ps1" stop',
      },
    ])('quotes the ZCode hook and removes its old bare command on $platform', async ({ platform, script, command }) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        vi.mocked(fs.readFile).mockResolvedValueOnce('{"hooks":{"enabled":true}}');
        mockHookManager.installHook.mockResolvedValue(true);
        expect((await strategy.deploy(zcodeDef(script))).success).toBe(true);
        expect(mockHookManager.installHook).toHaveBeenCalledWith(expect.objectContaining({
          hookCommand: command,
          replaceHookCommands: expect.arrayContaining([script + ' stop']),
        }));
      } finally {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it('undeploy does NOT disable hooks when user-managed entries remain', async () => {
      mockHookManager.uninstallHook.mockResolvedValue(true);
      // After Pilot's Stop hook is removed, a third-party hook survives.
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: {
          enabled: true,
          events: {
            PreToolUse: [{ command: '/usr/local/bin/user-own-hook.sh' }],
          },
        },
      } as any);

      const ok = await strategy.undeploy(zcodeDef());
      expect(ok).toBe(true);

      const writeCall = vi.mocked(writeJsonFile).mock.calls
        .find((c: any) => String(c[0]).includes('.zcode/cli/config.json'));
      expect(writeCall).toBeUndefined();
    });

    it('undeploy disables hooks only when no user-managed entries remain', async () => {
      mockHookManager.uninstallHook.mockResolvedValue(true);
      // Pilot's Stop was the last hook — after removal, hooks.events is empty.
      vi.mocked(readJsonFile).mockResolvedValue({
        hooks: { enabled: true, events: {} },
      } as any);

      const ok = await strategy.undeploy(zcodeDef());
      expect(ok).toBe(true);

      const writeCall = vi.mocked(writeJsonFile).mock.calls
        .find((c: any) => String(c[0]).includes('.zcode/cli/config.json'));
      expect(writeCall).toBeTruthy();
      expect((writeCall![1] as any).hooks.enabled).toBe(false);
    });
  });

  describe('Kiro Windows hook migration', () => {
    it.each(['Test', 'Test User'])(
      'repairs legacy and duplicate hooks through the Kiro deployment path: %s',
      async (user) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        try {
          const settingsPath = '/home/.kiro/agents/pilot-kiro.json';
          const script = `C:/Users/${user}/.loongsuite-pilot/hooks/kiro-cli-loongsuite-pilot-hook.ps1`;
          const current = `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" stop`;
          const legacy = user === 'Test' ? `powershell -NoProfile -ExecutionPolicy Bypass -File ${script} stop` : `${script} stop`;
          const thirdParty = { command: `${script} stop --third-party`, matcher: 'custom' };
          const def = makeDef({
            id: 'kiro-cli',
            hook: {
              settingsPath,
              events: ['stop'],
              hookCommand: script,
              format: 'flat',
              matcher: '*',
              eventSubcommand: 'as-is',
              kiroAgent: { name: 'pilot-kiro', tools: ['read', 'write', 'shell'] },
            },
          });
          let settings: Record<string, unknown> = {};
          vi.mocked(readJsonFile).mockImplementation(async (filePath) => filePath === settingsPath
            ? settings
            : { 'chat.defaultAgent': 'custom-agent' });
          vi.mocked(writeJsonFile).mockImplementation(async (filePath, value) => {
            if (filePath === settingsPath) settings = value as Record<string, unknown>;
          });
          const existingCommands = [[legacy], [current, legacy], [current, current]];
          for (const commands of existingCommands) {
            settings = { model: 'keep-me', hooks: { stop: [...commands.map(command => ({ command })), thirdParty] } };
            await expect(strategy.needsDeploy(def)).resolves.toBe(true);
            expect((await strategy.deploy(def)).success).toBe(true);
            expect(settings).toMatchObject({
              model: 'keep-me',
              hooks: { stop: [thirdParty, { command: current, matcher: '*' }] },
            });
            await expect(strategy.needsDeploy(def)).resolves.toBe(false);
            const once = JSON.stringify(settings);
            expect((await strategy.deploy(def)).success).toBe(true);
            expect(JSON.stringify(settings)).toBe(once);
          }
          expect(mockHookManager.installHook).not.toHaveBeenCalled();
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );
  });

  describe('interceptor hook definitions', () => {
    function qoderWithInterceptor() {
      return makeDef({
        id: 'qoder',
        hook: {
          settingsPath: '/home/.qoder/settings.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh',
          format: 'nested',
          matcher: '*',
          interceptor: {
            events: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'],
            hookCommand: '/opt/pilot/hooks/interceptor-hook.sh',
            matcher: '*',
            timeout: { UserPromptSubmit: 15, PreToolUse: 10, PostToolUse: 10 },
            insert: 'head',
            eventInsert: { PostToolUse: 'tail' },
          },
        },
      });
    }

    function enabledStrategy(): HookStrategy {
      return new HookStrategy(mockHookManager as unknown as HookManager, { deployInterceptorHooks: true });
    }

    it('installs collection hooks before reconciling interceptor positions', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      await enabledStrategy().deploy(qoderWithInterceptor());

      const commands = mockHookManager.installHook.mock.calls.map(([def]) => def.hookCommand);
      expect(commands).toEqual([
        '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh',
        '/opt/pilot/hooks/interceptor-hook.sh',
        '/opt/pilot/hooks/interceptor-hook.sh',
        '/opt/pilot/hooks/interceptor-hook.sh',
      ]);
      expect(mockHookManager.installHook.mock.calls[1][0]).toMatchObject({
        hookJsonPath: ['hooks', 'UserPromptSubmit'],
        timeout: 15,
        insert: 'head',
      });
      expect(mockHookManager.installHook.mock.calls[2][0]).toMatchObject({
        hookJsonPath: ['hooks', 'PreToolUse'],
        timeout: 10,
        insert: 'head',
      });
      expect(mockHookManager.installHook.mock.calls[3][0]).toMatchObject({
        hookJsonPath: ['hooks', 'PostToolUse'],
        timeout: 10,
        insert: 'tail',
      });
    });

    it('ignores interceptor position during passive recovery, retaining the missing-hook insertion position', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      const enabled = enabledStrategy();
      await enabled.needsDeploy(qoderWithInterceptor(), undefined, { preserveInterceptorOrder: true });
      expect(mockHookManager.isHookInstalled.mock.calls[0][0]).toMatchObject({ reconcilePosition: false, insert: 'head' });
      await enabled.deploy(qoderWithInterceptor(), { preserveInterceptorOrder: true });
      expect(mockHookManager.installHook.mock.calls[3][0]).toMatchObject({
        hookJsonPath: ['hooks', 'PostToolUse'], reconcilePosition: false, insert: 'tail',
      });
    });

    it.each(['qoder', 'qoder-cn', 'qwen-work-cn', 'workbuddy'])('ships stage-specific interceptor placement for %s', async id => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      const shipped = JSON.parse(readFileSync(`agents.d/${id}.json`, 'utf8'));
      const def = makeDef(shipped);
      def.hook!.settingsPath = `/home/.${id}/settings.json`;
      await enabledStrategy().deploy(def);
      const interceptorCalls = mockHookManager.installHook.mock.calls.slice(-3);
      expect(interceptorCalls.map(([hook]) => [hook.hookJsonPath.at(-1), hook.insert])).toEqual([
        ['UserPromptSubmit', 'head'], ['PreToolUse', 'head'], ['PostToolUse', 'tail'],
      ]);
    });

    it('installs QwenWorkCN interceptor command hooks independently of collection Stop', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      await enabledStrategy().deploy(makeDef({
        id: 'qwen-work-cn',
        hook: {
          settingsPath: '/home/.qwenworkcn/settings.json',
          events: ['Stop'],
          hookCommand: '/opt/pilot/hooks/qwenworkcn-loongsuite-pilot-hook.sh',
          format: 'nested',
          matcher: '*',
          interceptor: {
            events: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'],
            hookCommand: '/opt/pilot/hooks/interceptor-qwenworkcn-hook.sh',
            matcher: '*',
            timeout: { UserPromptSubmit: 15, PreToolUse: 10, PostToolUse: 10 },
            insert: 'head',
          },
        },
      }));

      const commands = mockHookManager.installHook.mock.calls.map(([def]) => def.hookCommand);
      expect(commands).toEqual([
        '/opt/pilot/hooks/qwenworkcn-loongsuite-pilot-hook.sh',
        '/opt/pilot/hooks/interceptor-qwenworkcn-hook.sh',
        '/opt/pilot/hooks/interceptor-qwenworkcn-hook.sh',
        '/opt/pilot/hooks/interceptor-qwenworkcn-hook.sh',
      ]);
      expect(mockHookManager.installHook.mock.calls[1][0]).toMatchObject({
        agentId: 'qwen-work-cn',
        hookJsonPath: ['hooks', 'UserPromptSubmit'],
        insert: 'head',
        useNestedFormat: true,
      });
    });

    it('installs the shipped QwenWorkCN prompt registration with interception disabled', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      const shipped = JSON.parse(readFileSync('agents.d/qwen-work-cn.json', 'utf8'));
      const def = makeDef(shipped);
      def.hook!.settingsPath = '/home/.qwenworkcn/settings.json';
      def.hook!.hookCommand = '/opt/pilot/hooks/qwenworkcn-loongsuite-pilot-hook.sh';

      const result = await strategy.deploy(def);
      expect(result.success).toBe(true);
      expect(mockHookManager.installHook.mock.calls.map(([hook]) => ({
        event: hook.hookJsonPath[1], command: hook.hookCommand,
      }))).toEqual([
        { event: 'Stop', command: def.hook!.hookCommand },
        { event: 'UserPromptSubmit', command: def.hook!.hookCommand },
      ]);
      mockHookManager.isHookInstalled.mockImplementation(async hook => hook.hookJsonPath[1] !== 'UserPromptSubmit');
      await expect(strategy.needsDeploy(def)).resolves.toBe(true);
    });

    it('needs deploy when the interceptor hook is missing or not at head', async () => {
      mockHookManager.isHookInstalled
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      await expect(enabledStrategy().needsDeploy(qoderWithInterceptor())).resolves.toBe(true);
    });

    it('does not install interceptor hooks when interception is off', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);
      mockHookManager.uninstallHook.mockResolvedValue(true);

      const result = await strategy.deploy(qoderWithInterceptor());

      expect(result.success).toBe(true);
      expect(mockHookManager.installHook.mock.calls.map(([def]) => def.hookCommand)).toEqual([
        '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh',
      ]);
      expect(mockHookManager.installHook.mock.calls.some(([def]) => def.hookJsonPath[1] !== 'Stop')).toBe(false);
      expect(mockHookManager.uninstallHook).not.toHaveBeenCalled();
    });

    it('uninstalls installed interceptor hooks and leaves the collection hook', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.isHookPresent.mockResolvedValue(true);
      mockHookManager.installHook.mockResolvedValue(true);
      mockHookManager.uninstallHook.mockResolvedValue(true);

      const result = await strategy.deploy(qoderWithInterceptor());

      expect(result.success).toBe(true);
      expect(mockHookManager.uninstallHook.mock.calls.map(([def]) => def.hookJsonPath[1])).toEqual([
        'UserPromptSubmit',
        'PreToolUse',
        'PostToolUse',
      ]);
      expect(mockHookManager.uninstallHook.mock.calls.every(
        ([def]) => def.hookCommand === '/opt/pilot/hooks/interceptor-hook.sh',
      )).toBe(true);
      expect(mockHookManager.installHook).not.toHaveBeenCalled();
    });

    it('needs deploy when an interceptor command is present and interception is off', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(true);
      mockHookManager.isHookPresent.mockImplementation(async (def: { hookCommand: string }) =>
        def.hookCommand === '/opt/pilot/hooks/interceptor-hook.sh');

      await expect(strategy.needsDeploy(qoderWithInterceptor())).resolves.toBe(true);
    });

    it('does not need deploy when interceptor hooks are absent and the collection hook is installed', async () => {
      mockHookManager.isHookInstalled.mockImplementation(async (def: { hookCommand: string }) =>
        def.hookCommand === '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh');

      await expect(strategy.needsDeploy(qoderWithInterceptor())).resolves.toBe(false);
    });

    it('still installs the collection hook when uninstalling an interceptor hook fails', async () => {
      mockHookManager.isHookInstalled.mockResolvedValue(false);
      mockHookManager.isHookPresent.mockResolvedValue(true);
      mockHookManager.uninstallHook.mockResolvedValue(false);
      mockHookManager.installHook.mockResolvedValue(true);

      const result = await strategy.deploy(qoderWithInterceptor());

      expect(result.success).toBe(true);
      expect(mockHookManager.uninstallHook).toHaveBeenCalledTimes(3);
      expect(mockHookManager.installHook.mock.calls.map(([def]) => def.hookCommand)).toEqual([
        '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh',
      ]);
    });

    it('undeploys interceptor hooks even when interception is off', async () => {
      mockHookManager.uninstallHook.mockResolvedValue(true);

      const result = await strategy.undeploy(qoderWithInterceptor());

      expect(result).toBe(true);
      expect(mockHookManager.uninstallHook.mock.calls.map(([def]) => def.hookJsonPath[1])).toEqual([
        'UserPromptSubmit',
        'PreToolUse',
        'PostToolUse',
        'Stop',
      ]);
    });
  });
});
