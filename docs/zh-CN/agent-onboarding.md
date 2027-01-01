# 新 Agent 接入

[English](../agent-onboarding.md) | 简体中文

当你希望 LoongSuite Pilot 采集新的 AI Coding Agent 数据时，使用本文作为接入指南。目标是让新集成在用户视角下和已有 Agent 一样：可自动检测、可配置，并通过同一套事件 Schema 和输出后端导出。

## 选择集成方式

优先选择目标 Agent 支持的最轻量集成方式。

| 集成方式 | 适用场景 |
|----------|----------|
| Hook | Agent 可以在生命周期、Prompt、响应或工具事件上执行命令。 |
| 插件注入 | Agent 可以从配置文件加载本地插件。 |
| 原生目录插件 | Agent 会扫描包含清单和可执行模块的插件目录。 |
| 本地日志或 session 轮询 | Agent 已经写入结构化本地文件。 |
| SQLite 轮询 | Agent 将活动存储在本地 SQLite 数据库。 |
| CLI 或 API 轮询 | Agent 暴露本地命令或 API 可读取活动数据。 |

如果 Hook 或插件可以输出结构化事件，优先使用它们。这通常更容易归一化，也更容易覆盖工具调用和 token 用量。

千问办公身份隔离模式下的用户级 Hook 限制与只读原生兜底，见[千问办公兼容说明](qwen-work-cn-compatibility.md)。

## 注册基于 PI 高层 SDK 的自研 Agent

使用 `@earendil-works/pi-coding-agent` 高层 SDK 构建的自研 Agent 不需要新增
Pilot Hook 或在应用代码中引入 Pilot。先确保应用通过
`createAgentSession({ agentDir })` 使用标准 `DefaultResourceLoader`（或等价地继续加载
`agentDir/settings.json` 中的 `extensions`），然后执行一次注册：

```bash
loongsuite-pilot agent register pi-sdk \
  --id acme-code \
  --name "Acme Code Agent" \
  --agent-dir ~/.acme/pi-agent \
  --detect-path ~/.acme \
  --detect-command acme-code
```

`--detect-path` 和 `--detect-command` 都可重复提供，但至少需要一个。注册命令会：

- 在 Pilot 数据目录生成只携带该 Agent 身份的 PI extension 包装器；
- 将包装器注入指定 `agentDir/settings.json` 的 `extensions`；
- 在 `agents.d.local` 持久化定义，供启动检测、watchdog、升级和卸载使用；
- 由服务 CLI 在 collector 已运行时自动重启 collector。

如果自研 Agent 已经创建了 `AgentSession`，注册后需要重启 Agent，或调用
`session.reload()` 重新加载 extensions。日常启动和使用 Agent 的方式不变。

`agentDir` 必须是该自研 Agent 独享的目录：不能使用内置 PI CLI 的
`PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`），不同自研 Agent 之间也不能共用。PI 会加载目录中配置的全部
extensions；共用目录会导致重复采集以及 Agent 身份串标。该约束不改变自研
Agent 原有的启动命令和 SDK 调用方式。

管理命令：

```bash
loongsuite-pilot agent list
loongsuite-pilot agent doctor acme-code
loongsuite-pilot agent unregister acme-code
```

注册身份会输出为自研 Agent 自己的 `gen_ai.agent.type/id/name`，同时输出
`gen_ai.agent.system=pi` 和 `gen_ai.framework=pi-coding-agent`；由于二者使用相同的
高层 SDK，该值与内置 Pi Agent 保持一致。直接使用 `pi-agent-core`、内存
settings 或不会加载 PI extensions 的自定义 ResourceLoader 不在该注册能力的覆盖范围内。

## 必要组成

一个新的 Agent 集成通常需要：

1. `agents.d/<agent-id>.json` 中的 Agent 定义。
2. 产生活动记录的 Hook、插件或轮询数据源。
3. 将源记录转换为 `AgentActivityEntry` 的 Input 实现。
4. 新 Agent 对应的 `ClientType` 值。
5. 如果不是完全通用的输入，还需要在 collector 启动路径中注册。
6. 测试或 fixture，证明规范化输出符合 [输出事件 Schema](output-event-schema.md)。

## Agent 定义

如需支持按 Git 仓库采集，先确保适配器在写入内容或上传附件前能确认会话唯一归属的仓库，再在内置定义中声明 `"repositoryScope": { "source": "checkout" }`。如果事件使用了其他 Agent ID，在 `variants` 中列出。`bound-project` 仅用于千问办公的原生项目绑定。运行 `node scripts/generate-repository-sources.mjs` 并提交生成的 Hook 模块。测试需覆盖多根冲突、归属缺失和备用输入。本地定义不能自行新增可信来源。

Agent 定义描述 Pilot 如何检测和部署集成。内置定义从 `agents.d/*.json` 加载；运行时本地定义可以从 `~/.loongsuite-pilot/agents.d.local/` 覆盖内置定义。

Hook 示例：

```json
{
  "id": "my-agent",
  "displayName": "My Agent",
  "deployMode": "hook",
  "detection": {
    "paths": ["~/.my-agent"],
    "commands": ["my-agent"]
  },
  "hook": {
    "settingsPath": "~/.my-agent/settings.json",
    "events": ["Stop", "PreToolUse", "PostToolUse"],
    "hookCommand": "$PILOT_DATA/hooks/my-agent-loongsuite-pilot-hook.sh",
    "format": "nested",
    "matcher": "*"
  },
  "input": {
    "type": "hook-jsonl",
    "logDir": "$PILOT_DATA/logs/my-agent"
  }
}
```

插件注入示例：

```json
{
  "id": "my-agent",
  "displayName": "My Agent",
  "deployMode": "plugin-inject",
  "detection": {
    "paths": ["~/.config/my-agent"],
    "commands": ["my-agent"]
  },
  "pluginInject": {
    "configPaths": [
      "~/.config/my-agent/config.json"
    ],
    "pluginSpec": "file://$PILOT_DATA/plugins/my-agent/plugin.mjs",
    "pluginId": "loongsuite-pilot-my-agent"
  },
  "input": {
    "type": "hook-jsonl",
    "logDir": "$PILOT_DATA/logs/my-agent"
  }
}
```

关键字段：

| 字段 | 作用 |
|------|------|
| `id` | 稳定 Agent ID，用于配置、输出和准入控制。 |
| `displayName` | 用户可读 Agent 名称。 |
| `deployMode` | `hook`、`plugin-inject`、`directory-plugin`、`plugin-probe`，或内置 DSH 专用的 `dsh-yaml-patch`。 |
| `detection.paths` | 可用于判断 Agent 是否安装的本地路径。 |
| `detection.commands` | 可用于判断 Agent 是否安装的命令。 |
| `hook` | Hook settings 路径、事件、命令和格式。Hook 模式必填。 |
| `pluginInject` | 配置路径和插件 spec。插件注入模式必填。 |
| `directoryPlugin` | Pilot 管理的源目录和目标目录。原生目录插件模式必填。 |
| `dshYamlPatch` | DSH 插件源、entry ID 和属主 marker；仅内置 `dsh-yaml-patch` 模式必填。 |
| `input` | collector input 使用的数据源类型和位置。 |

`pluginInject.configKey` 可指定默认 `plugin` / `plugins` 之外的数组字段，
例如 Pi Coding Agent 使用 `extensions`。目标 Agent 支持空设置文件时，可设置
`pluginInject.createIfMissing`，在配置不存在时自动创建第一个候选 JSON 文件。

字符串字段可以使用 `$PILOT_DIR`、`$PILOT_DATA`、`$HERMES_HOME` /
`$HERMES_CLI`、`$PI_CODING_AGENT_DIR`、`$GROK_HOME`、`$DSH_HOME`。未设置或空白的
Agent home 变量会展开为文档中的默认值（`~/.hermes`、`~/.pi/agent`、`~/.grok`、
`~/.dsh`）。`GROK_WORKSPACE_DIR`、`DSH_WORKSPACE_DIR` 这类工作区变量不是 Agent
home，不会被替换。

> 新增 `plugin-inject` 类型 agent 时，请同时在卸载脚本（`deploy/installer-opensource.sh` / `.ps1`）中登记，确保卸载时移除其注入的 spec。此外 plugin-inject agent 在运行时会由 hook watchdog 自愈：若配置被其它工具覆盖，会自动重新注入 spec。

## 尽早输出规范化记录

对于单写者 Hook 和插件集成，可以让 Hook 或插件将 newline-delimited JSON 写入：

```text
~/.loongsuite-pilot/logs/<agent-id>/<agent-id>-YYYY-MM-DD.jsonl
```

不要让多个 Agent 进程直接追加同一个 JSONL 文件。跨进程 append 并不能充分保证
一条记录不会被拆分或交错。此时应使用[可靠的混合采集](#可靠的混合采集)中描述的
逐事件 spool，或者使用已经明确证明具备进程间安全性的 writer。

尽可能使用 canonical dotted fields：

```json
{
  "time_unix_nano": "1778586618041000000",
  "observed_time_unix_nano": "1778586618041000000",
  "event.id": "event-uuid",
  "event.name": "tool.result",
  "user.id": "user-id",
  "gen_ai.session.id": "session-id",
  "gen_ai.agent.type": "my-agent",
  "gen_ai.provider.name": "openai",
  "gen_ai.tool.name": "bash",
  "gen_ai.tool.call.id": "call-id",
  "gen_ai.tool.call.duration": 423
}
```

Source-specific 字段建议放在 `agent.<agent-id>.*` 下，避免污染公共稳定字段。
这些字段可供归一化和上下文增强内部使用，但默认不会输出到 SLS 和本地 JSONL。

## 实现 Input

根据数据源选择已有输入风格：

| 数据源 | 推荐 Input 风格 |
|--------|-----------------|
| Hook 或插件 JSONL | 继承 `BaseHookInput`；如果源记录已使用 canonical dotted fields，可复用 `transformHookRecord`。 |
| 本地 session 文件 | 继承 `BaseSessionInput`。 |
| SQLite 数据库 | 继承 `BaseSqliteInput`。 |
| IDE history snapshot | 继承 `BaseIdeInput`。 |
| CLI telemetry 文件 | 继承 `BaseCliForwarder`。 |
| 本地 CLI/API | 直接继承 `BaseInput`。 |

Input 应该：

- 只增量读取新记录。
- 在重启后保留 checkpoint。
- 发出 `AgentActivityEntry`。
- 除非策略允许，否则避免导出原始敏感内容。
- 可获取时附加稳定的 session、turn、tool call 和 error 标识。

### 控制轮询和匹配开销

接入时分别测量空闲、长历史只追加一条记录、积压跨页和失败恢复。记录每轮打开的文件数、查询次数、读取字节和检查点更新次数，同时核对事件是否丢失或重复。

- 先用 Hook、文件元数据和游标定位增量。对 SQLite 用 `EXPLAIN QUERY PLAN` 确认范围查询能命中宿主已有的索引。保留分页上限，不能在宿主库建索引。
- 只有确认读完才能跳过空闲轮询。可复用 `SqliteIdlePoll`，同时检查主库和 WAL，并定期复查。关联库变更、Hook 到达、等待期结束或重试到期时仍要处理。未读完的页、读失败和未确认的交付不能视为空闲。
- 批内按原生 ID 建立有界的 `Map` 或 `Set`。例如把 P 个消息片段一次分组，再按 M 个消息 ID 查找，平均工作量从 O(M × P) 降到 O(M + P)，额外空间为 O(P)。保留源顺序和一对多关系，遇到歧义时不能直接取第一项。

## 可靠的混合采集

当一个集成同时使用 transcript（或数据库）和生命周期 Hook 时，面对的是两类不同
性质的证据：

- transcript 是消息、模型输出、原生 ID、token 用量和源时间戳的主要语义来源；
- Hook 是对生命周期边界的一次观察，可用于唤醒 collector、封口稳定的 transcript
  区间，以及修补缺失的结构信息，但不能覆盖更强的 transcript 证据。

必须在代码和测试中明确这个优先级。只有当 Hook 与同一个语义边界能够唯一匹配时，
其时间戳才能补充 transcript 缺失的时间；工具名和 call ID 也遵循同一规则。不能从
`completed` 之类通用 Agent 状态推断模型 finish reason；源端提供模型原生 reason
时使用原生值，否则只能使用经过验证的生命周期边界，例如稳定的 `Stop` 事件。

### LLM 与 Tool 的时间边界

千问办公 2.1.0（26111907）的 transcript 写入依赖已注册的 Hook 事件。
Pilot 同时安装 `UserPromptSubmit` 和 `Stop`。`UserPromptSubmit` 只返回 `{}`，
让客户端写入用户消息，并将完整轮次留给 `Stop` 采集。默认安装、运行时补装和
HookWatchdog 都需要包含这两个事件，以便在仅安装 Pilot 的环境中采集新会话。

`time_unix_nano` 表示语义事件发生时间，不是 Pilot 读取文件的时间；后者应写入
`observed_time_unix_nano`。

LLM span 应遵循：

- 起点是相应的 `llm.request` 边界：首个 step 使用 prompt 提交时间；后续 step
  使用 tool result 使下一次模型输入就绪的时间。
- 终点是配对的 `llm.response` 边界：能够证明该 step 已产生模型输出的最早原生
  时间，包括 reasoning、文本或 tool-call intent。
- transcript 中存在 response 时间时，它优先于更早或更晚观察到的 `Stop` Hook；
  只有 transcript 缺失 response 时间时，才可将 Hook 作为有明确说明的兜底。
- request/response 必须按稳定的 session/turn/step ID 配对，不能仅凭相邻顺序看似
  合理就关联无关记录。

TOOL span 应遵循：

- 起点使用匹配的 `tool.call`/`PreToolUse` 时间，终点使用匹配的
  `tool.result`/`PostToolUse` 时间。
- 使用稳定的 tool-call ID 关联。并行工具调用时，按位置匹配不安全。只有恰好存在
  唯一匹配时，Hook identity 才能修补 transcript 缺失的 identity。
- 仅当两个边界都存在且差值为正时，才将 `结果时间 - 调用时间`（毫秒）写入
  `gen_ai.tool.call.duration`；否则省略 duration。
- 如果无法确定必需的工具名、调用 identity 或事件时间，应省略受影响的 tool
  event，不能输出 `unknown`、零值或猜测值。

验收测试必须把规范化事件转换为 span，并断言 LLM 和 TOOL 的准确起止时间，不能只
检查事件或属性存在。转换器测试应使用接近真实的 Unix epoch；过早的合成时间可能
触发遥测库的时间钳制，掩盖真正的配对问题。

### 临时异常下的 Checkpoint

必须区分“本轮没有观察到数据源”和“数据源已经删除”：

- 每轮采集从上一次已提交 offset 和文件元数据的副本开始。目录扫描、`stat` 或读取
  失败时保留原状态。
- 扫描结果必须携带明确的 complete 状态。未完成扫描返回空列表，不构成删除证据。
- 只有完整枚举成功且路径明确为 not-found 时才能删除文件 checkpoint。权限错误、
  临时卸载、rename 窗口及其他 I/O 错误都必须保留 checkpoint。
- 重置 offset 前使用文件 identity 和 size 判断文件替换或截断；不得越过不完整的
  JSONL 记录推进 offset。
- producer 分块写入一个 turn 时，必须等待稳定的语义边界（例如 `Stop` 后再次观察
  到相同文件快照）再解析并推进 offset。
- 首次发现数据源时，必须明确决定并测试是 baseline 已有历史还是执行回放，不能让
  默认 offset 偶然决定行为。

Pilot 的通用 Input 生命周期在 `BaseInput` 将 batch 发到 `InputManager` 队列后即
认为已接收，随后持久化输入状态，不等待 flusher ack。除非整体交付契约要求，否则
不要为单个集成增加私有 pending-batch 协议或本地 outbox。常规取舍允许进程崩溃
窗口内出现少量重复或丢失，以保持各 Input 的 checkpoint 语义一致。

恢复测试至少覆盖：重启、末尾半条记录、目录临时不可用后恢复、文件截断或替换、以及
确认删除。目录临时不可用的测试必须证明旧 checkpoint 和尚未消费的 Hook 证据都被
保留。

### 多进程 Hook 事件 Spool

Hook 可能在多个 Agent 进程中并发运行时，应将结构化 Hook 证据保存为临时的
per-session spool：

1. 要求稳定的 session ID 和 transcript path。使用“清洗后的可读文本 + hash”生成
   安全的 session 目录名，绝不能把原始 ID 直接当路径。
2. 每个 event 写一个不可变文件，文件名必须具有足够熵，避免跨进程碰撞。
3. 在同一目录中以独占方式创建临时文件，写入一个完整 JSON 对象后原子 rename 到
   正式扩展名。collector 只读取已发布文件，因此不会看到半写记录。
4. Hook 必须 fail-open：日志失败不能改变或阻塞 Agent 行为；平台支持时限制目录和
   文件权限。
5. 按 canonical transcript path 和 session ID 限定匹配范围。Hook 只补充
   transcript，并且只消费能够唯一匹配的结构证据。
6. 只删除已经关联到已保存来源代次的具体 event 版本。单靠字节水位不能确认同水位
   新 prompt 或原地重写后较小水位的新通知已消费。只有完整扫描确认
   transcript 已删除后，才删除 session spool。废弃临时文件必须等待 grace period
   后清理，避免与仍存活的 writer 竞争。

此 spool 与 transcript 生命周期一致，不是长期 audit log，因此不需要按容量轮转。
它通过及时消费已 checkpoint 的 event、以及删除 transcript 已消失的 session 来
保持有界。

可运行的实现参考见 `assets/hooks/workbuddy-hook-event-writer.mjs`、
`src/inputs/workbuddy/workbuddy-input.ts`，以及
`tests/unit/hooks/workbuddy-hook-event-writer.test.ts` 和
`tests/unit/inputs/workbuddy-input.test.ts`。

### Qoder / QoderCN 的 transcript 所有权

两版共用 `BaseQoderTraceInput`。同机安装时分别创建 `qoder-trace` 和 `qoder-cn-trace`，
独立发现、启停和保存进度。新功能应优先放在共享采集流程中，按版本选择日志目录、
拦截文件和 SQLite 数据源。请勿通过命中的数据库路径推断 CN 的 Agent 类型。
使用 `serviceNamePrefix` 时，国际版 CLI 和中国版分别追加 `-qoder-cli` 和 `-qoder-cn`。
显式指定全局 `serviceName` 时，两版使用同一个固定名称。

两者共用轻量 Hook 和 collector 内的增量读取器，参考 Codex 的生命周期通知与
后台解析模式。Hook 只发布 session、路径、文件大小和调用时的身份/属性快照，
不读取 transcript 正文、不查询 CLI 登录状态，也不派生重试 worker。原有同步
Interceptor 规则判定是另一条路径。

Qoder CLI 因 `max_tokens` 截断回复后可能自动续跑。采集器先保留这次回复后的
`last-prompt`，等下一条消息确认。只有同一会话中带 `isMeta` 的超限续跑指令，
且 `parentUuid` 指向这次回复的 `uuid`，才沿用原轮次。续跑指令属于下一次模型
请求，原始提问保持不变。等待期间可跨扫描或重启恢复。遇到新提问、其他消息，
或文件到达稳定末尾且默认 5 秒等待期已过，采集器会结束原轮次。已提交的轮次不会重开。

桌面版还从 `main.sqlite` 分页读取用户消息元数据，每页 32 行，每轮另重试最多 16 条。
首次定位按原生文件顺序匹配 App 轮次 ID 和 Stop 请求 ID。如果更早的请求仍在后续页或重试队列中，
先等该请求的通知。读库失败时，已保存的重试记录也能保护尚未建立文件游标的会话，
避免较晚的 Stop 跳过前面的轮次。重启后继续等待，其他会话仍可前进。
增量读取只在对应请求处暂停，游标实际推进时才计入已接收行数和字节数。

同一文件版本最多保留最近 128 个已完成、尚未匹配 App 通知的请求摘要。晚到通知即使观察到
相同的文件长度，也能按请求匹配。进度写盘后只清理已确认版本，保留真正的预提交 Hook。
仓库限定模式仍要求真实 Stop。

如果通知队列已满，采集器可直接用本轮已通过路径和工作区校验的 App 通知定位同一文件的请求，
每轮最多使用 32 条新记录和 16 条重试记录。未能写入的通知仍按原规则重试，不占用额外磁盘槽位，
也不会生成清理凭据。真实 Hook 仍受 128 条上限和原有确认规则约束。

定位信息保存在 `state/qoder-transcripts/<qoder|qoder-cn>/sources/<hash>/`：
`source.json` 保留首次观察，`events/` 合并同一水位、事件和上下文的重复通知。
单个通知最多 16 KiB，每个来源最多保留 128 个不同通知。发布前通过短小的来源级
SQLite 事务门禁预占容量，多个 Hook 进程竞争时也受上限约束。使用已要求的 Node
SQLite 运行时，不写业务数据或表结构；持有者崩溃后由 OS 释放，不能仅因 mtime
陈旧就抢走活跃锁，来源活跃时也不删除门禁文件。清理使用同一门禁，核对保存的
具体通知版本，避免按旧字节水位误删未来 prompt 或重写文件的新 Stop。Hook 锁等待预算为 25 ms，锁内不读取原生正文、
不执行 CLI；单次同步 OS I/O 不受此预算强制中断。达到边界会记录限频诊断，
已有来源仍由 collector 轮询。正文留在 Agent 原生文件中，标量游标使用现有 Input
StateStore 保存。只有 `extra.qoderTranscripts` 对应版本实际写盘成功，下一轮才清理通知；普通写盘
失败时保留通知并暂停该原生来源推进，由现有周期重试保存。不能用 save Promise
已结束或仅靠 `saveFailed` 判断持久化；其他字段更新不使已落盘的原生游标失效。
来源描述和游标随已知会话
数量增长，不对历史会话设置永久的准入数量上限，不按日期删除未消费数据。

文件尚未创建时也规范化已存在的父目录，覆盖父目录符号链接和悬空文件链接，保证
创建前后来源键不变。旧重试锁允许短暂半写宽限；过期但 PID 仍存在时核对进程出生
时间，避免 PID 复用造成永久等待。真实活跃的旧 worker 仍受保护，长时间/无法确认
的持有者会记录诊断；身份探测有预算并缓存结果。

原生 transcript 恢复会保留原始坏字节，最多记录 32 个隔离范围。已换行坏记录可推进物理游标；超限半行只持久化扫描位置和小型 witness，继续有界寻找换行。旧游标迁移只计物理行，不解析旧 JSON，并兼容旧版已计入游标的无末尾换行尾行；普通采集仍不提交未完成半行。后续合法 Turn 继续采集；受损或超预算轮次中保留的有效事件以 `agent.transcript_incomplete=true` 透传 JSONL 和 OTLP，不伪造完成或承诺任意大记录无损。

首条迟到 prompt 通过真实 Hook 的 `request_set_id` 与同 session 的 SQLite 用户请求顺序关联，每次只读取 256 条元数据。transcript UUID 属于另一命名空间；时间仅校验顺序配对，不靠时间接近或相同文本选择归属。归属扫描遇到完整坏行时只推进物理偏移、不消耗数据库用户序号；必须配对完整的元数据页及最终库存，才能回补，避免坏行遮住用户请求后误归属。证据不足保留待定范围，实时游标独立前进；证据到达后只回补该范围，避免重放已交付 Turn。每周期一次的归属查询预算在来源间公平轮转，每次最多探测四个数据库，跨周期继续覆盖其他候选，不永久截掉后续 profile 或 JetBrains 库。小型搜索游标随来源 checkpoint 保存；已确认的库优先查询，仍检查 session/request 与库文件代次。

Qoder/CN 的 `.sh`/`.ps1` 要求无需实验开关即可加载 SQLite 的 Node（22.13+、23.4+ 或更新版本，依据 [Node 官方说明](https://nodejs.org/download/release/v24.20.0/docs/api/sqlite.html)），拒绝旧 pin 后选择托管运行时，并保持 Hook 输出协议。旧锁 PID 探测遇到 `EPERM` 仍进行有界出生时间核验；无法确认的活跃 owner 保留保护和诊断，不能按年龄强抢。


仅升级兼容的旧 Hook history 使用独立的跨块读取器：每轮 4 MiB，完整记录上限
32 MiB。合法大行可跨多轮完成，游标只提交完整行，UTF-8 半行和重启不丢不重；
不变半行不重复读正文。超出整行上限时释放内存正文、保留源文件并记录有界隔离
字节区间/诊断，扫描到换行后继续后续记录。这类超限记录不冒充采集成功，也不承诺
任意大记录无损采集。

每个 Input 串行采集，通常每轮最多扫描 4 MiB、访问 64 个来源、完成 32 个 Turn。
完整行和缓存恢复可能使扫描超过软预算，但单个 Turn 最多 16 MiB / 8,192 条记录，
正文缓存按源字节计最多 32 MiB，元数据缓存最多 4 MiB。这些是读取与缓存预算，
不是进程 RSS 上限。坏行/超限范围按上述隔离协议恢复，原始字节保留；损坏元数据
或 I/O 失败保留原游标并限频告警，不会确认未处理数据已消费。其他来源继续采集。

回归按真实 Input 顺序组合：上次保存 → 新 prompt 先于 user 行 → ACK → 采集，
以及原地截短 → 新 Stop → 旧游标 ACK。补缺失/符号链接路径创建、损坏升级锁、
活跃持有者过期、崩溃释放、大旧行后接正常行等转换。分别测过 ACK、截短或大文件
的正常路径不能替代这些组合，断言还应覆盖来源身份、最终内容和读取工作量。

打开原生文件和元数据后会再次确认文件句柄属于普通文件。在 Unix 上还使用非阻塞
打开，避免路径在 `stat` 与 `open` 之间被替换成 FIFO 后卡住采集。拒绝时关闭句柄、
保留原游标，文件修复后可继续采集。

首次 `UserPromptSubmit` 通知从当时的完整行水位等待新用户消息；首次 `Stop` 通知
向后定位当前真实用户消息，避免重放全部历史。后续按字节增量读取，并保留半行、
活动 Turn 和重启恢复信息。第三方 Hook 的进度行可能晚到，不作为新 Turn 的依据。
`last-prompt`、`SessionEnd` 或下一条真实用户消息可封口；仅有终止信号时等待尾部
稳定和最多 5 秒的写入宽限，等待发生在 collector 中。工具及 Token 仍走原有
Qoder/QoderCN 补全与统一输出链路。

这条路径覆盖 Qoder IDE、Qoder CLI、QoderCN，以及复用 Qoder 数据目录和 SQLite
补全的 JetBrains 版（输出标识 `qoder-idea`）。Qoder Work/Work CN 使用独立的
Hook、解析器和 Input，不能因名称相近就视为覆盖；其旧版 Hook 仍有全量 snapshot
读取，需要单独迁移和验收，不属于这里的 transcript reader。

Trace 转换时，独立会话的 ENTRY 是真正的根节点。`otel-util-genai` beta.13
通过虚拟父节点 `0000000000000001` 沿用源 Trace ID；Pilot 的 Qoder 适配器改用
SDK 的公开 `IdGenerator` 和根 Context 创建 ENTRY，保留同一个 Trace ID，
不改写已结束的 Span。只有输入标记（`event.name=other`）没有有效
`parent_span_id` 时才使用这一适配；显式上游父节点原样保留，包括值恰好为
`0000000000000001` 的真实父节点。LLM/TOOL 事件的内部父引用不充当上游父节点。
ENTRY、AGENT、STEP、LLM、TOOL 的数量和内容不因这一适配改变。

升级时读取旧版按 session 保存的行游标并分块换算为字节偏移；仍存活的旧 retry
worker 退出前推迟接管，避免并发重放。保留旧 history JSONL 的增量消费能力，
不要求删除已有 checkpoint 或会话文件。回滚不复用新字节游标，需按目标版本的
原有历史恢复策略核对数据边界。

### Claude Code 的增量采集和收尾

`UserPromptSubmit` 只登记会话、轮次、路径和调用上下文。collector 读取完整的
JSONL 行，按 `promptId` 归属轮次，按 `message.id` 合并模型输出，按
`tool_use_id` 匹配工具结果。检查点保留上一个模型响应的文件位置，供下一次恢复
输入增量。并行工具分别完成，最后一个结果才结束 STEP。完成标记、已确认的
Span 和待处理事件共同支持重启恢复。详见[分步上报](trace-output.md#claude-code-长任务的分步上报)。

collector 按需复用一个 Worker，空闲 30 秒释放。活动通知只保存定位信息和上下文，
不保存对话正文。文件无变化时不解析 transcript。已登记轮次由同一 collector 处理终止通知。
没有活动通知的旧版路径仍可在 Stop 直接生成 JSONL。原生记录晚到时，Hook 保存回复哈希，collector 最多
等待 60 秒再按已确认记录收尾，并记录 `drain_stop / transcript_incomplete`。
已开始的轮次收到 Interrupt 时标为 `cancelled`。后续轮次的 Stop 到达，或活动文件
连续 24 小时未变化时，未收到终止通知的轮次按 `incomplete` 处理。

子任务使用 Claude 实际写出的 session ID 和 agent ID，按子任务的 prompt 单独建立
turn 与检查点。通过工具结果中的 agent ID 或 SubagentStart 与原生 sidecar 的
toolUseId 确认关系，校验子文件中的 sessionId、agentId 和 isSidechain。
缺少确定证据时跳过关联。异步受理与结果交付分开，只有系统来源的任务通知
同时匹配 agent ID 和工具调用 ID，才能在接收轮次生成异步结果审计事件。
每个会话最多保留最近 128 项委派关联，嵌套深度上限为 16。活动通知最多 512 个。
参见[子 Agent 数据模型](subagent-data-model.md)。

### Claude Code 原生 OTLP 关联

按 [Claude Code 模型网关透传](../../README.zh-CN.md#claude-code-模型网关透传)配置 Pilot 和 Claude Code。接收端默认关闭，配置 `listeners.claude-code-log.nativeOtlpEndpoint` 后随 Claude Code 输入源启停。无须启用 Bash 工具透传。

**接收地址**　推荐 `http://127.0.0.1:15796/v1/traces`。端口可选 1024 至 65535。接收端仅绑定 IPv4 回环，发送端需能访问同一网络命名空间。标准路径没有身份验证，同机其他进程也能提交数据，请仅在可信环境使用。原有带 32 至 64 位小写十六进制路径段的地址仍可用。接收端只接受配置的精确路径。

**已有 OTLP**　保留 Claude Code 现有遥测配置。由同机 Collector 将 Claude Code 原生 Trace 复制到 Pilot 地址，使用 OTLP HTTP/JSON、无压缩、每批不超过 1 MiB。避免将原生树和 Pilot 合并后的树导入同一后端，以免 LLM ID 冲突。若无法复制，继续使用默认增量采集。

**网关和 SDK**　网关需接收并提取 W3C `traceparent`。启用透传还可能影响 MCP、工具和 Hook 的上下文，取决于 Claude Code 版本。Agent SDK 若不加载用户设置，可将相同的变量合并到子进程的 `env`。企业托管策略可能限制 OTLP 目标，请遵循现有策略。

**同时启用 Bash 透传**　[预留的 Trace ID](claude-code-downstream-trace-propagation.md#增量上报和收尾) 优先。若原生 Trace ID 不同，Pilot 只从匹配的请求补充首 Token 耗时，保留原有的 Trace ID 和 Span ID。此时模型网关与 Bash 下游可能分属两条 Trace。

**时序与降级**　原生请求和 transcript 是两个独立来源。Pilot 使用会话 ID、请求 ID 及可用的响应 ID 关联 `claude_code.llm_request`，在输出前复用 Trace ID 和 LLM Span ID，将 `ttft_ms` 转为纳秒。子任务继续挂在父 TOOL 下。工具、用量和轮次仍以 transcript 为准。一个模型调用重试多次可共用一个 LLM Span。标题生成等后台流量不会单独生成对话事件。接收端只提取关联字段和耗时，不持久化原始 OTLP 正文。

完成的步骤按轮询周期上报，默认 10 秒。快速观察可把该 listener 的 `pollInterval` 设为 1000 毫秒。一个采集批次最多等 1250 毫秒，不占用 CLI Hook 的会话锁。地址无效、端口冲突、来源缺失、请求歧义或超时均保留 transcript 采集。迟到的数据不会重发或改变已发布的 Span，网关关联可能缺失。接收端最多同时处理 4 个连接，模型和交互缓存各最多 2048 项，关联有效期 5 分钟。重启后已发布的 Trace 选择随检查点恢复，尚未匹配的内存样本可能丢失。

**旧版本升级**　Pilot 不再包装 `claude` 或拦截 fetch。移除手动配置的旧 preload 参数并重新启动 CLI 或 SDK。旧路径保留空文件，防止遗留启动参数导致进程启动失败。原来的 `upstreamLink.propagateToLlm` 开关不再触发网关注入。没有可用的原生请求证据时，不推算 TTFT 或逐 HTTP 尝试明细。Bash 工具透传独立配置。

## 注册 Agent

需要自定义 input class 时：

1. 在 `src/types/client-type.ts` 增加 Agent。
2. 在 `src/core/orchestrator.ts` 导入并注册 input。
3. 关联 listener ID 与公开 Agent ID，确保 `agent-control.json` 和 `config.agents` 生效。
4. 如果 input 需要轮询，增加默认 listener 配置。
5. 在 `agents.d/` 增加内置 Agent 定义。

如果新集成符合已有 Hook 或插件记录格式，可以复用已有 base input 和 `transformHookRecord`，减少代码变化。但 input 仍然需要在 collector 启动路径中注册。

## 质量验收门禁

只有通过以下全部适用门禁，Agent 集成才能标记为 ready。

### 长 turn 的转换内存

符合条件的已完成 turn 使用公共逐 step 转换，等待有界批次导出后释放已结束 Span；既有适配器保留原生 ID、父子关系、完整消息和逐调用／整轮 Token 汇总。不兼容的事件结构保留原批量路径及其内存风险；源事件、当前历史和单个巨大 Span 仍会随输入增长。

`npm run perf:turn-stream` 在老生代上限 256 MiB 的独立 Node 进程中核对长 turn 内存、唯一 Span 和 Token 汇总。这是公共转换器回归，不替代原生客户端、collector 及后端验收。

### 字段质量

- [输出事件 Schema](output-event-schema.md) 中的 Required 字段填充率必须为 100%；条件成立时，Conditionally Required 字段填充率必须为 100%。
- Recommended 字段按 `event.name` 分别报告填充率。源端不提供字段时应记录实证，不能用 `unknown`、零 token、零 duration 或其他看似有效的默认值凑完整率。
- JSONL 必须保留原生 JSON 类型：数字和布尔值保持标量，消息、工具参数和工具结果按 schema 保持数组或对象。
- 验证 Unix 纳秒时间戳、trace/span 标识、非负 token 和正数毫秒 duration；源端无法证明正耗时时必须省略 duration。

### 事件拓扑与恢复

- 每个模型 step 都有配对的 `llm.request` 和 `llm.response`。
- 使用 `gen_ai.tool.call.id` 关联每个 `tool.call` 和 `tool.result`；并行工具调用不得碰撞。
- session、turn、step 标识必须一致；如果输出 `gen_ai.turn.start/end`，每个 turn 各最多出现一次。
- `event.id` 在本轮内唯一，同一源记录重放时保持确定性。
- checkpoint 在重启后继续生效，只输出追加数据，能容忍半行，且不会无边界重放历史。

### 隐私与 fixture

- 源 Agent 提供相关字段时，Prompt、Completion、reasoning、工具参数和工具结果应完整进入统一上报与脱敏链路。
- 除非必须并可被脱敏，否则不要将密钥放入 source-specific 扩展字段。
- 验证 `mask.mode: all` 能在输出中脱敏已支持的密钥和个人敏感信息。见 [数据脱敏](masking.md)。
- Hook 或插件必须 fail open，遥测失败不能阻塞源 Agent。
- 只提交完全合成的 fixture，不得包含真实 prompt、transcript、用户名、home 路径、仓库路径、session ID 或凭证。
- 使用最少测试覆盖不同语义分支，不为增加测试数量添加重复用例。

### 必测场景

覆盖检测/部署、Hook 或插件记录、checkpoint、内容上报和开启脱敏，并至少验证：

- 纯文本 turn；
- 单次工具调用；
- 并行工具调用及其结果；
- 明确失败或取消；
- 重启重放与增量追加。

### 安装产物最终验收

- 运行 typecheck、完整单元/集成测试、build 和安装包安装。
- 在 probe 前记录目标 JSONL 行数，只分析新交互追加的记录。
- 操作真实 Agent：CLI Agent 使用真实 CLI，GUI Agent 使用 Computer Use。
- 验收报告必须包含事件数量、逐事件字段填充率、关联检查、原生类型检查、隐私检查和有实证的已知缺口。
- 使用 `E2E_JSONL_STRICT=1` 运行 JSONL validator；如果待测 Agent 不在默认
  headless L1 集合中，必须同时用 `E2E_JSONL_AGENT_FILTER=<agent-id>` 明确选择。
  例如 WorkBuddy GUI 验收必须设置 `E2E_JSONL_AGENT_FILTER=workbuddy`。Strict
  是唯一自动质量门禁，不增加 Agent-specific 绕过模式。

## TRAE-CN 接入

TRAE-CN（[官网](https://www.trae.cn/)，[Hook 文档](https://docs.trae.ai/ide/hook-configuration-reference?_lang=zh)）的采集走 `assets/hooks/trae-cn-hook-processor.mjs` + `src/inputs/trae-cn-log/trae-cn-log-input.ts`。

### Hook 配置路径

| 作用域 | 路径 |
|--------|------|
| 全局 | `~/.trae-cn/hooks.json` |
| 项目 | `<workspace>/.trae/hooks.json` |

由 `agents.d/trae-cn.json` 的 `hook.settingsPath` 指向全局路径，pilot 的 `HookStrategy` 负责写入。配置 schema 与 Claude Code 高度同构但**不等同**（同名事件的输入输出可能有差异），以官方文档为准。

### 事件类型与 subcommand 映射

`agents.d/trae-cn.json` 注册的 6 个事件，由 `trae-cn-loongsuite-pilot-hook.sh|.ps1` 转为 kebab-case subcommand 后转发给处理器：

| 事件 | subcommand | 携带的关键内容 |
|------|------------|----------------|
| `SessionStart` | `session-start` | 会话起点标记（`source`） |
| `UserPromptSubmit` | `user-prompt-submit` | `prompt`（用户输入） |
| `PreToolUse` | `pre-tool-use` | `tool_use_id` + `tool_name` + `tool_input` |
| `PostToolUse` | `post-tool-use` | 同上 + `tool_response` |
| `Stop` | `stop` | `last_assistant_message`（最终回答正文） |
| `Notification` | `notification` | `notification_type`（`idle_prompt` = 真正收尾） |

### `matcher` 语法

TRAE-CN 的 HookGroup 使用 `matcher`（正则）字段，与 Claude Code 一致。`agents.d/trae-cn.json` 设 `matcher: "*"` 表示匹配全部工具。如需限定到特定工具（如 `Edit|Write`、`mcp__.*`），按官方文档的标准化工具名表写正则。

### 模型轮次与用量

- Hook 记录用户输入、工具调用和最终回答。Pilot 能确认原生模型响应的 `history_id` 时，为各模型响应生成 STEP 和 LLM span，并按调用 ID 关联工具。原生记录不足时，保留 Hook 采集的轮次摘要。
- Token 用量来自本地 Hub 事件缓存。Pilot 核对事件序号和归属后汇总输入、输出和缓存读取量。缺少可归属的记录时，省略对应的用量字段。
- 正文遵循采集开关和脱敏配置。首轮记录用户输入，后续模型轮次保留可归属的工具调用和已提交结果，末轮记录最终回答。正文覆盖范围取决于原生记录提供的字段。

### 跨 Agent 重复采集防护（P0）

用户若在 TRAE-CN 设置面板打开「导入 CLAUDE 中的 Hooks 配置」开关，pilot 的 `claude-code-hook-processor.mjs` 会被 TRAE 拉起，产生 `gen_ai.agent.type=claude-code` 的重复记录。已在 `claude-code-hook-processor.mjs` 入口加：

```js
if (process.env.TRAE_PROJECT_DIR) {
  process.stdout.write('{}\n');
  process.exit(0);
}
```

TRAE 的 hook 执行器会向子进程注入 `TRAE_PROJECT_DIR` 环境变量（值等于 `stdin.cwd`），处理器据此早返回，对用户透明。

### 脱敏

`src/mask/sensitive-rules.json` 新增两条规则：
- `apiKey.traeCnCredentials`：匹配 `iCubeAuthInfo://` 前缀、`trae-jwt-token`、`sessionKey`、`access_token` 形态的 TRAE 专有凭证。
- `apiKey.traeCnCommandOutput`：匹配 `RunCommand` 工具结果中的 `Bearer` token 与本地路径（`/home/<user>/...`、`/Users/<user>/...`）。

### fixture 来源

单测 fixture 必须基于 TRAE 官方文档声明的 stdin 字段结构构造（用户 spec v2 §2.7 实测字段）。禁止自行编造 payload 字段名。完整字段表见附件 `01a01054-7c4d-7892-9b56-8a7475c83009`。

## 用户文档清单

新增公开 Agent 时，更新：

- 更新中英文 README 的采集能力表。在 [平台清单](../agent-platform-support.json) 中按客户端增加记录，共用同一份部署定义的客户端可以复用 `id`。`evidence` 填写支持依据。`CMS` 指[阿里云接入文档](https://help.aliyun.com/zh/cms/cloudmonitor-2-0/ai-application-access-ai-coding-agent/)，也可引用 PR、测试或维护者的支持声明。
- `darwin`、`linux`、`win32` 必须分别填写 `supported`、`unsupported` 或 `unverified` 之一。仅 `supported` 显示为 ✅。缺少支持依据时填写 `unverified`。`agents.d` 中的 `platforms` 仅限制部署范围。
- 执行 `npm run docs:platforms` 生成两份 README 的矩阵，再运行 `npm run docs:platforms:check`。运行时发现且没有部署定义的 Agent 也要在生成器中登记。
- 如果 Agent 需要特殊配置，更新配置示例。
- 如果 Agent 会输出新的敏感内容字段，更新 [数据脱敏](masking.md)。
- 只有新增稳定公共字段时，才更新 [输出事件 Schema](output-event-schema.md)。
