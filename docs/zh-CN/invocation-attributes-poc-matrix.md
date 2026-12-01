# Agent 原生请求属性支持边界

只有调用方能设置的原生字段在**这次执行**的 transcript、Hook 或插件记录中保持可复核，才属于本能力。仅在日志中看到系统生成的回合 ID、模型响应 ID 或会话 ID 不够。

| 入口 | 本版状态 | 核对依据 |
| --- | --- | --- |
| Qoder SDK、OpenClaw Gateway | 支持已验证调用路径 | Qoder CN SDK 消息 `uuid`、OpenClaw `agent.idempotencyKey` 原样留在原生记录中。Qoder Global 共用代码，未做此次原生宿主验收。 |
| Copilot SDK、OpenCode serve（V1）、MiMo Code serve、Hermes Python | 支持已验证调用路径 | 分别使用 `clientTurnId`、用户 `messageID`（两框架格式不同）、`task_id`。Hermes Gateway HTTP／`prompt.submit` 不在此范围。 |
| Codex App Server、Claude Code stream-json | 支持已验证调用路径 | `clientUserMessageId` 进入原生 rollout；stdin 的 `uuid` 进入 Claude Code 按 `promptId` 分组的真实用户记录。仅支持文档注明的入口。 |
| Qwen Code CLI 0.28.4 / 0.29.1 | 暂不支持原生传值 | 真实 stream-json 请求成功，但调用方传入的 `uuid` 没有保留在本轮 transcript，不能按它采集。 |
| Pi Coding Agent SDK 1.3.0 | 支持 SDK 的独立回合 | `sendCustomMessage` 的 `details.pilot.span_attributes` 在 `before_agent_start` 可读，不进入模型请求。普通 prompt 和活动回合插话不是入口。 |
| DeepSeek Harness 0.2.1-rc.5 | 支持嵌入式 Agent 调用 | `agent.followup` 的原生用户消息 `id` 保留在本轮首条真实 `user/message`；普通 Python `.run(prompt)` 不公开该字段。 |
| Antigravity CLI、Cursor CLI、Grok Build、Kiro CLI、悟空 CLI/API | 未验证原生传值，不声明支持 | 现有返回值或采集源可辅助识别会话、回合或模型响应，但不证明来请求时能直接携带属性。 |
| WorkBuddy、WorkBuddy AI、千问办公、Qoder 普通桌面/IDE（含 JetBrains、Work/CN）、Cursor IDE、Antigravity IDE/App、豆包/豆包 Work、TRAE CN | 普通桌面 GUI 不适配 | 被动采集原生日志不等于外部调用者可以为这轮写入业务属性；也不从界面文本猜。 |

具体字段格式和可验证版本见[原生请求属性接入](./native-request-attributes.md)。QwenPaw 不在本开源 PR 的实现范围。
