# Attach attributes to an Agent request

Put this invocation's attribute **values** in the normal Agent request. Pilot reads them from that invocation's Hook, plugin event, or transcript, then validates and adds them to the resulting spans. The prompt does not change. No separate Pilot call or span attribute prefix is needed.

## Which request field to use

| Verified host and entry point | Caller writes | Pilot reads |
| --- | --- | --- |
| Pi Coding Agent SDK 1.3.0 | `sendCustomMessage`'s `message.details.pilot.span_attributes` | The custom message starting this invocation in `before_agent_start`, not history or a plain prompt |
| DeepSeek Harness 0.2.1-rc.5 (embedded Agent) | The native user message `id` passed to `agent.followup` | The first real `user/message.data.id` for this turn in `session/event` |
| Qoder SDK 1.0.56 / CN worker 1.1.86-hotfix.19 | The SDK user message `uuid` | The actual user message's `user.uuid` in this turn's transcript |
| OpenClaw Gateway 2026.6.5 | `agent` RPC's `idempotencyKey` | The native run ID in the plugin record; this version uses the idempotency key as the run ID |
| Copilot SDK 2.0.3 / CLI 1.0.116 | `clientTurnId` in the send options | The first transcript `user.message.data.clientTurnId` for the native `interactionId` |
| OpenCode 1.14.29 serve (V1 plugin) | `POST /session/{sessionID}/message` body `messageID` | The real user message ID in the V1 plugin's `chat.message` hook |
| OpenCode V2 2.4.3 (native serve) | `POST /api/session/{sessionID}/prompt` body `metadata.pilot.span_attributes` | The user message in `session.inbox.enqueued`, matched on native session and inbox IDs when delivered |
| MiMo Code 0.1.17 serve | `POST /session/{sessionID}/message` body `messageID` | This turn's native user message ID in the plugin record |
| Hermes Agent 0.16.0 (Python) | `AIAgent.run_conversation(..., task_id=...)` | The native `pre_llm_call`'s `task_id`, not the model context returned by the hook |
| Codex App Server 0.171.0-alpha.13.2 | `turn/start.clientUserMessageId` | This turn's first rollout `UserMessage.client_id`; `turn/steer` does not replace it |
| Claude Code 2.1.330 (`stream-json`) | The stdin user message `uuid` | The true user message matched by the Stop Hook's native `promptId` |

The examples show the caller's input in Python. Where a Python SDK exposes the field, call it directly. For native SDK-only entries, give the object to your existing host; this does not imply that all Agents have Python SDKs. Ordinary GUI input, arbitrary headers, and extra `meta` fields are not entry points. See the [support boundaries](./zh-CN/invocation-attributes-poc-matrix.md).

## Pi: pass a dictionary, no encoding required

```python
prompt = "Check the project configuration"
attrs = {"memory.user_id": "tenant:user-a", "app.attempt": 1, "app.cached": False}

message = {
    "customType": "loongsuite-pilot.request",
    "content": prompt,
    "display": False,
    "details": {"pilot": {"span_attributes": attrs}},
}
options = {"triggerTurn": True}
```

Give `message` and `options` to the service that already hosts your Pi SDK session. When the session is idle it calls the native `session.sendCustomMessage(message, options)` with those inputs. This is not a new Pilot RPC. Pi sends `content` to the model and keeps `details` as native message metadata. Pilot reads these attributes only when that custom message starts a new invocation. Ordinary `session.prompt(...)`, other custom types, and steering an active invocation do not set or replace the attributes.

## OpenCode V2: pass a dictionary to the native HTTP API

```python
body = {
    "text": prompt,
    "metadata": {"pilot": {"span_attributes": attrs}},
}
# POST /api/session/{sessionID}/prompt using the existing authentication.
```

This is the native OpenCode `serve` API, not ACP. It does not require an encoded ID. The response acknowledges the queued message rather than returning the model reply. OpenCode stores the metadata on the user message; real provider requests were checked and contained the normal prompt, not the attributes.

Pilot selects the metadata when the corresponding inbox item is delivered. Undelivered and cancelled messages do not tag the active trace, and steering does not replace its initial attributes. If the matching enqueue event was not observed, Pilot does not infer the attributes from later messages. This is separate from the OpenCode V1 API below.

## Other entry points: put the values in the native request ID

For the ID-based routes use a fresh native base ID followed by `~pilot-v1~` and unpadded Base64URL of the UTF-8 JSON object. Use a plain ID when there are no attributes. Reuse the complete ID only for retries of the same request under the host's idempotency semantics.

```python
import base64
import json
from uuid import uuid4

def with_span_attributes(base_id, attributes):
    raw = json.dumps(
        attributes, ensure_ascii=False, allow_nan=False, separators=(",", ":"),
    ).encode("utf-8")
    encoded = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    if len(encoded) > 2048:
        raise ValueError("Pilot attribute payload exceeds 2048 encoded characters")
    return f"{base_id}~pilot-v1~{encoded}"

request_id = with_span_attributes(str(uuid4()), attrs)
```

The following examples use `attrs` and `request_id` from above; generate a fresh ID for each invocation. Base64URL is not encryption. Agents may retain or echo the complete ID. Use opaque business identifiers rather than secrets or raw personal information. Do not use this scheme through intermediaries that truncate IDs or enforce a strict RFC UUID format on the entire field.

### DeepSeek Harness

```python
message = {
    "role": "user",
    "id": request_id,
    "source": {"kind": "user"},
    "content": [{"type": "text", "text": prompt}],
}
```

Send the object to your existing embedded DSH host. It constructs the native message using DSH's `MessageId` and `freezeMessage`, then starts a separate turn with `agent.followup(message)`. Do not use `createUserMessage`, which generates its own ID. The high-level Python SDK `.run(prompt)` does not expose this entry point.

### Qoder SDK

```python
# client is an already connected QoderSDKClient.
await client.query(prompt, message_uuid=request_id)
# Consume client.receive_response() as usual.
```

Python SDK versions that expose `message_uuid` (for example, 1.0.18) put it in the native user's `uuid`. If constructing a native SDK user message, set its top-level `uuid`, not the session ID or SDK options. The native worker verified above is Qoder CN; Qoder Global shares the reader but not every version has been verified.

### OpenClaw Gateway

```python
params = {
    "sessionId": session_id,
    "idempotencyKey": request_id,
    "message": prompt,
}
await gateway.request("agent", params)
```

`gateway.request` represents your existing Gateway RPC client. Keep the original routing fields, such as `sessionKey`, where needed.

### Copilot SDK

```python
# session is an existing Copilot SDK Session.
result = await session.send_and_wait(prompt, client_turn_id=request_id)
```

Use a Python SDK that exposes `client_turn_id`; it is serialized as the native `clientTurnId`. Do not put it in the prompt or session settings.

### OpenCode V1 / MiMo Code serve

Both read the `messageID` request body field. Use the corresponding native message ID generator, **not a UUID**, for the base ID:

- OpenCode: `msg_` + 12 lowercase hexadecimal digits + 14 alphanumeric characters. Preserve native ordering.
- MiMo Code: `msg_g` + 26 lowercase hexadecimal digits.

```python
from urllib.parse import quote
from urllib.request import Request, urlopen

body = {
    "messageID": with_span_attributes(native_message_id, attrs),
    "parts": [{"type": "text", "text": prompt}],
}
url = f"{server_url.rstrip('/')}/session/{quote(session_id, safe='')}/message"
request = Request(
    url, data=json.dumps(body).encode("utf-8"), method="POST",
    headers={"Content-Type": "application/json", **auth_headers},
)
with urlopen(request, timeout=120) as response:
    result = json.load(response)
```

`native_message_id` is the framework's ordinary message ID. Keep your existing `auth_headers`; use an empty dict for a local server with no authentication.

### Hermes Python

```python
result = agent.run_conversation(prompt, task_id=request_id)
```

This is a call to the Python `AIAgent`. Ordinary Gateway HTTP and AgentCore's Hermes `prompt.submit` are not equivalent to this entry point.

### Codex App Server

```python
result = await rpc("turn/start", {
    "threadId": thread_id,
    "input": [{"type": "text", "text": prompt}],
    "clientUserMessageId": request_id,
})
```

`rpc` is your existing App Server JSON-RPC connection. Use a version that persists the field as rollout `UserMessage.client_id`. Do not change attribution via `turn/steer`.

### Claude Code

Start `claude -p --input-format stream-json --output-format stream-json --verbose`. Write one normal user message to the existing process:

```python
message = {
    "type": "user",
    "uuid": request_id,
    "parent_tool_use_id": None,
    "message": {"role": "user", "content": prompt},
}
claude.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
claude.stdin.flush()
```

This example uses a binary stdin pipe. Keep the session and allocate a new message `uuid` for the next turn.

## What Pilot exports and how to verify it

Each adapter selects the actual user input for the native invocation. It does not match on prompt text, session ID alone, or arrival time. Admitted fields share validation and masking: at most 32 keys, up to 128 characters each starting with an ASCII letter and containing letters, digits, dots, underscores, or hyphens. Values are nonempty strings of up to 512 UTF-16 code units, booleans, or finite numbers (integers must be safe integers). A structured attribute dictionary may be at most 16 KiB when serialized. Reserved and sensitive keys or invalid values cause the entire group to be ignored without interrupting the Agent.

1. Deploy a Pilot build containing the corresponding adapter, enable collection for the Agent, and enable [trace output](./trace-output.md).
2. In one session, call the Agent three times with identical input and set `memory.user_id` to A, B, then omit the attributes. Do not configure a same-named global attribute for this check.
3. In CMS, inspect the ENTRY, AGENT, STEP, LLM, and (when a tool ran) TOOL spans in each trace. A and B should appear only on their own calls. Admitted request attributes do not need `otlpTrace.spanAttributePassthroughPrefixes`; that setting still applies to ordinary event fields.

This labels collected spans. It does not change trace parentage, isolate conversation history, or establish that downstream memory extraction is enabled.
