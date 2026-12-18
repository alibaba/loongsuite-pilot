# Claude Code 采集排查

先确认是哪一段没有数据。Claude Code 写入原生 transcript，Pilot Hook 登记轮次，
collector 增量解析并生成事件，OTLP 出口转换为 Span。以下命令只检查本机文件，
默认数据根目录是 `~/.loongsuite-pilot`。排查时避免打印原始提示词、工具内容和凭据。

## 1. 检查 Hook 注册和脚本

```bash
data="${LOONGSUITE_PILOT_DATA_DIR:-$HOME/.loongsuite-pilot}"
node -e '
  const settings = require(process.argv[1])
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    const count = groups.flatMap(group => group.hooks || [])
      .filter(h => h.command?.includes("claude-code-loongsuite-pilot-hook")).length
    if (count) console.log(event, count)
  }
' "$HOME/.claude/settings.json"
ls -l "$data/hooks/claude-code-loongsuite-pilot-hook.sh" "$data/hooks/claude-code-hook-processor.mjs"
```

Windows 检查同名 PowerShell 脚本。在实际启动 Claude 的用户和配置目录下核对注册。
每个事件应只有一条 Pilot 命令，其他工具的 Hook 可以共存。

| 事件 | 用途 |
|---|---|
| `UserPromptSubmit` | 登记活动轮次和 transcript 路径 |
| `PreToolUse` | 为 Bash 传播已启用的上游上下文 |
| `Stop`、`StopFailure`、`Interrupt` | 完成、失败或中断时收尾 |
| `SubagentStart`、`SubagentStop` | 辅助确认子任务身份和完成状态 |

若未注册，先检查 Pilot 的 Claude Code 准入、启用状态和部署日志。
旧版 `otel-claude-hook` 不再负责这些事件。带 `cursor_version` 的调用会跳过 Claude
采集，以免与 Cursor 重复。原生 AOT 构建可能静默忽略 `BUN_OPTIONS`，无需添加
shell 包装或修改用户别名。升级后打开新终端以卸载当前 shell 内留存的旧函数。

## 2. 检查活动轮次和事件

在包含多次工具调用的任务执行期间检查文件时间和行数。

```bash
ls -lt "$data/state/claude-code/pending-stops" "$data/state/claude-code/sessions"
wc -l "$data"/logs/claude-code/claude-code-*.jsonl
ls -lt "$data/logs/claude-code/errors"
```

- `.active` 表示正在跟踪的轮次。Hook 的 `prompt_id` 需要和 transcript 的 `promptId` 一致。
  确认 collector 对该绝对路径可读，容器和宿主机需要看到相同的文件内容。
- 默认每 10 秒检查一次。未换行的 JSON、没有完成证据的模型块、缺少结果的工具
  会等待后续记录。短任务可能在第一次检查前已结束。按仓库限制采集、缺少轮次 ID、
  仍有旧请求拦截数据时走整轮路径。Skill 加载和超过驻留预算的轮次可能等到收尾。
- 子任务有独立的活动通知。确认父工具结果有 agent ID，或有匹配工具调用 ID 的原生
  sidecar 和 SubagentStart。子文件的 agentId、sessionId 和 isSidechain 必须匹配。
  异步受理不会生成结果审计。用 invocation ID 查找实际交付通知所在的轮次。
- 待处理的 `.json` 是终止通知。最终回复迟到时最多等待 60 秒，然后记录
  `drain_stop / transcript_incomplete`。检查错误日志中的 stage 和 error.type。
  不要删除会话检查点或队列文件，删除可能导致重复上报或丢失未完成的步骤。
- `api-request` 和 `api-request-shape` 可补充请求起点和系统提示词。
  内容采集关闭、原生记录缺失或无法关联时，对应字段可能为空。
  精确 TTFT 和物理重试明细需要额外证据，不能据此判断 Hook 失效。

## 3. 区分本地处理和远端可见性

```bash
ls -lt "$data/logs/input-state.json" "$data/logs/codex-pending-turns"
ls -lt "$data/logs/output" "$data/logs/otlp-debug" "$data/logs/otlp-failed"
```

以上目录按输出配置和实际数据创建。JSONL 输出、OTLP 调试落盘都可以单独关闭。
`codex-pending-turns` 是多个 Agent 共用的 Trace 暂存目录。若原始日志持续增长但
输入位置不动，检查 collector 日志、磁盘容量、暂存配额和出口错误。不要手动清空暂存。

执行期间按 Trace ID 查询 LLM、TOOL、STEP。并行工具全部完成后才会出现 STEP，
AGENT 和 ENTRY 在终止时出现。只按根 Span 查询可能漏掉执行中的任务。最终核对
每个 Span ID 只出现一次、父子节点齐全以及模型和工具调用次数。后端索引存在延迟，
本地落盘成功不能证明后端已收到。
