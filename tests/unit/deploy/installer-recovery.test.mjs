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
$script:PILOT_INSTALLER_PATH = $env:PILOT_TEST_INSTALLER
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
$RepairTasksOnly = $true
$RepairAccount = 'CORP\alice'
$RepairUserTag = 'corp_alice'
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

  it('disables tasks and stops running instances before disabling the daemons', () => {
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
Repair-PilotScheduledTasks
if (($script:actions -join ',') -ne 'disable,stop-task,stop-daemon,remove,stop-daemon') { throw ($script:actions -join ',') }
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

  it('preserves existing config and avoids rediscovering agents during repair', () => {
    runPowerShell(String.raw`
$config = Join-Path $DataDir 'config.json'
Set-Content -LiteralPath $config '{"agents":{"qwen-work-cn":{"enabled":true}},"sls":[{"project":"fixture"}]}'
$configHash = (Get-FileHash -LiteralPath $config).Hash
function Test-PilotElevated { $false }
function Check-Deps { }
function Download-AndExtract { $script:preflight = $true }
function Invoke-PilotTaskRepair { if (-not $script:preflight) { throw 'Cleanup before preflight' }; $script:cleaned = $true }
function Deploy-Package { if (-not $script:cleaned) { throw 'Deploy before cleanup' } }
function Get-InstalledVersion { '1.22.0' }
function Migrate-LegacyLayout { }
function Probe-Agents { throw 'Agent discovery ran during repair' }
function Write-Config { throw 'Config was rewritten during repair' }
function Install-Command { }
function Retire-QoderworkRuntimeOverrides { }
function Start-PilotAndWait { $true }
function Print-Summary { }
function Remove-PilotPathQuietly { }
Cmd-Install -Repair
if ((Get-FileHash -LiteralPath $config).Hash -ne $configHash) { throw 'Existing config changed' }
`);
  });

  it('does not proceed when the elevated helper fails', () => {
    runPowerShell(String.raw`
$env:SystemRoot = $env:PILOT_TEST_FIXTURE
$env:USERNAME = 'alice'
$env:USERDOMAIN = 'CORP'
function Repair-PilotScheduledTasks { throw 'Access is denied' }
function Start-Process {
  param($FilePath, $Verb, $ArgumentList, [switch]$Wait, [switch]$PassThru, $ErrorAction)
  if ($Verb -ne 'RunAs' -or $ArgumentList -notmatch '-RepairAccount "CORP\\alice"' -or $ArgumentList -notmatch '-RepairUserTag "corp_alice"' -or $ArgumentList -notmatch '-RepairTasksOnly') {
    throw 'UAC helper lost the original context'
  }
  @{ ExitCode = 1 }
}
$failed = $false
try { Invoke-PilotTaskRepair } catch {
  if ($_.Exception.Message -notlike 'Elevated task repair failed*') { throw }
  $failed = $true
}
if (-not $failed) { throw 'Repair continued after UAC error' }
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
