import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const exec = promisify(execFile);
const require = createRequire(path.join(process.cwd(), 'package.json'));
let bundles: string;
let root: string;
let dataDir: string;
let pilotDir: string;
let settings: string;
let configPath: string;

beforeAll(async () => {
  bundles = await mkdtemp(path.join(tmpdir(), 'interceptor-entrypoints-'));
  const externalPackages = {
    name: 'absolute-external-packages',
    setup(builder: import('esbuild').PluginBuild) {
      builder.onResolve({ filter: /^[^./]/ }, args => ({
        path: args.path.startsWith('node:') ? args.path : require.resolve(args.path), external: true,
      }));
    },
  };
  const common = { bundle: true, platform: 'node' as const, format: 'cjs' as const,
    plugins: [externalPackages], logLevel: 'silent' as const };
  await build({ ...common, entryPoints: ['src/inject-hooks.ts'], outfile: path.join(bundles, 'inject.cjs') });
  await build({ ...common, stdin: {
    contents: "import { runDeployCommand } from './src/deployment/deploy-command.ts'; runDeployCommand(process.argv.slice(2)).then(code => process.exit(code));",
    resolveDir: process.cwd(), loader: 'ts',
  }, outfile: path.join(bundles, 'deploy.cjs') });
});

afterAll(async () => { await rm(bundles, { recursive: true, force: true }); });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'interceptor-deployment-'));
  dataDir = path.join(root, 'data');
  pilotDir = path.join(dataDir, 'versions', 'fixture');
  settings = path.join(root, 'agent', 'settings.json');
  configPath = path.join(root, 'source-config.json');
  await mkdir(path.join(pilotDir, 'agents.d'), { recursive: true });
  await mkdir(path.dirname(settings), { recursive: true });
  await writeFile(path.join(dataDir, 'current'), 'fixture\n');
  await writeFile(path.join(pilotDir, 'agents.d', 'sample-agent.json'), JSON.stringify({
    id: 'sample-agent', displayName: 'Sample Agent', deployMode: 'hook',
    detection: { paths: [path.dirname(settings)], commands: [] },
    hook: {
      settingsPath: settings, events: ['Stop'], format: 'nested', matcher: '*',
      hookCommand: '$PILOT_DATA/hooks/collect.sh',
      interceptor: { events: ['UserPromptSubmit'], format: 'nested', matcher: '*',
        timeout: 15, hookCommand: '$PILOT_DATA/hooks/interceptor.sh' },
    },
  }));
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function seed(mode: string): Promise<void> {
  await writeFile(configPath, JSON.stringify({ dataDir, interceptor: { mode } }));
  await writeFile(settings, JSON.stringify({ hooks: {
    Stop: [{ matcher: '*', hooks: [{ type: 'command', command: path.join(dataDir, 'hooks', 'collect.sh') }] }],
    UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: path.join(dataDir, 'hooks', 'interceptor.sh'), timeout: 15 }] }],
  } }));
}

async function run(entry: 'inject' | 'deploy', modeEnv?: string, explicitDataDir = false, agent = 'sample-agent'): Promise<void> {
  const env = { ...process.env, HOME: root, USERPROFILE: root,
    AGENT_DATA_COLLECTION_CONFIG: configPath, LOONGSUITE_PILOT_DATA_DIR: '',
    LOONGSUITE_PILOT_INTERCEPTOR_MODE: modeEnv ?? '', LOONGSUITE_PILOT_STDOUT: '0' };
  const args = entry === 'inject'
    ? [`--pilot-dir=${pilotDir}`, `--agents=${agent}`, ...(explicitDataDir ? [`--data-dir=${dataDir}`] : [])]
    : ['--json', '--require', agent];
  await exec(process.execPath, [path.join(bundles, `${entry}.cjs`), ...args], { env, timeout: 15_000 });
}

async function workBuddyAIUninstallFunction(windows: boolean): Promise<string> {
  const file = windows ? 'installer-opensource.ps1' : 'installer-opensource.sh';
  const start = windows ? 'function Remove-WorkBuddyAIHookConfig {' : 'remove_workbuddy_ai_hook_config() {';
  const source = (await readFile(path.join('deploy', file), 'utf8')).replace(/\r\n/g, '\n');
  const fn = source.split(start)[1]?.split('\n# Grok Build')[0];
  if (!fn) throw new Error(`Unable to load WorkBuddy AI cleanup from ${file}`);
  return start + fn;
}

async function uninstallWorkBuddyAIHooks(): Promise<void> {
  const windows = process.platform === 'win32';
  const fn = await workBuddyAIUninstallFunction(windows);
  const env = { ...process.env, HOME: root, USERPROFILE: root, DATA_DIR: dataDir, NODE_BIN: process.execPath };
  if (windows) {
    const script = path.join(root, 'standalone-uninstall.ps1');
    await writeFile(script, [
      'param([string]$DataDir, [string]$NodePath)',
      "$ErrorActionPreference = 'Stop'",
      '$script:NODE_BIN = $NodePath',
      fn,
      'Remove-WorkBuddyAIHookConfig',
    ].join('\n'));
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, dataDir, process.execPath], { env, timeout: 15_000 });
  } else {
    await exec('bash', ['-c', 'set -euo pipefail\n' + fn + '\nremove_workbuddy_ai_hook_config'], { env, timeout: 15_000 });
  }
}

function workBuddyAIStopCommand(installDir: string): string {
  const windows = process.platform === 'win32';
  const wrapper = path.join(installDir, 'hooks', windows ? 'workbuddy-loongsuite-pilot-hook.ps1' : 'workbuddy-loongsuite-pilot-hook.sh');
  const entry = windows ? `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${wrapper.replace(/\\/g, '/')}"` : `'${wrapper}'`;
  return entry + ' workbuddy-ai stop';
}

async function assertHooks(enabled: boolean): Promise<void> {
  const result = JSON.parse(await readFile(settings, 'utf8'));
  const commands = (event: string) => (result.hooks?.[event] ?? [])
    .flatMap((group: { hooks?: Array<{ command?: string }> }) => (group.hooks ?? []).map(hook => hook.command));
  expect(commands('Stop')).toEqual([path.join(dataDir, 'hooks', 'collect.sh')]);
  expect(commands('UserPromptSubmit')).toEqual(enabled ? [path.join(dataDir, 'hooks', 'interceptor.sh')] : []);
}

describe.each(['inject', 'deploy'] as const)('%s interceptor deployment entrypoint', entry => {
  it.each(['all', 'none', 'custom'])('honors file mode %s and retains collection hooks', async mode => {
    await seed(mode);
    await run(entry);
    await assertHooks(mode === 'all');
    if (mode === 'all') {
      // A clean install and a repeated deployment must agree with preservation.
      await writeFile(settings, '{}');
      await run(entry);
      await run(entry);
      await assertHooks(true);
    }
  });

  it.each([['none', 'all', true], ['all', 'none', false]] as const)(
    'honors mode env %s -> %s', async (fileMode, modeEnv, enabled) => {
      await seed(fileMode);
      await run(entry, modeEnv);
      await assertHooks(enabled);
    },
  );
});

it('inject uses an explicit install data directory config instead of another daemon config', async () => {
  await seed('none');
  await writeFile(configPath, JSON.stringify({ dataDir: path.join(root, 'other-install'), interceptor: { mode: 'none' } }));
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ interceptor: { mode: 'all' } }));
  await run('inject', undefined, true);
  await assertHooks(true);
});

it('deploys WorkBuddy AI only to its own settings and uninstalls only this install’s collection hooks', async () => {
  dataDir = path.join(root, "pilot's data");
  pilotDir = path.join(dataDir, 'versions', 'fixture');
  await mkdir(path.join(pilotDir, 'agents.d'), { recursive: true });
  await writeFile(path.join(dataDir, 'current'), 'fixture\n');
  for (const id of ['workbuddy', 'workbuddy-ai']) {
    await writeFile(path.join(pilotDir, 'agents.d', `${id}.json`), await readFile(`agents.d/${id}.json`));
  }
  const cn = path.join(root, '.workbuddy', 'settings.json');
  const global = path.join(root, '.workbuddy-ai', 'settings.json');
  const discover = await readFile('agents.d/workbuddy-ai.json', 'utf8');
  expect(JSON.parse(discover).detection.paths).toEqual(['~/.workbuddy-ai']);
  const external = { type: 'command', command: 'third-party-workbuddy-ai-hook' };
  const otherInstall = { type: 'command', command: workBuddyAIStopCommand(path.join(root, 'other install')) };
  const foreign = { Stop: [{ matcher: '*', hooks: [external, otherInstall] }] };
  await mkdir(path.dirname(global), { recursive: true });
  await writeFile(global, JSON.stringify({ hooks: foreign, preference: true }));
  await writeFile(configPath, JSON.stringify({ dataDir, interceptor: { mode: 'none' } }));
  await run('deploy', undefined, false, 'workbuddy-ai');
  await run('deploy', undefined, false, 'workbuddy-ai');
  await expect(readFile(cn)).rejects.toMatchObject({ code: 'ENOENT' });
  const before = JSON.parse(await readFile(global, 'utf8'));
  const entries = before.hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks);
  expect(entries.map((h: { command: string }) => h.command)).toEqual([
    external.command, otherInstall.command,
    expect.stringMatching(/workbuddy-loongsuite-pilot-hook\.(?:sh|ps1).* workbuddy-ai stop$/),
  ]);
  expect(Object.keys(before.hooks).sort()).toEqual(['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  expect(JSON.stringify(before)).not.toContain('interceptor-hook');

  await mkdir(path.dirname(cn), { recursive: true });
  await writeFile(cn, '{}');
  await run('inject', undefined, true, 'workbuddy');
  const cnOriginal = await readFile(cn, 'utf8');
  expect(cnOriginal).toContain('workbuddy-loongsuite-pilot-hook');
  expect(cnOriginal).not.toContain(' workbuddy-ai ');
  await uninstallWorkBuddyAIHooks();
  const cleaned = await readFile(global, 'utf8');
  expect(JSON.parse(cleaned)).toEqual({ hooks: foreign, preference: true });
  expect(await readFile(cn, 'utf8')).toBe(cnOriginal);
  await uninstallWorkBuddyAIHooks();
  expect(await readFile(global, 'utf8')).toBe(cleaned);
});

it('can uninstall an older install when the only WorkBuddy AI hook belongs to another install', async () => {
  const global = path.join(root, '.workbuddy-ai', 'settings.json');
  await mkdir(path.dirname(global), { recursive: true });
  const other = { type: 'command', command: workBuddyAIStopCommand(dataDir + '-other') };
  const original = '\uFEFF' + JSON.stringify({ hooks: { Stop: [{ hooks: [other] }] } }, null, 2) + '\n';
  await writeFile(global, original);
  // The old install does not ship the newer cleanup helper. Successful
  // cleanup is the gate before asset removal and --purge / -Purge.
  await expect(readFile(path.join(dataDir, 'hooks/shared/remove-workbuddy-ai-hook.mjs')))
    .rejects.toMatchObject({ code: 'ENOENT' });
  await uninstallWorkBuddyAIHooks();
  expect(await readFile(global, 'utf8')).toBe(original);
});

it('still fails closed when the WorkBuddy AI hook config cannot be parsed', async () => {
  const global = path.join(root, '.workbuddy-ai', 'settings.json');
  await mkdir(path.dirname(global), { recursive: true });
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: workBuddyAIStopCommand(dataDir) }] }] } }).slice(0, -1);
  await writeFile(global, original);
  await expect(uninstallWorkBuddyAIHooks()).rejects.toMatchObject({ code: 1 });
  expect(await readFile(global, 'utf8')).toBe(original);
});

it('ships identical ASCII WorkBuddy AI cleanup code in both standalone installers', async () => {
  const posix = (await workBuddyAIUninstallFunction(false)).split("<<'WORKBUDDY_AI_CLEANUP'\n")[1]?.split('\nWORKBUDDY_AI_CLEANUP')[0];
  const windows = (await workBuddyAIUninstallFunction(true)).split("$cleanup = @'\n")[1]?.split("\n'@\n")[0];
  expect(posix).toMatch(/^[\x00-\x7F]+$/);
  expect(windows).toBe(posix);
});

it('adds and removes WorkBuddy interceptor hooks alongside existing hooks', async () => {
  dataDir = path.join(root, 'pilot data');
  pilotDir = path.join(dataDir, 'versions', 'fixture');
  await mkdir(path.join(pilotDir, 'agents.d'), { recursive: true });
  await writeFile(path.join(dataDir, 'current'), 'fixture\n');
  const workbuddy = JSON.parse(await readFile('agents.d/workbuddy.json', 'utf8'));
  workbuddy.detection.paths = [path.dirname(settings)];
  workbuddy.hook.settingsPath = settings;
  await writeFile(path.join(pilotDir, 'agents.d', 'workbuddy.json'), JSON.stringify(workbuddy));
  await writeFile(configPath, JSON.stringify({ dataDir, interceptor: { mode: 'none' } }));
  const userHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-hook' }] };
  await writeFile(settings, JSON.stringify({ hooks: { PreToolUse: [userHook] } }));

  await run('inject', 'none', false, 'workbuddy');
  const original = JSON.parse(await readFile(settings, 'utf8'));
  expect(original.hooks.PreToolUse[0]).toEqual(userHook);
  expect(original.hooks.PreToolUse[1].hooks[0].command).toMatch(/workbuddy-loongsuite-pilot-hook\.(sh|ps1).*pre-tool-use$/);

  await run('inject', 'all', false, 'workbuddy');
  await run('inject', 'all', false, 'workbuddy');
  const enabled = JSON.parse(await readFile(settings, 'utf8'));
  const scriptPath = path.join(dataDir, 'hooks', 'interceptor-hook').replace(/\\/g, '/');
  const launcher = process.platform === 'win32'
    ? `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}.ps1"`
    : `'${scriptPath}.sh'`;
  for (const [event, subcommand, timeout] of [
    ['UserPromptSubmit', 'user-prompt-submit', 15],
    ['PreToolUse', 'pre-tool-use', 10],
    ['PostToolUse', 'post-tool-use', 10],
  ] as const) {
    const hooks = enabled.hooks[event];
    const interceptor = event === 'PostToolUse' ? hooks.at(-1) : hooks[0];
    const otherHooks = event === 'PostToolUse' ? hooks.slice(0, -1) : hooks.slice(1);
    expect(interceptor.hooks).toEqual([{
      type: 'command',
      command: `${launcher} --agent workbuddy --event ${subcommand}`,
      timeout,
    }]);
    if (event !== 'UserPromptSubmit') expect(interceptor.matcher).toBe('.*');
    expect(otherHooks).toEqual(original.hooks[event]);
  }

  await run('deploy', 'none', false, 'workbuddy');
  expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual(original);
});
