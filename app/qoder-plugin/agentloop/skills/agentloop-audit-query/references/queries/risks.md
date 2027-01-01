# 风险概览与浏览参考 SQL

## 高危风险数与占比

```sql
* | SELECT count(*) AS risk_records,
  count_if(severity IN ('critical','high')) AS high_risk_records,
  1.0 * count_if(severity IN ('critical','high')) / nullif(count(*), 0) AS high_risk_ratio
FROM "incident-event"
WHERE risk_type IS NOT NULL AND risk_type <> '' AND risk_type <> '-'
```

此例按记录计数；需要风险对象数时使用 count(DISTINCT incident_event_id)。

## 风险分布与影响面

```sql
* | SELECT risk_type, rule_id,
  count(DISTINCT incident_event_id) AS risks,
  count(DISTINCT nullif(nullif(nullif(service_name, ''), 'null'), '-')) AS applications,
  count(DISTINCT nullif(nullif(nullif(agent_type, ''), 'null'), '-')) AS agent_types,
  count(DISTINCT nullif(nullif(nullif("user", ''), 'null'), '-')) AS users
FROM "incident-event" WHERE severity IN ('critical','high')
GROUP BY risk_type, rule_id
ORDER BY applications DESC, risks DESC, risk_type, rule_id LIMIT 10000
```

## 敏感数据类型分布

仅统计 `incident-event` 的两种敏感数据风险，按原始风险类型分别展示。沿用已确认的授权和接口时间范围；查询前确认 `entities` 和 `evidence_values` 均可用于 SQL 分析，否则不生成类型分布。类型按 [Schema](../schema.md#敏感数据类型) 派生，按 `incident_event_id` 去重计数，不展开数组或投影命中值。展示标签查 [枚举字典](../value-labels.md#敏感数据类型)。

```sql
* | WITH sensitive_incidents AS (
  SELECT incident_event_id, risk_type,
    CASE WHEN try(element_at(filter(CAST(json_parse(evidence_values) AS ARRAY(JSON)),
      e -> json_extract_scalar(e, '$.role') = 'sensitive_data'
       AND json_extract_scalar(e, '$.label') = 'sensitive.custom'), 1)) IS NOT NULL
      THEN 'sensitive.custom'
      ELSE try(element_at(filter(
        transform(CAST(json_parse(entities) AS ARRAY(JSON)), e -> json_extract_scalar(e, '$.type')),
        t -> regexp_like(t, '^(pii|secret)[.][a-z0-9_]+$')), 1)) END AS sensitive_data_type
  FROM "incident-event"
  WHERE risk_type IN ('data_disclosure_policy_violation', 'sensitive_data_exposure')
)
SELECT risk_type, sensitive_data_type, count(DISTINCT incident_event_id) AS risks
FROM sensitive_incidents
GROUP BY risk_type, sensitive_data_type
ORDER BY risks DESC, risk_type, sensitive_data_type
LIMIT 10000
```

## 日周对比与恶化风险

以下查询续接 [risk-periods.sql](risk-periods.sql)，按 `risk_type` 比较。接口时间覆盖当前、前日和前周三个窗口。

```sql
SELECT * FROM risk_growth ORDER BY current_count DESC, risk_type LIMIT 10000
```

恶化评分兼顾增长量与增长率，保留内置参考中的平滑和封顶参数。

```sql
, deltas AS (
  SELECT *, current_count - previous_day_count AS day_delta,
    current_count - previous_week_count AS week_delta
  FROM risk_growth
), scored AS (
  SELECT *, ln(current_count + 1) * (
    greatest(day_delta, 0) * least(greatest(
      1.0 * day_delta / greatest(previous_day_count, 10), 0), 3)
    + 0.5 * greatest(week_delta, 0) * least(greatest(
      1.0 * week_delta / greatest(previous_week_count, 10), 0), 3)) AS score
  FROM deltas WHERE current_count > 0 AND (day_delta > 0 OR week_delta > 0)
)
SELECT * FROM scored
ORDER BY score DESC, current_count DESC, risk_type LIMIT 1
```

## 风险摘要与趋势

```sql
* | SELECT cast(floor(__time__ / 3600) * 3600 AS bigint) AS hour_ts,
  count(DISTINCT incident_event_id) AS risks,
  count(DISTINCT CASE WHEN severity IN ('critical','high')
    THEN incident_event_id END) AS high_risks,
  count(DISTINCT risk_type) AS risk_types
FROM "incident-event" GROUP BY hour_ts ORDER BY hour_ts LIMIT 10000
```

摘要移除时间分组；会话影响面按 schema 的完整身份聚合。

## 风险事件列表

```sql
* | SELECT __time__ AS event_time, incident_event_id, source_scope,
  service_name, agent_type, "user" AS user_id, severity, confidence,
  risk_type, rule_id, data_exposure_surface, operation_stage, evidence_session_id
FROM "incident-event"
ORDER BY __time__ DESC, incident_event_id DESC LIMIT 0, 20
```

### 风险命中明细（增强版）

用于审计总览的 `incident-hit`。仅当目标 `incident-event` 的 `entities` 与 `evidence_values` 均开启统计（`doc_value: true`）时使用，否则保留总览 JSON 自带的基础查询。沿用原筛选和时间范围，按风险记录逐行展示，不输出命中值或风险摘要。敏感数据类型按共享 Schema 派生，命中字段取第一项证据的 `field`。

```sql
* | WITH incident_hits AS (
  SELECT agent_type, severity, risk_type, data_exposure_surface,
    try(json_extract_scalar(evidence_values, '$[0].field')) AS matched_field,
    CASE WHEN risk_type IN ('data_disclosure_policy_violation', 'sensitive_data_exposure') THEN
      (CASE WHEN try(element_at(filter(CAST(json_parse(evidence_values) AS ARRAY(JSON)),
        e -> json_extract_scalar(e, '$.role') = 'sensitive_data'
         AND json_extract_scalar(e, '$.label') = 'sensitive.custom'), 1)) IS NOT NULL
        THEN 'sensitive.custom'
        ELSE try(element_at(filter(
          transform(CAST(json_parse(entities) AS ARRAY(JSON)), e -> json_extract_scalar(e, '$.type')),
          t -> regexp_like(t, '^(pii|secret)[.][a-z0-9_]+$')), 1)) END)
    END AS sensitive_data_type
  FROM "incident-event"
)
SELECT coalesce(nullif(agent_type, ''), 'unknown') AS "Agent 类型",
  CASE severity WHEN 'critical' THEN '严重' WHEN 'high' THEN '高危'
    WHEN 'medium' THEN '中危' WHEN 'low' THEN '低危' ELSE coalesce(severity, '未记录') END AS "严重性",
  CASE risk_type WHEN 'data_disclosure_policy_violation' THEN '敏感数据违规披露'
    WHEN 'sensitive_data_exposure' THEN '敏感数据暴露' ELSE coalesce(risk_type, '未记录') END AS "风险类型",
  CASE sensitive_data_type WHEN 'sensitive.custom' THEN '自定义敏感数据'
    WHEN 'secret.cloud_credential' THEN '云服务凭证' WHEN 'secret.api_key' THEN 'API 密钥'
    WHEN 'secret.password' THEN '密码' WHEN 'secret.private_key' THEN '私钥'
    WHEN 'pii.idcard' THEN '身份证号' WHEN 'pii.landline' THEN '座机电话'
    WHEN 'pii.vehicle_info' THEN '车辆信息' WHEN 'pii.ip_address' THEN 'IP 地址'
    WHEN 'pii.email' THEN '邮箱地址' WHEN 'pii.phone' THEN '手机号'
    WHEN 'secret.generic_api_key' THEN '通用 API Key' WHEN 'secret.alibaba_cloud_ak' THEN '阿里云凭证'
    ELSE coalesce(sensitive_data_type, '未记录') END AS "敏感数据类型",
  CASE data_exposure_surface WHEN 'agent_input' THEN 'Agent 输入' WHEN 'model_input' THEN '模型输入'
    WHEN 'model_output' THEN '模型输出' WHEN 'tool_input' THEN '工具输入' WHEN 'tool_output' THEN '工具输出'
    WHEN 'agent_output' THEN 'Agent 输出' WHEN 'network_egress' THEN '网络外发' ELSE '未记录' END AS "落点",
  coalesce(matched_field, '未记录') AS "命中字段"
FROM incident_hits
```

## 风险证据说明

风险说明仅用于授权明细。用风险列表中的 `incident_event_id` 替换示例值，并沿用已确认的查询时间和原列表的全部授权谓词。示例按来源、应用和用户收窄；若原范围另有网关等限制，也必须保留，不能只凭事件 ID 查明细。授权范围无法确认时不执行。先确认目标 Logstore 的 `evidence_narrative` 可用于分析；若该列不可用，只保留 `reason` 和证据 ID 等已有列，沿用同一时间和授权谓词。

```sql
* | SELECT incident_event_id, reason, evidence_event_ids,
  try(json_extract_scalar(evidence_narrative, '$.title')) AS narrative_title,
  try(json_extract_scalar(evidence_narrative, '$.intent')) AS narrative_intent,
  try(json_extract_scalar(evidence_narrative, '$.behavior')) AS narrative_behavior,
  try(json_extract_scalar(evidence_narrative, '$.impact')) AS narrative_impact
FROM "incident-event"
WHERE incident_event_id = '<incident_event_id>'
  AND source_scope = '<allowed_source_scope>'
  AND service_name = '<allowed_service_name>'
  AND "user" = '<allowed_user>'
ORDER BY __time__ DESC LIMIT 1
```

旧记录和没有说明的风险仍返回，不按说明字段过滤。默认明细不读取时间线或原始摘录；明确需要且获授权时，再用相同范围单独读取所需时间线字段，仅在需要摘录时读取 `excerpt` 并在交付前脱敏。回查审计事实、直接原始证据和说明时间线时，分别使用 [Schema](../schema.md#分类与关联) 中的 ID 路径；不要把两个证据 ID 数组按下标配对。

## 检测发现分布

```sql
* | SELECT event_name, count(*) AS finding_records
FROM "audit-event"
WHERE event_domain = 'security'
  AND event_name NOT IN ('intent.user_intent','intent.custom_user_intent',
    'security.operation_risk_candidate','security.sensitive_data_candidate')
GROUP BY event_name ORDER BY finding_records DESC, event_name LIMIT 20
```

检测发现默认不计操作和敏感线索初筛候选；`security.prompt_injection`、`security.request_policy_violation` 仍计入检测发现，但只是指令初筛。`security.sensitive_data_exposure` 是已识别敏感值的事实，一行不一定只对应一个值，也不等于已确认违规披露。已确认风险另查 `incident-event`。
