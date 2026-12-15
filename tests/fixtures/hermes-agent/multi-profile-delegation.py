"""Two deployed plugin copies with one native delegate factory and worker."""

import asyncio
import contextvars
import importlib.util
import json
import shutil
import sys
import threading
import types
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


source, root = map(Path, sys.argv[1:3])
mode = sys.argv[3]
worker_hooks = mode != "inline"
home = root / ".hermes"
homes = {"default": home, "support": home / "profiles" / "support"}
data = root / "pilot"
scope = contextvars.ContextVar("hermes_home", default=None)
constants = types.ModuleType("hermes_constants")
constants.get_hermes_home = scope.get
delegate = types.ModuleType("tools.delegate_tool")


def build_child(task_index, goal, context, parent_agent):
    return types.SimpleNamespace(session_id="child", task_index=task_index)


def run_child(task_index, goal, child, parent_agent):
    profile = parent_agent.profile
    child.copied = contextvars.copy_context()
    turn_id = getattr(child, "fixture_turn_id", "child-turn")
    call_hook(profile, "pre_llm_call", session_id=child.session_id,
              turn_id=turn_id, task_id=turn_id, user_message="child " + profile)
    return snapshot(profile, child.session_id, turn_id)


async def execute_admission(authority, ref, row):
    call_hook(authority.profile, "pre_llm_call", session_id=ref.session_id, turn_id="delivery-turn")
    return "native delivery"


delegate._build_child_agent = build_child
delegate._run_single_child = run_child
tools = types.ModuleType("tools")
tools.delegate_tool = delegate
ingress = types.ModuleType("gateway.session_ingress")
ingress.execute_admission = execute_admission
ledger = types.ModuleType("tools.async_delegation")
ledger.get_durable_delegation = lambda native_id: {
    "state": "completed", "result": {"results": [{"task_index": 0, "status": "completed", "summary": str(scope.get().name)}]},
} if native_id == "shared-delegation-id" else None
sys.modules.update({"tools": tools, "tools.delegate_tool": delegate, "hermes_constants": constants,
                    "gateway.session_ingress": ingress, "tools.async_delegation": ledger})
plugins, hooks = {}, {}


def load(profile):
    asset = homes[profile] / "plugins" / "loongsuite-pilot" / "__init__.py"
    asset.parent.mkdir(parents=True)
    shutil.copyfile(source, asset)
    asset.with_name(".loongsuite-pilot-managed.json").write_text(json.dumps({
        "owner": "loongsuite-pilot", "agentId": "hermes-agent", "hermesProfile": profile,
        "dataDir": str(data),
    }), encoding="utf8")
    spec = importlib.util.spec_from_file_location("pilot_" + profile, asset)
    plugin = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(plugin)
    plugins[profile] = plugin
    hooks[profile] = {}
    token = scope.set(homes[profile])
    try:
        plugin.register(types.SimpleNamespace(register_hook=hooks[profile].__setitem__))
    finally:
        scope.reset(token)


def call_hook(profile, name, **kwargs):
    if worker_hooks:
        # Like Hermes' isolated hook workers: ContextVar writes don't get back
        # to the native dispatcher. Its own context still reaches the child.
        with ThreadPoolExecutor(1) as pool:
            pool.submit(contextvars.copy_context().run, hooks[profile][name], **kwargs).result(timeout=5)
    else:
        hooks[profile][name](**kwargs)


def snapshot(profile, sid, tid):
    plugin = plugins[profile]
    state = plugin._SESSIONS[sid]
    turn = plugin._find_turn(state, {"turn_id": tid})
    return plugin._common_fields(turn, state, "tool.call", 123, "step", "1111111111111111")


both_built = threading.Barrier(2)


def exercise(profile):
    token = scope.set(homes[profile])
    try:
        parent = types.SimpleNamespace(profile=profile, session_id="parent",
                                       _current_turn_id="parent-turn", _current_task_id="parent-task")
        parent_payload = dict(session_id=parent.session_id, turn_id=parent._current_turn_id,
                              task_id=parent._current_task_id)
        if mode == "legacy":
            # Older hook payloads may omit the native turn ID even when the
            # native agent provides it to the factory.
            parent_payload.pop("turn_id")
        tool_payload = dict(parent_payload, tool_name="delegate_task", tool_call_id="spawn",
                            args={"goal": "delegate for " + profile})
        call_hook(profile, "pre_llm_call", **parent_payload, sender_id="sender-" + profile)
        call_hook(profile, "pre_tool_call", **tool_payload)
        # Same native IDs and an open delegate call, but no registered home.
        unregistered = scope.set(root / "unregistered")
        try:
            outside = delegate._build_child_agent(0, "outside the managed profiles", None, parent)
        finally:
            scope.reset(unregistered)
        goal = "delegate for " + profile
        if mode == "detached":
            parent.persistence = types.SimpleNamespace(scope=types.SimpleNamespace(profile_dir=homes[profile]))
            # The native agent's persistence scope wins over ambient home on
            # threads that did not inherit Hermes' runtime context.
            with ThreadPoolExecutor(1) as pool:
                child = pool.submit(delegate._build_child_agent, 0, goal, None, parent).result(timeout=5)
        else:
            child = delegate._build_child_agent(0, goal, None, parent)
        both_built.wait(timeout=5)
        plugin = plugins[profile]
        turn = plugin._find_turn(plugin._SESSIONS[parent.session_id], parent_payload)
        with ThreadPoolExecutor(1) as pool:
            fields = pool.submit(contextvars.copy_context().run,
                                 delegate._run_single_child, 0, goal, child, parent).result(timeout=5)
        restored = types.SimpleNamespace(session_id=child.session_id, fixture_turn_id="rehydrated-turn")
        rehydrated = delegate._run_single_child(0, goal, restored, parent)
        call_hook(profile, "post_tool_call", **tool_payload, result={
            "status": "dispatched", "delegation_id": "shared-delegation-id",
        })
        ref = types.SimpleNamespace(session_id=parent.session_id, profile_id=str(homes[profile]))
        authority = types.SimpleNamespace(profile=profile, physical_target=lambda ref: ref.session_id)
        payload = {"payload": {"local_automation_v1": {
            "identity": json.dumps(["async_delegation", "shared-delegation-id", ""]),
        }}}
        # Results are audited when this exact native admission reaches the
        # receiving turn; replay and dispatch alone don't emit another result.
        assert asyncio.run(ingress.execute_admission(authority, ref, payload)) == "native delivery"
        asyncio.run(ingress.execute_admission(authority, ref, payload))
        child.copied.run(call_hook, profile, "pre_llm_call",
                         session_id=child.session_id, turn_id="autonomous-turn")
        return {
            "parent_trace": turn["trace_id"], "parent_tool_span": turn["tools"]["spawn"]["span_id"],
            "binding": getattr(child, "_pilot_invocation_context", None),
            "outside": getattr(outside, "_pilot_invocation_context", None),
            "persisted": plugin._read_parent_context(child.session_id),
            "fields": fields, "rehydrated": rehydrated,
            "autonomous": snapshot(profile, child.session_id, "autonomous-turn"),
        }
    finally:
        scope.reset(token)


for name in homes:
    load(name)
with ThreadPoolExecutor(2) as workers:
    profiles = dict(zip(homes, workers.map(exercise, homes)))
rows = [json.loads(line) for file in (data / "logs" / "hermes-agent").glob("*.jsonl")
        for line in file.read_text(encoding="utf8").splitlines()]
print(json.dumps({"profiles": profiles, "rows": rows}))
