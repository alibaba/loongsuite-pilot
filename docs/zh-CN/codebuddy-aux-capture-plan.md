# CodeBuddy 辅助请求（aux）补采方案

> 目标：让链路统计的调用次数与 token 总量对齐供应商 / 本地代理口径。
> 现状：链路只统计会话内的 `chat` 调用，辅助请求（aux）全部缺失，实测缺口 0.4% 左右。

## 一、问题定性

CodeBuddy 除主对话外，还会发起多类**辅助模型调用**。它们：

- 使用**同一个模型**、**同样计费**
- **不写入** `~/.codebuddy/projects/*/*.jsonl`（会话文件）
- 因此现有采集器完全看不到

用户案例 `trace d630bd1d` 的差值可精确归因：

| 项目 | 调用次数 | total tokens |
|---|---|---|
| 链路统计 | 16 | 6,172,721 |
| 供应商统计 | 18 | 6,197,955 |
| **差值** | **2** | **25,234** |
| ├─ `auto_mode_classifier` | 1 | 23,948 |
| └─ `prompt_suggestion` | 1 | 1,286 |

本机实机验证（`--permission-mode auto`）已确认 `auto_mode_classifier` 会出现在日志中，字段与 `prompt_suggestion` 完全同构。

## 二、数据源

### 唯一可用来源：CLI 运行日志

```
~/.codebuddy/logs/<YYYY-MM-DD>/<workspace-slug>__<hash>.log
```

**目录规则**（Windows / macOS / Linux 一致）：

| 组成 | 含义 | 示例 |
|---|---|---|
| `<YYYY-MM-DD>` | 按天分目录 | `2026-12-09` |
| `<workspace-slug>` | 工作目录 slug（`\` `/` `:` → `-`） | `c-Users-XMGLB-WANGZHAN` |
| `<hash>` | 工作目录路径的哈希（同目录固定） | `36d405c230ec13f257a869f87cdf81d5` |

**一个日志文件 = 一个工作目录 = 多个 session**（实测 9 个 `conversation_id`）。

### 关键行格式

```
[2026/12/9 17:36:35.181] [Info] [pid=8784] [ModelProvider] [SseMonitor#01a25a29] qua.end: {...json...}
```

两类行：

- `qua.enqueue` — 请求发起
- `qua.end` — 请求结束（**含 token 用量，补采只取这一行**）

### `qua.end` 的字段（60+ 个，实测）

```json
{
  "conversation_id": "01a25a29-69fc-7c0d-b8f3-4aeaf97d74ea",
  "conversation_request_id": "01a25a2969fe7ff59876df6a5ca9e75b",
  "message_id": "01a25a296a0374fca4812ccf12cf40a2",
  "trace_id": "",
  "model": "custom-local:moma_deepseek-v4.1-flash",
  "agent_name": "unknown",
  "request_type": "auto_mode_classifier",
  "prompt_tokens": "7310",
  "completion_tokens": "40",
  "total_tokens": "7350",
  "finish_reason": "stop",
  "http_begin_status_code": "200",
  "http_end_status_code": "200",
  "model_error": "",
  "total_cost_ms": "1893",
  "ttft_ms": "1887",
  "think_total_tokens": "1",
  "text_total_tokens": "0"
}
```

**注意：所有数值字段都是字符串**，解析后需转 int。

### `request_type` 全量枚举（从 CLI dist 提取）

| 值 | 说明 | 是否计费 |
|---|---|---|
| `conversation` | 主对话（会话文件已采） | ✅ |
| `conversation:compact` | 上下文压缩 | ✅ |
| `summary` | 会话摘要 | ✅ |
| `conversation_topic` | 自动生成对话标题 | ✅ |
| `prompt_suggestion` | 生成后续提示建议 | ✅ |
| `auto_mode_classifier` | auto 权限模式审批 | ✅ |
| `memory_extraction` / `memory_selection` | 记忆抽取/选择 | ✅ |
| `security_reviewer` / `content_security_reviewer` | 安全审查 | ✅ |
| `context_compact` / `context_summary_pre_message` / `context_summary_max_token` | 上下文压缩变体 | ✅ |
| `webfetch` / `insights` / `prompt_hook` / `agent_instructions` | 其他 | ✅ |
| `automation` / `side_question` / `view_image` / `person_agent` | 其他 | ✅ |
| `enhance_prompt` / `voice_polish` / `handoff_summary` / `pulse` | 其他 | ✅ |

**结论：除 `conversation`（已采）外，其余全部是未采集的缺口。**

## 三、会话关联

| aux 类型 | `conversation_id` | 关联方式 |
|---|---|---|
| `prompt_suggestion` | **等于主 chat 的 id** | ✅ 直接关联 |
| `auto_mode_classifier` | **独立 id** | ⚠️ 需按时间窗口 + 同 `pid` 推断 |
| `conversation_topic` | **独立 id** | ⚠️ 同上 |
| `summary` | 独立 id | ⚠️ 同上 |

**已验证**：主 chat 的 `conversation_id` 与 `~/.codebuddy/projects/*/<sessionId>.jsonl` 的**文件名完全一致**，可直接挂到对应 session。

对独立 id 的 aux，建议**不强行关联**，而是：

- 保留原始 `conversation_id` 作为属性
- 额外记录 `workspace`（从文件名解析）和 `time`，供平台侧按时间窗口归并

## 四、采集方案设计

### 4.1 复用现有能力

采集器已有成熟的文件采集管道，**不需要新写 tail 逻辑**：

| 组件 | 路径 | 可复用点 |
|---|---|---|
| `FileTailer` | `src/pipeline/input/file/file-tailer.ts` | offset checkpoint、inode 变更检测、truncate 处理 |
| `file-identity` | `src/utils/file-identity.ts` | dev/inode/birthtime 签名，识别日志轮转 |
| `StateStore` | `src/checkpoints/` | 持久化 offset |

`FileTailer` 已处理三种轮转场景：
- inode 变更（rename rotation）
- 文件截断（copytruncate rotation）
- inode 复用（signature mismatch 时丢弃 checkpoint）

### 4.2 新增 Input

建议新增 `CodeBuddyAuxLogInput`（与 `CodeBuddyRolloutInput` 并列）：

```
src/inputs/codebuddy/codebuddy-aux-log-input.ts
```

**职责**：

1. 扫描 `~/.codebuddy/logs/<date>/*.log`（**含历史日期**，首启回溯 N 天）
2. 用 `FileTailer` 增量读取，维护 per-file offset
3. 逐行匹配 `qua.end:`，解析 JSON
4. **过滤**：`request_type !== 'conversation'`（`conversation` 已由 rollout 采集，避免重复）
5. 归一化为 `AgentActivityEntry`
6. 去重键：`message_id`（已验证 enqueue/end 一致，全局唯一）

### 4.3 归一化映射

| 日志字段 | AgentActivityEntry | 说明 |
|---|---|---|
| `message_id` | `event.id` | 去重键 |
| `conversation_id` | `gen_ai.session.id` | 主会话可直接关联 |
| `conversation_request_id` | `gen_ai.turn.id` | 辅助请求自成 turn |
| `request_type` | `gen_ai.operation.name` | 区分用途 |
| `model` | `gen_ai.request.model` | |
| `prompt_tokens` | `gen_ai.usage.input_tokens` | 需 `int()` |
| `completion_tokens` | `gen_ai.usage.output_tokens` | 需 `int()` |
| `total_tokens` | `gen_ai.usage.total_tokens` | 需 `int()` |
| `total_cost_ms` | `gen_ai.request.duration_ms` | |
| `finish_reason` | `gen_ai.response.finish_reasons` | |
| `http_end_status_code` | `http.response.status_code` | |
| `agent_name` | `gen_ai.agent.name` | |
| — | `gen_ai.agent.type` = `codebuddy` | 固定 |
| — | `event.name` = `llm.response` | 单条事件即可（已有 token，无需 request/response 配对） |

**新增属性**（便于平台区分与过滤）：

```
agent.pilot.aux.request.type = "auto_mode_classifier"   // 原始 request_type
agent.pilot.aux.source       = "cli-log"                // 数据来源标记
agent.pilot.aux.workspace    = "c-Users-XMGLB-WANGZHAN" // 从文件名解析
agent.pilot.aux.log.file     = "XMGLB-...__36d4....log" // 溯源
```

### 4.4 trace 归属（遵守既定三原则）

用户已确立的硬性原则：

1. 每次对话 = 一条全新 trace
2. 子代理独立 trace
3. 不丢输入输出 / token / 工具调用

**aux 请求的处理**：

- **每个 aux 请求独立一条 trace**：`stableHex(\`${conversation_id}:${message_id}:trace\`, 32)`
- 不并入主会话 trace（否则违反「一次对话一条 trace」）
- 通过属性记录与主会话的关联：

```
agent.pilot.parent.session.id = <conversation_id>
agent.pilot.aux.request.type  = <request_type>
```

**这样主会话 trace 保持纯净，aux 可单独统计，也可按属性归并。**

### 4.5 输出形态与内容限制

建议 aux 请求输出**单条 `llm.response` 事件**（不是 request+response 两条）：

- 日志的 `qua.end` 是**请求完成后的汇总**，token 已确定
- 没有输入输出消息内容（日志里只有长度/字符数，无正文）
- 因此**无法还原 `gen_ai.input.messages` / `gen_ai.output.messages`**

**必须向用户说明**：aux 只能补 **token 与调用次数**，**补不了输入输出正文**。

实测确认（查该 `message_id` 的全部 11 条日志行）：只有 `qua.enqueue` / `qua.end` / `Sending request`（含 URL）等元信息，**没有任何请求体或响应正文**（`body` / `payload` / `messages` 关键字命中数为 0）。

日志里能拿到的内容信息只有**长度统计**：

```
text_content_bytes / text_content_chars / text_total_tokens
think_content_bytes / think_content_chars / think_total_tokens
```

是**长度**，不是内容。

### 4.6 采集时机与延迟

实测 `qua.enqueue` → `qua.end` 的间隔（26 个样本）：

| 指标 | 值 |
|---|---|
| 最短 | 1.29 s |
| 最长 | 18.49 s |
| 平均 | 6.87 s |

**含义**：`qua.end` 在请求**完成后**才写入。因此：

- **不能**在 `enqueue` 时就采集（token 未知）
- 采集轮询间隔建议 **≥ 15 s**（覆盖最长 18.5 s 的延迟，避免频繁空转）
- 与现有 rollout 采集的 `LAST_TURN_QUIET_MS` 逻辑可以共用同一个调度周期

## 五、风险与限制

| 风险 | 说明 | 缓解 |
|---|---|---|
| **日志轮转/删除** | 按天分目录，会滚动清理（本机最早保留 11-19） | 首启回溯 + 持续 tail；接受历史丢失 |
| **格式变更** | 文本日志，CLI 升级可能改格式 | 解析失败 fail-open，不阻塞主流程；加版本探测 |
| **关联不准** | `auto_mode_classifier` 用独立 conversation_id | 保留原始 id + 时间 + workspace，交由平台归并 |
| **无正文** | 日志只有长度统计 | 明确告知只能补 token |
| **重复采集** | `conversation` 已由 rollout 采 | 严格过滤 `request_type === 'conversation'` |
| **多进程并发写** | 同一日志文件可能有多个 pid 写入 | `message_id` 去重兜底 |
| **Windows 路径** | 日志路径含 slug，需正确处理分隔符 | 用 `path.join(homedir(), '.codebuddy', 'logs')` |

## 六、工作量评估

| 阶段 | 内容 | 规模 |
|---|---|---|
| 1. 解析器 | `qua.end` 行解析 + 字段归一化 | ~200 行 + 单测 |
| 2. Input 接入 | 复用 FileTailer，注册到 InputManager | ~150 行 |
| 3. 归一化 | Entry 构造 + aux 属性 | ~100 行 |
| 4. 去重 | `message_id` 集合（StateStore 持久化） | ~50 行 |
| 5. 测试 | 单测 + 用真实日志的集成测试 | ~300 行 |
| 6. 文档 | 配置说明、口径说明 | — |

**总计约 800 行**（含测试）。

## 七、待决策

1. **采集范围**：只采 `auto_mode_classifier` + `prompt_suggestion`，还是**全部非 `conversation` 类型**？
   - 建议：全部采（口径完整），用 `request_type` 属性区分，平台侧可过滤

2. **历史回溯**：首启回溯多少天？
   - 建议：7 天（覆盖常见排查窗口，避免一次读太多）

3. **aux 是否算「对话」**：会影响 token 总量统计口径
   - 建议：**单独标记**，平台可按需包含/排除

4. **是否等 CLI 官方支持**：如果 CLI 后续把 aux 写入会话文件，这套补采就多余了
   - 建议：先做，因为目前没有时间表

## 八、验证方式

用本机已确认的样本：

- `auto_mode_classifier`: `message_id = 01a25a296a0374fca4812ccf12cf40a2`，total = 7,350
- `prompt_suggestion`: total = 785
- 主 chat: total = 28,541 / 32,210

跑通后核对：采集输出的 aux token 之和，应与日志 `qua.end` 汇总一致。
