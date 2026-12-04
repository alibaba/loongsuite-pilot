# LoongSuite Pilot

![LoongSuite](docs/_assets/img/loongsuite-logo.png)

**面向 AI Coding Agent 的本地遥测采集器**

[![CI](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alibaba/loongsuite-pilot)](https://github.com/alibaba/loongsuite-pilot/releases/latest)
[![License](https://img.shields.io/github/license/alibaba/loongsuite-pilot)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.99.1%2B-orange?logo=rust)](https://www.rust-lang.org/)
[![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-enabled-4F62AD)](https://opentelemetry.io/)

[English](README.md) | **简体中文**

本分支开发面向 `dev/v2.0.0` 的 Rust 版 Pilot 2.0.0，尚未正式发布。Node.js 版 1.x 继续在 `main` 维护，背景见[迁移讨论](https://github.com/alibaba/loongsuite-pilot/issues/511)。

[概览](#概览) | [快速开始](#快速开始) | [文档](#文档) | [社区](#社区) | [参与贡献](#参与贡献)

---

## 概览

LoongSuite Pilot 是一个运行在开发者本机的 AI Coding Agent 遥测采集器。它可以发现本机已安装的支持 Agent，部署所需的 Hook 或插件，将不同 Agent 的活动数据归一化为统一的 GenAI 事件 Schema，并输出到本地日志、SLS、HTTP 或 Trace 后端。

<p align="center">
  <img src="docs/_assets/img/dashboard.png" alt="LoongSuite Pilot 本地 Dashboard" width="880">
  <br>
  <em>内置本地 Dashboard —— 一眼查看多 Agent Token、会话、请求、工具调用、模型、服务商和仓库活动。</em>
</p>

团队里常常会同时使用多个 AI Coding Agent，而每个 Agent 的本地数据格式、Hook 机制和日志结构都不一样。Pilot 提供一个统一的本机采集器，负责发现 Agent、采集活动、统一字段，并把数据送到适合分析、审计和可观测性的目标端。

Pilot 主要帮助回答这些问题：

- 当前哪些 Agent 正在被使用？
- 发生了哪些模型调用、会话、轮次和工具调用？
- 哪些 Agent 可以采集到 token 用量？
- 数据应该输出到哪里：本地文件、SLS、HTTP，还是 Trace？
- 敏感 Prompt、工具参数和密钥在上报前如何控制？

## 核心亮点

| 能力 | Pilot 做什么 |
|------|-------------|
| Agent 发现 | 通过本地路径和命令检测支持的 Agent。 |
| 采集能力部署 | 安装 Hook 或插件，并读取本地日志、会话或数据文件。 |
| 统一事件 Schema | 将 Agent 原生事件归一化为统一的 GenAI 事件字段。 |
| 多目标输出 | 支持 JSONL、阿里云 SLS、HTTP 和 OTLP Trace。 |
| 隐私控制 | 支持按 Agent 控制内容采集，并在输出前进行密钥脱敏。 |
| 本地运维 | 提供状态查看、重启、回滚和内置本地 Dashboard。 |

## Rust 版本的 Agent 支持状态

Rust 版支持 Qoder IDE 和 Qoder CLI。下表的「已验证」表示在 macOS arm64 上使用安装包和所列客户端验证过对应能力，不表示其他平台或客户端形态已支持。「JSONL」表示本地日志输出已验证；`No` 表示待验证。

完整版 Pilot 和云壳共用同一份 SDK 和原生 Hook 二进制，支持 Qoder IDE 和 Qoder CLI 拦截。

云壳 SDK 支持 Qoder 采集和拦截。完整版 Pilot 通过共享 SDK 采集 Codex rollout、补采中断回合并执行原生 Hook 裁决，用于开发验证。

| Agent | 集成方式 | Trace 上报 | 日志上报 | Token 用量 | 对话 / 工具调用 |
|-------|----------|------------|----------|------------|----------------|
| Claude Code | Hook（CLI，macOS arm64） | 已验证 | JSONL | 已验证 | 对话 |
| Codex | Hook | No | No | No | No |
| GitHub Copilot CLI | 原生插件 + transcript / 原生 OTel | No | No | No | No |
| Cursor | Hook | No | No | No | No |
| Cursor CLI | 复用 Cursor Hook | No | No | No | No |
| DeepSeek Harness | YAML patch 插件 + 本地 JSONL 轮询（macOS arm64） | 已验证 | JSONL | 已验证 | 对话 |
| Grok Build | Hook + 本地 session 日志 | No | No | No | No |
| Hermes Agent | 原生目录插件（macOS arm64） | 已验证 | JSONL | 已验证 | 对话及文件读取工具 |
| Kiro CLI | Hook / session 轮询 | No | No | No | No |
| MiMo Code | 插件注入 | No | No | No | No |
| OpenClaw | 插件注入 | No | No | No | No |
| OpenCode | 插件注入 | No | No | No | No |
| Pi Coding Agent | Extension 注入（macOS arm64） | 已验证 | JSONL | 已验证 | 对话；SDK 已验证文件读取调用和结果 |
| Qoder | Hook | Yes | Yes | Yes | Yes |
| Qoder CN | Hook（应用随附 Worker，macOS arm64） | 已验证 | JSONL | 已验证 | 对话 |
| Qoder for JetBrains | 自动检测 | No | No | No | No |
| Qoder CLI | Hook / session polling | Yes | Yes | Yes | Yes |
| Qoder Work | Hook / 本地数据轮询 | No | No | No | No |
| Qoder Work CN | Hook / 本地数据轮询 | No | No | No | No |
| Qwen Code CLI | Hook | No | No | No | No |
| Qwen Work CN | Hook / 本地数据轮询 | No | No | No | No |
| Wukong | CLI API 轮询 | No | No | No | No |
| TRAE CN | 原生 Hook / 本地会话数据 | No | No | No | No |
| WorkBuddy | Hook 唤醒 + 本地 transcript 监听/轮询兜底 | No | No | No | No |
| [豆包工作（macOS/Windows，实验性）](docs/zh-CN/doubao-work.md) | 只读日志与执行元数据 | No | No | No | No |

Qoder CN 验证范围包括应用随附 Worker 的会话、原生 Stop Hook，以及升级、回滚和再次升级时的续采；不含桌面 UI 与独立 CLI。Claude Code、DeepSeek Harness 和 Hermes 仍使用原有生产者部署方式，采集由共享 SDK 承担。

维护者可参考 [OpenClaw 兼容性说明](docs/zh-CN/agents.md#openclaw-兼容性与生命周期)、[DeepSeek Harness 采集与生命周期](docs/zh-CN/agents.md#deepseek-harness-采集与生命周期)及[GitHub Copilot CLI 遥测说明](docs/zh-CN/copilot-native-telemetry.md)。

### Windows 支持状态

| Agent | Windows 集成方式 | Trace 上报 | 日志上报 | Token 用量 | 对话 / 工具调用 | 使用条件 |
|-------|------------------|------------|----------|------------|-----------------|----------|
| Claude Code | Hook | No | No | No | No | — |
| Cursor | Hook | No | No | No | No | — |
| Qoder Work | Hook / 本地数据源 | No | No | No | No | User 版本 |
| Qoder CLI | Hook | Yes | Yes | No | Yes | — |
| Qoder IDE | Hook / 本地数据源 | Yes | Yes | Yes | Yes | Qoder 1.10.0 及以上 User 版本 |
| OpenCode | 插件注入 | No | No | No | No | — |
| WorkBuddy | Hook 唤醒 + 本地 transcript | No | No | No | No | — |

Windows 环境要求和安装方法见[安装指南](docs/zh-CN/installation.md)。

Agent 定义位于 `agents.d/`。如需接入新的 Agent，请参考 [新 Agent 接入](docs/zh-CN/agent-onboarding.md)。

## 快速开始

前置要求：

- Pilot 安装包自带 Rust 原生二进制，collector、updater、CLI 和独立 Hook processor 不需要 Node.js、npm、Python 或 Rust 工具链。
- Linux/macOS 需要系统 Shell、`curl` 或 `wget`、`tar`；Windows 需要 PowerShell 5.1 或以上版本。
- Agent 自身的 JS/Python 插件运行时仍由 Agent 提供，不属于 Pilot 运行依赖。

本分支是 Rust 迁移版本。八平台目标不等于已完成平台验收；旧 OSS 安装入口不保证提供 Rust 包。请优先按[安装指南](docs/zh-CN/installation.md#rust-发行包与平台)选择同一 Release 的安装脚本、平台包和校验和，显式传入包地址。以下 OSS 命令仅适用于历史发布渠道。

从公开包安装：

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

验证服务状态：

```bash
loongsuite-pilot status
loongsuite-pilot info
```

本地 JSONL 输出默认关闭；如需写入 `~/.loongsuite-pilot/logs/output/`，请在 `config.json` 中设置 `"jsonl": { "enabled": true }`。

安装参数、卸载命令和源码运行方式见 [安装指南](docs/zh-CN/installation.md)。

## 配置 Pilot

配置优先级为：环境变量 > `~/.loongsuite-pilot/config.json` > 内置默认值。

根据你要做的事情选择文档：

| 任务 | 文档 |
|------|------|
| 选择采集哪些 Agent，控制内容采集策略 | [Agent 配置](docs/zh-CN/agents.md) |
| 自定义 Agent 名称和实例 | [自定义 `gen_ai.agent.name` 和 `agentteams.instance.id`](docs/zh-CN/custom-agent-identity.md) |
| 写入本地 JSONL 日志 | [本地 JSONL 输出](docs/zh-CN/local-jsonl-output.md) |
| 上报日志到 SLS | [SLS 输出](docs/zh-CN/sls-output.md) |
| 上报 OTLP Trace | [Trace 输出](docs/zh-CN/trace-output.md) |
| 将 Trace 上下文和资源属性传给 Claude Code 调用的 CLI | [Claude Code 下游 CLI 上下文传播](docs/zh-CN/claude-code-downstream-trace-propagation.md) |
| POST 到 HTTP 接口 | [HTTP 输出](docs/zh-CN/http-output.md) |
| 输出前进行密钥脱敏 | [数据脱敏](docs/zh-CN/masking.md) |
| 查看全局配置加载顺序和保留策略 | [配置总览](docs/zh-CN/configuration.md) |

### 上游 Trace 串联(可选)

把采集到的 agent span 挂到**上游** trace 下,使每一轮的 span 树重挂到上游 span。默认关闭,且全程 fail-open(绝不影响正常采集/上报)。

| 配置项 | 取值 | 默认 |
| ------ | ---- | ---- |
| `LOONGSUITE_PILOT_UPSTREAM_LINK`(环境变量)· `upstreamLink.enabled`(config.json) | `true` / `1` 开启;不设、`false` 或 `0` 关闭 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_TOOLS`(环境变量)· `upstreamLink.propagateToTools`(config.json) | 将 Trace 上下文和可选资源属性传给受支持的下游 CLI 工具调用 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_LLM`(环境变量)· `upstreamLink.propagateToLlm`(config.json) | 以 `traceparent` 请求头把 Trace 上下文转发给 LLM 网关(Claude Code) | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_GENERATE_TRACE_WHEN_MISSING`(环境变量)· `upstreamLink.generateTraceWhenMissing`(config.json) | 没有有效上游上下文时，为每个 turn 生成本地 Trace 上下文并继续传播 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_TTL_MS`(环境变量)· `upstreamLink.ttlMs`(config.json) | `acp-correlate` 文件清理 TTL(毫秒) | `86400000`(24 小时) |

开启后,上游 `traceparent` 经以下两种方案之一到达 Pilot,并在采集时 stamp 到记录(turn 打 `trace_id`、用户输入事件打 `parent_span_id`):

- **关联文件**(per-turn):调用方在发送 prompt 时,把 `{sessionId, contentHash, contentPrefix, traceparent}` 写入 `~/.loongsuite-pilot/acp-correlate/<sessionId>.jsonl`。串联与协议无关——唯一要求是 `sessionId` 等于 Pilot 采集该 turn 时的 `gen_ai.session.id`,且内容(hash 或前缀)能匹配采集到的用户文本。ACP client 天然满足(`session/new` 的 id 会贯穿采集),故 ACP 是主要场景。
- **环境变量**(agent 进程上的 `TRACEPARENT`):经 agent 的 hook 作用于该会话的第一个 turn。适用于调用方无法预先拿到 per-turn `sessionId` 的情况。

对于 Claude Code，同时开启 `upstreamLink.enabled` 和 `propagateToTools` 后，Pilot 会把上下文传给主 agent 的 `Bash` 调用。`PreToolUse(Bash)` hook 会预留 TOOL span id，在 Bash 命令前注入 `TRACEPARENT`（存在有效值时也注入 `TRACESTATE`），Stop hook 构建 TOOL span 时再复用同一个 id。可选开启 `generateTraceWhenMissing`，使没有上游上下文的 turn 也生成并传播本地 Trace。用户还可在启动 Claude Code 时设置 `LOONGSUITE_PILOT_RESOURCE_ATTRIBUTES`，Pilot 会将其映射为下游 CLI 可读取的标准 `OTEL_RESOURCE_ATTRIBUTES`。建议把 `upstreamLink` 开关写入 `config.json`；环境变量只对继承它的进程生效，单独执行 `loongsuite-pilot restart` 不会修改已运行 Claude Code 的 hook 环境。下游 CLI 需要自行提取 Trace Context 并配置 trace exporter；Go 探针可直接按 OpenTelemetry 标准读取资源属性。该能力全程 fail-open，当前不覆盖 ACP-only 下游 Trace 传播、subagent、PowerShell、MCP 和非 Bash 工具。

同时开启 `upstreamLink.enabled` 和 `propagateToLlm` 后，同一条 Trace 会延伸到 **LLM 网关**：Claude Code 的 fetch preload 会在发往网关的 `/v1/messages` 请求上注入 `traceparent`，trace-id 和 flags 原样透传，parent-id 替换为该次物理请求的 span id，使网关侧 span 挂在它之下。发生重试的调用会按 attempt 各自产生一个 LLM span，每个 attempt 通告自己的 span id，网关 span 因此挂在真正发出该请求的 attempt 之下。调用方自己已设置的 `traceparent` 绝不会被覆盖，整条路径 fail-open。

## 输出数据

| 后端 | 用途 |
|------|------|
| JSONL | 本地备份和调试查看，默认关闭，需显式开启。 |
| SLS | 上报到阿里云日志服务，支持 WebTracking、AK 和 API Key 模式。 |
| HTTP | 批量 POST 到自定义服务端。 |
| OTLP Trace | 将 GenAI 活动导出为 OpenTelemetry Trace。 |

Pilot 会对所有支持的 Agent 输出统一的 GenAI 事件 Schema。字段说明见 [输出事件 Schema](docs/zh-CN/output-event-schema.md)。

## 运行和运维

安装后可以使用 `loongsuite-pilot` 命令：

```bash
loongsuite-pilot start
loongsuite-pilot stop
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
loongsuite-pilot token-usage
loongsuite-pilot rollback
```

本地 Dashboard 默认关闭。执行 `loongsuite-pilot dashboard start` 可使用已配置的端口（默认
`8765`），执行 `loongsuite-pilot dashboard start 9999` 可指定端口；
`loongsuite-pilot dashboard stop` 会关闭页面服务，保留采集。这些命令会重启正在运行的
采集服务。页面直接读取采集服务生成的 `logs/metrics-summary.json`。

macOS 可按需执行 `loongsuite-pilot dashboard shortcut install`，创建带雷达图标的
Dashboard 网页快捷方式（`.webloc`），并添加到程序坞的文件区。普通安装和升级不会自动添加。
点击后用默认浏览器打开页面，不会启停 Pilot；修改端口后重新执行此命令即可更新网址。
详见[Dashboard 快捷方式](docs/zh-CN/installation.md#macos-dashboard-快捷方式)。

macOS 菜单栏 App：

在 macOS 上，Pilot 安装完成后会自动常驻菜单栏，无需额外命令。它实时展示 Token、会话、请求、工具调用数量，以及按 Agent 和 Provider 的分布，让你不用打开 Dashboard 也能随时掌握活动情况。

菜单栏中点击“退出”只会退出菜单栏，不会停止采集。需要重新打开时，执行：

```bash
loongsuite-pilot menubar start
```

请在 macOS 桌面用户的终端中执行，不要加 `sudo`。该命令不会重启采集服务；菜单栏已经运行时不会重复启动。采集服务需已启动。命令会向当前生效的 `config.json` 持久化 `"enableStatusBarApp": true`。

只关闭菜单栏可执行 `loongsuite-pilot menubar stop`，采集服务继续运行；菜单栏已退出时也会正常返回。命令会持久化 `"enableStatusBarApp": false`，下次启动采集服务时不会再自动打开菜单栏。

<p align="center">
  <img src="docs/_assets/img/menubar.jpg" alt="LoongSuite Pilot macOS 菜单栏 App" width="360">
</p>

环境变量 `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` 的优先级仍高于 `config.json`。如果它设置为禁用，需先取消或改为 `true` 才能执行 `menubar start`；如果它设置为启用，后续启动 Pilot 时仍可能覆盖 `menubar stop` 写入的配置。

## 文档

[用户手册](docs/zh-CN/README.md) - 安装、配置、运行和扩展 Pilot 的完整入口

[安装指南](docs/zh-CN/installation.md) - 安装、验证服务、卸载和源码运行

[配置参考](docs/zh-CN/configuration.md) - 全局配置加载、运行开关、保留策略和配置入口

[输出 Schema](docs/zh-CN/output-event-schema.md) - 标准事件名称、字段、Provider 和结束原因

[开发者指南](docs/zh-CN/agent-onboarding.md) - 为新的 AI Coding Agent 增加采集支持

## 开发

```bash
git clone https://github.com/alibaba/loongsuite-pilot.git
cd loongsuite-pilot
python3 scripts/build/prepare-rust-dependencies.py
cargo build --locked --release
./target/release/loongsuite-pilot --help
```

本地开发：

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --locked --all-features
```

工具链固定在 `rust-toolchain.toml`（1.99.1）。不带子命令运行二进制会启动采集并可能部署 Agent 配置；只查看帮助请使用 `--help`。

如需从本地构建包安装为后台服务，请参考[安装指南](docs/zh-CN/installation.md)。发布流程、CI 预算和暂缓测试见 [Rust 发布与测试优先级](docs/zh-CN/rust-release.md)。

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交变更前，请运行与 CI 一致的核心检查：

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo test --workspace --locked --all-features
```

如需增加新的 AI Coding Agent 支持，请先阅读[新 Agent 接入指南](docs/zh-CN/agent-onboarding.md)。Bug 和功能建议可通过 [GitHub Issues](https://github.com/alibaba/loongsuite-pilot/issues) 提交。

## 社区

欢迎反馈和建议，扫描下方二维码加入 LoongSuite Pilot 钉钉交流群。

| LoongSuite Pilot SIG |
|----|
| <img src="docs/_assets/img/loongsuite-pilot-sig-dingtalk.jpg" height="150"> |

## LoongSuite 生态

| 项目 | 定位 |
| ---- | ---- |
| [LoongCollector](https://github.com/alibaba/loongcollector) | 面向日志、指标、Trace、事件和 Profile 的高性能采集器。 |
| [LoongSuite Java](https://github.com/alibaba/loongsuite-java) | 面向 Java instrumentation 的共享 GenAI 遥测工具库。 |
| [LoongSuite Go](https://github.com/alibaba/loongsuite-go) | 面向 Go 应用的编译期自动埋点。 |
| [LoongSuite Python](https://github.com/alibaba/loongsuite-python) | 面向 Python 和 GenAI 应用的 OpenTelemetry 自动埋点。 |
| [LoongSuite JS](https://github.com/alibaba/loongsuite-js) | 面向 JavaScript AI Agent 的 OpenTelemetry 集成。 |
| [LoongSuite Pilot](https://github.com/alibaba/loongsuite-pilot) | 面向 AI Coding Agent 的本地遥测采集器。 |

## 许可证

Apache License 2.0 - 详见 [LICENSE](LICENSE)。
