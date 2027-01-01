# Output Event Schema

English | [简体中文](zh-CN/output-event-schema.md)

LoongSuite Pilot normalizes collected activity into GenAI telemetry events. The current Pilot output format is a variant of GenAI audit events. Sensitive content fields are opt-in and can be masked before output.

The types below describe normalized semantic values. JSONL preserves native JSON
types; string-only backends such as SLS may serialize values at their own output
boundary.

## Hermes / OpenClaw source JSONL timing

Hermes allocates a stable per-request `span_id` and synchronously appends
`llm.request` to `logs/hermes-agent/*.jsonl` at `pre_api_request`. Its response
reuses that ID. Responses, tool calls and tool results append when their hooks
provide the data. Turn completion fills missing legacy response content and
appends a terminal marker without repeating successfully written events.
Unfinished requests remain visible without a fabricated successful response.
TTFT observation supports both the legacy method and the newer lazy streaming helper.

Incremental records carry `agent.hermes.collection=realtime-v1`.
Before the first `llm.request` is appended, the plugin appends one user-input
`other` event with `agent.hermes.hook=turn_start` for per-turn upstream trace
linking. It uses the resolved native turn/task ID and the observed first API
request start time, and carries no token usage. The terminal
record carries `event.name=other`, `agent.hermes.hook=turn_end` and
`gen_ai.turn.end=true`. The collector uses this explicit boundary so retries and
overlapping turns in one session do not truncate a trace. Legacy records retain
their existing boundary detection. Source appends do not wait for trace export.

Hermes can rotate the session during one native turn when compressing context.
Events retain the native turn ID; `gen_ai.step.id` and `gen_ai.response.id`
include the session identity, and the collector groups by both session and turn.
The collector also separates records written by older Hermes plugins by session.

The modern OpenClaw plugin allocates a model SpanID at `model_call_started` and
reuses it for the response. Child events awaiting parent context still use bounded
buffering to preserve trace relationships. Tool events subject to interception
also wait for policy decisions.

Cross-process visibility after append does not require per-event `fsync`. This
contract concerns the source plugin file, not normalized `logs/output` or remote
SLS/ARMS visibility. A context consumer must run **after** Pilot's request hook and
**before** network send, matching `gen_ai.session.id` and `gen_ai.turn.id`, plus
Hermes `gen_ai.request.id` or OpenClaw `gen_ai.step.id` (the model call ID), for
**each** API request. A one-time `pre_llm_call` stash runs
before request allocation; selecting the globally latest line is unsafe across
requests and sessions. Tool outbound requests should use the matching `tool.call`
context rather than reuse one LLM SpanID for all outbound operations in a turn.

Deploy the incremental Hermes plugin and its matching collector together; older
collectors do not understand the new explicit turn-completion protocol.

## Event Names

| `event.name` | Description |
|--------------|-------------|
| `llm.request` | One LLM request, including user input, context delta, and requested model. Message role is represented in message payloads. |
| `llm.response` | One LLM response, including text, reasoning, tool-call intent, finish reason, token usage, and cost when available. |
| `tool.call` | An actual tool execution started by the agent. |
| `tool.result` | The result returned by a tool execution. |
| `gen_ai.model.request` / `gen_ai.model.response` | Standard model event names; accepted alongside the legacy short names and preserved in logs. |
| `gen_ai.tool.call` / `gen_ai.tool.result` | Standard tool event names; accepted alongside the legacy short names and preserved in logs. |
| `gen_ai.agent.invoke` | One logical delegation to another Agent; one event per work item in a batch. |
| `gen_ai.agent.result` | An observed Agent result or failed dispatch. Tool acceptance alone is not Agent completion. |
| `skill.use` | A skill, extension, or agent capability invocation. |
| `tool.approve` | A user approval event for a tool or action. |
| `agent.input` | A compatibility copy of an input-bearing `other`, for querying Agent input by event name. |
| `other` | Other events that cannot be classified into the above event names. |

During the compatibility period, an `other` carrying `gen_ai.input.messages` or
`gen_ai.input.messages_delta` is preserved and followed by one `agent.input`.
The compatibility copy preserves the input content and context, but has a
deterministically derived `event.id` and omits `gen_ai.turn.start` and
`gen_ai.turn.end`; the legacy `other` remains the sole owner of Turn boundaries.
Expansion runs after masking, so both events carry the same masked content.
Records without canonical input fields do not generate `agent.input`. SLS, JSONL, and HTTP retain both
events when a copy is generated. OTLP Trace conversion continues to consume the
legacy `other` and excludes the compatibility copy, so the Span tree does not
gain an empty STEP.

The four core `event.name` values map to GenAI audit events as follows:

| Pilot `event.name` | GenAI audit-event `event.name` |
|--------------------|--------------------------------|
| `llm.request` | `gen_ai.model.request` |
| `llm.response` | `gen_ai.model.response` |
| `tool.call` | `gen_ai.tool.call` |
| `tool.result` | `gen_ai.tool.result` |

All six standard names are recognized without falling back to `other`. Existing
short-name output is preserved, without automatically duplicating events under
both names. The trace boundary adapts model/tool names and excludes Agent audit
events from span construction to avoid duplicate spans, steps and usage.

Codex children retain their own session/turn/step identities. Parent invoke/result
events carry `gen_ai.agent.invocation.id`; the corresponding child work carries
the equal `gen_ai.agent.parent.invocation.id`. New work in a reused session gets
a new invocation; nested delegations retain both incoming and outgoing IDs.
See the [subagent data model](zh-CN/subagent-data-model.md).

## Field Reference

Required levels follow OpenTelemetry wording:

- `Required` - always provided.
- `Conditionally Required` - provided when the condition applies.
- `Recommended` - provided when the source agent exposes the data.
- `When available` - reported whenever the integration provides the field.
- `Opt-In` - requires an independently enabled feature, such as multimodal upload.

| Field | Type | Required Level | Description |
|-------|------|----------------|-------------|
| `time_unix_nano` | uint64 | Required | Semantic event time as Unix nanoseconds. For paired spans this is the actual request/response or call/result boundary, not collection time. |
| `observed_time_unix_nano` | uint64 | Recommended | Time when the collector observed the event, as Unix nanoseconds. It may differ from the source event time. |
| `event.id` | string | Required | Globally unique event ID generated by the collector. |
| `event.name` | string | Required | Event name. See [Event Names](#event-names). |
| `user.id` | string | Required | User identity, such as an employee ID, local account, or machine-level identity. |
| `user.name` | string | Recommended when exposed by the source agent | Short name or login of the agent account, independent of `user.id`. Qoder and Qoder CN use the same rule, chosen by the Stop `product`: `app` reads only the desktop account file; `cli` runs `qodercli status` or `qoderclicn status`, then the desktop account file when that command has no data; an IDE Stop with no `product` reads only `extra.user` on the hook. The field is an empty string when the chosen source has no value. |
| `user.email` | string | Recommended when exposed by the source agent | Email of the same account and source as `user.name`. The field is an empty string when that source has no email. A phone, login, or account ID is not written as an email. |
| `trace_id` | string | Recommended | W3C Trace ID, used to correlate a full request chain across systems. |
| `span_id` | string | Recommended | Current Span ID. |
| `parent_span_id` | string | Recommended | Parent Span ID. Empty for root spans. |
| `host.name` | string | Recommended | Hostname, pod name, or machine name where the agent runs. |
| `host.ip` | string | Recommended | Host IP or log source IP. |
| `service.name` | string | Recommended | Service name used to distinguish agent instances or product lines. |
| `gen_ai.session.id` | string | Conditionally Required when the agent maintains session context | User session or conversation ID. |
| `agent.openclaw.session_key` | string | Recommended when exposed by OpenClaw | Native logical routing key; distinct from the conversation UUID in `gen_ai.session.id`. Preserved in canonical event logs and OpenClaw ENTRY/AGENT/STEP/LLM/TOOL Span attributes (not Resources) when the run has an unambiguous native key. |
| `gen_ai.turn.id` | string | Recommended | One user request through the agent's final response. |
| `gen_ai.step.id` | string | Recommended | One ReAct loop or intermediate agent step. |
| `gen_ai.response.id` | string | Recommended | LLM response ID returned by the model provider when available. |
| `gen_ai.agent.type` | string | Required | Agent product type, such as `claude-code`, `codex`, `cursor`, `qoder`, or `qoder-work`. |
| `gen_ai.agent.id` | string | Recommended | Unique runtime instance ID for the agent. |
| `gen_ai.agent.parent.id` | string | Recommended when known | Upstream Agent identity for this work; does not replace invocation correlation. |
| `gen_ai.agent.peer.id` | string | Recommended when known | Direct peer in an invoke/result event. |
| `gen_ai.agent.invocation.id` | string | Required on delegation events | Stable outgoing work ID, unique per delegated work item. |
| `gen_ai.agent.parent.invocation.id` | string | Required on confirmed incoming work | Upstream delegation accepted by this event/turn, not a permanent session property. |
| `gen_ai.agent.name` | string | Recommended | Human-readable agent instance name. |
| `gen_ai.provider.name` | string | Conditionally Required | Model provider name. Required except for explicitly scoped Agent-only turn observations described below. See [Provider Names](#provider-names). |
| `loongsuite.observation.scope` | string | Conditionally Required | `agent_turn` marks a source that observes only Agent input or turn boundaries; it does not assert that no model or tool executed. |
| `gen_ai.request.id` | string | Recommended | Client-side request ID used to correlate with gateway or provider logs. |
| `gen_ai.request.model` | string | Conditionally Required when available | Model requested by the client. |
| `gen_ai.response.model` | string | Recommended | Actual model used for the response. |
| `gen_ai.response.finish_reasons` | string[] | Recommended | Reasons why generation stopped. See [Finish Reasons](#finish-reasons). |
| `gen_ai.response.time_to_first_token` | int | Recommended when available | Time from the native model request boundary to the first generated reasoning, text, or tool-call output, in nanoseconds. Omit it when either boundary is unavailable or invalid. |
| `gen_ai.usage.input_tokens` | int | Recommended | Input tokens consumed by the request. |
| `gen_ai.usage.output_tokens` | int | Recommended | Output tokens generated by the response. |
| `gen_ai.usage.reasoning.output_tokens` | int | When available | Reasoning tokens reported by DSH. Included in `gen_ai.usage.output_tokens`. |
| `gen_ai.usage.cache_read.input_tokens` | int | Recommended | Input tokens read from provider cache. Included in `gen_ai.usage.input_tokens`. |
| `gen_ai.usage.cache_creation.input_tokens` | int | Recommended | Input tokens written to provider cache. Included in `gen_ai.usage.input_tokens`. |
| `gen_ai.usage.total_tokens` | int | Recommended | Total tokens for the interaction. |
| `gen_ai.usage.present` | boolean | Conditionally Required | Copilot only. `false` marks an `llm.response` with no usage evidence at all (no usage_record, no native span usage, no message outputTokens) so dashboards can distinguish "unknown" from "zero". Omitted when any usage key is present. |
| `gen_ai.usage.input_cost` | double | Recommended | Input token cost in USD when pricing data is available. |
| `gen_ai.usage.output_cost` | double | Recommended | Output token cost in USD when pricing data is available. |
| `gen_ai.usage.cache_read.input_cost` | double | Recommended | Cache-read token cost in USD. |
| `gen_ai.usage.cache_creation.input_cost` | double | Recommended | Cache-creation token cost in USD. |
| `gen_ai.usage.total_cost` | double | Recommended | Total event cost in USD. |
| `gen_ai.usage.credits.amount` | double | When available | Adjusted Credits for one Qoder model request or a verified Desktop turn debit, in product credits. |
| `gen_ai.usage.credits.billable` | boolean | When available | Whether this usage counts toward billed Credits. |
| `gen_ai.usage.credits.scope` | string | For a turn debit carried by a model response | `turn` means the Credits belong to the turn, while token usage still belongs to the model response. |
| `gen_ai.input.messages` | json array | When available | Full messages sent to the model. May contain sensitive content. With multimodal enabled, images appear as `uri` parts instead of base64. |
| `gen_ai.input.messages_delta` | json array | Recommended | Newly added input message fragments compared with the previous `llm.request`. |
| `gen_ai.input.messages_hash` | string | Recommended | Hash of the full input context for deduplication and cache analysis. |
| `gen_ai.input.multimodal_metadata` | json array | Opt-In | Summary of `uri` media on input and tool output; items include `uri`, `mime_type`, and optional `modality`. Written when multimodal is enabled and those surfaces contain media. |
| `gen_ai.input.multimodal_metadata_delta` | json array | Opt-In | Summary of `uri` media on this event's `messages_delta` and `tool.call.result`. Same item shape as `gen_ai.input.multimodal_metadata`. Excludes cumulative `gen_ai.input.messages`; omitted when those surfaces have no media. |
| `gen_ai.output.messages` | json array | When available | Model output messages, including text, reasoning, tool-call parts, and finish reason. May contain sensitive content. |
| `gen_ai.output.multimodal_metadata` | json array | Opt-In | Summary of `uri` media on output and tool calls. Same item shape as the input summary; omitted when those surfaces have no media. |
| `gen_ai.system_instructions` | json array | When available | System prompt sent to the model on `llm.request`, as `text` parts. May contain sensitive content. |
| `gen_ai.tool.name` | string | Required for `tool.call` and `tool.result` | Tool name. |
| `gen_ai.tool.call.id` | string | Recommended when available | Tool call ID used to correlate `tool.call` and `tool.result`. |
| `gen_ai.tool.call.exec.id` | string | Recommended | Tool execution-side ID. |
| `gen_ai.tool.call.arguments` | json | When available | Tool call arguments. May contain sensitive content. |
| `gen_ai.tool.call.result` | json | When available | Tool result payload. May contain sensitive content. |
| `gen_ai.tool.call.duration` | int | Recommended | Positive tool execution duration in milliseconds, computed from the matched result boundary minus the call boundary. Omit it when either boundary is unavailable or the difference is not positive. |
| `gen_ai.guardrail.triggered` | boolean | With a linked verdict | Always `true` when a verdict exists; this does not mean a rule matched. Omitted without a matching, unexpired verdict or when interception is disabled. |
| `gen_ai.guardrail.action` | string | With a verdict | `block` for enforced blocks, `mask` for successful replacement, `log` for log hits that allow execution, and `allow` for other known verdicts. Tool calls link to PreToolUse and results to PostToolUse. Allowed prompts link to the first native request of the turn without adding a request event; denied Qoder prompts are supplemented as blocked requests. Omitted when no verdict can be uniquely associated. |
| `gen_ai.guardrail.fail_open` | boolean | On check errors | `true` when checking failed or was incomplete. It can coexist with a known log match. |
| `gen_ai.guardrail.rule_id` | string | For known matches | The configured ID of the final block rule, the first successful mask hit, or the first log hit when otherwise allowed. |
| `gen_ai.guardrail.rule_version` | string | For rule hits | The configured rule version. |
| `gen_ai.skill.name` | string | Conditionally Required for `skill.use` | Skill or extension capability name. |
| `gen_ai.skill.id` | string | Recommended when skill identity is available | Stable skill identifier. |
| `gen_ai.skill.description` | string | Recommended when skill metadata is available | Human-readable skill description. |
| `gen_ai.skill.version` | string | Recommended when skill metadata is available | Skill version. |
| `error.type` | string | Conditionally Required when the operation ends with an error | Low-cardinality error type, error code, exception class, or HTTP status. |
| `error.message` | string | Recommended when `error.type` exists | Human-readable error detail. |
| `http.response.status_code` | int | Recommended when a model HTTP call fails | HTTP status of a failed model request on `llm.response`; present on both retried and terminal failures. |
| `agent.channel` | string | Recommended | Request source channel, such as `ide_plugin`, `web`, or `api`. |
| `git.domain` | string | Recommended | Git hosting domain for the active workspace. |
| `git.repo` | string | Recommended | Git repository name or URL for the active workspace. |
| `git.branch` | string | Recommended | Active Git branch. |
| `workspace.current_root` | string | Recommended | Git top-level directory, inferred when the working directory is a git repository. |
| `workspace.path` | string | Recommended | Absolute working directory the agent ran in (process cwd), independent of git. Present even when the directory is not a git repository. |
| `agent.*` | json | Opt-In | Agent-specific extension attributes. Stable high-query dimensions should become structured fields over time. |

An event can omit `gen_ai.provider.name` only when it declares
`loongsuite.observation.scope=agent_turn`, has a non-empty `gen_ai.turn.id`,
and is either an `agent.input` or an `other` turn-start/turn-end boundary.
It must not contain model request/response, token usage, step, system-instruction,
or tool fields. Other events, including model and tool events, still require a
non-empty provider. The scope limits what the source observed; it does not
claim that the Agent did not use a model or tools internally. For this scope,
input and output messages are the visible Agent conversation, not evidence of
the exact messages sent to or returned by a model.

Qoder product identity: the IDE emits `gen_ai.agent.type=qoder`, and terminal CLI emits `qoder-cli`. For CLI-format transcripts, the owning native user prompt's `businessIdentity.product` determines whether the host is `app` or `cli`; this also covers sidechains whose lifecycle Hooks omit product metadata. Older runtimes fall back to the current Turn's Hook `parent_business_info.product=app` marker. App events use `qoder-app`. The OTLP Resource uses the product type as `gen_ai.framework`; standalone IDE uses `gen_ai.agent.system=qoder-ide`, App uses `qoder-app`, and CLI, CN, JetBrains and Work retain `qoder`. Product identity is not cached across resumed Turns. The App reuses `agents.qoder` configuration and CLI transcript/token enrichment. Missing or unrecognized product evidence retains the original classification; paths and process names are not used to guess a product. Historical records retain their original system value, so cross-version queries should also inspect type/framework.

Qoder inputs resolve existing `gen_ai.request.model` and `gen_ai.response.model` independently. A matching key and label from the same request’s Stop Hook take precedence. Other aliases use the local IDE system model cache, then the bundled App catalog, separately for global and CN installations. Catalogs refresh on demand once a minute. Events older than ten minutes skip catalog lookups for `_latest` aliases. Unmatched names, `unknown_model` and routing tiers stay unchanged. Missing response models remain absent. A display name identifies the client’s selection and cannot confirm a server-side routing decision.

Qoder IDE child executions have separate native sessions, unlike the CLI sidechain protocol. The IDE adapter confirms each delegation using read-only SQLite `chat_record.parent_session_id`, `parent_tool_call_id` and `request_id`. Parent `Agent` tools emit stable invocation/result logs; child work keeps its own session and turn with an incoming invocation linked to the immediate parent tool. Reused sessions are separated by native request, and nested work retains both incoming and outgoing identities. Missing or ambiguous evidence stays pending; names and nearby timestamps are not correlation keys.

Child tool bodies come from their transcript and are assigned to native requests by exact SQLite `toolCallId`. Model message IDs, model and usage come from request-scoped SQLite metadata. IDE 1.37 may omit text-only responses from child transcripts: the last assistant reply of a successful foreground run uses the actual native reply delivered by the parent `Agent` tool, marked `qoder-ide-agent-result`. Unavailable intermediate or failed-response text stays absent; provider finish reasons are not invented. Actual parent-tool deliveries also produce Agent results; asynchronous receipts are not completed results. Encrypted database conversation bodies are never read or decrypted. Generated events use the common content/masking pipeline; checkpoints retain identifiers and source locations, not message bodies.

IDE delegation scans limit both individual transcript rows and the combined required tool rows to 16 MiB. When a limit is exceeded, the source and pending state are retained and a warning is recorded rather than reporting an incomplete child execution as complete. Scans use per-cycle byte budgets and resume after restart.

Child-request SQLite metadata is paged within one read-only snapshot, with limits of 4096 rows, 4 MiB of normalized metadata, and 16 MiB each for a single tool metadata value and all tool metadata combined. When a limit is reached, confirmed invocations and actually delivered results are still reported; child execution remains pending, the reason and identifiers are logged, and retries back off. Collection can resume if the source returns within the limits.

Automatic working-directory collection covers Antigravity (App, new IDE, and CLI), Claude Code, Codex, Cursor / Cursor CLI, Kiro CLI, MiMo Code, OpenClaw, OpenCode, Pi Coding Agent, the Qoder family, Qoder Work / Qoder Work CN, Qwen Code CLI, Qwen Work CN, and WorkBuddy. `workspace.*` and any inferred `git.*` fields are collected independently from message extraction.

## Copilot Collection Attributes

Copilot records carry two additional attributes on every event of a delivered
interaction batch:

| Attribute | Value | Meaning |
|---|---|---|
| `gen_ai.copilot.session_id` | string | The agent-host session id. The VS Code extension's own OTel spans tag the same session as `copilot_chat.session_id`; the backend can join the two channels on this key instead of double-counting tokens for sessions where both are open. |
| `gen_ai.copilot.telemetry.source` | `native-otel` \| `transcript-only` | Explicit degradation marker: `transcript-only` means the record was built without native OTel evidence. Usage on such records comes from `session.usage_record` or assistant-message output tokens; nothing is invented. |

## OpenClaw Session Key

OpenClaw session keys are supported by both the legacy (2026.3.8+) and modern
adapters. Run events (`other`, `agent.input`, `llm.request`, `llm.response`,
`tool.call`, `tool.result`) retain the key when available; lifecycle-only
`session_start`/`session_end` records remain excluded from canonical output.
Missing, malformed, oversized (over 1024 characters), or conflicting keys are
not guessed or replaced with session IDs. A reset may retain the routing key
while changing the conversation UUID. Keys can contain channel/user identifiers,
so they pass through configured masking rules before event/trace export; disabling
message content alone does not remove this metadata. All other agent-scoped
extensions retain their existing JSONL/SLS filtering behavior. This field does
not automatically create an SLS index or a dedicated ARMS UI column.

## Qoder CLI and SDK request Credits

For Qoder and Qoder CN, Pilot reads the final `assistant.message.usage` for
each `request_id` from the native transcript. It copies adjusted `credits`
and boolean `billable` independently to the matching `llm.response` and LLM span.
An explicit zero or `false` is preserved. A missing field stays absent, including
when a provider bills a custom model directly. A Credits-only response can lack
token counts. Existing token enrichment still applies.

Request usage has no `scope=turn` marker. Pilot excludes `original_credits`,
session totals, balances and monetary costs. It does not query a billing API,
wait for the Desktop database on CLI requests, or add an ENTRY total from these calls.

## Qoder Desktop turn Credits

When Qoder or Qoder CN Desktop makes its turn billing record available, Pilot
reports the actual debit once in the event stream and once on the corresponding
ENTRY span. For model-response audit logs, the final `llm.response` carries the
debit with `gen_ai.usage.credits.scope=turn`. Tokens still describe that response.
When request amounts are present, they take precedence and Pilot omits the
overlapping turn debit. If the final response is unavailable or already carries
a request billing flag, the opening `other` event can carry the debit for ENTRY.
In model-response audit logs, select scope `turn` for turn totals. Aggregate
by product and turn, separately from per-operation Credits and the Trace
representation. This scope marker is a Pilot event extension. Fractional amounts and explicit zero are preserved. A positive debit
sets `gen_ai.usage.credits.billable=true`. A zero debit with unknown billing status
leaves that field unset. Pilot looks up the charge using the desktop turn index. If the debit is pending,
regular polling allows 10 seconds from the reply or matching terminal notice. Pilot releases the turn
body and rereads its native range when the debit arrives or the window expires. Missing tables,
columns or indexes skip the wait. If a matching record remains unavailable, the trace is exported
with the Credits fields absent. Aggregate Credits within the charging product.

## System Instructions

`gen_ai.system_instructions` carries the system prompt as an array of `text` parts on the `llm.request` event. It enters the same masking pipeline as other message content before output.

For `hermes` the prompt is read from the provider request body observed at `pre_api_request`, because `conversation_history` never replays system messages. Provider shapes are normalized to the same parts array: OpenAI-compatible `messages[]` entries with role `system` / `developer`, Responses API top-level `instructions`, Anthropic and Bedrock top-level `system` (string or block list), and Gemini `systemInstruction.parts[].text`. A blank or absent prompt yields no field.

For `hermes`, system instructions remain only in `gen_ai.system_instructions`; they are not synthesized into `gen_ai.input.messages` or `gen_ai.input.messages_delta`. This keeps the established business-turn input and `gen_ai.input.messages_hash` semantics unchanged for LLM, AGENT, and ENTRY spans.

## Multimodal Message Parts

> **Experimental.** Multimodal `uri` parts and `gen_ai.*.multimodal_metadata` may change.

When global multimodal infrastructure and the agent `uploadMode` are enabled (see [Configuration Guide](configuration.md#multimodal-object-storage) and [Multimodal Collection](multimodal.md)), media in message `parts` uses object-storage references instead of inline base64:

| `parts[].type` | Description |
|----------------|-------------|
| `text` | Text content. |
| `uri` | Uploaded or optimistic media reference; includes `uri`, `mime_type`, and optional `modality` (for example `image`). |

`uri` values look like `oss://bucket/prefix/YYYYMMDD/<sha256>.ext` or `sls://project/logstore/YYYYMMDD/<sha256>.ext`. The content hash is encoded in the object path. `YYYYMMDD` is the event's **local** calendar day (from `time_unix_ms` when present), not UTC—the same convention as the Python probe, so date-prefix queries align across implementations near midnight. A uri may dangle if upload fails; Pilot fails open and continues text collection.

## Custom Agent Identity

For the built-in Pi Coding Agent, a fresh `preset-state` marker from the [Pi preset extension](agents.md#pi-coding-agent-presets) sets `agent.pi.preset` on events and spans. The default name for that turn is `pi:<preset>`. Worker overrides change the name only. The preset does not affect the service, agent ID or session ID.

When a supported agent process starts with the following environment variables, Pilot writes the worker context to the current turn:

| Environment variable | Event field | Description |
|----------------------|-------------|-------------|
| `AGENTTEAMS_WORKER_NAME` | `gen_ai.agent.name`, `resourceAttributes["agentteams.worker.name"]` | Logical worker name; takes precedence over the native name for a main agent. |
| `AGENTTEAMS_INSTANCE_ID` | `resourceAttributes["agentteams.instance.id"]` | Concrete worker instance; never overwrites `gen_ai.agent.id`. |

Claude Code, Qoder, Codex, OpenCode, Pi Coding Agent, DeepSeek Harness, MiMo Code, Qwen Code CLI, and Cursor CLI support both variables. OpenClaw and Hermes Agent support only `AGENTTEAMS_WORKER_NAME` and do not currently consume `AGENTTEAMS_INSTANCE_ID`. Cursor Desktop does not consume these variables. Pilot collects only the two fixed allowlisted variables above. Other `AGENTTEAMS_*` variables are never written to events or OTLP resources.

DSH events and spans carry the session's selected preset ID in the optional string `agent.dsh.preset`. Without an explicit worker name, `gen_ai.agent.name` defaults to `dsh:<preset>`. Sessions without a preset omit the field and keep their existing naming behavior. The resource and native session ID remain unchanged.

## Provider Names

| Value | Description |
|-------|-------------|
| `anthropic` | Anthropic Claude models |
| `openai` | OpenAI models |
| `aws.bedrock` | AWS Bedrock hosted models |
| `azure.ai.openai` | Azure OpenAI Service |
| `azure.ai.inference` | Azure AI Inference |
| `gcp.vertex_ai` | Google Cloud Vertex AI |
| `gcp.gemini` | Google Gemini AI Studio endpoint |
| `gcp.gen_ai` | Google GenAI endpoint when the concrete backend is unknown |
| `deepseek` | DeepSeek |
| `qwen` | Alibaba Cloud Qwen |
| `bytedance.doubao` | Doubao Work native service; client-message observations do not imply model-level telemetry. |
| `groq` | Groq |
| `mistral_ai` | Mistral AI |
| `cohere` | Cohere |
| `perplexity` | Perplexity |
| `x_ai` | xAI Grok |
| `ibm.watsonx.ai` | IBM Watsonx AI |

If none of the above values apply, use a lowercase dotted provider name such as `baidu.ernie` or `zhipu.chatglm`.

## Doubao Work client-message metadata

Experimental `doubao-work` events and OTLP resources expose `loongsuite.doubao_work.observation_scope=client_message`,
`loongsuite.doubao_work.business_outcome=unknown` and `loongsuite.doubao_work.client_outcome`
(`received`, `ended`, `error` or `cancelled`). Client completion is not business success or a model finish reason.
See [scope and configuration](doubao-work.md).

New events and exported OTLP Spans include `loongsuite.doubao_work.client`, with only `doubao-work` (Doubao Work) or `doubao` (Doubao App work mode). This source-product label supplements the shared `gen_ai.agent.type=doubao-work`; it does not identify a model or provider call. Legacy records without the label remain unknown.

Local tools produce paired `tool.call` / `tool.result` logs with unchanged source times. A uniquely correlated current trajectory reconstructs STEP → LLM / TOOL from assistant messages: inputs contain preceding visible messages; outputs include text/tool_calls; parallel tools share one STEP. LLM and untimed trajectory-tool timestamps are estimated from client submission, tool and completion anchors, with intermediate unknown boundaries linearly allocated. Default CMS LLM counts and latency can include these estimates, which are not precise model timing or actual provider request counts. Missing model, usage, provider response ID and model finish reasons are omitted.

Tools without a usable transcript retain direct AGENT/TASK ownership and the `genai.observed-tools.v1` partial-observation contract. Contained native sandbox executions map to TASKs; their rounds describe a local fragment, not a complete delegated Agent lifecycle. Out-of-request background facts remain logs without stretching requests. Content is masked before conversion; reuse selects current outputs while LLM input may include earlier visible context. Selected Skill/partner IDs describe request context only.

## Finish Reasons

| Value | Description |
|-------|-------------|
| `stop` | Model generation completed normally. |
| `length` | Maximum output token limit was reached. |
| `tool_calls` | The model triggered a tool call. |
| `content_filter` | Content safety filtering stopped generation. |
| `end_turn` | The model ended the turn. |
| `cancelled` | The user interrupted generation; this is not a provider or agent error. |
| `error` | A single physical model request failed. For Claude Code an intermediate `error` does not end the turn; a terminal failure additionally carries `gen_ai.turn.end=true`. For Pi Coding Agent an `error` is an attempt outcome, never the turn boundary: the engine retries the failed attempt inside the same turn and step ids keep increasing (`:s1`, `:s2`, ...) instead of restarting. Current plugins write an explicit `gen_ai.turn.end=true` settle record (`event.name=other`, without a step id) once the run settles after all retries; a terminal failure therefore exports immediately. Plugins built against older Pi releases without the settle event leave the turn to a bounded Pi-specific fallback in the OTLP flusher (sealed after five quiet minutes, well past the default 2s/4s/8s retry backoff). |
