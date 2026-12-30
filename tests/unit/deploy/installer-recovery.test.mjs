import { describe, expect, it } from 'vitest';
import { parse } from 'jsonc-parser';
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
  it('retains third-party hooks and matchers with or without a BOM', () => {
    runPowerShell(String.raw`
$script:NODE_BIN = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$cfg = Join-Path (New-Item -ItemType Directory -Path (Join-Path $env:USERPROFILE '.claude')) 'settings.json'
foreach ($bom in @($false, $true)) {
    $text = '{"hooks":{"Stop":[{"matcher":"keep","hooks":[{"command":"~/.loongsuite-pilot/hooks/claude-code-loongsuite-pilot-hook.ps1"},{"command":"audit.cmd"}]},{"command":"~/.loongsuite-pilot/hooks/claude-code-loongsuite-pilot-hook.sh stop"}]}}'
    [IO.File]::WriteAllText($cfg, $text, (New-Object Text.UTF8Encoding($bom)))
    Remove-HookConfigs
    $entries = (Get-Content -LiteralPath $cfg -Raw | ConvertFrom-Json).hooks.Stop
    if ($entries.Count -ne 1 -or $entries[0].matcher -ne 'keep' -or $entries[0].hooks.Count -ne 1 -or $entries[0].hooks[0].command -ne 'audit.cmd') { throw 'Mixed group damaged' }
}
`);
  });

  it('removes only installed wrappers from custom data directories and the old default', () => {
    runPowerShell(String.raw`
$script:NODE_BIN = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$cfg = Join-Path (New-Item -ItemType Directory -Path (Join-Path $env:USERPROFILE '.claude')) 'settings.json'
foreach ($name in @('.loongsuite-pilot-team', 'Pilot Data')) {
    $script:DataDir = "D:\telemetry\$name"
    $scriptPath = "d:/telemetry/$name/hooks/claude-code-loongsuite-pilot-hook.ps1"
    $other = 'D:\other\hooks\claude-code-loongsuite-pilot-hook.ps1'
    $third = "$DataDir\hooks\audit.ps1"
    $group = @{matcher='keep';hooks=@(
        @{command=('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $scriptPath + '" stop')},
        @{command=$other}, @{command=$third}, @{command=($scriptPath + '.bak')}
    )}
    $entries = @($group, @{command="$DataDir\hooks\interceptor-hook.ps1 --agent qoder"})
    if ($name -eq '.loongsuite-pilot-team') {
        $entries += @{command="$env:USERPROFILE\.loongsuite-pilot\hooks\claude-code-loongsuite-pilot-hook.ps1 stop"}
    }
    @{hooks=@{Stop=$entries}} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $cfg -Encoding UTF8
    Remove-HookConfigs
    $kept = (Get-Content -LiteralPath $cfg -Raw -Encoding UTF8 | ConvertFrom-Json).hooks.Stop
    if ($kept.Count -ne 1 -or $kept[0].matcher -ne 'keep' -or ($kept[0].hooks.command -join '|') -ne "$other|$third|$scriptPath.bak") { throw "Incorrect hook cleanup for $name" }
}
`);
  });

  it.skipIf(!!process.env.PILOT_TEST_INSTALLER)('keeps the installation guard through split cache and data cleanup', () => {
    runPowerShell(String.raw`
$script:CACHE_DIR = (New-Item -ItemType Directory -Path (Join-Path $env:USERPROFILE 'cache')).FullName
$script:DataDir = (New-Item -ItemType Directory -Path (Join-Path $env:USERPROFILE 'data')).FullName
$marker = Enter-PilotInstallationGuard
New-Item -ItemType Directory -Path (Join-Path $CACHE_DIR 'versions'),(Join-Path $DataDir 'hooks') | Out-Null
if ($env:OS -ne 'Windows_NT') {
    function Remove-PilotPath { param($Path) Remove-Item -LiteralPath $Path -Recurse -Force }
}
Remove-PilotInstallationFiles
if (!(Test-Path $marker) -or (Test-Path (Join-Path $CACHE_DIR 'versions')) -or (Test-Path (Join-Path $DataDir 'hooks'))) { throw 'Split cleanup lost ownership or left assets' }
`);
  });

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
  @{ ProcessId=6; Name='powershell.exe'; CommandLine='powershell -WindowStyle Hidden -File "C:/Users/alice/.loongsuite-pilot/bin/restart-updater-delayed.ps1"' }
  @{ ProcessId=7; Name='powershell.exe'; CommandLine='powershell -File "C:/Users/bob/.loongsuite-pilot/bin/restart-updater-delayed.ps1"' }
}
if ((@(Get-PilotDaemonProcesses).ProcessId -join ',') -ne '1,2,5,6') { throw 'Matched the wrong daemon' }
`);
  });

  it('resolves SID principals in constrained mode and fails closed on an unknown legacy owner', () => {
    runPowerShell(String.raw`
$env:USERNAME = 'alice'
$env:USERDOMAIN = 'CORP'
function Get-ScheduledTask {
    @{TaskName='LoongsuitePilot';TaskPath='\';Principal=@{UserId='S-1-5-21-100'}}
    @{TaskName='LoongsuitePilotUpdater-corp_alice';TaskPath='\LoongsuitePilot\';Principal=@{UserId='S-1-5-21-100'}}
    @{TaskName='LoongsuitePilotUpdater';TaskPath='\';Principal=@{UserId='S-1-5-21-101'}}
}
function Get-CimInstance { param($ClassName,$Filter,$ErrorAction) if ($Filter -ne "ProcessId = $PID") { throw 'Wrong owner' }; @{Pid=$PID} }
function Invoke-CimMethod { param($InputObject,$MethodName,$ErrorAction) if ($MethodName -eq 'GetOwnerSid') { @{Sid=$script:sid} } }
$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
$script:sid = 'S-1-5-21-100'
if ((@(Get-PilotOwnedScheduledTasks).TaskName -join ',') -ne 'LoongsuitePilot,LoongsuitePilotUpdater-corp_alice') { throw 'Wrong SID' }
$script:sid = ''
try { Get-PilotOwnedScheduledTasks; throw 'Unknown SID ignored' } catch {
    if ($_.Exception.Message -notmatch 'Cannot verify') { throw }
}
`);
  });

  it('restores assets and only restarts a previously running service on failed upgrade', () => {
    runPowerShell(String.raw`
Set-Content (Join-Path $CACHE_DIR 'current') 'old'
Set-Content (Join-Path $CACHE_DIR 'previous') 'earlier'
$dir = New-Item -ItemType Directory -Path (Join-Path $CACHE_DIR 'versions/old/scripts') -Force
Set-Content (Join-Path $dir 'postinstall.js') '// existing'
function Get-InstalledVersion { '1.0' }
function Warn-ElevatedInstall {}
function Check-Deps {}
function Download-AndExtract {}
function Get-VersionFromDir { '2.0' }
function Get-CommitFromDir { 'abc' }
function Get-PilotDaemonProcesses { if ($script:running) { @{Name='node.exe'} } }
function Disable-PilotScheduledTasksDuringDeploy { $script:held = $true }
function Stop-PilotService {}
function Migrate-LegacyLayout {}
function Deploy-Package { $script:PILOT_POSTINSTALL_ERR = 'failed asset tree' }
function Invoke-PilotPostinstall {
  if ((Split-Path -Leaf $script:PERMANENT_DIR) -ne 'old') { throw 'Wrong version' }
  $script:PILOT_POSTINSTALL_ERR = ''
  $script:restored = $true
}
function Enable-PilotScheduledTasksAfterDeploy { $script:held = $false }
function Start-PilotAndWait { if ($script:held -or -not $script:restored) { throw 'Early start' }; $script:started = $true; $true }
function Remove-PilotPathQuietly {}
foreach ($active in @($true,$false)) {
    $script:running = $active
    $script:started = $script:restored = $false
    try { Cmd-Upgrade; throw 'Upgrade succeeded' } catch {
        if ($_.Exception.Message -notlike 'Upgrade stopped: failed asset tree*was restored*') { throw }
    }
    if (-not $script:restored -or $script:started -ne $active) { throw 'Wrong service state' }
    if ((Get-Content (Join-Path $CACHE_DIR 'current')) -ne 'old' -or (Get-Content (Join-Path $CACHE_DIR 'previous')) -ne 'earlier') { throw 'Pointer changed' }
}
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

describe('Qwen Code hook cleanup', () => {
  it.each(['json', 'jsonc', 'invalid'])('handles %s without dropping other commands', syntax => {
    const source = readFileSync(installer, 'utf8');
    const start = source.indexOf("-e @'\n", source.indexOf('function Remove-QwenCodeHooks')) + 6;
    const code = source.slice(start, source.indexOf("\n'@ $cfg $packageDir", start));
    const dir = mkdtempSync(join(tmpdir(), 'pilot-qwen-'));
    try {
      const cfg = join(dir, 'settings.json');
      const pilot = 'powershell -File "C:\\\\Pilot\\\\hooks\\\\qwen-code-cli-loongsuite-pilot-hook.ps1" stop';
      const hooks = [{ command: pilot }, { command: 'other' }];
      const raw = JSON.stringify({ hooks: { Stop: [{ hooks }, { command: pilot }] }, keep: 1 });
      const original = syntax === 'invalid' ? raw.slice(0, -2)
        : syntax === 'jsonc' ? '\uFEFF{\n// retain me\n' + raw.slice(1, -1) + ',\n}' : raw;
      writeFileSync(cfg, original);
      const result = spawnSync(process.execPath, ['-e', code, cfg, resolve('.')], { encoding: 'utf8' });
      const after = readFileSync(cfg, 'utf8');
      if (syntax === 'invalid') {
        expect(result.status).not.toBe(0);
        expect(after).toBe(original);
      } else {
        expect(result.status, result.stderr).toBe(0);
        if (syntax === 'jsonc') expect(after.startsWith('\uFEFF{\n// retain me')).toBe(true);
        expect(parse(after.replace(/^\uFEFF/, ''), [], { allowTrailingComma: true })).toEqual({
          hooks: { Stop: [{ hooks: [{ command: 'other' }] }] }, keep: 1,
        });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.platform === 'win32')('Unix installation boundaries', () => {
  const bashFn = (source, name) => {
    const start = source.indexOf(name + '() {');
    expect(start, name).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf('\n}\n', start) + 3);
  };
  const sh = readFileSync('deploy/installer-opensource.sh', 'utf8');
  const cli = readFileSync('scripts/loongsuite-pilot.sh', 'utf8');
  function run(code) {
    const home = mkdtempSync(join(tmpdir(), 'pilot-stop-'));
    try {
      return spawnSync('/bin/bash', ['-c', 'set -euo pipefail\n' + code], {
        env: { HOME: home, TMP_DIR: join(home, 'caller'), PATH: '/usr/bin:/bin' }, encoding: 'utf8',
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }

  it.each(['install', 'upgrade'])('rejects a competing %s before touching the pin or caller TMP_DIR', verb => {
    const result = run(`
${bashFn(sh, 'start_pilot_installation_guard')}
${bashFn(sh, 'stop_pilot_installation_guard')}
${bashFn(sh, 'cmd_' + verb)}
PACKAGE_NAME=fixture
msg() { :; }
validate_install_user() { :; }
restore_pilot_after_deploy() { :; }
get_installed_version() { echo 1; }
check_deps() { echo pin-changed; }
mkdir -p "$HOME/.loongsuite-pilot/installation-in-progress" "$TMP_DIR"
touch "$HOME/.loongsuite-pilot/installation-in-progress/$PPID"
rm() { if [[ "$*" == *caller* ]]; then echo caller-removed; else command rm "$@"; fi; }
cmd_${verb}`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Another Pilot installer');
    expect(result.stdout).not.toMatch(/pin-changed|caller-removed/);
  });

  it.each(['unrelated', 'survivor', 'error'])('handles %s in the final process scan', mode => {
    const result = run(`
${bashFn(cli, 'find_current_user_processes')}
${bashFn(cli, 'cmd_stop')}
LOG_DIR="$HOME/logs"
PID_FILE="$HOME/pid"; UPDATER_PID_FILE="$HOME/updater"; INIT_TYPE_FILE="$HOME/type"
cleanup_legacy_monitor_processes() { :; }
autostart_remove() { :; }
uname() { echo Darwin; }
is_running() { return 1; }
stop_pid_file() { :; }
stop_installed_collector_processes() { :; }
stop_installed_updater_processes() { :; }
ps() { if [ '${mode}' = error ]; then return 1; fi; printf '100 node\\n101 zsh\\n'; }
is_node_process_name() { [ "$1" = node ]; }
process_matches_installed_entry() { [ '${mode}' = survivor ] && [ "$1" = 100 ]; }
cmd_stop`);
    expect(result.status === 0, result.stderr).toBe(mode === 'unrelated');
    if (mode === 'error') expect(result.stderr).toContain('Cannot verify');
    if (mode === 'survivor') expect(result.stderr).toContain('100');
  });

  it.each([['installer', sh], ['service', cli]])('%s refuses foreign jobs and restores an unloaded updater', (_, source) => {
    const result = run(`
${bashFn(source, 'remove_pilot_launchagent')}
${bashFn(source, 'stop_pilot_launchagents')}
${bashFn(source, 'disable_pilot_systemd_pair')}
dir="$HOME/Library/LaunchAgents"
mkdir -p "$dir"
up=1
launchctl() {
  case "$1" in
    list) if [ "$2" = com.loongsuite-pilot.updater ] && [ "$up" = 0 ]; then return 113; fi; return 0 ;;
    unload) if [[ "$3" == *updater.plist ]]; then up=0; else return 5; fi ;;
    load) up=1; echo restored ;;
    *) echo foreign-job-modified; return 1 ;;
  esac
}
if stop_pilot_launchagents; then exit 2; fi
[ "$up" = 1 ]
touch "$dir/com.loongsuite-pilot.plist" "$dir/com.loongsuite-pilot.updater.plist"
if stop_pilot_launchagents; then exit 3; fi
[ "$up" = 1 ] && [ -f "$dir/com.loongsuite-pilot.updater.plist" ] || exit 4
touch "$dir/updater" "$dir/collector"
systemctl() { echo "$*"; [ "$*" != "disable --now collector" ]; }
if disable_pilot_systemd_pair "$dir" updater collector systemctl; then exit 5; fi`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Cannot verify ownership');
    expect(result.stdout).not.toContain('foreign-job-modified');
    expect(result.stdout).toContain('restored');
    for (const name of ['collector', 'updater']) {
      expect(result.stdout).toContain('enable ' + name + '\nis-enabled --quiet ' + name);
      expect(result.stdout).toContain('start ' + name + '\nis-active --quiet ' + name);
    }
  });

  it.each([['installer', sh], ['service', cli]])('%s restores only an active init.d updater if collector stop fails', (_, source) => {
    const result = run(`
${bashFn(source, 'stop_pilot_initd_pair')}
touch "$HOME/updater" "$HOME/collector"
run_init() {
    case "$1 $2" in
        */updater" status") [ "$up" = 1 ] ;;
        */updater" stop") up=0 ;;
        */collector" stop") return 1 ;;
        */updater" start") up=1; echo restored ;;
    esac
}
for initial in 1 0; do
    up=$initial
    if stop_pilot_initd_pair "$HOME/updater" "$HOME/collector" run_init; then exit 4; fi
    [ "$up" = "$initial" ] || exit 5
done`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('restored');
  });

  it('cancels only the queued Bash handoff for this installation', () => {
    const result = run(`
${bashFn(sh, 'stop_pilot_for_deploy')}
msg() { :; }
DATA_DIR="$HOME"
resolve_pilot_cli() { :; }
stop_pilot_autostart() { :; }
stop_one_pilot_pid_file() { :; }
handoff='bash -c sleep 10 && "$0" restart-updater '"$HOME/.local/bin/loongsuite-pilot"
ps() {
  if [ "$1" = -ww ]; then echo "$handoff"; return; fi
  echo "$(id -u) 711 bash $handoff"
  echo "$(id -u) 712 bash $handoff-other"
  echo "$(id -u) 713 bash sleep 10"
}
kill() { echo "cancelled $1"; }
stop_pilot_for_deploy`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('cancelled 711');
  });

  const stopLeftovers = setup => run(`
${bashFn(sh, 'stop_pilot_for_deploy')}
msg() { :; }
DATA_DIR="$HOME"
resolve_pilot_cli() { :; }
stop_pilot_autostart() { :; }
stop_one_pilot_pid_file() { :; }
mkdir -p "$HOME/my tools" "$HOME/.loongsuite-pilot/bin" "$HOME/.loongsuite-pilot/node/bin"
ln -s /bin/bash "$HOME/my tools/node"
ln -s /bin/bash "$HOME/.loongsuite-pilot/node/bin/node"
${setup}
stop_pilot_for_deploy`);

  // $HOME stands for the home folder of the test. The process name is separate
  // from the command line, as in the output of ps. The PID is above the limit
  // of Linux, so there is no /proc entry and the check uses the ps output.
  const stopWithProcess = (name, command) => stopLeftovers(`
ps() { echo "$(id -u) 99999999 ${name} ${command}"; }`);

  it.each([
    ['node', 'node $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['MainThread', 'node $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node-MainThread', 'node $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node-MainThread', '$HOME/my tools/node $HOME/.loongsuite-pilot/bin/updater-daemon.js'],
    ['MainThread', '/usr/bin/node-24 $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node-MainThread', '$HOME/.loongsuite-pilot/node/bin/node $HOME/.loongsuite-pilot/versions/1.0.0/dist/updater/index.js'],
  ])('keeps installed files while the Pilot process %s runs: %s', (name, command) => {
    const result = stopWithProcess(name, command);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Pilot process 99999999 is still running');
  });

  it.each([
    ['node-MainThread', 'node /tmp/inspect.js $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node', 'node /tmp/inspect.js $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node', 'node inspect.js $HOME/.loongsuite-pilot/bin/updater-daemon.js'],
    ['node', 'node-24 inspect.js $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node', 'node /tmp/inspect.js $HOME/.loongsuite-pilot/versions/1.0.0/dist/updater/index.js'],
    ['node', 'node $HOME/.loongsuite-pilot/inspect.js $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node', 'node $HOME/.loongsuite-pilot/inspect.js /tmp/dist/updater/index.js'],
    ['node', 'node /tmp/node24.js $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
    ['node', 'node /tmp/inspect.js /usr/bin/node $HOME/.loongsuite-pilot/bin/collector-daemon.js'],
  ])('ignores the process %s of another script which gets a Pilot path as an argument: %s', (name, command) => {
    const result = stopWithProcess(name, command);
    expect(result.status, result.stderr).toBe(0);
  });

  it('ignores a process with a Pilot path as its name and no arguments', () => {
    const result = stopWithProcess('node', '$HOME/.loongsuite-pilot/bin/collector-daemon.js');
    expect(result.status, result.stderr).toBe(0);
  });

  // A link to bash runs as a process with the name node. The link is removed
  // before the check, as after a Node update, so only /proc can show where the
  // path with a space ends.
  it.runIf(process.platform === 'linux').each([
    ['"$HOME/.loongsuite-pilot/bin/collector-daemon.js"', true],
    ['"$HOME/node24.js" "$HOME/.loongsuite-pilot/bin/collector-daemon.js"', false],
    ['"$HOME/node24.js" /usr/bin/node "$HOME/.loongsuite-pilot/bin/collector-daemon.js"', false],
  ])('reads the arguments of a running process from /proc: node %s', (args, isPilot) => {
    const result = stopLeftovers(`
echo 'kill -STOP $$' | tee "$HOME/node24.js" > "$HOME/.loongsuite-pilot/bin/collector-daemon.js"
"$HOME/my tools/node" ${args} &
pid=$!
trap 'kill -9 "$pid"' EXIT
until grep -q '^State:.T' "/proc/$pid/status"; do kill -0 "$pid"; sleep 0.1; done
rm "$HOME/my tools/node"
ps() { command ps -ww -o uid=,pid=,ucomm=,command= -p "$pid"; }`);
    expect(result.status, result.stderr).toBe(isPilot ? 1 : 0);
    expect(result.stderr.includes('is still running')).toBe(isPilot);
  });

  it('rejects a delayed restart during installation before reaching the service manager', () => {
    const result = run(`
${bashFn(cli, 'cmd_restart_updater')}
CACHE_DIR="$HOME/.loongsuite-pilot"
mkdir -p "$CACHE_DIR/installation-in-progress"
touch "$CACHE_DIR/installation-in-progress/$$"
clear_restart_failure() { :; }
write_restart_failure() { echo "$2"; }
cmd_restart_updater`);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('service-manager-refused');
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
