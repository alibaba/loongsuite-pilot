# 千问办公原生数据兼容

千问办公的身份隔离模式可能只加载项目级设置，不执行已注册在
`~/.qwenworkcn/settings.json` 的用户级 Hook。HookWatchdog healthy 只表示配置存在，
不代表千问办公执行了 Hook；退役的 win-env `disabled-cleanup` 不是采集禁用的证据。

`qwen-work-cn-trace` 保留 Hook 采集，同时只读轮询 Flash 引擎数据库。
Windows 桌面数据库从 `%APPDATA%/QwenWorkCN/data` 查找，兼容
`agents.identity-v2.db` 和 `agents.db`。原生引擎默认路径为
`~/.qwenworkcn/.harness/flash-cli/qwenwork/qwenwork.db`。

原生兜底要求桌面 `engineSessionBindingV1` 提供唯一的宿主/引擎会话映射、匹配的
存储路径与工作目录。缺失或歧义时不猜测身份。仅采集安装后新产生的、已完成的主会话
轮次；初次启动不补采历史。未完成轮次保留检查点，重启后继续。
Hook 优先；原生轮次完成后等待至少十秒，再通过同一 Trace 管道输出。
匹配时优先用提交请求的摘要。检查点保存最近 4096 条采集归属和已排除的 Hook 轮次，
即使迟到的 Hook 分批写入，也能识别同一轮的后续事件。两路读取进度一起提交。
投递取消时，两路一起退回上一次进度，重试时恢复对应的轮次边界。

配置 `privacy.includeRepositories` 时，仅采集带仓库来源标记的 Hook 记录。原生数据库
缺少该标记，因此暂停原生兜底。重新启用兜底时从启动时间起采集新增轮次。

模型调用、工具参数/结果、失败状态和逐调用 Token 来自原生记录，不推断实际响应模型。
完整的 JSON 对象和数组会还原成结构化字段，普通文本和带说明后缀的工具结果保留原文。
此兜底不提供同步拦截能力，也不把引擎子会话冒充主会话。

单轮超过 128 条消息、2048 个内容片段或消息、片段任一组超过 4 MiB 时，单独延后重试。
待完成队列达到 256 轮后仍为新消息保留读取额度。延后队列只存标识和时间，
至少等一分钟再重试，每次最多取两轮。超过 4096 轮时放弃最早排队的待重试项并告警。
数据库读取失败时保留原生进度，仍处理可用的 Hook。

排查时依次检查版本/实际存储路径、Hook 是否执行、原生绑定与消息、
`logs/input-state.json` 中 `qwen-work-cn-trace.extra.nativeFlash`、规范化输出和后端数据。
无 SLS 失败文件不能证明上报通道已验证。
