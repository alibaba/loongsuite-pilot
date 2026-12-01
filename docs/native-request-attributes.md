# Send span attributes in a native Agent request

The caller supplies a JSON object with per-invocation scalar values. Pilot reads it from the real invocation; no environment variable, local registration, or prompt change is required.

| Entry point | Native field | Verified host |
| --- | --- | --- |
| Qoder CLI through the Qoder SDK | User message `uuid` | Qoder CN worker 1.1.86-hotfix.19 with SDK 1.0.56 |
| OpenClaw Gateway `agent` RPC | `idempotencyKey` (the native run ID) | 2026.6.5 |

Populate the field with `<fresh UUID>~pilot-v1~<unpadded base64url of the UTF-8 attribute JSON>`. For example, in Node:

```js
import { randomUUID } from "node:crypto";

const attributes = { "memory.user_id": "tenant:user-a", "app.attempt": 1, "app.cached": false };
const payload = Buffer.from(JSON.stringify(attributes), "utf8").toString("base64url");
if (payload.length > 2048) throw new RangeError("Pilot attribute payload too large");
const nativeId = randomUUID() + "~pilot-v1~" + payload;
```

For Qoder, use `uuid: nativeId` on the SDK user message and keep its real prompt and session options. Pilot reads the UUID from the native user record. The Qoder Global adapter shares the reader; confirm that your SDK and any intermediary preserve the whole field. An intermediary that requires an RFC UUID cannot use this carrier. The tested Qoder CN host did not retain the SDK `extra` fields in the transcript or Hook payload.

For OpenClaw, send `{sessionId, sessionKey, idempotencyKey: nativeId, message}` on the normal `agent` RPC. Pilot reads the run ID from its plugin records and reports an opaque, stable ID instead of copying the encoded data into telemetry IDs.

Use a fresh ID for each invocation and reuse the complete ID on an exact retry. Use an ordinary ID for no attributes. Base64URL is not encryption: the Agent may persist or echo this field. Do not put secrets in it. Attribute values must be nonempty strings (up to 512 UTF-16 units), booleans or finite numbers. Invalid groups and reserved or sensitive keys are not collected; ordinary telemetry continues.

Verify by sending the same prompt in the same session with A, then B, then no attributes, and inspecting `memory.user_id` on the corresponding ENTRY and LLM spans. Admitted native attributes do not need `otlpTrace.spanAttributePassthroughPrefixes`. Do not set a changing per-invocation key globally.
