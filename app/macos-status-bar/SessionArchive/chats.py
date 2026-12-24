import gzip
import hashlib
import json
import re
import zipfile
from pathlib import Path


def store(doc, agent, key, ts, title, **extra):
    if not key:
        return
    label = "gpt" if agent == "ChatGPT" else "claude"

    raw = json.dumps(doc, ensure_ascii=False).encode()
    dest = (
        Path("chats")
        / label
        / hashlib.sha256(str(key).encode()).hexdigest()
        / (hashlib.sha256(raw).hexdigest() + ".json.gz")
    )
    if not dest.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".tmp")
        with gzip.open(tmp, "wb") as stream:
            stream.write(raw)
        tmp.replace(dest)
    return dict(
        id=label + ":" + str(key),
        agent=agent,
        title=str(title or "无标题"),
        time=ts,
        kind="会话",
        path=str(dest),
        **extra,
    )


def ingest(path, seconds, write):
    index = Path("chat-index.json")
    data = json.loads(index.read_text()) if index.exists() else {}
    n = 0

    def handle(x):
        nonlocal n
        if not isinstance(x, dict):
            return
        if isinstance(x.get("mapping"), dict):
            item = store(
                x,
                "ChatGPT",
                x.get("conversation_id") or x.get("id"),
                seconds(x.get("update_time") or x.get("create_time")),
                x.get("title"),
                archived=bool(x.get("is_archived")),
                project=str(x.get("project_name") or ""),
                pinned=x.get("is_pinned")
                if isinstance(x.get("is_pinned"), bool)
                else None,
            )
        elif isinstance(x.get("chat_messages"), list):
            item = store(
                x,
                "Claude Chat",
                x.get("uuid") or x.get("id"),
                seconds(x.get("updated_at") or x.get("created_at")),
                x.get("name") or x.get("title"),
                archived=bool(x.get("is_archived")),
                pinned=x.get("is_pinned")
                if isinstance(x.get("is_pinned"), bool)
                else None,
                project=str(x.get("project_name") or ""),
            )
        else:
            return
        if item:
            old = data.get(item["id"])
            if not old or item["time"] >= old["time"]:
                data[item["id"]] = item
            n += 1

    def parse(f):
        doc = json.load(f)
        for x in doc if isinstance(doc, list) else doc.get("conversations", [doc]):
            handle(x)

    limit = 512 * 1024**2
    if path.stat().st_size > limit:
        raise ValueError("Export exceeds 512 MiB")
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as z:
            for f in z.infolist():
                if re.fullmatch(
                    r"conversations(?:[-_]\d+)?\.json", Path(f.filename).name, re.I
                ):
                    limit -= f.file_size
                    if limit < 0:
                        raise ValueError("conversation file exceeds 512 MiB")
                    with z.open(f) as stream:
                        parse(stream)
    else:
        with path.open("rb") as stream:
            parse(stream)
    if not n:
        raise ValueError("No conversations in export")
    write(index, data)


def preview(s):
    if not s["path"]:
        return []
    with gzip.open(s["path"], "rb") as stream:
        x = json.load(stream)
    out = []

    def add(role, body):
        if role not in ("user", "human", "assistant"):
            return
        if isinstance(body, list):
            body = "\n".join(
                str(v.get("text") or "")
                if isinstance(v, dict) and v.get("type") == "text"
                else v
                if isinstance(v, str)
                else ""
                for v in body
            )
        if isinstance(body, str) and body.strip():
            out.append(
                dict(
                    id=len(out), role="助手" if role == "assistant" else "我", text=body
                )
            )

    if "mapping" in x:
        m = x["mapping"]
        i = x.get("current_node") or next(reversed(m), None)
        chain = []
        seen = set()
        while i and i in m and i not in seen:
            seen.add(i)
            v = m[i]
            chain.append(v.get("message") or {})
            i = v.get("parent")
        for v in reversed(chain):
            if (v.get("metadata") or {}).get("is_visually_hidden_from_conversation"):
                continue
            add(
                (v.get("author") or {}).get("role"),
                (v.get("content") or {}).get("parts"),
            )
    elif "chat_messages" in x:
        for m in x["chat_messages"]:
            add(m.get("sender"), m.get("text") or m.get("content"))
    return out


def merge(items):
    p = Path("chat-index.json")
    for k, s in (json.loads(p.read_text()) if p.exists() else {}).items():
        items[k] = {
            **dict(
                parent="",
                position=0,
                branch="",
                archived=False,
                pinned=None,
                project="",
                missing=False,
            ),
            **s,
        }
