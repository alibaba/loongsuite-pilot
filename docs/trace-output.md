# Trace Output

English | [简体中文](zh-CN/trace-output.md)

Trace output exports GenAI activity as OpenTelemetry traces. Use it when you want to analyze sessions, turns, model calls, and tool calls in a trace or APM backend.

Trace output is separate from log output. SLS, JSONL, and HTTP receive event records; OTLP trace output converts those records into trace spans.

## Claude Code progress during a turn

Pilot follows the active transcript after `UserPromptSubmit`. A complete model
response can produce an LLM span before Stop. Each matched tool result produces
a TOOL span. STEP follows the last parallel tool, or the finished model call
when no tools were requested. The default poll interval is 10 seconds. Backend
indexing adds latency. This operates on complete records, with no per-token events.

Use the trace ID to find early spans. Their parents may be absent until Stop,
StopFailure or Interrupt closes the turn and exports AGENT and ENTRY. Pilot
journals the prefix and tracks delivery per destination. After a restart it
reuses the same IDs. A lost acknowledgement can still cause redelivery.

With an unambiguous native agent ID and tool call ID, Pilot follows a
sidechain under its own turn. Its completed steps can appear before the child
finishes, even after the parent has stopped. The child AGENT attaches to the
delegating TOOL. An asynchronous launch closes the tool. A later native result
notification belongs to the receiving turn. Each AGENT counts its own tokens.

An unidentifiable prompt, repository admission rules or Skill loading
can defer collection until Stop. If a turn spills
to disk (8 MiB per turn or 32 MiB across resident journal payloads), remaining
spans wait for terminal replay. Native Claude Code uses registered hooks
directly. Pilot retires its old shell wrapper. Request IDs, start times
and system instructions come from linked native records when available.
For TTFT and gateway spans, see [Claude Code model gateway tracing](../README.md#claude-code-model-gateway-tracing).
Multiple HTTP attempts may share one LLM span.

## Codex subagents

Codex child turns buffer and export independently with their own session, turn
and step IDs. Confirmed delegation attaches the child AGENT under the actual
reserved parent TOOL span, followed by the child's STEP and LLM/TOOL spans.
Only the child's virtual ENTRY is transparent. Parent completion neither ends
background child work nor stretches the tool interval.

An unresolved or already independently emitted turn keeps its own root; late
correlation does not replay exported spans as updates. Incoming invocation is
scoped to actual work; outgoing invocation belongs to its delegation tool.
Standard and short model/tool event names are adapted at the trace boundary;
Agent invoke/result audit records do not add spans, steps or usage.
With OTLP enabled, pending Codex turns persist in `logs/codex-pending-turns/`
before input checkpoints advance; shutdown does not export partial turns.
Codex and Antigravity share a 512 MiB pool with additional reserves by default.
When a batch exceeds the remaining space, Pilot keeps its checkpoint in place
and waits for an acknowledgement or removal before retrying. If an unfinished
turn needs more space to complete, check available disk space before raising
`LOONGSUITE_CODEX_PENDING_MAX_BYTES` and restarting.
Export acknowledgements retain the latest 10,000 turns. Uncertain network
delivery may still retry stable IDs. An unreadable journal directory prevents startup.
After a write failure, repair storage and restart from the durable cursor.
Codex SLS/HTTP log sends await actual network success before allowing input
checkpoints to advance. A failed delivery holds the shared checkpoint until
the output is repaired and the collector restarts. Partial multi-output success
or uncertain acknowledgements can still repeat stable IDs; this is at least once.
See [verification status](zh-CN/codex-subagent-verification.md) for separate
source, output, installed-runtime and cloud evidence.

### Large Codex turns

When a completed or interrupted Codex turn has spilled to disk, Pilot checks
event order and pairing before exporting. For compatible turns it reads the
payloads of each complete step from the original journal. Late tool results
stay with their calls. This trades an extra read for a lower memory peak and
leaves the on-disk format, content policy and destination receipts unchanged.

Memory still depends on the number of event IDs, the largest step, any history
needed to reconstruct delta-only requests and the exporter batch. Legacy mixed
event aliases, incompatible line endings and turns that fail the streaming
preflight can still require full batch conversion.

For spilled turns, `pilot_trace_runtime` reports deferred JSONL bytes, largest
restored group, record and fallback counts, and restore and export times.
The `codex_{restore,convert,export}_{rss,heap}_max_bytes` fields are sampled
process high-water marks since startup. They include other activity and may miss
short spikes. Export includes serialization and transport.

### Pending trace capacity

Codex, Hermes, OpenClaw, Antigravity Desktop and CLI, and Trae share the
pending journal. By default, each of the six agent types has 8 MiB for its
own pending records. Bytes beyond that use a shared 512 MiB pool. A batch
with a terminal event for an existing turn can use an additional 8 MiB
shared by all agents. The combined budget is at most 568 MiB.
Existing records count after restart, except for the inherited bytes described below.
ACKs and receipts are separate.

Setting `LOONGSUITE_CODEX_PENDING_MAX_BYTES` to a positive integer disables
these allowances and sets a strict combined limit in bytes. A batch that
still cannot fit waits with its input checkpoint held. Restarting does not
clear a backlog. Check export failures and missing turn completions before
changing the limit. Never delete unfinished turns to make room.

When space is released, parked Codex batches reuse their measured sizes to
skip retries that still cannot fit. The journal logs at most one quota error
per minute and includes the number suppressed since its previous quota log.
Unrelated live deliveries do not restart an unsuccessful recovery sweep
while unconfirmed output remains above the read-ahead threshold.

## Recovering pending traces after an upgrade

Keep `logs/codex-pending-turns/`, input checkpoints and delivery receipts.
Normal upgrades resume each rollout at its saved cursor. Losing an individual
cursor can cause that file to be read from the beginning. At each delegation
depth, Pilot prioritizes woken rollouts and small new files, then shorter unread
tails. A short turn can finish and free space for a longer one. File order is
preserved within each rollout. Cursors that change shared delegation state
commit with those changes. An unrelated quota wait does not hold them back.

Codex pauses scanning when unconfirmed output reaches 32 batches or about
8 MiB of serialized entries. Parked deliveries still count. The current decoded
segment can exceed these thresholds, and one small new or woken rollout can
still try to make progress. A writer whose output was accepted can continue
reading even when its checkpoint must commit with another writer's changes.

While waiting for journal capacity, each full poll also checks one previously
checkpointed open turn in rotation. If it finds a real end within 1 MiB and
the recovered output appears to fit in one batch, normal delivery retries the
actual quota check. If capacity changes, smaller turns can still use the
remaining space in the 1 MiB recovery budget. Pilot keeps at most 32 such
batches pending. After an unsuccessful sweep Pilot backs off for up to 60
seconds or until pending output falls below the read-ahead threshold.

These thresholds control read-ahead. Process memory
also depends on the largest decoded turn, pending trace buffers and export.
If no continuation fits, Pilot retains the pending data and waits for space.

The existing 8 MiB closing margin has cumulative watermarks. After the shared
pool fills, native Codex continuations of inherited turns can use up to 4 MiB,
new native turns up to 6 MiB and terminal batches for existing turns up to
8 MiB. Private allowances for other agents remain protected. If a batch still
cannot fit it waits. There is no additional 512 MiB backfill allowance.

Pilot records verified inherited excess in `legacy-bytes-v1.json`. For example,
a 529 MiB Codex-only backlog gets a 9 MiB adjustment. An installation first
encountered with over 568 MiB of pending files still has 520 MiB charged.
Existing files stay in place and appended bytes remain charged. Physical
usage can exceed the default budget. An explicit
`LOONGSUITE_CODEX_PENDING_MAX_BYTES` always covers all journal bytes.

### Missing Codex rollouts

- At most hourly, following a complete inventory, Pilot checks unfinished native
  turns against known default-tree checkpoints. The parent must be accessible
  and both the original and same-named archive must be absent. The clock starts
  on confirmed absence. File age, read errors and delivery failures do not qualify.
- After three days Pilot isolates the journal in place and skips automatic replay
  across restarts. Bytes stay charged and matching continuations can reload the
  original prefix. A present or unverified source resets the missing clock.
- By default, seven days after the first confirmed absence, Pilot checks each
  isolated file again before permanent deletion. Changed identity or content,
  delivery receipts, terminal records, malformed lines or incomplete tails
  prevent deletion. Expiry leaves the source checkpoint intact and creates
  no delivery acknowledgement. Set
  `LOONGSUITE_CODEX_ORPHAN_RETENTION_DAYS=0` to isolate indefinitely.
  Positive integer overrides must be at least 7. Invalid values disable deletion.
- In `pilot_trace_runtime`, `codex_quarantined_turns` and `codex_quarantined_bytes`
  describe current isolation. `codex_evicted_turns_total` and `codex_evicted_bytes_total`
  count removals in this process. The eviction reason is `rollout_missing`.

### Background replay and destination retries

At 128 MiB or 512 pending files, startup checks file metadata and acknowledgements
and schedules background recovery one turn at a time, oldest first. Live
continuations load their own prefix on demand. Network errors and HTTP 408, 429,
502, 503 and 504 retry with backoff from 30 seconds to 30 minutes, plus queue
and network delay. For other explicit HTTP 4xx or 5xx responses such as 403,
Pilot keeps the journal and pauses automatic retries for that turn and target.
Check the reported status, correct the cause and restart the collector to replay
the retained turn. Other destinations can still recover independently. Incomplete
turns wait for a terminal event or the agent's completion policy.

Multi-target delivery records hashed receipts for successful destinations.
Pilot acknowledges a turn and removes the pending file after all destinations
succeed. A first replay from an older version can repeat delivery because that
version stored no per-target receipts. A crash before saving a receipt, changed
routing or unstable batch IDs can also cause retries. Older versions can read
the files after rollback and apply their original replay and budget rules.
Check HTTP status or network codes in the logs if a destination stays down.
Collection will wait for capacity again if the new budget fills up.

## Generic OTLP Trace Output

```json
{
  "collectTrace": true,
  "serviceName": "my-agent-service",
  "otlpTrace": {
    "endpoint": "https://otel-collector.example.com",
    "headers": {
      "Authorization": "Bearer token"
    },
    "resourceAttributes": {
      "deployment.environment": "prod"
    },
    "debug": false,
    "turnIdleTimeoutMs": 300000
  }
}
```

| Setting | Description |
|---------|-------------|
| `collectTrace` | Master switch for trace export. |
| `serviceName` | Exact `service.name` shared by every agent, OTLP backend, and SLS backend. |
| `otlpTrace.protocol` | `http/protobuf` (default) or `grpc`. Unsupported values trigger a warning and use the default. |
| `otlpTrace.endpoint` | For HTTP, Pilot appends `/v1/traces` if missing. For gRPC, use only the service address, such as `http://localhost:4317` (plaintext) or `https://collector.example.com:4317` (TLS). |
| `otlpTrace.headers` | HTTP headers or gRPC text metadata, including credentials. |
| `otlpTrace.compression` | `gzip` (default) or `none`. |
| `otlpTrace.serviceName` | Legacy trace-only service-name base. Pilot appends `-<agentType>`; top-level `serviceName` takes precedence and disables the suffix. |
| `otlpTrace.resourceAttributes` | Extra OpenTelemetry resource attributes. |
| `otlpTrace.debug` | Enables local debug output for trace conversion. |
| `otlpTrace.turnIdleTimeoutMs` | Turn-level aggregation idle timeout; defaults to `0` (disabled). Hermes turns covered by the native completion observer wait for actual completion even when a timeout is configured. An aged buffer emits one diagnostic with its pending record count and age. Older or uncovered producers retain the configured idle fallback. |

Hermes observes actual call completion, including early returns, failures and cancellation that bypass
native completion hooks. Normal hooks and the call observer do not emit duplicate completion records;
other active calls in the same session continue collecting. Ownership follows session-id changes caused
by compression within that native call. The private `agent.hermes.native_run_observer: true` field is
emitted only for turns actually covered by the observer; `realtime-v1` alone does not advertise it.
If the native entry is unavailable, the plugin diagnoses it once and retries lazily with a five-second
backoff. Uncovered calls keep the previous idle behavior, which can truncate late data; updating only
the collector does not fix an already-running old plugin. Restart Hermes after updating the plugin.

Live turns have no forced age cutoff: a time-based flush would again discard later tool/model events.
Pending buffer count and `oldest_buffer_age_ms` remain visible in the `pilot_trace_runtime` status
snapshots, under the existing buffer-count cap. On Linux in the same PID namespace, the new plugin
records the producer's process identity. After the collector confirms that process has exited and the
buffer has been idle for at least five minutes, it waits at least one more minute and checks that the
durably persisted input cursor has reached EOF for every extant source segment. When it has not, recovery
requests normal input collection without waiting behind another source's output backpressure and checks
again later. Consumed closed segments remain reclaimable; the final segment of an exited process is
retained while a turn still needs recovery, until export or durable normal completion. It then exports
completed spans with `agent.hermes.collection.incomplete=true` and
`agent.hermes.collection.end_reason=producer_process_exited`. Unpaired requests and tool calls are
not fabricated into complete spans. Missing or unreadable source files, a partial final line, a disabled
input or unaccepted output keeps the turn pending. Older plugins without process identity, other PID
namespaces, non-Linux systems and unidentifiable owners do not use this recovery. The check covers the
identified producer's files and cannot prove another process will not continue the same turn. The journal
retains pending data across collector restarts, but does not guarantee end-to-end exactly-once delivery.
The source index and deferred recovery each track up to 10,000 turns, with up to 16 sources per turn;
exceeding a limit emits a warning and retains Hermes raw sources until the collector is restarted.

OpenClaw observes completion with `agent_end` and retains the `llm_output` collection boundary. It does
not register `before_agent_finalize`: that answer-revision hook makes supporting hosts buffer replies
until the turn ends. Restart the host after updating the plugin to remove existing listeners.

Environment variables:

| Variable | Description |
|----------|-------------|
| `LOONGSUITE_PILOT_COLLECT_TRACE` | Set `false` or `0` to disable trace export. |
| `LOONGSUITE_PILOT_SERVICE_NAME` | Exact service name shared by all agents and reporting backends. |
| `LOONGSUITE_PILOT_OTLP_ENDPOINT` | OTLP trace endpoint. |
| `LOONGSUITE_PILOT_OTLP_PROTOCOL` | Overrides `otlpTrace.protocol`. |
| `LOONGSUITE_PILOT_OTLP_HEADERS` | JSON string for HTTP headers or gRPC text metadata. |

## Custom Span Enrichment

Use `otlpTrace.spanEnrichers` to load trusted local `.mjs` modules that derive attributes
such as `gen_ai.skill.*` from the completed `gen_ai.tool.*` fields. This also works
with CMS/ARMS and managed trace backends, without adding a generic OTLP endpoint.

```json
{
  "otlpTrace": {
    "spanEnrichers": ["$PILOT_DATA/span-enrichers/tool-skill.mjs"]
  }
}
```

Each module must default-export an object with a synchronous `enrich(span, context)` method:

```js
export default {
  enrich(span, context) {
    const attrs = span.attributes;
    if (attrs['gen_ai.span.kind'] !== 'TOOL') return;
    if (attrs['gen_ai.tool.name'] !== 'exec') return;
    const raw = attrs['gen_ai.tool.call.arguments'];
    if (typeof raw !== 'string') return;
    const args = JSON.parse(raw);
    if (typeof args.command !== 'string' || !args.command.startsWith('npm test')) return;
    return {
      'gen_ai.skill.name': 'run-tests',
      'gen_ai.skill.id': 'run-tests',
      'gen_ai.skill.version': '1.0',
    };
  },
};
```

Execution order: `event conversion → built-in enrichment → custom enrichers → debug/failure logs and OTLP export`.
This is a Pilot pre-export transform, not OpenTelemetry `SpanProcessor.onEnd`.
Pilot creates a new export view instead of letting plugins mutate ended SDK spans.

- `span` exposes readonly `name`, `traceId`, `spanId`, and `attributes`, including frozen
  attribute arrays. `context` exposes readonly `agentType` and the final `serviceName`.
  Raw events, SDK spans, and resource mutation are not exposed.
- Return an attribute object or `undefined`. Values may be strings, finite numbers,
  booleans, or homogeneous arrays (including null/undefined array entries).
  Nested objects, deletion, and asynchronous callbacks are unsupported. Invalid patches
  are discarded atomically. Plugins run in configuration order; later plugins see earlier
  patches and override matching keys, including built-in attributes.
- Paths may be absolute, start with `~/` or `$PILOT_DATA/` (the configured data directory),
  or be relative to the directory containing `config.json`. At most 16 modules are loaded,
  deduplicated by real path. No directory scanning takes place.
- Modules load once on first conversion; restart Pilot after editing them. Loading waits
  at most 5 seconds per module. Load failures, invalid exports, and callback exceptions do
  not block trace export. Callback errors are logged once per plugin without exception
  text that might disclose tool content. SDK `forceFlush`/`shutdown` methods are not called.
- Plugins only see attributes retained by collection/privacy settings and cannot recover
  missing or redacted content. Different backend service names may convert the same turn
  separately; keep mappings fast and free of side effects.
- Plugins execute inside the Pilot process. Only load trusted code. A load timeout does
  not cancel module execution and cannot interrupt synchronous infinite loops. Frozen
  views and exception handling are not a sandbox. New attributes do not pass through
  input masking again; do not reintroduce sensitive information.

## ARMS/CMS-Compatible Trace Output

Pilot also supports a CMS-style trace configuration:

For custom-domain endpoints, see [CMS Trace Project routing](cms-trace-routing.md).

```json
{
  "collectTrace": true,
  "cms": {
    "licenseKey": "your-license-key",
    "endpoint": "https://your-arms-endpoint/v1/traces",
    "workspace": "your-workspace",
    "debug": false
  }
}
```

Environment variables:

| Variable | Description |
|----------|-------------|
| `LOONGSUITE_PILOT_CMS_LICENSE_KEY` | CMS or ARMS license key. |
| `LOONGSUITE_PILOT_CMS_ENDPOINT` | CMS or ARMS trace endpoint. |
| `LOONGSUITE_PILOT_CMS_WORKSPACE` | Workspace header value. |

## Multiple Trace Backends

Trace export sends the **same** converted spans to **every** configured backend at once (convert once, fan out at export). The backends come from the union of:

- `otlpTrace` (generic OTLP, user config)
- `cms` (ARMS/CMS shorthand, user config)
- `innerTrace.otlp[]` and `innerTrace.cms[]` (managed backends, see below)

> **Behavior note:** `otlpTrace` and `cms` are now **additive**, not mutually exclusive. In earlier versions, configuring both meant only `otlpTrace` was used. After upgrading, spans are delivered to **both** — review your config if you don't want duplicate delivery.

Generic OTLP backends can mix HTTP and gRPC. CMS and ARMS shorthand entries always use HTTP/protobuf.
Pilot deduplicates backends by protocol, normalized URL, full headers and service name.

Shared vs. per-backend settings (spans are converted once per distinct `service.name`):

- **Shared across all backends:** `resourceAttributes`, `resourceAttributeKeys`, `spanAttributePassthroughPrefixes`, `maxExportBatchBytes`, `turnIdleTimeoutMs`.
- **Per-backend** settings include protocol, endpoint URL, headers, compression and `service.name`.

A failing backend is isolated — it does not block the healthy backends, and its failed spans are persisted separately under `~/.loongsuite-pilot/logs/otlp-failed/<service>-<agent>__<backend-name>-YYYY-MM-DD.jsonl`.

### Managed backends (`configs/inner/data_config.json`)

Managed/hosted deployments can push extra trace backends via `~/.loongsuite-pilot/configs/inner/data_config.json` (the same file already used for managed SLS endpoints). These are **added** to whatever the user configured in `config.json`:

```json
{
  "sls": [ /* managed SLS endpoints (unchanged) */ ],
  "serviceNamePrefix": "managed-service",
  "otlp": [
    {
      "name": "team-collector",
      "protocol": "http/protobuf",
      "endpoint": "https://collector.internal:4318",
      "headers": { "x-token": "..." },
      "compression": "gzip"
    }
  ],
  "cms": [
    {
      "name": "managed-arms",
      "endpoint": "https://proj-xxx.../apm/trace/opentelemetry",
      "licenseKey": "...",
      "workspace": "...",
      "project": "..."
    }
  ]
}
```

| Field | Applies to | Description |
|-------|-----------|-------------|
| `serviceNamePrefix` | top-level | Service-name prefix for **all** managed backends — trace (`otlp[]`/`cms[]`, as `service.name`) and log (`sls[]`, as the `__service_name__` tag) — keeping them distinct from user backends. Optional; falls back to the user `serviceNamePrefix` when omitted (no differentiation). A user-configured top-level `serviceName` overrides this prefix. |
| `otlp[].name` / `cms[].name` | both | Label used in logs and in the per-backend failed-log filename. Optional (defaults to `inner-otlp-<i>` / `inner-cms-<i>`). |
| `otlp[].endpoint` | otlp | HTTP base URL or gRPC service address. |
| `otlp[].protocol` | otlp | `http/protobuf` or `grpc`. If omitted, inherits `LOONGSUITE_PILOT_OTLP_PROTOCOL` or, if unset, `otlpTrace.protocol`. |
| `otlp[].headers` | otlp | HTTP headers or gRPC text metadata. |
| `otlp[].compression` | otlp | `gzip` (default) or `none`. |
| `cms[].endpoint` | cms | ARMS/CMS trace endpoint. |
| `cms[].licenseKey` | cms | Sent as `x-arms-license-key`. |
| `cms[].project` | cms | Sent as `x-arms-project`. Extracted from the endpoint hostname if omitted. |
| `cms[].workspace` | cms | Sent as `x-cms-workspace`. |

Each `cms[]` entry is expanded into an OTLP endpoint with the corresponding `x-arms-*` / `x-cms-*` headers, and any CMS backend adds the `acs.arms.service.feature=genai_app` resource attribute (shared, as noted above). When `serviceNamePrefix` is set here, managed backends report under `<serviceNamePrefix>-<agent>` while user backends keep the user prefix; spans are then converted once per distinct `service.name` (typically twice — user and managed). If the user sets top-level `serviceName`, that exact value is used instead for every user and managed backend. Malformed managed config (e.g. `otlp`/`cms` written as a non-array) is ignored rather than failing collection.

## Backend Examples

### Jaeger

[Jaeger](https://www.jaegertracing.io/) natively supports OTLP ingestion. Use the v2 image for a quick local setup:

```bash
docker run -d --name jaeger \
  -p 16686:16686 \
  -p 4317:4317 \
  -p 4318:4318 \
  cr.jaegertracing.io/jaegertracing/jaeger:2.19.0
```

Connect to Jaeger over HTTP/protobuf (the default).

```json
{
  "collectTrace": true,
  "otlpTrace": {
    "endpoint": "http://localhost:4318",
    "serviceName": "loongsuite-pilot"
  }
}
```

To use gRPC, set these environment variables instead.

```bash
export LOONGSUITE_PILOT_OTLP_PROTOCOL=grpc
export LOONGSUITE_PILOT_OTLP_ENDPOINT=http://localhost:4317
export LOONGSUITE_PILOT_COLLECT_TRACE=true
```

Open [http://localhost:16686](http://localhost:16686) and select the service name to view traces.

### Langfuse

[Langfuse](https://langfuse.com/) is an LLM observability platform with native OTLP ingestion. It provides LLM-specific views including cost tracking, token usage, and prompt/completion content.

**1. Start Langfuse (self-hosted):**

```bash
mkdir -p ~/langfuse && cd ~/langfuse
curl -sLO https://raw.githubusercontent.com/langfuse/langfuse/v3.187.0/docker-compose.yml

# Generate random secrets (do NOT use placeholder values in production)
umask 077
cat > .env << EOF
NEXTAUTH_SECRET=$(openssl rand -base64 32)
SALT=$(openssl rand -base64 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
LANGFUSE_INIT_ORG_NAME=MyOrg
LANGFUSE_INIT_PROJECT_NAME=loongsuite-pilot
LANGFUSE_INIT_PROJECT_PUBLIC_KEY=pk-lf-my-public-key
LANGFUSE_INIT_PROJECT_SECRET_KEY=sk-lf-my-secret-key
LANGFUSE_INIT_USER_EMAIL=admin@example.com
LANGFUSE_INIT_USER_NAME=admin
LANGFUSE_INIT_USER_PASSWORD=$(openssl rand -base64 16)
TELEMETRY_ENABLED=false
EOF

docker compose up -d
```

> **Security:** The `.env` file above generates cryptographically random values for secrets. The `umask 077` ensures the file is only readable by the current user. Review the generated `.env` before starting the services, and note the generated password for your first login.

**2. Configure Pilot:**

Langfuse OTLP endpoint requires Basic authentication with `Base64(public_key:secret_key)`. Use environment variables to avoid storing credentials in config files:

```bash
LANGFUSE_AUTH=$(printf '%s' 'pk-lf-my-public-key:sk-lf-my-secret-key' | base64 | tr -d '\n')

export LOONGSUITE_PILOT_COLLECT_TRACE=true
export LOONGSUITE_PILOT_OTLP_ENDPOINT=http://localhost:3000/api/public/otel
export LOONGSUITE_PILOT_OTLP_HEADERS="{\"Authorization\": \"Basic $LANGFUSE_AUTH\"}"
```

Pilot will send traces to `http://localhost:3000/api/public/otel/v1/traces` (the `/v1/traces` suffix is auto-appended).

Alternatively, add to `~/.loongsuite-pilot/config.json` (not recommended for shared or version-controlled environments):

```json
{
  "collectTrace": true,
  "otlpTrace": {
    "endpoint": "http://localhost:3000/api/public/otel",
    "headers": {
      "Authorization": "Basic <base64-encoded-credentials>"
    },
    "serviceName": "loongsuite-pilot"
  }
}
```

Open [http://localhost:3000](http://localhost:3000) and navigate to **Traces** to view agent sessions with model name, token usage, and cost details.

> **Note:** Langfuse uses HTTP for OTLP — gRPC (port 4317) is not supported. LLM message content is included in traces.

## Token Usage Aggregation

Pilot reports token usage at two levels in an OTLP trace:

- Each `LLM` span reports the usage of one model call.
- The parent `AGENT` span reports the aggregate usage of the whole agent turn. Its token values equal the sum of its `LLM` children; they are not additional usage.

This keeps both per-call details and a turn-level total available. However, a backend that calculates a trace total by summing usage across every span may count the same tokens twice. For example, Langfuse may add the `AGENT` aggregate to all child `LLM` values in its trace header.

Use one level consistently when querying token usage:

- For the total usage of one agent turn, read the `AGENT` span (`gen_ai.span.kind = AGENT`).
- For per-call analysis, sum only the `LLM` spans (`gen_ai.span.kind = LLM`).
- Do not add an `AGENT` span's usage to the usage of its descendant `LLM` spans.

This caveat applies to OTLP trace backends that aggregate across a span hierarchy. SLS, JSONL, HTTP output, and the built-in status bar consume event records instead of summing both levels of the trace hierarchy.

### Hermes background model calls

On Hermes versions that emit `pre_auxiliary_call` and `post_auxiliary_call`, Pilot records one `LLM` per auxiliary provider attempt. For example, `hermes.auxiliary_task = title_generation` identifies a session title. Retries share `gen_ai.request.id` and increment `hermes.retry_count` from zero.

Pilot matches the session and turn IDs before choosing a parent for each auxiliary `LLM`.

| Task | Parent |
|---|---|
| Parallel MoA advisors, aggregation and asynchronous titles | The original `ENTRY`. Advisors can precede the main request and titles can start after the turn ends. |
| In-turn context compression | The active `AGENT` |
| Vision or web extraction | The matching active `TOOL`, falling back to `ENTRY` if the tool is ambiguous |
| Unmatched turn, such as manual compression without IDs | A separate trace with the usual model call structure |

Auxiliary calls add no main steps and do not delay turn completion. The `AGENT` total includes calls in its subtree completed before turn end, including tool calls to models and in-turn compression. Direct children of `ENTRY` are counted separately. Sum usage across `LLM` spans for the full cost. When a parallel call lacks a start notification, Pilot can recover it from the request identity and timestamps in the completion notification. It sets `hermes.auxiliary_recovered = true` and leaves missing input unset. For calls returning only a stream handle, Pilot sets `hermes.streaming = true` and leaves unavailable token counts unset.

Auxiliary requests wait for a response even when a turn idle timeout is configured. For a linked turn, the collector can restore the upstream trace ID after a restart while the correlation record is retained. After 100 in-flight attempts, new ones rely on completion metadata. On temporary source lock contention the plugin can hold up to 32 completed attempts (512 KiB total) for the next append or a clean exit. Overflow, an abrupt exit or a persistent lock can still cause loss.

## Content Capture In Traces

Trace spans can carry sensitive content. For sensitive or team-managed setups,
enable masking:

```json
{
  "mask": {
    "mode": "all"
  }
}
```

See [Data Masking](masking.md) for supported rules and custom modes.

## Custom Span Attributes

Two kinds of extra attributes can be attached to trace spans:

**1. Git/workspace attributes (automatic).** When an agent reports its working directory, spans automatically carry `workspace.path` (the absolute working directory / process cwd), plus `git.repo`, `git.branch`, `git.domain`, and `workspace.current_root` inferred from the local git repository. `workspace.path` is present regardless of git; the `git.*` and `workspace.current_root` fields require the directory to be a git repository. These are also present in the event log (SLS / JSONL) output.

**2. User-defined attributes.** Attach arbitrary key/value pairs from three sources, merged with precedence **config < env < file**. Unlike the git fields above, these are written to **trace spans only** (never the event log / SLS / JSONL):

- `config.json` → `globalSpanAttributes` (read once at startup):

  ```json
  { "globalSpanAttributes": { "team": "infra", "deployment.env": "prod" } }
  ```

- Environment variable `OTEL_SPAN_ATTRIBUTES` in OTel format (read once at startup):

  ```bash
  export OTEL_SPAN_ATTRIBUTES="team=infra,deployment.env=prod"
  ```

- A mutable file `~/.loongsuite-pilot/span-attributes.json` (`{"key":"value"}`), re-read on change so edits take effect without a restart. Manage it with the CLI (recommended) instead of editing by hand:

  ```bash
  loongsuite-pilot span-attr set release 2026.07
  loongsuite-pilot span-attr set oncall alice
  loongsuite-pilot span-attr list
  loongsuite-pilot span-attr unset oncall
  loongsuite-pilot span-attr clear
  ```

Notes:
- Values are strings. File edits are picked up on the next processing cycle (bounded by the input poll interval, ~30s), not instantly.
- Keys are written verbatim as span attribute names. **Avoid keys starting with `agent.`** and other reserved prefixes (`gen_ai.`, `git.`, `workspace.`, `event.`, `trace_`, `user.`, `cost_`) — such keys are skipped.
- Attributes never overwrite existing span attributes (fill-only).

**3. Per-invocation attributes.** With tracing enabled and the hook or plugin active, Pilot exports validated attributes supplied explicitly for each invocation. No `spanAttributePassthroughPrefixes` entry is required.

- The host process sets `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` (either `key=value,key=value` or one JSON object) on the agent subprocess. The agent's hook/plugin parses it at startup and stamps the pairs as top-level fields on every record it emits, so each call carries its own values.

  ```bash
  # set by the launcher per agent invocation
  export LOONGSUITE_PILOT_SPAN_ATTRIBUTES="multica.issue.id=AGE-992,multica.user.id=staff"
  ```

**Upgrade note.** Earlier versions exported only matching custom attributes. An empty or partial prefix list now allows all validated custom attributes set through this environment variable. Supply only values intended for traces. Prefixes still select extra native fields and fields from older records without origin metadata. Upgrade the collector and its hooks or plugins together.

**JSON invocation attributes.** Pass a JSON object when titles contain commas or
a task has several dependencies. The existing `key=value,key=value` form still
works. Set the variable on the target process for the current invocation.

```sh
LOONGSUITE_PILOT_SPAN_ATTRIBUTES='{"agentcore.task_id":"T1","agentcore.task_name":"Review, test","agentcore.subtask_id":"B3","agentcore.subtask_depends_on":["B1","B2"]}' your-agent
```

Hooks and plugins encode string lists once. The example exports
`agentcore.subtask_depends_on` as the string `["B1","B2"]`. Pre-encoded lists
retain their original values. The JSON input limit is 65,536 characters and
the dependency limit is 16,384 characters. A collector may omit attributes
that exceed its metadata budget. Retained values stay intact.

Explicit custom attributes such as `request.model` and `provider.name` retain their original names in events and spans. They do not affect model or provider inference.
Pilot preserves span kinds and parent relationships.
Pilot does not derive `gen_ai.task.id` from `agentcore.*` fields.

Invalid JSON is ignored without retrying it as KV. In Qoder CLI, supply
`gen_ai.task.id` in the same object as `gen_ai.task.reference_task_ids` and
the optional aligned `gen_ai.task.reference_task_types`. These task references
remain ordered string arrays. Trace parentage still uses `TRACEPARENT`.

**Supported agents.** Claude Code, Codex, DSH, OpenClaw, OpenCode, Pi and
Qoder CLI support per-turn task and custom attributes. Launchers using an
isolated Codex home must enable Pilot hooks there. Hermes does not support per-turn task context.
The environment of a shared gateway cannot distinguish individual turns.
Existing Hermes telemetry and identity settings are unchanged.

**Multica tasks.** With Multica collection enabled, Claude Code, Codex, Qoder/Qoder-CN, Qwen Code CLI and TRAE CN hooks map `MULTICA_TASK_ID` to `gen_ai.task.id` on all span kinds. Update queries that used `multica.task.id`. Pilot still adds `multica.` to the effective prefixes for custom fields.

For `gen_ai.task.name`, Pilot uses the launcher's `MULTICA_TASK_NAME` when supplied. Otherwise the active Multica input matches the workspace and task against its snapshots to find the issue title or the title recorded for a run-only Autopilot. On a cache miss the collector can refresh the task snapshot and fetch the linked issue, with a maximum timeout of one second per request. During a refresh the previous complete snapshot remains available. If multiple pipelines serve the workspace, the collector checks all caches before querying them concurrently for the first available task metadata. Each pipeline shares one lookup per task and workspace per poll, including misses and failures. These lookups run outside the CLI hook. Setting `CollectEntityNames: false` disables automatic title resolution and issue lookups. Snapshot-derived titles are added only to trace spans. Missing titles do not suppress the task ID or its references.

For a matching task, Pilot reads `attribution.delegated_from_task_id`, `attribution.retry_of_task_id`, `attribution.rerun_of_task_id` and `parent_task_id` from the Multica task response. It writes direct references as a native `gen_ai.task.reference_task_ids` string array, deduplicated by ID. No reference fields are added when the source provides no references.

Set `pipeline.multica.collectReferenceTaskTypes` to `true` in `config.json` to opt into `gen_ai.task.reference_task_types`. With a direct delegation, the aligned array uses `delegated_by` for the delegating task and `unspecified` for any other references. Pairs are deduplicated together. A retry, rerun or parent alone supplies no delegation or dependency type, so Pilot omits the types array. Explicit reference lists and types stay together and take precedence over the snapshot.

For issue-backed Multica tasks, `gen_ai.task.main_task.id` is the issue ID and `gen_ai.task.id` is the AgentTask ID. Reruns on the same issue share the main task ID. This mapping works with title collection disabled. A launcher-supplied main ID takes precedence. Without an issue, Pilot uses an explicit `main_task_id` if available and otherwise omits the attribute. Restricted snapshots supply neither titles nor task links.

Explicit `gen_ai.task.id` and `gen_ai.task.name` in `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` take precedence. The previous `multica.task.id` input is normalized to `gen_ai.task.id`. Neither task key needs a passthrough prefix.

**Standard per-invocation identity.** `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` also supports the exact identity keys `gen_ai.session.id` and `gen_ai.user.id`:

  ```bash
  export LOONGSUITE_PILOT_SPAN_ATTRIBUTES="gen_ai.session.id=session-123,gen_ai.user.id=user-456"
  ```

- The values become the canonical event-log identity fields (`gen_ai.session.id` and `user.id`) and the standard trace-span attributes (`gen_ai.session.id` and `gen_ai.user.id`) on every span kind. No `spanAttributePassthroughPrefixes` entry is required.
- Explicit per-invocation identity wins over the configured user id and agent-native identity. Native turn and step ids are not changed.
- OpenCode, Claude Code, Qoder/Qoder-CN, and OpenClaw support both keys. Pi and DSH accept only `gen_ai.user.id` and keep the native session ID. Codex and Qwen Code CLI continue to reject these reserved keys.
- Hermes additionally supports per-invocation `gen_ai.user.id`. For OpenClaw and Hermes, the final user-id precedence is: explicit `gen_ai.user.id` in `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` → `LOONGSUITE_PILOT_USER_ID` / `LOONGSUITE_USER_ID` → channel-native `senderId` / `sender_id` (carried through the invocation transport field, so it wins over the collector-configured user id) → collector-configured user id → producer plugin configuration / hostname fallback. In a standard installation, the collector and plugin fallbacks normally read the same `config.json`.
- Other supported agents retain the generic precedence and do not promote an agent-native identity above the collector-configured user id.
- All other `gen_ai.*` and `user.*` keys remain reserved and are dropped.

**Built-in OpenCode attribute (`opencode.message.id`).** The OpenCode plugin always stamps `opencode.message.id` (the opencode assistant-message id) on its `llm.request`, `llm.response`, `tool.call` and `tool.result` records — no launcher env var required. To surface it on spans, just list the `opencode.` prefix; it then appears on ENTRY / AGENT / STEP / LLM / TOOL spans (LLM and TOOL take the value from their own records; ENTRY / AGENT / STEP take the turn-level value):

  ```json
  { "otlpTrace": { "spanAttributePassthroughPrefixes": ["opencode."] } }
  ```

Notes:
- Unlike source #2 (spans only), passthrough attributes are ordinary top-level record fields, so they appear in **both** the event log (SLS / JSONL) and the trace spans — same behavior as the git fields.
- Except for the task and identity keys documented above, reserved-prefix keys (`gen_ai.`, `git.`, `workspace.`, `event.`, `trace_`, `user.`, `cost_`, `agent.`) and sensitive names (token/secret/password/…) are dropped by the hook. Use a dedicated namespace such as `multica.*`.
- Hook and plugin parsers ignore structural fields such as `span_id`, `parent_span_id`, `resourceAttributes` and `tool.result.status`, along with the `error.`, `host.` and `service.` prefixes. Custom labels cannot change span parentage.
- Use JSON for values containing commas. In the legacy format, commas separate pairs. The limit is 512 characters per value except for the dependency list described above.
- Other top-level event fields retain their existing export rules. Qoder CN and Qwen Code CLI also support ordinary custom attributes.
- Codex snapshots these process-level attributes on `UserPromptSubmit` (with `Stop` as a fail-open fallback) and correlates them to transcript records by session and turn. This prevents a resumed session launched by a different invocation from reusing the previous invocation's attributes.
- Qwen Code CLI captures them from the current `Stop` hook and clears any saved values when a resumed invocation does not provide the variable, preventing stale attributes from leaking into a later turn.

## Verify Trace Output

```bash
loongsuite-pilot restart
loongsuite-pilot status
```

If `otlpTrace.debug` or `cms.debug` is enabled, debug output is written under:

```text
~/.loongsuite-pilot/logs/otlp-debug/
```

Failed trace export data may be persisted under:

```text
~/.loongsuite-pilot/logs/otlp-failed/
```

Each JSONL record keeps the existing full span payload plus `_error`. Files use
the local calendar date and are not split by size. Scheduled retention defaults to
7 days. If managed files exceed the 512 MiB soft cleanup target, Pilot removes the
oldest files while always retaining today and yesterday. The directory may exceed
that target between cleanup runs. Legacy undated JSONL files are no longer appended
and use their modification date for the same age and pressure cleanup. This lifecycle
does not change OTLP retry, exporter, or healthy-backend behavior.
