# Trace 输出

[English](../trace-output.md) | 简体中文

Trace 输出会将 GenAI 活动导出为 OpenTelemetry Trace。适用于在 Trace 或 APM 后端中分析会话、轮次、模型调用和工具调用。

Trace 输出和日志输出是分开的。SLS、JSONL、HTTP 接收事件记录；OTLP Trace 输出会将这些记录转换为 Trace spans。

## Codex 子 Agent

Codex 按实际子 session/turn 独立缓冲和导出，确认父工具上下文后生成
`父 AGENT → 委派 TOOL → 子 AGENT → 子 STEP → LLM/TOOL`。子虚拟 ENTRY
透明，LLM/TOOL 使用日志预留的实际 Span ID，session/turn/step 不改为父值。
父 turn 完成不关闭后台子工作，也不延长工具时间；同一 Trace 可以跨多个 session。
未确认挂载或已独立输出的轮次保留独立根结构，不重发旧 Span 冒充更新。

incoming invocation 随实际工作传播，outgoing invocation 仅属于对应委派工具，
不会复制到同 turn 的所有 Span。标准模型/工具事件在转换入口兼容短名；
Agent invoke/result 是审计事件，不额外生成 Span、STEP 或 token。
启用 OTLP 时，待终态 Codex 轮次保存在 `logs/codex-pending-turns/`，输入
checkpoint 等待持久接收，退出不导出半轮。确认记录保留最近 10,000 轮；网络
回执不确定时仍可能重试相同稳定 ID。journal 读失败阻止启动，写失败后需修复
存储并重启，从最后持久游标恢复。Codex 的 SLS/HTTP 日志发送等待实际网络成功回执，
而非仅进入内存队列，才允许保存输入游标；失败会冻结共享 checkpoint，修复输出后
需重启恢复。多目标部分成功或回执不确定仍可能重发相同 ID，不能保证恰好一次。
校验器按各 AGENT 自身执行范围检查身份、步骤和用量，允许异步子工作晚于父工具结束。
源码能力与安装态、云端验收分开，见[Codex 验证记录](codex-subagent-verification.md)。

## 通用 OTLP Trace 输出

```json
{
  "collectTrace": true,
  "serviceName": "my-agent-service",
  "otlpTrace": {
    "endpoint": "https://otel-collector.example.com",
    "headers": {
      "Authorization": "Bearer token"
    },
    "resourceAttributes": {
      "deployment.environment": "prod"
    },
    "debug": false,
    "turnIdleTimeoutMs": 300000
  }
}
```

| 配置项 | 说明 |
|--------|------|
| `collectTrace` | Trace 上报总开关。 |
| `serviceName` | 所有 Agent、OTLP 后端和 SLS 后端共用的唯一 `service.name`。 |
| `otlpTrace.endpoint` | OTLP HTTP base URL。如果路径未以 `/v1/traces` 结尾，Pilot 会自动追加。 |
| `otlpTrace.headers` | 发送到 OTLP endpoint 的请求头。 |
| `otlpTrace.serviceName` | 兼容原有行为的 Trace 服务名基础值，Pilot 会追加 `-<agentType>`；顶层 `serviceName` 优先并关闭该后缀。 |
| `otlpTrace.resourceAttributes` | 额外 OpenTelemetry resource attributes。 |
| `otlpTrace.debug` | 开启 Trace 转换 debug 本地输出。 |
| `otlpTrace.turnIdleTimeoutMs` | turn 级 Trace 聚合空闲超时，默认 `0`（禁用）。被原生结束观察器覆盖的 Hermes 轮次等待实际调用结束，即使配置超时也不会提前关闭。缓冲超过阈值时输出一次诊断，包含待处理记录数和缓冲年龄。旧插件或未覆盖调用保留原有的已配置空闲兜底。 |

Hermes 通过实际调用结束收口，包括跳过原生结束 hook 的提前返回、失败和取消路径。
正常结束 hook 和调用结束观察不会重复发送结束记录；同一 session 的其他活动调用继续采集。
调用归属跟随本次原生调用中的压缩 session id 轮换。只有实际被观察器覆盖的 turn 才会携带私有字段
`agent.hermes.native_run_observer: true`，仅有 `realtime-v1` 不能证明具备该能力。
原生入口暂不可用时，插件只诊断一次，并以五秒退避延迟重试。未覆盖调用保留旧空闲行为，仍可能截断迟到数据；
只更新 collector 不会修好仍在运行的旧插件。更新插件后需重新启动 Hermes 宿主进程，使其加载新插件。

活动 turn 不设置强制按时长结束的上限，以免再次丢弃后续工具和模型事件。
在现有缓冲数量上限内，待处理缓冲数和 `oldest_buffer_age_ms` 可通过 `pilot_trace_runtime` 状态快照观察。
在 Linux 同一 PID 命名空间内，新插件记录宿主进程身份。collector 确认进程已退出且缓冲
空闲至少五分钟后，再等待至少一分钟，并核对该进程全部现存日志分段的已持久化采集游标与文件末尾。
尚未追平时触发正常采集并在后续周期复查，不等待其他来源的输出背压。已消费的旧分段仍可回收；
有待恢复轮次时保留已退出进程的最后分段，直到轮次导出或确认已由正常结束记录持久化。
确认来源已追平后才导出已完成的 Span，附加
`agent.hermes.collection.incomplete=true` 和 `agent.hermes.collection.end_reason=producer_process_exited`。
没有配对结果的请求或工具调用仍不会伪造完整 Span。源文件缺失、读取失败、存在半行、采集器停用或
输出尚未接收时保留待处理数据。旧插件未记录进程身份、跨 PID 命名空间、非 Linux 或
进程身份无法确认时不会采用此兜底。此检查基于当前进程拥有的文件，不证明其他进程不会继续同一 turn。
journal 能保留待处理数据供 collector 重启恢复，
但不保证整个采集与上报链路 exactly-once。
恢复来源索引和内存外待恢复轮次各有 10,000 轮上限，每轮最多跟踪 16 个来源；超限会告警并保留
Hermes 原始来源直至 collector 重启，避免把来源不确定误判为已消费。

OpenClaw 使用 `agent_end` 观察结束，保留 `llm_output` 的采集边界，不注册可改写回答的
`before_agent_finalize`。注册后者会让支持该能力的宿主缓冲回复直到轮末，影响首次可见回复时间。
更新该插件后也需重新启动宿主进程，已有监听器不会因磁盘文件更新而自动消失。

环境变量：

| 环境变量 | 说明 |
|----------|------|
| `LOONGSUITE_PILOT_COLLECT_TRACE` | 设置为 `false` 或 `0` 可关闭 Trace 上报。 |
| `LOONGSUITE_PILOT_SERVICE_NAME` | 所有 Agent 和上报后端共用的唯一服务名。 |
| `LOONGSUITE_PILOT_OTLP_ENDPOINT` | OTLP Trace endpoint。 |
| `LOONGSUITE_PILOT_OTLP_HEADERS` | OTLP 请求头 JSON 字符串。 |

## 自定义 Span 属性补齐

`otlpTrace.spanEnrichers` 显式指定可信本地 `.mjs` 插件，可根据完整的
`gen_ai.tool.*` 属性推导 `gen_ai.skill.*`。它也适用于 CMS/ARMS 或托管 Trace
目标，无需额外配置通用 OTLP endpoint。

```json
{
  "otlpTrace": {
    "spanEnrichers": ["$PILOT_DATA/span-enrichers/tool-skill.mjs"]
  }
}
```

插件默认导出包含同步 `enrich(span, context)` 方法的对象。例如：

```js
export default {
  enrich(span, context) {
    const attrs = span.attributes;
    if (attrs['gen_ai.span.kind'] !== 'TOOL') return;
    if (attrs['gen_ai.tool.name'] !== 'exec') return;
    const raw = attrs['gen_ai.tool.call.arguments'];
    if (typeof raw !== 'string') return;
    const args = JSON.parse(raw);
    if (typeof args.command !== 'string' || !args.command.startsWith('npm test')) return;
    return {
      'gen_ai.skill.name': 'run-tests',
      'gen_ai.skill.id': 'run-tests',
      'gen_ai.skill.version': '1.0',
    };
  },
};
```

执行顺序：`事件转换 → 内置属性补齐 → 自定义 enrichers → debug/失败记录和 OTLP 导出`。
此接口是 Pilot 的导出前转换接口，不是 OpenTelemetry `SpanProcessor.onEnd`；
Pilot 创建新的导出视图，不通过插件修改已结束的 SDK Span。

- `span` 提供只读的 `name`、`traceId`、`spanId`、`attributes`；属性数组也只读。
  `context` 提供只读的 `agentType` 和最终 `serviceName`。不提供原始事件、SDK Span 或 resource 修改接口。
- 返回属性对象或 `undefined`。支持字符串、有限数值、布尔值及同类型数组；
  数组可包含 `null`/`undefined`。不支持嵌套对象、删除属性和异步回调。
  无效补丁整体忽略。多个插件按配置顺序执行，后者能读取前者的结果，同名属性后者覆盖前者（包括内置属性）。
- 支持绝对路径、`~/`、`$PILOT_DATA/`（实际数据目录），相对路径以 `config.json`
  所在目录为基准。最多 16 个插件，真实路径去重，不自动扫描目录。
- 首次转换时加载一次，修改插件后需要重启 Pilot。模块加载等待上限为 5 秒；
  加载失败、无效导出或回调抛错不会阻止正常 trace 导出。回调错误每个插件仅告警一次，
  不记录可能含敏感参数的异常文本。`forceFlush`/`shutdown` 等 SDK 生命周期方法不调用。
- 插件仅能读取采集和隐私配置允许保留的属性，无法恢复缺失或已脱敏内容。
  不同服务名的后端可能分别转换同一轮次，插件应使用无副作用、快速的属性映射。
- 插件与 Pilot 同进程运行，只加载可信代码。超时不取消模块执行，也无法打断同步死循环；
  只读快照和异常捕获不是安全沙箱。新增属性不会再经过输入侧脱敏，请勿重新引入敏感内容。

## ARMS/CMS 兼容 Trace 输出

Pilot 也支持 CMS 风格的 Trace 配置：

自定义域名上报配置见 [CMS Trace Project 路由](cms-trace-routing.md)。

```json
{
  "collectTrace": true,
  "cms": {
    "licenseKey": "your-license-key",
    "endpoint": "https://your-arms-endpoint/v1/traces",
    "workspace": "your-workspace",
    "debug": false
  }
}
```

环境变量：

| 环境变量 | 说明 |
|----------|------|
| `LOONGSUITE_PILOT_CMS_LICENSE_KEY` | CMS 或 ARMS license key。 |
| `LOONGSUITE_PILOT_CMS_ENDPOINT` | CMS 或 ARMS Trace endpoint。 |
| `LOONGSUITE_PILOT_CMS_WORKSPACE` | workspace header 值。 |

## 多 Trace 后端

Trace 导出会把**同一批**转换后的 span **同时**发往**所有**已配置的后端(转换一次,导出时扇出)。后端来自以下配置的并集:

- `otlpTrace`(通用 OTLP,用户配置)
- `cms`(ARMS/CMS 简写,用户配置)
- `innerTrace.otlp[]` 与 `innerTrace.cms[]`(托管后端,见下)

> **行为变更提示:** `otlpTrace` 与 `cms` 现在是**叠加(并集)**关系,不再互斥。旧版本中同时配置两者只会使用 `otlpTrace`;升级后 span 会**同时**投递到两者——如不希望重复投递,请检查配置。

后端会按"规范化 URL + 完整请求 headers"**去重**,因此把同一个后端列两遍(例如既作为用户后端又作为托管后端)只会导出一次;URL 相同但鉴权 header / workspace / license 不同的两个后端会被视为不同后端各自保留。

共享 vs 单后端设置(span 按不同 `service.name` 各转换一次):

- **所有后端共享:** `resourceAttributes`、`resourceAttributeKeys`、`spanAttributePassthroughPrefixes`、`maxExportBatchBytes`、`turnIdleTimeoutMs`。
- **每后端独立:** endpoint URL、headers、compression,以及 `service.name`(见下文——用户后端与托管后端可不同)。

某个后端失败会被隔离——不会阻塞健康后端,其失败 span 会单独落盘到 `~/.loongsuite-pilot/logs/otlp-failed/<服务>-<Agent>__<后端名>-YYYY-MM-DD.jsonl`。

### 托管后端(`configs/inner/data_config.json`)

托管/受管部署可通过 `~/.loongsuite-pilot/configs/inner/data_config.json`(与托管 SLS endpoint 复用同一文件)下发额外的 trace 后端。这些后端会**追加**到用户在 `config.json` 中配置的后端之上:

```json
{
  "sls": [ /* 托管 SLS endpoint(不变) */ ],
  "serviceNamePrefix": "managed-service",
  "otlp": [
    {
      "name": "team-collector",
      "endpoint": "https://collector.internal:4318",
      "headers": { "x-token": "..." },
      "compression": "gzip"
    }
  ],
  "cms": [
    {
      "name": "managed-arms",
      "endpoint": "https://proj-xxx.../apm/trace/opentelemetry",
      "licenseKey": "...",
      "workspace": "...",
      "project": "..."
    }
  ]
}
```

| 字段 | 适用 | 说明 |
|------|------|------|
| `serviceNamePrefix` | 顶层 | **所有**托管后端的 service name 前缀——trace(`otlp[]`/`cms[]`,作为 `service.name`)与 log(`sls[]`,作为 `__service_name__` tag)——用于与用户后端区分。可选;省略时回退到用户的 `serviceNamePrefix`(即不做区分)。用户配置的顶层 `serviceName` 会覆盖此前缀。 |
| `otlp[].name` / `cms[].name` | 两者 | 用于日志与失败日志文件名的标签。可选(默认 `inner-otlp-<i>` / `inner-cms-<i>`)。 |
| `otlp[].endpoint` | otlp | OTLP HTTP 基础 URL(自动补 `/v1/traces`)。 |
| `otlp[].headers` | otlp | 请求 header(如鉴权 token)。 |
| `otlp[].compression` | otlp | `gzip`(默认)或 `none`。 |
| `cms[].endpoint` | cms | ARMS/CMS trace endpoint。 |
| `cms[].licenseKey` | cms | 作为 `x-arms-license-key` 发送。 |
| `cms[].project` | cms | 作为 `x-arms-project` 发送。省略时从 endpoint 域名提取。 |
| `cms[].workspace` | cms | 作为 `x-cms-workspace` 发送。 |

每个 `cms[]` 条目会展开为一个带 `x-arms-*` / `x-cms-*` header 的 OTLP 后端;只要存在 CMS 后端,就会附加 `acs.arms.service.feature=genai_app` 资源属性(如上所述为共享)。此处设置 `serviceNamePrefix` 后,托管后端会以 `<serviceNamePrefix>-<agent>` 上报,用户后端仍用用户前缀;此时 span 会按不同 `service.name` 各转换一次(通常两次——用户与托管)。如果用户设置了顶层 `serviceName`，所有用户与托管后端都会改用这个唯一值。托管配置格式错误(例如 `otlp`/`cms` 写成非数组)会被忽略,而不会导致采集失败。

## 后端接入示例

### Jaeger

[Jaeger](https://www.jaegertracing.io/) 原生支持 OTLP 数据接收。使用 v2 镜像快速搭建本地环境：

```bash
docker run -d --name jaeger \
  -p 16686:16686 \
  -p 4317:4317 \
  -p 4318:4318 \
  cr.jaegertracing.io/jaegertracing/jaeger:2.19.0
```

> **注意：** Pilot 使用 HTTP/protobuf 协议进行 OTLP 导出（端口 4318）。端口 4317（gRPC）仅为其他可能需要的工具暴露。

配置 Pilot：

```json
{
  "collectTrace": true,
  "otlpTrace": {
    "endpoint": "http://localhost:4318",
    "serviceName": "loongsuite-pilot"
  }
}
```

或通过环境变量：

```bash
export LOONGSUITE_PILOT_OTLP_ENDPOINT=http://localhost:4318
export LOONGSUITE_PILOT_COLLECT_TRACE=true
```

打开 [http://localhost:16686](http://localhost:16686)，选择 service name 查看 Trace。

### Langfuse

[Langfuse](https://langfuse.com/) 是一个 LLM 可观测平台，原生支持 OTLP 接入，提供成本追踪、Token 用量、Prompt/Completion 内容等 LLM 专属视图。

**1. 启动 Langfuse（自部署）：**

```bash
mkdir -p ~/langfuse && cd ~/langfuse
curl -sLO https://raw.githubusercontent.com/langfuse/langfuse/v3.187.0/docker-compose.yml

# 生成随机密钥（生产环境请勿使用占位符）
umask 077
cat > .env << EOF
NEXTAUTH_SECRET=$(openssl rand -base64 32)
SALT=$(openssl rand -base64 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
LANGFUSE_INIT_ORG_NAME=MyOrg
LANGFUSE_INIT_PROJECT_NAME=loongsuite-pilot
LANGFUSE_INIT_PROJECT_PUBLIC_KEY=pk-lf-my-public-key
LANGFUSE_INIT_PROJECT_SECRET_KEY=sk-lf-my-secret-key
LANGFUSE_INIT_USER_EMAIL=admin@example.com
LANGFUSE_INIT_USER_NAME=admin
LANGFUSE_INIT_USER_PASSWORD=$(openssl rand -base64 16)
TELEMETRY_ENABLED=false
EOF

docker compose up -d
```

> **安全提示：** 上述 `.env` 文件会自动生成随机密钥。`umask 077` 确保文件仅当前用户可读。启动服务前请检查生成的 `.env` 文件，并记录生成的登录密码。

**2. 配置 Pilot：**

Langfuse OTLP endpoint 需要 Basic 认证，格式为 `Base64(public_key:secret_key)`。推荐通过环境变量配置，避免将凭证写入配置文件：

```bash
LANGFUSE_AUTH=$(printf '%s' 'pk-lf-my-public-key:sk-lf-my-secret-key' | base64 | tr -d '\n')

export LOONGSUITE_PILOT_COLLECT_TRACE=true
export LOONGSUITE_PILOT_OTLP_ENDPOINT=http://localhost:3000/api/public/otel
export LOONGSUITE_PILOT_OTLP_HEADERS="{\"Authorization\": \"Basic $LANGFUSE_AUTH\"}"
```

Pilot 会将 Trace 发送到 `http://localhost:3000/api/public/otel/v1/traces`（`/v1/traces` 后缀自动追加）。

也可以添加到 `~/.loongsuite-pilot/config.json`（不推荐在共享或版本控制环境中使用）：

```json
{
  "collectTrace": true,
  "otlpTrace": {
    "endpoint": "http://localhost:3000/api/public/otel",
    "headers": {
      "Authorization": "Basic <base64-encoded-credentials>"
    },
    "serviceName": "loongsuite-pilot"
  }
}
```

打开 [http://localhost:3000](http://localhost:3000)，进入 **Traces** 页面查看 Agent 会话，包括模型名称、Token 用量和费用详情。

> **注意：** Langfuse 使用 HTTP 接收 OTLP 数据，不支持 gRPC（端口 4317）。LLM 消息内容会包含在 Trace 中。

## Token 用量聚合口径

Pilot 会在 OTLP Trace 的两个层级上记录 Token 用量：

- 每个 `LLM` span 记录一次模型调用的用量。
- 父级 `AGENT` span 记录整个 Agent turn 的汇总用量，其 Token 值等于所有 `LLM` 子 span 的用量之和，并不代表额外用量。

这样既能保留单次调用明细，也能直接查看 turn 级总量。但是，如果后端通过汇总 Trace 中所有 span 的用量来计算总数，同一批 Token 就可能被计算两次。例如，Langfuse 的 Trace Header 可能会把 `AGENT` 汇总值和所有 `LLM` 子级值相加。

查询 Token 用量时，应统一使用一个层级：

- 查看单个 Agent turn 的总用量时，以 `AGENT` span（`gen_ai.span.kind = AGENT`）为准。
- 分析单次模型调用时，只汇总 `LLM` span（`gen_ai.span.kind = LLM`）。
- 不要将 `AGENT` span 的用量和其下级 `LLM` span 的用量再次相加。

这个注意事项只影响会跨 Span 层级聚合的 OTLP Trace 后端。SLS、JSONL、HTTP 输出以及内置状态栏消费的是事件记录，不会同时汇总 Trace 父子两个层级。

## Trace 中的内容采集

Trace span 可能包含 Prompt、回答、工具参数和工具结果等敏感内容。敏感或团队统一管理的环境建议开启脱敏：

```json
{
  "mask": {
    "mode": "all"
  }
}
```

完整规则和边界见[数据脱敏](masking.md)。

## 自定义 Span 属性

有两类额外属性可以附加到 trace span 上：

**1. Git/工作区属性（自动）**：当 agent 上报了工作目录时，span 会自动带上 `workspace.path`（agent 运行的绝对工作目录 / 进程 cwd），以及由本地 git 仓库推断的 `git.repo`、`git.branch`、`git.domain`、`workspace.current_root`。`workspace.path` 与 git 无关、始终会带上；而 `git.*` 和 `workspace.current_root` 需要该目录是 git 仓库才会出现。这些字段**同时也会**出现在 event log（SLS / JSONL）中。

**2. 用户自定义属性**：从三个来源给 span 附加任意键值对，优先级 **config < env < 文件**。与上面的 git 字段不同，这些**只写入 trace span**（不进 event log / SLS / JSONL）：

- `config.json` → `globalSpanAttributes`（启动时读一次）：

  ```json
  { "globalSpanAttributes": { "team": "infra", "deployment.env": "prod" } }
  ```

- 环境变量 `OTEL_SPAN_ATTRIBUTES`（OTel 格式，启动时读一次）：

  ```bash
  export OTEL_SPAN_ATTRIBUTES="team=infra,deployment.env=prod"
  ```

- 可变文件 `~/.loongsuite-pilot/span-attributes.json`（`{"key":"value"}`），改动后会被重新读取，无需重启。推荐用 CLI 管理（而非手动编辑）：

  ```bash
  loongsuite-pilot span-attr set release 2026.07
  loongsuite-pilot span-attr set oncall alice
  loongsuite-pilot span-attr list
  loongsuite-pilot span-attr unset oncall
  loongsuite-pilot span-attr clear
  ```

说明：
- 值均为字符串。文件改动会在下一个处理周期生效（受采集轮询间隔约束，约 30s），并非即时。
- key 会原样作为 span 属性名。**请避免以 `agent.` 开头**及其它保留前缀（`gen_ai.`、`git.`、`workspace.`、`event.`、`trace_`、`user.`、`cost_`）——这类 key 会被跳过。
- 属性为 fill-only，绝不覆盖 span 已有属性。

**3. 按次调用的自定义属性。** 在启动 Agent 时给子进程设置环境变量。开启 Trace 且对应 Hook 或插件生效后，Pilot 会自动将本次调用显式传入并通过校验的属性写入 Span。无需配置 `spanAttributePassthroughPrefixes`。

- 宿主进程在 agent 子进程上设置 `LOONGSUITE_PILOT_SPAN_ATTRIBUTES`（可用 `key=value,key=value` 或单个 JSON 对象）。agent 的 hook/plugin 在启动时解析它，并把这些键值对作为顶层字段写入它产出的每条 record，因此每次调用都带上各自的值。

  ```bash
  # 由启动器在每次 agent 调用时设置
  export LOONGSUITE_PILOT_SPAN_ATTRIBUTES="multica.issue.id=AGE-992,multica.user.id=staff"
  ```

**升级说明。** 旧版本只把匹配前缀的普通属性写入 Span。新版本会导出环境变量中所有通过校验的自定义属性，即使列表为空或只配置了部分前缀。请只传入要上报的属性。前缀列表仍可选取插件原生字段，也适用于缺少来源标记的旧记录。请同步更新采集器和 Hook 或插件。

**按次调用传入 JSON。** 标题中有逗号或一次需要传递多个依赖时，可以把环境变量设为 JSON 对象。已有的 `key=value,key=value` 写法仍然有效。请仅在目标进程上设置这些值。

```sh
LOONGSUITE_PILOT_SPAN_ATTRIBUTES='{"agentcore.task_id":"T1","agentcore.task_name":"Review, test","agentcore.subtask_id":"B3","agentcore.subtask_depends_on":["B1","B2"]}' your-agent
```

Hook 和插件将字符串数组编码一次。示例中 `agentcore.subtask_depends_on` 的值是字符串 `["B1","B2"]`。已编码的数组字符串保持原样。JSON 输入上限为 65,536 个字符。依赖列表上限为 16,384 个字符。超过采集容量时，相关属性可能被省略，保留的字段维持原值。

显式传入的 `request.model`、`provider.name` 等自定义属性在事件和 Span 中保留原名，不参与模型及供应商推断。Pilot 不从 `agentcore.*` 推导 `gen_ai.task.id`，Span Kind 和父子关系保持不变。

**支持范围。** Claude Code、Codex、DSH、OpenClaw、OpenCode、Pi 和 Qoder CLI 支持上述自定义属性和纳管任务属性透传。使用隔离的 Codex 运行目录时，启动器也需要为该目录启用 Pilot Hook。Hermes 暂不支持按轮透传任务属性，共享 Gateway 的进程环境无法区分每一轮。其原有采集和身份配置保持不变。

格式错误的 JSON 会被忽略，避免将字符串内的片段误当成属性。Qoder CLI 支持[任务引用数组和启动阶段](./configuration.md#qoder-cli-任务启动阶段)。请在同一对象中传入 `gen_ai.task.id`、`gen_ai.task.reference_task_ids` 及可选的对应类型 `gen_ai.task.reference_task_types`。这些引用字段保持为有序字符串数组。

**Multica 任务属性。** 开启 [Multica 采集](./multica-observability.md) 后，Pilot 会在各类 span 上写入 `gen_ai.task.id`，并在有可用标题时写入 `gen_ai.task.name`。原先按 `multica.task.id` 查询的看板和告警需要更新。启动器可在 `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 中显式指定这两个任务属性，无需配置透传前缀。

**按次调用的标准身份属性。** `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 还支持 `gen_ai.session.id` 和 `gen_ai.user.id` 两个标准身份属性。

  ```bash
  export LOONGSUITE_PILOT_SPAN_ATTRIBUTES="gen_ai.session.id=session-123,gen_ai.user.id=user-456"
  ```

- 它们会转换为 event log 中的标准身份字段（`gen_ai.session.id` 和 `user.id`），并成为所有类型 trace span 上的标准属性（`gen_ai.session.id` 和 `gen_ai.user.id`）。无需配置 `spanAttributePassthroughPrefixes`。
- 显式按次调用身份的优先级高于已配置的 user id 和 agent 原生身份；原生 turn id 和 step id 不变。
- OpenCode、Claude Code、Qoder/Qoder-CN 和 OpenClaw 支持两个身份字段。Pi 和 DSH 仅支持通过 `gen_ai.user.id` 覆盖本次调用的用户 ID，保留原生会话 ID。Codex 和 Qwen Code CLI 仍会拒绝这两个保留 key。
- Hermes 额外支持按次调用的 `gen_ai.user.id`。对于 OpenClaw 和 Hermes，最终 user id 的优先级为：`LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 中显式配置的 `gen_ai.user.id` → `LOONGSUITE_PILOT_USER_ID` / `LOONGSUITE_USER_ID` → channel 原生 `senderId` / `sender_id`（通过 invocation transport field 传递，因此高于 collector 配置的 user id）→ collector 配置的 user id → producer 插件配置 / hostname fallback。标准安装中，collector 与插件 fallback 通常读取同一份 `config.json`。
- 其他已支持 Agent 保持通用优先级，不会将 Agent 原生身份提升到 collector 配置的 user id 之前。
- 除上述任务和身份属性之外，其他 `gen_ai.*` 和 `user.*` 字段仍为保留字段并会被丢弃。

**OpenCode 内置属性（`opencode.message.id`）。** OpenCode 插件会在其 `llm.request`、`llm.response`、`tool.call`、`tool.result` 记录上自动打上 `opencode.message.id`（opencode 的 assistant 消息 id）——无需启动器 env 变量。要让它出现在 span 上，只需列出 `opencode.` 前缀；随后它会出现在 ENTRY / AGENT / STEP / LLM / TOOL span 上（LLM、TOOL 取各自记录的值，ENTRY / AGENT / STEP 取 turn 级值）：

  ```json
  { "otlpTrace": { "spanAttributePassthroughPrefixes": ["opencode."] } }
  ```

说明：
- 与来源 #2（仅 span）不同，透传属性是普通的顶层 record 字段，因此会**同时**出现在 event log（SLS / JSONL）和 trace span 上——与 git 字段行为一致。
- 除上述任务和身份属性外，保留前缀 key（`gen_ai.`、`git.`、`workspace.`、`event.`、`trace_`、`user.`、`cost_`、`agent.`）以及敏感命名（token/secret/password/…）会被 hook 丢弃。请使用 `multica.*` 等专用命名空间。
- Hook 和插件解析环境变量时会跳过 `span_id`、`parent_span_id`、`resourceAttributes`、`tool.result.status` 等结构字段，以及以 `error.`、`host.`、`service.` 开头的字段。自定义属性不能修改 Span 的父子关系。
- 其他事件顶层字段仍按现有规则处理。普通自定义属性还支持 Qoder CN 和 Qwen Code CLI。
- Codex 会在 `UserPromptSubmit` 时保存这些进程级属性（以 `Stop` 作为 fail-open 兜底），并按 session 与 turn 关联到 transcript 记录，避免同一个 session 被不同调用恢复时沿用上一次调用的属性。
- Qwen Code CLI 会在当前 `Stop` Hook 中读取这些属性；如果恢复同一 session 的新调用未提供该环境变量，则会清除已保存的旧值，避免属性泄漏到后续 turn。
- 在键值对格式中，逗号分隔多个属性。值含逗号时请使用 JSON。除上述依赖列表外，单个值上限为 512 个字符。

## 验证 Trace 输出

```bash
loongsuite-pilot restart
loongsuite-pilot status
```

如果开启了 `otlpTrace.debug` 或 `cms.debug`，debug 输出会写入：

```text
~/.loongsuite-pilot/logs/otlp-debug/
```

Trace 导出失败的数据可能会持久化到：

```text
~/.loongsuite-pilot/logs/otlp-failed/
```

每条 JSONL 仍保留现有完整 span 和 `_error`。文件按本地日期每天写一个，不按
大小分片，默认保留 7 天。后台清理时，如果受管文件超过 512 MiB 的软目标，
Pilot 会从最旧文件开始删除，但始终保留当天和昨天，因此目录可能在两次清理
之间暂时超过目标。新版本不再追加旧的无日期 JSONL；旧文件按修改日期参与
相同的保留和容量清理。该变化不影响 OTLP 重试、导出和健康后端行为。

## 上游 Trace 串联(可选)

把采集到的 agent span 挂到**上游** trace 下,使每一轮的 span 树重挂到上游 span。默认关闭,且全程 fail-open(绝不影响正常采集/上报)。

| 配置项 | 取值 | 默认 |
| ------ | ---- | ---- |
| `LOONGSUITE_PILOT_UPSTREAM_LINK`(环境变量)· `upstreamLink.enabled`(config.json) | `true` / `1` 开启;不设、`false` 或 `0` 关闭 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_TOOLS`(环境变量)· `upstreamLink.propagateToTools`(config.json) | 将 Trace 上下文和可选资源属性传给受支持的下游 CLI 工具调用 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_LLM`(环境变量)· `upstreamLink.propagateToLlm`(config.json) | 以 `traceparent` 请求头把 Trace 上下文转发给 LLM 网关(Claude Code) | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_GENERATE_TRACE_WHEN_MISSING`(环境变量)· `upstreamLink.generateTraceWhenMissing`(config.json) | 没有有效上游上下文时，为每个 turn 生成本地 Trace 上下文并继续传播 | 关闭 |
| `LOONGSUITE_PILOT_UPSTREAM_LINK_TTL_MS`(环境变量)· `upstreamLink.ttlMs`(config.json) | `acp-correlate` 文件清理 TTL(毫秒) | `86400000`(24 小时) |

开启后,上游 `traceparent` 经以下两种方案之一到达 Pilot,并在采集时 stamp 到记录(turn 打 `trace_id`、用户输入事件打 `parent_span_id`):

- **关联文件**(per-turn):调用方在发送 prompt 时,把 `{sessionId, contentHash, contentPrefix, traceparent}` 写入 `~/.loongsuite-pilot/acp-correlate/<sessionId>.jsonl`。串联与协议无关，但要求采集器和 Agent 插件支持输出本轮用户输入事件；`sessionId` 须等于 Pilot 采集的原生 `gen_ai.session.id`，且内容 hash 或前缀能匹配该输入。OpenClaw / Hermes 需使用包含 [PR #508](https://github.com/alibaba/loongsuite-pilot/pull/508) 全部修复的采集器，Hermes 还需更新已部署的 Pilot 插件并重启进程。ACP client 天然满足(`session/new` 的 id 会贯穿采集),故 ACP 是主要场景。
- **环境变量**(agent 进程上的 `TRACEPARENT`):仅对调用 `recordUpstreamContextOnce` 写入 session 记录的受支持 Hook 生效，作用于会话首轮；OpenClaw / Hermes 插件本身不直接读取该变量。适用于有对应 Hook 支持、但调用方无法预先拿到 per-turn `sessionId` 的情况。

逐轮关联的文件格式、接入示例、OpenClaw / Hermes 版本要求和验证方法见[逐轮 Trace 上下文关联接入](upstream-trace-correlation.md)。

对于 Claude Code，同时开启 `upstreamLink.enabled` 和 `propagateToTools` 后，Pilot 会把上下文传给主 agent 的 `Bash` 调用。`PreToolUse(Bash)` hook 会预留 TOOL span id，在 Bash 命令前注入 `TRACEPARENT`（存在有效值时也注入 `TRACESTATE`），Stop hook 构建 TOOL span 时再复用同一个 id。可选开启 `generateTraceWhenMissing`，使没有上游上下文的 turn 也生成并传播本地 Trace。用户还可在启动 Claude Code 时设置 `LOONGSUITE_PILOT_RESOURCE_ATTRIBUTES`，Pilot 会将其映射为下游 CLI 可读取的标准 `OTEL_RESOURCE_ATTRIBUTES`。建议把 `upstreamLink` 开关写入 `config.json`；环境变量只对继承它的进程生效，单独执行 `loongsuite-pilot restart` 不会修改已运行 Claude Code 的 hook 环境。下游 CLI 需要自行提取 Trace Context 并配置 trace exporter；Go 探针可直接按 OpenTelemetry 标准读取资源属性。该能力全程 fail-open，当前不覆盖 ACP-only 下游 Trace 传播、subagent、PowerShell、MCP 和非 Bash 工具。

同时开启 `upstreamLink.enabled` 和 `propagateToLlm` 后，同一条 Trace 会延伸到 **LLM 网关**：Claude Code 的 fetch preload 会在发往网关的 `/v1/messages` 请求上注入 `traceparent`，trace-id 和 flags 原样透传，parent-id 替换为该次物理请求的 span id，使网关侧 span 挂在它之下。发生重试的调用会按 attempt 各自产生一个 LLM span，每个 attempt 通告自己的 span id，网关 span 因此挂在真正发出该请求的 attempt 之下。调用方自己已设置的 `traceparent` 绝不会被覆盖，整条路径 fail-open。
