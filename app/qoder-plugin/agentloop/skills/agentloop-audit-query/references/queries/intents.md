# 意图审计参考 SQL

## 意图数量与趋势

```sql
* | SELECT count(*) AS intent_records,
  count_if(evidence_session_id IN (
    SELECT evidence_session_id FROM "incident-event"
    WHERE risk_type IS NOT NULL AND risk_type <> '' AND risk_type <> '-'
  )) AS intent_rows_with_risk,
  1.0 * count_if(evidence_session_id IN (
    SELECT evidence_session_id FROM "incident-event"
    WHERE risk_type IS NOT NULL AND risk_type <> '' AND risk_type <> '-'
  )) / nullif(count(*), 0) AS risk_session_ratio
FROM "audit-event"
WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
```

新意图的 `event_domain` 固定为 `user_intent`。`intent_rows_with_risk` 是同一会话已有风险的意图行，不是风险意图行。

```sql
* | SELECT cast(floor(__time__ / 3600) * 3600 AS bigint) AS hour_ts,
  event_domain, count(*) AS intents
FROM "audit-event"
WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
GROUP BY hour_ts, event_domain ORDER BY hour_ts, event_domain LIMIT 10000
```

## 意图分类与 Token 分布

```sql
* | SELECT intent_category, intent_subcategory,
  count(*) AS intents,
  sum(try_cast(usage_total_tokens AS bigint)) AS allocated_tokens
FROM "audit-event"
WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
  AND event_domain = 'user_intent'
GROUP BY intent_category, intent_subcategory
ORDER BY intents DESC, intent_category, intent_subcategory LIMIT 10000
```

usage_total_tokens 是意图分摊量，不是完整 Session 用量。

## 用户与会话概览

```sql
* | SELECT source_scope, "user" AS user_id, service_name, evidence_session_id,
  count(*) AS intents, max(__time__) AS latest_time
FROM "audit-event"
WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
GROUP BY source_scope, "user", service_name, evidence_session_id
ORDER BY latest_time DESC LIMIT 100
```

## 会话风险明细

```sql
* | SELECT r.__time__ AS event_time, r.incident_event_id,
  r."user" AS user_id, r.risk_type, r.risk_subtype, r.rule_id,
  r.severity, r.evidence_session_id
FROM "incident-event" r
WHERE r.evidence_session_id IN (
  SELECT evidence_session_id FROM "audit-event"
  WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
    AND evidence_session_id IS NOT NULL AND evidence_session_id <> ''
)
ORDER BY r.__time__ DESC, r.incident_event_id DESC LIMIT 0, 20
```

新意图事件不写 `risk_type`。敏感规则看 `rule_id`，旧行的 `rule_id` 为空，子类仍在 `risk_subtype`。

## 意图 × 模型 × 平均 Session Token

续接 [application-base.sql](application-base.sql) 和 [usage-aggregates.sql](usage-aggregates.sql)。

```sql
, labels AS (
  SELECT DISTINCT source_scope, "user" AS user_id,
    nullif(nullif(service_name, ''), 'null') AS service_name,
    evidence_session_id AS session_id, intent_category, intent_subcategory
  FROM "audit-event"
  WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
    AND event_domain = 'user_intent'
    AND __time__ >= {{from}} AND __time__ < {{to}}
)
SELECT i.intent_category, i.intent_subcategory, u.model,
  count(*) AS matched_session_model_groups,
  avg(u.session_tokens) AS avg_session_model_tokens
FROM session_model_usage u JOIN labels i
  ON u.source_scope = i.source_scope AND u.user_id = i.user_id
  AND u.session_id = i.session_id
  AND (u.service_name = i.service_name
    OR (u.service_name IS NULL AND i.service_name IS NULL))
GROUP BY i.intent_category, i.intent_subcategory, u.model
ORDER BY i.intent_category, i.intent_subcategory, u.model LIMIT 10000
```

同一 Session 可有多个意图，跨意图不能相加；关联覆盖与身份规则见 schema。
