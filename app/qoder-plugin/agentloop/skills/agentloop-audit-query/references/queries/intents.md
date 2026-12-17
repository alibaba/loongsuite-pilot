# 意图审计参考 SQL

## 意图数量与趋势

```sql
* | WITH risk_sessions AS (
  SELECT DISTINCT source_scope, "user" AS user_id,
    coalesce(nullif(nullif(service_name, 'null'), '-'), '') AS service_key,
    evidence_session_id
  FROM "incident-event"
  WHERE risk_type NOT IN ('', '-', 'null')
    AND source_scope NOT IN ('', '-', 'null') AND "user" NOT IN ('', '-', 'null')
    AND evidence_session_id NOT IN ('', '-', 'null')
)
SELECT count(*) AS intent_records,
  count(r.evidence_session_id) AS intent_rows_with_risk,
  1.0 * count(r.evidence_session_id) / nullif(count(*), 0) AS risk_session_ratio
FROM "audit-event" i LEFT JOIN risk_sessions r
  ON i.source_scope = r.source_scope AND i."user" = r.user_id
  AND coalesce(nullif(nullif(i.service_name, 'null'), '-'), '') = r.service_key
  AND i.evidence_session_id = r.evidence_session_id
WHERE i.event_name IN ('intent.user_intent','intent.custom_user_intent')
```

新意图的 `event_domain` 固定为 `user_intent`。`intent_rows_with_risk` 统计所在会话已有风险的意图行，`risk_session_ratio` 的分母为全部意图行数。同一会话的多条风险只匹配每条意图一次。

汇总和明细都按来源、用户、应用、证据会话 ID 关联。应用名为 NULL、空串、`null` 或 `-` 时统一视为缺失，只匹配同样缺少应用名的记录。来源、用户或证据会话 ID 缺失的意图仍计入总数，不参与风险匹配。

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
* | WITH intent_sessions AS (
  SELECT DISTINCT source_scope, "user" AS user_id,
    coalesce(nullif(nullif(service_name, 'null'), '-'), '') AS service_key,
    evidence_session_id
  FROM "audit-event"
  WHERE event_name IN ('intent.user_intent','intent.custom_user_intent')
    AND source_scope NOT IN ('', '-', 'null') AND "user" NOT IN ('', '-', 'null')
    AND evidence_session_id NOT IN ('', '-', 'null')
)
SELECT r.__time__ AS event_time, r.incident_event_id, r.source_scope, r.service_name,
  r."user" AS user_id, r.risk_type, r.risk_subtype, r.rule_id,
  r.severity, r.evidence_session_id
FROM "incident-event" r JOIN intent_sessions i
  ON r.source_scope = i.source_scope AND r."user" = i.user_id
  AND coalesce(nullif(nullif(r.service_name, 'null'), '-'), '') = i.service_key
  AND r.evidence_session_id = i.evidence_session_id
WHERE r.risk_type NOT IN ('', '-', 'null')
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
