import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const powershell = process.env.PILOT_TEST_PWSH ?? (process.platform === 'win32' ? 'powershell.exe' : '');

// Run the real command bodies in an isolated directory. No calls to the host
// scheduler or process manager: inject a repeat trigger at the pointer write.
const harness = String.raw`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:PILOT_SERVICE, [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($s in $ast.EndBlock.Statements) {
    if ($s -is [System.Management.Automation.Language.FunctionDefinitionAst]) { Invoke-Expression $s.Extent.Text }
}
$case = $env:TEST_CASE
$CACHE_DIR = $PSScriptRoot
$CURRENT_FILE = Join-Path $CACHE_DIR 'current'
$PREVIOUS_FILE = Join-Path $CACHE_DIR 'previous'
$VERSIONS_DIR = Join-Path $CACHE_DIR 'versions'
$BOOTSTRAP_DIR = Join-Path $CACHE_DIR 'bin'
$DATA_DIR = Join-Path $CACHE_DIR 'data'
$LOG_DIR = Join-Path $DATA_DIR 'logs'
$PID_FILE = Join-Path $DATA_DIR 'collector.pid'
$UPDATER_PID_FILE = Join-Path $DATA_DIR 'updater.pid'
$RUNTIME_FILE = Join-Path $LOG_DIR 'runtime.json'
$INIT_TYPE_FILE = Join-Path $DATA_DIR 'init'
$TASK_FOLDER = '\LoongsuitePilot'
$TASK_NAME_COLLECTOR = 'collector'
$TASK_NAME_UPDATER = 'updater'
$LEGACY_TASK_NAMES = @()
New-Item -Type Directory -Force -Path "$VERSIONS_DIR/new/dist","$VERSIONS_DIR/old",$LOG_DIR | Out-Null
'new' | Set-Content $CURRENT_FILE
'old' | Set-Content $PREVIOUS_FILE
@('version=1.0','git_commit=target') | Set-Content "$VERSIONS_DIR/old/VERSION"
$journal = Join-Path $LOG_DIR 'input-state.json.changes'
if ($case -ne 'no journal') { 'pending' | Set-Content $journal }
'process.exit(process.env.TEST_CASE==="export fails"?1:0)' | Set-Content "$VERSIONS_DIR/new/dist/checkpoint-export.cjs" -Encoding ASCII
function Resolve-Node { $env:TEST_NODE }
function Get-PilotAccountName { 'domain\me' }
function Task($name, $enabled, $state) {
    @{TaskName=$name;TaskPath="$TASK_FOLDER\";State=$state;Settings=@{Enabled=$enabled};Principal=@{UserId='domain\me'}}
}
$script:registrations = @{
    collector = Task 'collector' ($case -ne 'disabled collector') 'Queued'
    updater = Task 'updater' ($case -ne 'disabled updater') 'Ready'
    other = Task 'other' $true 'Running'
}
if ($case -eq 'wrong owner') { $script:registrations.collector.Principal.UserId = 'other\me' }
if ($case -eq 'legacy') {
    $LEGACY_TASK_NAMES = @('legacy', 'foreign')
    $script:registrations.legacy = Task 'legacy' $true 'Running'
    $script:registrations.foreign = Task 'foreign' $true 'Running'
    $script:registrations.foreign.Principal.UserId = 'other\me'
}
function schtasks.exe {
    if ($args -contains "$TASK_FOLDER\legacy") { $script:registrations.Remove('legacy') }
    else { $script:foreignTouched = $true }
}
function Get-ScheduledTask {
    param($TaskName, $TaskPath)
    if ($TaskName) { return $script:registrations[$TaskName] }
    $script:registrations.Values
}
function Disable-ScheduledTask {
    param($TaskName, $TaskPath)
    if ($TaskName -in @('other','foreign')) { throw 'unrelated task' }
    if ($case -eq 'partial disable' -and $script:disabled) { throw 'denied' }
    $script:disabled = $true
    if ($case -ne 'still enabled') { $script:registrations[$TaskName].Settings.Enabled = $false }
}
function Enable-ScheduledTask {
    param($TaskName, $TaskPath)
    if ($case -eq 'restore fails' -and $TaskName -eq 'updater') { throw 'restore failed' }
    if ($case -ne 'restore ignored' -or $TaskName -ne 'updater') { $script:registrations[$TaskName].Settings.Enabled = $true }
}
function Stop-ScheduledTask {
    param($TaskName, $TaskPath)
    if ($case -ne 'stuck queue') { $script:registrations[$TaskName].State = 'Disabled' }
}
function Stop-PidFile {}
function Stop-OrphanProcesses {}
function Get-CimInstance {
    @{Name='node.exe'; CommandLine='node.exe "C:\other\bin\collector-daemon.js"'}
    if ($case -eq 'stuck launcher') {
        @{Name='wscript.exe'; CommandLine=('wscript.exe "' + (Join-Path $BOOTSTRAP_DIR 'collector-launch.vbs') + '"')}
    }
    if ($case -eq 'delayed updater') {
        @{Name='powershell.exe'; CommandLine=('powershell.exe -File "' + (Join-Path $BOOTSTRAP_DIR 'restart-updater-delayed.ps1') + '"')}
    }
}
function Remove-HermesPluginForRollback {}
function Sync-InstalledScriptsFromVersion {
    if ($case -eq 'sync fails' -and (Get-Content $CURRENT_FILE) -eq 'old') { return $false }
    return $true
}
function Set-Content {
    param($Path, $Value)
    if ($Path -eq $CURRENT_FILE -and $Value -eq 'old') {
        if ($script:registrations.collector.Settings.Enabled -or $script:registrations.legacy.Settings.Enabled) {
            $script:successor = 'outgoing'
            Write-Heartbeat '1.0' 'outgoing'
        }
        if ($script:registrations.updater.Settings.Enabled) { $script:updaterEscaped = $true }
    }
    Microsoft.PowerShell.Management\Set-Content -Path $Path -Value $Value
    if ($Path -eq $CURRENT_FILE -and $case -eq 'pid only') {
        Microsoft.PowerShell.Management\Set-Content -Path $PID_FILE -Value $PID
    }
}
function Ensure-Dirs {}
function Sync-BootstrapScripts {}
function Install-CollectorTask { return $true }
function Install-UpdaterTask { $script:installedUpdater = $true; return $true }
$script:now = [datetime]::Now
function Get-Date {
    param($Date)
    if ($Date) { return (Microsoft.PowerShell.Utility\Get-Date -Date $Date) }
    $script:now
}
function Start-Sleep { $script:now = $script:now.AddSeconds(45) }
function Write-Heartbeat($version, $commit) {
    $stamp = $script:now.ToUniversalTime().AddSeconds(1)
    if ($case -eq 'stale') { $stamp = $stamp.AddSeconds(-10) }
    $runtime = @{status='active'; pid=$PID; updatedAt=$stamp.ToString('o'); packageVersion=$version; gitCommit=$commit}
    Microsoft.PowerShell.Management\Set-Content -Path $RUNTIME_FILE -Value ($runtime | ConvertTo-Json) -Encoding UTF8
}
function Start-ScheduledTask {
    param($TaskName,$TaskPath)
    if ($TaskName -ne 'collector') { return }
    $commit = if ($case -eq 'wrong commit') { 'outgoing' } else { 'target' }
    $version = if ($case -eq 'wrong version') { '2.0' } else { '1.0' }
    Write-Heartbeat $version $commit
}
function Wait-ForCollectorHeartbeat { return $true }
try { Cmd-Rollback } catch { Write-Host "failure=$($_.Exception.Message)" }
Write-Host "legacy=$([bool]$script:registrations.legacy) foreignTouched=$([bool]$script:foreignTouched)"
Write-Host "pointer=$(Get-Content $CURRENT_FILE) previous=$(Get-Content $PREVIOUS_FILE) escaped=$([bool]$script:successor) updaterEscaped=$([bool]$script:updaterEscaped)"
Write-Host "collector=$($script:registrations.collector.Settings.Enabled) updater=$($script:registrations.updater.Settings.Enabled) queued=$($script:registrations.collector.State -eq 'Queued') installedUpdater=$([bool]$script:installedUpdater)"
`;

function run(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'pilot handoff '));
  try {
    const file = join(root, 'handoff.ps1');
    writeFileSync(file, '\uFEFF' + harness);
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
      env: { ...process.env, TEST_CASE: scenario, TEST_NODE: process.execPath, PILOT_SERVICE: resolve('scripts/loongsuite-pilot.ps1') },
      encoding: 'utf8', timeout: 15000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(!powershell)('Windows checkpoint handoff', () => {
  it.each(['normal', 'no journal', 'disabled updater', 'legacy'])('holds repeating tasks across the pointer swap (%s)', scenario => {
    const out = run(scenario);
    expect(out).toContain('pointer=old previous=new escaped=False updaterEscaped=False');
    expect(out).toContain('Rolled back to version: old');
    expect(out).toContain('legacy=False foreignTouched=False');
    expect(out).toContain(scenario === 'disabled updater'
      ? 'collector=True updater=False queued=False installedUpdater=False'
      : 'collector=True updater=True queued=False');
  });
  it('preserves a disabled collector without reporting a running target', () => {
    const out = run('disabled collector');
    expect(out).toContain('pointer=old previous=new');
    expect(out).toContain('collector=False updater=True');
    expect(out).not.toContain('Rolled back to version:');
    expect(out).not.toContain('failure=');
  });
  it.each([
    ['wrong owner', 'Unexpected owner'], ['partial disable', 'denied'], ['still enabled', 'is still enabled'],
    ['export fails', 'Failed to export'], ['sync fails', 'Failed to sync'],
    ['stuck queue', 'before checkpoint export'], ['stuck launcher', 'before checkpoint export'],
    ['delayed updater', 'before checkpoint export'],
  ])('keeps the outgoing version on %s', (scenario, reason) => {
    const out = run(scenario);
    expect(out).toContain('failure=');
    expect(out).toContain(reason);
    expect(out).not.toContain('Rolled back to version:');
    expect(out).toContain('pointer=new previous=old');
    expect(out).toContain('collector=True updater=True');
  });
  it.each(['pid only', 'wrong version', 'wrong commit', 'stale', 'restore fails', 'restore ignored'])('does not claim success on %s', scenario => {
    const out = run(scenario);
    expect(out).toContain('failure=');
    expect(out).not.toContain('Rolled back to version:');
    expect(out).toContain('pointer=old previous=new');
    const restoreFailed = scenario.startsWith('restore');
    expect(out).toContain(restoreFailed ? 'Could not restore scheduled tasks' : 'Could not verify rollback');
    expect(out).toContain(restoreFailed ? 'collector=True updater=False' : 'collector=True updater=True');
  });
});
