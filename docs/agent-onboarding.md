# Agent Onboarding

English | [简体中文](zh-CN/agent-onboarding.md)

Use this guide when you want LoongSuite Pilot to collect telemetry from a new AI coding agent. The goal is to make the new integration look like every other supported agent to users: auto-detectable, configurable, and exported through the same event schema and output backends.

## Integration Choices

Choose the lightest integration that the target agent supports.

| Integration | Use When |
|-------------|----------|
| Hook | The agent can run a command on lifecycle, prompt, response, or tool events. |
| Plugin injection | The agent can load a local plugin from its config file. |
| Native directory plugin | The agent scans a plugin directory containing a manifest and executable module. |
| Local log or session polling | The agent already writes structured local files. |
| SQLite polling | The agent stores activity in a local SQLite database. |
| CLI or API polling | The agent exposes a local command or API for activity data. |

Prefer hooks or plugins when they can emit structured event records. They are easier to normalize and usually provide better coverage for tool calls and token usage.

## Register a Custom Agent Built on the PI High-level SDK

A custom Agent built with `@earendil-works/pi-coding-agent` does not need to
add a Pilot dependency or application-level instrumentation. The application
must use `createAgentSession({ agentDir })` with the standard
`DefaultResourceLoader`, or an equivalent loader that still loads
`agentDir/settings.json` extensions. Register it once:

```bash
loongsuite-pilot agent register pi-sdk \
  --id acme-code \
  --name "Acme Code Agent" \
  --agent-dir ~/.acme/pi-agent \
  --detect-path ~/.acme \
  --detect-command acme-code
```

`--detect-path` and `--detect-command` are repeatable, and at least one is
required. Pilot generates an identity wrapper, injects it into the supplied PI
settings, and persists a local definition for discovery, self-healing,
upgrades, and uninstall cleanup. If an `AgentSession` already exists, restart
the custom Agent or call `session.reload()` after registration.

The `agentDir` must be dedicated to this custom Agent. Do not reuse the built-in
PI directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) or share one directory between custom Agents:
PI loads every configured extension in that directory, which would duplicate
telemetry and mix Agent identities. This does not change the custom Agent's
normal startup command or SDK call.

```bash
loongsuite-pilot agent list
loongsuite-pilot agent doctor acme-code
loongsuite-pilot agent unregister acme-code
```

The custom identity is emitted as `gen_ai.agent.type/id/name`, with
`gen_ai.agent.system=pi` and `gen_ai.framework=pi-coding-agent`, matching the
built-in Agent because both use the same high-level SDK. Direct `pi-agent-core`
usage, in-memory settings, and custom resource loaders that ignore PI
extensions are outside this registration contract.

## Required Pieces

Every new agent integration should provide:

1. An agent definition in `agents.d/<agent-id>.json`.
2. A hook, plugin, or polling source that produces activity records.
3. An input implementation that converts source records into `AgentActivityEntry`.
4. A `ClientType` value for the new agent.
5. Registration in the collector startup path when the input is not generic.
6. Tests or fixtures that prove the normalized output matches [Output Event Schema](output-event-schema.md).

## Agent Definition

For Git-scoped collection, declare `"repositoryScope": { "source": "checkout" }` in the built-in definition only after the adapter verifies the session's single checkout before writing content or uploading attachments. List additional emitted agent IDs in `variants`. The `bound-project` source is reserved for Qwen Work's native project binding. Run `node scripts/generate-repository-sources.mjs` and commit the generated Hook module. Test conflicting roots, missing ownership and fallback readers. Local definitions cannot add new sources.

Agent definitions describe how Pilot detects and deploys an integration. Built-in definitions are loaded from `agents.d/*.json`; local runtime definitions can override them from `~/.loongsuite-pilot/agents.d.local/`.

Hook-based example:

```json
{
  "id": "my-agent",
  "displayName": "My Agent",
  "deployMode": "hook",
  "detection": {
    "paths": ["~/.my-agent"],
    "commands": ["my-agent"]
  },
  "hook": {
    "settingsPath": "~/.my-agent/settings.json",
    "events": ["Stop", "PreToolUse", "PostToolUse"],
    "hookCommand": "$PILOT_DATA/hooks/my-agent-loongsuite-pilot-hook.sh",
    "format": "nested",
    "matcher": "*"
  },
  "input": {
    "type": "hook-jsonl",
    "logDir": "$PILOT_DATA/logs/my-agent"
  }
}
```

Plugin-injection example:

```json
{
  "id": "my-agent",
  "displayName": "My Agent",
  "deployMode": "plugin-inject",
  "detection": {
    "paths": ["~/.config/my-agent"],
    "commands": ["my-agent"]
  },
  "pluginInject": {
    "configPaths": [
      "~/.config/my-agent/config.json"
    ],
    "pluginSpec": "file://$PILOT_DATA/plugins/my-agent/plugin.mjs",
    "pluginId": "loongsuite-pilot-my-agent"
  },
  "input": {
    "type": "hook-jsonl",
    "logDir": "$PILOT_DATA/logs/my-agent"
  }
}
```

Important fields:

| Field | Purpose |
|-------|---------|
| `id` | Stable agent ID used in config, output, and admission control. |
| `displayName` | Human-readable agent name. |
| `deployMode` | `hook`, `plugin-inject`, `directory-plugin`, `plugin-probe`, or the built-in DSH-specific `dsh-yaml-patch`. |
| `detection.paths` | Local paths that indicate the agent is installed. |
| `detection.commands` | Commands that indicate the agent is installed. |
| `hook` | Hook settings path, events, command, and format. Required for hook mode. |
| `pluginInject` | Config paths and plugin spec. Required for plugin injection mode. |
| `directoryPlugin` | Managed source and target directories. Required for native directory plugin mode. |
| `dshYamlPatch` | DSH plugin source, entry ID, and ownership marker. Required only for the built-in `dsh-yaml-patch` mode. |
| `input` | Source type and source location for the collector input. |

`pluginInject.configKey` can target an array field other than the default
`plugin` / `plugins` fields (for example Pi Coding Agent uses `extensions`). Set
`pluginInject.createIfMissing` to create the first configured JSON file when
the agent supports an empty settings file.

String fields may include `$PILOT_DIR`, `$PILOT_DATA`, `$HERMES_HOME` /
`$HERMES_CLI`, `$PI_CODING_AGENT_DIR`, `$GROK_HOME`, and `$DSH_HOME`. Unset or
blank Agent-home variables expand to the documented defaults (`~/.hermes`,
`~/.pi/agent`, `~/.grok`, `~/.dsh`). Workspace-directory variables such as
`GROK_WORKSPACE_DIR` and `DSH_WORKSPACE_DIR` are not Agent homes and are not
substituted.

> When adding a `plugin-inject` agent, also register it in the uninstaller (`deploy/installer-opensource.sh` / `.ps1`) so its injected spec is removed on uninstall. Plugin-inject agents are additionally self-healed at runtime by the hook watchdog, which re-injects the spec if another tool overwrites the config.

## Emit Normalized Records Early

For single-writer hook and plugin integrations, the hook or plugin may write
newline-delimited JSON records to:

```text
~/.loongsuite-pilot/logs/<agent-id>/<agent-id>-YYYY-MM-DD.jsonl
```

Do not let multiple agent processes append directly to the same JSONL file.
Cross-process append behavior is not a sufficient record-framing guarantee. Use
the per-event spool described in [Reliable Hybrid Collection](#reliable-hybrid-collection),
or a writer whose inter-process safety has been explicitly proven.

Use canonical dotted fields whenever possible:

```json
{
  "time_unix_nano": "1778586618041000000",
  "observed_time_unix_nano": "1778586618041000000",
  "event.id": "event-uuid",
  "event.name": "tool.result",
  "user.id": "user-id",
  "gen_ai.session.id": "session-id",
  "gen_ai.agent.type": "my-agent",
  "gen_ai.provider.name": "openai",
  "gen_ai.tool.name": "bash",
  "gen_ai.tool.call.id": "call-id",
  "gen_ai.tool.call.duration": 423
}
```

Keep source-specific fields under `agent.<agent-id>.*` so public output fields stay stable.
These fields may be used by normalization and enrichment, but SLS and local JSONL outputs drop them by default.

## Implement The Input

Use an existing input style that matches the source:

| Source | Recommended Input Style |
|--------|-------------------------|
| Hook or plugin JSONL | Extend `BaseHookInput`, or reuse `transformHookRecord` when the source already emits canonical dotted fields. |
| Local session files | Extend `BaseSessionInput`. |
| SQLite database | Extend `BaseSqliteInput`. |
| IDE history snapshots | Extend `BaseIdeInput`. |
| CLI telemetry files | Extend `BaseCliForwarder`. |
| Local CLI/API | Extend `BaseInput` directly. |

The input should:

- Incrementally read only new records.
- Preserve checkpoints across restarts.
- Emit `AgentActivityEntry` objects.
- Avoid exporting raw sensitive content unless policy allows it.
- Attach stable session, turn, tool call, and error identifiers when available.

### Bound polling and matching costs

Measure idle polls, a single append after a long history, a multi-page backlog and recovery after a failed read. Count file opens, queries, bytes read and checkpoint updates per poll. Check for missing and duplicate events in the same runs.

- Use hooks, file metadata and cursors to locate changes. Check SQLite range queries against existing indexes with `EXPLAIN QUERY PLAN`. Bound page sizes and leave the host schema unchanged.
- Skip an idle poll only after draining the source. `SqliteIdlePoll` checks the database and WAL and periodically rechecks the query. Handle changes in related databases, new hooks, grace periods and retry deadlines. Unread pages, failed reads and unaccepted deliveries still need work.
- Use a bounded, batch-local `Map` or `Set` keyed by native IDs. Grouping P parts once and looking up M messages reduces expected work from O(M × P) to O(M + P) with O(P) extra space. Preserve source order, one-to-many relationships and ambiguity checks.

## Reliable Hybrid Collection

An integration that combines a transcript or database with lifecycle hooks has
two different kinds of evidence:

- The transcript is the primary semantic source for messages, model output,
  native identifiers, token usage, and source timestamps.
- A hook is an observation of a lifecycle boundary. It can wake the collector,
  seal a stable transcript range, and repair missing structural data, but it
  must not overwrite stronger transcript evidence.

Keep that precedence explicit in code and tests. A Hook timestamp may fill a
missing transcript timestamp only when the Hook represents the same semantic
boundary and can be matched unambiguously. The same rule applies to tool name
and call ID. Do not infer model finish reason from a generic agent status such
as `completed`; use a model-native reason when the source provides one, or a
proven lifecycle boundary such as a stable `Stop` event.

### LLM and tool time boundaries

`time_unix_nano` is the time of the semantic event. It is not the time at which
Pilot read the file; that belongs in `observed_time_unix_nano`.

For an LLM span:

- Start it at the corresponding `llm.request` boundary: the prompt submission
  for the first step, or the point at which the next model input becomes
  available after a tool result for a later step.
- End it at the paired `llm.response` boundary: the earliest native timestamp
  that proves model output for that step, including reasoning, text, or
  tool-call intent.
- Prefer a transcript response timestamp over an earlier or later `Stop` Hook
  observation. Use the Hook only as a documented fallback when the transcript
  has no response time.
- Pair request and response by stable session/turn/step identity. Never pair
  unrelated adjacent records merely because their order looks plausible.

For a TOOL span:

- Use the matched `tool.call`/`PreToolUse` time as the start and the matching
  `tool.result`/`PostToolUse` time as the end.
- Correlate by a stable tool-call ID. A positional fallback is unsafe when
  calls are parallel. Hook identity may repair a missing transcript identity
  only when exactly one match is possible.
- Set `gen_ai.tool.call.duration` to `result time - call time` in milliseconds
  only when both boundaries exist and the result is positive. Otherwise omit
  the duration.
- If the required tool name, call identity, or event timestamp cannot be
  established, omit the affected tool event instead of emitting `unknown`,
  zero, or a guessed value.

Acceptance tests must convert normalized events into spans and assert the exact
LLM and TOOL start/end times, not just the presence of events or attributes.
Use realistic Unix epoch timestamps in converter tests; very early synthetic
epochs can trigger timestamp clamping in telemetry libraries and hide the
actual pairing behavior.

### Checkpoints under transient failures

Treat “the source was not observed” and “the source was deleted” as different
states:

- Start every collection cycle from a copy of the last committed offsets and
  file metadata. A directory scan, `stat`, or read error preserves that state.
- Return an explicit scan-completeness signal. An empty result from an
  incomplete scan is not evidence of deletion.
- Remove per-file checkpoints only after a complete inventory and a definite
  not-found result. Permission errors, temporary unmounts, rename windows, and
  other I/O failures must retain the checkpoint.
- Detect replacement or truncation using file identity and size before
  resetting an offset. Never advance past an incomplete JSONL record.
- When the producer writes a turn in several chunks, wait for a stable semantic
  boundary (for example, observe the same file snapshot after `Stop`) before
  parsing and advancing the offset.
- On first discovery, deliberately choose and test whether existing history is
  baselined or replayed. Do not let that choice emerge accidentally from a
  default offset.

Pilot's common input lifecycle considers a batch accepted once `BaseInput` has
emitted it to the `InputManager` queue, then persists the input state without
waiting for a flusher acknowledgement. Do not add a private pending-batch
protocol or local outbox to one integration unless the whole delivery contract
requires it. The normal trade-off permits a small duplicate or loss window
around process crashes while keeping checkpoint behavior consistent across
inputs.

Required recovery tests should cover a restart, a partial final record, a
temporarily unavailable directory that later returns, file truncation or
replacement, and confirmed deletion. The unavailable-directory test must prove
that both the old checkpoint and any unconsumed Hook evidence survive.

### Multi-process Hook event spool

When hooks may run concurrently in multiple agent processes, store structural
Hook evidence as an ephemeral per-session spool:

1. Require a stable session ID and transcript path. Derive a filesystem-safe
   session directory name from sanitized text plus a hash; never trust the raw
   ID as a path.
2. Write one immutable file per event. Use a unique name containing enough
   entropy to avoid collisions across processes.
3. Create a same-directory temporary file with exclusive creation, write one
   complete JSON object, and atomically rename it to its published extension.
   The collector reads only published files, so it can never observe a
   half-written record.
4. Keep the hook fail-open: logging failures must not change or block the
   agent's behavior. Restrict directory and file permissions where supported.
5. Scope matching by canonical transcript path and session ID. Treat Hook data
   as a supplement to the transcript, and consume only uniquely matched
   structural evidence.
6. Delete only the exact observed event versions associated with a checkpointed
   source generation. A byte watermark alone does not acknowledge a newly
   published prompt at that same offset or a rewritten file's smaller offset.
   Remove the session spool when deletion of the corresponding transcript is
   confirmed by a complete scan. Clean abandoned temporary files only after a
   grace period so a live writer is not raced.

This spool has the transcript's lifecycle; it is not a permanent audit log and
does not need size-based rotation. Its boundedness comes from consuming
checkpointed events and deleting sessions whose transcripts are gone.

For a working reference, see
`assets/hooks/workbuddy-hook-event-writer.mjs`,
`src/inputs/workbuddy/workbuddy-input.ts`, and their tests in
`tests/unit/hooks/workbuddy-hook-event-writer.test.ts` and
`tests/unit/inputs/workbuddy-input.test.ts`.

### Qoder / QoderCN transcript ownership

Both editions use `BaseQoderTraceInput`. On the same host, `qoder-trace` and
`qoder-cn-trace` are discovered and started independently and keep separate
checkpoints. Add shared behavior to the common collection flow. Select history,
intercept files and SQLite sources by edition. Never infer CN agent identity
from a database path. With `serviceNamePrefix`, the international CLI and CN
append `-qoder-cli` and `-qoder-cn` respectively. A global `serviceName` assigns
one fixed name to both.

Both adapters use a thin Hook and a collector-owned incremental reader, following
Codex's lifecycle notification/background parsing pattern. The Hook publishes
bounded session/path/size metadata and invocation identity/context snapshots. It
does not read transcript bodies, query CLI login status, or spawn retry workers.
Synchronous Interceptor policy evaluation remains a separate path.

Qoder CLI can resume a reply truncated by `max_tokens`. The collector holds the
following `last-prompt` until it sees the next message. A token-limit retry must
carry `isMeta`, belong to the same session and point to the truncated reply's
`uuid` through `parentUuid`. The retry stays in the same turn and supplies the
next model request, leaving the original prompt intact. The pending turn
survives scans and restarts. A different message or stable EOF after the
default five-second settling period closes it. Committed turns stay closed.

Desktop discovery also reads user metadata from `main.sqlite` in pages of 32 rows.
Each cycle retries up to 16 pending rows. Match App turn IDs and Stop request
IDs in native file order. Before choosing a starting prompt, check for earlier
requests on later pages and in the retry queue. If a database read fails, saved
retries protect a session even before it has a file cursor. A later Stop cannot
skip those turns on restart. Unrelated sessions can proceed. Incremental scans
pause at the affected prompt and count input rows and bytes as the cursor advances.

For an unchanged file, keep up to 128 recent completed request hashes awaiting
App notifications. This lets late notifications match even at the same file
size. Remove only acknowledged versions after saving the checkpoint and retain
pre-submit Hooks. Repository-scoped collection still requires Stop.

When the notification queue is full, the collector can use App observations
from the current poll to locate requests in the same file after path and
workspace checks. This covers up to 32 new rows and 16 retries per poll.
Unpublished observations remain subject to the existing retry policy and
carry no disk receipt. The 128-slot limit and Hook acknowledgement rules stay
in effect.

`state/qoder-transcripts/<qoder|qoder-cn>/sources/<hash>/source.json` preserves the
first observation. `events/` coalesces identical watermark/event/context notices.
Each notice is at most 16 KiB, with up to 128 distinct notices per source. A
short per-source SQLite transaction gate reserves capacity before publication,
including competing Hook processes. It writes no business/schema data and uses
the required Node SQLite runtime. The OS releases a crashed process's gate;
mtime does not authorize stealing a live holder. Keep the gate file in place
while sources are active. Reclamation uses the same gate and checks the exact
notice version recorded in the saved checkpoint, so an old byte cursor cannot
delete a future prompt or rewritten-file Stop. Hook contention
has a 25 ms wait budget; native parsing and CLI commands never run inside this
gate. This does not impose a hard timeout on synchronous OS I/O. A
capacity condition produces a rate-limited diagnostic; existing sources continue
native polling. Bodies remain in Agent-owned files. Scalar offsets use the
existing Input StateStore; covered notices are reclaimed on the following cycle
after its save. Source descriptors and scalar cursors grow with known sessions;
there is no lifetime session admission cap or age-based deletion of unread data.

Qoder native recovery keeps corrupt/over-limit bytes in the original transcript and stores at most 32 quarantine ranges. Complete bad lines advance the physical cursor; partial over-limit lines persist only their scan position and a small witness while seeking LF. Legacy migration counts physical newlines without parsing JSON. Valid later Turns continue. Retained valid events in a damaged or over-budget Turn carry `agent.transcript_incomplete=true` through JSONL and OTLP; this is not arbitrary-size lossless capture or a fabricated completion.

Initial delayed prompt ownership uses the real Hook `request_set_id` and the same session's ordered SQLite user-request inventory, read in 256-row metadata-only keyset pages. Transcript UUIDs use a different namespace. Source clocks validate the ordered pairing; timestamps or repeated prompt text never select a nearest candidate. Missing, tied or contradictory evidence leaves an explicit unresolved range. The live cursor proceeds independently, and later positive evidence backfills only that range without replaying delivered Turns. Ownership lookups rotate fairly under one shared lookup budget per cycle.

The Qoder/CN Hook wrappers require an unflagged SQLite-capable runtime (Node 22.13+, 23.4+, or newer; see [Node documentation](https://nodejs.org/download/release/v24.20.0/docs/api/sqlite.html)). An obsolete pin is rejected before selecting a managed runtime. The runtime/diagnostic paths must preserve the Hook protocol. An `EPERM` PID probe is not ownership proof: old retry locks still undergo the bounded birth-time check; an unverified genuinely live owner remains protected and diagnosed rather than stolen by age.

Qoder acknowledges only the revision of `extra.qoderTranscripts` that actually
reached disk. An ordinary write failure retains notices and pauses optimistic
native progress while the existing cycle retries the save. A settled save promise
or the output-hold-only `saveFailed` flag does not establish durability. Updates to
unrelated fields do not invalidate a saved native cursor. Regression tests must
exercise collect → output queue → successful save, rather than calling `collect`
directly and assuming its in-memory state models a durable restart.

Canonicalize the nearest existing ancestor before publishing a missing path,
including symlink parents and dangling file links. File creation must not change
its source key. Legacy retry locks get a short incomplete-write grace; expired
live PIDs are checked against process birth time before being treated as owners.
An actually active old worker remains protected from concurrent takeover, with a
diagnostic for prolonged/unverified ownership. Inspection is bounded and cached.

Upgrade-only Hook history uses a separate 4 MiB/cycle chunked reader with a
32 MiB complete-record limit. A legal record can span cycles; complete-line
offsets and partial UTF-8 survive restart without replay. Unchanged tails read
zero body bytes. Beyond the record limit, discard only the in-memory body,
retain the source file, record a bounded quarantine byte range/diagnostic, and
scan through its newline before consuming following records. Such over-limit
records are not reported as successfully collected; arbitrary-size lossless
collection is not claimed.

Each Input serializes collection. A normal cycle scans up to 4 MiB, visits 64
sources and completes 32 Turns. Completing a line or restoring an evicted active
Turn can exceed this soft scan budget. One Turn is limited to 16 MiB / 8,192
records, the body cache to 32 MiB of source bytes, and the metadata cache to 4 MiB.
These are read/cache budgets, not process RSS limits. Damaged/over-limit native
ranges follow the quarantine protocol above and retain their original bytes.
Corrupt metadata and I/O failures retain the prior cursor and a rate-limited
diagnostic; other sources continue.

Test state transitions in the actual Input order: saved checkpoint → next prompt
before its user row → ACK → collect, and in-place truncation → new Stop → ACK.
Also cover missing/symlink paths becoming real files, stale/corrupt upgrade
locks, live-owner expiry, crash release, and a large old line followed by a
normal line. Independent happy-path tests of each component do not establish
these combined behaviors; check source identities/payloads and read work too.

Native and metadata opens verify the opened handle is a regular file. On Unix,
nonblocking open also prevents a path replaced with a FIFO between `stat` and
`open` from stranding collection. Rejected handles are closed and leave the
previous cursor intact, allowing recovery when the file is repaired.

A first UserPromptSubmit anchors an open native user row or leaves a closed
prefix unresolved until request ownership is proved. A first Stop searches backward for the current real
user message instead of replaying the full history. Later reads use byte offsets,
preserving partial lines, active Turns and restart recovery. Late third-party
Hook progress does not define a new Turn. A last-prompt, SessionEnd or next real
user row seals a range; a terminal-only tail waits for stability and a five-second
writer grace period inside the collector. Existing tool/token enrichment and
shared outputs remain in use.

This path covers Qoder IDE, Qoder CLI, QoderCN and the JetBrains integration
(`qoder-idea`), which reuses Qoder storage and SQLite enrichment. Qoder Work
and Work CN have separate Hooks, parsers and Inputs. Their legacy Hook still
reads a full snapshot and requires its own migration and acceptance; it does
not use this transcript reader.

Independent Qoder turns export ENTRY as an actual root. The beta.13 util
converter uses a virtual parent (`0000000000000001`) to inherit the source
Trace ID. Pilot's Qoder adapter instead uses the public SDK IdGenerator and
root Context to create ENTRY under that same Trace ID, without modifying
ended spans. This applies only when input markers (`event.name=other`) carry
no valid `parent_span_id`. Explicit upstream parents, including a real parent
whose ID happens to equal the virtual value, pass through unchanged. Internal
LLM/TOOL parent pointers are not treated as upstream parents. Span counts,
messages, tool results and token usage remain unchanged.

Upgrade converts legacy per-session line cursors into byte offsets in bounded
chunks, and defers takeover while an old retry worker is alive. Existing Hook
history JSONL is still consumed incrementally; deleting checkpoints or native
sessions is unnecessary. Rollback does not consume the new byte cursor: verify
its data boundary using the target version's original history recovery policy.

## Register The Agent

When a custom input class is needed:

1. Add the agent to `src/types/client-type.ts`.
2. Import and register the input in `src/core/orchestrator.ts`.
3. Map listener IDs to the public agent ID so `agent-control.json` and `config.agents` work.
4. Add default listener configuration when the input needs polling.
5. Add the built-in agent definition to `agents.d/`.

If your integration follows an existing hook or plugin record shape, keep the code change smaller by reusing the existing base input and `transformHookRecord`. The input still needs to be registered in the collector startup path.

## Quality Acceptance Gates

An integration is ready only after all applicable gates below pass.

### Memory use when converting long turns

Compatible completed turns use shared step-by-step conversion and await each
bounded export before releasing finished spans. Existing adapters retain native
IDs, parent relationships, full messages and per-call/turn token aggregates.
Unsupported event shapes keep the existing batch path and its memory risk;
source events, current history and a single large span can still grow.

`npm run perf:turn-stream` checks long-turn memory, unique spans and token totals
in separate Node processes with a 256 MiB old-space limit. It is a converter
regression, separate from native-client and collector/backend validation.

### Field quality

- Fields marked Required in the [Output Event Schema](output-event-schema.md) must have 100% coverage. Conditionally Required fields must have 100% coverage whenever their condition applies.
- Report Recommended-field coverage separately for each `event.name`. When the source does not expose a field, record that evidence instead of inventing `unknown`, zero tokens, zero duration, or another plausible-looking default.
- Preserve native JSON types in JSONL: numbers and booleans remain scalars, while messages, tool arguments, and tool results remain arrays or objects as defined by the schema.
- Validate Unix-nanosecond timestamps, trace/span identifiers, non-negative token values, and positive tool duration in milliseconds. Omit duration when the source cannot establish a positive elapsed time.

### Event topology and recovery

- Every model step has a paired `llm.request` and `llm.response`.
- Match each `tool.call` and `tool.result` by `gen_ai.tool.call.id`; parallel tool calls must not collide.
- Keep session, turn, and step identifiers consistent, with at most one `gen_ai.turn.start` and one `gen_ai.turn.end` per turn when those markers are emitted.
- Event IDs are unique within a run and deterministic when the same source record is replayed.
- Checkpoints survive restart, emit only appended data, tolerate partial records, and do not replay unbounded history.

### Privacy and fixtures

- Send exposed prompts, completions, reasoning, tool arguments, and tool results through the reporting and masking pipeline.
- Keep secrets out of source-specific extension fields unless they are required and subject to masking.
- Verify `mask.mode: all` masks supported secrets and personal sensitive data in emitted output. See [Data Masking](masking.md).
- Hook and plugin code must fail open so telemetry cannot block the source agent.
- Commit only synthetic fixtures. They must not contain real prompts, transcripts, user names, home paths, repository paths, session IDs, or credentials.
- Prefer the smallest set of tests that covers distinct semantic branches; do not add duplicate tests solely to increase test count.

### Required scenarios

Cover detection/deployment, hook or plugin record generation, checkpointing, content reporting, and masking. Exercise at least:

- a text-only turn;
- one tool call;
- parallel tool calls and their results;
- an explicit failure or cancellation;
- restart/replay and incremental append.

### Final installed-product acceptance

- Run typecheck, the full unit/integration suite, build, and package installation.
- Record the target JSONL line count before the probe and analyze only rows appended by the new interaction.
- Exercise the real agent: use its CLI for CLI agents and Computer Use for GUI agents.
- Report event counts, per-event field coverage, correlation checks, native-type checks, privacy checks, and any evidence-backed gaps.
- Run the JSONL validator with `E2E_JSONL_STRICT=1` and explicitly select the
  agent under test with `E2E_JSONL_AGENT_FILTER=<agent-id>` when it is outside
  the default headless L1 set. For example, WorkBuddy GUI acceptance must use
  `E2E_JSONL_AGENT_FILTER=workbuddy`. Strict mode is the single automated
  quality gate; do not add agent-specific bypass modes.

## User Documentation Checklist

When adding a public agent, update:

- Update the collection capabilities in both READMEs. Add a row per client to the [platform catalog](agent-platform-support.json). Clients that share a deployment definition can share an `id`. Cite the support basis in `evidence`. Use `CMS` for the [Alibaba Cloud guide](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/ai-application-access-ai-coding-agent/) or cite a PR, test or maintainer declaration.
- Set each of `darwin`, `linux` and `win32` to `supported`, `unsupported` or `unverified`. Only `supported` renders as ✅. Use `unverified` when evidence is missing. The `platforms` field in `agents.d` only restricts deployment.
- Run `npm run docs:platforms` to regenerate both README matrices and `npm run docs:platforms:check` to verify them. Register runtime-only agents without deployment definitions in the generator as well.
- Configuration examples if the agent needs special setup.
- [Data Masking](masking.md) if the agent emits new sensitive content fields.
- [Output Event Schema](output-event-schema.md) only when adding stable public fields.
