# Multica 无侵入采集

`input_multica` 读取 Multica 已有的业务 API、Prometheus、daemon health 和日志，输出到 SLS。采集器不修改 Multica 二进制，不注入模型 SDK，也不把业务快照转换为 LLM 调用。

## 配置

启用 `privacy.includeRepositories` 后，Agent 会话按 Git 仓库过滤。单独开启的 Multica 指标、daemon 健康状态和业务快照仍按平台范围采集。工作区快照可包含名单以外的仓库信息，设置 `CollectEntityNames: false` 可关闭实体名称和工单标题采集。此时不读取日志文件、文件统计或 pprof，不采集任务诊断文本，也不重发启用仓库名单前积压的批次。

标准 Pilot：先按通常的 `installer.sh install --sls-endpoint ... --sls-project ... --sls-logstore agent-event --sls-api-key ...` 方式接入。Multica 复用安装器写入主配置的 SLS Endpoint、Project 和认证信息，默认写入同一 project 的 `multica-logs`；普通 Agent 仍写入 `agent-event`。

daemon 主机或容器上的标准 Pilot 开启 Multica 采集后，会读取已识别的本地 daemon profile，并使用其中的 `server_url` 和登录身份访问 `GET /api/workspaces`。每轮重新读取 profile 和账号可见的工作区，然后按工作区采集业务快照。无需单独填写 Token、工作区或 Kubernetes 服务地址。Pilot 需要能读取该 profile、访问 daemon 的本机健康端点，并能解析、连接和信任 profile 中的服务地址。凭证仅用于该服务的业务 API，不会写入采集记录。多个 daemon 使用同一账号时，可能重复采集同一工作区的快照。显式配置 `input_multica` 时仍沿用手工选择的数据源。

backend 开启 Multica 采集后，Pilot 在本机通过公开 API 或指标识别 Multica，默认读取已开放的 Prometheus 与 pprof 端点。指标端口取自同进程环境中的 `METRICS_ADDR`，缺省尝试 9090；pprof 使用本机 6060。自动发现使用 Multica 采集开关，无需设置 `pipeline.enabled`。

如需指定远端端点或自选数据源，将以下输入配置放入 `<dataDir>/configs/local/multica.json`，在主配置中设置 `pipeline.enabled=true`。安装参数 `--all-agents` 不会自动开启 Multica。示例中的 `CollectionMode=on` 是显式启用，省略时仍默认为 off。

```json
{
  "configName": "multica",
  "inputs": [{
    "Type": "input_multica",
    "CollectionMode": "on",
    "DetectionFailureThreshold": 3,
    "ApiBase": "https://multica.example.com",
    "TokenFile": "/credentials/multica-token",
    "WorkspaceIds": ["WORKSPACE_UUID"],
    "MetricsUrls": ["http://multica-backend:9090/metrics"],
    "IntervalSeconds": 30
  }],
  "flushers": [{
    "Type": "flusher_sls"
  }]
}
```

安装页面的“应用名前缀”也是 Multica 运行环境名。例如，安装命令带上 `--service-name-prefix multica-prod` 后，采集器会把 `multica-prod` 写入该环境的每条新记录。同一环境的所有副本使用同一个前缀。生产和测试环境写入同一 Logstore 时，分别填写 `multica-prod` 和 `multica-test`。

安装器将前缀保存到 Pilot 主配置的 `serviceNamePrefix`。独立采集器通过 `--pilot-config` 指定这份配置，或使用默认主配置。关闭 Trace 时前缀依然生效。未指定前缀时，采集器沿用 `input_multica.Instance`，缺省为 `multica`。切换前缀后，待重试的批次保留采集时的环境名。

新记录将环境名同时写入 `multica_env` 和兼容字段 `instance`。查询含有历史数据的时间段时可以继续使用 `instance`。要按 `multica_env` 过滤或聚合，可在 SLS 为该字段添加 text 类型的字段索引并开启统计。

`ApiBase` 可省略，`DaemonHealthUrls` 和 `StatFiles` 可按需添加。启用采集至少需要一个可识别的 metrics、daemon health 或公开 API 入口；仅配置日志或文件路径不能确认 Multica 正在运行。

`MaxLogBytes`（默认 1 MiB）必须严格大于 `MaxLineBytes`（默认 16 KiB），为完整日志行及其换行符留出空间；不满足时拒绝加载配置。超过单行上限的日志会分块跳过，后续正常行继续采集。

`flushers` 也可省略。继承安装器的 `--sls-api-key` 时，使用 SLS Protobuf/Bearer API Key 发送，无需开启 Webtracking。目标 `multica-logs` 需已创建，API Key 需具有其写入权限；采集器不负责创建云资源或复制仪表盘。沿用 `webtracking` 模式时，目标 logstore 才需要开启 Webtracking。本采集器支持 `apiKey` 和 `webtracking`，遇到 AK/SK 配置会拒绝启动，不会降级成无认证发送。

配置规则：

- 未指定 `Endpoint/Project` 时继承全局已解析、已启用的 SLS 目标，包含原有配置文件和环境变量的优先级。`Logstore` 默认 `multica-logs`，也可显式覆盖。
- 全局存在多个目标时，Endpoint、Project、认证和 `isCname` 均相同的候选可归并。通过 `flushers[0]` 中的 `Endpoint` 和 `Project` 可以选择唯一匹配的目标。
- 显式 `Endpoint/Project` 与全局目标完全匹配时，继承该目标的认证和 `isCname`。其他地址沿用独立的 WebTracking 配置。
- `--cms-endpoint`、`--cms-license-key` 和 `--cms-workspace` 仅用于 Trace，不参与 Multica SLS 目标或认证解析。继承的是 `--sls-project`，不是 CMS URL 中的 project。

Endpoint 接受地域域名或 HTTP(S) origin，裸域名默认 HTTPS；不要填写完整 `/track` 路径或包含 project 前缀的域名。修改主配置的目标或凭证后重启 Pilot/独立 CLI；主进程监控输入 JSON 变更并重建采集器。凭证只在发送时使用，不写入 Multica 记录、checkpoint 或待发批次。

继承 `isCname: true` 时，WebTracking 和 API Key 请求直接使用网关域名，并通过 `x-log-project` 请求头传递 SLS Project。CNAME 路由与项目域名路由分别保存 checkpoint 和待发批次。

## 开关与连续检测

采集默认 **off**。环境变量对标准 Pilot 和独立采集器均有效：

```sh
export LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE=on   # 开启检测与采集
export LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE=off  # 关闭
```

模式优先级为 **环境变量 > 输入 CollectionMode > 主配置 pipeline.multica.mode > off**，仅接受 `on/off`。`pipeline.multica.enabled=false` 或 `LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED=false` 仍优先禁止采集；`enabled=true` 不会自动将 mode 设为 on。修改服务环境变量后重启进程；输入 JSON 由 PipelineManager 监控并重建实例。

开启后每轮检查已配置的目标：有效的 `multica_*` 指标、具有 Multica 结构特征的 daemon `/health`，或具有专用 capability/setup 字段的公开 `/api/config`。普通 HTTP 200、`go_*` 指标、文件名和已安装 CLI 都不算运行证据。旧版 API 缺少可辨识字段时，需要提供 metrics 或 daemon health。

首次未识别时不采业务数据。识别成功后，连续未命中前两次继续采集以保留故障证据，默认第三次锁定停采；成功检测清零计数。`DetectionFailureThreshold` 可设为 1–30。超时、非成功 HTTP 响应和缺少特征均计为未命中，任一候选成功即可。每轮完成后等待 `IntervalSeconds`，默认 30 秒。

标准 Pilot 的首轮检测与采集在后台执行，远端请求和 SLS 确认不会阻塞 runtime 与 interceptor 就绪。停止时取消后续定时任务，并等待正在执行的单轮结束；检查点仍只在 SLS 确认后推进。

锁定后停止采集定时器、探测、采集和待发批次回放，不自动恢复。需要关闭再开启输入配置，或重启采集器。已经在执行的单轮工作会先结束。独立 sidecar 保持空闲存活，避免 Kubernetes 自动重启绕过停止状态。

探测不读取或发送业务 Token，不上传探测响应正文；单请求最多 1 秒，每轮最多 5 秒，响应最多 256 KiB，配置更小时使用较小值。激活日志给出 mode/enabled/reason/consecutiveMisses/stopped；`--once` 输出对应状态及成功/失败源数量。失败计数不跨进程持久化。

## 数据来源与权限

- **任务与业务状态**：`/api/issues`、`/api/issue-statuses`、`/api/agents`、`/api/runtimes`、`/api/agent-task-snapshot`、`/api/agents/{id}/tasks?include_usage=true`，提供状态、关联 ID、时间、重试、错误分类和已有用量。
- **自动化与汇总**：`/api/autopilots`、`/{id}/runs`、`/api/autopilots/usage`、`/api/dashboard/*`、`/api/agent-activity-30d`、`/api/agent-run-counts`，提供触发结果、配额及按天/Agent 的用量、耗时和失败汇总。
- **指标与本机健康**：已有 `/metrics` 的 `multica_*`、`go_*`、`process_*`；daemon `/health` 的活跃任务、资源等待和终态回传积压。需显式启用 Multica 的 metrics listener，并保证配置地址可达；远端不能直接访问 daemon 的 loopback 地址。
- **日志与文件**：`LogFiles` 读取已知事件及白名单诊断字段，保留脱敏后的 `log_message`、`error_message`、`error_code`、`error_stack`、`stderr`、`exit_code`；诊断文本默认最多 4 KiB，堆栈最多 8 KiB，截断通过 `log_content_truncated` 标明；`StatFiles` 只读取大小、修改时间等元数据，不读取文件正文。不展开 glob，不递归扫描。

业务 API 均使用 GET，须显式配置工作区 UUID。凭证通过 `TokenFile` 或 `TokenEnv` 提供，默认环境变量是 `MULTICA_TOKEN`；每次请求重新读取，便于轮换。账号需要相应工作区的读取权限，403 作为采集缺口记录。Metrics/health 不携带业务 Token；源 URL 不接受内嵌凭证、查询参数、fragment 或重定向。

输出使用字段白名单和凭证脱敏，不上传原始日志整行、任务 prompt/result、评论正文或任意配置环境变量。`CollectEntityNames` 默认开启，可在 Multica input 中显式设置为 false 关闭。开启时增加有限长度的名称/标题，并额外读取 `/api/projects`、`/api/workspaces/{id}`。名称和诊断文本仍可能包含用户信息，应通过 SLS 权限控制访问。

## 交付、限制与数据含义

记录采用 `schema_version=multica.v1`，以 instance/workspace/entity 和 task/issue/agent/runtime ID 关联。SLS 字段按字符串发送，数值分析需配置 long/double 索引；`observed_at` 表示采集时间，来源时间另存。

### 按执行任务关联 Agent 链路

在 Agent hook 和 Trace 采集器两端开启 Multica 采集后，Claude Code 等支持按次调用属性的 hook 会把当前执行的 `MULTICA_TASK_ID` 写为 `gen_ai.task.id`。用它将各类 span 与 Multica 的 `task_id` 关联。原先按 `multica.task.id` 查询的看板和告警需要更新。其他自定义字段仍可使用自动追加的 `multica.` 透传前缀。

启动器可以通过 `MULTICA_TASK_NAME` 提供任务名。若未提供，采集器会按工作区和任务 ID 从已有快照中查找关联工单的标题，或使用仅运行模式（`run_only`）的 Autopilot 在创建任务时记录的标题。短任务可能在下次轮询前结束，届时采集器可以刷新 `/api/agent-task-snapshot` 并按需读取 `/api/issues/{id}`，每次请求最多等待 1 秒。设置 `CollectEntityNames: false` 可关闭自动补名和按 ID 查询工单。任务引用仍可从任务快照获取。

刷新期间仍可使用上一轮已完成的快照。多个采集管道匹配同一工作区时，先查已有快照。若都未命中，再并发查询并采用首份可用的任务信息。对同一工作区的同一任务，每个管道在一轮内只补查一次，未找到或请求失败时等下一轮再试。停采后不再使用缓存或晚到的查询结果。

SLS 重试期间，同一进程可以复用同一凭据和工作区下的任务快照。采集器重启时，如果有待重发的任务或工单批次，首轮会按当前权限重新查询可见的 Agent、活跃任务、相关 Agent 的任务历史和已开启采集的工单标题。所有工作区的恢复查询共享 1 秒预算，并沿用分页及响应大小限制。查询只更新内存，SLS 仍重发原批次。超时、权限受限或任务已不在查询范围内时，Trace 可能只保留调用方传入的字段，已导出的 span 不会追补。

查到的标题仅作为 `gen_ai.task.name` 写入各类 span。无可见标题或查询失败时仍上报任务 ID，不使用评论、聊天消息或提示词补名。`LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 中显式指定的 `gen_ai.task.id` 和 `gen_ai.task.name` 优先。旧的 `multica.task.id` 输入会转换为 `gen_ai.task.id`。

#### 任务引用与委派

采集器用 `MULTICA_WORKSPACE_ID` 和 `MULTICA_TASK_ID` 匹配同一工作区的任务快照或 Agent 的任务列表。即使启动器已经提供了任务名，仍会读取直接引用。Hook 不调用 Multica API。

| Multica 来源 | Span 属性 | 采集规则 |
| --- | --- | --- |
| 任务 `id` | `gen_ai.task.id` | 本次执行的原始 ID |
| `issue_title` 或 `issue_id` 对应的可见工单标题 | `gen_ai.task.name` | 启动器提供的名称优先 |
| `attribution.delegated_from_task_id` | `gen_ai.task.reference_task_ids` | 直接委派来源，开启类型采集后对应 `delegated_by` |
| `attribution.retry_of_task_id`、`attribution.rerun_of_task_id`、`parent_task_id` | `gen_ai.task.reference_task_ids` | 依次记录直接重试来源、重跑来源和父任务，不推断执行依赖 |
| `issue_id` | `gen_ai.task.main_task.id` | 同一工单的多次执行共享工单 ID。关闭标题采集仍可记录。启动器显式指定的值优先。无工单时仅用 API 明确提供的 `main_task_id` 兜底 |

`gen_ai.task.reference_task_types` 默认关闭。要采集委派类型，在 Pilot 的 `config.json` 中合并以下配置并重启采集器。

```json
{
  "pipeline": {
    "multica": { "mode": "on", "collectReferenceTaskTypes": true }
  }
}
```

例如任务 B 由 A 委派，B 的引用 ID 为 `["A"]`，对应类型为 `["delegated_by"]`。若 C 只重跑了 B，C 的引用 ID 为 `["B"]`，省略类型数组。没有明确引用时省略两个数组。仅采集 ID 时按 ID 去重。记录类型时按 ID 和类型的组合去重，其他引用在对应位置填 `unspecified`。显式传入的引用数组优先，包括空数组，采集器不会为其拼接其他来源的类型。

`trigger_comment_id` 标识评论，`is_leader_task` 描述执行角色。采集器不会据此推断委派或主任务，也不会沿父任务链推算主任务。若启动器已知唯一主任务，可在 `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 中同时提供当前 `gen_ai.task.id` 和 `gen_ai.task.main_task.id`。

### 兼容旧版 daemon 的阶段日志

开启 Multica 采集后，同一容器或主机上的 Pilot 会在其运行用户的目录中自动发现 daemon 并直接读取本地日志。HTTP 请求和任务与 Issue 等 backend 日志可通过现有的 `LogFiles` 采集，前提是对应日志文件已在 Pilot 所在环境可读。

Multica v0.6.0 等版本的本地 `daemon.log` 只有时分秒。Pilot 会保留 `phase_elapsed_ms`、`total_elapsed_ms` 和文件读取位置，并在缺少完整日志时间时留空 `source_time`。

Kubernetes 中未提供 Pod IP 时，Pilot 会从容器的 `/etc/hosts` 匹配本机 hostname。也可通过 Downward API 给采集器容器注入 Pod 元数据。采集器优先使用有效的 `POD_NAME`，缺省时取系统 hostname。配置了自定义 hostname 时，给采集器注入 `metadata.name`，同一个 Pod 的指标、日志和火焰图就能按相同的名字筛选。

```yaml
env:
  - name: POD_NAME
    valueFrom: {fieldRef: {fieldPath: metadata.name}}
  - name: POD_UID
    valueFrom: {fieldRef: {fieldPath: metadata.uid}}
  - name: POD_IP
    valueFrom: {fieldRef: {fieldPath: status.podIP}}
```

本 Pod 的 metrics、health、pprof 和自动发现的 daemon 日志 使用来源 Pod 标签。通过 Service 采集远端端点时，采集器将自己的身份记录在 `collector_pod_*` 字段。工作区业务快照也采用采集器身份，按 workspace 和业务实体统计。历史无标签记录可纳入全部来源的查询，按具体 Pod 下钻时仅选有对应标签的记录。

Prometheus 查询应按部署、来源 Pod 和指标标签分别对 Counter 求增量，再跨 Pod 求和。计算集群 P95 时先合并相同桶边界的增量。Gauge 在每个时间桶先取各 Pod 的最新值，再根据指标语义汇总。SLS 字段索引需为用到的 Pod 标签和日志标识启用统计。

每源先原子保存过滤后的批次到 `<stateDir>/<configName>.<destinationHash>.multica-pending/`，收到 SLS ACK 后再推进 checkpoint 并删除批次。checkpoint 与待发批次均按 Endpoint、Project、Logstore 隔离，切换目标从新状态开始，不将旧批次重放到新目标；改回原目标可继续其待发批次。旧版不含目标标识的状态文件保留在磁盘，但不会自动采用，升级后日志可能重新采集。重试沿用 event_id，分包部分成功时可能重复，查询需按 event_id 去重。StateDir 应持久化，不能由两个进程共用同一 configName/stateDir。

默认超时 10 秒，每页 100 条、最多 10 页，单响应最多 4 MiB，每轮日志最多 1 MiB，单行最多 16 KiB。达到分页上限标记 `truncated=true`，响应超限记录 `response_too_large`；各源独立处理错误。轮询串行执行，不重叠。超长日志行会丢弃并计数，轮转时不保证补采已移走文件的未读尾部。

快照行数不等于任务数：按实体取最近成功且未截断的 snapshot_id，同一任务的活动快照和历史记录按 task_id 去重。缺失字段不补零；原生汇总可能延迟，历史任务只覆盖配置允许的分页范围。

Prometheus counter 要处理相邻采样差分与进程重启；histogram bucket 是累计值。`multica_llm_request_total` 是用量上报计数，不能当作模型网络请求数。全局指标不能反推出工作区归属；费用是来源上报值，不代表账单。

本采集器不抓取 trace；外部 CLI 内部未暴露的 Token 刷新或限流过程不可见。文件大小和请求耗时的相关性不能证明具体调用栈原因，可使用下述 pprof 火焰图进一步定位。

## 可选 pprof 火焰图

自动发现的 backend 会采集 CPU 和 allocs。如需覆盖地址、采样间隔或类型，可以显式配置 `input_multica`：

```json
{
  "PprofBaseUrl": "http://127.0.0.1:6060",
  "PprofTypes": ["cpu", "allocs"],
  "PprofIntervalSeconds": 900,
  "PprofCpuSeconds": 30,
  "PprofAllocsSeconds": 10,
  "PprofSourceVersion": "DEPLOYED_MULTICA_VERSION",
  "PprofPodName": "BACKEND_POD_NAME"
}
```

`PprofBaseUrl` 只接受 origin；采集器请求 `/debug/pprof/profile?seconds=30` 和 `/debug/pprof/allocs?seconds=10`，不向该端点发送业务 Token。此能力同样受默认 off、Multica 特征检测和连续失败停采控制；单独设置 pprof 地址不足以激活采集。端点必须已由 Multica 暴露，采集器不会修改服务配置。

每种 profile 默认 15 分钟一次，间隔可设 300–86400 秒；CPU 采样 1–60 秒，allocs 采样 1–30 秒。采样在常规业务采集后串行执行，采样当轮会增加约 40 秒耗时；不与另一采样轮重叠。失败后按 60/120/240/300 秒退避。端点有超时、压缩与解压后大小限制，默认各 16 MiB，可用 `PprofMaxBytes` 调低。只保留栈帧及权重，不上传 profile 的任意标签和注释；原始二进制不落盘。

输出为 `pprof_profile_chunk`：每段最多 1800 ASCII 字节，按 `profile_id`、`profile_part_index` 拼接得到 Flamebearer JSON，可用于 SLS 火焰图。`profile_sha256` 校验完整性；查询应仅采用段数完整的 profile，并按 `profile_end_ms` 选择最新一次。`profile_total/profile_unit` 对 CPU 是采样次数，对 allocs 是采样窗口内估算分配字节；不代表存活内存或泄漏。`profile_metadata_source` 标明时间来自原生 pprof 或采集器时钟，版本来自显式配置，本地 profile 的 Pod 默认取自系统 hostname，也可通过 `PprofPodName` 指定目标。

成功送达 SLS 后持久化下次采样时间；发送失败复用已有批次，不重复抓取。同样需要持久化 StateDir。pprof 没有样本时如实报告零权重，不生成虚假栈；旧版端点不支持增量 allocs、没有采样时长时报告 `pprof_missing_interval`。启用后需要为 `profile_*`、`source_version`、`pod_name` 配置 SLS 字段索引。

## 独立运行与验证

```sh
npx esbuild src/pipeline/input/multica/cli.ts --bundle --platform=node --target=node22 --format=cjs --outfile=dist/multica-collector.cjs
node dist/multica-collector.cjs --config /config/multica.json --state-dir /state
# 指定安装器生成的主配置（默认读取 ~/.loongsuite-pilot/config.json 或 AGENT_DATA_COLLECTION_CONFIG）
node dist/multica-collector.cjs --config /config/multica.json --pilot-config /config/pilot-config.json --state-dir /state
# 单轮检查；任一采集源失败返回非零，未识别环境在 JSON 状态中显示
node dist/multica-collector.cjs --config /config/multica.json --state-dir /state --once
npm run typecheck
npx vitest run tests/unit/pipeline/multica tests/unit/pipeline/pipeline-manager.test.ts tests/unit/core/config-loader.test.ts
```
