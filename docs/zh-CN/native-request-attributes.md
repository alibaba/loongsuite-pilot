# 在 Agent 请求中携带本次 Span 属性

**一次请求填一次。** 在正常的 Agent 请求中填入下表的原生字段，Pilot 从该轮的原生记录读取并将通过校验的属性写到本轮 Span。不改 prompt，也不需要额外调用 Pilot 接口。

## 各框架写哪个字段

| 入口（已验证版本） | 调用方写入 | Pilot 从哪里读 |
| --- | --- | --- |
| Qoder SDK（CN worker 1.1.86-hotfix.19 / SDK 1.0.56） | SDK 用户消息的 `uuid` | 本轮 transcript 的真实用户消息 `user.uuid`，不读 `extra`。 |
| OpenClaw Gateway 2026.6.5 | `agent` RPC 的 `idempotencyKey` | 该版本以它作为 run ID；Pilot 插件记录本轮原生 run ID。 |
| Copilot SDK 2.0.3 / CLI 1.0.116 | `session.sendAndWait` 或同一发送接口的 `clientTurnId` | transcript 的首条 `user.message.data.clientTurnId`，以其原生 `interactionId` 将属性限定在本轮。 |
| OpenCode 1.14.29（serve / V1 插件） | `POST /session/{sessionID}/message` 的 `messageID` | Pilot V1 插件从 `chat.message` 拿到实际用户消息 ID，不读 assistant ID。 |
| MiMo Code 0.1.17（serve） | `POST /session/{sessionID}/message` 的 `messageID` | Pilot 插件记录本轮原生用户消息 ID，不读 assistant ID。 |
| Hermes Agent 0.16.0（Python 调用） | `AIAgent.run_conversation(..., task_id=id)` | 本轮 `pre_llm_call` 的 `task_id`。不使用 Hook 返回的模型 `context`。 |
| Codex App Server 0.171.0-alpha.13.2 | `turn/start` 的 `clientUserMessageId` | rollout 中与本线程、本轮匹配的第一条 `item_completed → UserMessage.client_id`。不读取 `turn/steer` 续写来替换本轮属性。 |
| Claude Code 2.1.330（`stream-json`） | 每条 stdin 用户消息的 `uuid` | Stop Hook 按原生 `promptId` 切轮，取本轮真实用户记录的 `uuid`；工具结果和注入的历史消息不作入口。 |

只对表中已验证的调用路径作保证。Qoder Global 共用读取逻辑，但未做同版本宿主实测；不把任意 `meta`、HTTP Header 或普通 GUI 输入当作属性入口。其他情况见[支持边界](./invocation-attributes-poc-matrix.md)。

## 统一编码

`<原生基础 ID>~pilot-v1~<UTF-8 JSON 对象的无填充 Base64URL>`。

- Qoder、OpenClaw、Copilot、Hermes、Codex、Claude Code：基础 ID 用一个新 UUID。
- OpenCode：保留可排序的 30 字符消息 ID（`msg_` + 12 位小写十六进制 + 14 位字母或数字）。MiMo Code：保留 31 字符的 `msg_g` + 26 位小写十六进制消息 ID。优先复用调用方现有的原生 ID 生成器，只附加后缀。
- 每次新调用换一个 ID。同一调用按宿主的幂等语义重试时，复用完整 ID。没有属性就发普通 ID。
- 值支持非空字符串、布尔值和有限数字（整数须在安全整数范围内）。最多 32 个键；键最长 128 字符，以 ASCII 字母开头，可含字母、数字、点、下划线、短横线；字符串最长 512 UTF-16 单元。后缀的编码部分最多 2048 字符。禁止覆盖 `gen_ai.*` 等保留字段或传敏感键；非法整组略过，采集继续。

```js
import { randomUUID } from "node:crypto";

function withSpanAttributes(baseId, attributes) {
  const encoded = Buffer.from(JSON.stringify(attributes), "utf8").toString("base64url");
  if (encoded.length > 2048) throw new RangeError("Pilot attribute payload too large");
  return baseId + "~pilot-v1~" + encoded;
}

const attributes = { "memory.user_id": "tenant:user-a", "app.attempt": 1, "app.cached": false };
const id = withSpanAttributes(randomUUID(), attributes);
```

Base64URL 不是加密。Agent 可能保存或回显完整 ID，Copilot 也可能将本轮 ID 提供给工具。不要放入密钥或原始个人信息，宜使用不透明业务标识。严格校验整段字段为 RFC UUID 或截断消息 ID 的中间层不适用。

## 请求示例

以下仅替换现有请求中的入参，`prompt`、模型配置、会话配置等照常使用。

**Qoder SDK：**把 `id` 写入用户消息，而不是 options。

```js
async function* userMessage() {
  yield { type: "user", uuid: id, parent_tool_use_id: null,
    message: { role: "user", content: prompt } };
}
const stream = query({ prompt: userMessage(), options });
```

**OpenClaw Gateway：**填 `idempotencyKey`，保持其他参数不变。

```js
await gateway.request("agent", { sessionId, sessionKey, idempotencyKey: id, message: prompt });
```

**Copilot SDK：**发送方法的选项中填 `clientTurnId`。

```js
await session.sendAndWait({ prompt, clientTurnId: id });
```

**OpenCode / MiMo Code serve：**这里必须用各自的原生消息 ID 作为基础 ID，而不是 UUID。

```js
const messageID = withSpanAttributes(nativeMessageID, attributes);
await fetch(serverURL + "/session/" + encodeURIComponent(sessionID) + "/message", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    messageID,
    parts: [{ type: "text", text: prompt }],
  }),
});
```

**Hermes Python：**传本次 `task_id`。普通 Hermes Gateway HTTP 接口不在此验证范围。

```python
import base64
import json
import uuid

payload = base64.urlsafe_b64encode(
    json.dumps({"memory.user_id": "tenant:user-a", "app.attempt": 1}).encode("utf-8")
).decode("ascii").rstrip("=")
result = agent.run_conversation(prompt, task_id=f"{uuid.uuid4()}~pilot-v1~{payload}")
```

**Codex App Server：**在正常的 `turn/start` 上附加字段。需使用能在 rollout 保留 `UserMessage.client_id` 的 App Server 版本。

```js
await rpc("turn/start", {
  threadId,
  input: [{ type: "text", text: prompt }],
  clientUserMessageId: id,
});
```

**Claude Code：**运行 `claude -p --input-format stream-json --output-format stream-json --verbose`，每轮向 stdin 写一行以换行结尾的 JSON。续轮保持原会话，换该条消息的 `uuid`。

```js
claude.stdin.write(JSON.stringify({
  type: "user",
  uuid: id,
  parent_tool_use_id: null,
  message: { role: "user", content: prompt },
}) + "\n");
```

## 怎么验证

1. 部署支持上表入口的 Pilot，启用对应 Agent 采集和 [Trace 输出](./trace-output.md)。
2. 同一会话依次发三次相同输入：`memory.user_id` 分别取 A、B，第三次用普通 ID。第三轮预期没有这个属性；验证时不要另配置同名全局属性。
3. 在 CMS 分别查三轮的 ENTRY 和 LLM Span，确认 A、B 与缺失。通过校验的请求属性无需 `otlpTrace.spanAttributePassthroughPrefixes`。该旧配置仍适用于其他普通事件字段。

Pilot 不通过 prompt 文本、时间顺序或 session ID 猜属性，也不靠属性更改 Trace 父子关系。给记录标记 `memory.user_id` 不会隔离 Agent 的对话上下文，也不等于已经验证下游记忆提取。
