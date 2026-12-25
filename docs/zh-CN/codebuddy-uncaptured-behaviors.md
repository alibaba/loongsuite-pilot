# CodeBuddy 未统计行为清单

> 对照对象：`loongsuite-pilot` 1.2.29 的 CodeBuddy 采集范围。
> 结论来源：CLI dist 枚举提取 + 本机历史日志实测（287 次 `qua.end`，11,820,986 tokens）。

## 一、采集器当前统计了什么

采集器读 `~/.codebuddy/projects/*/*.jsonl`（会话文件），只统计**会话内**的模型调用：

| 类型 | 是否统计 | 说明 |
|---|---|---|
| `chat`（主对话） | ✅ | 会话文件里的每个 request |
| `subagent:*`（子代理） | ✅ | `subagents/*.jsonl` 单独采集 |

**除此之外，全部未统计。**

## 二、未统计行为清单

### A. 确定计费、确定未采集（本机已实测到）

| # | `request_type` | 触发场景 | 本机实测次数 | 实测 token | 占总量 |
|---|---|---|---|---|---|
| 1 | `prompt_suggestion` | 每轮对话结束后生成后续提示建议 | 19 | 18,073 | 0.15% |
| 2 | `auto_mode_classifier` | **auto 权限模式**下每个需审批的工具调用 | 1 | 7,350 | 0.06% |
| 3 | `conversation_topic` | 自动生成对话标题 | 11 | 6,268 | 0.05% |
| 4 | `summary` | 会话摘要 / 压缩 | 3 | 2,441 | 0.02% |

**小计：34 次，34,132 tokens（0.29%）**

### B. 代码中存在、本机未触发（高概率计费）

| # | `request_type` | 触发场景 | 触发条件 |
|---|---|---|---|
| 5 | `conversation:compact` | 主对话上下文压缩 | 上下文接近上限时 |
| 6 | `context_compact` | 上下文压缩（变体） | 同上 |
| 7 | `context_summary_pre_message` | 消息前摘要 | 长对话 |
| 8 | `context_summary_max_token` | 达到 token 上限时摘要 | 超长对话 |
| 9 | `compact` | 通用压缩 | 手动 `/compact` |
| 10 | `memory_extraction` | 记忆抽取 | 启用记忆功能 |
| 11 | `memory_selection` | 记忆选择 | 启用记忆功能 |
| 12 | `security_reviewer` | 安全审查 | 触发安全策略 |
| 13 | `content_security_reviewer` | 内容安全审查 | 触发内容策略 |
| 14 | `side_question` | 侧边提问（不打断主线） | 用户使用侧问 |
| 15 | `enhance_prompt` | 提示词增强 | 用户触发优化 |
| 16 | `webfetch` | 网页抓取总结 | 使用 web 能力 |
| 17 | `insights` | 会话洞察分析 | 使用 insights |
| 18 | `automation` | 自动化任务 | 使用自动化 |
| 19 | `view_image` | 图片理解 | 用户发图 |
| 20 | `person_agent` | 角色 Agent | 使用角色 |
| 21 | `handoff_summary` | 交接摘要 | 会话交接 |
| 22 | `prompt_hook` | Prompt hook 处理 | 配置了 hook |
| 23 | `agent_instructions` | Agent 指令生成 | 特定 agent |
| 24 | `voice_polish` | 语音转写润色 | 语音输入 |
| 25 | `pulse` | 心跳/状态查询 | 特定功能 |

### C. 非模型调用的本地行为（无 token，但可能有诊断价值）

| # | 类型 | 说明 |
|---|---|---|
| 26 | `process_resident_memory_usage` | 进程内存监控 |
| 27 | `process_video_memory_usage` | 显存监控 |

## 三、优先级判断

### 高优先（必补）

| 类型 | 理由 |
|---|---|
| `auto_mode_classifier` | **每个工具调用触发一次**，工具密集任务缺口最大。用户案例里单次 23,948 token，占差值 95% |
| `prompt_suggestion` | **每轮对话固定 1 次**，累积可观 |
| `conversation_topic` | 每次新会话 1 次 |
| `summary` / 各 `compact` 变体 | 长对话必触发，token 量通常较大 |

### 中优先（建议补）

| 类型 | 理由 |
|---|---|
| `memory_extraction` / `memory_selection` | 启用记忆后持续产生 |
| `security_reviewer` / `content_security_reviewer` | 企业场景可能高频 |
| `webfetch` / `view_image` | 多模态场景 |
| `side_question` | 用户主动触发 |

### 低优先（可选）

其余（`insights` / `automation` / `person_agent` / `voice_polish` / `pulse` / `prompt_hook` / `agent_instructions` / `handoff_summary` / `enhance_prompt`）—— 使用面窄，可先只记录不深挖。

## 四、口径影响

按本机历史数据（287 次调用、11,820,986 tokens）：

| 口径 | 调用次数 | tokens | 相对完整口径 |
|---|---|---|---|
| **当前采集**（chat + subagent） | 253 | 11,786,854 | **99.71%** |
| 缺 A 类（已实测 4 种） | 34 | 34,132 | 0.29% |
| 缺 B 类（未触发，未知） | ? | ? | ? |

**注意**：本机 0.29% 的缺口是**低频场景**的结果。在以下情况缺口会放大：

- **开 auto 权限模式** → 每个工具调用 +1 次 `auto_mode_classifier`
- **长对话** → 反复触发 compact/summary，且这些请求的 prompt 通常很大（含完整上下文）
- **多模态使用** → `view_image` / `webfetch`

用户案例 `trace d630bd1d` 就是 auto 模式下的样本：**采到 16 次 / 实际 18 次（88.9% 调用率），token 采到 99.59%** —— 漏掉 2 次调用，占 0.41% 的 token。

## 五、另一个发现：span 膨胀

实测 aux 记录经过 `convertEventLogToTrace` 会生成 **4 个 span**（ENTRY / AGENT / STEP / LLM），而不是 1 个。

`auto_mode_classifier` 每个工具调用触发一次，若一个任务有 50 次工具调用，就会多出 **200 个 span**。补采时需要考虑：

- 是否让 aux 只输出 `LLM` + `STEP`（跳过 ENTRY/AGENT）
- 或是否用独立 service.name 隔离，避免污染主会话的 span 统计

## 六、属性透传限制（影响可识别性）

即使补采，`agent.pilot.aux.*` 属性**默认不会出现在 span 上** —— `@loongsuite/otel-util-genai` 的 `collectPassthrough()` 只透传白名单 key。

需要在 `otlp-trace-flusher.ts` 的白名单里加：

```typescript
// 方案 A：agent 专属
agentSpecificKeys → 为 codebuddy 加 agent.pilot.aux.* / agent.pilot.parent.session.id

// 方案 B：前缀配置
spanAttributePassthroughPrefixes: ['agent.pilot.aux.']
```

**不解决这个，补采的 aux 数据在平台上无法识别为「辅助请求」，也无法关联主会话。**
