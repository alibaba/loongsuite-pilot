"""Exercise the Python producer and a built Pilot collector on the host filesystem."""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from collections import Counter
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from strands_harness import create_harness

from loongsuite_pilot_strands import PilotStrandsPlugin
from test_strands_harness_plugin import FixtureModel, echo_value


class OtlpReceiver(BaseHTTPRequestHandler):
    def read_body_size(self):
        if self.headers.get("Transfer-Encoding", "").lower() != "chunked":
            size = int(self.headers.get("Content-Length", "0"))
            return len(self.rfile.read(size)) if 0 < size <= 1024 * 1024 else 0
        total = 0
        while True:
            size = int(self.rfile.readline(128).split(b";", 1)[0], 16)
            if size == 0:
                self.rfile.readline(128)
                return total
            total += size
            if total > 1024 * 1024 or len(self.rfile.read(size)) != size or self.rfile.read(2) != b"\r\n":
                return 0

    def do_POST(self):
        if self.path != "/v1/traces" or not self.read_body_size():
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()
        self.server.exported.set()

    def log_message(self, *_args):
        pass


@contextmanager
def running_pilot(package, data, port):
    agents = {
        json.loads(file.read_text(encoding="utf-8"))["id"]: {"enabled": False}
        for file in (package / "agents.d").glob("*.json")
    }
    agents["wukong"] = {"enabled": False}
    agents.pop("strands-harness")
    config = {
        "dataDir": str(data),
        "collectLog": True,
        "collectTrace": True,
        "agents": agents,
        "sls": [],
        "jsonl": {"enabled": True, "rotateDaily": False, "outputDir": str(data / "events")},
        "otlpTrace": {"endpoint": f"http://127.0.0.1:{port}", "debug": True},
        "interceptor": {"mode": "none"},
        "retention": {"enabled": False},
        "hookWatchdog": {"enabled": False, "tamperProtection": False},
        "autoUpdate": {"enabled": False},
        "dashboard": {"enabled": False},
        "enableStatusBarApp": False,
    }
    data.mkdir(parents=True, exist_ok=True)
    config_file = data / "config.json"
    config_file.write_text(json.dumps(config), encoding="utf-8")
    kept = {"PATH", "HOME", "USER", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SYSTEMROOT", "WINDIR",
            "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "PATHEXT"}
    env = {key: value for key, value in os.environ.items() if key.upper() in kept}
    env.update(
        LOONGSUITE_PILOT_DATA_DIR=str(data),
        AGENT_DATA_COLLECTION_CONFIG=str(config_file),
        LOONGSUITE_PILOT_STDOUT="1",
    )
    output = data / "collector.stdout.log"
    node = shutil.which("node")
    if node is None:
        raise FileNotFoundError("Node.js is required to run the built Pilot collector")
    with output.open("wb") as log:
        process = subprocess.Popen(
            [node, str(package / "dist/index.js")],
            cwd=package, env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            yield process, output
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


@unittest.skipUnless(os.getenv("PILOT_STRANDS_TEST_PACKAGE"), "requires a built Pilot package")
class StrandsPilotIntegrationTest(unittest.TestCase):
    def wait_for(self, process, output, condition, description):
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline and process.poll() is None:
            if condition():
                return
            time.sleep(0.1)
        self.fail(f"Timed out waiting for {description}.\n{output.read_text(encoding='utf-8')[-5000:]}")

    def test_discovers_and_exports_completed_harness_turn(self):
        package = Path(os.environ["PILOT_STRANDS_TEST_PACKAGE"]).resolve()
        receiver = ThreadingHTTPServer(("127.0.0.1", 0), OtlpReceiver)
        receiver.exported = threading.Event()
        worker = threading.Thread(target=receiver.serve_forever, daemon=True)
        worker.start()
        try:
            with tempfile.TemporaryDirectory(prefix="Strands Pilot ") as root:
                data = Path(root) / "Python-数据"
                with running_pilot(package, data, receiver.server_port) as (process, output):
                    self.wait_for(process, output, lambda: '"msg":"orchestrator started"' in
                                  output.read_text(encoding="utf-8"), "Pilot startup")
                    spool = data / "logs" / "strands-harness"
                    self.assertFalse(spool.exists())
                    agent = create_harness(
                        model=FixtureModel(call_tool=True), tools=[echo_value],
                        plugins=[PilotStrandsPlugin(session_id="fixture-session", provider="openai", data_dir=data)],
                        session={"id": "fixture-session", "dir": str(Path(root) / "sessions")},
                        builtin_tools=[], builtin_plugins=[], caching=False, context_manager=False,
                        memory=False, skills=False, background_tasks=False, callback_handler=None,
                    )
                    self.assertEqual(str(agent("fixture")).strip(), "fixture-result")
                    events = data / "events" / "strands-harness-all.jsonl"
                    self.wait_for(process, output, lambda: receiver.exported.is_set() and events.is_file(), "OTLP export")
                    source, = spool.glob("*.jsonl")
                    rows = read_jsonl(events)
                    self.assertEqual(len(rows), len({row["event.id"] for row in rows}))
                    self.assertEqual(Counter(row["event.name"] for row in rows), {
                        "other": 2, "agent.input": 1, "llm.request": 2, "llm.response": 2, "tool.call": 1, "tool.result": 1,
                    })
                    self.assertEqual({row["gen_ai.agent.system"] for row in rows}, {"strands"})
                    checkpoint = data / "logs" / "input-state.json"

                    def source_offset_saved():
                        if not checkpoint.is_file():
                            return False
                        state = json.loads(checkpoint.read_text(encoding="utf-8")).get("strands-harness", {})
                        offsets = state.get("extra", {}).get("hookLogOffsets", {})
                        return offsets.get(source.name) == source.stat().st_size

                    self.wait_for(process, output, source_offset_saved, "persisted Strands source offset")
                    debug, = (data / "logs" / "otlp-debug").glob("*.jsonl")
                    spans = read_jsonl(debug)
                    self.assertEqual(Counter(span["attributes"]["gen_ai.span.kind"] for span in spans),
                                     {"ENTRY": 1, "AGENT": 1, "STEP": 2, "LLM": 2, "TOOL": 1})
                    self.assertEqual([span["attributes"]["gen_ai.usage.total_tokens"] for span in spans
                                      if span["attributes"]["gen_ai.span.kind"] == "LLM"], [13, 23])
        finally:
            receiver.shutdown()
            worker.join(timeout=5)
            receiver.server_close()
