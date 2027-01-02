"""Run audit reference queries against synthetic events, sessions and risks."""
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import unittest


SKILLS = Path(__file__).resolve().parents[1] / "skills"
QUERIES = SKILLS / "agentloop-audit-query" / "references" / "queries"
DOC = QUERIES / "intents.md"
DASHBOARD = SKILLS / "agentloop-audit-dashboard" / "examples" / "audit-overview-dashboard.json"


def dashboard_query(title):
    dashboard = json.loads(DASHBOARD.read_text(encoding="utf-8"))
    chart = next(c for c in dashboard["charts"] if c["title"] == title)
    return chart["search"]["chartQueries"][0]


def query(section, doc=DOC):
    text = doc.read_text(encoding="utf-8").split("## " + section + "\n", 1)[1]
    return re.search(r"```sql\n\* \| (.*?)\n```", text, re.S).group(1)


class IntentRiskSqlTests(unittest.TestCase):
    def check_queries(self, intents, incidents, expected_rows, expected_ids):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("""
                CREATE TABLE "audit-event" (source_scope, "user", service_name,
                    evidence_session_id, event_name);
                CREATE TABLE "incident-event" (source_scope, "user", service_name,
                    evidence_session_id, incident_event_id, risk_type, __time__,
                    rule_id, severity);
            """)
            db.executemany('INSERT INTO "audit-event" VALUES (?,?,?,?,?)', intents)
            db.executemany('INSERT INTO "incident-event" VALUES (?,?,?,?,?,?,1,NULL,NULL)', incidents)
            total, matched, ratio = db.execute(query("意图数量与趋势")).fetchone()
            self.assertEqual((total, matched), (len(intents), expected_rows))
            self.assertEqual(ratio, expected_rows / len(intents) if intents else None)
            db.row_factory = sqlite3.Row
            rows = db.execute(query("会话风险明细")).fetchall()
            self.assertCountEqual([row["incident_event_id"] for row in rows], expected_ids)

    def test_same_session_id_does_not_cross_identity_boundaries(self):
        intent = ("application", "alice", "app-a", "shared", "intent.user_intent")
        self.check_queries([intent], [
            ("application", "bob", "app-a", "shared", "different-user", "prompt_injection"),
            ("application", "alice", "app-b", "shared", "different-app", "prompt_injection"),
            ("runtime", "alice", "app-a", "shared", "different-source", "prompt_injection"),
            ("application", "alice", None, "shared", "missing-app", "prompt_injection"),
        ], 0, [])

    def test_counts_intent_rows_and_returns_each_incident_once(self):
        same = ("application", "alice", "app-a", "shared")
        self.check_queries([
            (*same, "intent.user_intent"), (*same, "intent.custom_user_intent"),
            ("application", "alice", "app-b", "shared", "intent.user_intent"),
        ], [(*same, "one", "prompt_injection"), (*same, "two", "authorization_violation")],
            2, ["one", "two"])

    def test_normalizes_missing_service_before_deduplication(self):
        intents = [("runtime", "bob", app, "s", "intent.user_intent") for app in (None, "", "null", "-")]
        incidents = [("runtime", "bob", app, "s", str(i), "prompt_injection")
                     for i, app in enumerate(("", None, "null", "-"))]
        self.check_queries(intents, incidents, 4, ["0", "1", "2", "3"])

    def test_incomplete_identity_and_empty_risk_are_not_matches(self):
        identities = [("application", "alice", None, key) for key in (None, "", "-", "null")]
        identities.extend([("application", "", None, "s"), ("", "alice", None, "s")])
        valid = ("application", "alice", "app", "s")
        self.check_queries([(*key, "intent.user_intent") for key in identities + [valid]],
                           [(*key, "bad", "prompt_injection") for key in identities]
                           + [(*valid, "missing-type", "-")], 0, [])
        self.check_queries([], [], 0, [])


class AuditReferenceSqlTests(unittest.TestCase):
    def test_ingest_source_counts_legacy_audit_logs_on_both_tables(self):
        sql = query("按写入来源查询", QUERIES / "behavior.md")
        sql = sql.replace("{{from}}", "10").replace("{{to}}", "20")
        with closing(sqlite3.connect(":memory:")) as db:
            for table in ("agent-event", "agent-event-webtracking"):
                db.execute(f'CREATE TABLE "{table}" (__time__, __topic__, user_id)')
                db.executemany(f'INSERT INTO "{table}" VALUES (?, ?, NULL)', [
                    (10, "agentActivity"), (11, None), (12, ""), (13, "null"),
                    (14, "app-trace"), (15, "app-apig"), (16, "another-topic"),
                    (9, None), (20, "app-apig"),
                ])
            self.assertEqual(db.execute(sql).fetchall(), [
                ("agentActivity", 8), ("app-apig", 2), ("app-trace", 2),
            ])

    def test_finding_counts_exclude_candidates_and_legacy_intent_rows(self):
        sql = query("检测发现分布", QUERIES / "risks.md")
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute('CREATE TABLE "audit-event" (event_domain, event_name)')
            db.executemany('INSERT INTO "audit-event" VALUES (?, ?)', [
                ("security", "security.sensitive_data_candidate"),
                ("security", "security.operation_risk_candidate"),
                ("security", "intent.user_intent"),
                ("security", "intent.custom_user_intent"),
                ("user_intent", "intent.session_summary"),
                ("agent_context", "skill.read"),
                ("security", "security.sensitive_data_exposure"),
                ("security", "security.sensitive_data_exposure"),
                ("security", "security.prompt_injection"),
                ("security", "security.request_policy_violation"),
            ])
            self.assertEqual(db.execute(sql).fetchall(), [
                ("security.sensitive_data_exposure", 2), ("security.prompt_injection", 1),
                ("security.request_policy_violation", 1),
            ])

            chart = dashboard_query("security-findings")
            self.assertEqual(chart["logstore"], "audit-event")
            # SLS uses the chart's Logstore when its SQL omits FROM.
            chart_sql = chart["query"].split("|", 1)[1].replace(" WHERE ", ' FROM "audit-event" WHERE ', 1)
            self.assertCountEqual(db.execute(chart_sql).fetchall(), [
                ("敏感数据暴露", 2), ("提示词注入", 1), ("security.request_policy_violation", 1),
            ])


class IncidentHitSqlTests(unittest.TestCase):
    def test_dashboard_baseline_does_not_require_evidence_columns(self):
        sql = dashboard_query("incident-hit")["query"].split("|", 1)[1]
        for optional_columns in ("", ", evidence_values TEXT", ", evidence_values TEXT, entities TEXT"):
            with self.subTest(optional_columns=optional_columns), closing(sqlite3.connect(":memory:")) as db:
                # SQLite tables model the columns visible to the SQL analyzer, not raw log fields.
                db.execute('CREATE TABLE "incident-event" '
                           '(agent_type, severity, risk_type, data_exposure_surface' + optional_columns + ')')
                db.execute('INSERT INTO "incident-event" '
                           '(agent_type, severity, risk_type, data_exposure_surface) VALUES '
                           "('qoder', 'high', 'sensitive_data_exposure', 'tool_output'), "
                           "('cursor', 'medium', 'prompt_injection', 'model_input')")
                result = db.execute(sql)
                self.assertEqual([col[0] for col in result.description], ["Agent 类型", "严重性", "风险类型", "落点"])
                self.assertCountEqual(result.fetchall(), [
                    ("qoder", "高危", "敏感数据暴露", "工具输出"),
                    ("cursor", "中危", "prompt_injection", "模型输入"),
                ])

    def test_enriched_incident_hit_is_row_level_and_does_not_expose_evidence_values(self):
        section = (QUERIES / "risks.md").read_text(encoding="utf-8").split("### 风险命中明细（增强版）\n", 1)[1]
        sql = re.search(r"```sql\n\* \| (.*?)\n```", section, re.S).group(1)
        self.assertIn("json_parse(entities)", sql)
        self.assertIn("json_parse(evidence_values)", sql)
        self.assertEqual(re.findall(r' AS "([^"]+)"', sql),
                         ["Agent 类型", "严重性", "风险类型", "敏感数据类型", "落点", "命中字段"])
        self.assertNotRegex(sql, r"(?i)\b(unnest|group\s+by|risk_subtype|evidence_narrative|reason)\b|\$[^'\n]*\.value\b")
