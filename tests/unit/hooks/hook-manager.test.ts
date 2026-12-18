import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { HookManager, type HookDefinition } from '../../../src/hooks/hook-manager.js';
import { HookStrategy } from '../../../src/deployment/hook-strategy.js';
import type { AgentDefinition } from '../../../src/types/index.js';

const agentsDir = new URL('../../../agents.d/', import.meta.url);
const windowsHookAgents = readdirSync(agentsDir).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(new URL(name, agentsDir), 'utf8')) as AgentDefinition)
  .filter(def => def.deployMode === 'hook' && def.hook?.hookCommand.includes('.sh')
    && (!def.platforms || def.platforms.includes('win32')));

describe('HookManager', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-manager-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('Windows declarative hook paths and migration', () => {
    const variants = ['Test', 'a b-broken', '张三 空格', "O'Brien"];
    const cases = windowsHookAgents.flatMap(def => variants.map(user => ({ def, user })));

    it.each(cases)('$def.id / $user: migrates collection and interceptor commands without removing third-party hooks', async ({ def, user }) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        const dataDir = `C:/Users/${user}/.loongsuite-pilot`;
        const resolve = (cmd: string) => cmd.replaceAll('$PILOT_DATA', dataDir).replace(/\.sh(?=\s|$)/g, '.ps1');
        const resolved = {
          ...def,
          hook: {
            ...def.hook!,
            settingsPath: path.join(tmpDir, 'settings.json'),
            hookCommand: resolve(def.hook!.hookCommand),
            ...(def.hook!.interceptor ? {
              interceptor: { ...def.hook!.interceptor, hookCommand: resolve(def.hook!.interceptor.hookCommand) },
            } : {}),
          },
        };
        const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
        const strategy = new HookStrategy(manager) as unknown as {
          buildHookDefinitions(def: AgentDefinition): HookDefinition[];
          buildInterceptorDefinitions(def: AgentDefinition): HookDefinition[];
        };
        const definitions = [
          ...strategy.buildHookDefinitions(resolved),
          ...strategy.buildInterceptorDefinitions(resolved),
        ];
        expect(definitions.length).toBeGreaterThan(0);
        for (const [index, hook] of definitions.entries()) {
          // Isolate each event so collection and interception do not affect each other.
          hook.settingsPath = path.join(tmpDir, `settings-${index}.json`);
          const commands = hook.replaceHookCommands ?? [];
          expect(commands.length).toBeGreaterThan(0);
          expect(hook.hookCommand).toContain(`-File "${dataDir}/hooks/`);
          const raw = hook.hookCommand.replace(/^powershell(?:\.exe)? .*?-File "([^"]+)"/, '$1');
          expect(commands).toContain(raw);
          // Old commands used an unquoted -File path, or a bare .ps1 for spaced paths.
          if (user === 'Test') {
            expect(commands).toContain(`powershell -NoProfile -ExecutionPolicy Bypass -File ${raw}`);
          }
          const thirdParty = { type: 'command', command: `${raw} --third-party`, shell: 'custom', timeout: 23 };
          const oldHandlers = commands.map(command => ({ type: 'command', command }));
          const entries = hook.useNestedFormat
            ? [{ matcher: hook.matcher, hooks: [...oldHandlers, thirdParty] }]
            : [...oldHandlers, thirdParty];
          const event = hook.hookJsonPath.at(-1)!;
          const { eventsRoot } = resolved.hook;
          const events = { [event]: entries };
          const initial = JSON.stringify({ model: 'keep-me', hooks: eventsRoot ? { [eventsRoot]: events } : events });
          const readEvent = (settings: any) => (eventsRoot ? settings.hooks[eventsRoot] : settings.hooks)[event];
          await fs.writeFile(hook.settingsPath, hook.settingsSyntax === 'jsonc' ? `// Preserve this comment\n${initial}` : initial);
          expect(await manager.isHookInstalled(hook)).toBe(false);
          expect(await manager.installHook(hook)).toBe(true);
          expect(await manager.isHookInstalled(hook)).toBe(true);
          const once = await fs.readFile(hook.settingsPath, 'utf8');
          expect(await manager.installHook(hook)).toBe(true);
          expect(await fs.readFile(hook.settingsPath, 'utf8')).toBe(once);
          const installed = parseJsonc(once);
          const handlers = readEvent(installed).flatMap((entry: any) => entry.hooks ?? [entry]);
          expect(handlers).toContainEqual(thirdParty);
          expect(handlers.filter((entry: any) => entry.command === hook.hookCommand)).toHaveLength(1);
          expect(handlers.some((entry: any) => commands.includes(entry.command))).toBe(false);
          expect(installed.model).toBe('keep-me');
          if (hook.settingsSyntax === 'jsonc') expect(once).toContain('// Preserve this comment');
          expect(await manager.uninstallHook(hook)).toBe(true);
          const remaining = readEvent(parseJsonc(await fs.readFile(hook.settingsPath, 'utf8'))) ?? [];
          expect(remaining.flatMap((entry: any) => entry.hooks ?? [entry])).toEqual([thirdParty]);
        }
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    }, process.platform === 'win32' ? 60_000 : undefined);
  });

  it.each(['test-hook-agent', 'codex'].flatMap(id => [
    '. C:/hooks/probe.ps1',
    '  & C:/hooks/probe.ps1',
    '  C:/Users/a b/hooks/probe.ps1',
  ].map(command => ({ id, command }))))('cleans previous wrapping across collection, interception and retired events: $id / $command', async ({ id, command }) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const settingsPath = path.join(tmpDir, 'settings.json');
      const def: AgentDefinition = {
        id, displayName: id, deployMode: 'hook', detection: { paths: [], commands: [] },
        hook: {
          settingsPath, events: ['Stop'], retiredEvents: ['OldEvent'], hookCommand: command,
          format: 'nested', eventSubcommand: 'kebab-case', winShell: 'powershell',
          interceptor: { events: ['PreToolUse'], hookCommand: command },
        },
      };
      const prefix = id === 'codex' ? 'powershell.exe -NoProfile -NonInteractive' : 'powershell -NoProfile';
      const previous = `${prefix} -ExecutionPolicy Bypass -File "${command}"`;
      const events = { Stop: 'stop', PreToolUse: 'pre-tool-use', OldEvent: 'old-event' };
      const thirdParty = { type: 'command', command: `${previous} --third-party`, shell: 'custom' };
      await fs.writeFile(settingsPath, JSON.stringify({ hooks: Object.fromEntries(Object.entries(events).map(([event, subcommand]) => [event, [
        { hooks: [{ type: 'command', command: `${previous} ${subcommand}` }, thirdParty] },
      ]])) }));
      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      const strategy = new HookStrategy(manager, { deployInterceptorHooks: true });
      expect(await strategy.needsDeploy(def)).toBe(true);
      expect((await strategy.deploy(def)).success).toBe(true);
      expect(await strategy.needsDeploy(def)).toBe(false);
      const once = await fs.readFile(settingsPath, 'utf8');
      const installed = JSON.parse(once);
      const current = command.trimStart().startsWith('C:')
        ? `${prefix} -ExecutionPolicy Bypass -File "${command.trimStart()}"` : command;
      for (const [event, subcommand] of Object.entries(events)) {
        const handlers = (installed.hooks[event] ?? []).flatMap((entry: any) => entry.hooks ?? [entry]);
        expect(handlers).toContainEqual(thirdParty);
        expect(handlers.some((entry: any) => entry.command === `${previous} ${subcommand}`)).toBe(false);
        expect(handlers.filter((entry: any) => entry.command === `${current} ${subcommand}`)).toHaveLength(event === 'OldEvent' ? 0 : 1);
      }
      expect((await strategy.deploy(def)).success).toBe(true);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(once);
      expect(await strategy.undeploy(def)).toBe(true);
      const remaining = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      for (const event of Object.keys(events)) {
        expect((remaining.hooks[event] ?? []).flatMap((entry: any) => entry.hooks ?? [entry])).toEqual([thirdParty]);
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  }, process.platform === 'win32' ? 60_000 : undefined);

  it.runIf(process.platform === 'win32')('executes preserved expressions and spaced script paths with stdin on native Windows', async () => {
    const scriptDir = path.join(tmpDir, 'cmd.exe -User');
    await fs.mkdir(scriptDir);
    const script = path.join(scriptDir, 'probe.ps1').replaceAll('\\', '/');
    await fs.writeFile(script, '$stdin = [Console]::In.ReadToEnd(); Write-Output "WIN781:$($args[0]):$stdin"');
    const powershell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').replaceAll('\\', '/');
    const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
    const strategy = new HookStrategy(manager) as unknown as { buildHookDefinitions(def: AgentDefinition): HookDefinition[] };
    for (const command of [script, `. "${script}"`, `  & "${script}"`, `${powershell} -NoProfile -File "${script}"`, `${powershell} -NoProfile .\\probe.ps1`]) {
      const [hook] = strategy.buildHookDefinitions({
        id: 'test-hook-agent', displayName: 'test', deployMode: 'hook', detection: { paths: [], commands: [] },
        hook: { settingsPath: path.join(tmpDir, 'settings.json'), events: ['Stop'], hookCommand: command, format: 'nested', eventSubcommand: 'kebab-case' },
      });
      const result = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', hook.hookCommand], {
        cwd: scriptDir, input: 'payload', encoding: 'utf8', timeout: 15_000, windowsHide: true,
      });
      expect(result.error, command).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim(), command).toBe('WIN781:stop:payload');
    }
  }, 60_000);

  it.each(['Test', 'Test User', '张三 空格', "O'Brien"])(
    'migrates and uninstalls Kiro hooks through its dedicated deployment path: %s',
    async (user) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        const shipped = windowsHookAgents.find(def => def.id === 'kiro-cli')!;
        const script = `C:/Users/${user}/.loongsuite-pilot/hooks/kiro-cli-loongsuite-pilot-hook.ps1`;
        const settingsPath = path.join(tmpDir, 'agents', 'pilot-kiro.json');
        const cliPath = path.join(tmpDir, 'settings', 'cli.json');
        const def: AgentDefinition = {
          ...shipped,
          hook: { ...shipped.hook!, settingsPath, hookCommand: script },
        };
        const hooks = Object.fromEntries(def.hook!.events.map(event => {
          const legacy = user.includes(' ')
            ? `${script} ${event}`
            : `powershell -NoProfile -ExecutionPolicy Bypass -File ${script} ${event}`;
          const current = `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" ${event}`;
          return [event, [
            { command: legacy },
            { command: current },
            { command: current },
            { command: `${script} ${event} --third-party`, matcher: 'custom' },
          ]];
        }));
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        await fs.mkdir(path.dirname(cliPath), { recursive: true });
        await fs.writeFile(settingsPath, JSON.stringify({ model: 'keep-me', hooks }));
        await fs.writeFile(cliPath, JSON.stringify({ 'chat.defaultAgent': 'custom-agent' }));
        const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
        const strategy = new HookStrategy(manager);
        expect(await strategy.needsDeploy(def)).toBe(true);
        expect((await strategy.deploy(def)).success).toBe(true);
        expect(await strategy.needsDeploy(def)).toBe(false);
        const once = await fs.readFile(settingsPath, 'utf8');
        const installed = JSON.parse(once);
        expect(installed.model).toBe('keep-me');
        expect(installed.name).toBe('pilot-kiro');
        expect(installed.tools).toEqual(shipped.hook!.kiroAgent!.tools);
        for (const event of def.hook!.events) {
          expect(installed.hooks[event]).toEqual([
            { command: `${script} ${event} --third-party`, matcher: 'custom' },
            { command: `powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" ${event}`, matcher: '*' },
          ]);
        }
        expect((await strategy.deploy(def)).success).toBe(true);
        expect(await fs.readFile(settingsPath, 'utf8')).toBe(once);
        expect(JSON.parse(await fs.readFile(cliPath, 'utf8'))).toEqual({ 'chat.defaultAgent': 'custom-agent' });
        expect(await strategy.undeploy(def)).toBe(true);
        const remaining = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
        for (const event of def.hook!.events) {
          expect(remaining.hooks[event]).toEqual([
            { command: `${script} ${event} --third-party`, matcher: 'custom' },
          ]);
        }
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    },
  );

  it('builds Qoder Work hooks with the dedicated entrypoint', () => {
    const [def] = HookManager.buildQoderWorkHooks('/opt/loongsuite-pilot');

    expect(def.hookCommand).toBe(process.platform === 'win32'
      ? 'powershell -NoProfile -ExecutionPolicy Bypass -File "/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.ps1"'
      : '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh');
    expect(def.replaceHookCommands).toEqual(process.platform === 'win32' ? [
      'powershell -NoProfile -ExecutionPolicy Bypass -File "/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.ps1" qoder-work',
      '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh',
      '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.ps1',
      '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
      '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.ps1 qoder-work',
    ] : [
      '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
    ]);
    expect(def.agentId).toBe('qoder-work');
    expect(def.useNestedFormat).toBe(true);
  });

  it('builds QwenWorkCN hooks with an independent entrypoint', () => {
    const [def, promptDef] = HookManager.buildQwenWorkCNHooks('/opt/loongsuite-pilot');

    expect(def.agentId).toBe('qwen-work-cn');
    expect(def.settingsPath).toContain(path.join('.qwenworkcn', 'settings.json'));
    expect(def.hookJsonPath).toEqual(['hooks', 'Stop']);
    expect(def.hookCommand).toContain('qwenworkcn-loongsuite-pilot-hook');
    expect(def.hookCommand).not.toContain('qoderwork');
    expect(def.useNestedFormat).toBe(true);
    expect(promptDef).toEqual({ ...def, hookJsonPath: ['hooks', 'UserPromptSubmit'] });
  });

  it('repairs QwenWorkCN prompt registration idempotently and preserves third-party hooks on uninstall', async () => {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const thirdParty = { matcher: '*', hooks: [{ type: 'command', command: '/other/prompt-hook' }] };
    const defs = HookManager.buildQwenWorkCNHooks('/opt/loongsuite-pilot')
      .map(def => ({ ...def, settingsPath }));
    const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { UserPromptSubmit: [thirdParty] } }));
    for (const def of defs) {
      await manager.installHook(def);
      await manager.installHook(def);
      expect(await manager.isHookInstalled(def)).toBe(true);
    }
    const installed = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    expect(installed.hooks.Stop).toHaveLength(1);
    expect(installed.hooks.UserPromptSubmit).toHaveLength(2);
    await manager.uninstallHook(defs[1]);
    expect(await manager.isHookInstalled(defs[1])).toBe(false);
    await manager.installHook(defs[1]);
    for (const def of defs) await manager.uninstallHook(def);
    const restored = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    expect(restored.hooks.UserPromptSubmit).toEqual([thirdParty]);
    expect(restored.hooks.Stop ?? []).toEqual([]);
  });

  it('replaces the legacy Qoder Work hook command during install', async () => {
    const settingsPath = path.join(tmpDir, '.qoderwork', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: {
        Stop: [
          {
            matcher: '*',
            hooks: [
              {
                command: '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
                type: 'command',
              },
            ],
          },
        ],
      },
    }, null, 2));

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.installHook({
      agentId: 'qoder-work',
      settingsPath,
      hookJsonPath: ['hooks', 'Stop'],
      hookCommand: '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh',
      replaceHookCommands: [
        '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
      ],
      matcher: '*',
      useNestedFormat: true,
    });

    expect(ok).toBe(true);
    const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
    expect(JSON.stringify(settings)).not.toContain('qoder-loongsuite-pilot-hook.sh qoder-work');
    expect(settings.hooks.Stop).toEqual([
      {
        matcher: '*',
        hooks: [
          {
            command: '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh',
            type: 'command',
          },
        ],
      },
    ]);
  });

  it('treats hooks with replacement commands as not fully installed', async () => {
    const settingsPath = path.join(tmpDir, '.qoderwork', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: {
        Stop: [
          {
            matcher: '*',
            hooks: [
              {
                command: '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh',
                type: 'command',
              },
            ],
          },
          {
            matcher: '*',
            hooks: [
              {
                command: '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
                type: 'command',
              },
            ],
          },
        ],
      },
    }, null, 2));

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    await expect(manager.isHookInstalled({
      agentId: 'qoder-work',
      settingsPath,
      hookJsonPath: ['hooks', 'Stop'],
      hookCommand: '/opt/loongsuite-pilot/hooks/qoderwork-loongsuite-pilot-hook.sh',
      replaceHookCommands: [
        '/opt/loongsuite-pilot/hooks/qoder-loongsuite-pilot-hook.sh qoder-work',
      ],
      matcher: '*',
      useNestedFormat: true,
    })).resolves.toBe(false);
  });

  it.each(['', '  \n'])(
    'initializes an existing blank strict-JSON settings file',
    async (original) => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, original, 'utf-8');

      const manager = new HookManager(
        path.join(tmpDir, 'hooks'),
        path.join(tmpDir, 'logs'),
      );
      const ok = await manager.installHook({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: '/opt/qoder-loongsuite-pilot-hook.sh',
        matcher: '*',
        useNestedFormat: true,
      });

      expect(ok).toBe(true);
      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
      expect(settings.hooks.Stop[0].hooks[0].command).toBe(
        '/opt/qoder-loongsuite-pilot-hook.sh',
      );
    },
  );

  it('removes replacement commands during uninstall', async () => {
    const settingsPath = path.join(tmpDir, '.codex', 'hooks.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                command: 'otel-codex-hook pre-tool-use',
                type: 'command',
              },
            ],
          },
          {
            matcher: '*',
            hooks: [
              {
                command: '/opt/loongsuite-pilot/hooks/codex-loongsuite-pilot-hook.sh pre-tool-use',
                type: 'command',
              },
            ],
          },
        ],
      },
    }, null, 2));

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.uninstallHook({
      agentId: 'codex',
      settingsPath,
      hookJsonPath: ['hooks', 'PreToolUse'],
      hookCommand: '/opt/loongsuite-pilot/hooks/codex-loongsuite-pilot-hook.sh pre-tool-use',
      replaceHookCommands: ['otel-codex-hook pre-tool-use'],
      matcher: '*',
      useNestedFormat: true,
    });

    expect(ok).toBe(true);
    const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
    expect(settings.hooks.PreToolUse).toBeUndefined();
  });

  it('installs a Qwen hook without removing JSONC comments or user settings', async () => {
    const settingsPath = path.join(tmpDir, '.qwen', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    const original = `{
  // Keep the user's selected model.
  "model": "qwen-max",
  "mcpServers": {
    "work": {
      "command": "node"
    }
  },
  "permissions": {
    // This comment must survive hook installation.
    "allow": ["read"]
  },
  "hooks": {
    "Stop": [
      // Keep a third-party hook and its comment.
      {
        "matcher": "*",
        "hooks": [
          {
            "command": "/opt/other-hook.sh",
            "type": "command"
          }
        ]
      }
    ]
  }
}
`;
    await fs.writeFile(settingsPath, original, 'utf-8');

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.installHook({
      agentId: 'qwen-code-cli',
      settingsPath,
      settingsSyntax: 'jsonc',
      hookJsonPath: ['hooks', 'Stop'],
      hookCommand: '/opt/qwen-loongsuite-pilot-hook.sh stop',
      matcher: '*',
      useNestedFormat: true,
    });

    expect(ok).toBe(true);
    const updated = await fs.readFile(settingsPath, 'utf-8');
    expect(updated).toContain("// Keep the user's selected model.");
    expect(updated).toContain('// This comment must survive hook installation.');
    expect(updated).toContain('// Keep a third-party hook and its comment.');
    expect(updated).toContain('/opt/qwen-loongsuite-pilot-hook.sh stop');

    const errors: ParseError[] = [];
    const parsed = parseJsonc(updated, errors, { allowTrailingComma: true });
    expect(errors).toEqual([]);
    expect(parsed.model).toBe('qwen-max');
    expect(parsed.mcpServers.work.command).toBe('node');
    expect(parsed.permissions.allow).toEqual(['read']);
    expect(parsed.hooks.Stop).toHaveLength(2);
    await expect(
      fs.readFile(`${settingsPath}.loongsuite-pilot.bak`, 'utf-8'),
    ).resolves.toBe(original);
  });

  it.each(['', '  \n'])(
    'initializes an existing blank JSONC settings file without losing write guards',
    async (original) => {
      const settingsPath = path.join(tmpDir, '.qwen', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, original, 'utf-8');

      const manager = new HookManager(
        path.join(tmpDir, 'hooks'),
        path.join(tmpDir, 'logs'),
      );
      const ok = await manager.installHook({
        agentId: 'qwen-code-cli',
        settingsPath,
        settingsSyntax: 'jsonc',
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: '/opt/qwen-loongsuite-pilot-hook.sh stop',
        matcher: '*',
        useNestedFormat: true,
      });

      expect(ok).toBe(true);
      const updated = await fs.readFile(settingsPath, 'utf-8');
      const errors: ParseError[] = [];
      const parsed = parseJsonc(updated, errors, { allowTrailingComma: true });
      expect(errors).toEqual([]);
      expect(parsed.hooks.Stop[0].hooks[0].command).toBe(
        '/opt/qwen-loongsuite-pilot-hook.sh stop',
      );
      await expect(
        fs.readFile(`${settingsPath}.loongsuite-pilot.bak`, 'utf-8'),
      ).resolves.toBe(original);
    },
  );

  it('uninstalls a Qwen hook with path-level JSONC edits', async () => {
    const settingsPath = path.join(tmpDir, '.qwen', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    const pilotCommand = '/opt/qwen-loongsuite-pilot-hook.sh stop';
    await fs.writeFile(settingsPath, `{
  // Keep the model comment.
  "model": "qwen-max",
  "hooks": {
    "Stop": [
      // Keep this third-party hook comment.
      {
        "matcher": "*",
        "hooks": [{ "command": "/opt/other-hook.sh", "type": "command" }]
      },
      {
        "matcher": "*",
        "hooks": [{ "command": "${pilotCommand}", "type": "command" }]
      }
    ]
  }
}
`, 'utf-8');

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.uninstallHook({
      agentId: 'qwen-code-cli',
      settingsPath,
      settingsSyntax: 'jsonc',
      hookJsonPath: ['hooks', 'Stop'],
      hookCommand: pilotCommand,
      matcher: '*',
      useNestedFormat: true,
    });

    expect(ok).toBe(true);
    const updated = await fs.readFile(settingsPath, 'utf-8');
    expect(updated).toContain('// Keep the model comment.');
    expect(updated).toContain('// Keep this third-party hook comment.');
    expect(updated).toContain('/opt/other-hook.sh');
    expect(updated).not.toContain(pilotCommand);
  });

  it('does not overwrite an existing invalid JSONC settings file', async () => {
    const settingsPath = path.join(tmpDir, '.qwen', 'settings.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    const invalid = `{
  // The file exists but is incomplete.
  "model": "qwen-max",
`;
    await fs.writeFile(settingsPath, invalid, 'utf-8');

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.installHook({
      agentId: 'qwen-code-cli',
      settingsPath,
      settingsSyntax: 'jsonc',
      hookJsonPath: ['hooks', 'Stop'],
      hookCommand: '/opt/qwen-loongsuite-pilot-hook.sh stop',
      useNestedFormat: true,
    });

    expect(ok).toBe(false);
    await expect(fs.readFile(settingsPath, 'utf-8')).resolves.toBe(invalid);
    await expect(fs.stat(`${settingsPath}.loongsuite-pilot.bak`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('does not treat strict JSON parse failures as empty settings', async () => {
    const settingsPath = path.join(tmpDir, '.cursor', 'hooks.json');
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    const invalid = '{ "version": 1, "hooks": ';
    await fs.writeFile(settingsPath, invalid, 'utf-8');

    const manager = new HookManager(
      path.join(tmpDir, 'hooks'),
      path.join(tmpDir, 'logs'),
    );
    const ok = await manager.installHook({
      agentId: 'cursor',
      settingsPath,
      hookJsonPath: ['hooks', 'stop'],
      hookCommand: '/opt/cursor-loongsuite-pilot-hook.sh',
    });

    expect(ok).toBe(false);
    await expect(fs.readFile(settingsPath, 'utf-8')).resolves.toBe(invalid);
  });

  describe('winShell upgrade (nested `shell` field)', () => {
    const HOOK_CMD = 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\qoder-loongsuite-pilot-hook.ps1" qoder';

    async function writeStaleEntry(settingsPath: string): Promise<void> {
      // An entry as written by an older pilot that predates winShell: no `shell`.
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, JSON.stringify({
        hooks: {
          Stop: [
            {
              matcher: '*',
              hooks: [{ command: HOOK_CMD, type: 'command' }],
            },
          ],
        },
      }, null, 2));
    }

    it('treats a shell-less entry as not installed when winShell is required', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await writeStaleEntry(settingsPath);

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      await expect(manager.isHookInstalled({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: HOOK_CMD,
        matcher: '*',
        useNestedFormat: true,
        shell: 'powershell',
      })).resolves.toBe(false);
    });

    it('repairs a shell-less entry on (re)install without duplicating it', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await writeStaleEntry(settingsPath);

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      const ok = await manager.installHook({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: HOOK_CMD,
        matcher: '*',
        useNestedFormat: true,
        shell: 'powershell',
      });

      expect(ok).toBe(true);
      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
      expect(settings.hooks.Stop).toEqual([
        {
          matcher: '*',
          hooks: [{ command: HOOK_CMD, type: 'command', shell: 'powershell' }],
        },
      ]);
      // Once repaired, it reads back as fully installed.
      await expect(manager.isHookInstalled({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: HOOK_CMD,
        matcher: '*',
        useNestedFormat: true,
        shell: 'powershell',
      })).resolves.toBe(true);
    });

    it('ignores the shell dimension when winShell is not declared', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await writeStaleEntry(settingsPath);

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      await expect(manager.isHookInstalled({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'Stop'],
        hookCommand: HOOK_CMD,
        matcher: '*',
        useNestedFormat: true,
      })).resolves.toBe(true);
    });
  });

  describe('interceptor hook install', () => {
    const COLLECT = '/opt/pilot/hooks/qoder-loongsuite-pilot-hook.sh';
    const INTERCEPT = '/opt/pilot/hooks/interceptor-hook.sh';

    it('inserts the interceptor hook at the head and persists timeout', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: '*',
              hooks: [{ command: COLLECT, type: 'command' }],
            },
          ],
        },
      }, null, 2));

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      await manager.installHook({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'UserPromptSubmit'],
        hookCommand: INTERCEPT,
        matcher: '*',
        useNestedFormat: true,
        timeout: 15,
        insert: 'head',
      });

      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
      expect(settings.hooks.UserPromptSubmit[0].hooks[0]).toEqual({
        command: INTERCEPT,
        type: 'command',
        timeout: 15,
      });
      expect(settings.hooks.UserPromptSubmit[1].hooks[0].command).toBe(COLLECT);
    });

    it('moves an existing interceptor hook back to the head and repairs timeout', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ command: COLLECT, type: 'command' }],
            },
            {
              matcher: '*',
              hooks: [{ command: INTERCEPT, type: 'command', timeout: 3 }],
            },
          ],
        },
      }, null, 2));

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      const def = {
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'PreToolUse'],
        hookCommand: INTERCEPT,
        matcher: '*',
        useNestedFormat: true,
        timeout: 10,
        insert: 'head' as const,
      };
      expect(await manager.isHookInstalled(def)).toBe(false);
      expect(await manager.installHook(def)).toBe(true);
      expect(await manager.isHookInstalled(def)).toBe(true);

      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
      expect(settings.hooks.PreToolUse[0].hooks[0]).toEqual({
        command: INTERCEPT,
        type: 'command',
        timeout: 10,
      });
      expect(settings.hooks.PreToolUse[1].hooks[0].command).toBe(COLLECT);
    });

    it('repairs timeout while moving an existing JSONC interceptor hook to the head', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `{
  // Keep this comment.
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [{ "command": "${COLLECT}", "type": "command" }]
      },
      {
        "matcher": "*",
        "hooks": [{ "command": "${INTERCEPT}", "type": "command", "timeout": 3 }]
      }
    ]
  }
}
`;
      await fs.writeFile(settingsPath, original, 'utf-8');

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      const ok = await manager.installHook({
        agentId: 'qoder',
        settingsPath,
        settingsSyntax: 'jsonc',
        hookJsonPath: ['hooks', 'PreToolUse'],
        hookCommand: INTERCEPT,
        matcher: '*',
        useNestedFormat: true,
        timeout: 10,
        insert: 'head',
      });

      expect(ok).toBe(true);
      const updated = await fs.readFile(settingsPath, 'utf-8');
      expect(updated).toContain('// Keep this comment.');
      const errors: ParseError[] = [];
      const parsed = parseJsonc(updated, errors, { allowTrailingComma: true });
      expect(errors).toEqual([]);
      expect(parsed.hooks.PreToolUse[0].hooks[0]).toEqual({
        command: INTERCEPT,
        type: 'command',
        timeout: 10,
      });
      expect(parsed.hooks.PreToolUse[1].hooks[0].command).toBe(COLLECT);
    });

    it('uninstalls only the interceptor command', async () => {
      const settingsPath = path.join(tmpDir, '.qoder', 'settings.json');
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: '*',
              hooks: [{ command: INTERCEPT, type: 'command', timeout: 15 }],
            },
            {
              matcher: '*',
              hooks: [{ command: COLLECT, type: 'command' }],
            },
          ],
        },
      }, null, 2));

      const manager = new HookManager(path.join(tmpDir, 'hooks'), path.join(tmpDir, 'logs'));
      await manager.uninstallHook({
        agentId: 'qoder',
        settingsPath,
        hookJsonPath: ['hooks', 'UserPromptSubmit'],
        hookCommand: INTERCEPT,
        matcher: '*',
        useNestedFormat: true,
      });

      const settings = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
      expect(settings.hooks.UserPromptSubmit).toEqual([
        {
          matcher: '*',
          hooks: [{ command: COLLECT, type: 'command' }],
        },
      ]);
    });
  });
});
