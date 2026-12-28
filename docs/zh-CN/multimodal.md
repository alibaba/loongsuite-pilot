# 多模态采集

[English](../multimodal.md) | 简体中文

> **实验性。** 多模态配置与事件字段可能调整。

LoongSuite Pilot 可以把 Agent 消息/工具结果中的媒体（图像的内联 base64 或本地路径，以及本地视频路径，读入后编码）在写时转为对象存储 `uri`，异步上传到 OSS 或 SLS PutObject，并在规范化事件中附带摘要字段。适用于需要保留媒体内容供下游分析，又不希望把巨大 base64 写进 JSONL 的场景。

`agents.<id>.multimodal.uploadMode` 决定是否、以及在哪些表面上把多模态转为 `uri`。

开启多模态还须显式填写 `config.multimodal.storage`；其凭证可复用匹配的 `config.sls` API Key。详见 [配置总览](configuration.md#多模态对象存储)。事件字段形态见 [输出事件 Schema](output-event-schema.md#多模态消息-parts)。

## 当前能力范围

| 项 | 现状 |
|----|------|
| 媒体类型 | **图像**和**视频**。音频后续再支持。 |
| 已实现 Agent | **`codex`**、**`qoder`（IDE 与 CLI）**、**`qoder-cn`（IDE 和 CLI 图片输入）**、**`qwen-work-cn`**、**`antigravity` / `antigravity-cli`**。其他 Agent 即使配置了 `uploadMode` 也不会转换或上传。 |

### 判定依据

各 Agent 的图片从哪来。开启后实际采哪些表面，见 [各 Agent 采集内容](#各-agent-采集内容)。

| Agent | 来源 | 形态 |
|-------|------|------|
| Codex | transcript | 内联 base64 data-URL |
| Qoder IDE | SQLite 附件；transcript | 本地路径 |
| Qoder CLI | transcript | 本地路径（粘贴 / `@` / Read / ImageGen），读盘后转 `uri` |
| Qoder CN IDE | SQLite | 当前请求的本地图片附件或剪贴板粘贴缓存 |
| Qoder CN CLI | transcript | 本地图片附件或剪贴板粘贴缓存 |
| 千问办公 | transcript | 本地路径（粘贴标签、`Read`、`qwenwork_media_read`、生成与展示工具） |
| Antigravity App / 新 IDE 和 CLI | transcript（`transcript.jsonl`） | 本地路径（`USER_INPUT`、`SYSTEM_MESSAGE`、`PLANNER_RESPONSE` 与工具结果 step 上的 `media[].uri`） |

## 如何开启

两处同时就绪：

1. 全局对象存储：显式写 `multimodal.storage`；满足条件时凭证可复用 SLS API Key。规则见 [配置指南](configuration.md#多模态对象存储)。
2. 目标 Agent 的 `uploadMode` 不为 `none`，且该 Agent 已实现提取。

示例（Codex + Qoder IDE）：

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
  },
  "agents": {
    "codex": {
      "enabled": true,
      "multimodal": { "uploadMode": "all" }
    },
    "qoder": {
      "enabled": true,
      "multimodal": {
        "uploadMode": "all",
        "allowedRootPaths": ["~/workspace/loongsuite-pilot"]
      }
    }
  }
}
```

修改配置后重启：

```bash
loongsuite-pilot restart
```

## uploadMode

按 Agent 配置在 `agents.<id>.multimodal.uploadMode`：

| 模式 | 行为 |
|------|------|
| `none` | 关闭多模态转换（默认）。 |
| `input` | 转换用户/非助手消息以及工具结果中的支持图片。 |
| `output` | 转换助手/模型输出中的支持图片（output 需该 Agent 有对应提取路径）。 |
| `all` | 同时开启已接线的全部表面。 |

未知取值会回落到 `none`。

## allowedRootPaths

`pathToUri` 只读取允许根内的文件。配置在 `agents.<id>.multimodal.allowedRootPaths`，与 **该 Agent 自己的默认根合并**（不是替换）。默认根写在各 Agent Input 上（`QoderTraceInput`、`CodexTranscriptInput`、`QwenWorkCNTraceInput`、`AntigravityInput`）；由 Input 自己合并用户配置并做一次规范化（`~` 展开、`realpath`），`multimodal` 只校验合并后的列表。

提取器仍会用 `agent.qoder.cwd` 拼相对 `@` / Read 路径，但 **不会** 自动把 cwd 加进允许根。工作区或 `~/Documents` 等目录需要写进 `allowedRootPaths`。

| Agent | 默认根 |
|-------|--------|
| `qoder` | `~/.qoder/tmp`（CLI 粘贴）、`~/.qoder/vibe_images`（ImageGen），以及桌面 IDE 粘贴缓存 `…/Qoder/SharedClientCache/cache/images`（`~/Library/Application Support/Qoder` / `%APPDATA%/Qoder` / `~/.config/Qoder`；远端 Linux hashed profile 是 `<appRoot>/<hash>/SharedClientCache/cache/images`）。 |
| `qoder-cn` | 当前 CLI 会话的 `~/.qoder-cn/tmp/<workspace>/images/<sessionId>/` 目录下的直接子文件。IDE 默认不允许任何图片目录。 |
| `codex` | `~/.codex`（预留；Codex 目前走内联 base64，不读盘）。 |
| `qwen-work-cn` | `~/.qwenworkcn/workspace`（剪贴板粘贴的 `uploads/`）、`~/.qwenworkcn/tmp`。 |
| `antigravity` / `antigravity-cli` | 分别为 `~/.gemini/antigravity/brain` 和 `~/.gemini/antigravity-cli/brain`。 |

UNC/设备路径、符号链接都会跳过。图片后缀只认图片文件头，认不出就跳过。视频后缀 `.mp4`、`.mov`、`.m4v`、`.3gp`、`.3g2` 要有偏移 4 处的 `ftyp`，且 major brand 不是 `M4A `、`M4B `、`M4P `；`.webm`、`.mkv` 要有 EBML 头；`.avi` 要有 `RIFF` 且偏移 8 为 `AVI `。后缀和文件头不是同一族就跳过。本地路径一律按文件系统路径处理；后缀后的 URL query（例如 markdown 里的 `a.png?x=1`）不会剥掉，`pathToUri` 不会回退到去掉 query 的路径。

## 各 Agent 采集内容

下表说明开启多模态后，各 Agent 实际会采集什么。后续接入新 Agent 时在此补充。

| Agent | 是否生效 | 采集内容 |
|-------|----------|----------|
| `codex` | 是 | 见下方 [Codex](#codex)。 |
| `qoder` | 是 | 见下方 [Qoder IDE](#qoder-ide) 与 [Qoder CLI](#qoder-cli)。 |
| `qoder-cn` | 是 | 支持 [IDE](#qoder-cn-ide) 和 [CLI](#qoder-cn-cli) 的图片输入。 |
| `qwen-work-cn` | 是 | 见下方 [千问办公](#千问办公)。 |
| `antigravity` / `antigravity-cli` | 是 | 见下方 [Antigravity](#antigravity)。 |
| 其他 | 否 | 配置 `uploadMode` 目前无效，等待对应 extractor 落地。 |

### Codex

Codex 在写时把匹配的 `input_image` data-URL 转为 `uri` part，不再把 base64 写入 JSONL。上传异步进行，可能产生乐观 `uri`（见下方 [悬空 URI](#悬空-uri与消费方约定)）。

| `uploadMode` | Codex 采集表面 | 典型用户操作 |
|--------------|----------------|--------------|
| `none` | 不转换 | — |
| `input` | 用户消息与工具结果中的 `input_image` | 粘贴剪贴板、Add file / Files mentioned；提示里贴路径后由 `view_image` 读入；生成后再 `view_image`（`function_call_output`） |
| `output` | 目前不转换 | 助手消息尚无提取落点；工具结果跟随 `input`。 |
| `all` | 用户消息与工具结果 | 同时覆盖粘贴/加文件与工具读图/生成图 |

注意：

- Prompt 或回复文本中出现图像路径，不等于会采到多模态图片；必须以 transcript 里的 base64 `input_image` 为准。本地路径常出现在伴随的 `input_text`（`Files mentioned` / `<image path="...">`）中并会保留；Pilot 只从 companion data-URL 上传，避免按路径二次读文件。

### Qoder IDE

Qoder IDE（`qoder`）在 `qoder-trace` 采集路径上，于 IDE token 富化之后做写时转换：检测到图像本地路径后走 `MultimodalProcessor.pathToUri`（读盘 bytes → uri）→ 事件中的 `uri` part。配置键为 `agents.qoder.multimodal`。同管道的 JetBrains 会话（`qoder-idea`）会跳过。失败 fail-open，不影响原有文本/token 采集。

| `uploadMode` | Qoder IDE 采集表面 | 典型用户操作 / 事件 |
|--------------|--------------------|---------------------|
| `none` | 不转换 | — |
| `input` | 从 SQLite 读取；`tool.result` 文本中的 `Image file: <path>` 或 ImageGen `absolute path of the image is: <path>` | 粘贴 / @ 图像；引用视频文件；Read 读图、ImageGen 生成图 |
| `output` | `llm.response` 的 `gen_ai.output.messages` 文本中的 `![...](path)`（图像扩展名）；`tool.call` 中的图片 `file_path` | 助手回复中嵌入已读/生成图；按路径 Read 读图 |
| `all` | 以上全部 | 覆盖附件、工具读图/生成与输出展示 |

注意：

- 仅 Glob 发现、未实际视觉读取的路径不会采集。
- 同一路径在 tool 与 output 同时出现时，进程内路径缓存避免重复读盘；对象上传仍按内容 sha256 去重。

### Qoder CLI

Qoder CLI（`qoder-cli`，配置键仍为 `agents.qoder.multimodal`）走同一条 `qoder-trace` 采集路径，在 CLI token 富化之后做写时转换。不查 SQLite；助手最终回复通常不含嵌入图，`output` 转 `tool.call` 中的图片路径，工具结果跟随 `input`。失败 fail-open。

| `uploadMode` | Qoder CLI 采集表面 | 典型用户操作 / 事件 |
|--------------|--------------------|---------------------|
| `none` | 不转换 | — |
| `input` | 合并 `agent.qoder.attachments[].filename`、`[Image: source: <path>]`、`@path`（相对路径拼 `agent.qoder.cwd`）、`文件：<image 或 video path>`（CLI 1.1.61 粘贴引用），再按解析后路径去重；以及 `tool.result` 中的 `Read image: <path>`、`Image file: <path>`、ImageGen `absolute path of the image is: <path>` | 粘贴图像、`@` / `--attachment`；文本里给路径后由 Read 读图；ImageGen 生成后再 Read 预览 |
| `output` | `tool.call` 中的图片 `file_path` | 文本里给路径后由 Read 读图；查找后再 Read |
| `all` | 用户附件、工具结果图与工具调用路径 | 覆盖粘贴/`@` 与工具读图/生成 |

注意：

- 仅 Glob 列出、未实际 `Read`/`ImageGen` 的路径不会采集。
- OSS 预签名/匿名 URL 不作为采集源；以本地路径 `pathToUri` 为准。
- CLI（1.1.29）会在 transcript 写入 `type: "attachment"` / `image_file.filename`（本地绝对路径）。Hook 只把本轮 `image_file` 原样拷到 `agent.qoder.attachments`；Input 把它和 `[Image: source:]` / `@` 一起提取、解析后去重，出站前丢掉这个载体字段。

### Qoder CN IDE

将 `agents.qoder-cn.multimodal.uploadMode` 设为 `input` 或 `all`，并将 IDE 的图片缓存目录加入 `agents.qoder-cn.multimodal.allowedRootPaths`。在 Windows 上，Qoder CN IDE 1.46.0 将文件附件中的图片和剪贴板粘贴的图片都保存在 `%APPDATA%\QoderCN\SharedClientCache\cache\images` 下。请填写希望授权的具体缓存目录的绝对路径。CLI 默认允许的目录不适用于 IDE 输入。

Pilot 使用会话 ID 和请求 ID 在 CN 数据库中查询 `chat_record.extra.attachedImagePaths`。纯图片提问时，如果 IDE 在会话记录中省略了用户消息，Pilot 需要匹配的 `UserPromptSubmit` Hook 和数据库记录才能还原这一轮。无法确认图片属于本轮提问时会跳过该图片。后续的纯文本追问不会复用之前的图片。

### Qoder CN CLI

将 `agents.qoder-cn.multimodal.uploadMode` 设为 `input` 或 `all` 即可采集 `qoderclicn` 的输入图片。同一次提问中多次使用 `--attachment` 时，即使图片之间夹有文档，Pilot 也会按顺序采集图片。使用剪贴板粘贴（`Alt+V`）时，Pilot 从同一会话、同一提问的隐藏消息中取得缓存路径。

默认仅允许当前会话的图片缓存目录。若图片在该目录之外，或缓存通过目录链接重定向到其他位置，请将实际目标目录加入 `agents.qoder-cn.multimodal.allowedRootPaths`。Pilot 会跳过指向单个文件的符号链接。

Pilot 会忽略提示词中手写的图片路径，也不会下载远端图片。文件不可用或超出允许范围时，仍会采集文本。IDE 图片输入的配置见 [Qoder CN IDE](#qoder-cn-ide)。暂不支持 Qoder CN 桌面端和工具中的图片。

### 千问办公

千问办公（`qwen-work-cn`）在 `qwen-work-cn-trace` 上、turn 富化之后做写时转换。配置键为 `agents.qwen-work-cn.multimodal`。Hook 不改。用户粘贴和工具里的本地图片、视频路径转成 `uri`。失败 fail-open。

| `uploadMode` | 千问办公采集表面 | 典型用户操作 / 事件 |
|--------------|------------------|---------------------|
| `none` | 不转换 | — |
| `input` | 用户消息里的粘贴标签；`qwenwork_media_read` 结果的 `data.files[].source`（`kind` 为 `image` 或 `video`）；`qwenwork_media_task` 在 `status` 为 `completed` 时的 `files`；`qwenwork_file_present_files` 结果的 `artifacts[].filePath` | 粘贴、选择、拖入；模型找图或读视频；生成完成并展示 |
| `output` | `Read` 的 `file_path`；`qwenwork_media_read` 调用的 `files`；`qwenwork_file_present_files` 调用的 `files[].file_path` | 消息里写路径后由 Read 读取；模型找图或读视频；把已生成文件交给界面 |
| `all` | 以上全部 | 覆盖粘贴、读图和生成 |

注意：

- `qwenwork_image_generate` 或 `qwenwork_video_generate` 的 `pending` 结果、`qwenwork_media_task` 调用里的 `output_name`、`mcp_workspace_bash` 的命令文本、只写文件名且没有读取的文本，都不取。
- `qwenwork_media_read` 结果里缺 `kind`，或 `kind` 不是 `image` / `video` 的项不取。
- 展示结果里的 `uri` 和 `originalUri` 与 `filePath` 是同一路径，只取 `filePath`。
- OSS URL 不作为采集源。
- 会话目录里的选择、拖入、Read、找图和生成文件要能读盘，需要写进 `allowedRootPaths`。

### Antigravity

Antigravity 从 `<dataRoot>/brain/<sessionId>/.system_generated/logs/transcript.jsonl` 中的 `media[].uri` 提取本地图片与视频路径，经 `MultimodalProcessor.pathToUri` 转为 `uri` part。App 和新 IDE 共用 `agents.antigravity.multimodal`，CLI 使用 `agents.antigravity-cli.multimodal`。媒体转换失败时继续采集文本和 token。

| `uploadMode` | Antigravity 采集表面 | 典型用户操作 / 事件 |
|--------------|----------------------|---------------------|
| `none` | 不转换 | — |
| `input` | `USER_INPUT` / step-0 `SYSTEM_MESSAGE` 的 `media[].uri`（`other` 与 `llm.request` `messages_delta`）以及工具结果 step 的 `media[].uri`（`tool.result` 与 `llm.request` `messages_delta`） | 粘贴/附加图片或视频；浏览器截图或工具返回的媒体 |
| `output` | `PLANNER_RESPONSE` 的 `media[].uri`（`llm.response` `gen_ai.output.messages`） | 助手回复附带的生成/渲染图片或视频 |
| `all` | 以上全部 | 覆盖用户附件、工具结果媒体与助手输出媒体 |

注意：

- 默认 `allowedRootPaths` 为 `<dataRoot>/brain`（与用户配置的 `allowedRootPaths` 合并并在启动时规范化一次）；允许根之外的路径、UNC/设备路径和符号链接会被跳过。
- 单个轮询周期内按 `(stepIndex, direction)` 缓存解析结果，跨 `other` / `tool.result` / `llm.request` 复用时不会重复读盘。

## 输出形态（简述）

- 消息 / 工具结果的 `parts` 中出现 `type: "uri"`（含 `mime_type` 等），而不是内联 base64。
- 可选摘要按 `uri` 已经落在的位置分开：`gen_ai.input.multimodal_metadata`（输入与工具输出）、`gen_ai.output.multimodal_metadata`（输出与工具调用）。`gen_ai.input.multimodal_metadata_delta` 只摘要本条 `messages_delta` 与 `tool.call.result`，不扫累计 `messages`。

完整字段说明见 [输出事件 Schema](output-event-schema.md#多模态消息-parts)。

## 悬空 URI 与消费方约定

Pilot 采用写时乐观 `uri`：事件可先带上 storage `uri`，上传在后台异步完成。下列情况对象可能永远不会出现在存储中（dangling），并打 warn 日志：

| 场景 | 说明 |
|------|------|
| 上传队列满 | 仍返回 `uri`，但跳过入队。 |
| 上传失败 | PUT / 重试失败后不再补传。 |
| 进程关停超时 | `MultimodalProcessor.shutdown()` 对 in-flight 上传最多再等约 **1.5s**（`MULTIMODAL_SHUTDOWN_TIMEOUT_MS`）。 |

关停超时**不等于**把上传判失败：底层仍是未 settle 的 Promise，PUT 可能还在进行。超时后关停路径不再继续等待，uploader 会标记 `closed`（完成时也不再写入进程内 `successKeys`）；随后进程很快 `exit`，尚未完成的请求可能被打断。因此对象是否最终落盘**不保证**——可能已上传成功，也可能永久缺失。事件字段本身无法区分这两种结果；运维侧可结合日志判断。

这是有意取舍：图片是文本链路的补充信息，不阻塞进程退出；blob 只在内存中，没有像部分 SLS sender 那样「drain 不完落盘下次再发」的兜底。关停顺序上，带 `uri` 的事件通常已先 flush，随后 checkpoint / transcript offset 会推进，下次启动不会重读同一行，因此该窗口内未完成的上传**不会被重放补传**。

## 相关文档

- [配置总览 · 多模态对象存储](configuration.md#多模态对象存储) — 全局 OSS / SLS 基础设施。
- [Agent 配置](agents.md) — `agents.<id>.multimodal.uploadMode` 入口。
- [输出事件 Schema](output-event-schema.md) — `uri` part 与 metadata 字段。
- [数据脱敏](masking.md) — 文本密钥脱敏（与多模态媒体上传独立）。
