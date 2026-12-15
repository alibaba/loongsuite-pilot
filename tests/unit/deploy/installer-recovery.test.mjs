import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const installer = resolve(process.env.PILOT_TEST_INSTALLER ?? 'deploy/installer-opensource.ps1');
const powershell = process.env.PILOT_TEST_PWSH ?? (process.platform === 'win32' ? 'powershell.exe' : '');

function runPowerShell(body) {
  const fixture = mkdtempSync(join(tmpdir(), 'pilot-recovery-test-'));
  try {
    const script = join(fixture, 'test.ps1');
    writeFileSync(script, `\uFEFF
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:PILOT_TEST_INSTALLER, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
    Invoke-Expression $statement.Extent.Text
  }
}
$script:PILOT_HELD_TASKS = @()
$script:CACHE_DIR = $env:PILOT_TEST_FIXTURE
$script:DataDir = $env:PILOT_TEST_FIXTURE
$env:USERPROFILE = $env:PILOT_TEST_FIXTURE
function Msg { param($Chinese, $English) Write-Host $English }
${body}
`, 'utf8');
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      encoding: 'utf8',
      env: { ...process.env, PILOT_TEST_INSTALLER: installer, PILOT_TEST_FIXTURE: fixture },
      timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe.skipIf(!powershell)('Windows recovery', () => {
  it('preserves files and returns failure when Task Scheduler denies uninstall', () => {
    const output = runPowerShell(String.raw`
$config = Join-Path $DataDir 'config.json'
Set-Content -LiteralPath $config '{}'
function Get-PilotOwnedScheduledTasks {
  @{ TaskName = 'LoongsuitePilot-fixture'; TaskPath = '\LoongsuitePilot\'; Settings = @{ Enabled = $true }; State = 'Ready' }
}
function Disable-ScheduledTask { throw 'Access is denied' }
function Stop-PilotService { throw 'Stopped before disabling' }
function Remove-PilotInstallationFiles { throw 'Removed files despite task denial' }
$failed = $false
try { Cmd-Uninstall } catch {
  if ($_.Exception.Message -notmatch 'Access is denied') { throw }
  $failed = $true
}
if (-not $failed -or -not (Test-Path -LiteralPath $config)) { throw 'Uninstall discarded the config or swallowed task denial' }
`);
    expect(output).toContain('Uninstallation incomplete');
    expect(output).not.toContain('Uninstallation complete');
  });

  it('selects scoped tasks and only legacy tasks belonging to the original account', () => {
    runPowerShell(String.raw`
$env:USERDOMAIN = 'CORP'
$env:USERNAME = 'alice'
function Get-ScheduledTask {
  @{ TaskName='LoongsuitePilot-corp_alice'; TaskPath='\LoongsuitePilot\'; Principal=@{ UserId='CORP\alice' } }
  @{ TaskName='LoongsuitePilotUpdater'; TaskPath='\'; Principal=@{ UserId='CORP\alice' } }
  @{ TaskName='LoongsuitePilot'; TaskPath='\LoongsuitePilot\'; Principal=@{ UserId='OTHER\alice' } }
  @{ TaskName='LoongsuitePilot-corp_bob'; TaskPath='\LoongsuitePilot\'; Principal=@{ UserId='CORP\bob' } }
}
$selected = @(Get-PilotOwnedScheduledTasks)
if (($selected.TaskName -join ',') -ne 'LoongsuitePilot-corp_alice,LoongsuitePilotUpdater') { throw 'Wrong task scope' }
`);
  });

  it('stops running tasks and never re-enables tasks that uninstall removed', () => {
    runPowerShell(String.raw`
$script:actions = @()
function Get-PilotOwnedScheduledTasks {
  if ($script:actions -contains 'remove') { return }
  $enabled = $script:actions -notcontains 'disable'
  $state = if ($enabled) { 'Running' } else { 'Disabled' }
  @{ TaskName='LoongsuitePilot-fixture'; TaskPath='\LoongsuitePilot\'; Settings=@{ Enabled=$enabled }; State=$state }
}
function Disable-ScheduledTask { $script:actions += 'disable' }
function Stop-ScheduledTask { $script:actions += 'stop-task' }
function Stop-PilotService { $script:actions += 'stop-daemon' }
function Remove-OnePilotScheduledTask { $script:actions += 'remove' }
function Enable-ScheduledTask { throw 'Deleted task was re-enabled' }
Disable-PilotScheduledTasksDuringDeploy
Stop-PilotService
Remove-PilotScheduledTasks
Enable-PilotScheduledTasksAfterDeploy
if (($script:actions -join ',') -ne 'disable,stop-task,stop-daemon,remove') { throw ($script:actions -join ',') }
`);
  });

  it('matches Pilot daemon and launcher paths for the current cache', () => {
    runPowerShell(String.raw`
function Convert-Path { 'C:\Users\alice\.loongsuite-pilot' }
function Get-CimInstance {
  @{ ProcessId=1; Name='node.exe'; CommandLine='node "C:\Users\alice\.loongsuite-pilot\bin\updater-daemon.js"' }
  @{ ProcessId=2; Name='wscript.exe'; CommandLine='wscript "C:/Users/alice/.loongsuite-pilot/bin/collector-launch.vbs"' }
  @{ ProcessId=3; Name='node.exe'; CommandLine='node C:\Users\bob\.loongsuite-pilot\bin\updater-daemon.js' }
  @{ ProcessId=4; Name='node.exe'; CommandLine='node unrelated.js C:\Users\alice\.loongsuite-pilot\bin\updater-daemon.js' }
  @{ ProcessId=5; Name='powershell.exe'; CommandLine='powershell -NoProfile -File C:/Users/alice/.loongsuite-pilot/bin/updater-background.ps1' }
}
if ((@(Get-PilotDaemonProcesses).ProcessId -join ',') -ne '1,2,5') { throw 'Matched the wrong daemon' }
`);
  });

  it('runs a normal reinstall only after the old tasks are held and the daemon stops', () => {
    runPowerShell(String.raw`
$script:actions = @()
function Warn-ElevatedInstall {}
function Check-Deps {}
function Assert-SingleSlsConfig {}
function Assert-ExistingSlsShapeForFullInstall {}
function Get-InstalledVersion { '1.22.0' }
function Download-AndExtract { $script:actions += 'download' }
function Get-PilotOwnedScheduledTasks {
  @{ TaskName='LoongsuitePilotUpdater-fixture'; TaskPath='\LoongsuitePilot\'; Settings=@{ Enabled=$script:actions -notcontains 'disable' }; State='Ready' }
}
function Disable-ScheduledTask { $script:actions += 'disable' }
function Stop-PilotService { $script:actions += 'stop' }
function Probe-Agents { $script:actions += 'probe' }
function Select-Agents {}
function Prompt-UserId {}
function Confirm-ConfigOverwrite {}
function Migrate-LegacyLayout {}
function Deploy-Package { $script:actions += 'deploy' }
function Write-Config { $script:actions += 'config' }
function Install-Command {}
function Retire-QoderworkRuntimeOverrides {}
function Enable-ScheduledTask { $script:actions += 'enable' }
function Start-PilotAndWait { $script:actions += 'start'; $true }
function Print-Summary {}
function Remove-PilotPathQuietly {}
Cmd-Install
if (($script:actions -join ',') -ne 'download,disable,stop,probe,deploy,config,enable,start') { throw ($script:actions -join ',') }
`);
  });

  it('aborts a reinstall before stopping services or changing files if an old task cannot be held', () => {
    runPowerShell(String.raw`
function Warn-ElevatedInstall {}
function Check-Deps {}
function Assert-SingleSlsConfig {}
function Assert-ExistingSlsShapeForFullInstall {}
function Get-InstalledVersion { '1.22.0' }
function Download-AndExtract {}
function Get-PilotOwnedScheduledTasks {
  @{ TaskName='LoongsuitePilot-fixture'; TaskPath='\LoongsuitePilot\'; Settings=@{ Enabled=$true } }
  @{ TaskName='LoongsuitePilotUpdater-fixture'; TaskPath='\LoongsuitePilot\'; Settings=@{ Enabled=$true } }
}
function Disable-ScheduledTask { param($TaskName) if ($TaskName -like '*Updater*') { throw 'Access is denied' } }
function Enable-ScheduledTask { param($TaskName) $script:enabled += @($TaskName) }
function Stop-PilotService { throw 'Unexpected stop' }
function Migrate-LegacyLayout { throw 'Unexpected migration' }
function Deploy-Package { throw 'Unexpected deployment' }
function Remove-PilotPathQuietly {}
$script:enabled = @()
try { Cmd-Install; throw 'Reinstall continued after denial' } catch {
  if ($_.Exception.Message -notmatch 'Access is denied') { throw }
}
if (($script:enabled -join ',') -ne 'LoongsuitePilot-fixture') { throw 'Failed to restore the previously held task' }
`);
  });
});

describe.skipIf(process.platform === 'win32')('macOS installer service checks', () => {
  it.each([
    ['unload denied', 5, false],
    ['unload succeeds', 0, true],
    ['already unloaded', 113, true],
  ])('handles LaunchAgent cleanup when %s', (_scenario, status, removed) => {
    const fixture = mkdtempSync(join(tmpdir(), 'pilot-launchagent-test-'));
    const plist = join(fixture, 'mock.plist');
    try {
      for (const script of ['deploy/installer-opensource.sh', 'scripts/loongsuite-pilot.sh']) {
        const source = readFileSync(script, 'utf8');
        const start = source.indexOf('remove_pilot_launchagent() {');
        const end = source.indexOf('\n}\n', start);
        expect(start).toBeGreaterThanOrEqual(0);
        writeFileSync(plist, '<plist/>');
        const result = spawnSync('bash', ['-c', `
set -euo pipefail
loaded=${status === 113 ? 0 : 1}
launchctl() {
    case "$1" in
        list) if [ "$loaded" -eq 1 ]; then return 0; fi; return 113 ;;
        unload) if [ "${status}" -ne 0 ]; then return ${status}; fi; loaded=0 ;;
    esac
}
${source.slice(start, end + 3)}
remove_pilot_launchagent "$1" fixture
`, 'pilot-test', plist], { encoding: 'utf8' });
        expect(result.status === 0, result.stderr).toBe(removed);
        expect(existsSync(plist)).toBe(!removed);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
