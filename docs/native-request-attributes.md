# Attach span attributes to an Agent request

Put the attributes for one invocation in the native request field below. Pilot reads the field from that invocation's native records and adds validated attributes to its spans. Keep the prompt unchanged; there is no separate Pilot call.

| Verified entry point | Request field | Where Pilot reads it |
| --- | --- | --- |
| Qoder SDK (CN worker 1.1.86-hotfix.19 / SDK 1.0.56) | User message `uuid` | The real user message in the native transcript, not `extra`. |
| OpenClaw 2026.6.5 Gateway | `agent.idempotencyKey` | The same value in the plugin's native run ID. |
| Copilot SDK 2.0.3 / CLI 1.0.116 | Send options `clientTurnId` | The first native `user.message` in that interaction. |
| OpenCode 1.14.29 serve, V1 plugin | `POST /session/{sessionID}/message` body `messageID` | The user message ID captured by the plugin's `chat.message` hook. |
| MiMo Code 0.1.17 serve | `POST /session/{sessionID}/message` body `messageID` | The plugin's native user message ID, not the assistant response ID. |
| Hermes Agent 0.16.0 Python | `AIAgent.run_conversation(..., task_id=id)` | The `task_id` observed by `pre_llm_call` for this turn. |
| Codex App Server 0.171.0-alpha.13.2 | `turn/start.clientUserMessageId` | The first owned `item_completed → UserMessage.client_id` in the rollout, not steering messages. |
| Claude Code 2.1.330 stream-json | Stdin user message `uuid` | The Stop Hook reads the real user record for this transcript `promptId`. |

Use these verified routes, not arbitrary `meta` fields, headers, or GUI text. Qoder Global shares the reader, but was not verified on its host for this change. Ordinary desktop UI and unverified API routes are out of scope.

## Encode and send

Use `<native base ID>~pilot-v1~<unpadded base64url of UTF-8 JSON>`. Use a new UUID for the UUID-based routes. For OpenCode use its sortable `msg_` + 12 lowercase hex digits + 14 alphanumeric characters; for MiMo Code use `msg_g` + 26 lowercase hex digits. Keep the host's normal base ID generation and append the suffix.

```js
import { randomUUID } from "node:crypto";

function withSpanAttributes(baseId, attributes) {
  const payload = Buffer.from(JSON.stringify(attributes), "utf8").toString("base64url");
  if (payload.length > 2048) throw new RangeError("Pilot attribute payload too large");
  return baseId + "~pilot-v1~" + payload;
}

const attributes = { "memory.user_id": "tenant:user-a", "app.attempt": 1, "app.cached": false };
const id = withSpanAttributes(randomUUID(), attributes);
```

Set the field on the normal request, keeping your existing model and session options:

- **Qoder SDK:** send a user message in the SDK prompt stream: `{ type: "user", uuid: id, parent_tool_use_id: null, message: { role: "user", content: prompt } }`.
- **OpenClaw:** `gateway.request("agent", { sessionId, sessionKey, idempotencyKey: id, message: prompt })`.
- **Copilot:** `session.sendAndWait({ prompt, clientTurnId: id })`.
- **OpenCode / MiMo Code:** send `{ messageID: withSpanAttributes(nativeMessageID, attributes), parts: [{ type: "text", text: prompt }] }` to the native session route.
- **Hermes:** `agent.run_conversation(prompt, task_id=id)` in Python. Ordinary Gateway HTTP requests are not covered.
- **Codex:** `rpc("turn/start", { threadId, input: [{ type: "text", text: prompt }], clientUserMessageId: id })`. Use an App Server version that persists `UserMessage.client_id` in the rollout.
- **Claude Code:** use `claude -p --input-format stream-json --output-format stream-json --verbose`. Write one newline-terminated user message per turn: `{ type: "user", uuid: id, parent_tool_use_id: null, message: { role: "user", content: prompt } }`.

Use a fresh ID for a new invocation. If the host supports retrying the same invocation by ID, reuse the complete ID. For a call with no attributes, use a plain native ID. The encoded part is limited to 2048 characters. Up to 32 keys are allowed: ASCII letters, digits, dots, underscores, and hyphens, starting with a letter and no longer than 128 characters. Values are nonempty strings (up to 512 UTF-16 code units), booleans, and finite numbers (integers must be safe integers). Reserved and sensitive keys are rejected. An invalid group is omitted; regular telemetry continues.

Base64url is not encryption. Hosts may log or echo the whole ID; Copilot may pass its turn ID to tools. Use opaque identifiers, not credentials or raw personal data. Intermediaries that require a strict UUID or truncate IDs cannot use these carriers.

## Verify

Enable collection for the Agent and [trace output](./trace-output.md). Send the same input three times in one session: with owner A, with owner B, and with a plain ID. Check the ENTRY and LLM spans for A, B, and absence. Do not configure a global value for the same key in this test. Validated request attributes need no `otlpTrace.spanAttributePassthroughPrefixes`; that setting still applies to other ordinary fields. Attribution does not isolate conversation history or establish downstream memory extraction.
