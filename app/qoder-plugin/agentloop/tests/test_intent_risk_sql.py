"""Run the two audit reference queries directly against synthetic sessions."""
from contextlib import closing
from pathlib import Path
import re
import sqlite3
import unittest


DOC = (Path(__file__).resolve().parents[1] / "skills" / "agentloop-audit-query"
       / "references" / "queries" / "intents.md")


def query(section):
    text = DOC.read_text(encoding="utf-8").split("## " + section + "\n", 1)[1]
    return re.search(r"```sql\n\* \| (.*?)\n```", text, re.S).group(1)


class IntentRiskSqlTests(unittest.TestCase):
    def check_queries(self, intents, incidents, expected_rows, expected_ids):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("""
                CREATE TABLE "audit-event" (source_scope, "user", service_name,
                    evidence_session_id, event_name);
                CREATE TABLE "incident-event" (source_scope, "user", service_name,
                    evidence_session_id, incident_event_id, risk_type, __time__,
                    risk_subtype, rule_id, severity);
            """)
            db.executemany('INSERT INTO "audit-event" VALUES (?,?,?,?,?)', intents)
            db.executemany('INSERT INTO "incident-event" VALUES (?,?,?,?,?,?,1,NULL,NULL,NULL)', incidents)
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
