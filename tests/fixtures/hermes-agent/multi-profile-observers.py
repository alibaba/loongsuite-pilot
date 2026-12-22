"""Two Pilot modules, one native Hermes class. No external services or dependencies."""

import contextvars
import importlib.util
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import shutil
import sys
import threading
import types


source, root = map(Path, sys.argv[1:3])
worker_hooks = sys.argv[3] != "inline"
support_content = sys.argv[3] != "worker-content-off"
default_home = root / ".hermes"
homes = {"default": default_home, "support": default_home / "profiles" / "support"}
home_scope = contextvars.ContextVar("fixture_home")
constants = types.ModuleType("hermes_constants")
constants.get_hermes_home = home_scope.get
sys.modules["hermes_constants"] = constants
clock = threading.local()


class Agent:
    # Identical IDs across different homes must not be used to guess the owner.
    session_id = "same-session"
    _current_turn_id = "same-turn"
    _current_task_id = "same-task"
    api_mode = "chat_completions"

    def run_conversation(self, callback):
        return callback(self)

    def _api_request_payload_for_hook(self, api_kwargs):
        self.native_request = {"_truncated": True, "preview": "fixture native cap"}
        return self.native_request

    def _interruptible_streaming_api_call(self, api_kwargs, *, on_first_delta=None):
        # Hermes' stream callback can be invoked on a plain thread, which has
        # neither the caller's request context nor its Hermes profile scope.
        def stream():
            clock.value = api_kwargs["delta_ns"]
            return on_first_delta("native-delta") if on_first_delta is not None else None

        with ThreadPoolExecutor(max_workers=1) as pool:
            return pool.submit(stream).result(timeout=5)


runtime = types.ModuleType("run_agent")
runtime.AIAgent = Agent
sys.modules["run_agent"] = runtime
sys.modules["agent.conversation_loop"] = None


class Hooks:
    def __init__(self):
        self.hooks = {}

    def register_hook(self, name, callback):
        self.hooks[name] = callback


def load(profile, capture):
    plugin = homes[profile] / "plugins" / "loongsuite-pilot" / "__init__.py"
    plugin.parent.mkdir(parents=True)
    shutil.copyfile(source, plugin)
    data = root / profile
    data.mkdir()
    (data / "config.json").write_text(json.dumps({
        "agents": {"hermes-agent": {"captureMessageContent": capture}},
    }), encoding="utf8")
    plugin.with_name(".loongsuite-pilot-managed.json").write_text(json.dumps({
        "owner": "loongsuite-pilot", "agentId": "hermes-agent", "hermesProfile": profile,
        "dataDir": str(data),
    }), encoding="utf8")
    spec = importlib.util.spec_from_file_location("fixture_pilot_" + profile, plugin)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.time.perf_counter_ns = lambda: clock.value
    context = Hooks()
    token = home_scope.set(homes[profile])
    try:
        module.register(context)
    finally:
        home_scope.reset(token)
    return context


contexts = {"default": load("default", True), "support": load("support", support_content)}
default_turn, support_turn = threading.Event(), threading.Event()
default_api, support_api = threading.Event(), threading.Event()
enable_streams = threading.Event()
callbacks = {key: [] for key in (*contexts, "outside")}


def fire(profile, name, **payload):
    hook = contexts[profile].hooks[name]
    if not worker_hooks:
        hook(**payload)
        return
    copied = contextvars.copy_context()

    def run_hook():
        clock.value = 100 if profile == "default" else 1000
        return copied.run(hook, **payload)

    with ThreadPoolExecutor(max_workers=1) as pool:
        pool.submit(run_hook).result(timeout=5)


def on_delta(profile):
    def callback(value):
        callbacks[profile].append(value)
        return "unchanged-" + profile
    return callback


def turn(profile):
    token = home_scope.set(homes[profile])
    answer = {"final_response": "answer-" + profile}

    def conversation(agent):
        base = dict(session_id=agent.session_id, task_id=agent._current_task_id,
                    turn_id=agent._current_turn_id, api_request_id="request-" + profile,
                    api_call_count=1, model="fixture", provider="openai",
                    user_message="prompt-" + profile)
        if profile == "support":
            assert default_turn.wait(5)
        fire(profile, "pre_llm_call", **base)
        if profile == "default":
            default_turn.set()
            assert support_turn.wait(5)
        else:
            support_turn.set()

        body = {"messages": [{"role": "system", "content": "system-" + profile}],
                "tools": [{"type": "function", "function": {"name": "tool_" + profile,
                                                            "parameters": {"type": "object"}}}],
                "delta_ns": 140 if profile == "default" else 1095}
        # Use the exact capped object and omit every alternative metadata hook field.
        request = agent._api_request_payload_for_hook(body)
        assert request is agent.native_request
        if profile == "support":
            assert default_api.wait(5)
        clock.value = 100 if profile == "default" else 1000
        fire(profile, "pre_api_request", request=request, **base)
        (default_api if profile == "default" else support_api).set()
        assert enable_streams.wait(5)
        assert agent._interruptible_streaming_api_call(body, on_first_delta=on_delta(profile)) == "unchanged-" + profile
        fire(profile, "post_api_request", finish_reason="stop", usage={"input_tokens": 3, "output_tokens": 2}, **base)
        # No post_llm_call: the observed native return must finish in the same copy.
        return answer

    try:
        assert Agent().run_conversation(conversation) is answer
    finally:
        home_scope.reset(token)


with ThreadPoolExecutor(max_workers=2) as pool:
    jobs = [pool.submit(turn, profile) for profile in contexts]
    try:
        assert default_api.wait(5) and support_api.wait(5)
        token = home_scope.set(default_home / "profiles" / "uninstrumented")
        try:
            assert Agent()._interruptible_streaming_api_call(
                {"delta_ns": 3000}, on_first_delta=on_delta("outside"),
            ) == "unchanged-outside"
        finally:
            home_scope.reset(token)
    finally:
        enable_streams.set()
    for job in jobs:
        job.result(timeout=5)


def records(profile):
    return [json.loads(line) for file in (root / profile / "logs" / "hermes-agent").glob("*.jsonl")
            for line in file.read_text(encoding="utf8").splitlines()]


print(json.dumps({"records": {profile: records(profile) for profile in contexts}, "callbacks": callbacks}))
