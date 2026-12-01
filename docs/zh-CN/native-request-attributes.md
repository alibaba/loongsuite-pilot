# 在 Agent 请求中携带本次 Span 属性

把一次调用的属性写进下表中的 **Agent 原生字段**。Pilot 从该轮的原生日志或插件记录中读取并写入 Span。调用方不需要设置环境变量、执行 Pilot 命令或写本地登记库，也不用修改 prompt。

| Agent 入口 | 原生请求字段 | 怎么填 |
| --- | --- | --- |
| Qoder CLI / SDK；已原生验证 Qoder CN worker 1.1.86-hotfix.19、SDK 1.0.56 | SDK 用户消息的 `uuid` | 填一个带属性后缀的消息 ID；Pilot 从该轮 transcript 的用户记录取出。 |
| OpenClaw 2026.6.5 的 Gateway `agent` RPC | `idempotencyKey` | 填同格式的 ID；该版本以它作为原生 run ID。正常的 `sessionId`、`sessionKey` 和 `message` 不变。 |

其他接口没有已验证的原生载体时，不假定自定义 `meta`、请求头或任意日志字段会被采集。Qoder 的 `extra` 在已测试的 CN 版本里没有保留到 transcript 或 Hook；不要用它代替消息 ID。Qoder Global 与 CN 复用同一读取逻辑；应确认目标 SDK/宿主接受并完整保留这个 ID，严格要求 RFC UUID 的中间层不支持这种传法。

## 统一的属性格式

下面是一个属性对象。值支持非空字符串、布尔值、有限数字；整数需在 JavaScript 安全整数范围内。键允许 ASCII 字母、数字、点、下划线和短横线，以字母开头；最多 32 项，键最长 128 字符，字符串值最长 512 UTF-16 单元。保留字段（比如 `gen_ai.session.id`）和敏感键名不能传。非法或超限时整组略过，正常采集继续。

```json
{
  "memory.user_id": "tenant:user-a",
  "app.request_id": "req-42",
  "app.attempt": 1,
  "app.cached": false
}
```

ID 载体形状为 `<新 UUID>~pilot-v1~<UTF-8 JSON 的无填充 Base64URL>`。后缀最多 **2048 个 Base64URL 字符**。下面是 Node 调用方的编码示例，不依赖 Pilot 的包：

```js
import { randomUUID } from "node:crypto";

function nativeIdWithAttributes(attributes) {
  const payload = Buffer.from(JSON.stringify(attributes), "utf8").toString("base64url");
  if (payload.length > 2048) throw new RangeError("Pilot attribute payload too large");
  return randomUUID() + "~pilot-v1~" + payload;
}

const attributes = { "memory.user_id": "tenant:user-a", "app.attempt": 1 };
const nativeId = nativeIdWithAttributes(attributes);
```

同一 session 的下一次调用可带不同属性。**新调用换 ID；重试同一调用复用完整 ID**。本次没有属性时照常用普通 ID。Base64URL 不是加密，原生 Agent 可能保存或回显整个请求 ID，请勿放入密钥或敏感内容。Pilot 的规范 ID 不保留这段编码；OpenClaw 对载体 ID 使用稳定的派生标识，原生 Gateway 回执不变。

## Qoder CLI / SDK

在已有的 SDK 调用上，只换这条用户消息的 `uuid`。`options` 继续使用原来的 SDK 会话或续聊配置：

```js
async function* userMessage() {
  yield {
    type: "user",
    uuid: nativeId,
    parent_tool_use_id: null,
    message: { role: "user", content: prompt },
  };
}

const stream = query({ prompt: userMessage(), options });
```

## OpenClaw Gateway

在已验证的 `agent` RPC 上，用同一格式填 `idempotencyKey`。不新增 RPC `metadata` 字段。

```js
await gateway.request("agent", {
  sessionId,
  sessionKey,
  idempotencyKey: nativeId,
  message: prompt,
});
```

## 验证

启用对应 Agent 采集与 [Trace 输出](./trace-output.md)。在同一个会话发相同文字三次，第一次用 `user-a`，第二次用 `user-b`，第三次用普通原生 ID。在 CMS 打开每轮的 ENTRY 和 LLM Span，看 `attributes["memory.user_id"]` 分别是 A、B 和缺失。不要同时给这个键设置全局值，否则空轮也可能被全局配置补上。原生属性通过校验后不需要 `otlpTrace.spanAttributePassthroughPrefixes`；这项旧配置仍作用于其他普通事件字段。

需要另一种调用方式时，见 [登记/绑定指南](./invocation-attributes.md)。本页的直接传入路径不依赖该指南中的登记或逐进程环境变量。
