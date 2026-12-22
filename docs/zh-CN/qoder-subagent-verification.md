# Qoder 子 Agent 采集

Qoder CLI 与 Agent SDK 的原生 sidechain 使用独立 transcript，同时可能与主 Agent 共用 `sessionId`。Pilot 保留原生 session，通过 `agentId` 区分执行者，并为每个原生输入建立独立、可恢复的 turn；不会把子执行覆盖成父 turn，也不会为共享 session 的运行时伪造子 session。

## 应用边界

本次实现针对 Qoder CLI 原生 sidechain；复用相同运行时与 Hook/transcript 协议的 SDK 或桌面封装可以共用此路径。QoderCN 的专属子 Agent Hook 和上游上下文接线不在本次改动范围内；共用读取/转换组件不代表已经支持 QoderCN。Qoder Work 不在本次改动范围内。

委派登记仅在 `qoder` 来源且原生记录 `entrypoint=cli` 时启用，避免 IDE 或 CN 主会话仅因调用同名 Agent 工具便进入这套 CLI 适配。

Qoder IDE 使用独立子 `sessionId`，其 transcript 没有 CLI sidechain 的 `isDelegatedTask`、`parent_tool_use_id` 或初始用户输入。IDE 适配通过 SQLite 的 `chat_record` 父 session、父工具和 request ID 建立关联，保留子会话和按请求归属的用量；具体字段和正文来源见[输出事件 Schema](output-event-schema.md)。Qoder IDE 1.37.0 的前台并行子任务已通过本机 GUI 与 CMS 验证；后台、原生复用及嵌套尚未完成真实验收。QoderCN IDE 仍需独立适配与验证。

## 数据来源与关联

- `SubagentStart` / `SubagentStop` Hook 发布有界元数据，定位子 transcript；不读取消息正文，不启动额外重试进程。开始通知允许早于文件创建。
- 子文件来自原生 `agent_transcript_path`，或标准 `<session>/subagents/agent-<agent_id>.jsonl` 布局。父文件和子文件使用独立来源键、偏移和缓存。
- collector 从父 transcript 的 `Agent` / `Task` tool use 建立委派。子输入的 `isDelegatedTask`、`parent_tool_use_id` 和可用的 `parent_agent_id` 提供匹配证据；不按名称、文本相似度或时间邻近匹配。
- invocation 为父 session、父 Agent、父 turn 和 tool call ID 的确定性摘要；同一来源重放不改变 ID，新任务使用新 ID。关联状态只保存标识与上下文，不复制任务正文。
- 原生 `sessionId` 相同不代表 turn 相同。父子独立收口；父先完成或 collector 重启不结束仍运行的子 turn。
- 失败轮次由 `StopFailure` 通知，且可能没有任何 assistant 行。终态直接取自该 Hook 观测，不依赖模型回复。通知只描述触发它的那一轮：写入侧按作用域取 payload 声明的 request ID——仓库作用域读 `parent_request_set_id ?? request_set_id`，其余读 `request_set_id`，终态事件在缺失时回落 `parent_request_set_id`（子会话通知不回落，避免把父轮 ID 安到子上）。只有两侧都没有 request ID 的观测才回落字节水位（水位须落在该轮区间内，越过关闭行时中间字节必须只有控制行与终态元信息）。据此该轮标记 `gen_ai.response.finish_reasons=["error"]` 与 `error.type=qoder.turn_failed`，对应 ENTRY / AGENT Span 置为 ERROR；晚到或重放的邻居通知不能改动已完成或仍在运行的轮次，同一批次的其他轮次不受影响。通知在确认后会被回收，重放同一区间时失败事实改由原生 `progress` 行（`data.hookEvent=StopFailure`）携带，随 checkpoint 按轮保存，终态记录仍按失败导出。
- `StopFailure` 不是进程消失的唯一证据，多数崩溃根本不会触发它：被 kill、Ctrl-C 中断或模型请求未落地时，该轮只留下 prompt、可能还有半截输出，以及自身的收口行。判定「未完成」以原生回复是否收尾为准：该轮最后一条 assistant 没有携带任何终态 `stop_reason`（与 Hook 处理器提交轮次用的 `TERMINAL_STOP_REASONS` 同源：`end_turn`、`stop_sequence`、`refusal`、`max_tokens` 及归一化写法；实测中断轮以 `model=<synthetic>` 的「Model response interrupted」行收尾，部分输出不算完成），且该轮自己的终态观测能证明回复不会再来——`QueryEnd` 以 `reason=abort` 且 request ID 命中，或 `SessionEnd` 的观测点不早于该轮收口行（越过收口行时同样要求中间字节只有控制行）——终态标记 `gen_ai.response.finish_reasons=["cancelled"]`，不会静默导出成一条看不出结果的轮次；邻居轮次的 `SessionEnd` 早于收口行时无法证明该轮已经结束（回复可能还在路上），保持不标记。默认部署注册的结束事件为 `Stop`、`StopFailure`、`QueryEnd`、`SessionEnd`，`agents.d/qoder.json` 与 `HookManager.buildQoderCliHooks()` 由回归测试双向钉住；`UserPromptSubmit` 只留在 interceptor 通道，不注册到采集 Hook——一旦成为某来源的首个观测，采集器会把已收口前缀当作归属未证的历史停在那里等待只有桌面库能给出的归属证明，崩溃轮就此丢失。采集侧无法区分用户主动中断与异常终止，因此不打 `error.type`、对应 Span 也不置 ERROR：中断不是模型或工具通道故障，与 Codex（`turn_status: interrupted`）、WorkBuddy（`cancelled`）的既有口径一致。以终态 `stop_reason` 收尾的轮次不被终态观测改写（正常 `/exit` 仍是一轮成功）；进程被强杀且完全没有 Hook 观测时同样不标记。与上游的口径差异是有意为之：上游对「有收口行、最后一条 assistant 无终态 `stop_reason`」的轮次一律导出 `end_turn`，本改动仅在该轮自身齐备终态观测时改标 `cancelled`（实测该形态在本机 6524 条原生轮次中占 3 条），没有终态观测时仍与上游一致地按收口行导出。
- 首次轮询时，`UserPromptSubmit` 可能早于原生提问写入。回溯已关闭的区间时，即使开始和结束通知的请求 ID 相同，也要核对原生提问的 ID。明确不匹配时跳过旧区间，缺少 ID 时保留待核对的范围，后续新提问仍可采集。
- 活动轮次的游标保留请求 ID 和是否已读到 assistant 行。文件未增长时，旧轮次的终态通知不会触发正文重读。缺少这些信息的旧游标会在恢复时补齐。投向父文件的 `SubagentStop` 可使用 `parent_request_set_id`，投向子文件的通知只使用自身请求 ID。与当前请求 ID 明确冲突的 `SessionEnd` 不会取消该轮。
- 当 `last-prompt` 位于文件末尾或其后只有控制行，且缺少最终回复和可信的终态证据时，采集器会等到文件稳定，给迟到的 `StopFailure` 等通知或原生失败行留出时间。窗口到期后按 `last-prompt` 导出。没有关闭行时，归属本轮的 `Stop`（已有 assistant 行）或 `StopFailure` 也能让轮次在文件稳定后结束。单独的 `QueryEnd` 或 `SessionEnd` 通知只能标注已关闭轮次的结果。

已确认的结构为 `父 AGENT → 委派 TOOL → 子 AGENT → STEP → LLM/TOOL`。子虚拟 ENTRY 对转换透明；父工具使用预留的实际 Span ID，耗时到原生工具返回为止。子工作只汇总自己的模型用量。

启用上游关联时，在确认首次原生委派或发布完整 turn 时，通过与 InputManager 共用的 TraceLinker 确认上下文。读取首条 prompt 不会提前固定上下文；发布前探测不缓存 miss，允许关联文件晚到。确认委派后，其上下文以 `agent.qoder.trace_context_locked=true` 固定并随 checkpoint 恢复，后来的文件关联不再将已发出的父子工作拆到其他 Trace。子工作继承该上下文，不消耗主 session 的额外关联记录。

早发 invoke 与完整 turn 共用 requestSetId / 字节水位选择 Hook 上下文。同一原生 session 中排队的后续业务调用，不得覆盖先前委派的身份或自定义属性。Span ID 对重复/缺失的 step key 使用确定性出现序号，兼容同一步多次 LLM 与 response-only fallback；真实委派工具的预留 ID 保持不变。

## 日志语义

| 事实 | 输出 |
| --- | --- |
| 原生委派已发生，主 turn 仍在运行 | `gen_ai.agent.invoke`；不等待子结果或主 turn 结束 |
| Agent 工具返回“已启动” | 保留 `tool.result`，不生成成功的 Agent result |
| 同步 `agent-result` 明确交付结果，或明确派发失败 | `gen_ai.agent.result`，沿用原 invocation |
| 后台结果通过原生 task notification 交付 | result 归属实际接收它的父 turn，仍关联原 invocation |
| 旧子 Agent 被再次委派 | 保留 Agent/session 身份，新 turn 和新 invocation |
| 用户直接在旧子执行中输入独立任务 | 不继承此前的 incoming invocation |

后台通知必须同时具有原生 `isMeta` 和 `origin.kind=task-notification` 标识；普通用户文本中的 XML 标签不构成结果证据。通知会唤起独立的父模型轮次，不新建委派。重复通知不重复输出同一结果。

invoke 的任务使用标准 `gen_ai.input.messages`，result 的交付内容使用 `gen_ai.output.messages`。原始工具参数/结果继续保留在工具事件，统一经过工作区过滤和脱敏。`captureMessageContent=false` 对原生子代理链路同样生效：解析器输出与采集器自行装配的 invoke / 委派事件都会经过内容策略，关闭后不导出提示词、模型回复正文、工具参数与工具结果——本链路的内容策略递归剥掉 `gen_ai.*.messages*`、`gen_ai.tool.call.arguments`、`gen_ai.tool.call.result` 与原生 `content` / `input` 等正文字段，采集器也不为 Qoder 原生 transcript 生成推理正文。

模型边界优先读取本次响应的原生 usage；流式多条记录的 usage 不累加。缺少 usage 时沿用已有的精确 ID 补全路径。日志新增审计事件不会额外制造模型、工具、STEP 或 Token。

## 恢复与容量

使用现有 `qoderTranscripts` checkpoint 保存来源偏移、当前工作上下文和委派索引。重启后继续读取未结束 turn，已提交事件不重放；半行、临时读取失败和晚到子文件保留原状态。来源出现顺序不影响可靠关联。

未找到父工具时，按直接父 Agent 来源安排优先扫描，并在每轮最多 8 个优先来源、队列最多 128 项的预算内重试；历史目录的普通轮转继续推进。嵌套 Hook 的 `transcript_path` 可能仍是根会话路径，不代表直接父执行。优先使用原生 `parent_agent_id` 定位 sidechain；字段缺失时，只将同一原生 session 内、实际含对应 tool-call ID 的来源作为定位提示，真实关联仍由委派索引确认。

父来源自身等待上一级时，不算已完成直接父扫描。未定位直接父级的 60 秒降级，还需完成一次开始时间不早于 pending 的来源轮转及相关定位读取；重启会重新建立这些扫描证明。定位每轮至多读取一个来源，64 KiB 扫描配额计入现有共享字节预算，跨块行重建沿用 tailer 的软预算；游标最多 128 项、调用提示最多 4096 个 ID，每个 ID 至多保留两个不同来源以识别歧义。提示仅保存标识，游标沿用 tailer 的偏移和有界校验片段，不复制整段消息或任务正文。定位可以增量继续，不每轮重读未变化的待关联正文；达到定位容量会输出诊断。

到期仍无法确认父级时保留独立子执行，诊断 `subagent-parent-unavailable-independent` 携带本 collector 实例的累计 `fallbackCount`，不猜父级，也不在导出后重发 Span 伪装成补挂。委派索引最多保留 4096 项、最长 7 天；容量不足时先回收子执行已结束且结果已交付的关系，全部仍未完成时报告 `subagent-link-capacity`。扫描、单 turn 和正文缓存继续使用原 tailer 的容量限制。

输入与各输出保留现有的接收、重试与 checkpoint 契约。此改动不承诺跨输出端到端恰好一次，也不自动修复历史数据。

## 验证入口与范围

```bash
npm run typecheck
npm test -- tests/integration/qoder-subagent-lifecycle.test.ts tests/unit/inputs/qoder-subagent-boundaries.test.mjs tests/unit/flushers/qoder-turn-converter.test.ts
npm run build
```

CLI 形态的合成输入覆盖 Qoder Input 的并行、复用、嵌套、后台通知、重启、上游上下文、脱敏、缺失父级和最终 Span 挂载。原生协议依据 Qoder CLI 1.1.81；实际 CLI/SDK 安装态、CMS 回读、版本与测试窗口由对应候选验收报告绑定。GUI、Windows 与其他版本的真实交互不能由这些合成测试替代，尤其不能将这些用例当作 IDE 独立子会话适配的证明。

来源：[Qoder Hook](https://docs.qoder.com/cli/hooks)、[Qoder SDK 类型](https://docs.qoder.com/cli/sdk/references-typescript)、[统一子 Agent 模型](subagent-data-model.md)。
