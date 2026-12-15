# CMS Trace Project 路由

当 endpoint 域名不包含 Trace Project 时，通过 `cms.project` 单独指定：

```json
{
  "collectTrace": true,
  "cms": {
    "licenseKey": "your-license-key",
    "endpoint": "https://trace.example.com/apm/trace/opentelemetry",
    "workspace": "your-workspace",
    "project": "your-trace-project"
  }
}
```

Pilot 保留配置的 URL，分别从 `cms.project`、`cms.licenseKey`、`cms.workspace` 组装 `x-arms-project`、`x-arms-license-key`、`x-cms-workspace`。自定义入口必须能接收或转发 Trace 路径与这些请求头。这里指定的是 **Trace Project**，不是业务日志的 SLS Project；不用另配 `otlpTrace` exporter。`cms.isCname` 和 `cms.region` 是自监控路由元数据，不代替 Trace Project。

`LOONGSUITE_PILOT_CMS_PROJECT` 覆盖 `cms.project`。省略该字段时，普通 Project 级 CMS 地址继续按原规则从域名推导 Project。显式值必须符合 SLS Project 命名规则：3–63 个小写字母、数字或连字符，首尾为字母或数字。无效值只跳过该 CMS Trace 目标，不影响其他已配置后端。恢复域名推导时应删除该字段并取消环境变量，而不是传空值。

## SLS PrivateLink 默认终端节点

默认 `ep-...log.<region>.privatelink.aliyuncs.com` 域名标识连接，不是 Trace Project。将它用作 `cms.endpoint` 时，不论 URL 协议或 `cms.isCname` 是否开启，都必须显式配置 `cms.project`，否则跳过该 CMS Trace 目标。未写协议的 endpoint 默认使用 HTTPS。

HTTPS 会按配置的域名校验证书；证书不覆盖默认 EP 域名时，应使用证书覆盖的域名，并配置对应的私网 DNS 和网络连通性。Pilot 不会跳过 TLS 校验或自动降级到 HTTP。只有安全策略允许时才显式使用 HTTP；HTTP 不加密鉴权信息和 Trace 内容。

其他 exporter 设置见 [Trace 输出](trace-output.md)，英文说明见 [English guide](../cms-trace-routing.md)。
