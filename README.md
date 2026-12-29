# LoongSuite Pilot

![LoongSuite](docs/_assets/img/loongsuite-logo.png)

**Local telemetry collector for AI coding agents**

[![CI](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alibaba/loongsuite-pilot)](https://github.com/alibaba/loongsuite-pilot/releases/latest)
[![License](https://img.shields.io/github/license/alibaba/loongsuite-pilot)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-enabled-4F62AD)](https://opentelemetry.io/)

**English** | [简体中文](README.zh-CN.md)

[Overview](#overview) | [Platform Compatibility](#platform-compatibility) | [Quick Start](#quick-start) | [Documentation](#documentation) | [Community](#community) | [Contributing](#contributing)

---

## Overview

LoongSuite Pilot is a local telemetry collector for AI coding agents. It discovers supported agents on a developer machine, installs the required hooks or plugins, normalizes activity into a shared GenAI event schema, and exports logs or traces to your chosen backends.

<p align="center">
  <img src="docs/_assets/img/dashboard.png" alt="LoongSuite Pilot local dashboard" width="880">
  <br>
  <em>Built-in local dashboard — multi-agent token usage, sessions, requests, tools, models, providers, and repository activity at a glance.</em>
</p>

Development teams often use more than one AI coding agent, and each agent records activity in a different local format. Pilot gives teams one local collector that can discover those agents, collect their activity, normalize the data, and send it to destinations that are useful for analysis, audit, and observability.

Pilot is designed to answer practical questions:

- Which agents are being used?
- What model, session, turn, and tool activity happened?
- How much token usage is available from each agent?
- Where should the data be exported: local files, SLS, HTTP, or traces?
- How should sensitive prompts, tool arguments, and secrets be controlled before export?

## Highlights


| Capability               | What Pilot Does                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------- |
| Agent discovery          | Detects supported agents from local paths and commands.                            |
| Collection deployment    | Installs hooks or plugins and reads local logs, sessions, or data files.           |
| Unified event schema     | Normalizes agent-native events into a shared GenAI schema.                         |
| Multi-destination output | Exports to JSONL, Alibaba Cloud SLS, HTTP, and OTLP trace backends.                |
| Privacy controls         | Supports secret masking before output.                                                |
| Local operations         | Provides service status, restart, rollback, and a built-in local dashboard. |


## Supported Agents

### Platform Compatibility

✅ **Supported** means Pilot supports collection from this client on this platform. ❌ **Unsupported** means the combination is outside the current support scope, including combinations awaiting confirmation. Use the Linux column when both Pilot and the client run inside WSL.

Support declarations and installed-product test results are tracked separately. See [collection capabilities](#collection-capabilities) for feature limits and the [platform catalog](docs/agent-platform-support.json) for evidence. CMS refers to the [Alibaba Cloud support guide](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/ai-application-access-ai-coding-agent/).

<!-- BEGIN agent-platform-support -->
| Agent / client | macOS | Linux | Windows |
| --- | :---: | :---: | :---: |
| Antigravity App | ✅ | ✅ | ✅ |
| Antigravity IDE (new) | ✅ | ✅ | ✅ |
| Antigravity CLI (agy) | ✅ | ✅ | ✅ |
| Claude Code CLI | ✅ | ✅ | ✅ |
| CodeBuddy CLI / plugins | ✅ | ✅ | ✅ |
| CodeBuddy IDE (CN) | ✅ | ❌ | ❌ |
| CodeBuddy IDE (International) | ✅ | ❌ | ❌ |
| Codex CLI | ✅ | ✅ | ✅ |
| Codex Desktop | ✅ | ✅ | ✅ |
| Codex IDE extension | ✅ | ✅ | ✅ |
| Cursor IDE | ✅ | ✅ | ✅ |
| Cursor CLI | ✅ | ✅ | ✅ |
| DeepSeek Harness | ✅ | ✅ | ✅ |
| Doubao App | ✅ | ❌ | ✅ |
| Doubao Work | ✅ | ❌ | ✅ |
| GitHub Copilot CLI | ✅ | ✅ | ✅ |
| Grok Build | ✅ | ✅ | ✅ |
| Hermes Agent | ✅ | ✅ | ✅ |
| Kiro CLI | ✅ | ✅ | ❌ |
| MiMo Code | ✅ | ✅ | ✅ |
| OpenClaw | ✅ | ✅ | ✅ |
| OpenCode | ✅ | ✅ | ✅ |
| Pi Coding Agent | ✅ | ✅ | ✅ |
| Qoder IDE | ✅ | ✅ | ✅ |
| Qoder CLI | ✅ | ✅ | ✅ |
| Qoder Desktop | ✅ | ✅ | ✅ |
| Qoder CN IDE | ✅ | ✅ | ✅ |
| Qoder CN CLI | ✅ | ✅ | ✅ |
| Qoder CN Desktop | ✅ | ✅ | ✅ |
| Qoder for JetBrains | ✅ | ✅ | ❌ |
| Qoder Work | ✅ | ✅ | ✅ |
| Qoder Work CN | ✅ | ✅ | ✅ |
| Qwen Code CLI | ✅ | ✅ | ✅ |
| Qwen Work CN | ✅ | ✅ | ✅ |
| trae-agent CLI | ✅ | ✅ | ✅ |
| TRAE CN IDE | ✅ | ✅ | ✅ |
| WorkBuddy (CN) | ✅ | ✅ | ✅ |
| WorkBuddy AI (International) | ✅ | ✅ | ✅ |
| Wukong | ✅ | ✅ | ❌ |
<!-- END agent-platform-support -->

- On Linux, Pilot collects WorkBuddy AI (International) sessions from local transcripts under `~/.workbuddy-ai/projects/`. The [WorkBuddy AI installation guide](https://www.workbuddy.ai/docs/workbuddy/index.html) currently lists Windows and macOS.
- On Windows, Qwen Code CLI may need PowerShell for hooks, GitHub Copilot CLI needs manual native OTel setup for token usage, and OpenClaw may need an explicit CLI path. See [Windows CLI setup and tested versions](docs/agents.md#windows-cli-collection).
- Grok Build support is version-specific. On Windows, Pilot captured some calls with 1.0.30 and no events with 2.0.21.
- On Windows, Qoder IDE requires User edition 1.10.0 or later and Qoder Work requires User edition. Qoder Work and Qoder CLI do not report token usage on Windows.
- [WorkBuddy CN 5.3.5.0](docs/agents.md#workbuddy-editions) passed installed-product end-to-end testing on Windows 11. This result covers the CN edition only.
- CodeBuddy IDE, Doubao Work and Doubao App are experimental. Support covers the capabilities listed below. See [Installation](docs/installation.md) for platform prerequisites.

### Collection Capabilities

| Agent         | Integration               | Trace Export | Log Export | Token Usage | Conversation / Tool Calls | Multimodal |
| ------------- | ------------------------- | ------------ | ---------- | ----------- | ------------------------- | ---------- |
| Antigravity App / new IDE | Read-only SQLite + transcript | Yes | Yes | Yes | Yes | Yes (Opt-in) |
| Antigravity CLI (`agy`) | Read-only SQLite + transcript | Yes | Yes   | Yes         | Yes                       | Yes (Opt-in) |
| Claude Code   | Hook                      | Yes          | Yes        | Yes         | Yes                       | No         |
| [CodeBuddy IDE, CN and International (macOS, experimental)](docs/agents.md#codebuddy-ide) | Shared lifecycle hooks + native IDE transcripts | Yes | Yes | When available | Craft text and tools | No |
| Codex         | Hook + local transcript   | Yes          | Yes        | Yes         | Yes                       | Yes (Opt-in) |
| GitHub Copilot CLI | Native plugin + transcript / native OTel | Yes | Yes | Yes (native OTel) | Yes | No |
| Cursor IDE    | Hook                      | Yes          | Yes        | Yes         | Yes                       | No         |
| Cursor CLI    | Shared Cursor hook        | Yes          | Yes        | Yes         | Yes                       | No         |
| DeepSeek Harness | YAML patch plugin + local JSONL polling | Yes | Yes | Yes | Yes | No |
| Grok Build    | Hook + local session logs | Yes          | Yes        | Yes         | Yes                       | No         |
| Hermes Agent  | Native directory plugin   | Yes          | Yes        | Yes         | Yes                       | No         |
| Kiro CLI      | Hook / session polling    | Yes          | Yes        | No          | Yes                       | No         |
| MiMo Code     | Plugin injection          | Yes          | Yes        | Yes         | Yes                       | No         |
| OpenClaw      | Plugin injection          | Yes          | Yes        | Yes         | Yes                       | No         |
| OpenCode      | Plugin injection          | Yes          | Yes        | Yes         | Yes                       | No         |
| Pi Coding Agent | Extension injection     | Yes          | Yes        | Yes         | Yes                       | No         |
| Qoder IDE     | Hook                      | Yes          | Yes        | Yes         | Yes                       | Yes (Opt-in) |
| Qoder CN      | Hook                      | Yes          | Yes        | Yes         | Yes                       | Yes (CLI image input, opt-in) |
| Qoder for JetBrains | Detection-only      | Yes          | Yes        | Yes         | Yes                       | No         |
| Qoder CLI     | Hook / session polling    | Yes          | Yes        | Yes         | Yes                       | Yes (Opt-in) |
| Qoder Work    | Hook / local data polling | Yes          | Yes        | Yes         | Yes                       | No         |
| Qoder Work CN | Hook / local data polling | Yes          | Yes        | Yes         | Yes                       | No         |
| Qwen Code CLI | Hook                      | Yes          | Yes        | Yes         | Yes                       | No         |
| Qwen Work CN  | Hook / local data polling | Yes          | Yes        | Yes         | Yes                       | Yes (Opt-in) |
| trae-agent    | Native trajectory polling | Yes          | Yes        | Yes         | Yes                       | No |
| TRAE CN       | Hook + local session data | Yes          | Yes        | Yes         | Yes                       | No |
| Wukong        | CLI API polling           | Yes          | Yes        | Yes         | Yes                       | No         |
| [WorkBuddy (CN) / WorkBuddy AI (International)](docs/agents.md#workbuddy-editions) | Hook wakeup + local transcript watch/poll fallback | Yes | Yes | Yes | When available | No |
| [Doubao Work (macOS/Windows, experimental)](docs/doubao-work.md) | Read-only logs + execution metadata | Client turns, local tools + native sandbox executions | Metadata only | No | No | No |
| [Doubao App (experimental)](docs/doubao-work.md) | Read-only logs, work trajectories and chat task store | Client turns, text chat + work-mode local tools/executions | Client events and available I/O | No | Text chat and work-mode content | No |

GitHub Copilot CLI automatic deployment supports Bash and Zsh on Unix. On Windows, Pilot reads local transcripts and can use [manually configured native OTel files](docs/agents.md#windows-cli-collection) for per-call token usage. Subagents remain unsupported. See [telemetry details](docs/zh-CN/copilot-native-telemetry.md).

OpenClaw integration supports 2026.3.8 or later with automatic version detection. Before 2026.5.12, model-call timing is inferred from legacy hooks; see [compatibility details](docs/agents.md#openclaw-compatibility-and-lifecycle).

DeepSeek Harness (`dsh`) loads Pilot's observability plugin from its user-level
`cordis.patch.yml`. The integration captures native LLM, reasoning, tool, token,
and time-to-first-token events. See [Agent Configuration](docs/agents.md#deepseek-harness-collection-and-lifecycle)
for activation, source-log, disable, and uninstall behavior.

Agent definitions live in `agents.d/`. You can add new agents without changing the deployment framework; see [Agent Onboarding](docs/agent-onboarding.md).

## Quick Start

Prerequisites:

- Node.js that can load `node:sqlite` (22.13+, 23.4+, or newer). The installer downloads a managed Node.js 22.22 runtime on supported platforms; a system Node.js is accepted only when `require('node:sqlite')` succeeds. Node.js 18/20 and 22.0–22.12 / 23.0–23.3 are not enough.
- `npm`
- `curl` or `wget`
- PowerShell 5.1 or later on Windows

Install from the public package on Linux or macOS:

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

Install from the public package on Windows:

```powershell
$installer = "$env:TEMP\loongsuite-pilot-installer.ps1"
Invoke-WebRequest `
  -Uri "https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.ps1" `
  -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer install
```

Verify the service:

```bash
loongsuite-pilot status
loongsuite-pilot info
```

Local JSONL output is disabled by default. To write to `~/.loongsuite-pilot/logs/output/` on Linux/macOS or `%USERPROFILE%\.loongsuite-pilot\logs\output\` on Windows, set `"jsonl": { "enabled": true }` in `config.json`.

For installer options, uninstall commands, and source builds, see [Installation](docs/installation.md).

## Configure Pilot

Configuration is loaded in this order: environment variables, then `~/.loongsuite-pilot/config.json`, then built-in defaults.

Start with the guide that matches what you want to change:


| Task                                             | Guide                                            |
| ------------------------------------------------ | ------------------------------------------------ |
| Choose agents                                    | [Agent Configuration](docs/agents.md)            |
| Write local JSONL logs                           | [Local JSONL Output](docs/local-jsonl-output.md) |
| Report logs to SLS                               | [SLS Output](docs/sls-output.md)                 |
| Report OTLP traces                               | [Trace Output](docs/trace-output.md)             |
| Link Claude Code LLM and gateway spans and capture TTFT | [Claude Code model gateway tracing](#claude-code-model-gateway-tracing) |
| POST events to HTTP                              | [HTTP Output](docs/http-output.md)               |
| Mask secrets before output                       | [Data Masking](docs/masking.md)                  |
| See global config loading and retention settings | [Configuration Guide](docs/configuration.md)     |


### Upstream Trace Linking (optional)

Link collected agent spans to an **upstream** trace so each turn's span tree reparents under the upstream span. Disabled by default, and fully fail-open (never affects normal collection/reporting).

| Setting | Values | Default |
| ------- | ------ | ------- |
| `LOONGSUITE_PILOT_UPSTREAM_LINK` (env) · `upstreamLink.enabled` (config.json) | `true` / `1` to enable; unset, `false`, or `0` to disable | disabled |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_TOOLS` (env) · `upstreamLink.propagateToTools` (config.json) | propagate trace context and optional resource attributes to supported CLI tool calls | disabled |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_GENERATE_TRACE_WHEN_MISSING` (env) · `upstreamLink.generateTraceWhenMissing` (config.json) | generate and propagate a per-turn local trace context when no valid upstream context is available | disabled |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_TTL_MS` (env) · `upstreamLink.ttlMs` (config.json) | cleanup TTL in ms for `acp-correlate` files | `86400000` (24h) |

When enabled, the upstream `traceparent` reaches Pilot via one of two schemes and is stamped onto collected records (`trace_id` on the turn, `parent_span_id` on the user-input event):

- **Correlation file** (per-turn): the caller writes `{sessionId, contentHash, contentPrefix, traceparent}` to `~/.loongsuite-pilot/acp-correlate/<sessionId>.jsonl` when it sends a prompt. Linking is protocol-agnostic, but requires a supported collector/plugin that emits the turn's user-input event. `sessionId` must match the native `gen_ai.session.id` Pilot collects, and the content hash or prefix must match that input. OpenClaw and Hermes require the collector fixes in [PR #508](https://github.com/alibaba/loongsuite-pilot/pull/508); Hermes also requires updating its deployed Pilot plugin and restarting Hermes. See the [per-turn setup and deployment requirements](docs/zh-CN/upstream-trace-correlation.md). ACP clients satisfy this naturally (the `session/new` id flows into collection), so ACP is the primary case.
- **Environment** (`TRACEPARENT` on the agent process): applied to the session's first turn only when a supported Pilot hook calls `recordUpstreamContextOnce` to write a session record. The OpenClaw and Hermes plugins do not read `TRACEPARENT` directly. Use this scheme with a supported hook when the caller cannot obtain a per-turn `sessionId` up front.

For Claude Code, enabling both `upstreamLink.enabled` and `propagateToTools` passes context into main-agent `Bash` calls. Pilot's `PreToolUse(Bash)` hook reserves the TOOL span id, prepends `TRACEPARENT` (and valid `TRACESTATE`, when present) to the Bash command, then reuses that id when the Stop hook builds the TOOL span. Optionally enable `generateTraceWhenMissing` so turns without upstream context generate and propagate a local trace. Set `LOONGSUITE_PILOT_RESOURCE_ATTRIBUTES` on the Claude Code process to have Pilot map it to standard `OTEL_RESOURCE_ATTRIBUTES` for the downstream CLI. Prefer `config.json` for the `upstreamLink` switches: environment variables affect only processes that inherit them, and `loongsuite-pilot restart` alone does not change an already-running Claude Code hook environment. The downstream CLI must extract Trace Context and configure its own exporter. This capability is fail-open and currently does not cover ACP-only downstream trace propagation, subagents, PowerShell, MCP tools, or non-Bash tools.

### Claude Code model gateway tracing

**The native trace receiver is off by default.** Pilot already uses hooks and the transcript to [stream completed steps](docs/trace-output.md#claude-code-progress-during-a-turn), including tool calls and subagents. Enable [Claude Code native tracing](https://code.claude.com/docs/en/monitoring-usage#traces-beta) to capture time to first token (TTFT) or link model gateway spans.

Claude Code sends W3C `traceparent` on model requests and exports native spans to Pilot on the same host. Pilot matches the session and request IDs against the transcript and reuses the native trace ID and LLM span ID. A gateway that honors W3C context can then attach its request span to the LLM. The old `upstreamLink.propagateToLlm` setting no longer injects headers.

> **Already using OpenTelemetry? Keep your existing exporter and skip step 2.** The example redirects traces, disables log and metric exporters, and may send existing OTLP credentials to the local receiver. Your collector can send a copy of Claude Code traces to the address in step 1 using uncompressed OTLP HTTP/JSON, up to 1 MiB per request. Avoid sending both trees to the same backend.

**1. Enable the Pilot receiver.** Configure [Pilot trace output](docs/trace-output.md) first. The receiver binds only to loopback. Use the standard path on a trusted host because other local processes can send data without authentication. Merge this into `~/.loongsuite-pilot/config.json` and run `loongsuite-pilot restart`.

```json
{
  "listeners": {
    "claude-code-log": {
      "nativeOtlpEndpoint": "http://127.0.0.1:15796/v1/traces"
    }
  }
}
```

**2. Enable Claude Code tracing.** Merge this into the user file `~/.claude/settings.json`, keeping existing hooks and other environment variables. Restart Claude Code. Both URLs must match. Agent SDK users can also pass these variables to the CLI subprocess.

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
    "CLAUDE_CODE_PROPAGATE_TRACEPARENT": "1",
    "OTEL_TRACES_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "none",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "http://127.0.0.1:15796/v1/traces",
    "OTEL_TRACES_EXPORT_INTERVAL": "500"
  }
}
```

**Verify.** Start a conversation and look for `gen_ai.response.time_to_first_token` on an LLM span. If the gateway exports to the same backend, its span should share the trace ID and have the LLM span ID as its parent. Pilot continues collecting the transcript if native spans are missing or late.

**Disable.** Remove the variables added in step 2 and restart Claude Code. Then remove `nativeOtlpEndpoint` and restart Pilot. Also remove the variables before uninstalling Pilot. Pilot leaves Claude Code telemetry settings untouched.


## Output Data


| Backend    | Use Case                                                                |
| ---------- | ----------------------------------------------------------------------- |
| JSONL      | Local backup and easy inspection. Disabled by default; enable explicitly. |
| SLS        | Alibaba Cloud Log Service reporting. Supports WebTracking, AK, and API Key modes. |
| HTTP       | POST batches to a custom endpoint.                                      |
| OTLP Trace | Export GenAI activity as OpenTelemetry traces.                          |


LoongSuite Pilot emits a normalized GenAI event schema across all supported agents. See [Output Event Schema](docs/output-event-schema.md) for event names, field definitions, provider values, finish reasons, and sensitivity notes for opt-in content fields.

## Operate Pilot

Use the `loongsuite-pilot` command after installation:

```bash
loongsuite-pilot start
loongsuite-pilot stop
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
loongsuite-pilot token-usage
loongsuite-pilot rollback
```

The local dashboard is disabled by default. Run `loongsuite-pilot dashboard start`
to enable it on port 8765, or `loongsuite-pilot dashboard start 9999` to choose a
port. Run `loongsuite-pilot dashboard stop` to disable it. These commands restart
a running collector; collection remains enabled. The page reads the collector-owned
`logs/metrics-summary.json` file directly.

On macOS, optionally run `loongsuite-pilot dashboard shortcut install` to create a
Dashboard `.webloc` shortcut with a radar icon and add it to the Dock's files area.
Normal installation and upgrades do not add shortcuts. It opens the configured
URL in your default browser without starting or stopping Pilot. After changing
the port, run the shortcut install command again. See [Dashboard shortcut](docs/installation.md#macos-dashboard-shortcut).

macOS menu bar app:

To disable automatic menu bar startup during installation, append `--enable-status-bar-app false` to the install command. This persists `enableStatusBarApp` in `config.json` before the collector starts. Omit the option to preserve the existing setting, or pass `true` to enable it. See the [installation guide](docs/installation.md#start-or-stop-the-macos-menu-bar-app).

On macOS, Pilot runs a menu bar app after installation by default. It shows live token, session, request, and tool counts, plus per-agent and per-provider breakdowns, so you can keep an eye on activity without opening the dashboard.

If you quit the menu bar app, reopen it without restarting collection:

```bash
loongsuite-pilot menubar start
```

Run this in your macOS desktop terminal without `sudo`. Pilot must already be running. The command persists `"enableStatusBarApp": true` in the active `config.json`; repeated calls reuse the running app.

To close only the menu bar app, run `loongsuite-pilot menubar stop`. Collection keeps running, and stopping an already closed app succeeds. The command persists `"enableStatusBarApp": false`, so the next collector startup leaves it closed.

<p align="center">
  <img src="docs/_assets/img/menubar.jpg" alt="LoongSuite Pilot macOS menu bar app" width="360">
</p>

The `LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP` environment variable still has higher priority than `config.json`. Unset a disabling value before `menubar start`; an enabling value can override the setting written by `menubar stop` on future Pilot starts.

## Documentation

[User Manual](docs/README.md) - Complete guide to installing, configuring, operating, and extending Pilot

[Installation Guide](docs/installation.md) - Install from package, verify service, uninstall, and run from source

[Configuration Reference](docs/configuration.md) - Global config loading, runtime switches, retention, and links to output and privacy setup

[Output Schema](docs/output-event-schema.md) - Normalized event names, fields, provider values, and finish reasons

[Developer Guide](docs/agent-onboarding.md) - Add support for a new AI coding agent

## Development

```bash
git clone https://github.com/alibaba/loongsuite-pilot.git
cd loongsuite-pilot
npm install
npm run build
node scripts/postinstall.js
node dist/index.js
```

For local development:

```bash
npm install
npm run build
npm run typecheck
npm test
```

For packaging and service installation from a local build, see [Installation](docs/installation.md).

## Contributing

Issues and pull requests are welcome. Before submitting a change, run the same core checks used by CI:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

To add support for another AI coding agent, start with the [Agent Onboarding Guide](docs/agent-onboarding.md). Report bugs and propose features through [GitHub Issues](https://github.com/alibaba/loongsuite-pilot/issues).

## Community

We are looking forward to your feedback and suggestions. Scan the QR code below to join the LoongSuite Pilot DingTalk group.

| LoongSuite Pilot SIG |
|----|
| <img src="docs/_assets/img/loongsuite-pilot-sig-dingtalk.jpg" height="150"> |

## LoongSuite Ecosystem

| Project | Role |
| ------- | ---- |
| [LoongCollector](https://github.com/alibaba/loongcollector) | High-performance collector for logs, metrics, traces, events, and profiles. |
| [LoongSuite Java](https://github.com/alibaba/loongsuite-java) | Shared GenAI telemetry utilities for Java instrumentation. |
| [LoongSuite Go](https://github.com/alibaba/loongsuite-go) | Compile-time auto-instrumentation for Go applications. |
| [LoongSuite Python](https://github.com/alibaba/loongsuite-python) | OpenTelemetry auto-instrumentation for Python and GenAI applications. |
| [LoongSuite JS](https://github.com/alibaba/loongsuite-js) | OpenTelemetry integrations for JavaScript AI agents. |
| [LoongSuite Pilot](https://github.com/alibaba/loongsuite-pilot) | Local telemetry collector for AI coding agents. |

## License

Apache License 2.0 - see [LICENSE](LICENSE) for details.
