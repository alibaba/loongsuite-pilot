# 在 Agent 请求中携带本次 Span 属性

把**本次的属性值**放进 Agent 的正常请求。Pilot 在本轮的 Hook、插件事件或 transcript 中读取它，校验后写到这次调用生成的 Span。调用方不需要额外调用 Pilot，不修改 prompt，也不需要为属性名配置上报前缀。

## 先找入口，再写字段

| 入口（已验证的宿主版本） | 调用方写入 | Pilot 读取 |
| --- | --- | --- |
| Pi Coding Agent SDK 1.3.0 | `sendCustomMessage` 的 `message.details.pilot.span_attributes` | 本次 `before_agent_start` 的自定义消息，不从历史或普通 prompt 读取 |
| DeepSeek Harness 0.2.1-rc.5（嵌入式 Agent） | `agent.followup` 的原生用户消息 `id` | `session/event` 中本轮第一条真实 `user/message.data.id` |
| Qoder SDK 1.0.56 / CN worker 1.1.86-hotfix.19 | SDK 用户消息的 `uuid` | 本轮 transcript 的真实用户消息 `user.uuid` |
| OpenClaw Gateway 2026.6.5 | `agent` RPC 的 `idempotencyKey` | 该版本以它作为 run ID；Pilot 插件记录本轮原生 run ID |
| Copilot SDK 2.0.3 / CLI 1.0.116 | 发送选项的 `clientTurnId` | transcript 首条 `user.message.data.clientTurnId`，按 `interactionId` 隔离 |
| OpenCode 1.14.29（serve / V1 插件） | `POST /session/{sessionID}/message` 的 `messageID` | V1 插件 `chat.message` 的真实用户消息 ID |
| OpenCode V2 2.4.3（原生 serve） | `POST /api/session/{sessionID}/prompt` 的 `metadata.pilot.span_attributes` | `session.inbox.enqueued` 的用户消息字典，按 `sessionID` + `inboxID` 在 `session.inbox.delivered` 绑定本轮 |
| MiMo Code 0.1.17（serve） | `POST /session/{sessionID}/message` 的 `messageID` | 插件记录的本轮原生用户消息 ID |
| Hermes Agent 0.16.0（Python） | `AIAgent.run_conversation(..., task_id=...)` | 本轮 `pre_llm_call` 的 `task_id`；不使用 Hook 返回给模型的 `context` |
| Codex App Server 0.171.0-alpha.13.2 | `turn/start.clientUserMessageId` | rollout 本轮首条 `UserMessage.client_id`，不被 `turn/steer` 替换 |
| Claude Code 2.1.330（`stream-json`） | stdin 用户消息的 `uuid` | Stop Hook 按 `promptId` 找到本轮真实用户消息 |

下文用 Python 表示调用方的输入。已有 Python SDK 的入口可直接调用；只有原生宿主 SDK 的入口注明由**现有宿主**发送原生对象，不代表这些框架都提供 Python SDK。普通 GUI 输入、任意 HTTP Header 或随手加的 `meta` 不是接入点。其他入口见[支持边界](./invocation-attributes-poc-matrix.md)。

## Pi：直接传字典，不需要编码

```python
prompt = "检查项目配置"
attrs = {"memory.user_id": "tenant:user-a", "app.attempt": 1, "app.cached": False}

message = {
    "customType": "loongsuite-pilot.request",
    "content": prompt,
    "display": False,
    "details": {"pilot": {"span_attributes": attrs}},
}
options = {"triggerTurn": True}
```

Python 调用方把 `message` 和 `options` 交给承载 Pi SDK 的现有服务；该服务在会话空闲时原样调用 `session.sendCustomMessage(message, options)`。这是 Pi 的原生 SDK 方法，不是 Pilot 新增的 RPC。Pi 将 `content` 用作模型输入，`details` 是原生消息元数据。Pilot 只在这条消息启动新一轮时取属性；普通 `session.prompt(...)`、不同 `customType` 或活动回合的插话都不会给本轮换属性。

## OpenCode V2：原生 HTTP 请求直接传字典

```python
body = {
    "text": prompt,
    "metadata": {"pilot": {"span_attributes": attrs}},
}
# 使用已有认证发送 POST /api/session/{sessionID}/prompt。
```

这是 OpenCode 自己的 `serve` API，不经过 ACP，也不需要在 ID 上拼后缀。请求返回消息受理结果，不是模型回复。OpenCode 把 `metadata` 保存在本轮消息上；实测模型请求继续使用正常文本，不含属性。需要续聊时，仍用同一个 session，把新值随新的独立调用发送。

Pilot 只在同一 session、同一原生 inbox 消息实际交付时认领属性。尚未交付或已取消的消息不标记运行中的 Trace，活动回合中的插话不替换已有属性；如果未看到对应的入队记录，不从后续消息猜归属。这个原生接口与下文的 V1 API 不同。

## 其他入口：在原生 ID 后携带属性

对表中使用 ID 的入口，在**新生成的原生基础 ID**后拼接 `~pilot-v1~` 和 JSON 的无填充 Base64URL。没有属性就发送普通 ID；同一次请求需要按宿主的幂等机制重试时复用完整 ID。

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
        raise ValueError("Pilot 属性编码超过 2048 字符")
    return f"{base_id}~pilot-v1~{encoded}"

request_id = with_span_attributes(str(uuid4()), attrs)
```

以下示例使用上面的 `attrs` 和 `request_id`；每次新调用重新生成。Base64URL 不是加密，Agent 可能保留或回显完整 ID。只传业务所需的不透明标识，不传密钥或原始个人信息。严格校验整个字段必须为 RFC UUID 或截断 ID 的中间层不适用。

### DeepSeek Harness

```python
message = {
    "role": "user",
    "id": request_id,
    "source": {"kind": "user"},
    "content": [{"type": "text", "text": prompt}],
}
```

把这份用户消息交给现有 DSH 嵌入式宿主。宿主用 DSH 的 `MessageId` 和 `freezeMessage` 构造原生消息，再调用 `agent.followup(message)` 启动独立回合。不要改为 `createUserMessage`，它会自行生成 ID；普通 Python SDK 的 `.run(prompt)` 不公开这一入口。

### Qoder SDK

```python
# client 是已连接的 QoderSDKClient；需要支持 message_uuid 的 Python SDK。
await client.query(prompt, message_uuid=request_id)
# 按原有方式消费 client.receive_response()。
```

Python SDK（例如 1.0.18）把 `message_uuid` 放到用户消息的 `uuid`。直接构造 SDK 用户消息的调用方，也写消息顶层的 `uuid`，不是会话 ID 或 `options`。上表的真实宿主验证为 Qoder CN；Qoder Global 共用读取代码，不代表所有版本都验证过。

### OpenClaw Gateway

```python
params = {
    "sessionId": session_id,
    "idempotencyKey": request_id,
    "message": prompt,
}
await gateway.request("agent", params)
```

`gateway.request` 表示现有 Gateway RPC 客户端；原先有 `sessionKey` 等路由参数的请求继续保留。

### Copilot SDK

```python
# session 是已创建的 Copilot SDK Session。
result = await session.send_and_wait(prompt, client_turn_id=request_id)
```

使用暴露 `client_turn_id` 的 Python SDK，它对应原生请求的 `clientTurnId`。不要把它放进 prompt 或 session 设置。

### OpenCode V1 / MiMo Code serve

两个服务都从请求 JSON 的 `messageID` 读取。沿用各自的原生消息 ID 生成器，**不用 UUID 做基础 ID**：

- OpenCode：`msg_` + 12 位小写十六进制 + 14 位字母或数字，需保留原生排序。
- MiMo Code：`msg_g` + 26 位小写十六进制。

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

其中 `native_message_id` 是该框架的正常消息 ID，`auth_headers` 沿用已有认证，无需认证的本机服务可传空字典。

### Hermes Python

```python
result = agent.run_conversation(prompt, task_id=request_id)
```

这里是直接调用 Python `AIAgent`。普通 Gateway HTTP、AgentCore 对 Hermes 的 `prompt.submit` 不等同于这个入口。

### Codex App Server

```python
result = await rpc("turn/start", {
    "threadId": thread_id,
    "input": [{"type": "text", "text": prompt}],
    "clientUserMessageId": request_id,
})
```

`rpc` 是调用方已有的 App Server JSON-RPC 连接，其他回合设置照常。只有能把该字段保留为 rollout `UserMessage.client_id` 的版本才适用；不要在 `turn/steer` 改本轮归属。

### Claude Code

启动 `claude -p --input-format stream-json --output-format stream-json --verbose`，对已有子进程写入一次用户消息：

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

此例的 `claude.stdin` 是二进制管道；续轮保持原会话，换消息的 `uuid`，不是换会话 ID。

## Pilot 怎样写入 Span、怎样验证

Pilot 只在对应适配器读取**本轮真实用户输入**，不会扫描 prompt 或按会话／时间猜归属。读取后走同一套校验和脱敏：最多 32 个键，键最长 128 字符，以 ASCII 字母开头，可含字母、数字、点、下划线、短横线；值支持非空字符串（最多 512 个 UTF-16 单元）、布尔值和有限数字（整数须是安全整数）。结构化属性字典序列化后最多 16 KiB。保留字段（例如 `gen_ai.*`）、敏感键或非法值会让整组属性被忽略，不影响 Agent 执行。

1. 部署含对应适配器的 Pilot，启用该 Agent 的采集和 [Trace 输出](./trace-output.md)。
2. 在同一会话顺序发送三次相同输入，分别传 A、B 和不传属性。第三轮不应继承前两轮；验证时不要另外配置同名全局属性。
3. 在 CMS 展开三次调用的 Trace，检查生成的 ENTRY、AGENT、STEP、LLM 和（如使用工具）TOOL Span 的 `memory.user_id`。A、B 应分别只出现在自己的调用中。验证后的请求属性无需设置 `otlpTrace.spanAttributePassthroughPrefixes`；该选项仍只控制旧的普通事件字段。

这些属性用于标记已经采集的 Span，不会更改 Trace 父子关系，不会隔离 Agent 的聊天历史，也不等于下游记忆提取已经启用。
