# LoongSuite Pilot

**在本机查看 Claude Code、Codex 和 Cursor 各用了多少 Token。** Pilot 采集 AI 编程 Agent 的活动，在一个本地面板里展示各 Agent 和模型的 Token 用量，以及各代码仓库的活动。想排查某一轮的模型或工具调用，可以把调用链导出到 OpenTelemetry 后端。

[English](README.md) | **简体中文** · [快速开始](#快速开始) · [支持的 Agent](#支持的-agent) · [用户手册](docs/zh-CN/README.md)

[![CI](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/alibaba/loongsuite-pilot)](https://github.com/alibaba/loongsuite-pilot/releases/latest)

<a href="docs/_assets/img/dashboard.png"><img src="docs/_assets/img/dashboard.png" alt="本地面板按 Agent 展示 Token 用量和活动趋势" width="440"></a>

## 快速开始

**1. 安装 Pilot。** 按安装器提示，选一个你平时使用的 Agent，例如 Claude Code 或 Cursor。

**macOS 或 Linux**

```sh
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

**Windows** 用户请按 [PowerShell 安装步骤](docs/zh-CN/installation.md#在-windows-从公开包安装)操作，完成后打开新的 PowerShell 窗口。运行环境要求见[安装前置要求](docs/zh-CN/installation.md#前置要求)。

**2. 开启本地用量记录。** 在现有的 `~/.loongsuite-pilot/config.json`（Windows 为 `%USERPROFILE%\.loongsuite-pilot\config.json`）中，将 `jsonl.enabled` 设为 `true`，保留其他配置。面板从这些本地事件汇总用量。事件文件可能包含提示词和工具参数，详见 [JSONL 配置](docs/zh-CN/local-jsonl-output.md)和[数据脱敏](docs/zh-CN/masking.md)。

```json
{
  "jsonl": { "enabled": true }
}
```

**3. 启动面板，试一个新任务。**

```sh
loongsuite-pilot dashboard start
```

打开命令输出的本地地址（默认为 `http://127.0.0.1:8765/`）。重启刚才选中的 Agent，新建对话，让它总结一份 README。等这一轮结束、面板刷新后（默认约每分钟一次），在对应的 Agent 卡片上查看 Token 用量和会话数。也可以在终端运行 `loongsuite-pilot token-usage` 查看。

如果面板一直为空，运行 `loongsuite-pilot status`，并[检查 Agent 的采集状态](docs/zh-CN/agents.md#验证-agent-采集)。想看积累一段时间后的用法，可以读读[一位开发者如何用 Pilot 复盘 30 天的 500 个会话](https://github.com/higress-group/HiRoute/blob/main/news/2026-11-19-ai-coding-token-efficiency.zh-CN.md)。

## 支持的 Agent

Pilot 也支持 OpenCode、OpenClaw、Qoder、TRAE CN、WorkBuddy 等客户端。各 Agent 的 Token、Trace、工具调用和多模态采集能力见[完整支持矩阵](docs/zh-CN/overview.md#支持的-agent)。Windows 用户可按客户端和版本查看 [Windows 支持矩阵](docs/zh-CN/overview.md#windows-agent-明确支持情况)。

## 文档

| 我想做什么 | 对应文档 |
| --- | --- |
| 选择 Agent，控制采集内容 | [Agent 配置](docs/zh-CN/agents.md) · [数据脱敏](docs/zh-CN/masking.md) |
| 排查一轮任务中的模型和工具调用 | [OTLP Trace 导出和后端示例](docs/zh-CN/trace-output.md) · [逐轮关联上游 Trace](docs/zh-CN/upstream-trace-correlation.md) |
| 把事件送到自己的分析工具 | [JSONL](docs/zh-CN/local-jsonl-output.md) · [HTTP](docs/zh-CN/http-output.md) · [阿里云 SLS](docs/zh-CN/sls-output.md) · [事件字段](docs/zh-CN/output-event-schema.md) |
| 管理服务或从源码构建 | [安装与服务管理](docs/zh-CN/installation.md) · [配置参考](docs/zh-CN/configuration.md) |

## 参与贡献

欢迎在 [GitHub Issues](https://github.com/alibaba/loongsuite-pilot/issues) 反馈问题或提出接入需求。贡献新的 Agent 请参考[新 Agent 接入指南](docs/zh-CN/agent-onboarding.md)。提交代码前请运行 CI 使用的核心检查：

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## 社区

扫码加入 LoongSuite Pilot SIG 钉钉交流群。

<img src="docs/_assets/img/loongsuite-pilot-sig-dingtalk.jpg" alt="LoongSuite Pilot 钉钉交流群二维码" height="150">

LoongSuite 生态项目 · [LoongCollector](https://github.com/alibaba/loongcollector) · [LoongSuite Java](https://github.com/alibaba/loongsuite-java) · [LoongSuite Go](https://github.com/alibaba/loongsuite-go) · [LoongSuite Python](https://github.com/alibaba/loongsuite-python) · [LoongSuite JS](https://github.com/alibaba/loongsuite-js)

## 许可证

[Apache License 2.0](LICENSE)。
