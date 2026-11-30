# LoongSuite Pilot

**See how many tokens Claude Code, Codex, and Cursor use on your machine.** Pilot collects activity from your AI coding agents and shows token usage by agent and model alongside repository activity in one local dashboard. To investigate individual model and tool calls, export their traces to an OpenTelemetry backend.

**English** | [简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Supported agents](#supported-agents) · [User guide](docs/README.md)

[![CI](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/alibaba/loongsuite-pilot/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/alibaba/loongsuite-pilot)](https://github.com/alibaba/loongsuite-pilot/releases/latest)

<a href="docs/_assets/img/dashboard.png"><img src="docs/_assets/img/dashboard.png" alt="Local dashboard showing token usage by agent and activity over time" width="440"></a>

## Quick Start

**1. Install Pilot.** Choose an agent you already use, such as Claude Code or Cursor, when the installer prompts you.

**macOS or Linux**

```sh
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && bash /tmp/loongsuite-pilot-installer.sh install
```

**Windows** · Follow the [PowerShell installation steps](docs/installation.md#install-from-public-package-on-windows), then open a new PowerShell window. See [prerequisites](docs/installation.md#prerequisites) for runtime requirements.

**2. Enable local usage history.** In the existing `~/.loongsuite-pilot/config.json` (Windows: `%USERPROFILE%\.loongsuite-pilot\config.json`), set `jsonl.enabled` to `true`, keeping your other settings. The dashboard builds its totals from these local events. Event files can contain prompts and tool arguments. See [JSONL settings](docs/local-jsonl-output.md) and [data masking](docs/masking.md).

```json
{
  "jsonl": { "enabled": true }
}
```

**3. Start the dashboard and try one prompt.**

```sh
loongsuite-pilot dashboard start
```

Open the local address printed by the command (default `http://127.0.0.1:8765/`). Restart the agent you selected, start a new conversation, and ask it to summarize a README. After the turn finishes and the summary refreshes (about once a minute by default), look for the token and session counts on your agent’s card. You can also run `loongsuite-pilot token-usage` in a terminal.

If the dashboard stays empty, run `loongsuite-pilot status` and [check that your agent is collecting](docs/agents.md#verify-agent-collection). For a longer-running example, see [how one developer used Pilot to review 500 sessions over 30 days](https://github.com/higress-group/HiRoute/blob/main/news/2026-11-19-ai-coding-token-efficiency.en.md).

## Supported Agents

Pilot also supports OpenCode, OpenClaw, Qoder, TRAE CN, WorkBuddy, and others. Check the [agent capability matrix](docs/overview.md#supported-agents) for token, trace, tool, and multimodal coverage, or the [Windows support matrix](docs/overview.md#documented-windows-agent-support) for your client and version.

## Documentation

| I want to… | Guide |
| --- | --- |
| Choose agents and control what they capture | [Agent configuration](docs/agents.md) · [Data masking](docs/masking.md) |
| Follow a turn through its model and tool calls | [OTLP trace export and backend examples](docs/trace-output.md) · [Upstream trace linking](docs/trace-output.md#upstream-trace-linking-optional) |
| Send events to my own tools | [JSONL](docs/local-jsonl-output.md) · [HTTP](docs/http-output.md) · [Alibaba Cloud SLS](docs/sls-output.md) · [Event schema](docs/output-event-schema.md) |
| Manage the service or build from source | [Installation and service management](docs/installation.md) · [Configuration reference](docs/configuration.md) |

## Contributing

Report a bug or request an integration in [GitHub Issues](https://github.com/alibaba/loongsuite-pilot/issues). To contribute a new agent, follow the [agent onboarding guide](docs/agent-onboarding.md). Before submitting code, run the core CI checks:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

## Community

Join the LoongSuite Pilot SIG on DingTalk:

<img src="docs/_assets/img/loongsuite-pilot-sig-dingtalk.jpg" alt="QR code for the LoongSuite Pilot DingTalk group" height="150">

Other LoongSuite projects · [LoongCollector](https://github.com/alibaba/loongcollector) · [LoongSuite Java](https://github.com/alibaba/loongsuite-java) · [LoongSuite Go](https://github.com/alibaba/loongsuite-go) · [LoongSuite Python](https://github.com/alibaba/loongsuite-python) · [LoongSuite JS](https://github.com/alibaba/loongsuite-js)

## License

[Apache License 2.0](LICENSE).
