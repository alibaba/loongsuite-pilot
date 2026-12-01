# Installation

English | [简体中文](zh-CN/installation.md)

Use this guide to install, verify, uninstall, or run LoongSuite Pilot from source.

## Prerequisites

- Node.js that can load `node:sqlite` (22.13+, 23.4+, or newer). On supported platforms the installer downloads a managed Node.js 22.22 runtime, so a preinstalled Node.js is not required. A system Node.js is accepted only when `require('node:sqlite')` succeeds. Node.js 18/20 and 22.0–22.12 / 23.0–23.3 are not enough. Linux musl (Alpine) and Windows ARM64 have no managed runtime and must supply a Node.js that meets this floor, plus `npm`.
- `npm`
- `curl` or `wget`
- PowerShell 5.1 or later on Windows

## Install From Public Package On Linux Or macOS

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

The installer detects supported agents, lets you choose which agents to monitor, deploys hooks/plugins, writes the local configuration, and starts the background service.

## Install From Public Package On Windows

Run PowerShell and install from the published Windows package:

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install
```

The Windows installer downloads `loongsuite-pilot.zip` by default. It stores data under `%USERPROFILE%\.loongsuite-pilot` and installs the `loongsuite-pilot` command under `%USERPROFILE%\.local\bin`. Open a new PowerShell window if the command is not found immediately after installation.

## Install With Common Options

Linux/macOS:

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install \
  --agents "claude-code,cursor,codex" \
  --userId "your-user-id" \
  --sls-endpoint "https://cn-hangzhou.log.aliyuncs.com" \
  --sls-project "my-project" \
  --sls-logstore "my-logstore" \
  --mask-mode all
```

Windows PowerShell:

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install `
  -Agents "claude-code,cursor,codex" `
  -UserId "your-user-id" `
  -SlsEndpoint "https://cn-hangzhou.log.aliyuncs.com" `
  -SlsProject "my-project" `
  -SlsLogstore "my-logstore" `
  -MaskMode all
```

On Windows Server or a multi-session desktop, an elevated `install -Scope AllUsers` puts the program and Node in Program Files\LoongSuitePilot. The answer file `%ProgramData%\LoongSuitePilot\allusers-answer.json` stores the organization settings, with `mode` set to `allusers`. The command also registers `HKLM\Software\Microsoft\Windows\CurrentVersion\Run`. Sessions that are already present, including disconnected ones, initialize immediately. Accounts with no session initialize at next logon. Initialization writes that user's directory and agent settings, then starts that user's collector. Those settings point at the shared hook scripts. It does not download Node again. The data directory and existing `userId` stay. The same answer revision does not initialize again on later logons. A new account uses its logon name as `userId`. The answer file under `%ProgramData%\LoongSuitePilot` is readable by local users, so use an organization reporting key. One SYSTEM auto-updater replaces that shared program and the single hook tree at `LoongSuitePilot\hooks`. After it publishes a build, logged-on accounts reload it and other accounts reload at next logon. Ordinary accounts do not update it themselves. Each account's collector repairs only its own agent settings. The SYSTEM updater restores the shared hook files. The answer field `hookTamperProtection` is written into that updater's own config and defaults to on. After a new version is published, the current updater process exits and a scheduled task starts the new one. Health checks, the status bar, and the startup hook sync read `current` from the shared program, so a user directory without that file is not reported as a broken version pointer. `upgrade -Scope AllUsers` still replaces the shared program manually. `uninstall -Scope AllUsers` removes the shared program and the Run entry, and does not delete per-user directories.

Installer options:

The Linux/macOS installer uses `--kebab-case` options. The Windows PowerShell installer uses the corresponding `-PascalCase` options, for example `--version` becomes `-Version` and `--data-dir` becomes `-DataDir`.

| Parameter | Description |
|-----------|-------------|
| `--version <ver>` | Install a specific version, for example `1.2.0`. |
| `--agents <list>` | Comma-separated agent list. Skips interactive selection. |
| `--all-agents` | Collect every agent. Does not write `enabled` gates; runtime treats missing `enabled` as on. Ignores `--agents`. Windows: `-AllAgents`. |
| `--multimodal-mode <mode>` | `none` / `input` / `output` / `all`. Writes that mode to selected `codex`, `qoder`, and `qwen-work-cn`; other existing supported agents get `none`. With `--all-agents`, non-`none` writes that mode onto `codex`, `qoder`, and `qwen-work-cn` and creates missing entries. `none` deletes. Omit to leave unchanged. Non-`none` requires the four SLS flags. |
| `--userId <id>` | Set user identity written to output events. |
| `--data-dir <path>` | Override data directory. Default is `~/.loongsuite-pilot`. |
| `--enable-status-bar-app <true\|false>` | Set automatic macOS menu bar startup during `install`. Omission preserves the existing setting; fresh installs default to enabled. Windows: `-EnableStatusBarApp <true\|false>` (stores the setting; the UI is macOS-only). |
| `--dashboard-port <port>` | Optional Dashboard port, an integer from `1` to `65535`. Defaults to `8765` on first install; preserves the existing port on reinstall when omitted. Windows: `-DashboardPort <port>`. |
| `--package-url <url>` | Install from a custom URL or local `file://` path. |
| `--sls-endpoint <url>` | SLS endpoint URL. |
| `--sls-project <name>` | SLS project name. |
| `--sls-logstore <name>` | SLS logstore name. |
| `--sls-ak-id <key>` | SLS Access Key ID for AK mode. |
| `--sls-ak-secret <key>` | SLS Access Key Secret for AK mode. |
| `--sls-api-key <key>` | SLS API Key for API Key mode. Cannot be combined with AK/SK flags. |
| `--mask-mode <mode>` | Data masking mode: `all`, `none`, or `custom`. |
| `--mask-types <list>` | Comma-separated mask types. Required when `--mask-mode custom`. |
| `--mask-replacement-mode <mode>` | Mask replacement format: `preview` (star-masked previews, default) or `placeholder` (fixed markers). If omitted, an existing setting is preserved; otherwise `preview` is used. Windows: `-MaskReplacementMode`. |
| `--interceptor-mode <mode>` | Local interception mode: `all` or `none`. `all` enables configured local file rules and ensures masking covers access keys, API keys, private keys, and database URLs, merging existing custom mask types. Mask mode `all` stays unchanged. Previous `custom` configurations disable interception; explicitly switch to `all` to enable configured rules. `--interceptor-types` is no longer accepted. |
| `--collect-log <true\|false>` | Enable or disable SLS log reporting. |
| `--collect-trace <true\|false>` | Enable or disable trace reporting. |
| `--cms-license-key <key>` | CMS or ARMS trace license key. |
| `--cms-endpoint <url>` | CMS or ARMS trace endpoint. |
| `--cms-workspace <name>` | CMS workspace value. |
| `--service-name-prefix <name>` | Service name prefix used by reporting backends. |
| `--system-service` | **Deprecated** — ignored. Init system is now auto-detected (systemd-user → systemd-system → init.d). |
| `--lang <lang>` | Output language: `zh` or `en`. |

For example, use port `9000` by appending `--dashboard-port 9000` (or `--dashboard-port=9000`) to the Linux/macOS install command, or `-DashboardPort 9000` to the Windows command. The installer writes `dashboard.port` to `config.json` before starting the service. The port option alone does not enable the dashboard. Invalid or missing port values stop installation before downloads or service changes.

### Collection after privileged initialization on Linux

`LOONGSUITE_PILOT_ROOT_TRIGGER=1` opts into root-triggered collection; it does not
elevate privileges and is independent of `--scope system`. For OpenClaw, Hermes
and DSH using an existing shared configuration root, a root collector can read
private event files produced by later unprivileged processes. Pilot preserves
the configuration owner's access and only shares its event directories. The
default installation behavior is unchanged when the variable is unset.
Set the variable consistently for the collector and participating Agent processes.
Use a shared Pilot runtime/data directory that participating UIDs can traverse
and read; a private root home is not a shared runtime directory.

Embedding launchers must preserve the business working directory and coordinate
with the existing collector; see [runtime bootstrap policies](runtime-bootstrap.md).

## Verify Installation

```bash
loongsuite-pilot status
loongsuite-pilot info
```

Local JSONL output is disabled by default. To inspect local events, set `"jsonl": { "enabled": true }` in `config.json` as described in [Local JSONL Output](local-jsonl-output.md), restart Pilot, and then check:

```bash
ls ~/.loongsuite-pilot/logs/output
```

On Windows:

```powershell
Get-ChildItem "$env:USERPROFILE\.loongsuite-pilot\logs\output"
```

## Service Management

```bash
loongsuite-pilot start
loongsuite-pilot stop
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
loongsuite-pilot token-usage
loongsuite-pilot rollback
```

The local dashboard is disabled by default. Start or stop it with:

```bash
loongsuite-pilot dashboard start       # use the saved port, or 8765 by default
loongsuite-pilot dashboard start 9999  # save and use port 9999
loongsuite-pilot dashboard stop
```

The commands save `dashboard.enabled` and the optional port in `config.json`.
They restart a running collector so the change takes effect; `start` also starts
the collector if it was stopped. `stop` leaves collection running. When enabled,
open the default address below, or use your configured port:

```text
http://127.0.0.1:8765/
```

The page reads `logs/metrics-summary.json` directly and does not run a second
aggregation pipeline.

### Start or stop the macOS menu bar app

To keep the menu bar closed from the first collector startup, add the option to the installation command:

```bash
bash /tmp/loongsuite-pilot-installer.sh install --enable-status-bar-app false
```

The installer writes `"enableStatusBarApp": false` to `config.json` before starting collection. Explicit `true` re-enables automatic startup; omission preserves the existing value. This option applies to `install`, including reinstall; `upgrade` preserves the saved configuration. Collection and the local Dashboard are unaffected. The runtime environment variable `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` still takes precedence over this setting.

The menu bar app starts with the collector by default. Quitting it leaves collection running, so another `loongsuite-pilot start` does not reopen it. Use:

```bash
loongsuite-pilot menubar start
```

This persists `"enableStatusBarApp": true` in the active `config.json`, starts only the menu bar app, and reuses an existing instance. Run it in your macOS desktop terminal without `sudo`. The collector must already be running; otherwise run `loongsuite-pilot start`, wait for startup, and retry. If `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` disables the app, unset it or set it to `true` first. Startup logs are in `logs/app-status-bar/` under your data directory.

To close only the menu bar app:

```bash
loongsuite-pilot menubar stop
```

Collection keeps running. This also works when the collector is stopped or the menu bar app is disabled, and succeeds if the app is already stopped. It persists `"enableStatusBarApp": false`, so the next collector startup leaves the app closed.

`LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` keeps higher priority than the file. An environment value that enables the app can override the persisted `false` on future Pilot starts; the command prints a warning when it detects this conflict.

After a source build, `node dist/index.js menubar start` and `node dist/index.js menubar stop` provide the same commands without installing a new launcher.

### macOS Dashboard shortcut

Shortcut installation is **opt-in**. Normal Pilot installation, upgrades and
service starts do not create shortcuts or modify the Dock. This is separate
from the menu bar app.

```bash
loongsuite-pilot dashboard shortcut install
loongsuite-pilot dashboard shortcut status
loongsuite-pilot dashboard shortcut uninstall
```

`install` creates a radar-icon web shortcut at
`~/Library/Application Support/LoongSuite Pilot/Shortcuts/LoongSuite Pilot Dashboard.webloc`
and adds it to the Dock's files area (beside Downloads/Trash, not the applications
area). Clicking it uses the default browser. No `.app` is compiled or signed;
there is no additional software dependency, background process, or service restart.
The command uses Pilot's existing Node runtime and macOS system tools.

The URL is read from `dashboard.port` in the active configuration at **shortcut
installation time**. The CLI honors `AGENT_DATA_COLLECTION_CONFIG` and the installed
custom data directory; missing/invalid ports use the collector's default of
`8765`. For example, port `9000` produces `http://127.0.0.1:9000/`.
A `.webloc` stores a URL, not executable code: after changing the port, restart
Pilot as usual and rerun `dashboard shortcut install` to update the shortcut.
Repeated installation keeps the existing Dock position and does not add duplicates.
Upgrades/startup never silently re-add a shortcut you removed.

`status` is a read-only terminal report of the shortcut file path, **stored target
URL**, and Dock presence. It is not a service-health check. `uninstall` removes only
the matching managed Dock entry and moves the matching shortcut file to Trash;
it does not uninstall Pilot. Run it before uninstalling Pilot itself, or remove
the shortcut manually afterwards. Copies/moved files are not managed.

Only shortcuts marked as Pilot-managed for the same configuration are replaced
or removed. Unrelated files, symbolic links, other configurations, and locked or
managed Dock layouts are preserved. If the file is already missing, an orphaned
Dock item is reported for manual removal. Dock changes are backed up in the
shortcut directory's `Backups` subdirectory; uninstall keeps these backups.
The Dock preference format is not a public Apple API: layout changes are checked
before/after writing, and unsupported layouts fail rather than being overwritten.
The Dock briefly refreshes when an entry or icon changes.

The web shortcut only stores a URL. It does not check whether Pilot is running
or whether another program has taken its port. Use `loongsuite-pilot status` to
check Pilot's status if the browser cannot open the expected page.

## Uninstall

Pilot leaves third-party legacy Codex OTel hooks, configuration, and the `~/.cache/opentelemetry.instrumentation.codex` directory untouched during startup and uninstall, including `--purge`.

Uninstall stops the service, removes installed files, and cleans the integrations written into agent configs (hook entries for Claude Code, Codex, Cursor, Qoder, Qwen, etc., and the injected plugin spec in OpenCode's config). Add `--purge` (`-Purge` on Windows) to also delete the local data directory.

Keep data on Linux/macOS:

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh uninstall
```

Remove installed files and local data on Linux/macOS:

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh uninstall --purge
```

Keep data on Windows:

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer uninstall
```

Remove installed files and local data on Windows:

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer uninstall -Purge
```

## Build And Run From Source

```bash
git clone https://github.com/alibaba/loongsuite-pilot.git
cd loongsuite-pilot
npm install
npm run build
node scripts/postinstall.js
node dist/index.js
```

This starts the collector in the foreground. On startup, Pilot reads agent definitions from `agents.d/`, auto-detects installed agents, and deploys collection capabilities for detected agents.

## Install A Local Build As A Service

```bash
bash deploy/package-opensource.sh
bash deploy/installer-opensource.sh --package-url "file://$(pwd)/loongsuite-pilot.tar.gz"
```

## Next Steps

- Choose agents in [Agent Configuration](agents.md).
- Configure local output in [Local JSONL Output](local-jsonl-output.md).
- Configure SLS reporting in [SLS Output](sls-output.md).
- Configure trace reporting in [Trace Output](trace-output.md).
- Configure secret masking in [Data Masking](masking.md).
