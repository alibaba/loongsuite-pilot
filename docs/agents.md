# Agent Configuration

English | [简体中文](zh-CN/agents.md)

Use this guide to choose which AI coding agents Pilot should collect from and configure collection and masking.

## Hermes profiles and messaging bots

The bot is the messaging entry point; the Hermes profile is the logical agent
with its own instructions, memory, sessions, and bot credentials. Separate
profiles can share one Hermes gateway process without being subagents.

Pilot uses the same native directory plugin. For a Hermes installation root
(`HERMES_HOME`, normally `~/.hermes`) it installs and enables a copy for the
default profile and each valid local `profiles/<name>` home. For a new profile,
run `loongsuite-pilot deploy --require hermes-agent` or wait for the enabled
Hook Watchdog. An explicit `HERMES_HOME` pointing at one named profile remains
single-profile. Incomplete deployment is reported by profile. After upgrading
an already-running shared gateway, restart it to replace the previous plugin's
in-process observers. Pilot does not restart the gateway.

Events and OTLP spans include `agent.hermes.profile`; the default
`gen_ai.agent.name` is `hermes:<profile>`. An explicit `AGENTTEAMS_WORKER_NAME`
still owns the name and does not remove the profile attribute. Service and
session identifiers are unchanged. No bot credentials or profile paths are exported.

## Hermes TTFT

For Hermes OpenAI-compatible streaming chat completions, Pilot records
`gen_ai.response.time_to_first_token` in nanoseconds, from `pre_api_request`
to Hermes' first non-empty text, reasoning, or tool-name delta. Role-only and
usage frames do not count. Timing is measured independently of message content.

This uses Hermes' native `on_first_delta` callback (verified with Hermes 0.19.0).
Older runtimes without that callback, other API modes, non-streaming responses,
and requests without an observed first output omit TTFT. Total API duration is
never used as a substitute. Restart the Hermes process after updating the plugin.

## Hermes concurrent conversations

Foreground conversations and background skill reviews can share a session. Pilot
keeps their identity, input and model/tool calls separate by turn/task identity.
Background reviews without a native sender ID retain the configured identity or
hostname fallback; they do not inherit the last IM user in the session.

## OpenClaw / Hermes request context

Modern OpenClaw uses `llm_input.historyMessages` plus the submitted prompt to
seed request history. Later steps append observed assistant messages and tool
results in persistence order. The Trace converter inherits system instructions
and tool definitions; it does not reuse the first snapshot as every later
request. Older OpenClaw releases retain their existing inferred-timing adapter.
When a model fallback reuses the same `runId`, the new cycle keeps bounded input
state and emits updated full snapshots as assistant/tool results arrive. This
prevents the previous cycle's history and prompt from accumulating again.

Hermes prefers native Chat `request_messages`, falling back to the complete
`conversation_history`. Its current-turn response window stays separate, so
earlier assistant replies cannot consume a new request's response. Provider
tool blocks and Responses items retain normalized conversation history as a
fallback.

Hermes 0.16.0 can discard the entire `request.body` at its 50,000-character Hook
limit. On hosts exposing the compatible
`_api_request_payload_for_hook(self, api_kwargs)` boundary, Pilot independently
snapshots system/tool metadata while preserving the original return object,
exceptions and payload seen by other plugins. Snapshots match the request
object and session, expire after five seconds, and are consumed once. Without
this capability Pilot uses native system fields or the visible body; it does
not parse a truncated `preview`.

Capture remains bounded; message character counts alone cannot prove complete
coverage of billable model tokens:

- OpenClaw seeds and fallback-cycle snapshots hold at most 1,024 messages and
  approximately 2 MiB, retaining the current prompt and recent history on overflow. Existing 64 Ki-character text
  part/tool-result limits still apply.
- Hermes captures at most 1,024 messages and approximately 2 MiB per LLM request,
  with 256 Ki characters per text part. The lifecycle window remains 64 messages.
  System/tools retain their existing 32 Ki-character string, 128-item and depth
  limits; the additional metadata snapshot is bounded to approximately 2 MiB.
- Message/byte budget overflow, or an unrecoverable host-truncated Hermes payload,
  sets `agent.pilot.request_context.truncated=true` on events and corresponding
  traces. Individual field clipping retains the `...[truncated]` suffix.

Restart the OpenClaw/Hermes host after updating the plugin. Previously lost
historical content is not automatically recovered.

## Qwen Work collaboration spaces (experimental)

Alongside the Stop Hook for ordinary chats, Pilot polls Qwen Work's local IM
snapshots read-only. It associates a human message with a digital employee's
reply only when `replyToMessageId` points to the message in the same space and
the referenced card is final. Ordinary group messages, greetings, unfinished
cards and revoked content are not treated as turns. Only messages authored by
the signed-in account are collected; another member's visible messages are not
attributed to the observer. The native user identity comes from the message
sender, subject to Pilot's usual configured-identity precedence. Other members'
turns require collection under their own accounts. The same account on multiple
devices may still report a turn more than once; cross-device deduplication is
not established.

This experimental adapter is based on the private Qwen Work 2.x local format.
A manually installed isolated test service was exercised with a real space on
macOS Qwen Work 2.1.0; installer upgrades and other platforms remain unverified. The
snapshot does not prove individual model or tool calls, so Pilot does not
invent LLM/TOOL spans, model, provider, or token data. Attachments and non-text
card content are outside this source's scope. Its events declare the
`agent_turn` observation scope and omit the unavailable provider.
The card's `terminalAt` is used
as the completion time when available; otherwise
`updatedAt` is used. `loongsuite.qwenworkcn.completion_time_source` records
which client-observed boundary was used. First enablement starts at the current
time and does not backfill completed history. Messages and cards must
be synchronized locally. Missing or invalid snapshots are retried; snapshots
larger than 16 MiB are skipped with a warning. Up to 50,000 completed identities
are retained for 30 days; reaching the limit pauses new turns with a warning.
Cards with more than 512 KiB of raw content are skipped. The normal content
policy and masking apply. Filesystem workspace exclusions
cannot filter collaboration spaces because this source has no working directory.
Use `listeners.qwen-work-cn-collaboration.includeConversationIds` to allow only
specific conversation IDs. An empty or invalid list collects no conversations.
Set `listeners.qwen-work-cn-collaboration.enabled=false` to disable this source.

## Pi Coding Agent presets

When Pi loads its [example preset extension](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/preset.ts),
select a preset with `/preset coder` or `--preset coder`. Pilot uses the
`preset-state` entry written for that turn. Switching to `/preset reviewer`
changes the next turn's `gen_ai.agent.name` from `pi:coder` to `pi:reviewer`
within the same service and session. Events and spans also carry `agent.pi.preset`.
An explicit `AGENTTEAMS_WORKER_NAME` still takes precedence over the derived name.

After adding presets to `presets.json`, run `/reload` in Pi, then select the new
preset. Reload Pi's extensions once after upgrading Pilot as well. Pilot does
not install the example or scan preset files. If no current marker is available,
Pilot keeps the original name. Registered Pi SDK agents keep their own identities.

## Supported Agent IDs

These IDs identify the supported integrations. Most can be used in installer
options, `agent-control.json`, and `config.json`; shared integrations and output
type differences are called out in the notes.

| Agent | ID | Notes |
|-------|----|-------|
| Claude Code | `claude-code` | Hook integration. |
| Codex | `codex` | Hook integration. |
| GitHub Copilot CLI | `copilot` | Automatic deployment on Unix Bash/Zsh. [Windows setup](#windows-cli-collection) uses transcripts and manual native OTel file export for per-call tokens. Subagents are unsupported. See [telemetry details](zh-CN/copilot-native-telemetry.md). |
| Cursor | `cursor` | Hook integration. |
| Cursor CLI | `cursor-cli` | Detected and emitted as `cursor-cli`, but reuses Cursor's installed Hook/input pipeline rather than deploying an independent Hook. |
| DeepSeek Harness | `dsh` | User-level YAML patch plugin plus local per-session JSONL polling. Captures native LLM, reasoning, tool, token, and TTFT data. Detection paths follow DSH's `DSH_HOME` (default `~/.dsh`). |
| Grok Build | `grok-build` | Four fail-open hooks plus local session-log fusion; captures LLM, token, tool, cancellation, and failure lifecycle data. Detection and hook config follow Grok's `GROK_HOME` (default `~/.grok`). |
| Hermes Agent | `hermes-agent` | Native directory plugin and local session-file collection. Output records use `gen_ai.agent.type=hermes`. |
| Kiro CLI | `kiro-cli` | Hook integration with delayed local SQLite/session collection. Token usage is not exposed by the source. |
| MiMo Code | `mimo-code` | Plugin injection; captures LLM, tool, and token lifecycle events. |
| OpenClaw | `openclaw` | Plugin injection for OpenClaw 2026.3.8 or later. Automatic legacy/modern adaptation; model-call timing is inferred before 2026.5.12. |
| OpenCode | `opencode` | Plugin injection. |
| Pi Coding Agent | `pi-coding-agent` | Pi Extension injection; captures LLM and tool lifecycle events. Detection and `settings.json` follow Pi's `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). |
| trae-agent | `trae-agent` | Native trajectory JSON polling; captures LLM, tool, token, success, and failure lifecycle data. |
| Qoder | `qoder` | Hook integration. |
| Qoder CN | `qoder-cn` | Hook integration. |
| Qoder for JetBrains | `qoder-jetbrains` | Detection-only deploy ID. Agent gating uses `qoder` in `agent-control.json`; emitted records use `qoder-idea`. |
| Qoder CLI | `qoder` | Shares the Qoder agent definition and uses hook/session sources. |
| Qoder Work | `qoder-work` | Hook and local data sources. |
| Qoder Work CN | `qoder-work-cn` | Hook and local data sources. |
| Qwen Code CLI | `qwen-code-cli` | Hook integration; parses qwen-code transcript JSONL on Stop. |
| Qwen Work CN | `qwen-work-cn` | Hook and local data sources. |
| Antigravity App / new IDE | `antigravity` | Both use the same read-only SQLite and transcript source under `~/.gemini/antigravity`. Notifications trigger a file check. Changes to ctime alone or the creation and removal of an empty WAL do not trigger a database read. The fallback scan defaults to 30 seconds. Requires `node:sqlite` (Node.js >= 22.13 / >= 23.4). |
| Antigravity CLI (`agy`) | `antigravity-cli` | Uses the separate SQLite and transcript source under `~/.gemini/antigravity-cli` with the same file notifications and fallback scan. |
| TRAE CN | `trae-cn` | Pilot registers user-level IDE Hooks in `~/.trae-cn/hooks.json`. Pilot reports token usage when it can match local Hub records to model responses. Set `agents.trae-cn.captureMessageContent=false` to disable message content capture. |
| Wukong | `wukong` | Runtime auto-discovery and CLI API polling via local `wukong-cli`; it is not an `agents.d` installer selection. |
| WorkBuddy (CN) | `workbuddy` | Structural Hook/file wakeups with local transcript polling. Verified on WorkBuddy Desktop 5.2.6 for macOS and 5.3.5.0 for Windows 11. |
| WorkBuddy AI (International) | `workbuddy-ai` | Separate user profile and collection identity; uses the same transcript reader. |
| CodeBuddy CN / International IDE | `codebuddy-ide` / `codebuddy-ide-intl` | Experimental macOS integration with one shared hook and separate edition identities. |
| Doubao Work | `doubao-work` | Experimental macOS/Windows client-message metadata and task traces; paired local TOOL spans and selected-skill context. Native execution and first-output coverage depend on client evidence; model identities, tokens and full cloud inference remain unavailable. See [scope and configuration](doubao-work.md). |

The Windows verification used an installed Pilot package, resolved Node from the
installer-pinned `node-bin` with Node absent from `PATH`, and passed strict JSONL
validation against a real WorkBuddy transcript.

## Windows CLI collection

On Windows, [Pilot 7058e548](https://github.com/alibaba/loongsuite-pilot/commit/7058e548abaabd00ba887ec41e792eb0cfde9323) captured local JSONL events and OTLP spans for a text turn in each client below. The main response's input and output token counts matched the model response. These checks did not cover all auxiliary calls or tool use.

| Client and tested version | Setup and limits |
| --- | --- |
| Hermes Agent (`5bf7941`), MiMo Code 0.1.18, Pi Coding Agent 1.10.0, DeepSeek Harness 0.3.0-rc.2, trae-agent (`e839e55`) | Verified with the built-in Pilot integrations. |
| OpenClaw 2026.12.12 | If discovery fails, set `OPENCLAW_CLI_PATH` in Pilot's environment to the absolute path of the installed `openclaw.mjs`. Tested in local mode only. |
| Qwen Code CLI 0.30.3 | If the Stop hook fails, copy the installed `agents.d/qwen-code-cli.json` to `agents.d.local/qwen-code-cli.json` under the Pilot data directory, or edit the existing local copy. Set `"winShell": "powershell"` inside `hook`, redeploy the hook and start a new session. The local definition replaces the entire built-in definition. |
| GitHub Copilot CLI 1.0.127 | Before starting Copilot, set `COPILOT_OTEL_FILE_EXPORTER_PATH` to a new `.jsonl` file under `state/copilot/otel/` in the Pilot data directory. Transcript-only collection omits per-call token counts. |
| Grok Build 1.0.30 | Pilot matched one of three model calls. With 2.0.21, the session path changed and the hooks reported `invalid_transcript_path`. Pilot collected no events. |

Only the Hermes and OpenClaw traces passed full trace validation, both with warnings. The other seven clients exported an ENTRY span referencing a missing parent.

## Qoder and Qoder CN missing transcripts

Pilot keeps the last checkpoint when a transcript disappears. The next poll retries normally. Repeated misses delay further file probes by up to 60 seconds, checked when the source is next visited. A changed Hook event directory, an App notice or a priority parent lookup bypasses this delay. Each collector groups missing-file warnings over five minutes. The source is a sample and `occurrences` counts failed checks since the previous warning.

## Antigravity checkpoints

Pilot checks the SQLite conversation type, parent reference and step record before skipping copied history. A persistent `/fork` (alias `/branch`) keeps its own checkpoint. Pilot collects new turns and usage after the fork, including on nested branches. A `/rewind` reference to the same conversation alone never hides history. Unconfirmed layouts use ordinary conversation processing.

A `/btw` side question also requires a matching native fork marker. Once the CLI removes a temporary conversation, Pilot retires its checkpoint on the next successful directory scan. Side questions can be missed if the database disappears before the first read.

The next successful save of `input-state.json` migrates large Antigravity ledgers to version 2. Identical pages share storage while each conversation retains its own cursor. Older Pilot releases cannot read version 2. If you plan to roll back, stop Pilot and back up the file before upgrading. Restoring an older backup may replay data collected since that backup.

## WorkBuddy editions

WorkBuddy (CN) keeps its existing `workbuddy` identity and Pilot checkpoint
and continues to use the `~/.workbuddy` profile. WorkBuddy AI (International) is configured independently as
`workbuddy-ai` and uses `~/.workbuddy-ai` (under the user profile on Windows).
Pilot registers the same observational hooks in the respective `settings.json`.
The hooks save only wakeup metadata; the collector reads the corresponding
transcript after the Stop boundary is stable. Both editions can be active at
the same time. Their checkpoints and exported traces are distinct even when
they encounter the same native session or turn ID.

Use `agents.workbuddy.enabled` and `agents.workbuddy-ai.enabled` to control the
editions separately. This does not extend WorkBuddy (CN)'s interception rules
to WorkBuddy AI.

Antigravity tool timing prefers the native SQLite execution start. When the next
model call in the same turn consumes a matched tool result, its request start can
bound the tool span end if the recorded completion is missing or inconsistent.
Pilot omits `gen_ai.tool.call.duration` when it uses that bound.

An Antigravity model stop does not close the trace if the same native turn
continues with another model request. Pilot briefly waits for a recent stop to
settle so a subsequent planner step can join the original trace. Turns
triggered by a native `SYSTEM_MESSAGE` still report `role: system`, not
`role: user`.

Codex collection is transcript-backed. Pilot uses the lightweight
`SessionStart` and `UserPromptSubmit` hooks to discover the effective
`CODEX_HOME`, including task-scoped homes created by orchestrators, and tails
recent rollout files from that session root. `Stop` is retained as a
best-effort wakeup and is not required for directory discovery.

On an interrupted Codex turn, OTLP `AGENT` and `ENTRY` spans carry
`agent.codex.turn_status=interrupted` even before the first model response.
`agent.codex.abort_reason` preserves known reasons only. A cancellation alone
leaves the span status unset. `interrupted` does not identify who stopped the turn.
A terminal error on `task_complete` or `turn_aborted` sets `ERROR` with
`error.type=codex.turn_failed`. An explicit `timeout` abort uses
`codex.turn_timeout`. Pilot omits the raw diagnostic from these attributes.

Codex LLM spans can include `gen_ai.tool.definitions`. The
`agent.codex.tool_definitions_source` attribute distinguishes declarations
seen in the rollout (`rollout`, possibly incomplete) from a matched request
(`request`, supplied via `CodexTranscriptInput`'s optional `toolCatalog.requests`
callback). Only a matched request with `[]`
confirms that no tools were available. Session defaults have no source label.

## trae-agent Trajectory Collection

The installer includes this collector only when it finds the `trae-cli` executable. For a virtual environment, activate it before installing Pilot. If you install trae-agent later, rerun the Pilot installer to add the collector.

Pilot polls trae-agent's native `trajectory*.json` files and converts each run
into ENTRY → AGENT → STEP → LLM/TOOL spans. trae-agent writes trajectories to a
`trajectories/` directory relative to its current working directory by default,
while Pilot's default watch directory is `~/.trae-agent/trajectories`.
To collect the native defaults for a project, set its absolute working directory
in `config.json` and run `trae-cli` from that directory:

```json
{ "listeners": { "trae-agent-trajectory": { "workspaceRoot": "/absolute/project" } } }
```

Pilot watches `/absolute/project/trajectories` in this configuration. If the CLI
uses `--working-dir`, set `workspaceRoot` to the project it actually operates on
and use `trajectoryDir` or `trajectoryFile` to locate output written elsewhere.
Without a project-specific configuration, direct the CLI to the home watch
directory with its `--trajectory-file` option:

```bash
mkdir -p "$HOME/.trae-agent/trajectories"
trae-cli interactive --trajectory-file "$HOME/.trae-agent/trajectories/trajectory.json"
```

Alternatively, set `listeners["trae-agent-trajectory"].trajectoryDir` in
`config.json` to the absolute directory used by trae-agent. With workspace
exclusions enabled, Trae Agent collection requires an explicit `workspaceRoot`
because the native snapshots do not identify a workspace. This setting is the
operator's assertion that every run in each configured file belongs to that
workspace. An interactive session can change its working directory between
prompts, so keep its workspace fixed when writing to a scoped source. Use
dedicated files or directories for runs from different workspaces.

Pilot checks the resolved source file and the declared workspace before
collection and again before pending trace replay. When exclusions are active,
older pending runs missing either path are discarded. Pilot replays existing
matching files on first discovery and keeps a checkpoint per run. Unless an
exact top-level `serviceName` is configured, the exported service is named
`<serviceNamePrefix>-trae-agent`.

Pilot processes changed snapshots over successive polls and skips snapshots
larger than 64 MiB. Prefer a unique file for each unattended run when possible.
If Trae overwrites an interactive run before its first poll, Pilot cannot recover it.
If a finalized run fails before any model response, Pilot reports a failed
ENTRY → AGENT trace using the recorded run times, without creating model spans.

<a id="codebuddy-cn-ide"></a>

## CodeBuddy IDE

The experimental macOS adapter recognizes the CN application (`CodeBuddy CN.app`,
`codebuddy-ide`) and the international application (`CodeBuddy.app`,
`codebuddy-ide-intl`). Both editions share `~/.codebuddy/settings.json`. Pilot
installs one `UserPromptSubmit` and one `Stop` command for the family, identifies
the originating IDE process, and writes content-free request pointers to separate
edition inboxes. The collector does not wait inside the hook or treat a shared
path as proof of an edition. CLI and unrecognized callers are not collected.

- **Project JSONL (observed on CN 5.0.0):** read only the matching request after
  its native terminal record. A saved prompt pointer can recover a request
  when `Stop` is missing.
- **Craft history indexes (CN 4.12.4; also present in the International 4.12.2
  distribution):** use the matching index and per-request diagnostics. The CN
  passive legacy fallback is only available without evidence of an international
  installation/profile, including one previously observed by the collector.
  In a shared profile the legacy collector needs a
  pointer attributed to the originating edition, not a guess from file dates.

Pilot collects original user text, assistant text/reasoning, matched tools, and
per-call usage where attributable. It does not capture the expanded system
prompt or invent token counts. A confirmed cancellation or error before a
model call retains the turn without an LLM span. Parallel tools retain their
own matched call/result timestamps. If tool callbacks and serialized calls
disagree on their time order, Pilot uses matching native runtime diagnostics
for elapsed time when available; otherwise the result remains visible without
a measured duration.
On 5.0.0, a completed foreground subagent with a verified native
descriptor and matching child transcript is parented to the actual `Agent` tool.
Child usage remains separate from the parent. Background or deeper subagents,
CLI, Windows, and multimodal content are outside this scope.
Unseen requests can be recovered for up to seven days after capture is enabled;
the checkpoint prevents re-export after restart.

Each edition has its own `agents.<id>.enabled` and `captureMessageContent`.
The physical deployment owner remains `codebuddy-ide`; either enabled,
detected edition can use the shared hook. Collected content follows Pilot
workspace exclusions and masking.

## Shared installation on Linux

Add `--scope system` to the POSIX install command or run:

```bash
loongsuite-pilot hook install --scope system
loongsuite-pilot hook status --json
```

Without `--agents`, Pilot detects installed Agents. These integrations use a
shared installation; other detected Agents keep their home-local installation:

| Agent | Shared registration | Tested CLI versions |
| --- | --- | --- |
| Grok Build | `/etc/grok/managed_config.toml` | 1.0.30 |
| Codex | `/etc/codex/config.toml` | 0.166.0 |
| Pi | Existing `$PI_CODING_AGENT_DIR/settings.json` (`extensions`) | 0.73.1, 1.5.0 |
| DSH | Existing `$DSH_HOME/cordis.patch.yml` (Pilot-owned block) | 0.2.1-rc.5 |
| Claude Code | `/etc/claude-code/managed-settings.d/50-loongsuite-pilot.json` | 2.1.322; drop-in support requires 2.1.83+ |

`--agents` remains an optional filter, including mixed lists such as
`--agents grok-build,claude-code`. The first supported topology is multiple
identity homes under one Linux UID. Initialize before starting Agent processes;
later identities require no Pilot installation of their own. System configuration,
runtime files and collection directories must be accessible in that business
container. This does not provide tenant authorization or cross-container injection.

Codex must have its hooks feature enabled.

Claude Code uses its official managed-settings drop-in directory. Pilot owns one
fragment and preserves other policy files and third-party hook entries. Managed
hooks are independent of identity HOME/config roots, provided that the same
Linux runtime can read the system fragment and common assets. A higher-priority
server/MDM policy can leave file-based hooks inactive: confirm the effective
managed source and actual hook execution; Pilot does not change policy precedence
or disable organizational restrictions. Hosted cloud sessions do not inherit a
local machine's files. The installed wrapper binds the shared Pilot data root
and Node pin without requiring new identities to inherit Pilot variables.
See [Claude managed settings](https://code.claude.com/docs/en/managed-settings).

Validated with the official Claude Code CLI in local Linux: one installation
collected real conversations from three independent HOME directories, including
an identity created after installation and a tool call. Missing collection
dependencies did not prevent a reply; reinstall restored collection. Cleanup
removed Pilot's policy key, and subsequent fresh identities could still reply.
This validates local CLI file-based management, not remote policy or hosted-cloud
activation.

Pi reuses its existing configuration root (`PI_CODING_AGENT_DIR`, default
`~/.pi/agent`). Later sessions using that root load the same extension, even
when their session files live in subdirectories. An independently selected
`agentDir` does not inherit this registration. Pilot does not change `pi`, its
arguments, or the root environment variable. A system request reports the actual
shared configuration path; this is configuration-root coverage, not a native
machine-wide Pi policy.

DSH similarly reuses its existing `DSH_HOME` (default `~/.dsh`). All profiles
under that home read the shared patch; new identity homes must retain that
`DSH_HOME` to inherit the plugin. Pilot reports the resolved patch path and does
not change `dsh`, its arguments, or `DSH_HOME`. Pi/DSH derive the default output
directory from the installed plugin, so new identities do not need Pilot data
directory environment variables. Explicit data directory overrides still apply.
Omitting `--scope` retains the existing home registration behavior.

Runtime assets and Pi settings are replaced atomically. A failed write preserves
the previous file; incomplete Pi configuration cleanup stops uninstall before
runtime removal so it can be retried. These safeguards also apply to home installs.

DSH supports block-sequence patches and an empty `[]` root; uninstall restores
the original empty-root bytes. A non-empty flow-style patch is preserved and
reported as unsupported, so installation cannot append a second YAML root.

Install, repair, upgrade, disable and uninstall follow the recorded target and
preserve third-party configuration. Explicit migration retires only recorded
Pilot home registrations; unrecorded homes are not scanned. Invalid, conflicting,
read-only or externally mounted system configuration is preserved on failure.
Status checks installation/runtime integrity (`collectionStatus=not-verified`),
not successful collection. An installer failure retains runtime for recovery and
keeps the collector stopped. Upgrades preserve the recorded scope.

To return one Agent to home installation, use
`hook install --agents <id> --scope user`; native Hook agents can also specify
`--home <id>=<home>`. System scope cannot be combined with `--home`.

## Grok Build Collection And Lifecycle

Pilot detects Grok Build from Grok's `GROK_HOME` (default `~/.grok`) and
installs four fail-open hooks in `$GROK_HOME/hooks/loongsuite-pilot.json`:
`stop`, `stop_failure`, `user_prompt_submit`, and `session_end`. Subagent
hooks are intentionally not installed or collected. `GROK_WORKSPACE_DIR` is
the workspace, not the Agent home.

Each completed turn is reconstructed from three Grok-owned JSONL sources:

- Session `chat_history.jsonl` provides messages, model metadata, tool
  arguments, tool results, and the system instruction.
- Session `updates.jsonl` provides the real prompt ID, turn terminal state,
  cancellation or failure, and tool status.
- `$GROK_HOME/logs/unified.jsonl` provides model timing and token usage plus tool
  execution timing and success.

Collection starts with the turn observed after installation and does not replay
older session history. Because Grok persists cancellation asynchronously, a
cancelled turn can be emitted on the next `user_prompt_submit` or
`session_end`.

The installed assets include POSIX and PowerShell launchers. The Grok-specific
watchdog check repairs missing or changed Pilot Hook assets and configuration;
uninstall removes only the Pilot-owned Grok Hook entries and preserves third-
party hooks.

## DeepSeek Harness Collection And Lifecycle

Pilot resolves one exact Harness home for both detection and deployment.
Detection paths follow DSH's `DSH_HOME` (default `~/.dsh`). It keeps a
previously deployed patch path for repair and cleanup, then checks an
explicit local-definition `patchPath`, the Pilot service's `DSH_HOME`, and —
on Linux — the `DSH_HOME` of a unique same-user running DSH process. Standard
`~/.dsh` and `dsh` command detection remain the fallback. `DSH_WORKSPACE_DIR`
is the workspace, not the Harness home. Pilot does not scan temporary
directories or assume a fixed non-default home; multiple distinct running
homes found during initial discovery are reported as ambiguous instead of
selecting one silently.

When `dsh` is enabled, Pilot appends one marked, Pilot-owned block to the
resolved `<DSH_HOME>/cordis.patch.yml`. That block loads the packaged plugin
from `$PILOT_DATA/plugins/dsh/plugin.mjs`; bytes outside the marked block are
preserved. Start a new DSH process after first enabling or reinstalling the
integration so the host loads the current patch. Set `AGENTTEAMS_WORKER_NAME`
and `AGENTTEAMS_INSTANCE_ID` on that DSH process. The plugin stamps the worker
identity into the JSONL; the collector does not read its own environment later.

For profiles that support agent presets, such as `web` and `sdk-preset`,
Pilot identifies each agent by the preset ID selected for its session.
For example, choosing `support` sets `agent.dsh.preset=support` and
`gen_ai.agent.name=dsh:support` on events and spans. An explicit
`AGENTTEAMS_WORKER_NAME` overrides the display name and preserves the
preset ID for filtering. Sessions without a preset keep their existing
naming behavior. The launch profile does not affect the agent name.

Once the updated plugin is active, DSH can hot-load new presets without
restarting DSH or Pilot. The first prompt in a session using the new preset
carries its ID. Adding a preset alone emits no trace. Existing sessions
keep their recorded selections. Custom clients must load the plugin and
expose native session events.

The plugin writes append-only native events to
`$PILOT_DATA/logs/dsh/dsh-<session-id>.jsonl`. On POSIX systems, the directory
is mode `0700` and files are mode `0600`. These source files contain the native
message and tool data needed for normalization, so treat them as sensitive;
credential-shaped keys are filtered before writing.
Pilot derives LLM TTFT from the native request boundary to the first reasoning,
text, or tool-call stream delta and reports it in nanoseconds as
`gen_ai.response.time_to_first_token`.

The normal `agent-control.json` and `config.json` gates use the ID `dsh`.
Disabling collection removes an enable marker first, so an already-loaded
plugin stops writing, then removes only Pilot's marked YAML block. The runtime
watchdog repairs the block while DSH remains enabled. Uninstall performs the
same owned-block cleanup before removing plugin assets and preserves unrelated
YAML content. If the source lacks a request boundary or an output delta, Pilot
omits TTFT instead of fabricating zero.

## OpenClaw Compatibility And Lifecycle

Pilot supports OpenClaw releases `>=2026.3.8`. Before writing host configuration,
Pilot reads the selected installation's `package.json` using in-process filesystem
operations. No version argument is needed, and version discovery starts no CLI,
shell, or package-manager subprocess. `OPENCLAW_CLI_PATH` is optional.

Entry resolution, in order:

1. An explicitly supplied absolute `OPENCLAW_CLI_PATH` (override).
2. `agents.openclaw.cliPath` saved in the Pilot config by the installer.
3. Automatic discovery: the current OpenClaw package directory with
   `openclaw.mjs`, the fixed `./openclaw` child package directory, the standard
   `~/.openclaw-bundle` (or `OPENCLAW_BUNDLE_ROOT`)
   nested installation, and the first OpenClaw command on PATH. Symlinks to the
   same package are deduplicated. Distinct packages are ambiguous, even when
   their versions match; Pilot does not guess which one runs the Gateway.

For a source container with `WORKDIR /app` and `node openclaw.mjs gateway ...`,
run installation from `/app`; no path/version variable is needed if discovery
is unambiguous. `WORKDIR /app` with `node openclaw/openclaw.mjs gateway ...`
is also supported: installation from `/app` checks `/app/openclaw/package.json`
and `/app/openclaw/openclaw.mjs`. This is a fixed child lookup, not recursive
directory discovery; both layouts still participate in ambiguity checks.
If the parent's `package.json` is unreadable or malformed, Pilot still checks
the fixed child only when the parent `openclaw.mjs` is confirmed absent. A valid
child is required; this exception does not fall through to PATH alone. An
unsupported parent OpenClaw, invalid child package, or uncertain directory
access still blocks selection and reports the failing path.
Shared installations exposed on PATH or in the standard bundle
are also discovered without a manual override. The installer saves the selected
entry, not the version, when OpenClaw is enabled. Collector/watchdog restarts
read this config even when their PATH/cwd or service-manager environment differ.
Custom Pilot config locations use `AGENT_DATA_COLLECTION_CONFIG`; the public
installer passes its `--data-dir` config to the probe automatically.

For conflicting or nonstandard installations, optionally supply the actual
Gateway entry once during installation. Invalid explicit entries never fall back.
Collector/watchdog also refuse to rebind an invalid persisted entry. Only the
public installer enables recovery: if the saved entry is confirmed missing and
automatic discovery finds exactly one valid installation, selecting OpenClaw
(including accepting the default selection) saves the replacement. The probe
reports the old path and never writes configuration itself. Existing but
unsupported/unreadable entries and ambiguous candidates are not recovered.
An implicit home Bundle whose fixed entry is confirmed missing is ignored as a
leftover without deleting files; an existing unsupported/unreadable Bundle or
invalid explicit `OPENCLAW_BUNDLE_ROOT` still blocks automatic selection.
The resolver and collector use the same config-path/home expansion rules,
including Windows `~\\` and the system home fallback.
Unknown/unsupported versions remain
non-ready and retryable. Version labels such as `OPENCLAW_SERVICE_VERSION`,
`OPENCLAW_BUNDLED_VERSION`, and `OPENCLAW_VERSION` never authorize capabilities.
On reinstall with automatic/default selection, a discovery miss preserves the
existing OpenClaw enabled state and entry; an explicit `--agents`/menu selection
can still disable it. Duplicate deployment leaves an already-correct config
untouched. No process scan, version cache or Gateway reload command is used.
Initial injection, explicit disable, or an actual compatibility/config change
can still trigger the Gateway's own reload/restart: install before Gateway
startup or arrange a maintenance window for these changes.

| Host version | Adapter | `hooks.allowConversationAccess` |
| --- | --- | --- |
| 2026.3.8–2026.4.23 | Legacy | Omitted; stale Pilot-owned key removed |
| 2026.4.24–2026.5.11 | Legacy | Enabled |
| 2026.5.12+ | Modern | Enabled |

Pilot checks metadata again during deployment/repair so upgrades and downgrades
select the appropriate configuration. The plugin independently selects its
adapter from `api.runtime.version`. When that field is missing/empty/`unknown`
(including the official 2026.3.8 npm bundle), it follows the executing Node
entry's real path to the nearest OpenClaw `package.json`, with bounded depth
and reads. This runtime fallback never searches PATH/cwd, executes a CLI, or
uses a user-supplied version; explicit unsupported versions remain rejected.
Config paths honor `OPENCLAW_CONFIG_PATH`
and `OPENCLAW_STATE_DIR`. For hosts supporting conversation access, the entry is:

```json
{
  "plugins": {
    "entries": {
      "loongsuite-pilot-openclaw": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true }
      }
    }
  }
}
```

For a fixed-session cron job whose native start and completion are observed,
Pilot assigns each execution a distinct `gen_ai.turn.id`, even if OpenClaw
reuses its native run ID. Fallback attempts within the execution share that
turn and are exported when the job finishes. The original run ID is retained as
`agent.openclaw.run_id`; the session ID is unchanged. Other runs and older hosts
without the cron lifecycle continue to use their existing collection behavior.
If a completion hook is missed, Pilot checks the scheduler's matching finished
run before closing the retained turn and marks the collection incomplete. An
active or unknown run is not closed merely because a model attempt ended.

The legacy adapter uses `llm_input`, assistant `before_message_write`, tool hooks,
and `llm_output` to preserve observed output, tool IDs and per-call token usage.
Run aggregate usage is diagnostic-only, never added to model usage. LLM start
times are inferred from the input or last persisted tool-result boundary and
marked `agent.openclaw.timing.inferred=true` with `agent.openclaw.timing.source`.
These intervals include orchestration overhead and are not precise provider
latency. TTFT, transport metrics, and retries absent from persistence are omitted.
Failed legacy runs close at `agent_end` even when `llm_output` never arrives.
Sub-millisecond inferred intervals are quantized to the converter's 1ms resolution
and marked `agent.openclaw.timing.quantized_ms=1`; the same logical clock keeps
subsequent tool/parent boundaries ordered. Observation time is retained separately.
Completed run state is evicted before active state. Capacity eviction, session end,
ambiguous failure and orphan expiry (30 minutes of inactivity, checked on new
input) seal collection with `legacy_cleanup`, `gen_ai.turn.end=true`, and
`agent.openclaw.collection.incomplete=true`, never a guessed native success/error.
Structural deduplication has a 64Ki-character/1024-node budget. Oversized messages
use bounded native response ID/timestamp identity when available; otherwise they
are still collected without deduplication, never using truncated content hashes.
If a fallback reuses the native run ID after that attempt is closed, it starts
a separate turn/trace and retains the original ID in `agent.openclaw.run_id`.
Missing messages or tokens are not fabricated; for overlapping runs on the same
session, ambiguous session-only persistence is omitted and the aggregate carries
`agent.openclaw.correlation.ambiguous=true` until all colliding runs end.

Known 2026.3.8 limits: persistence-hook correlation requires a native
`sessionKey` (for example, a Gateway session or `agent --local --agent main`).
A new standalone `--session-id` without an agent/session-store binding lacks
that key; Pilot retains run-level events but does not guess per-call ownership.
Also, 3.8 disables the streaming `include_usage` request option for non-OpenAI-native
Chat Completions endpoints. DashScope on that path can produce native zero-token
records; Pilot cannot reconstruct actual usage from them. This is provider-dependent:
real Gateway calls to DeepSeek have returned positive native usage, verified against
each collected model call, including cache tokens.

Native sender extraction is not supported on 2026.3.8: its legacy hooks do not supply
the modern sender identity. Pilot retains configured/environment identity; it does
not infer a sender from message content or session names. `AGENTTEAMS_WORKER_NAME`
remains supported; set it before starting the Gateway and restart the Gateway after
changing it. Worker identity is independent of sender identity.

Pilot creates a private backup
before migrating a legacy plugin-array configuration. Upgrade also replaces
the previous Pilot single-file load path with the package directory. Uninstall
removes both forms plus Pilot's entry; unrelated plugins and their settings are
preserved.

The injected plugin writes append-only source events below
`~/.loongsuite-pilot/logs/openclaw/`. The directory is mode `0700` and files are
mode `0600` on POSIX systems. Provider errors or cancelled calls can legitimately
have no output message or token usage; Pilot reports the native finish reason
and available timing without inventing content or zero token counts. Available
provider and tool error messages enter the reporting and masking pipeline.

The [real-provider Gateway acceptance harness](../scripts/e2e/openclaw-compat.md)
runs only in a disposable Linux container and uses the actual Pilot installer and
collector. It checks native token parity, trace topology, worker identity, restart
deduplication, ignored legacy content config, watchdog repair, reinstall and uninstall. The exact
OpenClaw version is a test assertion, not an input to Pilot version detection.
Local acceptance does not replace independent SLS/ARMS readback or customer EDR testing.

## Choose Agents During Installation

Use `--agents` to skip the interactive selection step:

```bash
bash /tmp/loongsuite-pilot-installer.sh install --agents "claude-code,codex,cursor,dsh"
```

The installer still checks whether each selected agent exists on the machine before deploying collection capabilities.

## Enable Or Disable Agents After Installation

Use `~/.loongsuite-pilot/agent-control.json` for simple admission control:

```json
{
  "version": 3,
  "tools": {
    "claude-code": "on",
    "cursor": "auto",
    "dsh": "on",
    "qoder": "off"
  }
}
```

| Mode | Meaning |
|------|---------|
| `on` | Force-enable the agent when its data source exists. |
| `off` | Disable the agent. |
| `auto` | Use default auto-detection behavior. |

Restart Pilot after changing this file:

```bash
loongsuite-pilot restart
```

## Configure Agents

Configure collection per agent in `config.json`. This example keeps DSH
conversation messages and omits system instructions.

```json
{
  "agents": {
    "claude-code": { "enabled": true },
    "codex": { "enabled": true },
    "dsh": { "enabled": true, "captureSystemInstructions": false },
    "openclaw": { "enabled": true },
    "cursor": { "enabled": true }
  }
}
```

| Setting | Description |
|---------|-------------|
| `enabled` | Set to `false` to disable the agent from config. |
| `captureMessageContent` | Set to `false` to omit message content from output, including system instructions and tool definitions regardless of the settings below. |
| `captureSystemInstructions` | Set to `false` to omit system instructions for DSH (`dsh`) or Hermes (`hermes-agent`). |
| `captureToolDefinitions` | Set to `false` to omit tool schemas for DSH or Hermes. Tool names, call IDs, arguments and results keep their existing capture rules. |
| `multimodal.uploadMode` | **Experimental.** Multimodal upload policy. `none` (default) disables; `input` / `output` / `all` select conversion surfaces. See [Multimodal Collection](multimodal.md). |
| `multimodal.allowedRootPaths` | Extra local roots merged with agent defaults for `pathToUri`. `~` is expanded. Workspace images need the project directory listed here. See [Multimodal Collection](multimodal.md#allowedrootpaths). |

All three capture settings default to `true`. Restart Pilot and the affected
agent after changes. Existing files are unchanged.

Enable [Data Masking](masking.md) in sensitive environments. See [Multimodal Collection](multimodal.md) for image and local video support in `codex`, Qoder IDE/CLI, `qwen-work-cn`, `antigravity`, and `antigravity-cli`. [Qoder CN](multimodal.md#qoder-cn-cli) (`qoder-cn`) supports CLI image inputs only.

Existing config files are not rewritten. Restart resident OpenClaw, Pi, and Hermes hosts after upgrading so they load the updated plugin. Agent enable/disable settings, workspace exclusions, masking, and multimodal upload settings remain independent.

## Verify Agent Collection

```bash
loongsuite-pilot status
ls ~/.loongsuite-pilot/logs/output
tail -f ~/.loongsuite-pilot/logs/output/*.jsonl
```

If an expected agent is not collecting:

- Confirm the agent is installed and has been used at least once.
- Confirm the agent ID is not set to `off` in `agent-control.json`.
- Confirm `config.json` does not set the agent to `"enabled": false`.
- Restart Pilot after configuration changes.
