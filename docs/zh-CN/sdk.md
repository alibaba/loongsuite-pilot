# Rust SDK 接口与运行方式

Pilot 提供同一份采集核心的两种使用方式：完整 Pilot 通过原生外壳加载动态库；嵌入宿主通过 C ABI 加载动态库，交接活动、监控和拦截裁决。现有完整模式的配置、部署、输出、服务、界面和更新入口继续保留。

同一目标平台、版本类型和构建提交使用同一份动态库产物。Pilot 专用壳承接完整命令及历史 Hook，云壳调用 `start`、`dispatch`、`stop` 等嵌入接口。`host_main` 保留在 v2 函数表中，完整命令由 Pilot 专用壳直接运行。

## 构建与文件

使用仓库固定的 Rust 工具链和依赖准备步骤：

```sh
python3 scripts/build/prepare-rust-dependencies.py
cargo build --locked --release --lib --bin loongsuite-pilot
```

动态库名称分别是 `libloongsuite_pilot.so`、`libloongsuite_pilot.dylib` 和 `loongsuite_pilot.dll`。完整发行包把原生外壳和动态库放在同一 `bin` 目录，并按原有 schema 1 清单登记摘要；安装、升级和回滚都处理这两个文件。不要只复制外壳。运行时不需要安装 Rust。

正式接口见 `include/pilot_sdk.h`，最小 C 宿主见 `examples/pilot_sdk_host.c`。SDK 原生 CI 在六个受支持平台构建、加载并运行验收；它不发布正式版本。

## 生命周期与内存

通过 `aah_collector_get_api_v2()` 获取只读函数表，检查 `abi_version == 2` 和 `struct_size`。能力位分别表示当前活动格式、UDP Hook 和监控回调。宿主保留库、回调函数及 context，直到实例销毁成功。

调用顺序：

1. 调用 `api->start(init, policy, callbacks..., context, &handle)`；OK 表示受理。
2. 受理调用返回后，在宿主控制线程反复调用 `dispatch(handle, 0)`，接收一次 `on_start`。
3. 使用完整策略快照调用 `apply_policy`，或通过 `snapshot` 查看状态。非法策略返回 BAD_ARGUMENT，保留原配置。
4. 调用 `stop(handle, drain_ms)` 受理停止，再派发 `dispatch`，等待一次 `on_stop`。
5. 完成回调返回后重试 `destroy`，直到 OK，然后释放 context 并卸载库。启动失败的实例也走停止、销毁流程。

同一句柄的控制调用串行。生命周期回调只复制结果和通知控制线程；回调内销毁返回 BUSY。`snapshot` 可以在回调中调用。活动、监控和 Hook 回调在不同的 SDK 工作线程执行，宿主实现必须线程安全；异常不能穿越 C 边界。

JSON 输入和事件视图都是 UTF-8 地址加字节长度，不要求 NUL。输入及回调视图只在当前调用期间有效。SDK 分配的报告使用同一动态库的 `string_free` 释放一次，不能用宿主的释放函数。

停止时，SDK 会等待采集、传输和已经进入的回调退出。外部回调长期阻塞时，实例保持 Stopping，销毁返回 BUSY；宿主不能强行卸载仍在执行代码的动态库。`drain_ms` 是停止新增采集后的活动积压交付等待预算，不是强杀回调的期限。

### 宿主控制线程与动态库卸载

需要在宿主进程内卸载或切换 SDK 动态库时，建议由一个宿主专用控制线程串行执行实例的 `start`、`apply_policy`、`snapshot`、`stop`、`dispatch`、`destroy`，并在该线程完成 SDK 报告的复制与 `string_free`。其他业务线程把控制请求交给它；SDK 工作线程上的回调只处理约定业务或通知控制线程。停止受理后继续 `dispatch`，等停止完成通知、所有回调返回且 `destroy` 返回 OK，再退出并 join 控制线程；最后关闭动态库句柄并释放回调及 context。不得在回调尚未退出时卸载，也不能把“停止已受理”当成“停止已完成”。这是方便管理卸载边界的宿主接入方式，不改变接口已声明的线程安全范围。

macOS 的 SDK 包含 Mach-O 线程本地存储，dyld 在 `dlclose` 成功后仍可保留镜像。控制线程退出和 `destroy` 成功表示本次实例已结束。需要在更换版本时收回旧镜像的地址空间时，在宿主进程重启后加载新版本。若宿主需要继续运行，可在独立进程中运行 SDK，并以进程退出作为版本切换边界。

Linux 动态加载器可能因为外部调用线程上的线程局部存储（TLS）而暂时保留库映射。`destroy` 成功表示实例可以安全销毁；关闭库句柄成功不等于该时刻代码映射一定立即解除。退出并 join 专用控制线程可以结束该线程的 TLS 生命周期，但最终是否立即解除映射仍取决于平台加载器和其他引用。观察到映射保留时，应核查这些生命周期条件，不直接将其认定为 SDK 内存泄漏。

## 初始化和 HCD

初始化参数示例：

```json
{
  "data_dir": "/var/lib/pilot-sdk/instance-a",
  "resource_dir": "/opt/pilot-sdk",
  "home_dir": "/home/example",
  "user_id": "example-user"
}
```

目录为绝对路径，资源目录必须存在。只有使用 `~/` 时才需要显式提供 `home_dir`；SDK 不从宿主 HOME 扩大采集范围。同一状态目录只能有一个活动实例。不同实例使用不同目录。

宿主关闭 `dynamic_observe_enabled` 时，应停止、销毁实例并停止加载 SDK。显式启动示例：

```json
{
  "version": "policy-1",
  "dynamic_observe_enabled": true,
  "agents": ["qoder"],
  "hcd": {
    "agent_configs": {
      "qoder": {
        "collection": {
          "enabled": true,
          "profile": "qoder_trace_v1",
          "allowed_roots": ["/home/example/.qoder", "/var/lib/agent-hooks/qoder"],
          "sources": [
            {"id": "native", "type": "transcript", "path": "/home/example/.qoder/projects"},
            {"id": "history", "type": "hook_jsonl", "path": "/var/lib/agent-hooks/qoder"}
          ],
          "limits": {"max_files": 512, "max_read_bytes": 8388608, "poll_interval_ms": 1000},
          "output": {"schema": "aah.activity.v2", "mode": "async_observe"}
        }
      }
    }
  },
  "sdk_options": {
    "hooks": {"blocking_agents": ["qoder", "qodercli"], "sync_wait_enabled": true, "local": {"mode": "all", "types": []}},
    "mask": {"mode": "none", "types": []},
    "delivery": {"max_events_per_batch": 128, "max_batch_bytes": 8388608, "max_event_bytes": 8388608}
  }
}
```

路径也可按 `linux`、`darwin`、`windows` 提供平台对象。SDK 校验实际打开的文件和目录边界，拒绝采集中的符号链接或 reparse 跳转。资源目录不授予额外的采集权限。源暂时不存在时报告 waiting，不创建 Agent 的源目录；出现后继续启动。来源或 profile 改变会使用新的进度命名空间；限额、脱敏参数调整保留来源身份，只重建受影响的输入。

云壳 SDK 只支持 Qoder。其他 Agent 按各自的接入方式运行。Qoder 的 `hook_jsonl` 是现有 `qoder-YYYY-MM-DD.jsonl` 历史事件目录，最多一个；`transcript` 是授权的原生 transcript 目录，需通过 SDK Hook 发布现有 Qoder 唤醒元数据。还可显式提供 `sqlite`、`segments`、`intercept` Token 来源。未列出的默认目录不会作为兜底读取。

Codex 开发验证使用 `codex_rollout_v1` 采集一个授权的 `transcript` 目录。独立宿主可将 `collection.codex_recovery` 设为 `true`，同时启动中断补采和 Hook 缺口诊断。主采集拥有回合活动，补采复用 SDK 状态目录中的 Hook 标记并保存自己的进度。只加载 `codex_aborted_turn_v1` 时，补采负责上报有完整原始证据的中断回合。

如需管理 Codex Hook，在 SDK 启动参数中传入绝对 `codex_home`，并在 `hcd.agent_configs.codex` 下配置 `"hook_deployment": {"settings_path": "/absolute/codex/hooks.json", "channel": "cloud"}`。路径必须对应 `codex_home/hooks.json`，主源必须是该目录下的 `sessions`。二进制从 `resource_dir/bin` 加载。SDK 注册观察点和三个原生裁决点，并更新同一目录的 `config.toml` 信任记录。`channel` 默认走宿主回调，也可设为 `local`。查询状态使用 `snapshot` 的 `codex_hook_deployment`。应用移除 Codex 的策略撤回本实例注册，保留其他 Hook。普通的停止和重启保留配置。

SDK 公告 `PILOT_CAP_CODEX_HOOK_CONTROL` 时，宿主可以向 `apply_policy` 单独传入 `{"hook_management":{"agent":"codex","operation":"list"}}`，在运行中或收到 `on_stop` 后读取本实例实际注册的 Hook 及其信任记录。用 `hooks[].trust_key` 对照 `trust_records[].key`。手动调整 Hook 顺序后，如果当前位置的信任无法与本实例的命令哈希匹配，`trust_key` 为 `null`。仍可确认归属的旧记录列在 `trust_records` 中。将操作改为 `clear` 可在收到 `on_stop` 后、销毁句柄前清理。其他采集器已经接管同一数据目录时返回 `PILOT_BUSY`。清理支持独立 TOML 信任段和 `[hooks.state]` 下的内联记录。遇到无法安全改写的目标记录时返回失败，并保留原配置。

### 独立宿主托管 Cursor、OpenCode、OpenClaw 和千问办公

先检查头文件中的 `PILOT_CAP_EMBEDDED_AGENT_DEPLOYMENT`。使用[四 Agent 统一策略示例](../../examples/pilot_sdk_agent_policy.json)：将各 Agent 放入 `agents`，同时在对应 `hcd.agent_configs` 下声明 `collection` 和 `hook_deployment`。示例假定 `init.data_dir` 为 `home_dir/pilot-sdk-state`，请按实际实例目录更新来源与授权根。SDK 只接受运行 Agent 账号 `home_dir` 下的对应配置路径；路径可用 `~/...` 或现有平台路径对象。自定义了客户端配置位置时，不能用一个不生效的默认文件替代。

| Agent | `hook_deployment.settings_path` | 客户端入口 / 通道 |
| --- | --- | --- |
| Cursor（IDE / CLI 共用） | `~/.cursor/hooks.json` | 正式配置中的扁平 Hook，`observe` |
| OpenCode | `~/.config/opencode/opencode.jsonc`、`opencode.json` 或 `config.json`，指定实际使用的文件 | 文件 URL 注册现有 V1/V2 插件，`observe` |
| OpenClaw | `~/.openclaw/openclaw.json` 或 `config.json` | `plugins.load.paths` 与 `plugins.entries`；`observe`、`local`、`cloud` |
| 千问办公 | `~/.qwenworkcn/settings.json` | 保留被动 `UserPromptSubmit` 和观察 `Stop`；`local` / `cloud` 用原生提示和工具裁决入口替换被动提示 Hook |

不启用受管部署时省略 `hook_deployment`；默认通道 `observe` 不阻断，`cloud` 走宿主 `on_hook`，`local` 走现有本地规则。OpenClaw 的 `allow_conversation_access` 默认为 `true`，不支持该 Hook 权限字段的旧版宿主应设为 `false`。SDK 不会覆盖用户禁用的插件、既有同 ID 安装或其它实例的注册；同一个配置不应加载两份使用同一插件 ID 的 Pilot 插件。已运行的客户端何时重新载入插件由客户端决定，必要时重启相应客户端。千问办公协作来源如需开启，按客户端的实际协作数据目录和现有采集契约显式授权，不从 Hook 载荷猜测路径。

`start` 和普通 `apply_policy` 都接收全量策略。重复配置不写重复注册，从 `agents` 移除、关闭采集或撤回 `hook_deployment` 时只撤回本实例的条目；失败保留上一次有效策略。正常 `stop` 保留注册和续采进度。通过单独的 `{"hook_management":{"agent":"cursor","operation":"list"}}`（将 ID 换成目标 Agent）读取磁盘注册和可用性。收到 `on_stop` 后、`destroy` 前可用 `clear` 清理指定 Agent。清理后实例私有缓存和续采数据仍保留，不删除用户文件、其他实例的注册或信任记录。

对于已加载随包受管扩展的 Pi，关闭正文或撤回部署成功后，旧策略已批准的原始日志写入也已经结束。SDK 与扩展共用写入锁；若两秒内未能拿到锁，返回失败而不是确认撤销，宿主可稍后重试。撤销不追溯删除之前已写入的历史。若 Pi 仍在使用升级前已加载的扩展，先重载扩展或重启 Pi。

四种 Agent 的 `list` 按最后生效的策略核对磁盘。Cursor 和千问办公检查全部 Hook 事件、裁决通道、实例控制文件和原生入口，报告 `missing_events`、`control_ok` 和 `hook_executable`。OpenCode 和 OpenClaw 检查当前配置的插件注册、实例控制文件和插件资源，报告 `control_ok` 和 `assets_ok`。应部署但缺失或损坏时返回 `partial`，不是 `disabled`。查询不改写文件。

Unix 上以 root 启动独立 SDK 时，`home_dir` 应指向实际运行 Agent 的登录账号。已有配置保留 UID、GID 和权限位；新配置和插件资源归该账号。启用这四种受管部署时，请为每个实例使用独立的 `data_dir`，可传入尚未创建的目录，也可预建归该账号的目录。若升级沿用该账号所拥有的 `data_dir`，SDK 会在发布裁决端点前接管旧版以 root、`0700` 留下的固定 Hook 请求目录，不递归改动已有数据或上级目录。资源目录及上级路径也须能由该账号访问。

**随包资源：** `init.resource_dir` 指向当次 SDK 平台包，包含 `bin/` 下的 SDK 动态库、`loongsuite-pilot-sdk-hook[.exe]`，以及原样保留相对路径的 `assets/plugins/opencode/`、`assets/plugins/openclaw/` 和 `assets/plugins/shared/`。不要只复制插件主文件；它们还依赖包描述、V1/V2 和兼容入口、裁决、生命周期、私有写入与配置辅助模块。Rust 打包命令的 `--sdk-output <目录>` 可额外产出不含完整版 Pilot 的 SDK 树，带 `sdk-manifest.json`、`SHA256SUMS`、C 头文件、宿主及策略示例；Windows 另有 `lib/` 中的导入库。按清单成套交付。独立宿主的 ACK 确认的是活动批次，最终上报仍由宿主负责。



共享原生 Hook 对 Codex 支持 `UserPromptSubmit`、`PreToolUse` 和 `PostToolUse`。提示提交可拒绝发送，工具调用前可拒绝支持 Hook 的工具，调用完成后可将原始结果替换为裁决反馈。已产生的文件等副作用会保留。嵌入调试可用 `loongsuite-pilot-sdk-hook sdk-hook --agent codex --event <event> --channel <observe|local> --data-dir <sdk-data>`。宿主安装这些调试命令并处理 Codex 信任。

启动普通版 Qoder CLI 时在进程环境中设置 `QODER_EXPOSE_TOKEN_USAGE=true`，SDK 直接从授权 transcript 的逐响应 `message.usage` 读取真实用量。Qoder CLI 1.1.76 已验证。完整 Pilot 的既有 Unix 启动入口会设置该变量，云壳管理 Qoder 进程时应在启动时传入。Qoder 设置文件里的 `env` 对该开关无效。没有正数用量的原生占位记录不作为计量来源。现有诊断 segments 和历史 sidecar 仍可用于兼容读取，Qoder IDE 沿用 SQLite。

`max_files` 默认 512，上限 16384，限制每次采集打开的不同文件，包含必要的元数据；`max_read_bytes` 默认 8 MiB，上限 64 MiB，应用于原生输入的单文件/单次读取预算；轮询默认 1000ms，上限 300000ms。超限保留进度并报告，不静默截断。原生输入本身的边界、历史基线与去重规则继续生效。

脱敏沿用原 `MaskConfig` 和处理管道。启用本地拦截的敏感类型也会纳入活动脱敏。嵌入实例使用库内置规则，不从宿主工作目录或 HOME 搜索规则文件。SDK 日志按实例保存、轮转并脱敏，不接管宿主日志出口。

### OpenCode plug-in history

The development profile `opencode_plugin_v1` accepts one authorized `hook_jsonl` directory from the existing OpenCode plug-in. Both the V1 and V2 plug-in callbacks write this format. The full Pilot uses this SDK collector on the regular path and continues to own plug-in deployment, workspace metadata, and output. The adapter reuses the existing parser and imports its input checkpoint. A host acknowledges delivered batches through the activity callback.

### OpenClaw plug-in history

The development profile `openclaw_plugin_v1` accepts one authorized `hook_jsonl` directory from the OpenClaw host plug-in. The full Pilot uses this SDK collector on the regular path and continues to own plug-in deployment and output. Streaming events, subagent identifiers, invocation logs, and the existing interceptor are supplied by the host plug-in. The collector reuses the existing parser and imports its input checkpoint.

### Cursor Hook history and optional deferred assembly

The development profile `cursor_hook_v1` accepts one authorized `hook_jsonl` directory. The full Pilot uses the SDK collector for the ordinary Cursor history path, including activity emitted by Cursor CLI.

The installed command is `loongsuite-pilot-sdk-hook sdk-hook --agent cursor --channel observe`. It returns after staging one bounded event in Pilot's private inbox. The selected collector imports it into a durable journal and assembles the turn in the background. The old wrapper paths in the agent definition identify registrations to replace or clean up; the Rust package does not ship or invoke those wrappers. Node rollback uses the selected Node package's own assets.

### 千问办公普通会话和协作会话

`qwen_work_cn_trace_v1` 接受一个 `hook_jsonl` 或 `transcript` 主来源，可附带 `segments` 补充模型用量。要补充 Flash CLI 用量，宿主同时声明 `desktop_database` 和 `flash_database`，并授权读取这两个数据库。完整版常规模式从已有 Hook history 读取，并导入已有 input checkpoint。宿主提供允许读取的目录、内容策略和工作目录排除规则。协作会话 `qwen_work_cn_collaboration_v1` 使用独立来源和进度，可与普通会话同时使用。

开发验证原生会话时，宿主可以向已配置 `transcript` 的实例安装 Stop 观察命令。这个入口只发布不含正文的会话和文件进度元数据，读 transcript、关联和重试由采集器处理。

```sh
loongsuite-pilot-sdk-hook sdk-hook --agent qwen-work-cn --event Stop --channel observe --data-dir /path/to/sdk-instance
```

完整 Pilot 的 Stop 观察入口只唤醒，采集器读取并组装 history。启用本地裁决后，UserPromptSubmit 和工具事件走原生 Hook 的 local 通道；未启用裁决时保留空操作的 UserPromptSubmit，供客户端写入提示。普通和协作实例分别保存队列与游标；回滚到 Node 前两路均需排空并交接，不能用一个实例状态推断另一个。

### Qoder CN、Claude Code、Pi、DSH 和 Hermes 采集

这五个开发 profile 复用完整版的 Rust 解析器。SDK 在同一个事务中保存活动和来源游标，宿主通过 activity 回调接收活动。进程重启后从已保存的游标续采；未经 ACK 的批次以原事件 ID 重交。策略示例见 [pilot_sdk_wave2_policy.json](../../examples/pilot_sdk_wave2_policy.json)。示例假定 `init.data_dir` 为 `~/pilot-sdk-state`，按实际路径修改并提供对应的 `allowed_roots`。

| Agent | profile 和授权来源 | 生产端与部署 |
| --- | --- | --- |
| Qoder CN | `qoder_cn_trace_v1`：`transcript` 和／或旧 `hook_jsonl`。可额外授权 `sqlite`、`segments`、`intercept` 以保留实际用量。 | SDK 可在默认用户配置部署原生 Stop，授权 `~/.qoder-cn/projects`；完整 Pilot 保留历史 Hook、旧版输入及本地裁决的兼容路径。 |
| Claude Code | `claude_code_hook_v1`：一个 `hook_jsonl` 目录。 | 使用完整 Pilot 部署的原生 Hook，沿用工具上下文、Stop 和子会话处理。独立 SDK 消费明确授权的 Hook 输出。 |
| Pi Coding Agent | `pi_coding_agent_plugin_v1`：一个 `hook_jsonl` 目录。 | SDK 可在默认 Pi settings 的 `extensions` 安装包内扩展。这个 profile 只接受 Pi CLI；共享 spool 中其他 Pi SDK Agent 仍由完整 Pilot 原有入口处理。 |
| DeepSeek Harness | `dsh_plugin_v1`：一个 `session_jsonl` 目录，匹配 `dsh-*.jsonl`。 | 继续通过 DSH 的 Cordis patch 加载 `assets/plugins/dsh/plugin.mjs`，保留完整版按安装形态选择 patch 的规则；独立 SDK 不自行改写 YAML。 |
| Hermes Agent | `hermes_plugin_v1`：一个 `session_jsonl` 目录，匹配 `hermes-agent-*.jsonl`。 | 继续由客户端注册并启用原生 Python 目录插件；独立 SDK 不改写 Hermes 配置。 |

声明采集来源不会安装客户端插件，也不会接管完整版已经运行的采集器。独立 SDK 采集 Claude Code、DSH 或 Hermes 时，先按上述客户端机制部署生产端，再授权真实日志目录。不要让完整版和独立 SDK 同时推进同一来源的游标。来源缺失时 SDK 等待，不为客户端创建数据目录。上述 profile 不改变 ABI 版本或 Agent ID。

### Runtime compatibility and retirement

| Retained path | Caller and selection | Retirement condition |
| --- | --- | --- |
| OpenClaw legacy loopback and `INTERCEPTOR_CLI` | The existing Gateway plug-in's compatibility path. A selected native SDK command owns the decision; an unavailable SDK endpoint fails open, not through a second service. Without a selected native SDK path, an active legacy runtime can handle the async HTTP path and the sync path via a usable CLI, including an explicitly configured legacy JS adapter. | Remove after supported legacy plug-in hosts and explicitly configured legacy CLI consumers migrate; do not remove compatibility from prior installed packages. |
| Shell-hosted OpenClaw and Cursor history | Full Pilot in a non-standalone mode, or with upstream correlation or the Agent's supported multimodal handling selected. The SDK-backed standalone path and the shell history collector do not run concurrently on the same Pilot source. | Remove only after matching host metadata, multimodal and upstream correlation in SDK modes, with checkpoint and deployment coverage. |
| Shell-hosted Qwen Work CN trace and collaboration | Same host-only mode selection, including supported multimodal on the personal history path. The separate SQLite fallback is selected only when the trace listener is off and the SQLite listener is enabled. | Remove after the SDK covers the remaining host modes and the corresponding source and checkpoint contracts. |

OpenCode's default history collector is the SDK-backed one; there is no parallel legacy history registration.

## 活动、监控与背压

`on_activity` 接收多条独立 JSON 视图，沿用现有 Pilot 事件格式作为 `aah.activity.v2` 的兼容基线。数据在交付前序列化一次，SQLite 事务同时接收事件和对应进度；重试、恢复复用原始字节及 `event.id`。

返回 ACK 表示宿主接受整批数据，SDK 可记账并释放；返回 RETRY 或未知值保留数据，未知值另外报告协议异常。宿主 ACK 后的存储、转发和去重由宿主负责。如果宿主已经 ACK 而 SDK 尚未完成记账就崩溃，允许重放原事件。

`sdk_options.delivery` 支持启动和运行时完整快照更新，默认值为：

- 批次 128 条、8 MiB，单条 8 MiB；组批等待 1000ms。
- 待交付内存预算 16 MiB，磁盘队列未确认 JSON 负载预算 256 MiB；SQLite 页、WAL 和进度文件存在额外开销，这两个参数不是整个宿主的内存或磁盘总额。
- 重试从 1000ms 指数退避到 30000ms，加入抖动。
- 高/低水位 80%/50%；持续重试 60000ms 后告警，每 300000ms 限频重复，容量不足立即告警。

对应字段为 `flush_interval_ms`、`queue_memory_bytes`、`queue_disk_bytes`、`retry_initial_ms`、`retry_max_ms`、`backpressure_high_percent`、`backpressure_low_percent`、`retry_alarm_after_ms` 和 `alarm_repeat_ms`。批次数有效范围为 1～4096，批字节上限 64 MiB，内存上限 256 MiB，队列负载上限 4 GiB；内存及磁盘预算至少能容纳一个合法批次，单条不能大于批次，低水位必须低于高水位。

降低限额不驱逐原有积压。已有事件超出新限额时保留并报告，等待调大参数；持续 RETRY 会暂停可暂停的采集，积压回落后恢复，不阻塞 Agent，也不改变 Hook 截止。不可暂停的裁决记录入口容量耗尽时报告异常，不能无限缓存。

监控独立于活动交付，复用现有 L1/L2 指标，并报告队列、来源和 SDK 告警。CPU/RSS 标注 `metrics_scope=host_process`；安装、更新器等不适用于嵌入模式的指标标为 not-applicable。监控状态可以合并，持久告警直到其实际批次 ACK 后才移除。

完整版与 SDK 共用进程资源采样器。Mac/Windows 的完整版 L1 同样使用当前进程的实际 CPU/RSS，内存保持整数 MiB 字符串；CPU 尚无有效区间时省略数值并标记不可用，不再输出占位值。Linux 保留原有采样和字段口径。

SDK 的自监控包括以下字段与口径：

- `pilot.metrics.l1`：宿主进程 CPU/RSS/FD、实例身份、输入输出窗口，以及 SDK 数据目录的有界磁盘采样。Linux 沿用 `/proc`；Mac/Windows 使用已依赖的 sysinfo，仅刷新当前宿主 PID。`cpu_available`、`mem_available`、`open_fd_available` 说明可用性，CPU 首次采样尚无时间区间或采样失败时不伪造零值；不提供受管运行时的堆指标。目录采样沿用 30 秒首次延迟、10 分钟周期和已有资源告警阈值；未知大小不伪造为零。队列 `disk_bytes` 包含 SQLite、WAL 和 SHM 的物理文件大小，`pending_bytes` 仍是未 ACK 的 JSON 负载。
- `pilot.metrics.l2`：Agent/Input/callback 指标，以及 cloud/local 两路 Hook 的次数、总耗时和最大耗时。Hook 行带 `hook_channel`、原 `hook_event` 与 `timing_scope=sdk_verdict`；它测量 SDK 裁决段，不是 bin 冷启动到 Agent 收到结果的整条耗时。callback 的 `total_delay_ms` 是成功 ACK 事件从入队到交接的累计延迟；另列 `callback_duration_ms_total`、启动时间及最近 ACK 时间。
- `pilot.token_usage`：按 Agent、UTC 日期持久累计的 `llm_responses_total`、`responses_with_usage`、input/output/cache tokens。它与来源进度、outbox 同事务提交，活动 RETRY、恢复重放及 ACK 不重复累计。`usage_basis=accepted_normalized_llm_response`、`source_scan_performed=false` 明确其基于 SDK 接受的归一化响应，不是独立扫描 Agent 原生文件，不用于替代其他口径的计费核对。升级前已接收的活动不会倒推补计；`since_unix` 标明起点。缺少 token 的响应不冒充已知的零用量。
- `pilot.trace_runtime`：`buffer_scope=sdk_delivery_outbox` 下的待交付数量、字节及最老积压时长。活动回调模式不运行 OTLP 转换器，因此 `converter_available=false`，不虚构完整模式的转换缓冲或转换耗时。完整 Pilot 的 OTLP 监控继续走原实现。
- `pilot.alarm`：保留 SDK 专有告警，并补齐旧告警的 `alarm_type`、`alarm_level`、`alarm_count`、`alarm_message`、`user_id`、`ip`、`ver`、`__time__`。CPU/内存告警标为宿主进程口径，队列、来源及 SDK 数据目录告警标为实例口径。告警不含活动正文。

活动在首次持久交付前补充 SDK `version`；与完整模式的 SLS 出口一致，该已知元数据使用 SDK 版本覆盖同名来值，其余未知字段保留。裁决审计事件也带 `version` 和 `user.id`。因此版本筛选和旧告警字段不需要云壳另补 SDK 本身已知的信息；宿主仍负责其安全上下文和接收端存储。

## 两条 Hook 与截止

默认情况下 SDK 无法连接时，原生 Hook 快速放行。SDK 公告 `PILOT_CAP_OFFLINE_DENY` 后，需要按 Agent 和事件离线拒绝时，在完整策略加 `"sdk_options": {"hooks": {"offline_deny": {"qoder": ["PreToolUse"], "codex": ["UserPromptSubmit"]}}}`。支持已启用 Agent 的 cloud 通道，事件限 `PreToolUse` 和 `UserPromptSubmit`。正常停机仍执行最后一次成功应用的离线策略。通过下一份完整策略移除对应项即可撤回。SDK 将策略保存在实例私有目录，Hook 在连接不可用时读取。文件缺失、无效或有未恢复事务时采用默认放行。

SDK 分别发布 `sdk-hooks-cloud.json`、`sdk-hooks-local.json` 和 `sdk-hooks-observe.json`，包含进程号、实际 loopback UDP 端口、实例标识和随机 token。两个裁决入口各自最多同时运行 8 个裁决工作。观察入口只唤醒采集，有独立并发额度。

可直接使用原生外壳作为短命 Hook 客户端，此命令不加载采集动态库：

```sh
loongsuite-pilot-sdk-hook sdk-hook --data-dir /var/lib/pilot-sdk/instance-a \
  --channel cloud --agent qodercli --event PreToolUse
```

Qoder CLI 在设置中用 `command` 指定 `loongsuite-pilot-sdk-hook` 的绝对路径，通过 `args` 分别传入参数。Agent JSON 从 stdin 输入。`--channel local` 使用 SDK 本地规则，`cloud` 使用 `on_hook`。完整版与云壳共用动态库和 Hook 二进制。完整版安装到共享的 Qoder IDE/CLI 配置时使用 `--agent qoder-auto`，Hook 按实际的调用进程选择响应协议。Qoder CLI 的 `PreToolUse` 拒绝通过退出码 2 和 stderr 交给 Agent。

采集唤醒在同一个二进制上使用 `sdk-hook --channel observe --agent qodercli --event Stop --data-dir /var/lib/pilot-sdk/instance-a`。SDK 检查 transcript 位于策略授权范围内，复用现有增量进度。

大输入不直接塞进 UDP。客户端把最多 1 MiB JSON 放在实例私有的 `hook-requests-cloud/local` 目录，云壳通道用最多 64 个跨进程租约限制未完成请求，再发小于 4096 字节的关联报文。SDK 校验 token、进程/实例关联、请求 ID、长度、期限及文件边界。回包不超过 32 KiB；需要自己实现客户端时，报文定义见 `src/sdk/hook_protocol.rs`，发送与租约处理见 `src/sdk/hook_bin.rs`。

SDK 归一化 `trace_id`、`client_event_id`、`agent`、`event`、`session_id`、工具/命令/提示等字段，保留未知字段；`supports_blocking` 来自可信策略和真实 Agent 能力。`on_hook` 写入 `{"action":"allow"}` 或 `{"action":"block","reason":"..."}`。每个 SDK 实例的云壳通道可同时执行 32 路裁决，并排队等待最多 32 条请求。云壳须允许 `on_hook` 的 32 路调用并行，按 `remaining_ms` 限制等待。建议单次回调在 1.2 秒内返回，以便高负载时给第二批请求留下时间。

启用强制裁决的 `PreToolUse` 遇到在线过载、无效回调或已确认接收后的裁决超时，会返回暂时拒绝，提示重试。无有效接收凭据时继续快速放行。SDK 的本地裁决、观察通道各自调度，继续沿用失败放行。请求级日志位于实例目录的 `hook-client.jsonl` 和 `hook-verdict.jsonl`，可以按 `id` 关联排队、回调、返回及耗时。日志省略请求正文和裁决理由。

bin 在端口描述不存在、进程已退出或端口拒绝连接时立即放行。支持接收回执的 SDK 在确认收到请求前最多等待 200 ms，避免残留端口描述指向无响应的端口时拖慢 Agent。云壳通道在该等待窗口内可用同一请求 ID 重发，SDK 复用回执或已有裁决。收到回执后才等待裁决。bin 从程序入口计算 3 秒截止，包含 stdin、通信和冷启动。工作线程做等待，主线程独占 Agent 输出，独立截止守卫保证阻塞 stdin 或输出时也结束整个进程。裁决记录异步交接，不等待活动 ACK；SDK 丢弃迟到裁决。整条 Agent Hook 的 4 秒目标仍需结合宿主调度验证。
