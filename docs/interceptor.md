# Local Interception

English | [简体中文](zh-CN/interceptor.md)

Pilot evaluates supported agent hooks on the local machine. Qoder Desktop and CLI, Qwen Work, and WorkBuddy install separate interception and collection hooks. OpenClaw, OpenCode, and Hermes Agent use their plugin adapters. Supported phases are `UserPromptSubmit`, `PreToolUse`, and `PostToolUse`. PostToolUse can replace the result returned to the model after the tool has run.

Installation, upgrades, and explicit repairs place interception hooks for Qoder (including CN), Qwen Work, and WorkBuddy by phase: `UserPromptSubmit` and `PreToolUse` at the front, `PostToolUse` at the end. Existing registrations are repositioned while preserving other handlers' relative order and configuration. Observation, blocking, and masking share this placement policy.

Routine watchdog recovery restores missing or invalid hooks without repositioning existing interception hooks, including when a missing collection hook triggers recovery. Other tools can still reorder hooks afterward; Pilot does not continuously compete for the last position. This policy does not add `sequential` or chain independent hooks' transformations. Final output still depends on the host's result merging behavior.

## Enable interception

Set the startup configuration in `config.json` and restart the collector:

```json
{ "interceptor": { "mode": "all" } }
```

The environment variable `LOONGSUITE_PILOT_INTERCEPTOR_MODE` takes precedence. Installers accept `--interceptor-mode all` on macOS/Linux or `-InterceptorMode all` on Windows. `all` enables the Worker, HTTP listener, interception hooks, and configured local file rules. Without executable rules, requests are allowed, including requests containing credentials. `none`, an omitted mode, or any other value disables interception; cached files cannot enable it. Collection hooks remain independent.

When interception is enabled, installers and runtime configuration loading ensure masking covers `cloudAccessKey`, `apiKey`, `privateKey`, and `databaseUrl`. Mask mode `all` stays unchanged; other modes become `custom`, merging these types with existing custom types without duplicates and retaining the replacement format. This protection also applies to environment overrides and hand-edited configuration, independently of rule matches.

**Migration:** builtin credential interception has been removed. Configure local file rules to block or log matching content. The former interceptor `custom` mode, `--interceptor-types`, and `LOONGSUITE_PILOT_INTERCEPTOR_TYPES` are no longer supported. An existing `custom` configuration disables interception after upgrading. Explicitly select `all` before restarting to enable configured rules. Masking still supports its own `custom` mode, with credential types automatically included when interception is enabled.

## Local file rules

Write the following document to `<dataDir>/configs/managed/interceptor.json`. The directory name `managed` is a local format convention; the engine reads files without requiring a remote configuration service. Write any script bodies first, then atomically replace the rule document.

```json
{
  "interceptor": {
    "rules": [
      {
        "kind": "pattern",
        "id": "command-preview",
        "version": "1",
        "agents": ["qoder", "qodercli"],
        "events": ["UserPromptSubmit", "PreToolUse", "PostToolUse"],
        "action": "log",
        "match": "substring",
        "keywords": ["RULE_PROBE", "SECOND_PROBE"],
        "title": "Command rule preview",
        "message": "This operation matches a local rule"
      },
      {
        "kind": "script",
        "id": "command-policy-sh",
        "version": "1",
        "agents": ["qoder", "qodercli"],
        "events": ["PreToolUse"],
        "shell": "sh"
      }
    ]
  }
}
```

Rule IDs must be unique within the document. IDs and versions accept ASCII letters, digits, dots, underscores, and hyphens only. `agents` and `events` must be nonempty arrays.

| Field | Values |
|-------|--------|
| `agents` | `qoder`, `qodercli`, `qoder-cn`, `qoderclicn`, `openclaw`, `qwen-work-cn`, `workbuddy`, `opencode`, `hermes-agent` |
| `events` | `UserPromptSubmit`, `PreToolUse`, `PostToolUse` |
| `action` | Defaults to `block`: stop at the first blocking hit. `log`: record the hit and continue without notifying the host. Pattern rules also support `mask`: replace matching tool-result content and continue. |
| `replacement` | Optional for pattern rules with `mask`. Defaults to a type-specific placeholder or `[MASKED]`. Explicit values are literal strings of up to 2000 characters, including the empty string. `$&` and `$1` remain literal. |
| `kind` | `pattern` or `script`. `http` is a format placeholder: warn and skip without making a request. |
| `match` | `substring` or `regex` for a pattern rule. |
| `keywords` | Required for `substring`: a nonempty array of nonempty strings, each at most 2000 characters. Any keyword matches; case and whitespace are preserved. |
| `pattern` | Required string for `regex`, at most 2000 characters. Ignored for `substring`. |
| `shell` | `sh` or `powershell` for a script rule; only the local platform's shell runs. |

`block` and `log` match text assembled in order from user input, tool name, tool input, and tool output. `mask` checks only the `PostToolUse` result (`toolResponse`), excluding the request’s prompt, tool name, and arguments. Objects contribute string, number, and boolean leaves. Raw protocol data, session metadata, and rule titles/messages are excluded. The retired `fields` key is accepted and ignored.

Substring matching checks only `keywords` as case-sensitive literals; move old substring `pattern` values into a single-element `keywords` array. Each rule's keywords are escaped and combined into regex chunks when the rule generation is built. Small lists use one regex; each chunk is limited internally to 2000 source characters. A keyword that expands beyond this budget uses a literal scan inside the Worker. This execution plan imposes no additional list size limit. Regex patterns use JavaScript RegExp syntax, rejecting lookahead and lookbehind. Both match types run in the same dedicated Worker with a default 200ms budget per rule, including queueing, compilation, and worker startup, within the shared 3.5 second request budget. All chunks and literal scans of one rule run in a single job and share that one budget. The Worker reuses compiled expressions in a bounded cache. Timeout ends the task and terminates the thread before a replacement can be created. A failed termination logs a warning and disables further pattern execution until the collector restarts. A `mask` pattern hit uses `[PATTERN_MASKED]` as its reason. Other pattern hits use `[PATTERN_BLOCKED]`.

### Scripts and cache namespaces

The default script path is `configs/managed/scripts/<id>@<version>.sh` or `.ps1`. For the example above, create `configs/managed/scripts/command-policy-sh@1.sh`:

```sh
#!/bin/sh
cat >/dev/null
printf '%s\n' '{"matched":false}'
```

The script receives one JSON object on stdin: `{"prompt":"<combined text>"}`. Stdout must contain exactly one JSON line, either `{"matched":false}` or `{"matched":true,"reason":"..."}`, and exit successfully. A timeout, nonzero exit, or invalid output skips the rule and preserves earlier log hits. All local file rules share a 3.5 second budget; exhaustion stops checking and fails open. Log scripts actually run with the same costs and side effects.

Unix uses `sh <file>` under a Node guardian that owns the process group. A private lease or deadline reclaims background descendants. Windows maintains at most two warm PowerShell executors with process-scoped `ExecutionPolicy Bypass`. Each executor is created atomically inside a kill-on-close Windows Job Object and retired with its native descendants after one request, including success, timeout, stop and crashes. A private lease and an independent guardian deadline also cover interceptor Worker termination; replacement waits for tree cleanup. Startup and cleanup count toward the request budget. Non-ASCII input is escaped as `\uXXXX`; scripts can read the original text with `ConvertFrom-Json`. The native Job capability requires Windows 10 / Server 2016 or later. If CLM/WDAC blocks its initialization, the rule fails open with `Windows Job Object unavailable` before any script starts; it never falls back to an unowned executor. Scripts receive a restricted environment such as PATH, HOME, and TEMP. They run as the collector user and are not an operating-system sandbox; processes delegated to services or WMI are outside native child-process ownership.

PowerShell 5.1 script files containing non-ASCII source text must use UTF-8 with a BOM. Escaping the stdin request preserves its JSON content; it does not change how PowerShell decodes the script file itself.

The Windows launcher removes inherited `PSModulePath` so PowerShell 5.1 reconstructs its own module search paths. Bootstrap commands explicitly import builtin module manifests from `$PSHOME` to avoid scanning unrelated modules during startup. This also supports a collector launched through Node from PowerShell 7; see [Microsoft's module-path guidance](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_psmodulepath#starting-windows-powershell-from-powershell-7).

The local document also accepts optional `interceptor.scriptCache`, a 64-character lowercase hexadecimal namespace selecting `configs/managed/scripts/<scriptCache>/`. Without it, scripts live in the root scripts directory. A configuration provider must place all required scripts before publishing a document. The engine validates the namespace's format and file paths, without interpreting its origin.

Files are checked every three seconds. Invalid documents or scripts not yet ready preserve the previous executable generation. In-flight requests retain their original generation and executor; executors are retired after their last request, including when rules are cleared or become pattern-only. Loading validates real paths and regular files; execution rechecks the file to reject symlinks.

## OpenCode and Hermes Agent

Restart the host after upgrading the Pilot plugin. Start the collector with `interceptor.mode=all` and target `opencode` or `hermes-agent` in rule `agents`. Both plugins verify the local listener against `interceptor/runtime.json` before posting to `/v1/hooks/evaluate`. Missing runtime data, identity mismatches, requests over 5 MiB and transport timeouts fail open. A known mask that cannot be safely applied withholds the result.

| Phase | OpenCode V1 / V2 | Hermes Agent |
|---|---|---|
| `UserPromptSubmit` | Throw in `chat.message` / `prompt`. The CLI may show a generic error. | Return a block and a nonempty message from `pre_llm_call`. Older hosts may ignore this decision. |
| `PreToolUse` | Reject the call in `tool.execute.before` / `execute.before`. | Reject the call in `pre_tool_call`. |
| `PostToolUse` | Rewrite the available result in `tool.execute.after` / `execute.after`. | Return a replacement string from `transform_tool_result`. |

Use `log` for observation. After execution, `block` replaces the result and `mask` replaces matched text. Neither reverses side effects. Verify the host version and plugin ordering. Some V1 failures and MCP calls provide no mutable result. OpenCode running events and Hermes session metadata may retain original content.

These two plugins report decisions in the local `interceptor/logs/access.log` only. The standard access log redaction policy may retain inputs matched by custom rules. Collection events and traces do not receive decision attributes or synthetic requests for blocked prompts.

## Decisions and telemetry

WorkBuddy installs its interception hooks in `~/.workbuddy/settings.json`. Set `"agents": ["workbuddy"]` in rules for this client. Prompt blocks stop the current submission, pre-tool blocks deny the call, and post-tool blocks replace the result sent to the model. Tool verdicts are linked to collected events by session and call ID. [Tencent Cloud Hook configuration reference](https://cloud.tencent.com/document/product/1831/137030)

Qoder CN installs a separate interceptor hook in `~/.qoder-cn/settings.json` while preserving its collection hooks. The `qoder-cn-auto` target prefers the host's `parent_business_info.product=cli/app`, then detects the CN CLI flavor or ancestor process: Desktop uses the `qoder-cn` surface and prompt `decision=block`, while CLI uses `qoderclicn` and `decision=deny`. Unidentified CN hosts default to Desktop. Configure rule `agents: ["qoder-cn", "qoderclicn"]` to cover both. Both surfaces retain `gen_ai.agent.type=qoder-cn` for collected events, blocked prompts and prompt verdict correlation. Disabling interception removes only interceptor hooks.

File rules run in array order against the original request. `matches` preserves all known log, mask and block hits. Top-level metadata identifies the final blocking rule, the first mask hit after successful replacement, or the first log hit when otherwise allowed. A complete check without hits has `matched=false`; an error without a known result omits it. A known log hit followed by an error can retain both `matched=true` and `failOpen=true`.

Rule hits no longer emit separate `guardrail.evaluation` events. Linked tool events carry the final request decision in `gen_ai.guardrail.*`; denied Qoder user prompts still emit `llm.request`. Individual log/mask/block matches remain in the HTTP response and local access log `matches` array. UserPromptSubmit log does not synthesize a rejected prompt.

Allowed prompt verdicts are linked to the first native `llm.request` of the turn, including `action=log` for log hits. Later tool continuation requests do not reuse that prompt verdict. Correlation happens before content privacy processing and identity rewriting; private correlation metadata is removed before output.

Collected events omit rule `reason`, `message`, `matched`, `enforcement`, `title`, `severity`, and `match`. They retain `rule_id` and `rule_version`. The collected `gen_ai.guardrail.action` is `block` for enforced blocks, `mask` for successful replacement, `log` for log hits, or `allow` for other known verdicts. `triggered=true` still means a check verdict exists, not that a rule matched. HTTP responses use `allow` / `block` / `mask`; host diagnostics and local access logs retain rule text.

Rule hits use the ID and version configured in the local rule document.

See [Output Event Schema](output-event-schema.md) for the `gen_ai.guardrail.*` fields.

Qoder hooks identifying `parent_business_info.product=app` emit blocked prompts as `qoder-app`. Workspace filtering uses the corresponding native agent/session identity before output, preserving sticky exclusions without sharing App and CLI privacy state.

The interception `agent` is a protocol and rule route (`qoder` / `qodercli`), while `gen_ai.agent.type` identifies the collected product. Native collection uses the current prompt's `businessIdentity.product` or its owning Hook context to retain `qoder-app` / `qoder-cli`. A Qoder route without product metadata is not treated as proof of IDE identity when linking an App request. Explicit App and CLI identities remain isolated. If a blocked prompt has no product metadata and never reaches a native transcript or Stop Hook, its synthetic event retains the existing `qoder-cli` fallback; that fallback does not prove the product was CLI.

## Runtime and failure handling

An interceptor Worker inside the collector process owns loopback HTTP, rules, runtime heartbeats, and verdict checkpoints. The main collector thread handles collection and output. Main-thread stalls do not occupy the Worker's event loop, though they delay message delivery and recovery. All threads still share process and machine resources.

Hook clients perform a 500ms health check followed by a 4 second decision request. Missing runtime, connection failures, timeouts, or invalid responses fail open. The normal and log-only paths exit successfully without host output. The listener prefers `127.0.0.1:18791`, falling back to an available port recorded in `interceptor/runtime.json`.

Tool verdicts use session ID, tool call ID, and phase, retaining the original timestamp. The Worker keeps at most 10,000 records for 30 minutes and checkpoints changes asynchronously every 15 seconds. The main-thread mirror waits at most two seconds for accepted verdicts before linking events. Message batches allow one outstanding ACK; event output has bounded item and byte queues. Overflow and stop timeouts are explicitly counted. An ACK means bounded acceptance or a counted drop, not backend persistence.

Prompt verdicts share the same retention, capacity, checkpoint and IPC lifecycle. The cache stores the agent, session, a SHA-256 prompt digest and request identity, without prompt text. Native `requestSetId` and Hook `request_set_id` values are carried only as private SHA-256 digests and removed before output; this does not change `gen_ai.request.id`. Comparable request identities take precedence, and two explicit, different IDs never fall back to another identified request.

New Qoder Hook observations explicitly record missing request/product metadata. Only an observation marked as missing its request ID can be linked to a native explicit ID through a unique candidate with the same session, compatible product and prompt digest within five seconds of the native prompt timestamp. Old UUID-shaped IDs are not assumed anonymous. Pending, failed and blocked attempts participate in ambiguity checks. The first successful anonymous association binds the verdict to that native request, allowing retries without lending it to a different request. The mirror returns this private binding over IPC to the runtime checkpoint writer; it survives checkpoint restore. Ambiguous prompts remain unannotated, and internal provenance/binding fields are never emitted as guardrail fields.

During normal shutdown, the collector confirms that all Worker writers have exited and drains accepted output before taking exclusive checkpoint ownership. If the mirror has prompt bindings, it asynchronously reads the latest disk checkpoint, merges the mirror and atomically saves it, retaining records only the old Worker had persisted. This also covers bindings created after a Worker crash and before restart. No takeover occurs while a Worker may still write. Read, validation or write failures reject shutdown instead of silently discarding ownership.

Worker failure clears stale runtime and retries with backoff from one to 30 seconds, recovering from checkpoints and the main-thread mirror. Shutdown closes HTTP, drains accepted output for up to five seconds, and reclaims script resources. Access logs use a bounded asynchronous masking and write queue at `interceptor/logs/access.log`.

`loongsuite-pilot status` reports the interceptor runtime; `restart` reloads the startup switch. Interception has no separate system service and stops with the collector.

## Downgrade

Rules accept `action: block/log`, plus `mask` for pattern rules, with `block` as the default. The removed `enforcement` key is rejected. Invalid documents preserve the previous executable rule generation.

## Masking tool results

Both substring and regex patterns support `"action": "mask"`. Script and HTTP rules reject it. This example uses the OpenAI-compatible API key pattern from the collection rules, including hyphens and underscores.

```json
{"interceptor":{"rules":[{
  "id":"hide-api-key","version":"1","kind":"pattern","match":"regex",
  "pattern":"\\bsk-[A-Za-z0-9_-]{20,}\\b","action":"mask",
  "agents":["qoder","qodercli","qoder-cn","qoderclicn","qwen-work-cn","workbuddy","openclaw"],
  "events":["PostToolUse"]
}]}}
```

| Host/event | Behavior |
|---|---|
| Qoder Desktop/CLI, QwenWork command/HTTP, WorkBuddy `PostToolUse` | Return sanitized content in `updatedToolOutput`; objects/arrays become JSON text. |
| OpenClaw `tool_result_middleware` | Return `{ result }` to replace same-turn model input; requires the host's `registerAgentToolResultMiddleware` API. |
| OpenClaw `tool_result_persist` | Return `{ message }` for transcript replacement and reuse the sanitized middleware cache. This hook alone cannot protect same-turn model input. |
| All hosts' `UserPromptSubmit` / `PreToolUse` | Skip `mask` without recording a hit even if `events` includes these stages. Other rules run as usual. |

Only policy matches are replaced. When a matched range exactly coincides with a built-in detection, the default is the [collection placeholder](masking.md) such as `[APIKEY_MASKED]` or `[PHONE_MASKED]`. Other matches use `[MASKED]`. Agents receive no partial preview even when collection uses `preview`. An explicit `replacement` takes precedence. Replacement-only edits hot-reload while in-flight evaluations keep their captured configuration.

On a `mask` rule, `message` is optional diagnostic text for the internal verdict and regular access log. It is omitted from the result delivered to the agent and from collected events. A masking failure that blocks delivery uses a fixed error message.

The engine evaluates all policies before applying replacements. A later `block` takes precedence. After a mask hit, the engine replaces dynamic script reasons with fixed text to prevent echoes of the original input. A configured block `message` still takes precedence. The engine merges overlapping matches, including matches of the same regex that share a delimiter, and replaces the union once using the first explicit replacement in rule order. Only string values in tool results can be rewritten. A match on a number or boolean, across fields, or at a zero-width position in the result blocks delivery.

Before first delivery, the engine rechecks the final result using only the `mask` rules that matched the original tool result. It ignores a nonempty match only if it lies entirely inside one newly inserted placeholder. For example, when `[A-Z]{6}` replaces `ABCDEF` with `[MASKED]`, the generated `MASKED` passes verification. The initial scan still checks any marker text in the original input. Matches crossing a marker boundary or remaining elsewhere still block delivery. The engine also blocks if a custom `replacement` used in the result contains an original matched value, including an overlapping suffix match.

A terminable Worker matches patterns and locates up to 100000 intervals per request. The masked result is limited to roughly 2M characters. Final host JSON including escaping, envelope and trailing newline must fit 8 MiB in UTF-8. Once a hit is confirmed, masking errors, limits and timeouts block. Checks that fail before a confirmed hit retain fail-open behavior.

OpenClaw middleware evaluates every result. Persist can reuse a verdict only when the session, tool call ID and result digest match. For a delivered `mask` or `block` result, JSON object key order may change, but array order must stay the same. When both hooks have the same `sessionId`, one may omit `sessionKey`. Two explicit keys must agree. For the original result, reusing any verdict requires identical field order and session metadata.

On a mask cache hit, the synchronous OpenClaw persist hook submits the current message identity together with the masked `content` and `details`. The daemon reruns all applicable rules in order, including `mask` rules that missed the original result and applicable `block`, `log` and script rules.

Each verifiable masked result gets its own verification ID. The daemon reuses marker offsets only if the ID, rule generation, session, tool call ID and content digest all match. When `sessionId` is missing, `sessionKey` identifies the session. If a session reuses a tool call ID and different inputs produce identical output, the delivered bytes alone cannot identify the invocation. The daemon then checks the full message without exempting any markers, even when those bytes also match the latest input. A match only on the latest input can still use that invocation’s verification ID. Restored identity fields are always checked.

The plugin tracks up to 256 delivery origins for 30 seconds each. If a live record is evicted, deliveries whose origins are uncertain require a full check until the missing record expires. The plugin also treats the origin as unknown when it produces a structured result from an input it cannot digest, such as a bare string.

The verification request carries one copy of the message and the entire HTTP body must fit 5 MiB in UTF-8. If the request exceeds that limit, verification fails, masking would change protocol fields such as a content block's `type`, or a later rule blocks a masked result, the host receives only the block message and required identity fields.

`rules.enforce` counts both block and mask rules. Successful HTTP verdicts use `action: "mask"` and `sanitizedToolResponse`. Access logs omit this additional payload and retain credential masking for the original input. OpenClaw cache verification logs contain only request and verdict metadata, excluding message bodies and script diagnostics. Collection privacy settings are independent. Early configurations and stored verdicts using `redact` are normalized to `mask` on read.
