# 行为分析参考 SQL

除“按写入来源查询”外，以下查询续接 [application-base.sql](application-base.sql)，完整形式为 `* |` + CTE + SELECT。

## 按写入来源查询

- **只查网关**：在单个应用原始 Logstore 的索引查询中使用 `__topic__: "app-apig"`。跨表 SQL 在两张应用原始表的读取分支都加 `AND __topic__ = 'app-apig'`；只查 Trace 时用 `AND __topic__ = 'app-trace'`。
- **只查审计日志（Pilot）**：两张应用原始表都加 `AND coalesce(nullif(__topic__, 'null'), '') IN ('', 'agentActivity')`，覆盖缺失、空串、字面量 `null` 和 `agentActivity`。精确匹配 `agentActivity` 会漏掉兼容记录，`!= 'app-apig'` 则会混入 Trace 或其他主题。
- **对比三类来源**：用以下独立查询统计应用事件记录数，缺少用户或 Agent 的记录仍计入；其他主题不计入三类。复刻审计页面的默认来源时选审计日志，显式查全部来源时不加 Topic 条件；本 Skill 的公共行为和用量 SQL 保持原有不过滤的口径。两张表均须支持 `__topic__` 的 SQL 分析，并沿用同一接口时间及各自适用的授权和业务条件。显示名查[枚举字典](../value-labels.md#来源领域与严重性)。

```sql
* | WITH source_events AS (
  SELECT __topic__ AS ingest_topic FROM "agent-event"
  WHERE __time__ >= {{from}} AND __time__ < {{to}}
  UNION ALL
  SELECT __topic__ AS ingest_topic FROM "agent-event-webtracking"
  WHERE __time__ >= {{from}} AND __time__ < {{to}}
)
SELECT source_topic, count(*) AS events
FROM (
  SELECT CASE WHEN coalesce(nullif(ingest_topic, 'null'), '') = ''
    THEN 'agentActivity' ELSE ingest_topic END AS source_topic
  FROM source_events
) AS classified
WHERE source_topic IN ('agentActivity', 'app-trace', 'app-apig')
GROUP BY source_topic ORDER BY source_topic
```

## 活跃 Agent、会话与行为量

```sql
SELECT count(DISTINCT nullif(nullif(agent_id, ''), 'null')) AS active_agents,
  count(DISTINCT CASE WHEN session_id IS NOT NULL THEN
    json_format(CAST(ARRAY[source_scope, user_id, service_name, session_id] AS JSON))
  END) AS sessions,
  count_if(event_name = 'gen_ai.model.request') AS model_requests,
  count_if(event_name = 'gen_ai.tool.call') AS tool_calls,
  count_if(event_name IN ('gen_ai.model.request','gen_ai.model.response',
    'gen_ai.tool.call','gen_ai.tool.result')) AS total_behavior
FROM event_base
```

## 行为趋势与构成

```sql
SELECT cast(floor(ts / 3600) * 3600 AS bigint) AS hour_ts,
  agent_type, event_name, count(*) AS events
FROM event_base
GROUP BY hour_ts, agent_type, event_name ORDER BY hour_ts, agent_type, event_name LIMIT 10000
```

按 model、tool_name 分组可得到模型和工具构成；命令、文件、网络分类按 schema 中的工具语义提取。

## 工具错误率

以下统计工具调用事件自带的错误标记。

```sql
SELECT tool_name, count(*) AS tool_calls,
  count_if(nullif(nullif(error_type, ''), 'null') IS NOT NULL
    OR nullif(nullif(error_message, ''), 'null') IS NOT NULL) AS errors,
  1.0 * count_if(nullif(nullif(error_type, ''), 'null') IS NOT NULL
    OR nullif(nullif(error_message, ''), 'null') IS NOT NULL) / count(*) AS error_rate
FROM event_base WHERE event_name = 'gen_ai.tool.call'
GROUP BY tool_name ORDER BY error_rate DESC, tool_name LIMIT 20
```

错误仅在结果事件中时，先按完整 Tool Call 身份聚合结果再关联调用。

## 高活跃 Session 与时长

```sql
SELECT source_scope, user_id, service_name, session_id,
  min(ts) AS first_time, max(ts) AS latest_time,
  max(ts) - min(ts) AS observed_duration_seconds,
  count_if(event_name IN ('gen_ai.model.request','gen_ai.model.response',
    'gen_ai.tool.call','gen_ai.tool.result')) AS total_behavior
FROM event_base WHERE session_id IS NOT NULL
GROUP BY source_scope, user_id, service_name, session_id
ORDER BY total_behavior DESC, latest_time DESC, session_id LIMIT 20
```

时长为查询窗口内首尾观测时间差；按该结果分桶可生成 Session 时长分布。

## Turn 动作分布与日内活跃度

```sql
, turns AS (
  SELECT source_scope, user_id, service_name, session_id, turn_id,
    min(ts) AS first_time,
    count_if(event_name = 'gen_ai.tool.call' AND
      tool_name IN ('write','edit','apply_patch','exec','Write','Edit','MultiEdit',
        'Bash','Shell','exec_command','run_in_terminal')) AS actions
  FROM event_base WHERE session_id IS NOT NULL AND turn_id IS NOT NULL
  GROUP BY source_scope, user_id, service_name, session_id, turn_id
)
SELECT actions, count(*) AS turns FROM turns GROUP BY actions ORDER BY actions LIMIT 10000
```

Turn 动作量不等于业务产出。日内活跃度使用同一 turns CTE，将末尾 SELECT 换为：

```sql
SELECT cast(floor((first_time + 28800) / 3600) AS bigint) % 24 AS hour_of_day,
  count(*) AS turns
FROM turns GROUP BY hour_of_day ORDER BY hour_of_day
```

此例按 UTC+8 统计 0–23 小时分布。
