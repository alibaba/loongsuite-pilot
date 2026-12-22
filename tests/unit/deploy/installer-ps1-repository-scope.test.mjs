// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspacePolicy } from '../../../assets/hooks/shared/workspace-policy.mjs';

const windows = process.platform === 'win32';
const shell = process.env.PILOT_TEST_PWSH ?? (windows ? 'powershell.exe' : 'pwsh');
const available = windows || spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
const rules = ['git.example.org/team/*', '*.corp.test/*', '*/pilot.git'];
const old = { privacy: { includeRepositories: ['old'], excludeWorkspaces: ['C:\\private'] },
  agents: { qoder: { enabled: false } }, custom: true };

// Keep the installer parameter binding, preflight, install flow and config writer.
// Replace machine operations and package download in an isolated script copy.
const harness = `
function Check-Deps { $script:NODE_BIN = $env:PILOT_TEST_NODE }
function Warn-ElevatedInstall {}
function Get-HostSerial { return '' }
function Get-InstalledVersion { return '1.0.0' }
function Get-ExistingPilotState { return 'installed' }
function Test-AgentShellCurrent { return $true }
function Reconfigure-ExistingReporting { throw 'Skipped privacy settings' }
function Download-AndExtract { $script:INSTALL_SRC = $env:PILOT_TEST_PKG }
function Disable-PilotScheduledTasksDuringDeploy { Write-Host 'would-stop' }
function Enable-PilotScheduledTasksAfterDeploy {}
function Stop-PilotService {}
function Export-PilotCheckpoint {}
function Probe-Agents {}
function Select-Agents { $script:SELECTED_AGENTS = 'qoder' }
function Prompt-UserId {}
function Confirm-ConfigOverwrite {}
function Migrate-LegacyLayout {}
function Deploy-Package {}
function Install-Command {}
function Retire-QoderworkRuntimeOverrides {}
function Start-PilotAndWait { return $true }
function Print-Summary {}
function Remove-PilotPathQuietly {}
$script:PILOT_HELD_TASKS = @()
if ($env:PILOT_TEST_ROLLBACK) {
    Check-Deps
    Assert-PilotCollectionScope -Rollback
} elseif ($Command -eq 'upgrade') {
    Cmd-Upgrade
} else {
    Cmd-Install
}
`;

function run(file, value, config = old, { packageRoot, command = 'install', excludes, rollback } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pilot ps scope-'));
  try {
    const test = join(home, 'test.ps1');
    const cfg = join(home, 'config.json');
    const source = readFileSync(resolve('deploy', file), 'utf8');
    const end = source.indexOf('$installationGuard = Enter-PilotInstallationGuard');
    expect(end).toBeGreaterThan(0);
    writeFileSync(test, source.slice(0, end) + harness);
    if (config) writeFileSync(cfg, '\ufeff' + JSON.stringify(config));
    const cache = join(home, '.loongsuite-pilot');
    const legacy = join(cache, 'versions/old');
    if (packageRoot === 'legacy' || rollback) {
      const shared = join(legacy, 'assets/hooks/shared');
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(cache, 'previous'), 'old');
      writeFileSync(join(shared, 'workspace-privacy.mjs'), 'export {};');
      writeFileSync(join(shared, 'repository-allowlist.mjs'),
        'export function validateIncludedRepositories(r) { if (r.some(s => s.includes("/"))) throw Error("legacy"); return r; }');
    }
    const named = { DataDir: home, IncludeRepositories: value, ExcludeWorkspace: excludes };
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      "$n = @{}; (ConvertFrom-Json $env:PILOT_TEST_ARGS).PSObject.Properties | ForEach-Object { $n[$_.Name] = $_.Value }; & $env:PILOT_TEST_FILE " + command + " @n; if (-not $?) { exit 1 }"], {
      encoding: 'utf8',
      env: { ...process.env, USERPROFILE: home, HOME: home, TEMP: home, TMP: home,
        LOONGSUITE_PILOT_CACHE_DIR: cache, LOONGSUITE_PILOT_INTERCEPTOR_MODE: '',
        PILOT_TEST_NODE: process.execPath, PILOT_TEST_FILE: test, PILOT_TEST_ARGS: JSON.stringify(named),
        PILOT_TEST_ROLLBACK: rollback ? '1' : '', PILOT_TEST_PKG: packageRoot === 'legacy' ? legacy : resolve('.') },
    });
    expect(result.error).toBeUndefined();
    return { ...result, config: existsSync(cfg) ? JSON.parse(readFileSync(cfg, 'utf8').replace(/^\uFEFF/, '')) : undefined };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(!available).each(['installer-opensource.ps1'])('%s Git collection scope', file => {
  it.each([JSON.stringify([...rules, rules[0]]), rules.join(', ')])('writes explicit rules from %s', value => {
    const result = run(file, value);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.config).toMatchObject({ ...old, privacy: { ...old.privacy, includeRepositories: rules } });
    const policy = new WorkspacePolicy([], undefined, result.config.privacy.includeRepositories);
    const cwd = mkdtempSync(join(tmpdir(), 'pilot-scope-'));
    try {
      const allowed = () => policy.allows({ cwd, session_id: 'test-session' }, 'qoder-cli');
      expect(allowed()).toBe(false);
      execFileSync('git', ['init', '-q', '--template=', cwd]);
      execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@git.example.org:team/sub/project.git']);
      expect(allowed()).toBe(true);
      execFileSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', 'https://git.example.org/team-copy/project.git']);
      expect(allowed()).toBe(false);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30000);

  it('distinguishes omission, deny-all and directory exclusions', () => {
    const prior = { privacy: { includeRepositories: rules } };
    const retained = run(file, undefined, prior, { excludes: 'C:\\private|D:/other directory' });
    expect(retained.status, retained.stderr).toBe(0);
    expect(retained.config.privacy).toEqual({ ...prior.privacy, excludeWorkspaces: ['C:\\private', 'D:/other directory'] });
    const empty = run(file, '[]', null);
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.config.privacy.includeRepositories).toEqual([]);
  }, 30000);

  it.each([
    ['robin', {}, {}], ['git.example.org/*,robin', {}, {}], ['git.example.org/team/*/repo', {}, {}],
    ['[]', { interceptor: { mode: 'all' } }, {}],
    ['git.example.org/*', {}, { packageRoot: 'legacy' }],
    [undefined, old, { command: 'upgrade' }],
    [undefined, { privacy: { includeRepositories: rules } }, { packageRoot: 'legacy', command: 'upgrade' }],
    [undefined, { privacy: { includeRepositories: rules } }, { rollback: true }],
  ])('rejects invalid or unsupported scope before deployment %#', (value, previous, options) => {
    const result = run(file, value, previous, options);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('would-stop');
    expect(result.config).toEqual(previous);
    expect(result.stderr + result.stdout).toMatch(/scope validation failed|explicit Git origin|privacy.includeRepositories|interceptor.mode/);
  }, 30000);
});
