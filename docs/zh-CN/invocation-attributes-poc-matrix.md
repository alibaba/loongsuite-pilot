# Agent 原生请求属性支持边界

仅把调用者能设置、并能在本次 Agent 执行的原生记录中复核的字段作为入口。能从日志识别一个回合，不代表调用者能向这个回合写属性。

| 入口 | 本次属性的原生字段 / Pilot 的读取位置 | 原生验证边界 |
| --- | --- | --- |
| Qoder SDK | SDK 用户消息的 `uuid` / transcript 的本轮用户记录 | Qoder CN 实测；Global 共用读取逻辑，尚未完成宿主实测 |
| OpenClaw | `agent` RPC 的 `idempotencyKey` / 插件记录中的 run ID | 已实测 Gateway 2026.6.5 |
| 普通桌面 GUI（WorkBuddy、千问办公等） | 交互界面不提供本方案所需的调用者原生入参 | 不适配；不从聊天文本或桌面日志猜属性 |
| 其他 CLI、SDK、Gateway | 尚没有本版本已验证并接入的原生请求字段 | 不声明支持 |

具体请求示例见[原生请求属性接入](./native-request-attributes.md)。
