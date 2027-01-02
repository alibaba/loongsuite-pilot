# AI Agent Audit Schema

审计查询与报表共用的数据模型，覆盖应用事实、意图审计、风险事件、组织与账单等可选外表、指标口径和公共 CTE。查询按业务语义选源，报表 spec 通过 logical source 引用相同数据源。

字段契约中的值为原始编码。生成展示标签时，按需查阅 [value-labels.md](value-labels.md) 中对应字段的映射表；查询写法见本文“枚举展示与交互”。

## Data Source Bindings

- **Project / Region**：报表目标 Project 及其所属 Region。使用这些 Skill 时取 `~/.loongsuite-pilot/audit/config-record.json` 的 `slsProject`、`regionId`。
- **CLI profile**：使用 Setup 共享环境当前选中的 Profile。账户或查询目标切换先按[账户与查询目标切换](../../agentloop-collector-setup/references/auth.md)完成，再沿用其登录和目标；不为单张图临时换凭证。
- **查询时间**：SLS 查询接口和各 chartQuery 使用相同时间窗口。
- **SQL 表名**：含连字符的 Logstore 名使用双引号包裹，例如 `"agent-event"`。

逻辑数据源（logical source）是报表 spec 在 `data.sources` 中使用的引用名，对应一类业务数据及其实际数据表。下表说明各数据源记录的内容和分析用途。

Agent 行为事实分为应用侧事件和运行时观测：Pilot 采集应用侧的用户输入、模型与工具交互；eBPF 观测运行时的模型、工具以及进程、文件、网络活动。

| 逻辑数据源（spec 引用名） | 实际表 / Logstore | 数据内容与用途 | 查询时间 |
|---|---|---|---|
| `agent_events` | `agent-event` + `agent-event-webtracking` | Pilot 采集的 Agent 应用行为事实，包括用户输入、模型请求与响应、工具调用与结果等。两张表字段契约相同、写入链路不同，查询时合并读取，用于行为与用量分析。 | `__time__`，Unix 秒 |
| `intent_events` | `audit-event` | 用户意图分类（内置或自定义）。会话摘要是同表的独立事件，不计入意图分类或用量。历史分类兼容见对应章节。 | `__time__`，Unix 秒 |
| `incident_events` | `incident-event` | 基于行为证据和检测结果形成的风险事件，记录风险类型、严重性、涉及的用户或会话及证据引用。用于风险趋势、影响范围分析和证据回溯。 | `__time__`，Unix 秒 |
| `dept_roster` | 客户提供，例如 `department` | 客户提供的员工花名册及组织归属，通常包含员工标识、姓名、部门或业务团队。与行为事实关联，提供在册人数和团队维度，用于覆盖率及未产生日志员工分析。 | 由客户确认快照有效期 |
| `billing` | 客户提供的个人账单或费用明细 | 用户、账号或订阅对应的实际费用，用于个人及团队成本分析。按账单账户与事件用户的映射关联，不从 Token 推断已支付金额。 | 账期或费用发生时间 |

`audit-event` 是共享审计表，意图分析限定为意图事件，具体事件名见 `intent_events` 字段说明。组织关联使用客户确认的员工标识映射、组织归属和有效花名册快照。

eBPF 运行时观测存储于独立的 `ebpf-event`，按运行时来源分析或回溯证据。应用 Token 报表使用 `agent_events` 绑定的两张应用事件表。

## Source Composition

单一来源用于分析自身记录的行为、意图或风险；跨来源分析通过用户、来源与会话等身份上下文关联，补充用量、风险或业务归属。关联键、预聚合及指标可加性遵循各 Source 章节的定义。

| 分析范围 | 所需数据源 | 分析内容 |
|---|---|---|
| 应用行为与用量 | `agent_events` | 按用户、会话、Agent、模型、工具和 Skill 统计使用行为、已观测 Token、缓存命中率及时间趋势 |
| 用户意图与用量关联 | `agent_events` + `intent_events` | 将意图识别结果关联到会话用量，按意图类别分析用户需求及对应的已观测消耗 |
| 风险与用量关联 | `agent_events` + `incident_events` | 分别聚合风险事件和用量后关联，统计风险涉及用户或会话的风险分布与已观测消耗，并保留关联覆盖信息 |
| 组织与团队分析 | `agent_events` + `dept_roster` | 以花名册提供在册人群和组织归属，关联行为事实，统计团队人数、使用覆盖率、团队用量及未产生日志员工 |
| 个人及团队费用 | `billing`，按需关联 `dept_roster` 或 `agent_events` | 按用户、账期和币种汇总实际费用；关联组织后分析团队成本，关联行为后对照用量 |
| 其他业务维度分析 | 事实源 + 客户提供的外表 | 通过客户映射表补充项目、业务分类等维度，按确认的归属关系统计行为、用量或风险 |

事件事实只能给出已观测用户及行为；在册员工、姓名、部门和业务归属由外表补充。外表关联能力独立于事实 schema，具体表名、关联键、唯一性及有效期在接入时绑定。报表名称、TopN、筛选项和布局放在场景 spec 中。

## Source: agent_events

每条记录对应一次 Agent 行为事件。模型调用、工具调用和会话行为通过 `event.name` 区分；`user.id` 表示发起请求的用户，具体标识形式由接入方式决定。

### 字段 Schema

SLS 元数据 `__time__` 为秒级过滤时间，`__source__`、`__tag__:*` 按实际索引访问；语义时间 `time_unix_nano` 为 int64 纳秒，不可把两者单位混用。下面的 string/int/json 是逻辑类型，SQL 能否分析仍需确认索引类型及统计开关。

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `event.id` | string | 事件唯一标识，全局唯一。 |
| `event.name` | string | 事件类型，表示该条记录描述的行为类别。取值见“事件名称与兼容名称”。 |
| `time_unix_nano` | int64 | 事件发生时间，单位为纳秒级 Unix 时间戳。 |
| `observed_time_unix_nano` | int64 | 观测时间，单位为纳秒。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `__topic__` | string | SLS 主题。应用原始表中，`agentActivity`、缺失、空串、字面量 `null` 均归入审计日志（Pilot）；`app-trace` 为 Trace，`app-apig` 为网关。其他主题不归入这三类。三类都属于 `source_scope=application`。 |
| `__tag__:__hostname__` | string | SLS LogGroup 主机名元数据。`host.name` 为空或缺失时，用作主机名的兼容值。 |
| `__tag__:__mac__` | string | SLS LogGroup 网卡 MAC。探针启动时取一次，对应该次上报 `__source__` 所用的那块非回环 IPv4 网卡；取不到时没有该标签。 |
| `__tag__:__sn__` | string | SLS LogGroup 硬件序列号。安装时读取：macOS 用 `ioreg`，Linux 读 DMI，Windows 用 CIM。取不到时没有该标签。 |
| `__source__` | string | SLS 写入来源。只有确认是 LoongSuite 直采且 `host.ip` 缺失时才作为 Agent 主机 IP 的兼容值；网关、Trace 或未知来源不据此补 IP。它不是主机名、网络对端或外联目的地。 |
| `host.id` | string | 主机或执行环境的稳定标识。 |
| `host.name` | string | Agent 运行所在的主机、Pod、容器或执行环境名称。 |
| `host.ip` | string | Agent 运行所在主机的 IP 地址。审计结果表将该值平铺为 `source_ip`。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `user.id` | string | 发起请求的用户标识。 |
| `gen_ai.agent.type` | string | Agent 类型标识，例如 `qoder`、`cursor`、`claude-code`。 |
| `gen_ai.agent.id` | string | Agent 实例唯一标识。 |
| `gen_ai.agent.name` | string | Agent 实例的可读名称。 |
| `gen_ai.agent.invocation.id` | string | 当前 Agent 调用标识。 |
| `gen_ai.agent.parent.id` | string | 父 Agent 实例标识。 |
| `gen_ai.agent.parent.invocation.id` | string | 父调用标识。 |
| `gen_ai.agent.peer.id` | string | 对端 Agent 标识。 |
| `gen_ai.agent.peer.name` | string | 对端 Agent 名称。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.session.id` | string | 会话唯一标识，对应一次完整的 Agent 对话或任务。 |
| `gen_ai.turn.id` | string | Turn 唯一标识，对应一次用户输入到 Agent 最终响应的完整交互。 |
| `gen_ai.turn.start` | boolean | 是否为 Turn 的起始事件。仅在值为 `true` 时写入。 |
| `gen_ai.turn.end` | boolean | 是否为 Turn 的结束事件。仅在值为 `true` 时写入。 |
| `gen_ai.step.id` | string | Step 唯一标识，对应一个 ReAct 循环（思考 → 动作 → 观察）。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.provider.name` | string | 模型服务提供方标识，例如 `anthropic`、`openai`、`qwen`、`deepseek`。 |
| `gen_ai.request.id` | string | 客户端请求标识。 |
| `gen_ai.request.model` | string | 请求模型名称。 |
| `gen_ai.response.model` | string | 实际响应的模型名称，可能与请求模型不同。 |
| `gen_ai.response.id` | string | 模型响应的唯一标识，由模型服务返回。 |
| `gen_ai.response.finish_reasons` | string[] | 模型停止原因，常见取值包括 `stop`、`tool_calls`、`length`、`content_filter`、`error`。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.input.messages_hash` | string | 完整输入上下文的哈希。不是正文。 |
| `gen_ai.input.messages_delta` | json | 增量输入消息，记录自上次可重建输入以来新增的消息内容。是审计分析和 Session 浏览中使用的主要输入内容字段。 |
| `gen_ai.input.messages` | json | 发送给模型的完整消息历史。该字段可能包含敏感信息，按需启用采集。 |
| `gen_ai.output.messages` | json | 模型输出消息，包含角色、文本、工具调用和推理内容。 |
| `gen_ai.input.multimodal_metadata` / `gen_ai.input.multimodal_metadata_delta` / `gen_ai.output.multimodal_metadata` | json | 全量输入、增量输入、输出附件元数据。图片敏感识别只回查增量输入和输出的原始附件下标，不回退到全量输入；解析失败或引用异常不等于未命中。 |
| `gen_ai.system_instructions` | json | 系统指令或开发者指令，与对话消息分离的提示词内容。 |
| `gen_ai.tool.definitions` | json | 模型请求时可用的工具定义列表。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.usage.input_tokens` | int | 输入 Token 数量（包含缓存读取）。 |
| `gen_ai.usage.output_tokens` | int | 输出 Token 数量。 |
| `gen_ai.usage.cache_read.input_tokens` | int | 从缓存中读取的输入 Token 数量，已包含在 `input_tokens` 中。 |
| `gen_ai.usage.cache_creation.input_tokens` | int | 写入缓存的输入 Token 数量，已包含在 `input_tokens` 中。 |
| `gen_ai.usage.total_tokens` | int | 总 Token 数量，等于 `input_tokens + output_tokens`。 |
| `gen_ai.usage.reasoning_output_tokens` | int | 推理 Token。 |
| `gen_ai.usage.input_cost` | double | 输入成本，单位 USD。 |
| `gen_ai.usage.output_cost` | double | 输出成本，单位 USD。 |
| `gen_ai.usage.total_cost` | double | 该事件合计成本，单位 USD。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.tool.name` | string | 工具名称，与模型调用中的 function/tool name 一致。 |
| `gen_ai.tool.call.id` | string | 工具调用标识，由模型生成，用于关联调用与结果。 |
| `gen_ai.tool.call.exec.id` | string | 工具执行标识。 |
| `gen_ai.tool.call.arguments` | json | 工具调用参数。该字段可能包含敏感信息。 |
| `gen_ai.tool.call.result` | json | 工具执行结果。该字段可能包含敏感信息。 |
| `gen_ai.tool.call.duration` | int | 工具执行耗时，单位为毫秒。 |
| `tool.result.status` | string | 工具结果状态，取 `success`、`failure`、`cancelled`、`unknown`。 |
| `gen_ai.skill.name` | string | 工具加载的 Skill 名称（如适用）。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gen_ai.guardrail.triggered` | string | 是否触发拦截规则。已触发为 `true`。 |
| `gen_ai.guardrail.action` | string | 执行动作：`allow`、`block`、`log`、`mask`。 |
| `error.type` | string | 错误类型标识，在操作发生错误时写入。无错误时该字段不存在。 |
| `error.message` | string | 错误详情的可读描述。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `trace_id` | string | W3C Trace ID（32 位十六进制），用于分布式链路关联。 |
| `span_id` | string | Span ID（16 位十六进制）。 |
| `parent_span_id` | string | 父 Span ID（16 位十六进制）。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `__tag__:__service_name__` | string | Agent 应用或服务名称，用于按应用维度筛选和归因。 |
| `service.name` | string | 应用名称（备用），当 `__tag__:__service_name__` 缺失时作为补充。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `gateway.route.name` | string | 请求命中的逻辑路由，不用于推断模型名。结果表列名为 `gateway_route_name`。 |
| `gateway.instance.id` | string | 逻辑网关实例，保留大小写。结果表列名为 `gateway_instance_id`。 |
| `gateway.consumer` | string | 网关识别的消费者，保留大小写。结果表列名为 `gateway_consumer`。缺少有效业务用户时按实例和消费者隔离归属，不把消费者写入或当作 `user.id`。 |
| `http.request.id` | string | 应用原始表中配对同一 HTTP 请求与响应的 ID，保留原值和大小写。不能替代事件、模型响应或 Tool Call ID；两张结果表不写此字段。 |

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `git.domain` | string | 当前工作区的 Git 托管域名。 |
| `git.repo` | string | 仓库名或 URL。 |
| `git.branch` | string | 当前分支。 |
| `workspace.path` | string | Agent 进程工作目录。 |
| `workspace.current_root` | string | Git 顶层目录。 |

### 事件名称与兼容名称

| 行为 | 标准事件名 | 兼容事件名 |
|---|---|---|
| 模型请求 | `gen_ai.model.request` | `llm.request` |
| 模型响应 | `gen_ai.model.response` | `llm.response` |
| 工具调用 | `gen_ai.tool.call` | `tool.call` |
| 工具结果 | `gen_ai.tool.result` | `tool.result` |
| 子 Agent 调用/结果 | `gen_ai.agent.invoke` / `gen_ai.agent.result` | — |

模型与工具统计同时匹配标准事件名和兼容事件名。其他名称（如 `agent.input`、`other`）保留原值，分别统计。

### 指标口径

- 应用事件数：两表合并后的记录数（不额外去重）。模型响应数：仅上述两种 response 事件名；不得把 request、response、tool 混作调用数。
- Token：在响应粒度统计输入、输出，`total = input + output`。`input_tokens` 已包含 cache read 和 cache creation，不再重复相加。缺失用量不是零；可用已采集字段求“已观测 Token”，同时给出完整用量响应数/覆盖率，不当成完整消耗或账单。
- 缓存命中率：有效配对样本上的 `sum(cache_read_tokens) / sum(input_tokens)`；有效条件为输入 > 0 且 0 ≤ 缓存读取 ≤ 输入。显式缓存 0 是未命中，字段缺失是未知；缺失、异常样本不进该比率分子分母，必须另报覆盖率与异常数。跨模型/Agent 汇总重新相除，不平均百分比。
- 用量一致性：`cache_read_tokens > input_tokens` 属于异常缓存样本，单独计数；总 Token 按输入与输出之和计算。
- Agent 维度使用 `gen_ai.agent.type`，未知单列；实例名称不等于类型。模型优先 `gen_ai.response.model`（实际响应），再用请求模型，最后 `unknown`。若看请求模型分布，应单独命名。
- 活跃用户按有效 `user.id` 去重；缺失用户只从用户 Top 中排除，不能从全量用量悄悄排除。Session/Turn 按用户及会话上下文计数，不把 Turn 当成已完成业务任务。
- Tool 次数只统计 call；`gen_ai.skill.name` 是可选字段，先查非空覆盖。可从已执行工具读取的 `file_path` 派生 Skill 名，但必须标成路径推断，核对工具及结果，不能仅凭模型消息中的调用意图认定已执行。
- 成本统计需要独立的账单或价格表，Token 用量本身不表示人民币、credits、节省金额或业务效率。使用 `gen_ai.usage.*_cost` 等扩展字段前，确认目标数据源的字段定义和采集覆盖。

### SQL 原子元素

按需求组合基础表达式、过滤条件和聚合，再选择是否使用公共 CTE 或外表。下面是局部构件，不要求每个图表复制完整 CTE。

#### 基础清洗表达式

以下投影直接作用于原始 Logstore 行。复制到已有 CTE 时，使用该层实际保留的列名；例如原始 `"user.id"` 先投影为 `user_id` 后，后续层对 `user_id` 清洗。不能在尚未产生别名的查询层引用它。

| 用途 | 原始行表达式 | 说明 |
|---|---|---|
| 用户标识 | `nullif(nullif("user.id", ''), 'null') AS user_id` | 清洗后 `user_id IS NOT NULL` 才是有效用户；全量行为/用量事实不能因此被过滤。 |
| Session 标识 | `nullif(nullif("gen_ai.session.id", ''), 'null') AS session_id` | 关联 Session 时仍须结合用户、来源等身份上下文。 |
| Agent 类型 | `coalesce(nullif(nullif("gen_ai.agent.type", ''), 'null'), 'unknown') AS agent_type` | 不用 Agent 实例名称替代类型。 |
| 供应商 | `coalesce(nullif(nullif("gen_ai.provider.name", ''), 'null'), 'unknown') AS provider` | 未知值保留为 `unknown`。 |
| 实际响应模型 | `coalesce(nullif(nullif("gen_ai.response.model", ''), 'null'), nullif(nullif("gen_ai.request.model", ''), 'null'), 'unknown') AS model` | 按实际响应优先；请求模型分析应单独命名。 |
| 输入 Token | `try_cast("gen_ai.usage.input_tokens" AS bigint) AS input_tokens` | 转换失败或字段缺失仍是未知。 |
| 输出 Token | `try_cast("gen_ai.usage.output_tokens" AS bigint) AS output_tokens` | 缺失或转换失败仍是未知。 |
| 缓存读取 Token | `try_cast("gen_ai.usage.cache_read.input_tokens" AS bigint) AS cache_read_tokens` | 可缺失；只在缓存有效样本过滤通过时进入比率。 |
| 工具名称 | `nullif(nullif("gen_ai.tool.name", ''), 'null') AS tool_name` | 只在需要 Tool 分析时投影。 |
| Skill 显式字段 | `nullif(nullif("gen_ai.skill.name", ''), 'null') AS skill_name_explicit` | 可选字段；先检查覆盖率。非空时优先作为 Skill 名称。 |
| 网关路由 | `nullif(nullif("gateway.route.name", ''), 'null') AS gateway_route_name` | 原始事实表。空值和字面量 `null` 视为缺失。 |
| 网关实例 | `if(coalesce(lower(trim("gateway.instance.id")), '') IN ('', '-', 'null', '__unknown__'), '', trim("gateway.instance.id")) AS gateway_instance_id` | 原始事实表。`-`、`null`、`__unknown__` 视为缺失，其余保留大小写。 |
| 网关消费者 | `nullif(nullif("gateway.consumer", ''), 'null') AS gateway_consumer` | 原始事实表。与 `user_id` 分开筛选。 |

响应中的 `observed_tokens` 使用 `coalesce(input_tokens, 0) + coalesce(output_tokens, 0)`；基础数值列仍保留 NULL，用于计算字段覆盖。两个事实源按相同投影合并，Tool、Skill、错误等字段仅在对应分析需要时补充。

#### 常用过滤条件

以下条件除错误事件外使用已清洗的别名。过滤所需字段必须已投影到当前层；直接查询原始行时使用对应源字段表达式。模型响应、工具调用等条件分别作用于相应事实范围，不应互相套用。例如原始行的 Tool call 条件是 `"event.name" IN ('gen_ai.tool.call', 'tool.call')`；`event_name` 是投影后的别名。

| 条件 | 表达式 | 用途 |
|---|---|---|
| 有效用户 | `user_id IS NOT NULL` | 用户统计；全量用量不因此丢弃缺失用户的事实 |
| 模型响应 | `event_name IN ('gen_ai.model.response', 'llm.response')` | 响应数、Token 与缓存分析 |
| 工具调用 | `event_name IN ('gen_ai.tool.call', 'tool.call')` | 调用数；结果事件不计入，调用本身不等于执行完成 |
| 有工具名 | `tool_name IS NOT NULL` | 工具名已按基础表达式清洗 |
| 有效缓存样本 | `input_tokens > 0 AND cache_read_tokens >= 0 AND cache_read_tokens <= input_tokens` | 仅响应粒度；作为 `cache_valid`，无效/缺失样本另计 |
| 错误事件 | `nullif(nullif("error.type", ''), 'null') IS NOT NULL OR nullif(nullif("error.message", ''), 'null') IS NOT NULL` | 原始行条件；经 CTE 时需先投影相应错误列 |

#### Skill 来源与路径推断

Skill 名优先使用非空 `gen_ai.skill.name`。字段缺失时，可将文件路径单列为 `path_inferred` 候选；名称解析按实际目录布局确定，不把路径推断当作直接采集事实。

先确认路径字段的索引与分析配置：已建立动态子字段时可用 `"gen_ai.tool.call.arguments.file_path" AS skill_path`；仅保留 JSON 参数时使用 `json_extract_scalar("gen_ai.tool.call.arguments", '$.file_path') AS skill_path`。选择当前表实际支持的表达式，不能用 COALESCE 引用不存在的子字段。路径候选谓词为：

```sql
regexp_like(skill_path, '(?i)(/SKILL\.md|/[^/]+\.skill\.md)$')
```

该谓词只识别路径形态。确认 Skill 加载或工具执行还需核对工具种类、匹配结果或其他执行证据；不能将模型消息中的调用意图直接当作执行事实。

#### 时间粒度

`__time__` 为原始 Unix 秒；已投影为 `ts` 的 CTE 使用 `ts`。连续趋势保留日期，日内小时分布才折叠为 24 个时段。以下固定时差日桶假设报表采用 UTC+8；其他时区按其时区规则计算，不能直接沿用该偏移。

| 粒度 | Unix 秒桶表达式 | 展示与边界 |
|---|---|---|
| 连续小时 | `cast(floor(__time__ / 3600) * 3600 AS bigint) AS hour_ts` | 保留日期，按报表时区展示 |
| UTC+8 自然日 | `cast(floor((__time__ + 28800) / 86400) * 86400 - 28800 AS bigint) AS day_ts` | 桶值仍是 Unix 秒；按北京时间展示日期 |

缺失观测不直接当作业务零。周内分布保留星期与小时，避免与日内 24 小时分布混淆。

#### 可组合指标与可加性

| 指标 | 聚合原子 | 来源与汇总约束 |
|---|---|---|
| 事件数 / 响应数 | `count(*)` | 分别来自 `event_base` / `usage_events`，不额外去重 |
| 已观测 Token | `sum(observed_tokens)` | 仅模型响应；保留完整用量字段覆盖 |
| 活跃用户 | `approx_distinct(user_id)` | NULL 用户不计人数；跨组 distinct 数不可相加 |
| Session / Turn | 按对应身份键去重 | 保留用户、来源及会话上下文；跨组不可直接相加 |
| 平均响应用量 | `1.0 * sum(observed_tokens) / nullif(count(*), 0)` | `usage_events` 粒度；非整数除法，重算分子分母 |
| 缓存命中率 | `1.0 * sum(CASE WHEN cache_valid THEN cache_read_tokens END) / nullif(sum(CASE WHEN cache_valid THEN input_tokens END), 0)` | `usage_events` 中条件聚合；比率为 0–1，展示百分比时乘 100 |
| 有效缓存覆盖 | `1.0 * count_if(cache_valid) / nullif(count(*), 0)` | 有效缓存响应数 / 全部模型响应数；另列字段缺失与异常 |
| Tool / Skill | 在相应调用事实中按名称计数及用户去重 | 显式 Skill 与路径推断分开命名；不能跨组相加用户数 |
| 人群覆盖率 | 匹配事实的人群数 / 外表目标人群数 | 外表决定分母；零 Token 不等于未使用 |
| Token 集中度 | 先按用户汇总，再用窗口函数排名和累计 | 明确人群范围；分层互斥，按天分析时按日期分区 |

### 公共 CTE 组合示例

以下示例展示“事实合并与清洗 → 响应用量”的组合接口。按报表需要裁剪字段和 CTE，或补充已披露的工具等字段；完整查询以 `* |` 起始，在 CTE 后接目标 SELECT。

应用事实的公共 CTE 见 [application-base.sql](queries/application-base.sql)。一次性查询绑定整数 `{{from}}` / `{{to}}`，在 `WITH ...` 后接目标 SELECT，再加 `* |` 前缀；相对时间仪表盘的适配见 [SQL 时间窗口](sql-writing.md#时间窗口)。字段按本轮查询裁剪；两张物理表使用同一时间范围。该构件包含事实清洗与模型响应用量，调用归并的区别见 [Token 参考 SQL](queries/tokens.md)。

| 构件 | 粒度与用途 |
|---|---|
| `event_base` | 全部应用事件；用户活动、事件类型、Tool、Skill 等分析的基础 |
| `usage_events` | 模型响应；Token、缓存及用量字段覆盖统计的基础 |
| `event_user_day` / `active_user` | 按北京时间日期 × 用户 × Agent × 供应商 × 模型预聚合；事件数来自全部事件，Token 仅累计响应事件 |
| `user_activity` / `user_usage` | 在目标窗口内按用户预聚合，供人群及组织外表关联 |
| Session 聚合 | 包含用户、来源及 Session 身份，按需要保留 Agent、模型等维度；先聚合再关联标签或风险 |

## Token 查询口径

| 口径 | 数据与计算 | 用途 |
|---|---|---|
| 模型响应 | usage_events；输入 + 输出；响应模型优先 | 原报表和已观测用量分析 |
| 调用归并 | 带用量事件按完整身份、Turn、Step、调用与模型归并；总量取 max(total) 与 max(input)+max(output) 的较大值；请求模型优先 | 内置调用视角参考 |

调用构件见 [call-usage.sql](queries/call-usage.sql)：先确认 unkeyed_events=0，缺失事件 ID 时使用响应口径或确认稳定调用键，不按秒级时间合成 ID。构件保留用户与应用身份；与只按来源和 Session 归并的视图可能存在结果差异。输入 Token 已含缓存，Token 不等于账单。

## Source: intent_events

意图审计结果存储于共享的 `audit-event`。意图分类查询必须限定 `event_name IN ('intent.user_intent', 'intent.custom_user_intent')`，不能把同表的会话摘要、安全发现或 Skill 事实计为意图。新意图分类事件的 `event_domain` 固定为 `user_intent`，不写 `risk_type`。`event_domain = 'security'` 是安全发现所在的域。

| 字段 | 类型 | 说明 |
|---|---|---|
| `audit_event_id` | string | 审计结果标识。 |
| `event_name` | string | `intent.user_intent` 或 `intent.custom_user_intent`，区分默认与自定义意图识别。 |
| `event_domain` | string | 意图事件固定为 `user_intent`。 |
| `source_scope` | string | 证据来源范围；跨表关联必须保留，应用事实对应 `application`。 |
| `time_unix_nano` | int64 | 代表性用户输入的语义时间，单位为纳秒。 |
| `service_name` / `agent_type` / `user` | string | 应用、Agent 类型和用户平铺列；应用名可能缺失。 |
| `session_id` | string | 有真实 Session 时与 `evidence_session_id` 同值。 |
| `evidence_session_id` | string | 意图所属 Session。关联用本列。 |
| `evidence_event_id` | string | 代表性用户输入事件。 |
| `intent_category` / `intent_subcategory` | string | 意图分类与子类。内置字面与父子关系见 `value-labels.md`，自定义意图按所属 taxonomy 取标签。 |
| `usage_total_tokens` | int64 | 分到本条意图分类的 Token。按落库值汇总，通常是窗口内用量分摊；同一会话可能有多个分类窗口，不保证覆盖完整 Session 或应用总量。 |
| `reason` / `entities` | string / json | 识别摘要与实体快照，可能包含敏感内容。 |
| `gateway_route_name` | string | 网关路由，对应 `gateway.route.name`。整张 `audit-event` 都有该列。 |
| `gateway_instance_id` | string | 网关实例，对应 `gateway.instance.id`。 |
| `gateway_consumer` | string | 网关消费者，对应 `gateway.consumer`。应用用户仍用 `user`。 |
| `detector_name` / `detector_version` | string | 识别器及版本。 |

### Session 与模型用量关联

- Session 关联键包含来源、用户、Session ID；不能仅用 Session ID，也不能跨 application/runtime 合并。应用名可用时辅助核验归属，缺失时不得构造多应用笛卡尔关联。
- 同一 Session 可以包含多个意图。先将事实聚合到目标 Session 粒度，再将意图归为 Session × 分类 × 子类的标签集合；标签归组不改变应用事件数，也不对应用事件 ID 去重。
- 意图属于多标签维度。标签组中的 Session 数及用量可以在组内统计；同一个 Session 可进入多个标签组，跨标签组不能直接相加。只需判断有无标签时，先生成唯一 Session 键集合再关联，避免复制事实行。
- `usage_total_tokens` 是意图分摊量，不含模型维度。没有明确的归属规则时，不将其直接分配给某个模型；Session 标签关联统计与按意图分摊统计应分别命名。
- 两侧使用明确的查询窗口，展示匹配与未匹配的事实组数及覆盖率。窗口内用量不等于完整 Session 生命周期用量；意图记录与应用响应落入窗口的时间可能不同。

### 会话摘要

会话摘要是 `audit-event` 中的独立事件，使用 `event_name = 'intent.session_summary'`、`event_domain = 'user_intent'` 和 `source_scope = 'application'`。用于展示会话标题，不作为意图分类、风险或用量事实。

| 字段 | 类型 | 说明 |
|---|---|---|
| `session_summary` | string | 会话短标题，可为空。 |
| `summary_query_count` | int64 | 生成摘要时采用的用户请求条数（1–5），不是会话总请求数。 |
| `summary_source` | enum | `generated` 表示本次生成，`copied` 表示沿用已有摘要。 |
| `summary_state` | enum | `provisional` 为暂定，`final` 为定稿；历史行可能缺失。 |
| `session_start_time_unix_nano` | int64 | 会话起始时间，单位为纳秒。 |
| `summary_generated_time_unix_nano` | int64 | 标题原始生成时间，单位为纳秒；复制时保留。 |
| `time_unix_nano` | int64 | 本条摘要记录的写入时间，单位为纳秒。 |

同一会话可能有多条摘要。在已授权的租户、Region、AgentSpace（如适用）、Project、时间和来源范围内，限定 `detector_name = 'agentloop_model_session_summary_detect'`，并按 `__topic__`、`user`、`agent_type`、`gateway_instance_id`、`gateway_consumer`、`evidence_session_id` 区分会话。按状态或标题排序前，只接受 `session_id` 和 `evidence_session_id` 均有效且完全相等的记录；缺失、占位或不一致的记录不参与选择。网关路由不作为摘要身份键；身份无法确认时不按裸 Session ID 回查。

- 查询最新写入状态：按 `time_unix_nano` 降序取最新，同时间用 `audit_event_id` 降序打破并列。
- 展示会话标题：同一身份优先取最新的非空 `session_summary`；空白及字面 `-`、`null` 视为空。有记录但全为空时保留空结果，与没有摘要记录区分。使用分析 SQL 前须确认目标 Logstore 的索引和统计开关支持相关字段；不支持时不可直接引用这些列。

## Source: entity_facts

实体事实来自 audit-event 的安全发现（security 域，排除意图事件）和 Skill Read 上下文（agent_context 域的 skill.read）。历史 security-event 可按相同字段契约合并，保留原表与事实 ID；incident.entities 用于风险附着，不代表全部实体清单。实体字段沿用审计和风险事件的 entities 结构。

安全发现、初筛候选和辅助证据都可能在 `security` 域。按 `event_name`、规则引用和证据标注识别事实，不依赖历史风险分类列。标准发现不写风险主类或风险聚合键；个别自定义敏感事实仍可能带兼容值，不能据此认定风险成立。`agent_context` 的 `skill.read` 表示读取意图（可为 `severity=info`），不是已完成读取或风险。

| 字段 | 类型 | 说明 |
|---|---|---|
| `audit_event_id` | string | 审计事实标识，供 Incident 回查。`security_event_id` 是安全发现的兼容列，不替代本列。 |
| `__topic__` | string | 证据来源主题，不是物理 Logstore 名。证据来源不一致时不任选或从其他字段推断。 |
| `session_id` / `evidence_session_id` | string | 查询发现所属会话优先取 `session_id`，空时用 `evidence_session_id`；以证据关联候选时优先取后者，空时用前者。 |
| `rule_group` | string | 规则组（如 `SensitiveData`、`ActionSecurity`、`InstructionSecurity`），仅投影，不用于推断内置或自定义规则。 |
| `rule_id` | string | 单条规则的标识。指令或操作风险的多规则候选仅涉及自定义规则时，本列可能为空。 |
| `rule_version` | int64 | 内置敏感事实及操作、指令候选的配置版本。读顶层规则版本时，仅在该键不存在时回退到 `rule_revision`。 |
| `rule_revision` | int64 | 自定义敏感规则的生效版本；内置敏感事实和编码动作可与 `rule_version` 同写。`incident-event` 的确认版本列也叫 `rule_revision`，但不能用候选版本替代。 |
| `sensitivity` | string | 敏感规则的数据分级，取 `L2`、`L3`、`L4`。不是 `severity`。 |
| `source_logstore` | string | 候选、敏感识别、外发和编码等事实可记录其原始 Logstore；应用侧为 `agent-event` 或 `agent-event-webtracking`，运行时为 `ebpf-event`。意图分类和会话摘要不写。 |
| `evidence_event_id` | string | 原始活动的 `event.id`。同一原始活动可产生多条审计事实。 |
| `evidence_turn_id` / `evidence_tool_call_id` | string | 证据所属轮次与工具调用。需要定位风险的轮次或调用时，按审计事实 ID 回查这两列。 |
| `evidence_position` | string | 仅投影，记录原文载体及原始下标，如 `gen_ai.input.messages_delta\|m=0\|p=1`。不能把增量坐标套到全量输入；消息和片段下标从 0 开始。 |
| `matched_action_security_rules` | string（JSON 数组） | 操作风险初筛命中的候选规则；并非所有候选记录都会写入。 |
| `matched_instruction_security_rules` | string（JSON 数组） | 指令风险预筛为后续研判保留的候选规则；并非所有候选记录都会写入。 |

两个候选数组的元素均包含字符串 `rule_id` 和整数 `rule_version`。顶层规则字段不能代替完整的候选规则列表；候选字段缺失也不代表没有命中。候选规则不等于最终确认的规则，不用于统计已确认风险。上游 `audit-event` 索引模板包含 `rule_version`（`long`），但未显式配置这两个候选字段。使用 SQL 提取或聚合前，须确认目标 Logstore 的索引和统计开关支持对应字段。

## Source: incident_events

记录经过规则关联、过滤或提升的高保真风险，适用于风险明细、趋势、实体调查和证据回溯。该表不保存模型用量、业务成功或工单处置状态。

| **字段** | **类型** | **说明** |
| --- | --- | --- |
| `incident_event_id` | string | 高保真安全事件主键。该字段按确定性规则生成，适合用于去重、幂等写入和外部系统引用。 |
| `event_name` | string | 高保真事件名，固定采用 `incident.<risk_type>` 形式。来源事件类型、数据暴露位置和操作阶段不会编码进该字段。 |
| `source_scope` | enum | 当前使用 `application` 或 `runtime`。`cross_source` 为预留契约值，当前不合并不同来源的候选写入风险；`all` 只是查询范围。 |
| `__topic__` | string | 可空的证据来源主题，不是 `source_scope` 或原始表名。证据来源不一致时不任选，空值不证明来自 Pilot。 |
| `time_unix_nano` | int64 | 风险证据的语义时间，单位为纳秒。统计仍按秒级 `__time__` 过滤，扩大证据回查窗口不改变统计口径。 |
| `service_name` | string | 应用或服务名，无法明确时可为空或使用占位值。 |
| `agent_type` | string | Agent 类型，例如 qoder、cursor、claude-code 等。 |
| `user` | string | 用户实体的平铺查询列，优先取自 `user.id`。适合按用户筛选和分组。新事件不用 `user_id`。 |
| `gateway_route_name` | string | 网关路由，对应 `gateway.route.name`。 |
| `gateway_instance_id` | string | 网关实例，对应 `gateway.instance.id`。 |
| `gateway_consumer` | string | 网关消费者，对应 `gateway.consumer`。应用用户仍用 `user`。 |
| `host` | string | 主机实体的平铺查询列，优先取自 `host.name`；`host.name` 为空或缺失时，兼容使用 `__tag__:__hostname__`。 |
| `source_ip` | string | 执行节点 IP 的平铺查询列。直接使用结果列，不用 Collector 地址、网络对端或外联目标回填。 |
| `severity` | enum | 风险严重性，表示风险成立后可能造成的影响，从高到低取 `critical`、`high`、`medium`、`low`，页面上对应严重、高危、中危和低危。 |
| `confidence` | number | 系统对当前风险判断的确定程度，取值为 0 到 1。取值由相应的检测规则和当前证据确定。 |
| `risk_type` | string | 风险类型，对应产品中的主分类。该字段是配置风险筛选、通知规则和二次分析时最常用的分类字段，字面见 `value-labels.md`。 |
| `data_exposure_surface` | enum | 当前仅在敏感披露有相应证据时写 `model_input`、`tool_input` 或 `network_egress`；历史值按枚举原样解释。不表示操作是否已执行。 |
| `operation_stage` | enum | 当前仅敏感披露在有阶段证据时写入；指令和操作风险不保证有本列。缺失显示“阶段未记录”，不能用本列筛选操作风险，也不能据此判断成败。 |
| `risk_signature` | string | 精确风险签名，用于识别同一个具体风险实例。适合做单个风险的去重、明细聚合和复现定位。 |
| `risk_family_key` | string | 同类风险聚合键，用于把同一类风险合并展示，适合风险队列、趋势和影响面分析。 |
| `reason` | string | 风险判定理由或证据摘要，可为空；与结构化的 `evidence_narrative` 分开记录。 |
| `rule_id` | string | 归因的规则标识，可用于敏感规则及指令、操作风险等；不是敏感数据类型。 |
| `rule_revision` | int64 | 归因规则的版本，与 `rule_id` 成对写入。与 `audit-event` 的版本列名不同，不作为证据关联键。 |
| `evidence_security_event_ids` | string[] | 参与判定的审计事实 ID 数组，关联 `audit-event.audit_event_id`。 |
| `evidence_event_ids` | string[] | 直接支撑风险的原始 `event.id` 数组，与审计事实 ID 数组不按下标配对。 |
| `session_id` | string | 新事件在有真实 Session 时写入，与 `evidence_session_id` 同值。 |
| `evidence_session_id` | string | 事件归属的证据 Session。有的风险行只有本列。Session 下钻和统计使用本列。 |
| `evidence_baseline_profile_ids` | json | 证据基线画像 ID 数组，当前风险写入固定为 `[]`，不作为查询依赖。 |
| `evidence_subject_type` | string | 证据主体类型，用于描述事件主要关联的主体类别。 |
| `evidence_subject_value` | string | 证据主体值，与 `evidence_subject_type` 配合使用。 |
| `evidence_subject_key` | string | 证据主体稳定键，用于更可靠地关联主体。 |
| `evidence_values` | object[] | 结构化证据标注。按 `role` 区分 `sensitive_data`（已识别值）、`keyword_hint`（线索）、`matched_text`（命中片段）、`outbound_target`（外发目标）等；操作风险还可带 `source_event`（来源事件内容）。`field`、`label`、`value` 按角色解释，值和实体显示名都不保证脱敏。证据和实体数组不按下标配对。 |
| `evidence_narrative` | json | 可选的结构化风险证据说明。说明缺失或校验未通过，不影响风险事件写入。 |
| `entities` | object[] | 关键风险实体快照，例如应用、用户、主机、Agent 主机 IP、网关实例、工具、域名、目标 IP、Secret、PII、文件路径或命令实体。多信号晋升事件应合并所有关键实体。网关实例的 `type` 为 `gateway_instance`，实例 ID 在 `display_name`。 |
| `detector_name` | string | 生成该事件的检测器或服务名称。 |
| `detector_version` | string | 检测器或服务版本。 |

### 敏感数据类型

最终风险只用 `risk_type` 表示主分类，没有适用于所有风险的替代子类字段。对 `incident-event` 中的 `data_disclosure_policy_violation` 和 `sensitive_data_exposure`，敏感数据类型按下表从结构化证据派生；它不是顶层列，也不是规则 ID。

| 用途 | 取值路径 | 示例 |
| --- | --- | --- |
| 自定义敏感类型（优先） | 任一 `evidence_values[]` 项同时满足 `role='sensitive_data'` 和 `label='sensitive.custom'`，类型记为 `sensitive.custom`。 | `sensitive.custom` |
| 内置敏感类型 | 否则，按数组顺序取首个 `type` 符合 `pii.*` 或 `secret.*` 的 `entities[]` 项；应用、用户、外发目标等实体不参与分类。 | `entities[].type = 'pii.email'` |
| 具体命中规则 | `rule_id`；要区分自定义规则或查询规则版本时，单独读取 `rule_id`、`rule_revision`，不把规则 ID 当作类型码。 | `email_disclosure` |

内置规则的 `evidence_values[].label` 不保证与实体类型同码。例如新版邮箱规则的证据标签可以是 `email`，实体类型是 `pii.email`；不要把所有证据标签直接当作报表类型。`audit-event` 的 `security.sensitive_data_exposure` 是检测发现：新版内置 SPL 将主实体放在 `entities[0]`，而最终风险不保证敏感实体在首位。检测发现不与已确认风险合并计数。

没有可用的敏感类型标记或实体编码时，派生类型为空。

### 风险证据说明

`evidence_narrative` 是部分模型研判风险的展示信息，不替代 `reason`、`evidence_values` 或证据 ID，不用于识别或统计风险。

| 字段 | 类型 | 说明 |
|---|---|---|
| `title` | string | 非空的风险短标题。 |
| `intent` | string | 对该风险相关意图的说明，不是意图分类字段。 |
| `behavior` | string | 对证据中可见行为的说明。 |
| `impact` | string | 对证据支持的影响的说明。 |
| `timeline` | object[] | 关键证据步骤，按事件合并后为 1–6 项。每项含原始 `event_id`、`description` 和可空的 `excerpt`；步骤的时间和字段从原始事件回查。 |

通过 `timeline[].event_id` 回查步骤对应的原事件；时间线可包含研判上下文，步骤 ID 不一定在主要证据列 `evidence_event_ids` 中。两条证据路径都按“分类与关联”的来源和授权范围选表，不因某个 ID 查不到而自动放宽范围；查不到时标记“原事件不可用”。

说明字段可能含敏感内容，尤其是 `timeline[].excerpt`。默认明细不读取时间线；仅在明确需要且获授权时读取所需字段，并在交付前按需脱敏，不在列表或聚合中展开。

### 分类与关联

- `event_name` 采用 `incident.<risk_type>` 形式。当前指令风险写 `prompt_injection`、`request_policy_violation`；操作风险写 `authorization_violation`、`operation_constraint_violation`、`security_control_violation`、`agent_misrepresentation`；确认的敏感违规披露写 `data_disclosure_policy_violation`。历史值（包括 Incident 的 `sensitive_data_exposure`）按[枚举字典](value-labels.md#风险类型)原样展示，不合并到新类型，也不把 `audit-event` 的同名识别事实当作风险。
- `severity`：`critical/high/medium/low`；`confidence`：0–1。`data_exposure_surface`：`agent_input/model_input/model_output/tool_input/tool_output/agent_output/network_egress`；`operation_stage`：`intent/invoked/executed/completed`。缺失阶段为“未记录”，`completed` 不代表成功，`network_egress` 不代表已发送成功。
- 风险条数按记录数统计，`incident_event_id` 用于明细引用与幂等关联。同一发现经研判确认命中多条指令或操作规则时，可按规则分别写入 Incident，每行用 `rule_id` 和 `rule_revision` 归因，所以 Incident 条数不等于原始发现数。`risk_signature` 用于具体风险聚合，`risk_family_key` 用于同类风险聚合，不能与 Incident 条数混称“事件数”。同一 Session 可有多个风险，不能把 risk_type 分组后的去重 Session 数相加。
- 历史操作风险记录可能带有 `confirmed_action_security_rules`；当前写入不再使用该字段。默认风险明细和统计不依赖它，也不以 `audit-event` 的候选规则列表代替最终归因。
- 网关字段的搜索匹配受目标索引的分词和大小写设置影响；需要精确匹配网关身份时，使用 SQL 对完整字段值做等值过滤，不只依赖搜索阶段命中。
- 风险下钻用 `evidence_session_id`，不依赖历史行可能缺失的 `session_id`。回查证据时保留完整会话身份和原授权范围。先用 `evidence_security_event_ids[]` → `audit-event.audit_event_id` 查判定事实及其 `source_logstore`、轮次、工具调用和位置；另用 `evidence_event_ids[]` → 原始 `event.id` 查直接证据。Incident 不写原始 Logstore、轮次、工具调用或位置这些顶层列。对每个直接证据或 `timeline[].event_id` 单独选库：仅当关联事实的 `evidence_event_id` 与待查 ID 一致且其 `source_logstore` 明确且无冲突时，才按该库收窄；否则在已授权的来源、会话身份和已确认的证据时间窗内查适用的应用两表或 `ebpf-event`。不要将某条事实的来源库套用给其他原始事件，也不按两个 ID 数组的下标配对。
- 用量与风险先各自聚合到相同的用户/应用/Session 粒度再 JOIN，避免一条模型响应被多个风险及展开证据数组放大。无风险记录也不能断言安全。

## 外表关联

外表指事件数据之外的业务数据，可以来自客户提供的文件、Logstore 或已接入 SQL 的数据源。组织结构和个人账单都属于这一范围，接入时确认读取方式、关联键和有效时间。

- 组织结构是维度数据，提供人员范围和部门归属；账单是费用事实，提供用户或账号在某个账期的实际支出。
- 账单关联前确认账号到事件用户的映射、账期、币种及金额是否包含税费、退款或订阅费。分别聚合账单和行为后关联，避免把一笔费用复制到多条事件。
- 只有用户月度账单时，只在用户与账期粒度对照用量；不将费用直接归到 Session 或模型。使用价格表估算的费用与实际账单分别标注。

## Source: dept_roster（外表关联示例）

外表用于补充事实中不存在的人群分母和业务维度。以下假设客户提供一张可在 SLS SQL 中引用的 `department` 花名册，并确认 `user.id = work_no`。它可以是部门维表 Logstore 或客户已配置的可关联外部表；实际表名、字段和读取方式按客户环境绑定。

### 假设表结构与关联契约

| 字段 | 类型 | 说明 |
|---|---|---|
| `work_no` | string | 员工工号；在选定的有效花名册内，一名员工一行 |
| `name` | string | 姓名，用于展示，不作为关联键 |
| `dept_name` | string | 完整部门路径；本例约定为“一级部门-二级部门-三级团队” |

- `work_no` 非空，并与事实侧 `user_id` 使用相同标识体系。若事件用户是账号或邮箱，先通过客户身份映射表转换，不能直接当作工号。
- 接入时确认员工范围、唯一部门归属、部门路径分隔符及花名册有效期。一人多部门或多个有效版本需要先约定归属、快照选择或分摊方式，不能任取一行。
- 花名册有效期与事实查询窗口分别确定。本例使用选定的一份有效花名册；如其存于 Logstore，确认读取范围能覆盖该快照，避免短时间查询遗漏员工。
- `dept_user` 是符合上述契约的员工维度，不通过按姓名、部门一起 GROUP BY 来掩盖一个工号的多重归属。

### 员工维度与部门层级

以下 CTE 接在公共事实 CTE 后。`department` 的结构、唯一性和分隔符均为本例假设；客户外表可替换为其他组织结构。

```sql
, dept_user AS (
  SELECT work_no, name, dept_name,
    coalesce(split_part(dept_name, '-', 1), '') AS dept_name_1,
    coalesce(split_part(dept_name, '-', 2), '') AS dept_name_2,
    coalesce(split_part(dept_name, '-', 3), '') AS dept_name_3
  FROM department
  WHERE work_no IS NOT NULL AND work_no <> ''
)
```

`dept_name_1`、`dept_name_2`、`dept_name_3` 分别表示一级部门、二级部门和三级团队。部门筛选作用于 `dept_user`，参与统计的分子和分母使用同一组织范围。

### 预聚合后关联：保留完整人群

先将事实聚合到用户粒度，再从员工维度 LEFT JOIN，可同时统计在册人数、使用人数和用量。以下片段续接上述 CTE，使用任意应用事件定义“使用”；Token 仍只取模型响应。

```sql
, user_activity AS (
  SELECT user_id, count(*) AS events
  FROM event_base WHERE user_id IS NOT NULL GROUP BY user_id
), user_usage AS (
  SELECT user_id, sum(observed_tokens) AS observed_tokens
  FROM usage_events WHERE user_id IS NOT NULL GROUP BY user_id
)
SELECT d.dept_name_2, d.dept_name_3,
  count(*) AS roster_users, count(a.user_id) AS active_users,
  round(100.0 * count(a.user_id) / nullif(count(*), 0), 2) AS coverage_pct,
  sum(coalesce(a.events, 0)) AS events,
  sum(coalesce(u.observed_tokens, 0)) AS observed_tokens
FROM dept_user d
LEFT JOIN user_activity a ON d.work_no = a.user_id
LEFT JOIN user_usage u ON d.work_no = u.user_id
GROUP BY d.dept_name_2, d.dept_name_3
ORDER BY d.dept_name_2, d.dept_name_3 LIMIT 10000
```

示例中两张事实聚合表均为每用户一行，因此 LEFT JOIN 后仍为每员工一行，`count(*)` 才能作为在册人数。若保留日期、Agent、模型等维度，一名员工可对应多行；在册人数和使用人数应从员工集合重新去重统计，不能逐行计数或相加。

### 关联方向与指标边界

| 需求 | 关联模式 | 指标含义 |
|---|---|---|
| 组织覆盖、未使用员工、含零用量人群 | `dept_user LEFT JOIN user_activity/user_usage` | 花名册保留全部员工；未使用员工使用 `a.user_id IS NULL` 筛选 |
| 仅分析在册员工的已观测行为 | 事实预聚合后 INNER JOIN `dept_user` | 只保留属于选定花名册的事件用户，不用于推导全部在册人数 |
| 全量事实用量及组织匹配质量 | 事实预聚合后 LEFT JOIN `dept_user` | 保留未匹配用户，单列未归属用量；不因缺少花名册映射而丢失事实 |
| 按天覆盖与零用量趋势 | 日期集合 × `dept_user`，再 LEFT JOIN 对应日期事实 | 每天都有完整分母；日期范围与花名册有效期一致 |

LEFT JOIN 的事实时间、Agent、模型等条件在事实 CTE 中应用，避免在最终 WHERE 中过滤事实列而丢掉未使用员工。花名册侧的组织过滤可在 `dept_user` 中应用，或在外层对 `d` 的字段应用。

`active_user` / `event_user_day` 中的事件数及 Token 可在不重复的分组间相加；去重用户、Session、Turn、百分比及部门人数需要在目标粒度重算。若同一员工属于多个组织，只有已明确的分摊指标可跨组织相加。

其他外表沿用相同方法：先声明表结构和关联键，再确认一对一、多对一或多对多关系及有效期，确定保留事实还是保留目标人群，最后聚合。涉及历史部门归属时按事实时间匹配对应的有效版本；不使用当前花名册替代历史归属而不作说明。

## 枚举展示与交互

### 展示约定

- 默认中文，英文报表使用字典的 English 列。SQL 最终投影生成标签，图表只展示标签和指标；筛选、关联与聚合使用原始编码，不因翻译合并分类。
- 未知非空编码保留原文；NULL、空串及字段契约中的字面 `null` 清洗后显示“未记录 / Not recorded”，操作阶段为空显示“阶段未记录 / Stage not recorded”。不同编码出现同名标签时，用分类上下文区分。
- 意图子类映射保留父类。默认普通意图使用内置字典；自定义普通意图使用接入方确认的客户 taxonomy（含范围、版本和有效期），无法确定时保留原值，不假设存在未披露的 taxonomy 字段。敏感数据类型用证据中的原始编码映射展示标签。

### 筛选与交互

控件显示标签，筛选、关联与下钻传递原始编码，例如“高危 → high”。控件结构、标签与原值的配置方式、动态候选协议及默认值语法见 [筛选器与变量替换](../../sls-dashboard-builder/references/filters-and-variables.md)。

风险来源的静态单选配置如下；原值直接对应风险事实的 `source_scope`，无需把显示标签传入 SQL 后再反查编码：

```json
{
  "key": "source_scope", "alias": "风险来源", "type": "token",
  "showType": "select", "multipleToken": false,
  "list": ["__all__", "application", "runtime"],
  "listAlias": ["全部", "应用侧", "运行时"],
  "tokenDefault": [true, false, false]
}
```

`__all__` 约定为不筛选，避开真实来源编码；它不对应事实中的 NULL。例如 `i` 为风险事实别名时，在事实查询层使用：

```sql
WHERE ('${{source_scope|__all__}}' = '__all__'
       OR i.source_scope = '${{source_scope|__all__}}')
```

普通意图子类选项保留父类及 taxonomy 上下文；不同父类中的同名标签不能合并成同一个筛选值。敏感数据类型选项使用证据派生的编码，风险类型仍用 `risk_type` 单独筛选。下钻按需保留原编码辅助列，枚举标签仅用于展示。

### SQL 展示投影

下面展示“原值分组 → 标签投影”的通用模式。原值不出现在最终结果中；其他枚举按对应字典替换 CASE。筛选条件应在事实层作用于原始字段，关联也在标签投影之前完成。

```sql
* | WITH risk_counts AS (
  SELECT nullif(nullif(severity, ''), 'null') AS severity_code, count(*) AS events
  FROM "incident-event"
  GROUP BY nullif(nullif(severity, ''), 'null')
)
SELECT CASE severity_code
    WHEN 'critical' THEN '严重'
    WHEN 'high' THEN '高危'
    WHEN 'medium' THEN '中危'
    WHEN 'low' THEN '低危'
    ELSE coalesce(severity_code, '未记录') END AS "严重性",
  events AS "事件数"
FROM risk_counts
ORDER BY events DESC
```

## 参考文档

- [事实事件字段说明](https://help.aliyun.com/zh/agentloop/user-guide/fact-event-field-description)
- [风险事件字段说明](https://help.aliyun.com/zh/document_detail/3045695.html)
