"""Native Hermes Agent event collector for LoongSuite Pilot."""

from __future__ import annotations

import atexit
import contextvars
import functools
import hashlib
import importlib
import inspect
import itertools
import json
import os
import re
import secrets
import socket
import stat
import sys
import threading
import time
import uuid
import weakref
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional


AGENT_TYPE = "hermes"
HOOKS = (
    "on_session_start",
    "pre_llm_call",
    "pre_api_request",
    "post_api_request",
    "pre_auxiliary_call",
    "post_auxiliary_call",
    "api_request_error",
    "pre_tool_call",
    "post_tool_call",
    "post_llm_call",
    "on_session_end",
    "on_session_finalize",
)
MAX_SESSIONS = 100
MAX_ACTIVE_TURNS = 100
MAX_TURN_MESSAGES = 64
MAX_PARTS = 64
MAX_COLLECTION_ITEMS = 128
MAX_CONTENT_CHARS = 32 * 1024
MAX_REQUEST_MESSAGES = 1024
MAX_REQUEST_CONTENT_CHARS = 256 * 1024
MAX_REQUEST_BYTES = 2 * 1024 * 1024
MAX_PENDING_INPUT_RECORDS = 128
MAX_PENDING_INPUT_BYTES = 2 * 1024 * 1024
MAX_VALUE_DEPTH = 8
MAX_RESOURCE_FIELD_VALUE_LENGTH = 512
LOG_RETENTION_SECONDS = 7 * 24 * 60 * 60
RAW_SEGMENT_BYTES = 100 * 1024 * 1024
_RAW_WRITE_LOCK = threading.Lock()
MANAGED_MARKER_FILE = ".loongsuite-pilot-managed.json"
INVOCATION_USER_ID_FIELD = "agent.pilot.invocation.user.id"
_PROFILE_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_REGISTERED_PROFILE: Optional[str] = None
_REGISTERED_HERMES_HOME: Optional[Path] = None

# Hermes loads a distinct Pilot module for each profile but patches the same
# native methods. Share the observer plumbing, not profile sessions or data
# directories. ContextVar values remain local to the native call/copies of
# that context; a later profile or rediscovery cannot redirect a live wrapper.
_OBSERVERS = vars(sys).setdefault("_loongsuite_pilot_hermes_observers_v1", {
    "install_lock": threading.Lock(),
    # Hold only when recording first delta or closing an API, never during
    # telemetry I/O or a native callback. Lock order is STATE -> TTFT.
    "ttft_lock": threading.Lock(),
    "ttft_api": contextvars.ContextVar("pilot_hermes_ttft", default=None),
    "request_metadata": contextvars.ContextVar("pilot_hermes_request_metadata", default=None),
    "native_run": contextvars.ContextVar("pilot_hermes_native_run", default=None),
    "ttft_resolvers": weakref.WeakValueDictionary(),
    "delegate_owners": weakref.WeakValueDictionary(),
    "delegate_incoming": contextvars.ContextVar("pilot_hermes_incoming", default=None),
    "gateway_delivery": contextvars.ContextVar("pilot_hermes_gateway_delivery", default=None),
})
_TTFT_API = _OBSERVERS["ttft_api"]
_REQUEST_METADATA = _OBSERVERS["request_metadata"]
_NATIVE_RUN_SCOPE = _OBSERVERS["native_run"]
_ACTIVE_INCOMING = _OBSERVERS["delegate_incoming"]
_GATEWAY_DELIVERY = _OBSERVERS["gateway_delivery"]
_ACTIVE_DELEGATION = contextvars.ContextVar("pilot_hermes_delegation", default=None)

def _new_process_file_token() -> str:
    return "%s-%s-%s" % (os.getpid(), time.time_ns(), secrets.token_hex(4))


_PROCESS_FILE_TOKEN = _new_process_file_token()
_PROCESS_IDENTITY_CACHE: Any = None
_STATE_LOCK = threading.RLock()


def _after_fork_child() -> None:
    # A fork inherits the parent's source name, cached owner and locks. Give
    # the child its own file family; never let its records advertise the
    # parent's PID or wait on a lock held by a vanished parent thread.
    global _PROCESS_FILE_TOKEN, _PROCESS_IDENTITY_CACHE, _RAW_WRITE_LOCK, _STATE_LOCK
    _PROCESS_FILE_TOKEN = _new_process_file_token()
    _PROCESS_IDENTITY_CACHE = None
    _RAW_WRITE_LOCK = threading.Lock()
    _STATE_LOCK = threading.RLock()
    _OBSERVERS["install_lock"] = threading.Lock()
    _OBSERVERS["ttft_lock"] = threading.Lock()
    _TTFT_API.set(None)
    _REQUEST_METADATA.set(None)
    _NATIVE_RUN_SCOPE.set(None)
    _ACTIVE_DELEGATION.set(None)
    _ACTIVE_INCOMING.set(None)
    _GATEWAY_DELIVERY.set(None)
    _AUX_PARENTS.clear()
    _AUX_ATTEMPTS.clear()
    _AUX_FINISHED.clear()
    _AUX_DEFERRED.clear()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork_child)
_SESSIONS: Dict[str, Dict[str, Any]] = {}
# Detached retry snapshots retain no other active turns/session state.
_EVICTED_TURNS: Dict[str, Any] = {}
# A title upgrade can start after post_llm_call. Retain only correlation
# fields, never a completed conversation or a provider request body.
_AUX_PARENTS: Dict[tuple, Any] = {}
_AUX_ATTEMPTS: Dict[tuple, Any] = {}
_AUX_FINISHED: Dict[tuple, None] = {}
# Encoded terminal records only, queued before any bytes reach the source.
_AUX_DEFERRED: List[bytes] = []
_MAX_DEFERRED_AUX_CALLS = 32
_MAX_DEFERRED_AUX_BYTES = 512 * 1024
_AUX_PARENT_TTL_SECONDS = 300
_AUX_TOOL_NAMES = {
    "vision": ("vision_analyze", "video_analyze"),
    "web_extract": ("web_extract",),
}
_AUX_TOOLS = frozenset(name for names in _AUX_TOOL_NAMES.values() for name in names)


def _save_identity(path: Path, value: Dict[str, Any]) -> None:
    temp = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        files = list(itertools.islice(path.parent.glob("work-*.json"), 4097))
        for old in files:
            if time.time() - old.stat().st_mtime > LOG_RETENTION_SECONDS:
                old.unlink(missing_ok=True)
        if len(files) >= 4096 and not path.exists():
            return
        fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(dict(value, expires_at=time.time() + LOG_RETENTION_SECONDS), stream)
        os.replace(temp, path)
    except Exception as error:
        _report_internal_error("invocation_identity", error)
    finally:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass


def _work_path(work: Dict[str, Any]) -> Path:
    return _subagent_context_dir() / ("work-" + work["invocation_id"] + ".json")


def _agent_audit(turn: Dict[str, Any], state: Dict[str, Any], work: Dict[str, Any],
                 kind: str, now_ns: int, text: Any = None, error: Any = None) -> None:
    record = _common_fields(turn, state, "gen_ai.agent." + kind, now_ns, "", "")
    record.pop("span_id", None)
    record.pop("gen_ai.step.id", None)
    apis = turn.get("apis", [])
    if apis:
        provider = (apis[-1].get("post") or {}).get("provider") or (apis[-1].get("pre") or {}).get("provider")
        if isinstance(provider, str) and provider:
            record["gen_ai.provider.name"] = _provider_name(provider)
    if turn.get("model") or state.get("model"):
        record["gen_ai.request.model"] = turn.get("model") or state["model"]
    record["gen_ai.agent.invocation.id"] = work["invocation_id"]
    if work.get("child_session_id"):
        record["gen_ai.agent.peer.id"] = work["child_session_id"]
    fingerprint = hashlib.sha256(json.dumps([text, error], sort_keys=True, default=str).encode()).hexdigest()[:16]
    record["event.id"] = work["invocation_id"] + ":" + kind + (":" + fingerprint if kind == "result" else "")
    if record["event.id"] in work.get("result_ids", []):
        return
    if turn["capture_content"] and isinstance(text, str) and text:
        record["gen_ai.input.messages" if kind == "invoke" else "gen_ai.output.messages"] = [
            {"role": "user" if kind == "invoke" else "assistant",
             "parts": [{"type": "text", "content": _truncate(text)}]}]
    if error:
        record["error.type"] = str(error)
    record["agent.hermes.hook"] = "agent_invocation_audit"
    try:
        _write_records([record])
    except Exception as write_error:
        _report_internal_error("invocation_audit", write_error)
        return
    if kind == "result":
        work["result_ids"] = (work.get("result_ids", []) + [record["event.id"]])[-32:]
        _save_identity(_work_path(work), work)


def _delegation_work(turn: Dict[str, Any], state: Dict[str, Any], call_id: str,
                     tool: Dict[str, Any], index: int, task: Dict[str, Any], now_ns: int) -> Dict[str, Any]:
    works = tool.setdefault("delegations", {})
    if index in works:
        return works[index]
    key = ["hermes-delegation", turn["session_id"], _turn_id(turn), call_id, index]
    namespace = _delegation_namespace()
    if namespace:
        key.append(namespace)
    work = {"invocation_id": hashlib.sha256(json.dumps(key, separators=(",", ":")).encode()).hexdigest()[:32],
            "parent_session_id": turn["session_id"], "parent_turn_id": _turn_id(turn),
            "tool_call_id": call_id, "task_index": index}
    works[index] = work
    _save_identity(_work_path(work), work)
    parts = [task.get("goal"), task.get("context")]
    _agent_audit(turn, state, work, "invoke", now_ns, "\n\n".join(p for p in parts if isinstance(p, str) and p))
    return work


def _audit_results(turn: Dict[str, Any], state: Dict[str, Any], works: Dict[int, Any],
                   results: Any, now_ns: int) -> None:
    if not isinstance(results, list):
        return
    for result in results[:MAX_COLLECTION_ITEMS]:
        if not isinstance(result, dict):
            continue
        index = result.get("task_index")
        work = works.get(index) if isinstance(index, int) and not isinstance(index, bool) else None
        status = result.get("status")
        if not work or status not in ("ok", "completed", "error", "failed", "failure", "timeout", "interrupted", "stalled", "unknown"):
            continue
        _agent_audit(turn, state, work, "result", now_ns, result.get("summary") or result.get("error"),
                     None if status in ("ok", "completed") else "agent_" + status)


def _audit_deliveries(turn: Dict[str, Any], state: Dict[str, Any], deliveries: List[Any], now_ns: int) -> None:
    if not deliveries:
        return
    directory = _subagent_context_dir()
    files = list(itertools.islice(directory.glob("work-*.json"), 4097)) if directory.is_dir() else []
    if len(files) > 4096:
        return
    saved = [_read_json_object(file) for file in files]
    for parents, delivery in deliveries:
        native_id = delivery.get("delegation_id")
        if not isinstance(native_id, str) or not native_id:
            continue
        works, ambiguous = {}, set()
        for work in saved:
            if work.get("expires_at", 0) <= time.time() or work.get("parent_session_id") not in parents:
                continue
            if work.get("native_delegation_id") != native_id:
                continue
            index = work.get("task_index")
            if not isinstance(index, int) or isinstance(index, bool):
                continue
            if index in works:
                ambiguous.add(index)
            works[index] = work
        for index in ambiguous:
            works.pop(index, None)
        results = delivery.get("results")
        if results is None and len(works) == 1:
            results = [dict(delivery, task_index=next(iter(works)))]
        _audit_results(turn, state, works, results, now_ns)


def _install_notification_context() -> None:
    """Carry the CLI's native structured delivery through its string-compatible
    notification object. No prompt parsing and no event on worker completion."""
    try:
        module = importlib.import_module("tools.process_registry_notifications")
        cls = module.TimelineNotification
        original = cls.for_delegation
        if getattr(original, "_pilot_audit", False):
            return

        def delivered(klass: Any, text: str, event: Dict[str, Any]) -> Any:
            value = original(text, event)
            try:
                if isinstance(event, dict) and event.get("type") == "async_delegation":
                    value._pilot_delegation_event = {key: event.get(key) for key in (
                        "delegation_id", "parent_session_id", "results", "summary", "status", "task_index")}
            except Exception as error:
                _report_internal_error("notification_context", error)
            return value

        delivered._pilot_audit = True
        cls.for_delegation = classmethod(delivered)
    except (ImportError, AttributeError):
        pass
    except Exception as error:
        _report_internal_error("notification_context", error)


_CLI_DELIVERY_READY = False
_GATEWAY_DELIVERY_READY = False


def _install_cli_delivery_context() -> None:
    """The native CLI deliberately stringifies TimelineNotification after staging
    it. Retain its structured event beside the exact staged row, never in model
    content or the persisted transcript. Formatting alone is not consumption."""
    global _CLI_DELIVERY_READY
    try:
        cls = importlib.import_module("hermes_cli.cli_chat_turn_mixin").CLIChatTurnMixin
        original = cls._chat_stage_user_message
        if getattr(original, "_pilot_audit", False):
            _CLI_DELIVERY_READY = True
            return

        @functools.wraps(original)
        def staged(cli: Any, agent: Any, message: Any, *args: Any, **kwargs: Any) -> Any:
            try:
                agent._pilot_delegation_delivery = None
            except Exception as error:
                _report_internal_error("notification stage reset", error)
            result = original(cli, agent, message, *args, **kwargs)
            try:
                delivery = getattr(message, "_pilot_delegation_event", None)
                row = getattr(agent, "_pending_cli_user_message", None)
                if isinstance(delivery, dict) and isinstance(row, dict):
                    agent._pilot_delegation_delivery = (row, delivery)
            except Exception as error:
                _report_internal_error("notification stage", error)
            return result

        staged._pilot_audit = True
        cls._chat_stage_user_message = staged
        _CLI_DELIVERY_READY = True
    except (ImportError, AttributeError):
        pass
    except Exception as error:
        _report_internal_error("notification stage installation", error)


def _native_delivery(agent: Any, arguments: Dict[str, Any]) -> Any:
    pending = getattr(agent, "_pilot_delegation_delivery", None)
    if pending is not None:
        agent._pilot_delegation_delivery = None
        row, delivery = pending
        if row is getattr(agent, "_pending_cli_user_message", None):
            return delivery
    message = arguments.get("persist_user_message")
    if message is None:
        message = arguments.get("user_message")
    return getattr(message, "_pilot_delegation_event", None)


def _install_gateway_delivery_context() -> None:
    """Current Hermes CLI executes in the Gateway. Bind the trusted producer
    identities of an admitted input, not its rendered notification/card text.
    No audit is emitted unless that admission actually reaches pre_llm_call."""
    global _GATEWAY_DELIVERY_READY
    try:
        owner = importlib.import_module("gateway.session_ingress")
        original = owner.execute_admission
        if getattr(original, "_pilot_audit", False):
            _GATEWAY_DELIVERY_READY = True
            return
        if not inspect.iscoroutinefunction(original):
            return

        @functools.wraps(original)
        async def admitted(authority: Any, ref: Any, row: Any, *args: Any, **kwargs: Any) -> Any:
            delivery = None
            try:
                payload = row.get("payload", {}) if isinstance(row, dict) else {}
                descriptor = payload.get("local_automation_v1") or payload.get("native_text_v1", {}).get("automation", {})
                identities = descriptor.get("identities", [descriptor.get("identity")])
                work = []
                for raw in identities[:MAX_COLLECTION_ITEMS]:
                    if not isinstance(raw, str) or len(raw) > 2048:
                        continue
                    try:
                        identity = json.loads(raw) if isinstance(raw, str) else None
                    except (ValueError, TypeError):
                        continue
                    if (isinstance(identity, list) and len(identity) == 3 and identity[0] == "async_delegation"
                            and isinstance(identity[1], str) and 0 < len(identity[1]) <= 512 and isinstance(identity[2], str)):
                        work.append((identity[1], identity[2]))
                if work:
                    sessions = {getattr(ref, "session_id", None)}
                    physical = getattr(authority, "physical_target", None)
                    if callable(physical):
                        sessions.add(physical(ref))
                    sessions = {value for value in sessions if isinstance(value, str) and value}
                    # Multiplexed Hermes uses the owning home as profile_id.
                    # Legacy/single-profile hosts may use a symbolic ID.
                    profile_id = getattr(ref, "profile_id", None)
                    home = Path(profile_id) if isinstance(profile_id, str) else None
                    delivery = {"sessions": sessions, "work": work,
                                "home": home.resolve() if home is not None and home.is_absolute() else None}
            except Exception as error:
                _report_internal_error("gateway delivery metadata", error)
            token = _GATEWAY_DELIVERY.set(delivery)
            try:
                return await original(authority, ref, row, *args, **kwargs)
            finally:
                _GATEWAY_DELIVERY.reset(token)

        admitted._pilot_audit = True
        _GATEWAY_DELIVERY_READY = _publish_observer(owner, "execute_admission", original, admitted, "_pilot_audit")
    except (ImportError, AttributeError):
        pass
    except Exception as error:
        _report_internal_error("gateway delivery installation", error)


def _gateway_deliveries(session_ids: Any) -> List[Any]:
    delivery = _GATEWAY_DELIVERY.get()
    if not delivery or not delivery["sessions"].intersection(session_ids):
        return []
    if (delivery["home"] is not None and _REGISTERED_HERMES_HOME is not None
            and delivery["home"] != _REGISTERED_HERMES_HOME):
        return []
    result = []
    try:
        ledger = importlib.import_module("tools.async_delegation")
        for native_id, notice in delivery["work"]:
            saved = ledger.get_durable_delegation(native_id)
            value = saved.get("result") if isinstance(saved, dict) else None
            if not isinstance(value, dict):
                continue  # dispatch/acceptance alone is never a result
            value = dict(value, delegation_id=native_id, status=saved.get("state"))
            if notice:
                if not notice.startswith("task_failure:") or not notice[13:].isdigit():
                    continue
                index = int(notice[13:])
                value["results"] = [item for item in value.get("results", [])
                                    if isinstance(item, dict) and item.get("task_index") == index]
            result.append((delivery["sessions"], value))
    except Exception as error:
        _report_internal_error("gateway delivery result", error)
    return result


_NATIVE_RUN_OBSERVER_READY = False
_NATIVE_RUN_OBSERVER_WARNED = False
_NATIVE_RUN_RETRY_AFTER = 0.0


def _publish_observer(owner: Any, attribute: str, original: Any, observed: Any, marker: str) -> bool:
    # Parallel profile discovery can prepare two wrappers. Publish only one
    # and do not overwrite an unrelated native/third-party replacement.
    with _OBSERVERS["install_lock"]:
        current = getattr(owner, attribute, None)
        if current is original:
            setattr(owner, attribute, observed)
            return True
        return hasattr(current, marker)


def _bind_native_run(state: Dict[str, Any], turn: Dict[str, Any]) -> None:
    scope = _NATIVE_RUN_SCOPE.get()
    if scope is None:
        return
    session_id = turn["session_id"]
    # Compression can rotate this same native agent's session in place. Keep
    # its observed aliases, without adopting a different agent's session.
    with scope["lock"]:
        if scope["closed"] or (session_id not in scope["sessions"]
                               and session_id != getattr(scope["agent"], "session_id", None)):
            return
        owned = scope["turns"]
        key = turn["fallback_turn_id"]
        if key not in owned and len(owned) >= MAX_ACTIVE_TURNS:
            return
        scope["sessions"].add(session_id)
        owned[key] = (state, turn, _finish_owned_native_turn)
        # Unwrapped calls retain legacy fallback. Set this before a native
        # return can claim the turn.
        turn["native_run_observer"] = True


def _finish_owned_native_turn(state: Dict[str, Any], turn: Dict[str, Any], payload: Dict[str, Any]) -> None:
    # This function is bound to the copy that accepted the turn. Its lock,
    # retry state and output directory must not come from another profile.
    with _STATE_LOCK:
        if state["turns"].get(turn["fallback_turn_id"]) is turn:
            _flush_turn(state, turn, payload)


def _finish_native_run(scope: Dict[str, Any], result: Any) -> None:
    # Hermes v2026.6.5 has error/interrupt returns before on_session_end.
    # The native call has actually returned here: no idle/finish-reason guess
    # and no adoption of another foreground/background invocation by session.
    with scope["lock"]:
        scope["closed"] = True
        owned = list(scope["turns"].values())
    payload = {}
    if isinstance(result, dict):
        if isinstance(result.get("messages"), list):
            payload["conversation_history"] = result["messages"]
        if isinstance(result.get("final_response"), str):
            payload["assistant_response"] = result["final_response"]
    # Do not hold the native scope lock across a profile's state lock or I/O.
    for state, turn, finish in owned:
        try:
            finish(state, turn, payload)
        except Exception as error:
            _report_internal_error("native run completion", error)


def _install_run_completion_observer() -> bool:
    global _NATIVE_RUN_OBSERVER_READY
    # Plugin discovery can happen inside model_tools while run_agent.AIAgent
    # is still undefined. v2026.6.5's class forwards to this native loop; wrap
    # that boundary so the very first invocation is covered after cold import.
    try:
        owner = importlib.import_module("agent.conversation_loop")
    except ImportError:
        module = sys.modules.get("run_agent") or sys.modules.get("__main__")
        owner = getattr(module, "AIAgent", None)
    original = getattr(owner, "run_conversation", None)
    if not callable(original) or inspect.iscoroutinefunction(original) or inspect.isgeneratorfunction(original):
        return False
    if hasattr(original, "_pilot_run_scope"):
        _NATIVE_RUN_OBSERVER_READY = True
        return True

    signature = inspect.signature(original)

    @functools.wraps(original)
    def observed(agent: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            scope = {"agent": agent, "sessions": {getattr(agent, "session_id", None)},
                     "turns": {}, "closed": False, "lock": threading.Lock()}
        except Exception:
            return original(agent, *args, **kwargs)
        token = _NATIVE_RUN_SCOPE.set(scope)
        metadata_token = _REQUEST_METADATA.set(None)
        ttft_token = _TTFT_API.set(None)
        try:
            scope["delivery"] = _native_delivery(agent, signature.bind(agent, *args, **kwargs).arguments)
        except Exception as error:
            _report_internal_error("native delivery context", error)
        result = None
        try:
            # No telemetry lock spans the application call. Native hooks run
            # normally, and results/exceptions/cancellation retain identity.
            result = original(agent, *args, **kwargs)
            return result
        finally:
            try:
                _finish_native_run(scope, result)
            except Exception as error:
                _report_internal_error("native run completion", error)
            finally:
                try:
                    with scope["lock"]:
                        scope["closed"] = True
                        scope["agent"] = None
                        scope["turns"].clear()
                        scope["sessions"].clear()
                        scope.pop("delivery", None)
                except Exception as error:
                    _report_internal_error("native run scope cleanup", error)
                finally:
                    try:
                        _TTFT_API.reset(ttft_token)
                        _REQUEST_METADATA.reset(metadata_token)
                        _NATIVE_RUN_SCOPE.reset(token)
                    except Exception as error:
                        _report_internal_error("native run context restore", error)

    observed._pilot_run_scope = _NATIVE_RUN_SCOPE
    _NATIVE_RUN_OBSERVER_READY = _publish_observer(owner, "run_conversation", original, observed, "_pilot_run_scope")
    return _NATIVE_RUN_OBSERVER_READY


def _try_install_run_completion_observer() -> None:
    global _NATIVE_RUN_OBSERVER_READY, _NATIVE_RUN_OBSERVER_WARNED
    error = RuntimeError("native entry unavailable")
    _NATIVE_RUN_OBSERVER_READY = False
    try:
        if _install_run_completion_observer():
            return
    except Exception as failure:
        error = failure
    if not _NATIVE_RUN_OBSERVER_WARNED:
        _NATIVE_RUN_OBSERVER_WARNED = True
        _report_internal_error("native run observer unavailable; retaining legacy idle behavior", error)


def _retry_run_completion_observer() -> None:
    global _NATIVE_RUN_RETRY_AFTER
    if _NATIVE_RUN_OBSERVER_READY or time.monotonic() < _NATIVE_RUN_RETRY_AFTER:
        return
    # Retry after cold discovery without repeatedly importing a broken host
    # module on every event. The already-running unwrapped call stays unmarked.
    _NATIVE_RUN_RETRY_AFTER = time.monotonic() + 5.0
    _try_install_run_completion_observer()


def _stream_api_for_agent(agent: Any) -> Optional[Dict[str, Any]]:
    # New Hermes executes each hook in an isolated copy_context worker: setting
    # a ContextVar there cannot update the caller. Match the native agent's
    # explicit turn/task identity, never the latest request in a session.
    session_id = getattr(agent, "session_id", None)
    turn_id = getattr(agent, "_current_turn_id", None)
    task_id = getattr(agent, "_current_task_id", None)
    if not session_id or not (turn_id or task_id):
        return None
    with _STATE_LOCK:
        candidates = []
        for turn in _SESSIONS.get(session_id, {}).get("turns", {}).values():
            if turn_id and turn.get("observer_turn_id") != turn_id:
                continue
            if task_id and turn.get("task_id") != task_id:
                continue
            candidates.extend(api for api in turn["apis"] if api.get("post_ns") is None)
        return candidates[0] if len(candidates) == 1 else None


def _scoped_hermes_home() -> Optional[Path]:
    get_home = getattr(sys.modules.get("hermes_constants"), "get_hermes_home", None)
    # Resolve against Hermes' context-local home, never a process-global name
    # or the last plugin to run. Cloned profiles can reuse native IDs.
    scoped_home = get_home() if callable(get_home) else None
    return Path(scoped_home).resolve() if scoped_home else None


def _profile_observer(name: str, home: Optional[Path]) -> Any:
    with _OBSERVERS["install_lock"]:
        owners = _OBSERVERS[name]
        if home is not None:
            return owners.get(home)
        # Legacy Hermes lacks the scoped home accessor. Multiple participating
        # copies without an exact home are ambiguous; do not choose one.
        return next(iter(owners.values()), None) if len(owners) == 1 else None


def _take_stream_api(agent: Any) -> Optional[Dict[str, Any]]:
    home = _scoped_hermes_home()
    pending = _TTFT_API.get()
    if pending is not None:
        api, owner = pending
        if home is None or owner is None or owner == home:
            _TTFT_API.set(None)
            return api
    resolve = _profile_observer("ttft_resolvers", home)
    return resolve(agent) if resolve is not None else None


def _install_first_delta_observer() -> None:
    """Observe Hermes' native first delta without changing its stream or callbacks.

    Install lazily: plugin discovery can run before AIAgent finishes importing.
    Hermes starts a plain Thread for streaming, so capture the request in the
    caller context and carry it into that thread via the callback closure.
    """
    try:
        module = sys.modules.get("run_agent") or sys.modules.get("__main__")
        agent_class = getattr(module, "AIAgent", None)
        owner, attribute = agent_class, "_interruptible_streaming_api_call"
        original = getattr(agent_class, "_interruptible_streaming_api_call", None)
        if not callable(original):
            return
        # New Hermes facades lazily forward (*args, **kwargs). Wrap the known
        # native helper instead; guessing a generic wrapper's argument layout
        # would change callbacks on unrelated/older hosts.
        if (getattr(original, "__module__", "") == "agent.lazy_forward"
                and "on_first_delta" not in inspect.signature(original).parameters):
            owner = importlib.import_module("agent.chat_completion_helpers")
            attribute = "interruptible_streaming_api_call"
            original = getattr(owner, attribute, None)
            if not callable(original):
                return
        if hasattr(original, "_pilot_ttft_context"):
            return
        signature = inspect.signature(original)
        parameter = signature.parameters.get("on_first_delta")
        if parameter is None or parameter.kind not in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY
        ):
            return

        @functools.wraps(original)
        def observed(agent: Any, *args: Any, **kwargs: Any) -> Any:
            bound = None
            try:
                api = _take_stream_api(agent)
                # Other wire protocols do not share native first-output semantics.
                if (api is not None and api.get("post_ns") is None
                        and getattr(agent, "api_mode", None) == "chat_completions"
                        and getattr(agent, "session_id", None) == api.get("session_id")):
                    bound = signature.bind(agent, *args, **kwargs)
            except Exception:
                pass
            if bound is None:
                return original(agent, *args, **kwargs)
            callback = bound.arguments.get("on_first_delta")

            def first_delta(*callback_args: Any, **callback_kwargs: Any) -> Any:
                try:
                    first_ns = time.perf_counter_ns()
                    with _OBSERVERS["ttft_lock"]:
                        if (
                            not getattr(agent, "_disable_streaming", False)
                            and api.get("post_ns") is None
                            and api.get("first_token_ns") is None
                        ):
                            api["first_token_ns"] = first_ns
                except Exception:
                    pass
                if callback is not None:
                    return callback(*callback_args, **callback_kwargs)
                return None

            bound.arguments["on_first_delta"] = first_delta
            return original(*bound.args, **bound.kwargs)

        observed._pilot_ttft_context = _TTFT_API
        _publish_observer(owner, attribute, original, observed, "_pilot_ttft_context")
    except Exception:
        # Older Hermes versions retain event collection without TTFT.
        pass


def _delegation_namespace() -> Optional[str]:
    # Pilot's copies may share one dataDir. A cloned native session/turn ID
    # must not overwrite another home's child binding or work audit. Keep the
    # default/legacy namespace unchanged for existing on-disk records and IDs.
    if _REGISTERED_HERMES_HOME is not None and _REGISTERED_PROFILE not in (None, "default"):
        return hashlib.sha256(str(_REGISTERED_HERMES_HOME).encode()).hexdigest()
    return None


def _subagent_context_dir() -> Path:
    directory = _data_dir() / "subagent-contexts" / "hermes"
    namespace = _delegation_namespace()
    return directory / "profiles" / namespace if namespace else directory


def _parent_context_path(session_id: str) -> Path:
    return _subagent_context_dir() / (hashlib.sha256(session_id.encode()).hexdigest() + ".json")


def _read_parent_context(session_id: str) -> Dict[str, Any]:
    value = _read_json_object(_parent_context_path(session_id))
    if (value.get("session_id") == session_id
            and isinstance(value.get("expires_at"), (int, float)) and value["expires_at"] > time.time()
            and isinstance(value.get("trace_id"), str) and len(value["trace_id"]) == 32
            and set(value["trace_id"]) <= set("0123456789abcdef") and set(value["trace_id"]) != {"0"}
            and isinstance(value.get("parent_span_id"), str) and len(value["parent_span_id"]) == 16
            and set(value["parent_span_id"]) <= set("0123456789abcdef") and set(value["parent_span_id"]) != {"0"}
            and isinstance(value.get("user_id"), str) and bool(value["user_id"])
            and all(isinstance(value.get(key), str) and value[key] for key in ("parent_session_id", "parent_turn_id", "tool_call_id"))):
        return value
    return {}


def _capture_delegate(bound: Dict[str, Any]) -> Any:
    parent = bound["parent_agent"]
    sid = getattr(parent, "session_id", None)
    tid = getattr(parent, "_current_turn_id", None)
    task_id = getattr(parent, "_current_task_id", None)
    active = _ACTIVE_DELEGATION.get()
    with _STATE_LOCK:
        state = _SESSIONS.get(sid, {})
        direct, exact = [], []
        for turn in state.get("turns", {}).values():
            turn_id = _turn_id(turn)
            observed_turn_id = turn.get("observer_turn_id")
            if tid and observed_turn_id and tid != observed_turn_id:
                continue
            if task_id and turn.get("task_id") not in (None, task_id):
                continue
            for call_id, tool in turn.get("tools", {}).items():
                if tool.get("tool_name") != "delegate_task" or tool.get("end_ns") is not None:
                    continue
                if active == (sid, turn_id, call_id):
                    direct.append((turn, call_id, tool))
                if (tid and tid == observed_turn_id) or (task_id and task_id == turn.get("task_id")):
                    exact.append((turn, call_id, tool))
        # A callback running in a copied hook context cannot update the
        # factory's ContextVar. Use the exact native parent turn/task and a
        # unique open delegate call within this home; never use last activity.
        candidates = direct or exact
        if len(candidates) != 1:
            return None
        turn, call_id, tool = candidates[0]
        index = bound.get("task_index")
        work = None
        if isinstance(index, int) and not isinstance(index, bool) and 0 <= index < MAX_COLLECTION_ITEMS:
            work = _delegation_work(turn, state, call_id, tool, index,
                                    {"goal": bound.get("goal"), "context": bound.get("context")}, time.time_ns())
        relation = {
            "trace_id": turn["trace_id"], "parent_span_id": tool["span_id"],
            "parent_session_id": sid, "parent_turn_id": _turn_id(turn),
            "tool_call_id": call_id, "user_id": turn["user_id"],
            **({"invocation_id": work["invocation_id"]} if work else {}),
        }
        return relation, work


def _save_parent_context(sid: str, relation: Dict[str, Any]) -> None:
    target = _parent_context_path(sid)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Clean expired identity-only records, never transcripts.
    for old in target.parent.glob("*.json"):
        if time.time() - old.stat().st_mtime > LOG_RETENTION_SECONDS:
            old.unlink(missing_ok=True)
    value = dict(relation, session_id=sid, expires_at=time.time() + LOG_RETENTION_SECONDS)
    temp = target.with_suffix("." + uuid.uuid4().hex + ".tmp")
    try:
        fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def _profile_observer_key() -> Path:
    return _REGISTERED_HERMES_HOME or Path(__file__).resolve()


def _native_delegate_home(agent: Any) -> Optional[Path]:
    # Hermes pins persistence to the agent's home. It is authoritative even
    # on an unscoped worker thread, where get_hermes_home can return the
    # launch profile instead. Older agents rely on Hermes' scoped home.
    persistence = getattr(agent, "persistence", None)
    home = getattr(getattr(persistence, "scope", None), "profile_dir", None)
    return Path(home).resolve() if isinstance(home, (str, Path)) and home else _scoped_hermes_home()


class _DelegateOwner:
    # These functions use the lock, sessions and spool of this module copy.
    capture = staticmethod(_capture_delegate)
    read_parent = staticmethod(_read_parent_context)
    save_parent = staticmethod(_save_parent_context)

    @property
    def key(self) -> Path:
        return _profile_observer_key()

    def bind_child(self, child: Any, captured: Any) -> None:
        sid = getattr(child, "session_id", None)
        if not isinstance(sid, str) or not sid:
            return
        relation, work = captured
        # An explicit Hermes delegation route can run the child in a
        # different home. Its trace hint follows the child; its work record
        # stays with the profile that dispatched/receives the result.
        target_home = getattr(child, "_delegate_profile_home", None)
        child_key = Path(target_home).resolve() if target_home else self.key
        try:
            # Exact object binding takes precedence over a reused session file.
            child._pilot_invocation_owner = child_key
            child._pilot_invocation_context = dict(relation)
        except (AttributeError, TypeError):
            pass
        if work:
            work["child_session_id"] = sid
            _save_identity(_work_path(work), work)
        receiver = self if child_key == self.key else _profile_observer("delegate_owners", child_key)
        if receiver is not None:
            receiver.save_parent(sid, relation)


_DELEGATE_OWNER = _DelegateOwner()


def _install_delegate_factory(module: Any) -> None:
    original = getattr(module, "_build_child_agent", None)
    if not callable(original) or getattr(original, "_pilot_subagent_context", False):
        return
    signature = inspect.signature(original)
    if "parent_agent" not in signature.parameters:
        return

    @functools.wraps(original)
    def build_child(*args: Any, **kwargs: Any) -> Any:
        owner = captured = None
        try:
            bound = signature.bind(*args, **kwargs).arguments
            owner = _profile_observer("delegate_owners", _native_delegate_home(bound["parent_agent"]))
            if owner is not None:
                captured = owner.capture(bound)
        except Exception as error:
            _report_internal_error("delegate_context", error)
        child = original(*args, **kwargs)
        try:
            if captured is not None:
                owner.bind_child(child, captured)
        except Exception as error:
            _report_internal_error("delegate_context", error)
        return child

    build_child._pilot_subagent_context = True
    _publish_observer(module, "_build_child_agent", original, build_child, "_pilot_subagent_context")


def _install_delegate_worker(module: Any) -> None:
    original = getattr(module, "_run_single_child", None)
    if not callable(original) or getattr(original, "_pilot_incoming", False):
        return
    signature = inspect.signature(original)
    if "child" not in signature.parameters:
        return

    @functools.wraps(original)
    def run_work(*args: Any, **kwargs: Any) -> Any:
        incoming = None
        try:
            child = signature.bind(*args, **kwargs).arguments.get("child")
            sid = getattr(child, "session_id", None)
            owner_key = getattr(child, "_pilot_invocation_owner", None)
            relation = getattr(child, "_pilot_invocation_context", None)
            if not (owner_key and isinstance(relation, dict)) and isinstance(sid, str) and sid:
                home = getattr(child, "_delegate_profile_home", None)
                owner = _profile_observer("delegate_owners", Path(home).resolve() if home else _native_delegate_home(child))
                if owner is not None:
                    owner_key, relation = owner.key, owner.read_parent(sid)
            if owner_key and relation and isinstance(sid, str) and sid:
                incoming = {"key": owner_key, "agent": child, "session_id": sid, "relation": relation, "closed": False}
        except Exception as error:
            _report_internal_error("delegate worker context", error)
        # Scope audit to this native invocation, not the lifetime of its
        # session. Copied worker contexts see the binding, not a future work.
        token = _ACTIVE_INCOMING.set(incoming)
        try:
            return original(*args, **kwargs)
        finally:
            if incoming is not None:
                incoming["closed"] = True
                incoming["agent"] = None
            _ACTIVE_INCOMING.reset(token)

    run_work._pilot_incoming = True
    _publish_observer(module, "_run_single_child", original, run_work, "_pilot_incoming")


def _incoming_parent_context(session_id: str) -> Dict[str, Any]:
    incoming = _ACTIVE_INCOMING.get()
    if (not incoming or incoming["closed"] or incoming["session_id"] != session_id
            or incoming["key"] != _profile_observer_key()):
        return {}
    run = _NATIVE_RUN_SCOPE.get()
    if run is not None and (run["closed"] or run["agent"] is not incoming["agent"]):
        return {}
    return incoming["relation"]


def _install_delegate_context() -> None:
    """Install one native adapter; each invocation dispatches to its owner."""
    try:
        module = importlib.import_module("tools.delegate_tool")
        _install_delegate_factory(module)
        _install_delegate_worker(module)
    except (ImportError, AttributeError):
        pass
    except Exception as error:
        _report_internal_error("delegate_context", error)



def _read_json_object(path: Path) -> Dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def _default_data_dir() -> Path:
    return Path.home() / ".loongsuite-pilot"


def _installed_hermes_home() -> Optional[Path]:
    plugin_dir = Path(__file__).resolve().parent
    if plugin_dir.name != "loongsuite-pilot" or plugin_dir.parent.name != "plugins":
        return None
    return plugin_dir.parent.parent


def _detect_registered_profile(home: Optional[Path]) -> Optional[str]:
    """The plugin loader instantiates a copy in each profile's own registry."""
    if home is None:
        return None
    # Derive the name from the loaded copy, not the gateway's process-wide
    # environment. Even if Hermes clones a plugin with its marker, the new copy
    # belongs to the new profile, not the original one.
    if home.parent.name == "profiles" and home.name != "default" and _PROFILE_ID.fullmatch(home.name):
        return home.name
    marker = _read_json_object(home / "plugins" / "loongsuite-pilot" / MANAGED_MARKER_FILE)
    if marker.get("owner") == "loongsuite-pilot" and marker.get("agentId") == "hermes-agent" \
            and marker.get("hermesProfile") == "default":
        return "default"
    # Untracked/manual copies in a regular Hermes home still have an
    # authoritative native identity in profile-aware hosts.
    try:
        from hermes_constants import get_hermes_home, profile_name_for_home
        if get_hermes_home().resolve() == home:
            profile = profile_name_for_home(home)
            return profile if isinstance(profile, str) and _PROFILE_ID.fullmatch(profile) else None
    except Exception:
        pass
    return None


def _managed_data_dir() -> Optional[Path]:
    marker = _read_json_object(Path(__file__).resolve().parent / MANAGED_MARKER_FILE)
    configured = marker.get("dataDir")
    if isinstance(configured, str) and configured:
        return Path(configured).expanduser()
    return None


def _config_path() -> Path:
    configured = os.environ.get("AGENT_DATA_COLLECTION_CONFIG")
    if configured:
        return Path(configured).expanduser()
    environment_data_dir = os.environ.get("LOONGSUITE_PILOT_DATA_DIR")
    data_dir = Path(environment_data_dir).expanduser() if environment_data_dir else _managed_data_dir()
    if data_dir and (data_dir / "config.json").is_file():
        return data_dir / "config.json"
    return _default_data_dir() / "config.json"


def _data_dir() -> Path:
    configured = os.environ.get("LOONGSUITE_PILOT_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    managed_data_dir = _managed_data_dir()
    if managed_data_dir:
        return managed_data_dir
    config_data_dir = _read_json_object(_config_path()).get("dataDir")
    if isinstance(config_data_dir, str) and config_data_dir:
        return Path(config_data_dir).expanduser()
    return _default_data_dir()


def _config() -> Dict[str, Any]:
    return _read_json_object(_config_path())


def _report_internal_error(operation: str, error: Exception) -> None:
    try:
        print(
            "[loongsuite-pilot] %s failed: %s" % (operation, type(error).__name__),
            file=sys.stderr,
        )
    except Exception:
        # A closed stderr must not replace an application result/exception.
        pass


def _capture_enabled(config: Dict[str, Any], key: str) -> bool:
    agents = config.get("agents")
    if not isinstance(agents, dict):
        return True
    for name in ("hermes-agent", "hermes"):
        agent_config = agents.get(name)
        if not isinstance(agent_config, dict):
            continue
        value = agent_config.get(key)
        if value is False or (isinstance(value, str) and value.strip().lower() == "false"):
            return False
        # Keep the original master switch precedence. Either alias can narrow request context.
        if key == "captureMessageContent":
            break
    return True


def _capture_policy(config: Dict[str, Any]) -> Dict[str, bool]:
    capture = _capture_enabled(config, "captureMessageContent")
    return {
        "capture_content": capture,
        "capture_system_instructions": capture and _capture_enabled(config, "captureSystemInstructions"),
        "capture_tool_definitions": capture and _capture_enabled(config, "captureToolDefinitions"),
    }


def _hostname() -> str:
    try:
        return socket.gethostname() or "unknown"
    except Exception:
        return "unknown"


def _normalized_identity(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    if not normalized or len(normalized) > MAX_RESOURCE_FIELD_VALUE_LENGTH:
        return None
    return normalized


def _invocation_user_id() -> Optional[str]:
    raw = os.environ.get("LOONGSUITE_PILOT_SPAN_ATTRIBUTES")
    if not isinstance(raw, str) or not raw:
        return None
    if raw.lstrip().startswith(("{", "[")):
        if len(raw) > 16384:
            return None
        return _normalized_identity(_json_object(raw).get("gen_ai.user.id"))
    resolved = None
    for pair in raw.split(","):
        key, separator, value = pair.partition("=")
        if separator and key.strip() == "gen_ai.user.id":
            candidate = _normalized_identity(value)
            if candidate:
                resolved = candidate
    return resolved


def _resolve_user_identity(sender_id: Any, config: Dict[str, Any]) -> Dict[str, str]:
    invocation_user = _invocation_user_id()
    if invocation_user:
        return {"user_id": invocation_user, "source": "invocation"}
    env_user = (
        os.environ.get("LOONGSUITE_PILOT_USER_ID")
        or os.environ.get("LOONGSUITE_USER_ID")
    )
    normalized_env_user = _normalized_identity(env_user)
    if normalized_env_user:
        return {"user_id": normalized_env_user, "source": "environment"}
    normalized_sender_id = _normalized_identity(sender_id)
    if normalized_sender_id:
        return {"user_id": normalized_sender_id, "source": "sender"}
    config_user = _normalized_identity(config.get("userId"))
    if config_user:
        return {"user_id": config_user, "source": "config"}
    return {"user_id": _hostname(), "source": "hostname"}

def _worker_name() -> Optional[str]:
    raw = os.environ.get("AGENTTEAMS_WORKER_NAME")
    if raw is None:
        return None
    value = raw.strip()
    if not value or len(value) > MAX_RESOURCE_FIELD_VALUE_LENGTH:
        return None
    return value


def _truncate(value: str, max_chars: int = MAX_CONTENT_CHARS) -> str:
    if len(value) <= max_chars:
        return value
    return value[:max_chars] + "...[truncated]"


def _bounded_value(value: Any, depth: int = 0, max_chars: int = MAX_CONTENT_CHARS) -> Any:
    if depth >= MAX_VALUE_DEPTH:
        return "[max-depth]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return _truncate(value, max_chars)
    if isinstance(value, (list, tuple)):
        return [
            _bounded_value(item, depth + 1, max_chars)
            for item in list(value)[:MAX_COLLECTION_ITEMS]
        ]
    if isinstance(value, dict):
        output: Dict[str, Any] = {}
        for key, item in list(value.items())[:MAX_COLLECTION_ITEMS]:
            output[_truncate(str(key))] = _bounded_value(item, depth + 1, max_chars)
        return output
    return _truncate(str(value))


def _decode_json(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except Exception:
        return value


def _json_object(value: Any) -> Dict[str, Any]:
    decoded = _decode_json(value)
    return decoded if isinstance(decoded, dict) else {}


def _tool_definition(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, dict):
        return None

    definition = value
    nested = value.get("function")
    if not isinstance(nested, dict):
        nested = value.get("toolSpec")
    if isinstance(nested, dict):
        definition = nested

    name = definition.get("name")
    if not isinstance(name, str) or not name.strip():
        return None
    name = name.strip()

    tool_type = value.get("type")
    if not isinstance(tool_type, str) or not tool_type:
        tool_type = "function"
    output: Dict[str, Any] = {
        "type": _truncate(tool_type),
        "name": _truncate(name),
    }

    description = definition.get("description")
    if isinstance(description, str):
        output["description"] = _truncate(description)

    parameters: Any = None
    for key in ("parameters", "input_schema", "inputSchema"):
        if key in definition:
            parameters = definition.get(key)
            break
    if isinstance(parameters, dict) and set(parameters) == {"json"}:
        parameters = parameters.get("json")
    if parameters is not None:
        output["parameters"] = _bounded_value(parameters)
    return output


def _tool_definitions(request: Any) -> List[Dict[str, Any]]:
    if not isinstance(request, dict):
        return []
    body = request.get("body")
    if not isinstance(body, dict):
        return []

    tools = body.get("tools")
    if not isinstance(tools, list):
        tool_config = body.get("toolConfig") or body.get("tool_config")
        tools = tool_config.get("tools") if isinstance(tool_config, dict) else None
    if not isinstance(tools, list):
        return []

    output: List[Dict[str, Any]] = []
    for value in tools[:MAX_COLLECTION_ITEMS]:
        declarations: Any = None
        if isinstance(value, dict):
            declarations = value.get("functionDeclarations")
            if not isinstance(declarations, list):
                declarations = value.get("function_declarations")
        candidates = declarations if isinstance(declarations, list) else [value]
        for candidate in candidates:
            definition = _tool_definition(candidate)
            if definition is not None:
                output.append(definition)
                if len(output) >= MAX_COLLECTION_ITEMS:
                    return output
    return output


def _text_parts(value: Any) -> List[Dict[str, str]]:
    """Normalize a provider text payload (str / block list / nested parts) into text parts."""
    if isinstance(value, str):
        blocks: List[Any] = [value]
    elif isinstance(value, dict):
        # Gemini nests the prompt under systemInstruction.parts[].text.
        nested = value.get("parts")
        blocks = nested if isinstance(nested, list) else [value]
    elif isinstance(value, list):
        blocks = value
    else:
        return []

    parts: List[Dict[str, str]] = []
    for block in blocks[:MAX_PARTS]:
        if isinstance(block, str):
            text: Any = block
        elif isinstance(block, dict):
            # Anthropic/Bedrock blocks use "text"; OpenAI-style ones use "content".
            text = block.get("text")
            if not isinstance(text, str):
                text = block.get("content")
        else:
            text = None
        if isinstance(text, str) and text.strip():
            parts.append({"type": "text", "content": _truncate(text)})
    return parts


def _system_instructions(request: Any) -> List[Dict[str, str]]:
    """Extract the system prompt from a provider request body.

    Hermes never replays system messages through conversation_history, so the
    request body built for the provider is the only place the prompt is
    observable. Shapes differ per provider: Anthropic/Bedrock keep it in a
    top-level "system" field, Responses uses top-level "instructions", Gemini
    nests it under systemInstruction.parts, and OpenAI-compatible providers
    carry it as leading system/developer messages.
    """
    if not isinstance(request, dict):
        return []
    body = request.get("body")
    if not isinstance(body, dict):
        return []

    for key in ("system", "instructions", "systemInstruction", "system_instruction"):
        if key in body:
            parts = _text_parts(body.get(key))
            if parts:
                return parts

    messages = body.get("messages")
    if not isinstance(messages, list):
        return []
    parts = []
    for message in messages[:MAX_TURN_MESSAGES]:
        if not isinstance(message, dict):
            continue
        if message.get("role") not in ("system", "developer"):
            continue
        parts.extend(_text_parts(message.get("content")))
        if len(parts) >= MAX_PARTS:
            break
    return parts[:MAX_PARTS]


def _install_request_metadata_observer() -> bool:
    """Observe provider metadata without changing Hermes' capped hook view."""
    module = sys.modules.get("run_agent") or sys.modules.get("__main__")
    owner = getattr(module, "AIAgent", None)
    original = getattr(owner, "_api_request_payload_for_hook", None)
    if not callable(original) or inspect.iscoroutinefunction(original) or inspect.isgeneratorfunction(original):
        return False
    if getattr(original, "_pilot_request_observer", False):
        return True
    try:
        parameters = list(inspect.signature(original).parameters)
    except (TypeError, ValueError):
        return False
    if parameters != ["self", "api_kwargs"]:
        return False

    @functools.wraps(original)
    def observed(self: Any, api_kwargs: Any) -> Any:
        # Return the exact original object to all plugins. A request-identity
        # match, session, TTL and shared single-use holder prevent stale or
        # auxiliary-call metadata from decorating an unrelated request.
        _REQUEST_METADATA.set(None)
        result = original(self, api_kwargs)
        try:
            if isinstance(result, dict):
                metadata = _request_metadata({"body": api_kwargs})
                _REQUEST_METADATA.set({"request": result, "session_id": getattr(self, "session_id", None),
                                       "created": time.monotonic(), "metadata": metadata})
        except Exception as error:
            _report_internal_error("request metadata snapshot", error)
        return result

    observed._pilot_request_observer = True
    return _publish_observer(owner, "_api_request_payload_for_hook", original, observed, "_pilot_request_observer")


def _request_metadata(request: Any) -> Dict[str, Any]:
    output: Dict[str, Any] = {"system_instructions": [], "tool_definitions": []}
    size = 2
    for key, items in (("system_instructions", _system_instructions(request)),
                       ("tool_definitions", _tool_definitions(request))):
        for item in items:
            # Match the JSONL writer: escaped surrogates must round-trip too.
            size += len(json.dumps(item, ensure_ascii=True)) + 1
            if size > MAX_REQUEST_BYTES:
                output["truncated"] = True
                break
            output[key].append(item)
    return output


def _take_request_metadata(payload: Dict[str, Any]) -> Dict[str, Any]:
    snapshot = _REQUEST_METADATA.get()
    if (not isinstance(snapshot, dict) or snapshot.get("request") is not payload.get("request")
            or snapshot.get("session_id") != payload.get("session_id")
            or time.monotonic() - snapshot.get("created", 0) > 5.0):
        return {}
    # Newer Hermes runs hooks in a copied context on a worker. Clearing the
    # holder itself also consumes the snapshot in the caller's context.
    return snapshot.pop("metadata", {})


def _skill_attributes(
    tool_name: Any,
    arguments: Any = None,
    result: Any = None,
) -> Dict[str, str]:
    if tool_name not in ("skill_view", "skill_manage"):
        return {}

    argument_data = _json_object(arguments)
    result_data = _json_object(result)
    if result_data.get("success") is False:
        result_data = {}
    metadata = result_data.get("metadata")
    if not isinstance(metadata, dict):
        metadata = {}
    hermes_metadata = metadata.get("hermes")
    if not isinstance(hermes_metadata, dict):
        hermes_metadata = {}

    skill_name = result_data.get("name") or argument_data.get("name")
    skill_id = (
        result_data.get("id")
        or metadata.get("id")
        or hermes_metadata.get("id")
        or skill_name
    )
    skill_description = result_data.get("description")
    skill_version = (
        result_data.get("version")
        or metadata.get("version")
        or hermes_metadata.get("version")
    )
    fields: Dict[str, str] = {}
    for key, value in (
        ("gen_ai.skill.name", skill_name),
        ("gen_ai.skill.id", skill_id),
        ("gen_ai.skill.description", skill_description),
        ("gen_ai.skill.version", skill_version),
    ):
        if value not in (None, ""):
            fields[key] = _truncate(str(value))
    return fields


def _new_trace_id() -> str:
    return secrets.token_hex(16)


def _new_span_id() -> str:
    return secrets.token_hex(8)


def _new_event_id() -> str:
    return str(uuid.uuid4())


def _process_identity() -> Dict[str, Any]:
    """Identify this Linux process only when /proc uses its PID namespace."""
    global _PROCESS_IDENTITY_CACHE
    pid = os.getpid()
    if _PROCESS_IDENTITY_CACHE and _PROCESS_IDENTITY_CACHE[0] == pid:
        return _PROCESS_IDENTITY_CACHE[1]
    identity: Dict[str, Any] = {}
    try:
        namespace = os.readlink("/proc/self/ns/pid")
        # /proc/1/ns/pid may be unreadable to an unprivileged collector or
        # plugin. NSpid contains one value per namespace between this procfs
        # mount and the process: more than one means a parent-mounted /proc.
        # Also compare /proc/self's PID with getpid() in the same process.
        status = Path("/proc/self/status").read_text()
        ns_pids = next((line.split()[1:] for line in status.splitlines()
                        if line.startswith("NSpid:")), [])
        if os.readlink("/proc/self") != str(pid) or ns_pids != [str(pid)]:
            return identity
        stat = Path("/proc/self/stat").read_text()
        fields = stat[stat.rfind(")") + 2:].split()
        start_ticks = fields[19]
        boot_id = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        if not start_ticks.isdigit() or not boot_id:
            return identity
        identity = {"agent.hermes.process": {
            "pid": pid, "start_ticks": start_ticks,
            "pid_namespace": namespace, "boot_id": boot_id,
            "source_token": _PROCESS_FILE_TOKEN,
        }}
    except (OSError, ValueError, IndexError):
        pass
    # Do not cache an unavailable /proc: it may become accessible later.
    if identity:
        _PROCESS_IDENTITY_CACHE = (pid, identity)
    return identity


def _session(session_id: str) -> Dict[str, Any]:
    state = _SESSIONS.get(session_id)
    if state is None:
        state = {
            "model": None,
            "platform": None,
            "turns": {},
            "turn_count": 0,
            "finalize_requested": False,
        }
        _SESSIONS[session_id] = state
        while len(_SESSIONS) > MAX_SESSIONS:
            oldest = next(
                (
                    candidate
                    for candidate, candidate_state in _SESSIONS.items()
                    if candidate != session_id and not candidate_state["turns"]
                ),
                next(iter(_SESSIONS)),
            )
            evicted = _SESSIONS.pop(oldest, None)
            if evicted:
                for turn in list(evicted["turns"].values()):
                    try:
                        _flush_turn(evicted, turn, {})
                    except Exception as error:
                        _defer_evicted_turn(evicted, turn)
                        _report_internal_error("session eviction flush", error)
    else:
        _SESSIONS.pop(session_id, None)
        _SESSIONS[session_id] = state
    return state


def _new_turn(
    session_id: str,
    user_message: Any = "",
    sender_id: Any = "",
    observer_turn_id: Any = "",
) -> Dict[str, Any]:
    config = _config()
    normalized_sender_id = _normalized_identity(sender_id)
    user_identity = _resolve_user_identity(normalized_sender_id, config)
    incoming = _incoming_parent_context(session_id)
    parent = incoming or _read_parent_context(session_id)
    if parent and user_identity["source"] in ("config", "hostname"):
        user_identity = {"user_id": parent["user_id"], "source": "parent"}
    elif not normalized_sender_id and user_identity["source"] in ("config", "hostname"):
        previous = _SESSIONS.get(session_id, {}).get("sender_identity")
        if previous:
            user_identity = dict(previous)
    if normalized_sender_id and user_identity["source"] == "sender":
        _session(session_id)["sender_identity"] = dict(user_identity)
    return {
        "session_id": session_id,
        "session_hash": hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:32],
        "hermes_profile": _REGISTERED_PROFILE,
        "task_id": None,
        "thread_id": threading.get_ident(),
        "observer_turn_id": (
            observer_turn_id if isinstance(observer_turn_id, str) and observer_turn_id else None
        ),
        "fallback_turn_id": "%s:%s" % (session_id, uuid.uuid4()),
        "trace_id": parent.get("trace_id") or _new_trace_id(),
        "parent_context": parent,
        "audit_parent_context": incoming,
        "user_id": user_identity["user_id"],
        "user_id_source": user_identity["source"],
        "sender_id": normalized_sender_id,
        **_capture_policy(config),
        "user_message": user_message if isinstance(user_message, str) else str(user_message or ""),
        # None means the initial history boundary was not observed. Do not
        # confuse an empty snapshot with a known first-message boundary.
        "history_start": None,
        "apis": [],
        "tools": {},
    }


def _find_turn(state: Dict[str, Any], payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    turns = list(state["turns"].values())
    observer_id = payload.get("turn_id")
    task_id = payload.get("task_id")
    if isinstance(observer_id, str) and observer_id:
        found = next((turn for turn in turns if turn["observer_turn_id"] == observer_id), None)
        if found is not None:
            return found
        turns = [turn for turn in turns if not turn["observer_turn_id"]]
    if isinstance(task_id, str) and task_id:
        matching = [turn for turn in turns if turn["task_id"] == task_id]
        if len(matching) == 1:
            return matching[0]
        if matching:
            turns = matching
        else:
            turns = [turn for turn in turns if not turn["task_id"]]
    # Older hooks omit IDs at pre_llm_call/finish. Only adopt an unambiguous
    # turn on the same thread; never pick another thread's current invocation.
    turns = [turn for turn in turns if turn["thread_id"] == threading.get_ident()]
    return turns[0] if len(turns) == 1 else None


def _remember_turn(state: Dict[str, Any], turn: Dict[str, Any], payload: Dict[str, Any]) -> None:
    task_id = payload.get("task_id")
    if isinstance(task_id, str) and task_id:
        turn["task_id"] = task_id
    turn["model"] = payload.get("model") or state.get("model")
    turn["platform"] = payload.get("platform") or state.get("platform")
    if turn["fallback_turn_id"] not in state["turns"]:
        state["turn_count"] = min(2, state["turn_count"] + 1)
    state["turns"][turn["fallback_turn_id"]] = turn
    while len(state["turns"]) > MAX_ACTIVE_TURNS:
        oldest = next(candidate for candidate in state["turns"].values() if candidate is not turn)
        try:
            _flush_turn(state, oldest, {})
        except Exception as error:
            # A failing lifecycle flush remains retryable in the active map;
            # capacity eviction must still make room for this hook's turn.
            _defer_evicted_turn(state, oldest)
            _report_internal_error("turn eviction flush", error)


def _defer_evicted_turn(state: Dict[str, Any], turn: Dict[str, Any]) -> None:
    key = turn["fallback_turn_id"]
    state["turns"].pop(key, None)
    _EVICTED_TURNS[key] = ({
        "model": state.get("model"), "platform": state.get("platform"),
        "turns": {key: turn}, "finalize_requested": False,
    }, turn)
    while len(_EVICTED_TURNS) > MAX_ACTIVE_TURNS:
        _EVICTED_TURNS.pop(next(iter(_EVICTED_TURNS)))
        _report_internal_error("eviction retry capacity", RuntimeError("dropping oldest evicted turn"))


def _flush_turn(state: Dict[str, Any], turn: Dict[str, Any], payload: Dict[str, Any]) -> None:
    _capture_turn_input(turn, _current_turn_messages(turn, payload))
    if not turn.get("input_content_hash"):
        turn["input_resolution_closed"] = True
    # Also drain requests without a response: input must not be required for
    # collection at completion, eviction or process exit.
    _write_new_records(turn, _build_records(turn, state, payload, final=True))
    if turn["apis"] or turn.get("early_aux_start_ns"):
        # A cancelled MoA fan-out can have a published user input but no
        # main API request. Close the input without manufacturing a model call.
        api = turn["apis"][-1] if turn["apis"] else None
        step_id = _api_ids(turn, api)[0] if api else "aux-end"
        terminal = _common_fields(turn, state, "other", time.time_ns(), step_id,
                                  api["span_id"] if api else turn["input_span_id"])
        terminal.update({
            "agent.hermes.hook": "turn_end",
            "gen_ai.turn.end": True,
        })
        if api:
            terminal["gen_ai.provider.name"] = _provider_name((api.get("pre") or {}).get("provider"))
        if turn.get("aux_agent_usage"):
            terminal["agent.hermes.agent_span_id"] = turn["agent_span_id"]
            terminal["agent.hermes.auxiliary_usage"] = turn["aux_agent_usage"]
        _write_new_records(turn, [terminal])
        if (turn.get("observer_turn_id") and not turn.get("parent_context")
                and ("other", None, None) in turn.get("emitted", ())):
            # Cache once per completed turn. Late titles never retain the
            # turn, its history, or a reference to any of its tools.
            key = (turn["session_id"], turn["observer_turn_id"])
            _AUX_PARENTS.pop(key, None)
            _AUX_PARENTS[key] = (time.monotonic(), _aux_parent(turn, turn["input_span_id"]))
            if len(_AUX_PARENTS) > MAX_ACTIVE_TURNS:
                _AUX_PARENTS.pop(next(iter(_AUX_PARENTS)))
    # A failed append must leave the turn available for lifecycle/exit retry.
    state["turns"].pop(turn["fallback_turn_id"], None)
    if state["finalize_requested"] and not state["turns"]:
        session_id = turn["session_id"]
        if _SESSIONS.get(session_id) is state:
            _SESSIONS.pop(session_id, None)


def _turn_id(turn: Dict[str, Any]) -> str:
    observer_turn_id = turn.get("observer_turn_id")
    if isinstance(observer_turn_id, str) and observer_turn_id:
        return observer_turn_id
    task_id = turn.get("task_id")
    return task_id if isinstance(task_id, str) and task_id else turn["fallback_turn_id"]


def _provider_name(value: Any) -> str:
    provider = str(value or "unknown").strip().lower().replace("_", ".")
    aliases = {
        "alibaba": "qwen",
        "aliyun": "qwen",
        "dashscope": "qwen",
        "google": "gcp.gemini",
        "gemini": "gcp.gemini",
        "vertex": "gcp.vertex_ai",
        "vertex.ai": "gcp.vertex_ai",
        "azure": "azure.ai.openai",
        "bedrock": "aws.bedrock",
    }
    return aliases.get(provider, provider or "unknown")


def _numeric(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and value >= 0:
        return int(value)
    return None


def _tool_calls(
    message: Dict[str, Any], capture_content: bool, max_chars: int = MAX_CONTENT_CHARS
) -> List[Dict[str, Any]]:
    output: List[Dict[str, Any]] = []
    calls = message.get("tool_calls")
    if not isinstance(calls, list):
        return output
    for call in calls[:MAX_PARTS]:
        if not isinstance(call, dict):
            continue
        function = call.get("function") if isinstance(call.get("function"), dict) else {}
        call_id = call.get("id") or call.get("call_id")
        name = function.get("name") or call.get("name") or "unknown"
        part: Dict[str, Any] = {
            "type": "tool_call",
            "id": str(call_id) if call_id else None,
            "name": str(name),
        }
        if capture_content and "arguments" in function:
            part["arguments"] = _bounded_value(_decode_json(function.get("arguments")), max_chars=max_chars)
        output.append(part)
    return output


def _include_message(message: Dict[str, Any], turn: Dict[str, Any]) -> bool:
    # History can carry provider instructions even when request_messages is absent.
    if not turn["capture_system_instructions"] and message.get("role") in ("system", "developer"):
        return False
    return turn["capture_tool_definitions"] or message.get("type") not in (
        "tool_definition", "additional_tools", "tool-addition"
    )


def _message(
    message: Any, turn: Dict[str, Any], max_chars: int = MAX_CONTENT_CHARS
) -> Optional[Dict[str, Any]]:
    if not isinstance(message, dict) or not _include_message(message, turn):
        return None
    role = str(message.get("role") or "unknown")
    capture_content = turn["capture_content"]
    parts: List[Dict[str, Any]] = []
    content = message.get("content")

    if role == "tool":
        call_id = message.get("tool_call_id") or message.get("call_id")
        response = _bounded_value(_decode_json(content), max_chars=max_chars) if capture_content else ""
        parts.append({
            "type": "tool_call_response",
            "id": str(call_id) if call_id else None,
            "response": response,
        })
    else:
        if isinstance(content, str):
            if content or not message.get("tool_calls"):
                parts.append({"type": "text", "content": _truncate(content, max_chars) if capture_content else ""})
        elif isinstance(content, list):
            for item in content[:MAX_PARTS]:
                if (isinstance(item, dict) and item.get("type") in ("text", "input_text", "output_text")
                        and _include_message(item, turn)):
                    text = item.get("text", item.get("content", ""))
                    parts.append({
                        "type": "text",
                        "content": _truncate(str(text or ""), max_chars) if capture_content else "",
                    })
        elif content is not None and (not isinstance(content, dict) or _include_message(content, turn)):
            if isinstance(content, dict) and not turn["capture_tool_definitions"]:
                content = {k: v for k, v in content.items()
                           if k not in ("tools", "tool_definitions", "additional_tools")} or ""
            parts.append({
                "type": "text",
                "content": _truncate(str(content), max_chars) if capture_content else "",
            })
        parts.extend(_tool_calls(message, capture_content, max_chars))

    if not parts:
        parts.append({"type": "text", "content": ""})
    output: Dict[str, Any] = {"role": role, "parts": parts[:MAX_PARTS]}
    finish_reason = message.get("finish_reason")
    if isinstance(finish_reason, str) and finish_reason:
        output["finish_reason"] = finish_reason
    return output


def _messages(messages: List[Any], turn: Dict[str, Any]) -> List[Dict[str, Any]]:
    output: List[Dict[str, Any]] = []
    for item in messages[-MAX_TURN_MESSAGES:]:
        converted = _message(item, turn)
        if converted is not None:
            output.append(converted)
    return output


def _request_inputs(messages: List[Any], turn: Dict[str, Any]) -> tuple:
    """Capture the request independently of the small lifecycle window."""
    output: List[Dict[str, Any]] = []
    size = 2
    truncated = len(messages) > MAX_REQUEST_MESSAGES
    for message in reversed(messages[-MAX_REQUEST_MESSAGES:]):
        if isinstance(message, dict) and isinstance(message.get("content"), list) and len(message["content"]) > MAX_PARTS:
            truncated = True
        converted = _message(message, turn, MAX_REQUEST_CONTENT_CHARS)
        if converted is None:
            continue
        size += len(json.dumps(converted, ensure_ascii=True)) + 1
        if size > MAX_REQUEST_BYTES:
            truncated = True
            break
        output.append(converted)
    return list(reversed(output)), truncated


def _current_turn_messages(turn: Dict[str, Any], payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    history = payload.get("conversation_history")
    if not isinstance(history, list):
        history = []
    start = turn.get("history_start")
    if start is None and history:
        # The first request can carry the whole resumed conversation. Establish
        # its current user boundary once, then retain it through tool retries.
        start = next((i for i in range(len(history) - 1, -1, -1)
                      if isinstance(history[i], dict) and history[i].get("role") == "user"), None)
        if start is not None:
            turn["history_start"] = start
    current = [item for item in history[start:] if isinstance(item, dict)] if start is not None else []
    if not current:
        text = turn.get("user_message", "")
        if not text and isinstance(payload.get("user_message"), str):
            text = payload["user_message"]
        current = [{"role": "user", "content": text}]
        response = payload.get("assistant_response")
        if response is not None:
            current.append({"role": "assistant", "content": response, "finish_reason": "stop"})
    elif current[0].get("role") != "user" and turn.get("user_message"):
        current.insert(0, {"role": "user", "content": turn["user_message"]})
    if len(current) > MAX_TURN_MESSAGES:
        current = [current[0]] + current[-(MAX_TURN_MESSAGES - 1):]
    return current


def _common_fields(
    turn: Dict[str, Any],
    session_state: Dict[str, Any],
    event_name: str,
    timestamp_ns: int,
    step_id: str,
    span_id: str,
) -> Dict[str, Any]:
    platform = turn.get("platform") or session_state.get("platform") or "cli"
    fields: Dict[str, Any] = {
        "time_unix_nano": str(timestamp_ns),
        "observed_time_unix_nano": str(timestamp_ns),
        "event.id": _new_event_id(),
        "event.name": event_name,
        "trace_id": turn["trace_id"],
        "span_id": span_id,
        "user.id": turn["user_id"],
        "host.name": _hostname(),
        "service.name": "hermes-agent",
        "agent.channel": str(platform),
        "gen_ai.session.id": turn["session_id"],
        "gen_ai.turn.id": _turn_id(turn),
        "gen_ai.step.id": step_id,
        "gen_ai.agent.type": AGENT_TYPE,
        "gen_ai.agent.id": turn["session_id"],
        "agent.hermes.collection": "realtime-v1",
    }
    if turn.get("native_run_observer") is True:
        fields["agent.hermes.native_run_observer"] = True
    fields.update(_process_identity())
    if turn.get("user_id_source") in ("invocation", "environment", "sender", "parent"):
        fields[INVOCATION_USER_ID_FIELD] = turn["user_id"]
    if turn.get("sender_id"):
        fields["agent.hermes.sender.id"] = turn["sender_id"]
    parent = turn.get("parent_context")
    if parent:
        fields.update({
            "parent_span_id": parent["parent_span_id"],
            "gen_ai.agent.scope": "subagent",
            "gen_ai.agent.parent.id": parent["parent_session_id"],
            "gen_ai.subagent.parent_tool_call.id": parent["tool_call_id"],
            "agent.pilot.parent.turn.id": parent["parent_turn_id"],
        })
    incoming = turn.get("audit_parent_context", {}).get("invocation_id")
    if incoming:
        fields["gen_ai.agent.parent.invocation.id"] = incoming
    worker_name = _worker_name()
    profile = turn.get("hermes_profile")
    if profile:
        fields["agent.hermes.profile"] = profile
        fields["gen_ai.agent.name"] = "hermes:" + profile
    if worker_name:
        fields["gen_ai.agent.name"] = worker_name
        fields["resourceAttributes"] = {
            "agentteams.worker.name": worker_name,
        }
    return fields


def _usage_fields(payload: Dict[str, Any]) -> Dict[str, int]:
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        return {}
    input_tokens = _numeric(usage.get("prompt_tokens"))
    if input_tokens is None:
        input_tokens = _numeric(usage.get("input_tokens"))
    output_tokens = _numeric(usage.get("output_tokens"))
    cache_read = _numeric(usage.get("cache_read_tokens"))
    cache_write = _numeric(usage.get("cache_write_tokens"))
    total_tokens = _numeric(usage.get("total_tokens"))
    if total_tokens is None and input_tokens is not None and output_tokens is not None:
        total_tokens = input_tokens + output_tokens
    fields: Dict[str, int] = {}
    mappings = (
        ("gen_ai.usage.input_tokens", input_tokens),
        ("gen_ai.usage.output_tokens", output_tokens),
        ("gen_ai.usage.cache_read.input_tokens", cache_read),
        ("gen_ai.usage.cache_creation.input_tokens", cache_write),
        ("gen_ai.usage.total_tokens", total_tokens),
    )
    for name, value in mappings:
        if value is not None:
            fields[name] = value
    return fields


def _tool_status(result: Any, explicit_status: Any = None) -> str:
    if isinstance(explicit_status, str):
        status = explicit_status.strip().lower()
        if status == "ok":
            return "success"
        if status in ("success", "error", "blocked", "cancelled"):
            return status
    decoded = _decode_json(result)
    if isinstance(decoded, dict) and decoded.get("error") not in (None, "", False):
        return "error"
    return "success"


def _match_api(
    turn: Dict[str, Any],
    task_id: Any,
    api_call_count: Any,
    require_open: bool,
    api_request_id: Any = None,
) -> Optional[Dict[str, Any]]:
    for api in reversed(turn["apis"]):
        if api_request_id and api.get("api_request_id") != api_request_id:
            continue
        if task_id and api.get("task_id") != task_id:
            continue
        if api_call_count is not None and api.get("api_call_count") != api_call_count:
            continue
        if require_open and api.get("post_ns") is not None:
            continue
        return api
    return None


def _api_ids(turn: Dict[str, Any], api: Dict[str, Any]) -> Any:
    if not api.get("span_id"):
        api["span_id"] = _new_span_id()
    if not api.get("step_id"):
        index = next(i for i, item in enumerate(turn["apis"]) if item is api)
        # A source turn ID may be reused in another session even when its
        # previous invocation is no longer resident. Scope response IDs to the
        # session independently of whether rotation was observed in this run.
        api["step_id"] = "%s:session:%s:s%s" % (_turn_id(turn), turn["session_hash"], index + 1)
    return api["step_id"], "%s:r" % api["step_id"]


def _record_key(record: Dict[str, Any]) -> Any:
    return record["event.name"], record.get("gen_ai.step.id"), record.get("gen_ai.tool.call.id")


def _append_record(turn: Dict[str, Any], record: Dict[str, Any]) -> None:
    emitted = turn.setdefault("emitted", set())
    event_ids = turn.setdefault("event_ids", {})
    key = _record_key(record)
    if key in emitted:
        return
    record["event.id"] = event_ids.setdefault(key, record["event.id"])
    _write_records([record])
    emitted.add(key)


def _write_new_records(turn: Dict[str, Any], records: List[Dict[str, Any]]) -> None:
    emitted = turn.setdefault("emitted", set())
    pending = turn.setdefault("pending_records", {})
    # Retry committed-to-release records before accepting more snapshots. A
    # persistently failing writer must not grow staging on every later hook.
    _drain_pending_records(turn)
    for record in records:
        key = _record_key(record)
        if key in emitted or key in pending:
            continue
        size = len(json.dumps(record, ensure_ascii=True, default=str).encode("utf-8"))
        pending[key] = (record, size)
        turn["pending_bytes"] = turn.get("pending_bytes", 0) + size
        if not turn.get("input_content_hash") and not turn.get("input_resolution_closed"):
            if len(pending) > MAX_PENDING_INPUT_RECORDS or turn["pending_bytes"] > MAX_PENDING_INPUT_BYTES:
                # Once local export starts, late input cannot change this trace.
                turn["input_resolution_closed"] = True
        _drain_pending_records(turn)


def _drain_pending_records(turn: Dict[str, Any]) -> None:
    pending = turn.get("pending_records", {})
    if not turn.get("input_content_hash") and not turn.get("input_resolution_closed"):
        return
    if pending and turn.get("input_content_hash") and not turn.get("input_resolution_closed"):
        request = next((r for r, _ in pending.values() if r["event.name"] == "llm.request"), None)
        if request is not None:
            _write_turn_input(turn, request)
    for key in list(pending):
        record, size = pending[key]
        _append_record(turn, record)
        pending.pop(key)
        turn["pending_bytes"] -= size


def _capture_turn_input(turn: Dict[str, Any], messages: List[Dict[str, Any]]) -> None:
    # Capture only this turn's first user message, before display truncation.
    # Keep a bounded display value and the existing correlation protocol hash;
    # gen_ai.input.messages_hash hashes a different (structured) representation.
    if turn.get("input_content_hash") or turn.get("input_resolution_closed"):
        return
    message = next((item for item in messages if item.get("role") == "user" and _include_message(item, turn)), {})
    content = message.get("content")
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        text = "".join(str(item.get("text", item.get("content", "")) or "")
                       for item in content if isinstance(item, dict)
                       and item.get("type") in ("text", "input_text", "output_text") and _include_message(item, turn))
    else:
        text = ""
    if text:
        turn["input_text"] = _truncate(text)
        turn["input_content_hash"] = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
        if not turn.get("user_message"):
            turn["user_message"] = turn["input_text"]
        # Later hooks may omit history; retain the newly observed input for them.
        turn["initial_messages"] = _bounded_value([message])


def _write_turn_input(turn: Dict[str, Any], request: Dict[str, Any]) -> None:
    # Wait until the first main or auxiliary request has bound a native id, then
    # append input before any LLM record can be collected on a different trace.
    # The input has no step id: it is once per turn and must not collide with
    # the step-scoped turn_end marker or repeat on retries/lifecycle flushes.
    if ("other", None, None) in turn.get("emitted", set()) or not turn.get("input_content_hash"):
        return
    if not turn.get("input_span_id"):
        turn["input_span_id"] = _new_span_id()
        turn["agent_span_id"] = _new_span_id()
    first_api_ns = turn.get("early_aux_start_ns") or int(turn["apis"][0]["pre_ns"])
    record = _common_fields(
        turn, {}, "other", first_api_ns, "", turn["input_span_id"]
    )
    record.pop("gen_ai.step.id", None)
    record.update({
        "agent.hermes.hook": "turn_start",
        "agent.hermes.agent_span_id": turn["agent_span_id"],
        "gen_ai.provider.name": request.get("gen_ai.provider.name", "unknown"),
        "agent.pilot.correlation.content_hash": turn["input_content_hash"],
        "gen_ai.input.messages_delta": [{"role": "user", "parts": [
            {"type": "text", "content": turn["input_text"] if turn["capture_content"] else ""}
        ]}],
    })
    # Reuse stable event ids and append acknowledgement. If this write fails,
    # leave the input retryable and do not let the request overtake it.
    _append_record(turn, record)


def _request_messages(turn: Dict[str, Any], api: Dict[str, Any], payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    native = payload.get("request_messages")
    # Native Chat messages are closest to the provider input. Other APIs can
    # expose Responses items or provider-specific tool blocks here; preserve
    # their normalized conversation history until those shapes are supported.
    native_chat = isinstance(native, list) and bool(native) and all(
        isinstance(message, dict) and message.get("role") in ("system", "developer", "user", "assistant", "tool")
        and (not isinstance(message.get("content"), list) or all(
            isinstance(block, dict) and block.get("type") in ("text", "input_text", "output_text")
            for block in message["content"]))
        for message in native)
    if native_chat:
        return [message for message in native if isinstance(message, dict)
                and message.get("role") not in ("system", "developer")]
    if isinstance(payload.get("conversation_history"), list) and payload["conversation_history"]:
        # This is LLM input, not the lifecycle/response window. Keep earlier
        # turns without letting their assistants consume current API results.
        return [message for message in payload["conversation_history"] if isinstance(message, dict)]
    # Older hooks omit request history. Retain only observed boundaries; never
    # invent response text. Tool hooks still supply their actual call/result.
    messages = list(turn.get("initial_messages") or [{"role": "user", "content": turn["user_message"]}])
    for previous in turn["apis"]:
        if previous is api:
            break
        assistant = (previous.get("post") or {}).get("assistant_message")
        tools = [(cid, tool) for cid, tool in turn["tools"].items()
                 if tool.get("api") is previous]
        if assistant:
            messages.append(assistant)
        elif tools:
            messages.append({"role": "assistant", "tool_calls": [
                {"id": cid, "type": "function", "function": {
                    "name": tool.get("tool_name"), "arguments": tool.get("args", {})}}
                for cid, tool in tools]})
        for cid, tool in tools:
            if tool.get("end_ns") is not None:
                messages.append({"role": "tool", "tool_call_id": cid,
                                 "content": tool.get("result", "")})
    return messages[-MAX_TURN_MESSAGES:]


def _emit_request(turn: Dict[str, Any], state: Dict[str, Any], api: Dict[str, Any], payload: Dict[str, Any]) -> None:
    step_id, response_id = _api_ids(turn, api)
    messages = _request_messages(turn, api, payload)
    capture = bool(turn["capture_content"])
    _capture_turn_input(turn, _current_turn_messages(turn, payload))
    index = next(i for i, item in enumerate(turn["apis"]) if item is api)
    delta_start = 0
    if index:
        positions = [i for i, item in enumerate(messages) if item.get("role") == "assistant"]
        if positions:
            delta_start = positions[-1]
    pre = api.get("pre") or {}
    inputs, truncated = _request_inputs(messages, turn)
    delta = inputs if delta_start == 0 else _request_inputs(messages[delta_start:], turn)[0]
    record = _common_fields(turn, state, "llm.request", api["pre_ns"], step_id, api["span_id"])
    record.update({
        "gen_ai.provider.name": _provider_name(pre.get("provider")),
        "gen_ai.request.id": api.get("api_request_id") or "%s:a%s" % (_turn_id(turn), index + 1),
        "gen_ai.response.id": response_id,
        "gen_ai.request.model": pre.get("model") or turn.get("model") or "unknown",
        "gen_ai.input.messages": inputs,
        "gen_ai.input.messages_delta": delta,
        "gen_ai.input.messages_hash": hashlib.sha256(
            json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest(),
        "agent.hermes.hook": "pre_api_request",
    })
    if truncated or pre.get("context_truncated"):
        record["agent.pilot.request_context.truncated"] = True
    for key in ("tool_definitions", "system_instructions"):
        if not capture:
            continue
        if pre.get(key):
            record["gen_ai.tool.definitions" if key == "tool_definitions" else "gen_ai.system_instructions"] = pre[key]
    _write_new_records(turn, [record])


def _build_records(
    turn: Dict[str, Any],
    session_state: Dict[str, Any],
    payload: Dict[str, Any],
    final: bool = False,
) -> List[Dict[str, Any]]:
    apis = [api for api in turn["apis"] if api.get("post_ns") is not None]
    if not apis:
        return []
    current_messages = _current_turn_messages(turn, payload)
    _capture_turn_input(turn, current_messages)
    assistant_positions = [
        index for index, message in enumerate(current_messages)
        if message.get("role") == "assistant"
    ]
    capture = bool(turn["capture_content"])
    turn_id = _turn_id(turn)
    records: List[Dict[str, Any]] = []
    tool_step: Dict[str, int] = {}

    previous_assistant_position: Optional[int] = None
    assistant_cursor = 0
    for index, api in enumerate(apis):
        step_number = index + 1
        step_id, response_id = _api_ids(turn, api)
        span_id = api["span_id"]
        post = api.get("post") or {}
        is_error = bool(post.get("error_type"))
        assistant_position: Optional[int] = None
        if not is_error and assistant_cursor < len(assistant_positions):
            assistant_position = assistant_positions[assistant_cursor]
            assistant_cursor += 1

        if is_error:
            input_end = (
                assistant_positions[assistant_cursor]
                if assistant_cursor < len(assistant_positions)
                else len(current_messages)
            )
            assistant_message = {
                "role": "assistant",
                "content": "",
                "finish_reason": post.get("finish_reason") or "error",
            }
            input_source = current_messages[:input_end]
            delta_start = 0 if previous_assistant_position is None else previous_assistant_position
            delta_source = current_messages[delta_start:input_end]
        elif assistant_position is None:
            assistant_message: Dict[str, Any] = {
                "role": "assistant",
                "content": payload.get("assistant_response", "") if index == len(apis) - 1 else "",
                "finish_reason": post.get("finish_reason") or "stop",
            }
            input_source = current_messages if index == 0 else []
            delta_source = input_source
        else:
            assistant_message = current_messages[assistant_position]
            input_source = current_messages[:assistant_position]
            delta_start = 0 if previous_assistant_position is None else previous_assistant_position
            delta_source = current_messages[delta_start:assistant_position]
            previous_assistant_position = assistant_position

        # Current Hermes exposes the normalized response at post_api_request.
        # Legacy hooks recover missing content at the final history boundary.
        known_assistant = post.get("assistant_message")
        if isinstance(known_assistant, dict):
            assistant_message = known_assistant

        for call in _tool_calls(assistant_message, capture):
            call_id = call.get("id")
            if call_id:
                tool_step[str(call_id)] = index

        pre = api.get("pre") or {}
        tool_definitions = pre.get("tool_definitions")
        system_instructions = pre.get("system_instructions")
        # System instructions are provider configuration, not turn messages.
        # Keep them in their dedicated field so they do not alter the existing
        # input, delta, or input-hash semantics.
        input_messages = _messages(input_source, turn)
        input_delta = _messages(delta_source, turn)
        output_message = _message(assistant_message, turn)
        provider = _provider_name(post.get("provider") or pre.get("provider"))
        request_model = str(pre.get("model") or post.get("model") or turn.get("model") or session_state.get("model") or "unknown")
        response_model = str(post.get("response_model") or post.get("model") or request_model)
        request_id = api.get("api_request_id") or "%s:a%s" % (
            turn_id, api.get("api_call_count") or step_number
        )

        request = _common_fields(
            turn, session_state, "llm.request", int(api["pre_ns"]), step_id, span_id
        )
        request.update({
            "gen_ai.provider.name": provider,
            "gen_ai.request.id": request_id,
            "gen_ai.response.id": response_id,
            "gen_ai.request.model": request_model,
            "gen_ai.input.messages": input_messages,
            "gen_ai.input.messages_delta": input_delta,
            "gen_ai.input.messages_hash": hashlib.sha256(
                json.dumps(input_messages, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest(),
        })
        if capture and isinstance(tool_definitions, list) and tool_definitions:
            request["gen_ai.tool.definitions"] = tool_definitions
        if capture and isinstance(system_instructions, list) and system_instructions:
            request["gen_ai.system_instructions"] = system_instructions
        records.append(request)

        finish_reason = str(post.get("finish_reason") or assistant_message.get("finish_reason") or "stop")
        if output_message is None:
            output_message = {"role": "assistant", "parts": [{"type": "text", "content": ""}]}
        output_message["finish_reason"] = finish_reason
        response = _common_fields(
            turn, session_state, "llm.response", int(api["post_ns"]), step_id, span_id
        )
        response.update({
            "gen_ai.provider.name": provider,
            "gen_ai.request.id": request_id,
            "gen_ai.response.id": response_id,
            "gen_ai.request.model": request_model,
            "gen_ai.response.model": response_model,
            "gen_ai.response.finish_reasons": [finish_reason],
            "gen_ai.output.messages": [output_message],
        })
        error_type = post.get("error_type")
        if error_type:
            response["error.type"] = str(error_type)
            response["error.message"] = (
                str(post.get("error_message") or "provider request failed")
                if capture
                else "provider request failed"
            )
            status_code = _numeric(post.get("status_code"))
            if status_code is not None:
                response["http.status_code"] = status_code
        response.update(_usage_fields(post))
        first_ns = api.get("first_token_ns")
        started_ns = api.get("started_perf_ns")
        if isinstance(first_ns, int) and isinstance(started_ns, int) and first_ns > started_ns:
            response["gen_ai.response.time_to_first_token"] = first_ns - started_ns
        if final or is_error or known_assistant is not None or assistant_position is not None:
            records.append(response)

    for call_id, tool in turn["tools"].items():
        api_index = tool_step.get(call_id)
        if api_index is None:
            api_index = 0
            for index, api in enumerate(apis):
                if int(api["post_ns"]) <= int(tool["start_ns"]):
                    api_index = index
        api_index = min(api_index, len(apis) - 1)
        owner_api = tool.get("api") or apis[api_index]
        tool["api"] = owner_api
        step_id, _ = _api_ids(turn, owner_api)
        span_id = tool.get("span_id") or _new_span_id()
        tool["span_id"] = span_id
        tool_name = str(tool.get("tool_name") or "unknown")
        call = _common_fields(
            turn, session_state, "tool.call", int(tool["start_ns"]), step_id, span_id
        )
        call.update({
            "gen_ai.provider.name": _provider_name(
                (apis[api_index].get("post") or {}).get("provider")
                or (apis[api_index].get("pre") or {}).get("provider")
            ),
            "gen_ai.tool.name": tool_name,
            "gen_ai.tool.call.id": call_id,
            "gen_ai.tool.call.exec.id": call_id,
        })
        if capture and "args" in tool:
            call["gen_ai.tool.call.arguments"] = tool["args"]
        call.update(tool.get("skill_attributes") or {})
        records.append(call)

        if tool.get("end_ns") is None:
            continue

        duration_ms = _numeric(tool.get("duration_ms"))
        if duration_ms is None:
            duration_ns = max(0, int(tool["end_ns"]) - int(tool["start_ns"]))
            duration_ms = 0 if duration_ns == 0 else max(1, round(duration_ns / 1_000_000))
        result = _common_fields(
            turn, session_state, "tool.result", int(tool["end_ns"]), step_id, span_id
        )
        result.update({
            "gen_ai.provider.name": call["gen_ai.provider.name"],
            "gen_ai.tool.name": tool_name,
            "gen_ai.tool.call.id": call_id,
            "gen_ai.tool.call.exec.id": call_id,
            "gen_ai.tool.call.duration": duration_ms,
            "tool.result.status": tool.get("status") or "success",
        })
        if capture and "result" in tool:
            result["gen_ai.tool.call.result"] = tool["result"]
        result.update(tool.get("skill_attributes") or {})
        records.append(result)

    priority = {"llm.request": 0, "llm.response": 1, "tool.call": 2, "tool.result": 3}
    records.sort(key=lambda item: (int(item["time_unix_nano"]), priority[item["event.name"]]))
    previous = 0
    for record in records:
        timestamp = int(record["time_unix_nano"])
        if timestamp <= previous:
            timestamp = previous + 1
            record["time_unix_nano"] = str(timestamp)
            record["observed_time_unix_nano"] = str(timestamp)
        previous = timestamp
    return records


def _write_records(records: List[Dict[str, Any]]) -> None:
    if not records and not _AUX_DEFERRED:
        return
    directory = _data_dir() / "logs" / "hermes-agent"
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    shared = False
    try:
        if str(os.environ.get('LOONGSUITE_PILOT_ROOT_TRIGGER', '')).strip().lower() in ('1', 'true', 'yes', 'on'):
            info = directory.lstat()
            shared = info.st_uid == 0 and (info.st_mode & 0o7777) == 0o1777
        if not shared:
            os.chmod(directory, 0o700)
    except OSError:
        pass
    path = directory / ("hermes-agent-%s.jsonl" % _PROCESS_FILE_TOKEN)
    # Staged records may have been created before fork. Their source identity
    # must describe the process that actually appends them to this file.
    identity = _process_identity().get("agent.hermes.process")
    for record in records:
        if identity:
            record["agent.hermes.process"] = identity
        else:
            record.pop("agent.hermes.process", None)
    payload = "".join(
        json.dumps(record, ensure_ascii=True, separators=(",", ":"), default=str) + "\n"
        for record in records
    ).encode("utf-8")
    # Keep source filenames/inodes stable for the collector's byte checkpoints.
    with _RAW_WRITE_LOCK:
        # SQLite's OS lock is shared with the collector and released on crash.
        # Never unlink this gate or use os.kill(pid, 0) on Windows.
        import sqlite3
        gate = sqlite3.connect(str(directory / ".raw-source-gate.sqlite"), timeout=0.025)
        try:
            gate.execute("BEGIN IMMEDIATE")
        except Exception as error:
            gate.close()
            # Only retry gate contention, never an uncertain partial append.
            # Reuse the exact encoded IDs on the next successful append. This
            # orders deferred responses before any turn_end counting them,
            # without another lock wait on the Hermes callback path.
            if (records and records[-1].get("agent.hermes.hook") == "post_auxiliary_call"
                    and isinstance(error, sqlite3.OperationalError)
                    and ("locked" in str(error).lower() or "busy" in str(error).lower())
                    and len(_AUX_DEFERRED) < _MAX_DEFERRED_AUX_CALLS
                    and len(payload) + sum(map(len, _AUX_DEFERRED)) <= _MAX_DEFERRED_AUX_BYTES):
                _AUX_DEFERRED.append(payload)
                return
            raise
        try:
            if _AUX_DEFERRED:
                payload = b"".join((*_AUX_DEFERRED, payload))
            pointer = Path(str(path) + ".active")
            target = path
            if pointer.exists():
                name = pointer.read_text()
                if Path(name).name != name or not name.startswith(path.stem + ".segment-"):
                    raise OSError("invalid Hermes raw JSONL pointer")
                target = directory / name
            if target.exists() and target.stat().st_size and target.stat().st_size + len(payload) > RAW_SEGMENT_BYTES:
                sequence = int(target.stem.split(".segment-")[1].split("-")[0]) + 1 if ".segment-" in target.stem else 1
                target = directory / ("%s.segment-%012d-%s.jsonl" % (path.stem, sequence, uuid.uuid4().hex))
                descriptor = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.close(descriptor)
                temporary = Path(str(pointer) + "." + uuid.uuid4().hex + ".tmp")
                try:
                    temporary.write_text(target.name)
                    os.replace(str(temporary), str(pointer))
                finally:
                    temporary.unlink(missing_ok=True)
            flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND
            if shared:
                flags |= getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            descriptor = os.open(str(target), flags, 0o600)
            try:
                if shared:
                    info = os.fstat(descriptor)
                    if not stat.S_ISREG(info.st_mode) or (hasattr(os, 'getuid') and info.st_uid != os.getuid()):
                        raise OSError('Pilot event file is not a private regular file')
                if os.name != 'nt':
                    os.fchmod(descriptor, 0o600)
                offset = 0
                while offset < len(payload):
                    written = os.write(descriptor, payload[offset:])
                    if written <= 0:
                        raise OSError("failed to append Hermes event records")
                    offset += written
                if _AUX_DEFERRED:
                    _AUX_DEFERRED.clear()
            finally:
                os.close(descriptor)
        finally:
            try:
                gate.rollback()
            finally:
                gate.close()


def _purge_old_logs() -> None:
    # Collector retention owns raw files: age alone cannot prove consumption.
    pass


def _handle_on_session_start(now_ns: int, payload: Dict[str, Any]) -> None:
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    state["model"] = payload.get("model") or state.get("model")
    state["platform"] = payload.get("platform") or state.get("platform")


def _handle_pre_llm_call(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    history = payload.get("conversation_history")
    state["model"] = payload.get("model") or state.get("model")
    state["platform"] = payload.get("platform") or state.get("platform")
    turn = _new_turn(
        session_id,
        payload.get("user_message", ""),
        payload.get("sender_id", ""),
        payload.get("turn_id", ""),
    )
    turn["native_start_ns"] = now_ns
    if isinstance(history, list) and history:
        # pre_llm_call observes the new turn boundary. A preceding assistant is
        # already history; an empty snapshot leaves the boundary unknown.
        last = history[-1]
        turn["history_start"] = len(history) - 1 if isinstance(last, dict) and last.get("role") == "user" else len(history)
    messages = _current_turn_messages(turn, payload)
    _capture_turn_input(turn, messages)
    turn["initial_messages"] = _bounded_value(messages)
    _remember_turn(state, turn, payload)
    # Older paths retain the notification object. Current CLI/loop converts it
    # to plain text; its exact staged-row identity travels in the native scope.
    # Ordinary user strings and completed-but-unconsumed notifications do not
    # establish a result or an invocation association.
    delivery = getattr(payload.get("user_message"), "_pilot_delegation_event", None)
    scope = _NATIVE_RUN_SCOPE.get()
    session_ids = {session_id}
    if scope:
        with scope["lock"]:
            if not scope["closed"]:
                same_agent = session_id == getattr(scope["agent"], "session_id", None)
                if delivery is None and (session_id in scope["sessions"] or same_agent):
                    delivery = scope.get("delivery")
                if same_agent:
                    session_ids.update(scope["sessions"])
    deliveries = _gateway_deliveries(session_ids)
    if isinstance(delivery, dict) and delivery.get("parent_session_id") in session_ids:
        deliveries.append(({delivery["parent_session_id"]}, delivery))
    _audit_deliveries(turn, state, deliveries, now_ns)
    _bind_native_run(state, turn)


def _aux_parent(turn: Dict[str, Any], span_id: str) -> tuple:
    # Only descendants of this AGENT count towards its usage. An in-flight
    # request may keep five counters alive, never the turn or its messages.
    usage = None if span_id == turn["input_span_id"] else turn.setdefault("aux_agent_usage", {})
    policy = {k: turn[k] for k in ("capture_content", "capture_system_instructions", "capture_tool_definitions")}
    return (turn["trace_id"], span_id, turn["user_id"], turn["user_id_source"],
            turn.get("sender_id"), policy, usage)


def _resolve_aux_parent(payload: Dict[str, Any], start_ns: int) -> Optional[tuple]:
    session_id, turn_id = payload.get("session_id"), payload.get("turn_id")
    if not session_id or not turn_id:
        return None
    # Never use the main hook's task/thread fallback. A rotated session can
    # keep its turn id, and parallel invocations can share a session.
    state = _SESSIONS.get(session_id)
    matches = [t for t in state["turns"].values() if t["observer_turn_id"] == turn_id] if state else []
    if not matches:
        cached = _AUX_PARENTS.get((session_id, turn_id))
        return cached[1] if cached and time.monotonic() - cached[0] < _AUX_PARENT_TTL_SECONDS else None
    if len(matches) != 1 or matches[0].get("parent_context"):
        return None
    turn = matches[0]
    task = payload["aux_task"]
    if (not turn["apis"] and turn.get("input_content_hash")
            and ("other", None, None) not in turn.get("emitted", ())):
        # MoA advisors can run in parallel before the first main provider
        # request. Publish the actual native input first for upstream linking.
        turn.setdefault("early_aux_start_ns", min(start_ns, turn.get("native_start_ns", start_ns)))
        _write_turn_input(turn, {"gen_ai.provider.name": _provider_name(payload.get("provider"))})
    if ("other", None, None) not in turn.get("emitted", ()):
        return None
    if task == "compression":
        return _aux_parent(turn, turn["agent_span_id"])
    names = _AUX_TOOL_NAMES.get(task)
    if names:
        # Only inspect in-flight tools. Do not guess between two parallel
        # image analyses when the host omits the tool call id.
        current = [turn["tools"][cid] for cid in turn.get("aux_tools", ())
                   if turn["tools"][cid]["tool_name"] in names and
                   (not payload.get("tool_call_id") or payload["tool_call_id"] == cid)]
        if len(current) == 1:
            return _aux_parent(turn, current[0]["span_id"])
    return _aux_parent(turn, turn["input_span_id"])


def _aux_time_ns(value: Any) -> Optional[int]:
    # Hermes started_at / ended_at are epoch seconds, not milliseconds.
    if type(value) in (int, float) and 0 < value < 10_000_000_000:
        return int(value * 1_000_000_000)
    return None


def _aux_attempt_key(payload: Dict[str, Any]) -> Optional[tuple]:
    # Hermes shares api_request_id across provider retries and fallbacks.
    request = payload.get("api_request_id")
    retry = payload.get("retry_count", 0)
    if not isinstance(request, str) or not request or len(request) > 512:
        return None
    if type(retry) is not int or retry < 0:
        return None
    for field in ("session_id", "turn_id"):
        value = payload.get(field)
        if value is not None and (not isinstance(value, str) or len(value) > 2048):
            return None
    return request, retry, payload.get("session_id"), payload.get("turn_id")


def _aux_request(key: tuple, payload: Dict[str, Any], start_ns: int) -> Optional[tuple]:
    request_id, retry, session_id, turn_id = key
    task = payload.get("aux_task")
    model = payload.get("model")
    if not isinstance(task, str) or not task or not isinstance(model, str) or not model or len(model) > 2048:
        return None
    parent = _resolve_aux_parent(payload, start_ns)
    attempt = "hermes:aux:%s:%d" % (request_id, retry)
    if parent:
        trace_id, parent_span_id, user_id, source, sender, policy, agent_usage = parent
    else:
        # Without exact parent evidence, never adopt the latest turn, a
        # thread-local LLM, or a different user's last session identity.
        trace_id, parent_span_id, sender = _new_trace_id(), None, None
        agent_usage = None
        config = _config()
        policy = _capture_policy(config)
        identity = _resolve_user_identity(None, config)
        user_id, source = identity["user_id"], identity["source"]
        turn_id = attempt
    turn = dict(session_id=session_id or attempt, observer_turn_id=turn_id,
                trace_id=trace_id, user_id=user_id, user_id_source=source, sender_id=sender,
                platform=payload.get("platform"), hermes_profile=_REGISTERED_PROFILE)
    fields = _common_fields(turn, {}, "llm.request", start_ns, attempt, _new_span_id())
    fields.update({
        "agent.hermes.hook": "pre_auxiliary_call",
        "hermes.auxiliary_task": _truncate(task, 128),
        "hermes.retry_count": retry,
        "gen_ai.request.id": request_id,
        "gen_ai.response.id": attempt + ":r",
        "gen_ai.provider.name": _provider_name(payload.get("provider")),
        "gen_ai.request.model": model,
    })
    if parent_span_id:
        fields["parent_span_id"] = parent_span_id
    else:
        fields["gen_ai.turn.start"] = True
    if isinstance(payload.get("streaming"), bool):
        fields["hermes.streaming"] = payload["streaming"]
    return fields, policy, agent_usage


def _remember_aux_done(key: tuple) -> None:
    _AUX_FINISHED[key] = None
    if len(_AUX_FINISHED) > MAX_ACTIVE_TURNS * 2:
        _AUX_FINISHED.pop(next(iter(_AUX_FINISHED)))


def _handle_pre_auxiliary_call(now_ns: int, payload: Dict[str, Any]) -> None:
    key = _aux_attempt_key(payload)
    if not key or key in _AUX_ATTEMPTS or key in _AUX_FINISHED:
        return
    # Do not strand an already published request. An excess attempt can
    # use the same post-only path as a skipped native start callback.
    if len(_AUX_ATTEMPTS) >= MAX_ACTIVE_TURNS:
        return
    request = _aux_request(key, payload, _aux_time_ns(payload.get("started_at")) or now_ns)
    if not request:
        return
    fields, policy, agent_usage = request
    # Retain metadata only. A failed capture or append can still be
    # completed at post time, without retaining a potentially large prompt.
    _AUX_ATTEMPTS[key] = (fields, policy, agent_usage, False)
    record = dict(fields)
    if policy["capture_content"]:
        messages = payload.get("request_messages")
        messages = messages if isinstance(messages, list) else []
        inputs, truncated = _request_inputs(
            [m for m in messages[-MAX_REQUEST_MESSAGES:]
             if isinstance(m, dict) and m.get("role") not in ("system", "developer")], policy)
        record["gen_ai.input.messages"] = record["gen_ai.input.messages_delta"] = inputs
        record["gen_ai.input.messages_hash"] = hashlib.sha256(
            json.dumps(inputs, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        if policy["capture_system_instructions"]:
            instructions = _system_instructions({"body": {"messages": messages, "system": payload.get("system_prompt")}})
            if instructions:
                record["gen_ai.system_instructions"] = instructions
        if truncated or len(messages) > MAX_REQUEST_MESSAGES:
            record["agent.pilot.request_context.truncated"] = True
    _write_records([record])
    _AUX_ATTEMPTS[key] = (fields, policy, agent_usage, True)


def _handle_post_auxiliary_call(now_ns: int, payload: Dict[str, Any]) -> None:
    key = _aux_attempt_key(payload)
    if not key or key in _AUX_FINISHED:
        return
    end_ns = _aux_time_ns(payload.get("ended_at"))
    pending = _AUX_ATTEMPTS.get(key)
    if pending:
        fields, policy, agent_usage, written = pending
    else:
        # Hermes suppresses concurrent callbacks sharing a turn id. A post
        # carries native start/end and request identity, but no input body.
        start_ns = _aux_time_ns(payload.get("started_at"))
        if not start_ns or not end_ns or start_ns >= end_ns:
            return
        request = _aux_request(key, payload, start_ns)
        if not request:
            return
        fields, policy, agent_usage = request
        fields["agent.hermes.hook"] = "post_auxiliary_call"
        fields["observed_time_unix_nano"] = str(now_ns)
        written = False
    if not written:
        fields["hermes.auxiliary_recovered"] = True
        fields["agent.pilot.request_context.truncated"] = True
    record = dict(fields)
    if record.pop("gen_ai.turn.start", False):
        record["gen_ai.turn.end"] = True
    record.update({
        "event.id": _new_event_id(),
        "event.name": "llm.response",
        "agent.hermes.hook": "post_auxiliary_call",
        "time_unix_nano": str(end_ns or now_ns),
        "observed_time_unix_nano": str(now_ns),
    })
    usage = _usage_fields(payload)
    # Match the LLM converter per attempt before summing heterogeneous
    # providers. A stream handle with no token counts stays unmetered.
    if usage.get("gen_ai.usage.total_tokens", 0) <= 0:
        counts = [usage[k] for k in ("gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens") if k in usage]
        if counts:
            usage["gen_ai.usage.total_tokens"] = sum(counts)
        else:
            usage.pop("gen_ai.usage.total_tokens", None)
    record.update(usage)
    if payload.get("response_model"):
        record["gen_ai.response.model"] = payload["response_model"]
    finish = payload.get("finish_reason")
    if payload.get("error_type") or payload.get("error"):
        record["error.type"] = str(payload.get("error_type") or "provider_error")
        record["error.message"] = "Auxiliary model request failed"
        finish = "error"
    if finish:
        record["gen_ai.response.finish_reasons"] = [finish]
    response = payload.get("response")
    if policy["capture_content"] and isinstance(response, dict) and isinstance(response.get("assistant_message"), dict):
        message = _message(response["assistant_message"], policy)
        if message:
            if finish:
                message["finish_reason"] = finish
            record["gen_ai.output.messages"] = [message]
    # One append and one source gate even for a recovered pair.
    _write_records([record] if written else [fields, record])
    if agent_usage is not None:
        for name, count in usage.items():
            agent_usage[name] = agent_usage.get(name, 0) + count
    _AUX_ATTEMPTS.pop(key, None)
    _remember_aux_done(key)


def _handle_pre_api_request(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    observer_turn_id = payload.get("turn_id")
    if turn is None:
        user_message = payload.get("user_message", "")
        turn = _new_turn(session_id, user_message,
                         payload.get("sender_id", ""), observer_turn_id)
    elif isinstance(observer_turn_id, str) and observer_turn_id:
        turn["observer_turn_id"] = observer_turn_id
    if not turn.get("user_message") and isinstance(payload.get("user_message"), str):
        turn["user_message"] = payload["user_message"]
        _capture_turn_input(turn, [{"role": "user", "content": payload["user_message"]}])
    _remember_turn(state, turn, payload)
    _bind_native_run(state, turn)
    task_id = payload.get("task_id")
    state["model"] = payload.get("model") or state.get("model")
    state["platform"] = payload.get("platform") or state.get("platform")
    metadata = _take_request_metadata(payload)
    request = payload.get("request")
    api = {
        "session_id": session_id,
        "task_id": task_id,
        "api_request_id": payload.get("api_request_id"),
        "api_call_count": payload.get("api_call_count"),
        "pre_ns": now_ns,
        "post_ns": None,
        "pre": {
            "provider": payload.get("provider"),
            "model": payload.get("model"),
            "tool_definitions": (
                metadata.get("tool_definitions") or _tool_definitions(request)
                if turn["capture_tool_definitions"]
                else []
            ),
            "system_instructions": (
                metadata.get("system_instructions") or _system_instructions({"body": {
                    "messages": payload.get("request_messages"),
                    "system": payload.get("system_prompt"),
                }}) or _system_instructions(request)
                if turn["capture_system_instructions"]
                else []
            ),
            "context_truncated": bool(metadata.get("truncated") or
                                      (isinstance(request, dict) and request.get("_truncated") and not metadata)),
        },
        "post": {},
    }
    turn["apis"].append(api)
    _emit_request(turn, state, api, payload)
    try:
        api["started_perf_ns"] = time.perf_counter_ns()
        _install_first_delta_observer()
        _TTFT_API.set((api, _REGISTERED_HERMES_HOME))
    except Exception:
        pass


def _handle_post_api_request(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    if turn is None:
        return
    api = _match_api(
        turn,
        payload.get("task_id"),
        payload.get("api_call_count"),
        True,
        payload.get("api_request_id"),
    )
    if api is None:
        duration = payload.get("api_duration")
        duration_ns = int(float(duration) * 1_000_000_000) if isinstance(duration, (int, float)) else 1
        api = {
            "task_id": payload.get("task_id"),
            "api_request_id": payload.get("api_request_id"),
            "api_call_count": payload.get("api_call_count"),
            "pre_ns": max(1, now_ns - max(1, duration_ns)),
            "post_ns": None,
            "pre": {},
            "post": {},
        }
        turn["apis"].append(api)
    elif not api.get("api_request_id") and payload.get("api_request_id"):
        api["api_request_id"] = payload.get("api_request_id")
    with _OBSERVERS["ttft_lock"]:
        api["post_ns"] = now_ns
    api["post"] = {
        "provider": payload.get("provider"),
        "model": payload.get("model"),
        "response_model": payload.get("response_model"),
        "finish_reason": payload.get("finish_reason"),
        "usage": _bounded_value(payload.get("usage")),
    }
    response = payload.get("response")
    if isinstance(response, dict) and isinstance(response.get("assistant_message"), dict):
        api["post"]["assistant_message"] = _bounded_value(response["assistant_message"])
    _write_new_records(turn, _build_records(turn, state, payload))


def _handle_api_request_error(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    if turn is None:
        return
    api = _match_api(
        turn,
        payload.get("task_id"),
        payload.get("api_call_count"),
        True,
        payload.get("api_request_id"),
    )
    if api is None:
        duration = payload.get("api_duration")
        duration_ns = int(float(duration) * 1_000_000_000) if isinstance(duration, (int, float)) else 1
        api = {
            "task_id": payload.get("task_id"),
            "api_request_id": payload.get("api_request_id"),
            "api_call_count": payload.get("api_call_count"),
            "pre_ns": max(1, now_ns - max(1, duration_ns)),
            "post_ns": None,
            "pre": {},
            "post": {},
        }
        turn["apis"].append(api)
    elif not api.get("api_request_id") and payload.get("api_request_id"):
        api["api_request_id"] = payload.get("api_request_id")

    error = payload.get("error")
    if not isinstance(error, dict):
        error = {}
    error_type = error.get("type") or payload.get("reason") or "_OTHER"
    error_message = error.get("message") or payload.get("reason") or "provider request failed"
    with _OBSERVERS["ttft_lock"]:
        api["post_ns"] = now_ns
    api["post"] = {
        "provider": payload.get("provider"),
        "model": payload.get("model"),
        "response_model": payload.get("response_model"),
        "finish_reason": "error",
        "error_type": _truncate(str(error_type)),
        "error_message": _truncate(str(error_message)),
        "status_code": payload.get("status_code"),
        "retryable": payload.get("retryable"),
        "retry_count": payload.get("retry_count"),
    }
    _write_new_records(turn, _build_records(turn, state, payload))


def _handle_pre_tool_call(now_ns: int, payload: Dict[str, Any]) -> None:
    session_id = payload.get("session_id")
    call_id = payload.get("tool_call_id")
    if not isinstance(session_id, str) or not session_id or not isinstance(call_id, str) or not call_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    if turn is None:
        return
    task_id = payload.get("task_id")
    if turn.get("task_id") and task_id and turn["task_id"] != task_id:
        return
    observer_turn_id = payload.get("turn_id")
    if turn.get("observer_turn_id") and observer_turn_id and turn["observer_turn_id"] != observer_turn_id:
        return
    if call_id not in turn["tools"]:
        tool: Dict[str, Any] = {
            "tool_name": payload.get("tool_name"),
            "span_id": _new_span_id(),
            "start_ns": now_ns,
            "end_ns": None,
            "api": turn["apis"][-1] if turn["apis"] else None,
            "skill_attributes": _skill_attributes(
                payload.get("tool_name"), payload.get("args")
            ),
        }
        if turn["capture_content"]:
            tool["args"] = _bounded_value(payload.get("args"))
        turn["tools"][call_id] = tool
        _write_new_records(turn, _build_records(turn, state, payload))
        if tool["tool_name"] in _AUX_TOOLS:
            turn.setdefault("aux_tools", set()).add(call_id)
    if payload.get("tool_name") == "delegate_task":
        _ACTIVE_DELEGATION.set((session_id, _turn_id(turn), call_id))
        args = payload.get("args")
        if isinstance(args, dict) and args.get("action", "spawn") in (None, "", "spawn"):
            tasks = args.get("tasks") if isinstance(args.get("tasks"), list) else [args] if args.get("goal") else []
            for index, task in enumerate(tasks[:MAX_COLLECTION_ITEMS]):
                if isinstance(task, dict) and isinstance(task.get("goal"), str) and task["goal"]:
                    if isinstance(args.get("tasks"), list):
                        contexts = [args.get("context"), task.get("context")]
                        task = dict(task, context="\n\n".join(c for c in contexts if isinstance(c, str) and c))
                    _delegation_work(turn, state, call_id, turn["tools"][call_id], index, task, now_ns)


def _handle_post_tool_call(now_ns: int, payload: Dict[str, Any]) -> None:
    session_id = payload.get("session_id")
    call_id = payload.get("tool_call_id")
    if not isinstance(session_id, str) or not session_id or not isinstance(call_id, str) or not call_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    if turn is None:
        return
    task_id = payload.get("task_id")
    if turn.get("task_id") and task_id and turn["task_id"] != task_id:
        return
    observer_turn_id = payload.get("turn_id")
    if turn.get("observer_turn_id") and observer_turn_id and turn["observer_turn_id"] != observer_turn_id:
        return
    tool = turn["tools"].get(call_id)
    if turn.get("aux_tools"):
        turn["aux_tools"].discard(call_id)
    if tool is None:
        tool = {
            "tool_name": payload.get("tool_name"),
            "start_ns": max(1, now_ns - 1),
            "end_ns": None,
        }
        turn["tools"][call_id] = tool
    tool["tool_name"] = payload.get("tool_name") or tool.get("tool_name")
    tool["end_ns"] = now_ns
    tool["status"] = _tool_status(payload.get("result"), payload.get("status"))
    duration_ms = _numeric(payload.get("duration_ms"))
    if duration_ms is not None:
        tool["duration_ms"] = duration_ms
    if turn["capture_content"]:
        if "args" not in tool:
            tool["args"] = _bounded_value(payload.get("args"))
        tool["result"] = _bounded_value(_decode_json(payload.get("result")))
    tool["skill_attributes"] = _skill_attributes(
        tool.get("tool_name"), payload.get("args"), payload.get("result")
    ) or tool.get("skill_attributes", {})
    works = tool.get("delegations", {})
    result = _decode_json(payload.get("result"))
    if works and isinstance(result, dict):
        # Only actual per-task results are delivered outcomes. A background
        # dispatch handle supplies correlation, not a successful result.
        _audit_results(turn, state, works, result.get("results", result.get("inline_results")), now_ns)
        units = result.get("units")
        if not isinstance(units, list) and result.get("delegation_id"):
            units = [{"delegation_id": result["delegation_id"], "task_indexes": list(works)}]
        for unit in (units or [])[:MAX_COLLECTION_ITEMS]:
            if not isinstance(unit, dict) or not isinstance(unit.get("delegation_id"), str):
                continue
            for index in unit.get("task_indexes", [])[:MAX_COLLECTION_ITEMS]:
                if index in works:
                    works[index]["native_delegation_id"] = unit["delegation_id"]
                    _save_identity(_work_path(works[index]), works[index])
        if result.get("error") and not result.get("results") and not result.get("delegation_id"):
            for work in works.values():
                _agent_audit(turn, state, work, "result", now_ns, result.get("error"), "agent_dispatch_error")
    _write_new_records(turn, _build_records(turn, state, payload))


def _handle_post_llm_call(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _session(session_id)
    turn = _find_turn(state, payload)
    if turn is None:
        return
    state["model"] = payload.get("model") or state.get("model")
    state["platform"] = payload.get("platform") or state.get("platform")
    _flush_turn(state, turn, payload)


def _handle_on_session_end(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return
    state = _SESSIONS.get(session_id)
    if state is None:
        return
    # Finish hooks must not adopt another invocation via _find_turn's legacy
    # same-thread fallback, including after the original turn was flushed.
    identifiers = {
        key: payload[key]
        for key in ("turn_id", "task_id")
        if isinstance(payload.get(key), str) and payload[key]
    }
    if identifiers:
        matches = [
            turn for turn in state["turns"].values()
            if all(turn["observer_turn_id" if key == "turn_id" else key] == value
                   for key, value in identifiers.items())
        ]
        turn = matches[0] if len(matches) == 1 else None
    elif state["turn_count"] == 1:
        # Preserve the original single-turn error fallback without treating a
        # surviving background turn as evidence of ownership.
        turn = _find_turn(state, payload)
    else:
        turn = None
    if turn is None or not any(api.get("post_ns") is not None for api in turn["apis"]):
        return
    _flush_turn(state, turn, payload)


def _handle_on_session_finalize(now_ns: int, payload: Dict[str, Any]) -> None:
    _TTFT_API.set(None)
    session_id = payload.get("session_id")
    if isinstance(session_id, str) and session_id:
        state = _SESSIONS.get(session_id)
        if state is not None:
            # A foreground finalize can precede background post_tool/post_llm.
            # Keep its history-bearing completion path; abandoned turns remain
            # bounded by MAX_ACTIVE_TURNS and MAX_SESSIONS.
            state["finalize_requested"] = True
            if not state["turns"]:
                _SESSIONS.pop(session_id, None)


_HANDLERS: Dict[str, Callable[[int, Dict[str, Any]], None]] = {
    "on_session_start": _handle_on_session_start,
    "pre_llm_call": _handle_pre_llm_call,
    "pre_api_request": _handle_pre_api_request,
    "post_api_request": _handle_post_api_request,
    "pre_auxiliary_call": _handle_pre_auxiliary_call,
    "post_auxiliary_call": _handle_post_auxiliary_call,
    "api_request_error": _handle_api_request_error,
    "pre_tool_call": _handle_pre_tool_call,
    "post_tool_call": _handle_post_tool_call,
    "post_llm_call": _handle_post_llm_call,
    "on_session_end": _handle_on_session_end,
    "on_session_finalize": _handle_on_session_finalize,
}


def _safe_callback(hook_name: str) -> Callable[..., None]:
    def callback(**kwargs: Any) -> None:
        try:
            if hook_name == "pre_llm_call":
                _retry_run_completion_observer()
                # Discovery may run from cli_agent_setup_mixin's run_agent
                # import, before CLIChatTurnMixin itself has been defined.
                # Retry once the first native turn reaches lifecycle hooks.
                if not _CLI_DELIVERY_READY:
                    _install_cli_delivery_context()
                if not _GATEWAY_DELIVERY_READY:
                    _install_gateway_delivery_context()
                _install_request_metadata_observer()
            with _STATE_LOCK:
                _HANDLERS[hook_name](time.time_ns(), kwargs)
        except Exception as error:
            # Observability must never affect the Hermes conversation.
            _report_internal_error(hook_name, error)
            return None

    return callback


def register(ctx: Any) -> None:
    """Register synchronous Hermes lifecycle callbacks."""
    global _REGISTERED_PROFILE, _REGISTERED_HERMES_HOME
    try:
        _REGISTERED_HERMES_HOME = _installed_hermes_home()
        _REGISTERED_PROFILE = _detect_registered_profile(_REGISTERED_HERMES_HOME)
        key = _profile_observer_key()
        with _OBSERVERS["install_lock"]:
            _OBSERVERS["ttft_resolvers"][key] = _stream_api_for_agent
            _OBSERVERS["delegate_owners"][key] = _DELEGATE_OWNER
    except Exception as error:
        _report_internal_error("profile identity", error)
    _install_delegate_context()
    _install_notification_context()
    _install_cli_delivery_context()
    _install_gateway_delivery_context()
    _try_install_run_completion_observer()
    try:
        _install_request_metadata_observer()
    except Exception as error:
        _report_internal_error("request metadata observer", error)
    _purge_old_logs()
    for hook_name in HOOKS:
        try:
            ctx.register_hook(hook_name, _safe_callback(hook_name))
        except Exception:
            continue


@atexit.register
def _flush_at_exit() -> None:
    """Best effort for abandoned turns once normal completion is no longer possible."""
    with _STATE_LOCK:
        for state in list(_SESSIONS.values()):
            for turn in list(state["turns"].values()):
                try:
                    # _flush_turn emits only APIs with a completion timestamp;
                    # missing history and unfinished tools cannot be recovered.
                    _flush_turn(state, turn, {})
                except Exception as error:
                    _report_internal_error("process exit flush", error)
        for state, turn in list(_EVICTED_TURNS.values()):
            try:
                _flush_turn(state, turn, {})
            except Exception as error:
                _report_internal_error("process exit eviction retry", error)
        _EVICTED_TURNS.clear()
        _SESSIONS.clear()
        if _AUX_DEFERRED:
            try:
                _write_records([])
            except Exception as error:
                _report_internal_error("auxiliary exit flush", error)
