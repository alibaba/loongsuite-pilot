import datetime
import gzip
import json
import sqlite3
from pathlib import Path

H = Path.home()


def rows(path):
    with gzip.open(path, "rb") as src:
        for b in src:
            try:
                x = json.loads(b)
            except (ValueError, UnicodeError):
                continue
            if isinstance(x, dict):
                yield x


def messages(x):
    if x.get("type") == "response_item":
        m = x.get("payload")
    elif x.get("type") in ("user", "assistant") and not x.get("isMeta"):
        m = x.get("message") or {}
    else:
        return
    if not isinstance(m, dict):
        return
    role = m.get("role")
    if role not in ("user", "assistant"):
        return
    body = m.get("content")
    if isinstance(body, list):
        body = "\n".join(
            v.get("text", "")
            for v in body
            if isinstance(v, dict)
            and isinstance(v.get("text"), str)
            and v.get("type") in ("text", "input_text", "output_text")
        )
    if isinstance(body, str) and body.strip():
        return ("我" if role == "user" else "助手", body)


def view(sid):
    s = next(x for x in json.loads(Path("sessions.json").read_text()) if x["id"] == sid)
    Path(s["path"]).resolve().relative_to(Path.cwd())
    if s["agent"] in ("ChatGPT", "Claude Chat"):
        import chats

        print(json.dumps(chats.preview(s), ensure_ascii=False))
        return
    out = []
    for x in rows(s["path"]):
        v = messages(x)
        if v:
            out.append(dict(id=len(out), role=v[0], text=v[1]))
    print(json.dumps(out, ensure_ascii=False))


def codex():
    from contextlib import closing

    fields = "id title name cwd git_branch archived is_pinned section_position recency_at_ms updated_at_ms attached_thread_parent_id".split()
    candidates = [
        f
        for f in (H / ".codex").glob("state_*.sqlite")
        if f.stem[6:].isdigit() and not f.is_symlink()
    ]
    for db in sorted(candidates, key=lambda f: int(f.stem[6:]), reverse=True):
        try:
            with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
                con.row_factory = sqlite3.Row
                available = {r[1] for r in con.execute("pragma table_info(threads)")}
                if "id" in available:
                    columns = ",".join(k for k in fields if k in available)
                    return {
                        r["id"]: dict(r)
                        for r in con.execute("select " + columns + " from threads")
                    }
        except sqlite3.Error:
            continue
    return {}


def project_pins():
    from contextlib import closing

    db = H / ".codex/.codex-global-state.sqlite"
    if not db.is_file() or db.is_symlink():
        return set()
    try:
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
            values = {
                k: json.loads(v)
                for k, v in con.execute(
                    "select key,value from settings where key in ('local-projects','pinned-project-ids')"
                )
            }
            return {
                v["name"]
                for k, v in values["local-projects"].items()
                if k in values["pinned-project-ids"]
            }
    except (sqlite3.Error, ValueError, TypeError, KeyError, AttributeError):
        return set()


def seconds(v):
    if isinstance(v, str):
        try:
            return datetime.datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return 0
    return (v / 1000 if v > 1e11 else v) if isinstance(v, (int, float)) else 0


def sync(state, write, errors):
    path = Path("sessions.json")
    old = json.loads(path.read_text()) if path.exists() else []
    items = {s["id"]: dict(s, missing=True) for s in old}
    previous = {s["path"]: s for s in old if s["agent"] == "Claude Code"}
    cx = codex()
    pins = project_pins()
    for key, st in state.items():
        f = Path(key)
        if not key.endswith(".jsonl"):
            continue
        cod = key.startswith((".codex/sessions/", ".codex/archived_sessions/"))
        if not cod and not key.startswith(".claude/projects/"):
            continue
        if not (H / f).is_file():
            continue
        try:
            Path(st["file"]).resolve().relative_to(Path.cwd())
            cached = previous.get(st["file"])
            if cached and cached.get("signature") == st["sig"]:
                items[cached["id"]] = dict(cached, missing=False)
                continue
            nested = "subagents" in f.parts
            prefix = "cx:" if cod else "cc:"
            sid = f.stem
            kind = "会话"
            parent = ""
            title = ""
            branch = ""
            cwd = ""
            ts = 0
            if cod:
                head = next(rows(st["file"]), {})
                meta = (
                    head.get("payload") if isinstance(head.get("payload"), dict) else {}
                )
                sid = meta.get("id") or meta.get("session_id") or sid
                d = cx.get(sid, {})
                parent = (
                    meta.get("forked_from_id")
                    or meta.get("parent_thread_id")
                    or d.get("attached_thread_parent_id")
                    or ""
                )
                if parent:
                    kind = "分支" if meta.get("forked_from_id") else "子代理"
                cwd = meta.get("cwd", "")
                title = d.get("name") or d.get("title") or ""
                if not title:
                    title = next(
                        (
                            m[1][:75]
                            for row in rows(st["file"])
                            if (m := messages(row)) and m[0] == "我"
                        ),
                        "",
                    )
                ts = seconds(d.get("recency_at_ms")) or seconds(d.get("updated_at_ms"))
            else:
                d = {}
                if nested:
                    parent = f.parts[f.parts.index("subagents") - 1]
                    kind = "子代理"

                fallback = ""
                for x in rows(st["file"]):
                    if x.get("type") == "derived-from" and not nested:
                        parent = parent or next(
                            (
                                v.get("id")
                                for v in (x.get("sessions") or [])
                                if isinstance(v, dict)
                                and v.get("via") == "fork"
                                and v.get("id") != sid
                            ),
                            "",
                        )
                    if x.get("customTitle"):
                        title = x["customTitle"]
                    if x.get("agentName") and not title:
                        title = x["agentName"]
                    if x.get("gitBranch"):
                        branch = x["gitBranch"]
                    if x.get("cwd"):
                        cwd = x["cwd"]
                    if x.get("type") == "user" and not fallback:
                        m = messages(x)
                        if m:
                            fallback = m[1][:75]
                    ts = max(ts, seconds(x.get("timestamp")))
                if parent and not nested:
                    kind = "分支"
                title = d.get("title") or title or fallback
                ts = seconds(d.get("lastActivityAt")) or ts
            pin = d.get("is_pinned", d.get("isPinned", d.get("pinned")))
            pinned = bool(pin) if type(pin) in (int, bool) else None
            archived = bool(
                d.get("archived", d.get("isArchived", False))
            ) or key.startswith(".codex/archived_sessions/")
            ident = prefix + (parent + "/" if nested else "") + sid
            items[ident] = dict(
                id=ident,
                agent="Codex" if cod else "Claude Code",
                title=str(title or sid)[:180],
                kind=kind,
                parent=prefix + parent if parent else "",
                project=Path(d.get("cwd") or cwd or "").name,
                branch=str(d.get("git_branch") or branch or ""),
                pinned=pinned,
                position=int(d.get("section_position") or 0),
                archived=archived,
                time=ts or st["sig"][2] / 1e9,
                path=st["file"],
                signature=st["sig"],
                missing=False,
            )
            if cod:
                items[ident]["projectPinned"] = items[ident]["project"] in pins
        except (
            OSError,
            EOFError,
            TypeError,
            ValueError,
            AttributeError,
            KeyError,
        ) as exc:
            errors.append(["metadata", type(exc).__name__])
    import chats

    chats.merge(items)

    data = list(items.values())
    if data != old:
        write(path, data)
