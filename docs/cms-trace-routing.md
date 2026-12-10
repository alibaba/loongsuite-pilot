# CMS Trace Project Routing

Set `cms.project` when the endpoint hostname does not encode the Trace Project:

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

Pilot sends the explicit project as `x-arms-project`, alongside `x-arms-license-key` and `x-cms-workspace`, without rewriting the configured URL. The gateway must accept or forward the Trace path and these headers. This is the **Trace Project**, not the SLS Project used for business logs. No separate `otlpTrace` exporter is needed. `cms.isCname` and `cms.region` are self-monitoring metadata and do not select the Trace Project.

`LOONGSUITE_PILOT_CMS_PROJECT` overrides `cms.project`. Omitting the field preserves legacy project inference from a project-qualified CMS hostname. An explicit value must be a valid SLS project name: 3–63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit. An invalid value skips only this CMS Trace destination; other configured backends continue to export. To restore hostname inference, remove the field and unset the environment variable rather than setting an empty value.

## Default SLS PrivateLink Endpoint

A default `ep-...log.<region>.privatelink.aliyuncs.com` hostname identifies the connection, not the Trace Project. When used as `cms.endpoint`, it requires an explicit `cms.project`, regardless of the URL scheme or `cms.isCname`; otherwise Pilot skips that CMS Trace destination. Endpoints without a scheme default to HTTPS.

HTTPS validates the certificate against the configured hostname. If the certificate does not cover the default EP hostname, use a certificate-covered hostname with appropriate private DNS and connectivity. Pilot does not bypass TLS verification or automatically downgrade to HTTP. An explicit HTTP endpoint is supported only when permitted by your security policy; credentials and Trace data are not encrypted over HTTP.

See [Trace output](trace-output.md) for other exporter settings and [中文版](zh-CN/cms-trace-routing.md) for the Chinese guide.
