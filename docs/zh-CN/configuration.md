# 配置总览

[English](../configuration.md) | 简体中文

LoongSuite Pilot 可以通过安装参数、环境变量和 `config.json` 配置。本文说明配置位置、加载顺序和全局开关，并链接到具体任务文档。

## 配置加载顺序

Pilot 按以下顺序解析配置：

1. 环境变量。
2. 配置文件，默认路径为 `~/.loongsuite-pilot/config.json`。
3. 集团版的托管默认配置 `~/.loongsuite-pilot/configs/inner/data_config.json`（仅适用于其支持的配置项）。
4. 内置默认值。

如需使用其他配置文件路径，可以设置 `AGENT_DATA_COLLECTION_CONFIG`。

对多模态配置，用户的 `config.json` 始终优先于托管默认配置：

- 全局 `multimodal` 按整块选择。用户写了该字段，就不从托管配置补存储目标或凭据；用户未写时才使用托管配置。选中用户块后，仍按下文规则判断能否复用用户自己的 SLS `apiKey` 目标。
- `agents` 按 Agent 名合并，用户字段覆盖托管默认值；其中 `multimodal` 子对象按字段浅合并。例如用户只改 `uploadMode`，可保留托管配置的 `allowedRootPaths`。
- 托管端的 `agents.<id>` 只能设置 `multimodal`，不能设置 Agent 启停。只配置某个 Agent 的多模态设置不会限制其他已发现 Agent 的默认采集；用户可以在 `config.json` 中用 `enabled: false` 关闭指定 Agent。

## 常用全局配置

```jsonc
{
  "enabled": true,
  "dataDir": "~/.loongsuite-pilot",
  "userId": "your-user-id",
  "collectLog": true,
  "collectTrace": true,
  "dashboard": { "enabled": false, "port": 8765 },
  "serviceName": "my-agent-service",
  "interceptor": { "mode": "none" }
}
```

| 配置项 | 说明 |
|--------|------|
| `enabled` | collector 总开关。 |
| `dataDir` | 本地运行和数据目录。 |
| `userId` | 写入输出事件的用户标识，默认使用机器 hostname。 |
| `hostSn` | 安装时写入的硬件序列号。有值时 SLS 日志组带 `__tag__:__sn__`。 |
| `hostIdentityTags` | 设为 `false` 时，主采集和 Qoder 的 SLS 日志组都不带 `__mac__` 和 `__sn__`。默认 `true`。 |
| `collectLog` | 控制 SLS 日志上报。JSONL 和 HTTP 由各自的 `enabled` 控制。 |
| `jsonl.enabled` | 控制 `logs/output/` 的本地规范化事件输出，默认 `false`；设为 `true` 后开启。 |
| `collectTrace` | 当配置了 Trace 目标时，控制 OTLP Trace 上报。 |
| `otlpTrace.protocol` | [Trace 输出协议](trace-output.md#通用-otlp-trace-输出)，支持 `http/protobuf`（默认）和 `grpc`。 |
| `dashboard.enabled` | 本地 Dashboard 开关，仅布尔值 `true` 启用；未填写或其他值均关闭。 |
| `dashboard.port` | 启用后的本机端口。仅接受 1 到 65535 的整数，非法值回退到 `8765`。 |
| `serviceName` | 所有 Agent 和上报后端共用的唯一服务名，优先级高于所有服务名前缀配置。 |
| `serviceNamePrefix` | 兼容原有行为的服务名基础值。未设置 `serviceName` 时，各 Agent 以 `<serviceNamePrefix>-<agentType>` 上报。 |
| `interceptor` | 本地拦截。仅 `mode: "all"` 开启已配置的本地文件规则、Worker、HTTP 监听和拦截 hook，并确保脱敏覆盖凭证类型；没有可执行规则时放行。`none` 或其他值关闭全部拦截，包括已缓存规则。详见 [本地拦截](interceptor.md)。 |

对应环境变量：

| 环境变量 | 说明 |
|----------|------|
| `AGENT_DATA_COLLECTION_CONFIG` | 自定义配置文件路径。 |
| `LOONGSUITE_PILOT_ENABLED` | 设置为 `false` 或 `0` 可关闭 collector。 |
| `LOONGSUITE_PILOT_DATA_DIR` | 覆盖数据目录。 |
| `LOONGSUITE_PILOT_HOOK_SCOPE` | Hook CLI 与容器启动安装的 scope（`user` 或仅 Linux 支持的 `system`）。显式 `--scope` 优先；未设置时保留原行为与已记录目标。 |
| `LOONGSUITE_PILOT_USER_ID` | 覆盖 `userId`。 |
| `LOONGSUITE_PILOT_HOST_IDENTITY_TAGS` | 设为 `false` 或 `0` 时不带 `__mac__` 和 `__sn__`。未设置时使用 `hostIdentityTags`。 |
| `LOONGSUITE_PILOT_COLLECT_LOG` | 设置为 `false` 或 `0` 可关闭 SLS 日志上报。 |
| `JSONL_ENABLED` | 覆盖 `jsonl.enabled`；设置为 `true` 可开启本地 JSONL 输出。 |
| `LOONGSUITE_PILOT_COLLECT_TRACE` | 设置为 `false` 或 `0` 可关闭 Trace 上报。 |
| `LOONGSUITE_PILOT_SERVICE_NAME` | 用一个唯一服务名覆盖所有 Agent 和上报后端的 `serviceName`。 |
| `LOONGSUITE_PILOT_SERVICE_NAME_PREFIX` | 覆盖 `serviceNamePrefix`。 |
| `LOONGSUITE_PILOT_POLL_INTERVAL_MS` | 所有 Agent 采集器的轮询间隔，单位毫秒。默认 `10000`。覆盖 `listeners.*.pollInterval` 和 `QODER_ANALYTICS_POLL_INTERVAL`。只接受 `1000` 到 `2147483647` 的十进制整数，其余值会被忽略。未设置该变量时，Wukong 和 Kiro CLI session 仍使用各自 60 秒的内置间隔。 |
| `LOG_LEVEL` | 运行日志级别：`debug`、`info`、`warn`、`error` 或 `silent`。 |
| `LOONGSUITE_PILOT_INTERCEPTOR_MODE` | 拦截模式：`all` 或 `none`，在 collector 启动时读取。 |

旧的拦截 `custom` 模式与 `LOONGSUITE_PILOT_INTERCEPTOR_TYPES` 不再支持。已有 `custom` 配置升级后会关闭拦截；如需启用已配置的本地文件规则，请在重启 collector 前显式改为 `all`。内置密钥拦截规则已移除。脱敏 `mask` 仍支持自己的 `custom` 模式；开启拦截时，安装器和运行时加载会将 `cloudAccessKey`、`apiKey`、`privateKey`、`databaseUrl` 并入脱敏范围，保留已有自定义类型和替换格式。`mask.mode=all` 不变。

## SLS 密钥配置

SLS 目标支持 WebTracking、AK/SK 和 API Key 模式。API Key 模式会把 key 写入本地 `config.json`，请确保文件权限合适，不要把该文件分享出去。

```json
{
  "sls": {
    "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
    "project": "my-project",
    "logstore": "my-logstore",
    "mode": "apiKey",
    "apiKey": "your-api-key"
  }
}
```

同一个 SLS 目标里不要同时配置 `apiKey` 和 `accessKeyId` / `accessKeySecret`。完整模式示例见 [SLS 输出](sls-output.md)。

### SLS 自定义域名

SLS 和 CMS 的 `endpoint` 省略协议时默认使用 HTTPS，显式指定 `http://` 时使用 HTTP。

在 `sls` 对象或数组的目标条目上设置 `"isCname": true`，表示通过自定义域名或网关访问 SLS。字段名区分大小写，默认 `false`。开启后，请求保留 `endpoint` 的域名，在 `x-log-project` 请求头中传递 `project`，不再把项目名拼到域名前面。单对象配置也可用 `LOONGSUITE_SLS_IS_CNAME=true` 覆盖；数组配置逐条读取各自的 `isCname`，不接受该环境变量覆盖。

```json
{
  "sls": {
    "endpoint": "https://logs.example.com",
    "isCname": true,
    "project": "my-project",
    "logstore": "my-logstore"
  }
}
```

旧测试配置中的 `IsCname` 可继续读取。若同时提供两个写法，以 `isCname` 为准。新配置统一使用 `isCname`。

## 终端节点部署的自动更新

每个产品可在自己的 Pilot 配置中指定 OSS 下载入口。

```json
{
  "autoUpdate": {
    "ossEndpoint": "https://updates.example.com/product-bucket"
  }
}
```

`ossEndpoint` 填可从部署环境访问的下载入口。省略协议时默认使用 HTTPS，显式指定 `http://` 时使用 HTTP。OSS 路径式访问可在域名后带 Bucket 路径。清单、安装包、托管 Node.js、预构建 `node_modules` 和远程 Hook 修复都使用同一入口，镜像应保留发布对象的原有路径。下载失败时保留当前版本，不回退原下载地址或 npm。商业版和开源版的安装器均可用 `--package-oss-endpoint`（PowerShell 为 `-PackageOssEndpoint`）写入此入口。开源安装器在没有更新源时还会写入对应发布路径的 `latest/latest.json`。即使首次安装指定了版本，镜像仍需提供该清单供后续更新使用。

配置 OSS 入口时，Pilot 根据入口和安装时选定的发布渠道推导下载地址。此时忽略 `--package-url`、`autoUpdate.packageUrl`、`autoUpdate.manifestUrl` 及对应的 URL 环境变量。商业安装器会记录 `--channel` 选定的发布路径。未记录发布路径的 OSS 配置使用 `loongsuite-pilot/latest/latest.json`。未配置 OSS 入口时，沿用原有的 `packageUrl` 和 `manifestUrl` 配置。

托管 Node.js 运行时由独立流程共享发布，使用 `loongsuite-pilot/deps/node/`。预构建 `node_modules` 使用所选发布渠道下的 `deps/node-modules/`。两类请求都从 `ossEndpoint` 推导，下载失败日志显示实际请求地址。

SLS 使用 `isCname: true` 或 PrivateLink 服务域名时，需要有效的 OSS 入口才能自动更新。仅配置 CMS 时，同样按 CMS 的 endpoint 判断。客户可省略 OSS 入口关闭自动更新，或显式设置 `autoUpdate.enabled: false`。

更新器读取已配置的发布清单失败时，会逐次延长重试间隔，退避时间上限为 6 小时。HTTP 403 和 404 首次重试至少等待 15 分钟。等待期间会继续发送心跳并按计划检查 Hook。同一清单错误持续发生时，每小时最多告警一次。成功读取有效清单后，重新开始计数。

## 多模态对象存储

> **实验性。** 多模态配置和事件字段可能调整。

把 Agent 消息里的图片（内联 base64，或本地路径读入后编码）存到对象存储，事件里只留 `uri`。需要对象存储，以及目标 Agent 的 `agents.<id>.multimodal.uploadMode` 不为 `none`。本地读文件的范围是 `agents.<id>.multimodal.allowedRootPaths` 加上该 Agent 默认根。详见 [多模态采集](multimodal.md)。

必须显式填写 `multimodal.storage`（`sls` / `delegatedOss` / `oss`）。SLS 存储的 `target` 要有 endpoint、project 和 logstore；project-qualified endpoint 可以提供 project。只有 `auth.apiKey` 可以复用：省略 `auth` 时，`config.sls` 中必须有 endpoint、project、logstore 均相同且唯一无冲突的 API Key 值。其他目标、冲突 Key、AK 或 WebTracking 凭证都不能复用。显式 `auth` 保持原值。storage 缺字段或无效时关闭上传，不回退。

`type` 选一种：`sls`、`delegatedOss` 或 `oss`。`sls` / `delegatedOss` 不用手写存储前缀，Pilot 会按 `project` / `logstore` 使用 `sls://{project}/{logstore}`。

最小 API Key 复用（Codex）。显式 storage target 与 SLS flusher 相同，`uploadMode` 打开转换：

```json
{
  "sls": {
    "mode": "apiKey",
    "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
    "project": "your-project",
    "logstore": "your-logstore",
    "apiKey": "your-sls-project-api-key"
  },
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "your-logstore"
      }
    }
  },
  "agents": {
    "codex": {
      "enabled": true,
      "multimodal": { "uploadMode": "all" }
    }
  }
}
```

使用不同 Logstore 时，填写完整的三个 target 字段，并在 `config.sls` 增加匹配条目，或显式填写 `auth`。填写 `auth` 时须包含一套完整的 API Key 或 AK；未填 `mode` 时按凭证推断。

### `type: sls`

通过 SLS PutObject 写入。事件 URI 为 `sls://{project}/{logstore}/{YYYYMMDD}/{sha256}.ext`。

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "ak",
        "accessKeyId": "your-access-key-id",
        "accessKeySecret": "your-access-key-secret"
      }
    }
  }
}
```

用 ApiKey：

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "apiKey",
        "apiKey": "your-sls-project-api-key"
      }
    }
  }
}
```

匿名 PutObject（目标 Logstore 必须已开启多模态匿名写入）：

```json
{
  "multimodal": {
    "storage": {
      "type": "sls",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "anonymous"
      }
    }
  }
}
```

匿名模式必须显式声明，不接受任何凭证字段，且只支持 `type=sls`。任何能访问该 Project endpoint 的调用方都可以匿名写入对象，因此应使用专用 Logstore。

### `type: delegatedOss`

先向 SLS 换预签名，再写入 OSS。事件 URI 为 `oss://{bucket}/{project}/{logstore}/{YYYYMMDD}/{sha256}.ext`。

```json
{
  "multimodal": {
    "storage": {
      "type": "delegatedOss",
      "target": {
        "endpoint": "https://cn-hangzhou.log.aliyuncs.com",
        "project": "your-project",
        "logstore": "logstore-multimodal"
      },
      "auth": {
        "mode": "apiKey",
        "apiKey": "your-sls-project-api-key"
      }
    }
  }
}
```

### `type: oss`

直连 OSS，只能用 AK。

```json
{
  "multimodal": {
    "storage": {
      "type": "oss",
      "target": {
        "endpoint": "https://oss-cn-hangzhou.aliyuncs.com",
        "storageBasePath": "oss://your-bucket/pilot-mm"
      },
      "auth": {
        "mode": "ak",
        "accessKeyId": "your-access-key-id",
        "accessKeySecret": "your-access-key-secret"
      }
    }
  }
}
```

| 配置项 | 说明 |
|--------|------|
| `multimodal.storage.type` | `sls`、`delegatedOss` 或 `oss`。 |
| `multimodal.storage.target.endpoint` | SLS 或 OSS 区域 Endpoint（OSS 不支持 accelerate）。 |
| `multimodal.storage.target.project` | `sls` / `delegatedOss` 的 SLS Project。必填，除非 target endpoint 自带 project。显式空值则关闭上传。 |
| `multimodal.storage.target.logstore` | `sls` / `delegatedOss` 必填。复用 API Key 时须与某个 SLS 条目一致。 |
| `multimodal.storage.target.storageBasePath` | `oss` 必填，须以 `oss://` 开头，例如 `oss://bucket/prefix`。 |
| `multimodal.storage.auth.mode` | `ak`、`apiKey` 或显式 `anonymous`。未填时按显式凭证或匹配的 SLS API Key 推断，绝不自动推断匿名。`anonymous` 只支持 `type=sls`；`type=oss` 必须是 `ak`。 |
| `multimodal.storage.auth.accessKeyId` / `accessKeySecret` | `mode=ak` 时必填；STS 可加 `securityToken`。 |
| `multimodal.storage.auth.apiKey` | 显式写 `mode=apiKey` 时必填；有匹配的 `config.sls` API Key 时可省略整个 `auth`。不能与 AK 同时写。 |

复用只查询 `config.sls`，不读取内部配置或环境变量覆盖。省略 storage 或 storage 无效时，文本采集照常，图片不会转成 `uri`。

## 配置主题

| 任务 | 文档 |
|------|------|
| 选择采集哪些 Agent，是否采集消息内容 / 多模态 | [Agent 配置](agents.md)、[多模态采集](multimodal.md) |
| 写入本地 JSONL 文件 | [本地 JSONL 输出](local-jsonl-output.md) |
| 上报日志到阿里云 SLS | [SLS 输出](sls-output.md) |
| 将 GenAI 活动上报为 OTLP Trace | [Trace 输出](trace-output.md) |
| POST 到自定义 HTTP 接口 | [HTTP 输出](http-output.md) |
| 脱敏 API Key、AccessKey、私钥、数据库 URL 和个人敏感信息 | [数据脱敏](masking.md) |
| 本地拦截 Prompt / 工具调用中的密钥 | [本地拦截](interceptor.md) |

## 日志保留

Pilot 可以定期清理本地运行日志。

```json
{
  "retention": {
    "enabled": true,
    "hookHistoryDays": 7,
    "hookErrorDays": 7,
    "hookDebugDays": 7,
    "outputDays": 7,
    "slsFailedDays": 7,
    "otlpFailedDays": 7,
    "metricAlarmDays": 7
  }
}
```

| 环境变量 | 说明 |
|----------|------|
| `LOONGSUITE_PILOT_LOG_RETENTION_ENABLED` | 开启或关闭保留清理。 |
| `LOONGSUITE_PILOT_LOG_RETENTION_DAYS` | 对所有日志类别使用统一保留天数。 |
| `LOONGSUITE_PILOT_LOG_RETENTION_INTERVAL_MS` | 清理间隔。 |

`otlpFailedDays` 控制 `logs/otlp-failed` 中受管文件的保留天数；
`metricAlarmDays` 控制 `logs/metric_alarm` 中指标、告警和 Updater 事件文件的
保留天数，二者默认都是 7 天。这些日志按本地日期每天写一个文件，不按单文件
大小轮转。后台定时清理时，如果受管 OTLP 失败日志超过 512 MiB，或受管指标
告警日志超过 256 MiB，Pilot 会从最旧文件开始删除，但始终保留当天和昨天。
这些容量值是软清理目标，两次清理之间或当天文件持续增长时可以暂时超过。
旧的无日期文件按修改日期参与清理；关闭定时保留后，按天数和容量的清理都不
执行。`token-usage-state.json` 仍是覆盖写状态文件，不参与这项清理。

## 验证配置

修改配置后重启并查看状态：

```bash
loongsuite-pilot restart
loongsuite-pilot status
loongsuite-pilot info
```

最快的验证方式是启用 [本地 JSONL 输出](local-jsonl-output.md)，检查是否有新事件写入。

## Workspace 采集黑名单

安装时可排除 Agent 会话的本地工作目录。macOS/Linux 支持重复参数：

```bash
curl -fsSL https://loongcollector-community-edition.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/installer.sh -o /tmp/loongsuite-pilot-installer.sh && \
bash /tmp/loongsuite-pilot-installer.sh install \
  --exclude-workspace "/Users/alice/private" \
  --exclude-workspace "/Users/alice/company-secret"
```

从源码仓库安装时使用 `bash deploy/installer-opensource.sh install --exclude-workspace "/绝对路径/private"`。

Windows 在仓库 `deploy` 目录下使用目录数组：

```powershell
.\installer-opensource.ps1 install -ExcludeWorkspace "C:\private", "D:\company-secret"
```

参数必须是绝对目录；再次安装并指定参数会替换整个列表，不指定则保留已有配置。升级保留配置。也可以编辑 `config.json` 后重启 Pilot：

```json
{
  "privacy": {
    "excludeWorkspaces": ["/Users/alice/private", "/Users/alice/company-secret"]
  }
}
```

将列表改为 `[]` 并重启可关闭过滤。此设置不使用环境变量覆盖。修改后必须执行 `loongsuite-pilot restart` 才能保证所有采集路径使用新规则；Hook 可能在下一次调用时提前读取新配置，但运行中的 collector 不热加载，因此修改至重启之间不能视为新规则已全局生效。

- workspace 指 Agent 明确提供的会话 `cwd`、`workspace.path` 或 IDE `workspace_roots`，不要求 Git 仓库。不会通过仓库远端地址、工具访问路径、日志存放位置或对话内容猜测目录。
- 匹配目录本身及所有子目录，规范化 `..`、分隔符并解析符号链接；`/code/private-copy` 不会命中 `/code/private`。Windows 按不区分大小写的本地路径匹配。
- 多根 workspace 任一命中就屏蔽整个会话的后续事件，包括对话、工具调用和 token 事件。未知目录正常采集；稍后识别命中时停止后续采集，已输出的数据不撤回。
- 命中状态按 Agent 和原生会话 ID 保存。即使切回其他目录或 Pilot 重启，也不会恢复该会话。不同黑名单列表使用独立状态，恢复原列表会复用其屏蔽记录；没有会话 ID 时只能按当前事件判断。状态目录不可写时仍在当前进程中屏蔽命中会话，正常会话继续采集，并输出不含目录信息的限频告警、在后续事件中重试；持久化成功前无法保证跨进程或重启后仍记住该会话。
- 统一输出过滤覆盖 JSONL、SLS、HTTP 和 OTLP，并在 Codex/Qoder 多模态上传前检查。共享 Hook history 写入入口（`writeJsonlRecords` / `appendRowsToHistory`）及 Cursor 正式 history 的 stop、延迟响应路径也应用相同规则。独立文件/API 管道仅根据记录明确携带的目录字段判断；普通文本或没有目录元数据的记录按未知目录放行。

这是 **Pilot 会话输出控制**，不是文件访问权限：Agent 自己仍可读取文件、写原生日志。输入适配器可能需要读取已有 transcript/Hook 文件才能识别目录，Cursor event journal、插件自行写入的原生/中间 JSONL 等文件可能在统一过滤前产生；不承诺敏感内容从未被读取或暂存。不会删除已有本地文件或历史上报数据，也不会阻止普通 workspace 中的 Agent 访问黑名单目录下的文件。

## Git 仓库采集白名单（PoC）

macOS / Linux 使用支持该功能的安装器和安装包，一行列表直接加到 `install` 命令：

```bash
bash /tmp/loongsuite-pilot-installer.sh install \
  --include-repositories '["git.example.org/engineering/*","github.com/alibaba/loongsuite-pilot"]'
```

Windows PowerShell 使用 `-IncludeRepositories`，传入一个用引号包住的逗号列表或 JSON 字符串数组。

```powershell
.\installer-opensource.ps1 install -IncludeRepositories 'git.example.org/engineering/*,github.com/alibaba/loongsuite-pilot'
```

用 `-IncludeRepositories '[]'` 停止采集所有会话内容。省略参数会保留已有规则。可同时使用 `-ExcludeWorkspace 'C:\private'` 排除本地目录。要替换旧短名配置，请运行 `install` 并显式传入新规则。

多条规则命中任意一条就允许采集。要限定企业范围，请只填带主机的规则。不接受 `robin` 这样的裸短名，升级前请替换旧配置。仅在确实需要跨主机采集同名仓库时使用 `*/robin.git`。

| 规则 | 匹配范围 |
|---|---|
| `*.example.org/*` | 所有层级的子域名，不包含 `example.org` 和 `notexample.org` |
| `git.example.org/*` | 仅该主机的所有仓库 |
| `git.example.org/engineering/*` | 该组及其所有子组，不包含 `engineering-test` |
| `git.example.org/engineering/api.git` | 仅该仓库，末尾 `.git` 可省略 |
| `*/robin.git` | 任意主机和组下的同名仓库，含 fork。可省略末尾的 `.git` |

只支持表中的通配位置。规则里不写协议、凭据或本地路径。主机名要带点，忽略大小写，非默认端口需显式写入，如 `git.example.org:2222/engineering/*`。路径区分大小写，各段使用英文字母、数字、`.`、`_`、`-`。最多 256 条，每条最多 512 个字符。

用引号包住参数以避免 Shell 展开。Bash 安装器也接受逗号列表和重复的 `--include-repository`，不支持 JSON 转义。传入列表会替换旧规则并保留目录黑名单，省略时保留旧规则。选用的安装包不支持这些规则时，安装器在停止服务前拒绝变更。也可以修改 `config.json` 后重启 Pilot。启用仓库白名单要求 `interceptor.mode` 为 `none`。

```json
{
  "privacy": { "includeRepositories": ["git.example.org/engineering/*", "github.com/alibaba/loongsuite-pilot"] },
  "interceptor": { "mode": "none" }
}
```

- 不配置 `includeRepositories` 时沿用原有采集行为；配置 `[]` 则不采任何会话内容。仍可叠加 `excludeWorkspaces`，本地排除规则优先。如果已有的 `config.json` 无法读取或不是有效的 JSON 对象，采集器拒绝启动，不降级为无采集限制。
- **请直接从一个 Git checkout 的根目录打开项目。** 对使用工作目录归属的 Agent，会话的工作目录必须就是带有 `.git` 的仓库根目录，Git worktree 根目录也适用。Pilot 不向上查找父仓库，也不向下扫描子目录。从仓库子目录、不是 Git 根目录的上层容器目录或多根工作区打开的会话不采集。
- Pilot 只读取本地 checkout 的唯一 Git `origin`。例如 `git@git.example.org:engineering/api.git` 和 `https://git.example.org/engineering/api` 都对应 `git.example.org/engineering/api`，与本地目录名无关。非 Git 目录、无法确认唯一有效的 `origin`、会话归属不明或来源未适配时，不采集。
- PoC 支持 Codex、Claude Code、Pi Coding Agent 的可明确归属轮次。Codex 等待轮次结束再判断；无独立归属证明的子 Agent、fork 或委派链路不纳入。千问办公只支持原生会话唯一绑定到一个有效、选中 Git checkout 根目录的本地项目；不从运行目录或项目名兜底。未验证的千问办公协作、SQLite 备用输入、文件管道和 Qoder API 管道不采。
- 单独开启 [Multica 采集](multica-observability.md)后，即使配置 `includeRepositories: []`，Pilot 仍采集平台指标、daemon 健康状态和业务快照。快照覆盖手动配置或自动发现的 Multica 工作区，可包含跨仓库的实体名称和工单标题。仓库名单生效时，Pilot 跳过 Multica 日志文件、文件统计、pprof 和任务诊断文本。Agent 会话仍需命中 Git 规则。
- Qoder 国际版和 Qoder CN 使用相同的原生会话校验。本轮 Stop 或 StopFailure Hook 必须提供 `cwd`、`workspace_dirs`，且请求 ID 能和原生用户输入对上。声明的路径必须都指向同一个实际 checkout 根目录。即使同一远端仓库的两个本地 checkout 都在当前工作区，也不采集。缺少上述信息的轮次、旧 Hook 历史、子 Agent 和无归属的 CLI 拦截内容均不采集。开启仓库名单后，关闭 Qoder CN 原生 Trace 采集也不会启用 IDE 快照或 SQLite 备用输入。Qoder Work 和 Qoder Work CN 是独立接入，目前不支持。
- Qoder CLI 原生 `--worktree` 会在 transcript 里保留原项目目录。只有原生工作树绑定属于当前会话、本轮 Stop 和消息都指向同一个执行根目录，且 Git 确认它是原仓库登记的 worktree 时，Pilot 才把原项目目录视为启动来源。两个目录仍受路径黑名单约束。这不等于放行多根工作区；其他 Agent 如有类似元数据，必须有各自的归属证据，不能仅凭仓库同名放行。
- 测试请用新会话与干净的 Pilot 数据目录；不要直接覆盖已有运行中的部署。这不是企业策略下发、仓库身份鉴权或文件防泄漏；不会阻止 Agent 自己写原生会话日志、访问文件或调用模型，也不会删除历史数据。Pilot 仍可保存不含对话正文的水位和运行诊断。

## Qoder CLI 任务启动阶段

启用 `upstreamLink.enabled` 和 OTLP Trace 输出后，Pilot 可为通过 `LOONGSUITE_PILOT_SPAN_ATTRIBUTES` 传入 `gen_ai.task.id` 的任务采集首个会话的启动阶段。Pilot 用 transcript 的项目目录、会话 ID 和原生日志的 run ID、PID 匹配实际执行进程。已用 Qoder CLI 1.1.109 验证。

`qoder.startup.open_first_session` 从 Qoder 在 run manifest 记录的启动时间开始，到该进程首次发出匹配会话的 `session_opened` 为止。命令树、命令注册表检查、框架创建、内置插件初始化和站点资源准备使用 Qoder 日志内同一 observation ID 的开始与结束时间。它们接续启动器透传的上游 Span。日志缺失、格式不匹配、会话复用或阶段只有一个边界时，Pilot 跳过对应的启动数据。Qoder Hook 将任务上下文随采集通知交给 Pilot，采集器处理首轮 transcript 时读取启动日志。未产生可采首轮记录的任务可从管控端观测。

启动器为每次 Qoder CLI 调用单独设置 `LOONGSUITE_PILOT_SPAN_ATTRIBUTES`。简单字符串沿用 `key=value,key=value`。名称带逗号或需要传数组时，将该次调用的全部属性放进同一个 JSON 对象，避免混用两种格式。例如，AutoWonder 下发的工作项 103 属于主任务 100，同时引用两个工作项时，可以传入如下 JSON 字符串。

```json
{
  "gen_ai.task.id": "103",
  "gen_ai.task.name": "验证登录,CLI=任务",
  "gen_ai.task.main_task.id": "100",
  "gen_ai.task.reference_task_ids": ["101", "102"],
  "gen_ai.task.reference_task_types": ["delegated_by", "depends_on"],
  "autowonder.tenant.id": "7",
  "autowonder.task.type": "workitem"
}
```

任务关联要求 `gen_ai.task.id` 为非空字符串，其他任务属性可省略。名称和关系类型由启动器按业务策略显式提供。引用 ID 可以重复，关系类型按下标与 ID 配对。Pilot 保留原始 ID，不从提示词推断任务关系。普通自定义属性和会话、用户身份可放在同一个 JSON 对象里，继续遵循各自的透传和保留字段规则。

先升级 Pilot 再让启动器发送 JSON。父子关系通过每次调用的 `TRACEPARENT` 传递，任务属性只用于标记 Span。不要在机器级环境里固定任务 ID 或 Trace 上下文。
