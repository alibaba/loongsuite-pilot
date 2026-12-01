import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const ps1Path = resolve('deploy', 'installer-opensource.ps1');
const ps1 = readFileSync(ps1Path, 'utf8');
const runtimePs1 = readFileSync(resolve('scripts', 'loongsuite-pilot.ps1'), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) throw new Error(`missing markers ${startMarker}`);
  return source.slice(start + startMarker.length, end);
}

function sliceFunction(source, signature, nextSignature) {
  const start = source.indexOf(signature);
  const end = source.indexOf(nextSignature, start + signature.length);
  if (start < 0 || end < 0) throw new Error(`missing ${signature}`);
  return source.slice(start, end);
}

const pure = sliceBetween(ps1, '# >>> allusers-bootstrap-pure >>>', '# <<< allusers-bootstrap-pure >>>');
const provision = sliceFunction(ps1, 'function Cmd-ProvisionCurrentUser {', '# <<< allusers-bootstrap-commands >>>');
const installAllUsers = sliceFunction(ps1, 'function Cmd-InstallAllUsers {', 'function Cmd-UninstallAllUsers {');
const uninstallAllUsers = sliceFunction(ps1, 'function Cmd-UninstallAllUsers {', 'function Cmd-ProvisionCurrentUser {');
const cmdInstall = sliceFunction(ps1, 'function Cmd-Install {', 'function Cmd-Upgrade {');
const cmdUpgrade = sliceFunction(ps1, 'function Cmd-Upgrade {', 'function Write-FileUtf8NoBom {');
const removeTasks = sliceFunction(ps1, 'function Remove-PilotScheduledTasks {', 'function Assert-SafePilotDirectory {');
const dispatcher = ps1.slice(ps1.indexOf('switch ($Command)'));

function runPowershell(body) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-allusers-'));
  const file = join(dir, 'probe.ps1');
  writeFileSync(file, `$ErrorActionPreference = 'Stop'\n${body}\n`, 'utf8');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
    encoding: 'utf8',
  });
}

describe('AllUsers bootstrap stays off the existing install path', () => {
  it('parses the installer', () => {
    const result = runPowershell(`
$errors = $null
$tokens = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  $errors | ForEach-Object { Write-Output ($_.ToString()) }
  exit 1
}
Write-Output 'ok'
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('ok');
  });

  it('keeps per-user install and upgrade free of the bootstrap', () => {
    expect(cmdInstall).not.toContain('AllUsers');
    expect(cmdInstall).not.toContain('provision-current-user');
    expect(cmdUpgrade).not.toContain('AllUsers');
    expect(runtimePs1).toContain('$LEGACY_TASK_NAMES = @("LoongsuitePilot", "LoongsuitePilotUpdater")');
    expect(runtimePs1).not.toContain('LoongsuitePilotAllUsersBootstrap');
    expect(removeTasks).toContain('$legacyTasks = @("LoongsuitePilot", "LoongsuitePilotUpdater")');
    expect(removeTasks).toContain('if ($taskName -eq $script:ALLUSERS_BOOTSTRAP_TASK_NAME) { continue }');
    expect(dispatcher).toContain('if ($Scope -eq "AllUsers") { Cmd-InstallAllUsers; break }');
    expect(dispatcher).toContain('if ($Scope -eq "AllUsers") { Cmd-UpgradeAllUsers; break }');
    expect(cmdUpgrade).not.toContain('AllUsers');
    expect(installAllUsers).not.toMatch(/\bCmd-Install\b/);
    expect(installAllUsers).toContain('Assert-AllUsersElevated');
    expect(uninstallAllUsers).toContain('Assert-AllUsersElevated');
    expect(uninstallAllUsers).not.toMatch(/\bCmd-Uninstall\b/);
  });

  it('registers one HKLM Run entry that is not a per-user collector', () => {
    expect(ps1).toContain('HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
    expect(ps1).toContain('wscript.exe \\"');
    expect(installAllUsers).toContain('Register-AllUsersLogonRun');
    expect(installAllUsers).toContain('Install-AllUsersSharedProgram');
    expect(installAllUsers).not.toContain('New-ScheduledTaskTrigger -AtLogOn');
    expect(installAllUsers).toContain('$script:ALLUSERS_BOOTSTRAP_TASK_NAME');
    expect(ps1).toContain('$script:ALLUSERS_BOOTSTRAP_TASK_NAME = "LoongsuitePilotAllUsersBootstrap"');
    expect(ps1).toContain('provision-current-user');
    const vbs = sliceFunction(ps1, 'function New-AllUsersLauncherVbs {', 'function Get-AllUsersPerUserTaskState {');
    expect(vbs).toContain('provision-current-user');
    expect(vbs).toContain('-NonInteractive');
    expect(vbs).not.toContain('USERPROFILE');
    expect(vbs).not.toContain('collector-daemon');
  });

  it('provision skips before invoking the installer and passes the logon account', () => {
    expect(provision.indexOf('Resolve-AllUsersProvisionAction')).toBeLessThan(provision.indexOf('powershell.exe'));
    const reinstallAt = provision.indexOf('if ($action -eq "reinstall")');
    const userIdAt = provision.indexOf('install -UserId $account');
    expect(reinstallAt).toBeGreaterThan(0);
    expect(userIdAt).toBeGreaterThan(reinstallAt);
    expect(provision.slice(reinstallAt, userIdAt)).not.toContain('-UserId');
    expect(ps1).toContain('skip-task-unknown');
    expect(provision).toContain('install -UserId $account');
    expect(provision).toContain('LOONGSUITE_PILOT_SHARED_RUNTIME');
    expect(ps1).toContain('ProgramW6432');
    const sharedUser = sliceFunction(ps1, 'function Cmd-InstallSharedUser {', 'function Cmd-InstallAllUsers {');
    expect(sharedUser).not.toContain('Download-AndExtract');
    expect(sharedUser).not.toContain('Ensure-ManagedNode');
    const service = readFileSync(resolve('scripts', 'loongsuite-pilot.ps1'), 'utf8');
    expect(service).toContain('function Test-PilotSharedMachineCache');
    expect(service).toContain('function Get-PilotNativeProgramFiles');
    expect(service).toContain('if ($env:ProgramW6432) { return $env:ProgramW6432 }');
    expect(service).toContain('allusers-answer.json');
    expect(service).toContain('"mode"\\s*:\\s*"allusers"');
    expect(ps1).toContain('"mode": "allusers",');
    expect(service).toContain('if (-not (Test-PilotSharedMachineCache))');
    expect(service).toContain('Get-PilotLauncherDir -Ensure');
    expect(installAllUsers).toContain('Start-AllUsersPresentUserProvisions');
    const presentStart = sliceFunction(ps1, 'function Start-AllUsersPresentUserProvisions {', 'function Cmd-InstallAllUsers {');
    expect(presentStart).toContain('-LogonType Interactive');
    expect(presentStart).toContain('schtasks.exe /Run');
    expect(presentStart).toContain('No User exists|不存在用户|没有用户');
    expect(presentStart).toContain('query-user-failed');
    expect(presentStart).toContain('if ($user) { $users += $user }');
    expect(presentStart).not.toContain('$result.started++');
    const promptUserId = sliceFunction(ps1, 'function Prompt-UserId {', 'function Confirm-ConfigOverwrite {');
    const keepExistingAt = promptUserId.indexOf('if ($existingUid)');
    const readHostAt = promptUserId.indexOf('Read-Host "');
    expect(keepExistingAt).toBeGreaterThan(0);
    expect(readHostAt).toBeGreaterThan(keepExistingAt);
    expect(promptUserId.slice(keepExistingAt, readHostAt)).toContain('$script:UserId = $existingUid');
    expect(promptUserId.slice(keepExistingAt, readHostAt)).toContain('return');
    expect(ps1).toContain('if (opts.userId) { config.userId = opts.userId; delete config.identity; }');
    const selectAgents = sliceFunction(ps1, 'function Select-Agents {', 'function Prompt-UserId {');
    const specifiedAt = selectAgents.indexOf('if ($script:SELECTED_AGENTS)');
    const keepAgentsAt = selectAgents.indexOf('LOONGSUITE_PILOT_ALLUSERS_ANSWER');
    const autoAt = selectAgents.indexOf('Auto-selected detected agents');
    expect(specifiedAt).toBeGreaterThan(0);
    expect(keepAgentsAt).toBeGreaterThan(specifiedAt);
    expect(autoAt).toBeGreaterThan(keepAgentsAt);
    expect(provision).toContain('-NonInteractive');
    expect(provision).not.toContain('-Scope');
    expect(provision).toContain('Test-AllUsersDeleteCreatedDirectory');
    expect(provision.indexOf('Test-AllUsersDeleteCreatedDirectory')).toBeLessThan(provision.indexOf('Remove-PilotPath'));
    const importAt = ps1.indexOf('Import-AllUsersAnswer -Path');
    const packageFallbackAt = ps1.indexOf('LOONGSUITE_PILOT_PACKAGE_URL');
    const latestAt = ps1.indexOf('$_OSS_BASE_URL/latest/');
    expect(importAt).toBeGreaterThan(0);
    expect(packageFallbackAt).toBeGreaterThan(importAt);
    expect(latestAt).toBeGreaterThan(packageFallbackAt);
    const taskState = sliceFunction(ps1, 'function Get-AllUsersPerUserTaskState {', 'function Test-AllUsersDirectoryHasEntries {');
    expect(taskState).toContain('cannot find the file specified|does not exist|找不到|不存在');
    expect(taskState).toContain('return "unknown"');
  });

  it('registers one elevated updater and reloads logged-on accounts after it publishes', () => {
    expect(ps1).toContain('$script:ALLUSERS_UPDATER_TASK_NAME = "LoongsuitePilotSharedUpdater"');
    expect(installAllUsers).toContain('Start-AllUsersSharedUpdater');
    expect(uninstallAllUsers).toContain('$script:ALLUSERS_UPDATER_TASK_NAME');
    expect(dispatcher).toContain('"notify-shared-update"');
    expect(ps1).toContain('[ValidateSet("install", "upgrade", "uninstall", "provision-current-user", "notify-shared-update")]');
    const register = sliceFunction(ps1, 'function Register-AllUsersSharedUpdater {', 'function Write-AllUsersSharedNotifiedStamp {');
    expect(register).toContain('-RunLevel Highest');
    expect(register).toContain('-UserId "SYSTEM"');
    expect(register).toContain('-LogonType ServiceAccount');
    expect(register).toContain('-AtStartup');
    expect(register).not.toContain('RunLevel Limited');
    expect(register).toContain('schtasks.exe /End');
    const notify = sliceFunction(ps1, 'function Cmd-NotifySharedProgramUpdated {', 'function Cmd-UninstallAllUsers {');
    expect(notify).toContain('Assert-AllUsersElevated');
    expect(notify).toContain('Update-AllUsersAnswerRevision');
    expect(notify).toContain('Start-AllUsersPresentUserProvisions');
    expect(notify).toContain('$present.failed -gt 0');
    expect(notify).toContain('exit 1');
    expect(notify).not.toContain('Unregister-ScheduledTask');
    const updaterLaunch = sliceFunction(ps1, 'function Write-AllUsersSharedUpdaterLaunch {', 'function Register-AllUsersSharedUpdater {');
    expect(updaterLaunch).toContain('LOONGSUITE_PILOT_PACKAGE_URL');
    expect(updaterLaunch).toContain('LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED');
    expect(updaterLaunch).toContain('LOONGSUITE_PILOT_HOOK_TAMPER_ENABLED');
    expect(updaterLaunch).toContain('Write-AllUsersSharedUpdaterConfig');
    expect(updaterLaunch).toContain('answer.packageUrl');
    expect(updaterLaunch).toContain('answer.hookTamperProtection');
    expect(updaterLaunch).toContain('Join-Path (Get-AllUsersRoot) "updater"');
    expect(ps1).toContain('function Write-AllUsersSharedUpdaterConfig {');
    const writeConfig = sliceFunction(ps1, 'function Write-AllUsersSharedUpdaterConfig {', 'function Write-AllUsersSharedUpdaterLaunch {');
    expect(writeConfig).toContain('tamperProtection');
    expect(writeConfig).toContain('installId');
    const written = runPowershell(`
${pure}
${writeConfig}
$dir = Join-Path $env:TEMP ('updater-config-' + [guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $dir | Out-Null
$path = Join-Path $dir 'config.json'
Set-Content -LiteralPath $path -Value '{"installId":"keep-me","canary":{"hotfix_version":3},"extra":1}' -Encoding UTF8
Write-AllUsersSharedUpdaterConfig -Path $path -PackageUrl 'https://example.com/{v}/a"b.tar.gz' -HookTamper 'false'
$raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
$parsed = $raw | ConvertFrom-Json
if ($parsed.hookWatchdog.tamperProtection.enabled -ne $false) { throw 'tamper' }
if ($parsed.hookWatchdog.enabled -ne $true) { throw 'parent' }
if ($parsed.autoUpdate.enabled -ne $true) { throw 'auto' }
if ($parsed.autoUpdate.packageUrl -ne 'https://example.com/{v}/a"b.tar.gz') { throw 'url' }
if ($parsed.installId -ne 'keep-me') { throw 'installId' }
if ($parsed.canary.hotfix_version -ne 3) { throw 'canary' }
Write-AllUsersSharedUpdaterConfig -Path $path -PackageUrl 'https://example.com/pkg.tar.gz' -HookTamper 'False'
$cased = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
if ($cased.hookWatchdog.tamperProtection.enabled -ne $false) { throw 'case' }
Write-AllUsersSharedUpdaterConfig -Path $path -PackageUrl 'https://example.com/pkg.tar.gz' -HookTamper ''
$again = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
if ($again.hookWatchdog.tamperProtection.enabled -ne $true) { throw 'default-on' }
if ($again.installId -ne 'keep-me') { throw 'installId-lost' }
Write-Output 'ok'
`);
    expect(written.status, written.stdout + written.stderr).toBe(0);
    expect(written.stdout).toContain('ok');
    expect(notify).toContain('Start-AllUsersSharedUpdaterLater');
    expect(ps1).toContain('function Copy-AllUsersRunningInstaller {');
    const upgradeAllUsers = sliceFunction(ps1, 'function Cmd-UpgradeAllUsers {', 'function Cmd-NotifySharedProgramUpdated {');
    expect(upgradeAllUsers).toContain('Copy-AllUsersRunningInstaller');
    expect(notify).toContain('Write-AllUsersSharedUpdaterLaunch | Out-Null');
    expect(uninstallAllUsers).toContain('$script:ALLUSERS_UPDATER_KICK_TASK_NAME');
    expect(ps1).toContain('function Copy-AllUsersSharedHooks {');
    expect(ps1).toContain('".shared-hooks"');
    expect(ps1).toContain('LOONGSUITE_PILOT_SKIP_USER_HOOKS');
    expect(sliceFunction(ps1, 'function Test-PilotElevated {', 'function Warn-ElevatedInstall {')).toContain('$env:USERNAME -eq "SYSTEM"');
    const hidden = sliceFunction(runtimePs1, 'function New-HiddenTaskAction {', 'function Install-CollectorTask {');
    expect(hidden).toContain('Test-PilotSharedMachineCache');
    expect(hidden).toContain('LOONGSUITE_PILOT_SHARED_HOOKS');
    const updaterTs = readFileSync(resolve('src', 'updater', 'updater.ts'), 'utf8');
    const publishAt = updaterTs.indexOf("if (process.env.LOONGSUITE_PILOT_SHARED_RUNTIME === '1') {");
    const privateRestartAt = updaterTs.indexOf('await this.restartCollector(', publishAt);
    expect(publishAt).toBeGreaterThan(0);
    expect(privateRestartAt).toBeGreaterThan(publishAt);
    expect(updaterTs.slice(publishAt, privateRestartAt)).toContain('notifySharedProgramUpdated');
    expect(updaterTs.slice(publishAt, privateRestartAt)).not.toContain('restartCollector');
    expect(updaterTs).toContain('notify-shared-update');
    expect(updaterTs).toContain('keepSharedCollectorsAlive');
    expect(updaterTs).toContain("LOONGSUITE_PILOT_SHARED_RUNTIME === '1'");
    expect(updaterTs).toContain('shared-notified.json');
    expect(runtimePs1).toContain('if (Test-PilotSharedMachineCache) { return $false }');
  });
});

describe('AllUsers provision decisions', () => {
  it('reinstalls when the answer revision changed, and installs only an empty profile', () => {
    const result = runPowershell(`
${pure}
$cases = @(
  (Get-AllUsersProvisionAction -TaskExists $true -ConfigExists $false -DataDirExists $false -DataDirHasEntries $false -RevisionChanged $false),
  (Get-AllUsersProvisionAction -TaskExists $true -ConfigExists $true -DataDirExists $true -DataDirHasEntries $true -RevisionChanged $true),
  (Get-AllUsersProvisionAction -TaskExists $true -ConfigExists $true -DataDirExists $true -DataDirHasEntries $true -RevisionChanged $false),
  (Get-AllUsersProvisionAction -TaskExists $false -ConfigExists $false -DataDirExists $true -DataDirHasEntries $true -RevisionChanged $false),
  (Get-AllUsersProvisionAction -TaskExists $false -ConfigExists $false -DataDirExists $false -DataDirHasEntries $false -RevisionChanged $false)
)
Write-Output ($cases -join ',')
if (-not (Test-AllUsersDeleteCreatedDirectory -CreatedThisRun $true -TaskExistsAfter $false -InstallerExit 1)) { exit 2 }
if (Test-AllUsersDeleteCreatedDirectory -CreatedThisRun $false -TaskExistsAfter $false -InstallerExit 1) { exit 3 }
if (Test-AllUsersDeleteCreatedDirectory -CreatedThisRun $true -TaskExistsAfter $true -InstallerExit 1) { exit 4 }
if (Test-AllUsersDeleteCreatedDirectory -CreatedThisRun $true -TaskExistsAfter $false -InstallerExit 0) { exit 5 }
if (-not (Test-AllUsersProvisionIdentity -UserName 'alice' -UserProfile 'C:\\Users\\alice')) { exit 6 }
if (Test-AllUsersProvisionIdentity -UserName 'SYSTEM' -UserProfile 'C:\\Windows\\System32\\config\\systemprofile') { exit 7 }
if (Test-AllUsersProvisionIdentity -UserName 'MACHINE$' -UserProfile 'C:\\Windows\\System32\\config\\systemprofile') { exit 8 }
$lines = @(
  ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
  '>administrator         console             1  Active      none   2026/11/26',
  ' taiye                                     2  Disc        1:00   2026/11/12',
  ' ghost                                     0  Disc        1:00   2026/11/12'
)
$present = @(Get-AllUsersLoggedOnAccounts -QueryLines $lines)
if (($present -join ',') -ne 'administrator,taiye') { throw ($present -join ',') }
if ((ConvertTo-AllUsersTaskTag 'Taiye') -ne 'taiye') { exit 9 }
$qualified = ConvertFrom-AllUsersLoggedOnAntecedent 'Win32_Account.Domain="CORP",Name="alice"'
if ($qualified -ne 'CORP\\alice') { throw $qualified }
if (ConvertFrom-AllUsersLoggedOnAntecedent 'Win32_Account.Domain="NT AUTHORITY",Name="SYSTEM"') { exit 10 }
$map = @{ alice = 'CORP\\alice' }
if ((Resolve-AllUsersLoggedOnAccount -User 'Alice' -DomainBySam $map) -ne 'CORP\\alice') { exit 11 }
if ((Resolve-AllUsersLoggedOnAccount -User 'CORP\\bob' -DomainBySam $map) -ne 'CORP\\bob') { exit 12 }
$local = Resolve-AllUsersLoggedOnAccount -User 'taiye' -DomainBySam @{}
if ($local -ne ($env:COMPUTERNAME + '\\taiye')) { throw $local }
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('skip-task,reinstall,skip-unchanged,skip-nonempty,install');
  });

  it('stamps a new answer revision and skips when that revision is already applied', () => {
    const result = runPowershell(`
${pure}
if (-not (Test-AllUsersConfigSyncNeeded -AppliedRevision '' -AnswerRevision 'abc')) { exit 2 }
if (Test-AllUsersConfigSyncNeeded -AppliedRevision 'abc' -AnswerRevision 'abc') { exit 3 }
if (-not (Test-AllUsersConfigSyncNeeded -AppliedRevision 'old' -AnswerRevision 'new')) { exit 4 }
if (Test-AllUsersConfigSyncNeeded -AppliedRevision 'abc' -AnswerRevision '') { exit 5 }
$json = ConvertTo-AllUsersAnswerJson -SlsEndpoint 'https://sls.example' -Revision 'rev-1'
$rev = Get-AllUsersAnswerRevision -AnswerJson $json
if ($rev -ne 'rev-1') { throw "revision=$rev" }
if ($json -match 'userId') { throw 'answer must not carry userId' }
Write-Output 'ok'
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('ok');
  });

  it('round-trips answer fields without taking userId or overwriting explicit parameters', () => {
    const result = runPowershell(`
${pure}
$json = ConvertTo-AllUsersAnswerJson -SlsEndpoint 'https://sls.example' -SlsAkSecret 'a"b\\c' -Agents 'cursor' -AllAgents $true -ExcludeWorkspace @('C:\\Work\\repo') -MaskMode 'all'
if ($json -notmatch '"schema": 1') { throw 'schema missing' }
if ($json -notmatch '"mode": "allusers"') { throw 'mode missing' }
if ($json -match 'userId') { throw 'answer must not carry userId' }
$path = Join-Path $env:TEMP ('allusers-answer-' + [guid]::NewGuid().ToString() + '.json')
Set-Content -LiteralPath $path -Value $json -Encoding UTF8
$script:SlsEndpoint = ''
$script:SlsAkSecret = ''
$script:Agents = ''
$script:AllAgents = $false
$script:MaskMode = 'keep-me'
$script:UserId = 'already-set'
$script:ExcludeWorkspace = @()
Import-AllUsersAnswer -Path $path
if ($script:SlsEndpoint -ne 'https://sls.example') { throw "endpoint=$($script:SlsEndpoint)" }
if ($script:SlsAkSecret -ne 'a"b\\c') { throw "secret=$($script:SlsAkSecret)" }
if ($script:Agents -ne 'cursor') { throw "agents=$($script:Agents)" }
if (-not $script:AllAgents) { throw 'allAgents' }
if ($script:MaskMode -ne 'keep-me') { throw "mask overwritten: $($script:MaskMode)" }
if ($script:UserId -ne 'already-set') { throw "userId changed: $($script:UserId)" }
if ($script:ExcludeWorkspace[0] -ne 'C:\\Work\\repo') { throw "workspace=$($script:ExcludeWorkspace)" }
$bad = '{"schema":1,"excludeWorkspace":["relative\\\\path"]}'
$badPath = Join-Path $env:TEMP ('allusers-bad-' + [guid]::NewGuid().ToString() + '.json')
Set-Content -LiteralPath $badPath -Value $bad -Encoding UTF8
$threw = $false
try { Import-AllUsersAnswer -Path $badPath } catch { $threw = $true }
if (-not $threw) { throw 'relative workspace was accepted' }
Write-Output 'ok'
`);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('ok');
  });
});
