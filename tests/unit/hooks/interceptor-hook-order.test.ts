import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'jsonc-parser';
import { HookManager, type HookDefinition } from '../../../src/hooks/hook-manager.js';
import { HookStrategy } from '../../../src/deployment/hook-strategy.js';
import type { AgentDefinition } from '../../../src/types/index.js';

describe('interceptor position reconciliation', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-hook-order-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it.each([
    ['only group', '{"hooks":{"PostToolUse":[{"hooks":[{"command":"pilot"}]}]}}'],
    ['only group with trailing comma', '{"hooks":{"PostToolUse":[{"hooks":[{"command":"pilot",},],},],},}'],
    ['last inner handler', '{"hooks":{"PostToolUse":[{"hooks":[{"command":"other"},{"command":"pilot"}]}]}}'],
    ['last inner handler with comments and commas', '{"hooks":{"PostToolUse":[{"hooks":[/* keep other */ {"command":"other"},{"command":"pilot"},],},],},}'],
  ])('removes %s from compact JSONC without corrupting delimiters', async (_name, raw) => {
    const settingsPath = path.join(root, 'settings.json');
    await fs.writeFile(settingsPath, raw);
    const manager = new HookManager(path.join(root, 'hooks'), path.join(root, 'logs'));
    const def: HookDefinition = { agentId: 'qoder', settingsPath, settingsSyntax: 'jsonc',
      hookJsonPath: ['hooks', 'PostToolUse'], hookCommand: 'pilot', insert: 'tail' };
    expect(await manager.uninstallHook(def)).toBe(true);
    const result = await fs.readFile(settingsPath, 'utf8');
    const settings = parse(result);
    expect(settings.hooks.PostToolUse).toEqual(raw.includes('other') ? [{ hooks: [{ command: 'other' }] }] : []);
    if (raw.includes('/* keep other */')) expect(result).toContain('/* keep other */');
    expect(await manager.installHook(def)).toBe(true);
    expect(await manager.isHookInstalled(def)).toBe(true);
  });

  it.each(['json', 'jsonc'] as const)('updates every owned handler timeout without moving a correctly placed %s group', async syntax => {
    const settingsPath = path.join(root, 'settings.json');
    const group = { matcher: 'Read', hooks: [{ command: 'pilot', timeout: 1 }, { command: 'pilot', timeout: 2 }] };
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { PostToolUse: [group] } }));
    const manager = new HookManager(path.join(root, 'hooks'), path.join(root, 'logs'));
    const def: HookDefinition = { agentId: 'qoder', settingsPath, settingsSyntax: syntax,
      hookJsonPath: ['hooks', 'PostToolUse'], hookCommand: 'pilot', insert: 'tail', timeout: 10 };
    expect(await manager.installHook(def)).toBe(true);
    expect(parse(await fs.readFile(settingsPath, 'utf8')).hooks.PostToolUse).toEqual([
      { ...group, hooks: group.hooks.map(hook => ({ ...hook, timeout: 10 })) },
    ]);
  });

  it.each(['qoder-cn', 'workbuddy'])('finishes initial %s installation with interception after collection', async id => {
    const def = JSON.parse(await fs.readFile(`agents.d/${id}.json`, 'utf8')) as AgentDefinition;
    def.hook!.settingsPath = path.join(root, 'settings.json');
    def.hook!.hookCommand = '/pilot/collection.sh';
    def.hook!.interceptor!.hookCommand = '/pilot/interceptor.sh';
    const strategy = new HookStrategy(new HookManager(path.join(root, 'hooks'), path.join(root, 'logs')), { deployInterceptorHooks: true });
    expect((await strategy.deploy(def)).success).toBe(true);
    const once = await fs.readFile(def.hook!.settingsPath, 'utf8');
    const settings = parse(once);
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse']) {
      const commands = settings.hooks[event].flatMap((entry: { hooks: { command: string }[] }) => entry.hooks.map(hook => hook.command));
      expect(event === 'PostToolUse' ? commands.at(-1) : commands[0]).toContain('/pilot/interceptor.sh');
    }
    expect(await strategy.needsDeploy(def)).toBe(false);
    expect((await strategy.deploy(def)).success).toBe(true);
    expect(await fs.readFile(def.hook!.settingsPath, 'utf8')).toBe(once);
  });

  it.each([
    ['json', 'head'], ['json', 'tail'], ['jsonc', 'head'], ['jsonc', 'tail'],
  ] as const)('preserves different matcher registrations sharing the same command in %s at %s', async (syntax, insert) => {
    const settingsPath = path.join(root, 'settings.json');
    const command = '/pilot/interceptor.sh';
    const groupA = { matcher: 'Read', group: 'A', hooks: [{ command, timeout: 1, custom: 'A' }] };
    const groupB = { matcher: 'Bash', group: 'B', hooks: [{ command, timeout: 2, custom: 'B' }] };
    const third = { matcher: '*', hooks: [{ command: '/third/other' }] };
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { PostToolUse: [groupA, third, groupB] } }));
    const manager = new HookManager(path.join(root, 'hooks'), path.join(root, 'logs'));
    const def: HookDefinition = { agentId: 'qoder', settingsPath, settingsSyntax: syntax,
      hookJsonPath: ['hooks', 'PostToolUse'], hookCommand: command, insert, timeout: 10 };
    expect(await manager.isHookInstalled({ ...def, timeout: undefined })).toBe(false);
    expect(await manager.installHook(def)).toBe(true);
    const once = await fs.readFile(settingsPath, 'utf8');
    const owned = [
      { ...groupA, hooks: [{ ...groupA.hooks[0], timeout: 10 }] },
      { ...groupB, hooks: [{ ...groupB.hooks[0], timeout: 10 }] },
    ];
    expect(parse(once).hooks.PostToolUse).toEqual(insert === 'head' ? [...owned, third] : [third, ...owned]);
    expect(await manager.isHookInstalled(def)).toBe(true);
    expect(await manager.installHook(def)).toBe(true);
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(once);
  });

  it.each(['json', 'jsonc'] as const)('repairs existing tail placement in %s while preserving mixed-group handlers', async syntax => {
    const settingsPath = path.join(root, 'settings.json');
    const pilot = { command: '/pilot/interceptor.sh', type: 'command', timeout: 1, custom: 'keep' };
    const a = { command: '/third/a', type: 'command', async: true };
    const b = { command: '/third/b', type: 'command' };
    const mixed = { matcher: 'Read', sequential: true, customGroup: 'keep', hooks: [pilot, a] };
    await fs.writeFile(settingsPath, `${syntax === 'jsonc' ? '// user comment\n' : ''}${JSON.stringify({ hooks: { PostToolUse: [mixed, { matcher: 'Bash', hooks: [b] }] }, unrelated: 42 }, null, 2)}`);
    const manager = new HookManager(path.join(root, 'hooks'), path.join(root, 'logs'));
    const def: HookDefinition = { agentId: 'qoder', settingsPath, settingsSyntax: syntax,
      hookJsonPath: ['hooks', 'PostToolUse'], hookCommand: pilot.command,
      insert: 'tail', timeout: 10, useNestedFormat: true };
    expect(await manager.isHookInstalled(def)).toBe(false);
    expect(await manager.isHookInstalled({ ...def, reconcilePosition: false })).toBe(false); // timeout still needs repair
    expect(await manager.installHook(def)).toBe(true);
    const once = await fs.readFile(settingsPath, 'utf8');
    const settings = parse(once);
    expect(settings.unrelated).toBe(42);
    expect(settings.hooks.PostToolUse).toEqual([
      { ...mixed, hooks: [a] }, { matcher: 'Bash', hooks: [b] },
      { ...mixed, hooks: [{ ...pilot, timeout: 10 }] },
    ]);
    if (syntax === 'jsonc') expect(once).toContain('// user comment');
    expect(await manager.isHookInstalled(def)).toBe(true);
    expect(await manager.installHook(def)).toBe(true);
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(once);
  });

  it.each(['json', 'jsonc'] as const)('passive %s recovery preserves position while fixing timeout or missing hooks', async syntax => {
    const settingsPath = path.join(root, 'settings.json');
    const pilot = { command: '/pilot/interceptor.sh', type: 'command', timeout: 1 };
    const other = { command: '/third/other', type: 'command' };
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { PostToolUse: [pilot, other] } }));
    const manager = new HookManager(path.join(root, 'hooks'), path.join(root, 'logs'));
    const def: HookDefinition = { agentId: 'qoder', settingsPath, settingsSyntax: syntax,
      hookJsonPath: ['hooks', 'PostToolUse'], hookCommand: pilot.command,
      insert: 'tail', timeout: 10, reconcilePosition: false };
    expect(await manager.installHook(def)).toBe(true);
    expect(parse(await fs.readFile(settingsPath, 'utf8')).hooks.PostToolUse).toEqual([{ ...pilot, timeout: 10 }, other]);
    expect(await manager.isHookInstalled(def)).toBe(true);
    expect(await manager.isHookInstalled({ ...def, reconcilePosition: true })).toBe(false);
    await manager.uninstallHook(def);
    await manager.installHook(def);
    expect(parse(await fs.readFile(settingsPath, 'utf8')).hooks.PostToolUse.map((h: { command: string }) => h.command))
      .toEqual([other.command, pilot.command]);
    const before = { ...def, hookJsonPath: ['hooks', 'PreToolUse'], insert: 'head' as const };
    await fs.writeFile(settingsPath, JSON.stringify({ hooks: { PreToolUse: [other] } }));
    await manager.installHook(before);
    expect(parse(await fs.readFile(settingsPath, 'utf8')).hooks.PreToolUse[0].command).toBe(pilot.command);
  });
});
