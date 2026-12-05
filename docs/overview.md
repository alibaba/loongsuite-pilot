# Product Overview

English | [简体中文](zh-CN/overview.md)

LoongSuite Pilot runs on a developer machine and collects telemetry from supported AI coding agents. It is designed for teams that need a consistent view of agent usage, model calls, tool activity, token consumption, and operational health without asking each agent to report in a different format.

## Core Capabilities

| Capability | What It Means |
|------------|---------------|
| Agent discovery | Detect installed supported agents from local paths and commands. |
| Collection deployment | Install hooks or plugins for supported agents, and watch local logs or session files when needed. |
| Activity normalization | Convert each agent's native events into one GenAI event schema. |
| Log reporting | Export normalized events to JSONL, SLS, or HTTP. |
| Trace reporting | Export GenAI conversations and tool activity as OTLP traces. |
| Token usage | Capture input, output, cache read, and cache creation tokens when the source agent exposes them. |
| Tool activity | Capture tool call names, arguments, results, durations, and errors when available. |
| Privacy controls | Mask secrets and personal sensitive data before output. |
| Runtime operations | Manage the background service, inspect status, use the built-in local dashboard, and rollback versions. |

## Supported Agents

| Agent | Integration | Trace Export | Log Export | Token Usage | Conversation / Tool Calls |
|-------|-------------|--------------|------------|-------------|---------------------------|
| Claude Code | Hook | Yes | Yes | Yes | Yes |
| [CodeBuddy IDE, CN and International (macOS, experimental)](agents.md#codebuddy-ide) | Shared lifecycle hooks + native IDE transcripts | Yes | Yes | When available | Craft text and tools |
| Codex | Hook | Yes | Yes | Yes | Yes |
| Cursor | Hook | Yes | Yes | Yes | Yes |
| Cursor CLI | Shared Cursor hook | Yes | Yes | Yes | Yes |
| Grok Build | Hook + local session logs | Yes | Yes | Yes | Yes |
| Hermes Agent | Native directory plugin | Yes | Yes | Yes | Yes |
| Kimi Code (CLI verified) | Native session polling | Yes | Yes | Yes | Main agent |
| Kiro CLI | Hook / local session polling | Yes | Yes | No | Yes |
| MiMo Code | Plugin injection | Yes | Yes | Yes | Yes |
| OpenClaw | Plugin injection | Yes | Yes | Yes | Yes |
| OpenCode | Plugin injection | Yes | Yes | Yes | Yes |
| Pi Coding Agent | Extension injection | Yes | Yes | Yes | Yes |
| Qoder | Hook | Yes | Yes | Yes | Yes |
| Qoder CN | Hook | Yes | Yes | Yes | Yes |
| Qoder for JetBrains | Detection-only | Yes | Yes | Yes | Yes |
| Qoder CLI | Hook / session polling | Yes | Yes | Yes | Yes |
| Qoder Work | Hook / local data polling | Yes | Yes | Yes | Yes |
| Qoder Work CN | Hook / local data polling | Yes | Yes | Yes | Yes |
| Qwen Code CLI | Hook | Yes | Yes | Yes | Yes |
| Qwen Work CN | Hook / local data polling | Yes | Yes | Yes | Yes |
| TRAE CN | Hook + local session data | Yes | Yes | Yes | Yes |
| Wukong | CLI API polling | Yes | Yes | Yes | Yes |
| [WorkBuddy (CN) / WorkBuddy AI (International)](agents.md#workbuddy-editions) | Hook wakeup + local transcript watch/poll fallback | Yes | Yes | Yes | When available |
| [Doubao Work (macOS/Windows, experimental)](doubao-work.md) | Read-only client logs | Client turns + local tools | Metadata only | No | No |

Kimi Code collection reads the shared main-agent journal under `$KIMI_CODE_HOME/sessions` (default `~/.kimi-code/sessions`). Pilot starts at the first observation of the source, skips history copied by forks, and keeps its position across restarts. Verification covers CLI 2.7.2 and wire protocol 1.5. The desktop runtime and subagents still need validation. Set `agents.kimi-code-cli.captureMessageContent` to `false` to retain request and tool IDs, timing, and token usage without capturing their content.

After restart, retained Kimi JSONL records serve as local delivery receipts. While the source cursor is pending, HTTP and SLS retries can resend the same stable event IDs after a restart or an ambiguous response.

OpenClaw integration supports 2026.3.8 or later with automatic version detection; releases before 2026.5.12 use inferred model-call timing.

### Documented Windows Agent Support

The general support table describes integration capabilities across Pilot and must not be interpreted as an operating-system compatibility matrix. The following agents are currently explicitly documented as supported on Windows:

| Agent | Windows Integration | Trace Export | Log Export | Token Usage | Conversation / Tool Calls | Requirement |
|-------|---------------------|--------------|------------|-------------|---------------------------|-------------|
| Claude Code | Hook | Yes | Yes | Yes | Yes | — |
| Cursor | Hook | Yes | Yes | Yes | Yes | — |
| Qoder Work | Hook / local data source | Yes | Yes | No | Yes | User edition |
| Qoder CLI | Hook | Yes | Yes | No | Yes | — |
| Qoder IDE | Hook / local data source | Yes | Yes | Yes | Yes | Qoder 1.10.0 or later, User edition |
| OpenCode | Plugin injection | Yes | Yes | Yes | Yes | — |
| WorkBuddy | Hook wakeup + local transcript | Yes | Yes | Yes | Yes | WorkBuddy Desktop 5.3.5.0; Windows 11 installed-product E2E |

Agents omitted from this table do not currently have an explicit Windows support statement; omission does not necessarily mean that the agent cannot run on Windows. This matrix follows the [Alibaba Cloud AI Coding Agent access guide](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/ai-application-access-ai-coding-agent/). See [Installation](installation.md) for Windows prerequisites and setup.

## Data Collected

Pilot focuses on activity that is useful for usage analysis, audit, and traceability:

- LLM requests and responses.
- User sessions, turns, and intermediate agent steps.
- Tool calls, tool results, tool duration, and tool errors.
- Token usage and cost-related fields when available.
- Model provider and model name.
- Git repository, branch, and current workspace root.
- Host and service metadata.
- Agent-specific extension fields when a source exposes additional context.

Message content, tool arguments, and tool results can contain sensitive information. These fields enter the reporting pipeline and can be masked before export. See the [Output Event Schema](output-event-schema.md) and [Data Masking](masking.md).

## Output Destinations

Pilot can fan out the same normalized event stream to multiple destinations:

| Destination | Typical Use |
|-------------|-------------|
| JSONL | Local backup, debugging, and simple offline inspection. |
| SLS | Centralized log analytics in Alibaba Cloud Log Service. |
| HTTP | Custom ingestion service or gateway. |
| OTLP Trace | Trace backend, APM, or GenAI observability platform. |

JSONL is disabled by default, including when no remote backend is configured. Set `jsonl.enabled` to `true` to write normalized events locally.

## Local Runtime

Default local data directory:

```text
~/.loongsuite-pilot/
```

Important files and directories:

| Path | Purpose |
|------|---------|
| `config.json` | Main user configuration. |
| `agent-control.json` | Per-agent admission control: `on`, `off`, or `auto`. |
| `deployed-agents.json` | Records deployed hooks and plugins. |
| `hooks/` | Installed hook scripts. |
| `plugins/` | Installed plugin assets. |
| `logs/output/` | Local normalized JSONL output. |
| `logs/input-state.json` | Input offsets and checkpoints. |
| `logs/sls-failed-logs/` | Bounded SLS failure metadata for diagnosis; no failed payloads. |
| `versions/` and `current` | Versioned runtime layout used for updates and rollback. |

## Where To Go Next

- Install Pilot with [Installation](installation.md).
- Configure outputs and agent selection in [Configuration Guide](configuration.md).
- Choose agents in [Agent Configuration](agents.md).
- Configure local output in [Local JSONL Output](local-jsonl-output.md).
- Configure SLS reporting in [SLS Output](sls-output.md).
- Configure trace reporting in [Trace Output](trace-output.md).
- Configure custom HTTP reporting in [HTTP Output](http-output.md).
- Configure secret masking in [Data Masking](masking.md).
- Review emitted fields in [Output Event Schema](output-event-schema.md).
- Add a new agent integration with [Agent Onboarding](agent-onboarding.md).
