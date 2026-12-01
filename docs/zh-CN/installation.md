# 安装指南

[English](../installation.md) | 简体中文

本文说明如何安装、验证、卸载 LoongSuite Pilot，或从源码运行。

Claude Agent SDK 使用自定义 `CLAUDE_CONFIG_DIR` 时，可在启动会话前执行 [`loongsuite-pilot inject`](claude-session-injection.md) 合并采集 Hook。

## 前置要求

- `curl` 或 `wget`
- Windows 下需要 PowerShell 5.1 或更高版本
- 能加载 `node:sqlite` 的 Node.js（22.13+、23.4+ 或更新版本）与 `npm`：在受支持平台上由安装器自动下载**托管 Node.js 22.22 运行时**（见下文），无需预装。系统 Node.js 只有在 `require('node:sqlite')` 成功时才会被接受；Node.js 18/20 以及 22.0–22.12 / 23.0–23.3 不够。Linux musl（Alpine）与 Windows ARM64 等没有托管运行时的平台，仍需自备满足该要求的 Node.js 与 `npm`

## 在 Linux 或 macOS 从公开包安装

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

安装器会检测支持的 Agent，让你选择要监控的 Agent，部署 Hook 或插件，写入本地配置，并启动后台服务。

部署 Qoder 或 Qoder CN 的 Hook 时，Pilot 会在客户端用户配置目录的 `.env` 中补齐 `QODER_EXPOSE_TOKEN_USAGE=1` 和 `QODERCN_EXPOSE_TOKEN_USAGE=1`。已有显式配置优先。部署完成后，完全退出并重新打开客户端，新的请求就会使用这些设置。

## 在 Windows 从公开包安装

打开 PowerShell，执行：

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install
```

Windows 安装器默认下载 `loongsuite-pilot.zip`。数据目录默认在 `%USERPROFILE%\.loongsuite-pilot`，命令入口安装到 `%USERPROFILE%\.local\bin`。如果安装后当前窗口里找不到 `loongsuite-pilot` 命令，重新打开一个 PowerShell 窗口即可。

### Windows 多用户登录补齐

普通 `install` 和 `upgrade` 仍然只处理当前账号。Windows Server 或无影这类多会话机器上，用提权 PowerShell 执行一次：程序和 Node 装到系统 Program Files 下的 `LoongSuitePilot`，并在 `HKLM\Software\Microsoft\Windows\CurrentVersion\Run` 写入登录入口。当时已经登录的账号马上初始化，当时没登录的账号下次登录时初始化。初始化只写这个用户自己的目录，不再下载 Node。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install -Scope AllUsers `
  -Agents "claude-code,cursor,codex" `
  -SlsEndpoint "https://cn-hangzhou.log.aliyuncs.com" `
  -SlsProject "my-project" `
  -SlsLogstore "my-logstore" `
  -SlsApiKey "org-api-key"
```

这条命令把程序装到系统 Program Files 下的 `LoongSuitePilot`。组织参数写到 `%ProgramData%\LoongSuitePilot\allusers-answer.json`，其中 `mode` 为 `allusers`，并登记上面的登录入口。当前已经有会话的账号（含远程断开未注销）会马上在自己的会话里初始化，不等下次登录。没有会话的账号下次登录时做同样的事。初始化读取企业参数，写入该用户自己的目录和 Agent 配置，再启动该用户自己的 collector。配置里的 hook 命令指向程序目录里的那一份脚本。已有 `userId` 和数据目录保留。同一次应答修订不会在之后每次登录都再做一遍。没有装过的账号 `userId` 用该登录账号。自动更新任务以 SYSTEM 运行，只更新 Program Files 里的那一份程序，以及固定路径 `LoongSuitePilot\hooks` 上的一份 hook 脚本。更新完成后，已经登录的账号会重新加载，其余账号在下次登录时加载。普通用户不各自更新。每个用户的 collector 只修复自己的 Agent 配置；公共 hook 脚本由 SYSTEM 的 updater 按清单写回。应答里的 `hookTamperProtection` 写入 SYSTEM updater 自己的配置，缺省开启。发布新版本后，这次更新进程退出，计划任务再拉起新的 updater。健康检查、状态栏和启动时的 hook 同步读取共享程序里的 `current`，用户目录里没有这个文件不会被当成版本指针损坏。手动升级仍用 `upgrade -Scope AllUsers`。

应答文件对本机用户可读，请使用组织共用的上报密钥。卸掉这份补齐、且不删除各用户目录：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer uninstall -Scope AllUsers
```

## 带常用参数安装

Linux/macOS：

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install \
  --agents "claude-code,cursor,codex" \
  --userId "your-user-id" \
  --sls-endpoint "https://cn-hangzhou.log.aliyuncs.com" \
  --sls-project "my-project" \
  --sls-logstore "my-logstore" \
  --mask-mode all
```

Windows PowerShell：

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

安装参数：

Linux/macOS 安装器使用 `--kebab-case` 参数；Windows PowerShell 安装器使用对应的 `-PascalCase` 参数，例如 `--version` 对应 `-Version`，`--data-dir` 对应 `-DataDir`。

| 参数 | 说明 |
|------|------|
| `--version <ver>` | 安装指定版本，例如 `1.2.0`。 |
| `--agents <list>` | 逗号分隔的 Agent 列表，跳过交互选择。 |
| `--all-agents` | 采集全部 Agent。不写 `enabled` 门禁，缺省即开。与 `--agents` 同时出现时忽略 `--agents`。Windows：`-AllAgents`。 |
| `--multimodal-mode <mode>` | `none` / `input` / `output` / `all`。已选的 `codex`、`qoder`、`qwen-work-cn` 写该模式，其他已有 supported 写 `none`。与 `--all-agents` 同用且非 `none` 时，`codex`、`qoder`、`qwen-work-cn` 都写该模式（没有条目则补上）。值为 `none` 则删除。不传不改。非 `none` 须带齐 SLS 四字段。 |
| `--userId <id>` | 设置写入输出事件的用户标识。 |
| `--data-dir <path>` | 覆盖数据目录，默认 `~/.loongsuite-pilot`。 |
| `--enable-status-bar-app <true\|false>` | 在 `install` 时设置是否自动启动 macOS 菜单栏。未传时保留已有配置，首次安装默认启用。Windows 对应 `-EnableStatusBarApp <true\|false>`（保存配置，菜单栏仅支持 macOS）。 |
| `--dashboard-port <port>` | 可选的 Dashboard 端口，取值为 `1–65535` 的整数。首次安装不指定时使用 `8765`；重新安装不指定时保留已有端口。Windows 对应 `-DashboardPort <port>`。 |
| `--package-url <url>` | 从自定义 URL 或本地 `file://` 路径安装。 |
| `--sls-endpoint <url>` | SLS endpoint。 |
| `--sls-project <name>` | SLS project。 |
| `--sls-logstore <name>` | SLS logstore。 |
| `--sls-ak-id <key>` | AK 模式的 Access Key ID。 |
| `--sls-ak-secret <key>` | AK 模式的 Access Key Secret。 |
| `--sls-api-key <key>` | API Key 模式的 SLS API Key，不能和 AK/SK 参数同时使用。 |
| `--mask-mode <mode>` | 脱敏模式：`all`、`none` 或 `custom`。 |
| `--mask-types <list>` | 逗号分隔的脱敏类型，`--mask-mode custom` 时必填。 |
| `--mask-replacement-mode <mode>` | 脱敏替换格式：`preview`（默认星号预览）或 `placeholder`（固定占位符）。不传时保留已有配置；已有配置也未指定时使用 `preview`。Windows 对应 `-MaskReplacementMode`。 |
| `--interceptor-mode <mode>` | 本地拦截模式：`all` 或 `none`。`all` 开启已配置的本地文件规则，并确保脱敏覆盖 AccessKey、API Key、私钥和数据库 URL，合并已有自定义脱敏类型。`mask.mode=all` 不变。旧 `custom` 配置会关闭拦截，启用已配置的规则需显式改为 `all`；不再接受 `--interceptor-types`。 |
| `--collect-log <true\|false>` | 开启或关闭 SLS 日志上报。 |
| `--collect-trace <true\|false>` | 开启或关闭 Trace 上报。 |
| `--cms-license-key <key>` | CMS 或 ARMS Trace license key。 |
| `--cms-endpoint <url>` | CMS 或 ARMS Trace endpoint。 |
| `--cms-workspace <name>` | CMS workspace 值。 |
| `--service-name-prefix <name>` | 上报后端使用的 service name 前缀。 |
| `--system-service` | **已废弃** — 忽略。Init 系统现在自动检测（systemd-user → systemd-system → init.d）。 |
| `--prefer-system-node` | 优先使用系统已安装的 Node.js，仅当系统 Node.js 缺失或无法加载 `node:sqlite`（需要 22.13+ 或 23.4+）时才下载托管运行时（默认行为是始终下载并固定托管运行时）。 |
| `--lang <lang>` | 输出语言：`zh` 或 `en`。 |

例如要使用 `9000` 端口，在 Linux/macOS 安装命令末尾加 `--dashboard-port 9000`（也支持 `--dashboard-port=9000`）；Windows 则加 `-DashboardPort 9000`。安装器会在启动服务前，将端口写入 `config.json` 的 `dashboard.port`，但只设置端口不会启用 Dashboard。传入非法端口或只写参数却没有提供值时，会在下载、修改服务之前报错退出。

## 托管 Node.js 运行时

为避免「用户环境删除/切换 node 导致采集中断」，安装器默认从 OSS 下载并固定一份**托管 Node.js 运行时**与**预编译 node_modules**，采集运行时不再依赖系统 node：

1. `ensure_managed_node`：按平台/架构下载 `node-v<版本>-<os>-<arch>` 包，校验 `SHASUMS256.txt` 后解压到 `<数据目录>/runtime/`，并把该 node 路径写入 `<数据目录>/node-bin`。macOS 会执行 `xattr -dr com.apple.quarantine` 去除隔离属性。
2. `ensure_node_modules`：按 app 版本 × 平台 × 架构下载预编译 `node_modules`（生产依赖是纯 JavaScript；SQLite 读取走 Node 内置 `node:sqlite`（22.13 / 23.4 起无需 `--experimental-sqlite`，托管运行时已满足）），校验后替换安装目录下的 `node_modules`。
3. 任一步失败都会回退到旧路径（`resolve_node` 找系统 node / `npm install --production --no-optional`）。系统 node 必须能加载 `node:sqlite`，否则安装直接失败并保留原版本可用的运行时，不会在 SQLite 不可用时装成成功。

平台覆盖与回退：

| 平台/arch | 托管 node | 托管 node_modules | 行为 |
|---|---|---|---|
| macOS arm64 / x64 | ✅ | ✅ | 托管下载 |
| Linux x64 / arm64（glibc） | ✅ | ✅ | 托管下载 |
| Windows x64 | ✅ | ✅ | 托管下载 |
| Linux musl（Alpine） | ❌ | ❌ | 回退系统 node + `npm install`。该 node 必须能加载 `node:sqlite`（22.13+ 或 23.4+），否则安装失败 |
| Windows ARM64 | ❌ | ❌ | 回退系统 node + `npm install`。该 node 必须能加载 `node:sqlite`（22.13+ 或 23.4+），否则安装失败 |

本地布局：

```text
~/.loongsuite-pilot/
├── node-bin                       # 固定的 node 路径（默认指向 runtime/ 下的托管 node）
└── runtime/
    └── node-v22.22.2-darwin-arm64/
        └── bin/node               # 托管运行时；daemon 与各 hook 的 fallback 首位
```

Windows 兼容两种产物布局：`bin\node.exe` 与官方 zip 的根目录 `node.exe`（优先前者）。

运行期自愈：`node-bin` 指向的路径失效时，collector 的自愈逻辑会优先重指 `runtime/` 下的托管 node（永不被 node 版本管理器删除）；各 hook 脚本的只读 fallback 也把托管 runtime 路径放在第一位。

环境变量覆盖（调试/内网镜像用）：

| 变量 | 说明 |
|------|------|
| `LOONGSUITE_PILOT_NODE_VERSION` | 托管 node 版本，默认 `22.22.2`。 |
| `LOONGSUITE_PILOT_NODE_DEPS_URL` | 托管 node 下载 base URL。 |
| `LOONGSUITE_PILOT_NODE_MODULES_URL` | 预编译 node_modules 下载 base URL。 |

诊断提示：安装日志出现 `下载托管 Node.js` / `Downloading managed Node.js` 即走托管路径；出现 `回退系统 node` / `falling back to system node` 说明托管下载失败或平台不受支持，随后会使用系统 node；`sha256 mismatch` 表示产物校验失败，已中止落盘并回退。

### Linux 下 root 初始化后的采集

`LOONGSUITE_PILOT_ROOT_TRIGGER=1` 显式启用 root 触发模式，不会提权，与
`--scope system` 相互独立。OpenClaw、Hermes、DSH 复用现有共享配置根时，
root Collector 可以读取后续普通用户进程生成的私有事件文件。Pilot 保留配置属主的访问权限，
仅共享自有事件目录；未设置该变量时保持默认安装行为。
Collector 和参与采集的业务 Agent 进程需要使用一致的该环境变量。
Pilot 运行时和数据目录需位于各参与 UID 均可读取、穿过的公共路径，不能使用仅 root 可访问的私有 home 作为公共运行目录。

嵌入 Pilot 的启动器需要保留业务工作目录，并复用已有 Collector，接入方式见
[公共启动协调模块](../runtime-bootstrap.md)。

## 验证安装

```bash
loongsuite-pilot status
loongsuite-pilot info
```

本地 JSONL 输出默认关闭。需要验证本地事件时，先按 [本地 JSONL 输出](local-jsonl-output.md) 在 `config.json` 中设置 `"jsonl": { "enabled": true }` 并重启，再查看：

```bash
ls ~/.loongsuite-pilot/logs/output
```

Windows 下使用：

```powershell
Get-ChildItem "$env:USERPROFILE\.loongsuite-pilot\logs\output"
```

## 服务管理

```bash
loongsuite-pilot start
loongsuite-pilot stop
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
loongsuite-pilot token-usage
loongsuite-pilot rollback
```

本地 Dashboard 默认关闭。可用以下命令手动启停：

```bash
loongsuite-pilot dashboard start       # 使用已保存的端口，未设置时使用 8765
loongsuite-pilot dashboard start 9999  # 保存并使用 9999 端口
loongsuite-pilot dashboard stop
```

命令会把 `dashboard.enabled` 和可选端口写入 `config.json`，并重启正在运行的采集服务；
`start` 在采集服务停止时也会启动它，`stop` 保留采集服务。启用后访问以下默认地址，
指定了其他端口时请替换端口：

```text
http://127.0.0.1:8765/
```

页面直接读取 `logs/metrics-summary.json`，不会另起一套聚合计算。

### 手动启动和停止 macOS 菜单栏

如果希望首次启动采集服务时就不显示菜单栏，在安装命令中添加：

```bash
bash /tmp/loongsuite-pilot-installer.sh install --enable-status-bar-app false
```

安装器会在启动采集服务前将 `"enableStatusBarApp": false` 写入 `config.json`。显式传 `true` 可恢复自动启动，不传则保留已有值。该参数用于 `install`，也适用于覆盖安装；`upgrade` 保留已保存的配置。采集服务和本地 Dashboard 的开关不受影响。运行时环境变量 `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` 仍优先于此配置。

菜单栏默认随采集服务启动。菜单栏里的“退出”只会关闭菜单栏，采集服务继续运行；此时再次执行 `loongsuite-pilot start` 不会重新打开菜单栏。请执行：

```bash
loongsuite-pilot menubar start
```

该命令会向当前生效的 `config.json` 持久化 `"enableStatusBarApp": true`，然后只启动菜单栏，不会重启采集服务；菜单栏已运行时会提示现有进程，不重复启动。请在 macOS 桌面用户的终端执行，不要使用 `sudo`。

如果提示采集服务未运行，请先执行 `loongsuite-pilot start`，等服务启动完成后重试。如果设置了 `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP=false`，需先取消或改为 `true`。启动失败时查看数据目录下的 `logs/app-status-bar/` 日志。

只关闭菜单栏、保留采集服务：

```bash
loongsuite-pilot menubar stop
```

采集服务未运行或菜单栏已被配置禁用时，也可用此命令清理残留的菜单栏进程；菜单栏已退出时会正常返回。命令会持久化 `"enableStatusBarApp": false`，下次启动采集服务时不会再自动打开菜单栏。

环境变量 `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` 的优先级仍高于配置文件。如果它设置为启用，后续启动 Pilot 时仍可覆盖持久化的 `false`；命令检测到冲突时会给出警告。

源码构建后也可执行 `node dist/index.js menubar start` 或 `node dist/index.js menubar stop`，无需安装新的系统命令。

### macOS Dashboard 快捷方式

快捷方式**按需安装**：普通安装、升级和启动 Pilot 都不会创建快捷方式或修改程序坞。
它与菜单栏 App 相互独立。

```bash
loongsuite-pilot dashboard shortcut install
loongsuite-pilot dashboard shortcut status
loongsuite-pilot dashboard shortcut uninstall
```

`install` 会创建带雷达图标的网页快捷方式：
`~/Library/Application Support/LoongSuite Pilot/Shortcuts/LoongSuite Pilot Dashboard.webloc`，
并添加到程序坞的文件区（下载、废纸篓这一侧，不能放在应用区）。点击后使用默认浏览器打开。
不生成或编译 `.app`，不需要额外安装软件，不增加后台进程，也不会重启 Pilot。
安装命令只使用 Pilot 已有的 Node 和 macOS 自带工具。

网址在**执行快捷方式安装命令时**读取配置中的 `dashboard.port`，支持
`AGENT_DATA_COLLECTION_CONFIG` 和安装时的自定义数据目录；端口缺失或不合法时，
与采集服务一样使用 `8765`。例如配置端口 `9000`，生成的网址就是
`http://127.0.0.1:9000/`。
`.webloc` 保存的是网址，不会执行读取配置的代码。因此修改端口并重启 Pilot 后，
需要再执行一次 `dashboard shortcut install` 更新网址；重复安装会保留原来的程序坞位置，
不会重复添加。用户移除的入口也不会在升级或启动时被自动加回来。

`status` 只在终端显示快捷文件位置、**文件里保存的目标网址**和是否已添加到程序坞，
不是服务健康检查。`uninstall` 只移除对应程序坞入口，并把受管理的快捷文件移到废纸篓，
不会卸载 Pilot。建议卸载 Pilot 本体前先执行此命令；之后也可以手动删除快捷文件和入口。
自行移动或复制的文件不受命令管理。

仅更新或移除带 Pilot 管理标记、且属于同一配置路径的快捷方式；不覆盖同名用户文件、
符号链接或另一套配置的快捷方式，不修改被管理策略锁定的程序坞。若快捷文件已经丢失，
会提示手动移除残留入口。修改程序坞前会把布局备份到快捷目录的 `Backups` 子目录，
卸载快捷方式时保留备份。程序坞配置格式不是 Apple 公开接口，因此会在写入前后检查布局，
遇到不支持的格式直接报错，不覆盖原布局。入口或图标变化时程序坞会短暂刷新。

网页快捷方式只保存网址，不会判断 Pilot 是否正在运行，也不会识别端口是否被其他程序占用。
浏览器无法打开预期页面时，可用 `loongsuite-pilot status` 检查 Pilot 状态。

## 卸载

Pilot 启动和卸载时保留第三方旧 Codex OTel Hook、配置及 `~/.cache/opentelemetry.instrumentation.codex` 目录，`--purge` 也不删除这些资产。

卸载会停止服务、删除已安装文件，并清理写入各 agent 配置中的接入内容（Claude Code、Codex、Cursor、Qoder、Qwen 等的 hook 条目，以及注入到 OpenCode 配置里的插件 spec）。加 `--purge`（Windows 为 `-Purge`）可一并删除本地数据目录。

Linux/macOS 保留数据：

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh uninstall
```

Linux/macOS 移除安装文件和本地数据：

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh uninstall --purge
```

Windows 保留数据：

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer uninstall
```

Windows 移除安装文件和本地数据：

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer uninstall -Purge
```

## 从源码构建并运行

```bash
git clone https://github.com/alibaba/loongsuite-pilot.git
cd loongsuite-pilot
npm install
npm run build
node scripts/postinstall.js
node dist/index.js
```

这会以前台方式启动 collector。启动时，Pilot 会读取 `agents.d/` 中的 Agent 定义，自动检测已安装 Agent，并为检测到的 Agent 部署采集能力。

## 将本地构建安装为服务

```bash
bash deploy/package-opensource.sh
bash deploy/installer-opensource.sh --package-url "file://$(pwd)/loongsuite-pilot.tar.gz"
```

## 下一步

- 在 [Agent 配置](agents.md) 选择 Agent。
- 在 [本地 JSONL 输出](local-jsonl-output.md) 验证本地输出。
- 在 [SLS 输出](sls-output.md) 配置 SLS 上报。
- 在 [Trace 输出](trace-output.md) 配置 Trace 上报。
- 在 [数据脱敏](masking.md) 配置密钥脱敏。
