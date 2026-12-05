# 产品概览

[English](../overview.md) | 简体中文

LoongSuite Pilot 运行在开发者本机，用于采集支持的 AI Coding Agent 遥测数据。它适合需要统一查看 Agent 使用情况、模型调用、工具活动、token 用量和运行状态的团队。

## 核心能力

| 能力 | 说明 |
|------|------|
| Agent 发现 | 通过本地路径和命令检测已安装的支持 Agent。 |
| 采集能力部署 | 为支持的 Agent 安装 Hook 或插件，必要时读取本地日志或会话文件。 |
| 活动归一化 | 将不同 Agent 的原生事件转换为统一的 GenAI 事件 Schema。 |
| 日志上报 | 将规范化事件输出到 JSONL、SLS 或 HTTP。 |
| Trace 上报 | 将 GenAI 会话和工具活动导出为 OTLP Trace。 |
| Token 用量 | 当源 Agent 暴露数据时，采集输入、输出、缓存读取和缓存写入 token。 |
| 工具活动 | 采集工具名称、参数、结果、耗时和错误信息。 |
| 隐私控制 | 支持在输出前脱敏密钥和个人敏感信息。 |
| 本地运维 | 管理后台服务、查看状态、使用内置本地 Dashboard，并支持版本回滚。 |

## 支持的 Agent

| Agent | 集成方式 | Trace 上报 | 日志上报 | Token 用量 | 对话 / 工具调用 |
|-------|----------|------------|----------|------------|----------------|
| Claude Code | Hook | Yes | Yes | Yes | Yes |
| [CodeBuddy IDE 国内版与国际版（macOS，实验性）](agents.md#codebuddy-ide) | 共用生命周期 Hook + IDE 原生会话 | Yes | Yes | 源端有数据时 | Craft 文本与工具 |
| Codex | Hook | Yes | Yes | Yes | Yes |
| Cursor | Hook | Yes | Yes | Yes | Yes |
| Cursor CLI | 复用 Cursor Hook | Yes | Yes | Yes | Yes |
| Grok Build | Hook + 本地 session 日志 | Yes | Yes | Yes | Yes |
| Hermes Agent | 原生目录插件 | Yes | Yes | Yes | Yes |
| Kimi Code（已验证 CLI） | 原生会话轮询 | Yes | Yes | Yes | 主 Agent |
| Kiro CLI | Hook / 本地 session 轮询 | Yes | Yes | No | Yes |
| MiMo Code | 插件注入 | Yes | Yes | Yes | Yes |
| OpenClaw | 插件注入 | Yes | Yes | Yes | Yes |
| OpenCode | 插件注入 | Yes | Yes | Yes | Yes |
| Pi Coding Agent | Extension 注入 | Yes | Yes | Yes | Yes |
| Qoder | Hook | Yes | Yes | Yes | Yes |
| Qoder CN | Hook | Yes | Yes | Yes | Yes |
| Qoder for JetBrains | 自动检测 | Yes | Yes | Yes | Yes |
| Qoder CLI | Hook / session polling | Yes | Yes | Yes | Yes |
| Qoder Work | Hook / 本地数据轮询 | Yes | Yes | Yes | Yes |
| Qoder Work CN | Hook / 本地数据轮询 | Yes | Yes | Yes | Yes |
| Qwen Code CLI | Hook | Yes | Yes | Yes | Yes |
| Qwen Work CN | Hook / 本地数据轮询 | Yes | Yes | Yes | Yes |
| TRAE CN | Hook + 本地会话数据 | Yes | Yes | Yes | Yes |
| Wukong | CLI API 轮询 | Yes | Yes | Yes | Yes |
| [WorkBuddy 国内版 / WorkBuddy AI 国际版](agents.md#workbuddy-国内版与国际版) | Hook 唤醒 + 本地 transcript 监听/轮询 | Yes | Yes | Yes | 源端有数据时 |
| [豆包工作（macOS/Windows，实验性）](doubao-work.md) | 只读客户端日志 | 客户端轮次与本地工具 | 仅元数据 | No | No |

Kimi Code 采集读取 `$KIMI_CODE_HOME/sessions` 下共享的主 Agent 日志，默认目录为 `~/.kimi-code/sessions`。Pilot 从首次观察到的数据边界开始采集，跳过 fork 复制的历史，重启后从已保存的位置继续。已验证 CLI 2.7.2 和 wire 协议 1.5。桌面端和子 Agent 仍待验证。将 `agents.kimi-code-cli.captureMessageContent` 设为 `false` 后，仍会保留请求和工具调用 ID、时间和 token 用量。

重启后，Pilot 使用仍在保留期内的 Kimi JSONL 记录作为本地投递回执。如果源游标尚未推进，重启后的 HTTP 或 SLS 重试可能再次发送相同的事件 ID。接收结果不明确时也可能重发。

新 Qoder 桌面端复用 Qoder Hook 采集与 `agents.qoder` 配置。CLI 格式 transcript 以本轮原生用户记录的 `businessIdentity.product=app` 识别桌面端，兼容旧运行时的 Hook 产品标记；事件类型、OTLP `gen_ai.framework` 和 `gen_ai.agent.system` 均为 `qoder-app`。现有 CLI/IDE 的 system 保持 `qoder`，便于按 system 单独统计新版桌面端。

OpenClaw 集成支持 2026.3.8 及以上版本，自动识别版本；5.12 之前的模型调用时间通过旧版 Hook 推定。

### Windows Agent 明确支持情况

总体支持表描述的是 Pilot 的接入能力，不能直接作为操作系统兼容性矩阵。目前文档明确说明支持 Windows 的 Agent 如下：

| Agent | Windows 集成方式 | Trace 上报 | 日志上报 | Token 用量 | 对话 / 工具调用 | 使用条件 |
|-------|------------------|------------|----------|------------|-----------------|----------|
| Claude Code | Hook | 支持 | 支持 | 支持 | 支持 | — |
| Cursor | Hook | 支持 | 支持 | 支持 | 支持 | — |
| Qoder Work | Hook / 本地数据源 | 支持 | 支持 | 不支持 | 支持 | User 版本 |
| Qoder CLI | Hook | 支持 | 支持 | 不支持 | 支持 | — |
| Qoder IDE | Hook / 本地数据源 | 支持 | 支持 | 支持 | 支持 | Qoder 1.10.0 及以上 User 版本 |
| OpenCode | 插件注入 | 支持 | 支持 | 支持 | 支持 | — |
| WorkBuddy | Hook 唤醒 + 本地 transcript | 支持 | 支持 | 支持 | 支持 | WorkBuddy Desktop 5.3.5.0；Windows 11 安装态 E2E |

未列入此表的 Agent，表示当前没有明确的 Windows 支持声明，并不一定代表无法在 Windows 上运行。该矩阵参考[阿里云 AI Coding Agent 接入文档](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/ai-application-access-ai-coding-agent/)。Windows 环境要求与安装方法见[安装指南](installation.md)。

## 采集的数据

Pilot 关注对使用分析、审计和链路追踪有价值的活动：

- LLM 请求和响应。
- 用户会话、轮次和 Agent 中间步骤。
- 工具调用、工具结果、工具耗时和工具错误。
- 源 Agent 可提供时的 token 用量和费用相关字段。
- 模型 Provider 和模型名称。
- Git 仓库、分支和当前 workspace root。
- 主机和服务元数据。
- Agent 暴露的扩展上下文字段。

消息内容、工具参数和工具结果可能包含敏感信息。这些字段会进入上报链路，并可在输出前脱敏。详见[输出事件 Schema](output-event-schema.md)和[数据脱敏](masking.md)。

## 输出目标

Pilot 可以将同一份规范化事件流输出到多个目标：

| 目标 | 典型用途 |
|------|----------|
| JSONL | 本地备份、调试和离线查看。 |
| SLS | 阿里云日志服务中的集中检索、分析和告警。 |
| HTTP | 自定义采集网关或服务端。 |
| OTLP Trace | Trace 后端、APM 或 GenAI 可观测平台。 |

JSONL 默认关闭，包括未配置远端后端时。需要本地查看规范化事件时，设置 `jsonl.enabled: true`。

## 本地运行目录

默认数据目录：

```text
~/.loongsuite-pilot/
```

重要文件和目录：

| 路径 | 用途 |
|------|------|
| `config.json` | 主配置文件。 |
| `agent-control.json` | Agent 准入控制：`on`、`off` 或 `auto`。 |
| `deployed-agents.json` | 已部署 Hook 和插件的记录。 |
| `hooks/` | 已安装的 Hook 脚本。 |
| `plugins/` | 已安装的插件资产。 |
| `logs/output/` | 本地规范化 JSONL 输出。 |
| `logs/input-state.json` | 输入源偏移和 checkpoint。 |
| `logs/sls-failed-logs/` | 有容量上限的 SLS 失败诊断元数据，不包含失败 payload。 |
| `versions/` 和 `current` | 用于升级和回滚的版本目录与指针。 |

## 下一步

- 通过 [安装指南](installation.md) 安装 Pilot。
- 在 [配置总览](configuration.md) 了解全局配置。
- 在 [Agent 配置](agents.md) 选择采集哪些 Agent。
- 在 [本地 JSONL 输出](local-jsonl-output.md) 验证本地输出。
- 在 [SLS 输出](sls-output.md) 配置 SLS 上报。
- 在 [Trace 输出](trace-output.md) 配置 Trace 上报。
- 在 [HTTP 输出](http-output.md) 配置自定义 HTTP 上报。
- 在 [数据脱敏](masking.md) 配置密钥脱敏。
- 在 [输出事件 Schema](output-event-schema.md) 查看字段。
- 在 [Input 运行时指标](input-runtime-metrics.md) 了解读取、解析和标准事件产出的窗口统计。
- 在 [新 Agent 接入](agent-onboarding.md) 增加新的 Agent 支持。
