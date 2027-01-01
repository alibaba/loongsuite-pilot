import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

os.chdir(Path(__file__).resolve().parent)
with tempfile.TemporaryDirectory() as tmp:
    d = Path(tmp).resolve()
    tmp = str(d)
    for f in ["save.py", "catalog.py", "chats.py"]:
        shutil.copy(f, d)

    def run(*args):
        return subprocess.check_output(
            ["/usr/bin/python3", "-I", str(d / "save.py"), *args],
            env=dict(os.environ, HOME=tmp),
        )

    f = d / ".codex/sessions/a.jsonl"
    f.parent.mkdir(parents=True)
    f.write_text('{"type":"session_meta","payload":{"id":"a","forked_from_id":"b"}}\n')
    db = sqlite3.connect(d / ".codex/state_5.sqlite")
    db.execute(
        "create table threads as select 'a' id,'T' title,'one' name,'' cwd,'' git_branch,0 archived,1 is_pinned,1 section_position,1200 recency_at_ms,0 updated_at_ms,null attached_thread_parent_id"
    )
    db.commit()
    g = d / ".claude/projects/x/cc.jsonl"
    g.parent.mkdir(parents=True)
    g.write_text('{"type":"derived-from","sessions":[{"id":"parent","via":"fork"}]}\n')
    ar = d / "Library/Application Support/LoongSuite Pilot/SessionArchive"

    def index():
        return {s["id"]: s for s in json.loads((ar / "sessions.json").read_text())}

    (f.parent / "ignored.json").write_text("{}")
    (f.parent / "link.jsonl").symlink_to(g)
    run()
    assert not (ar / "index.json").exists()
    sample = d / "sample.json"
    sample.write_text('[{"uuid":"example","chat_messages":[]}]')
    run("import", str(sample))
    assert (
        len(index()) == 1
        and not (ar / "enabled").exists()
        and not (ar / "records").exists()
    )
    run("resume")
    assert len(json.loads((ar / "index.json").read_text())) == 2
    assert index()["cx:a"]["pinned"] and index()["cc:cc"]["parent"] == "cc:parent"
    run("pause")
    t = (ar / "status.json").stat().st_mtime_ns
    db.execute("update threads set name='two', is_pinned=0, archived=1")
    db.commit()
    with f.open("a") as fp:
        fp.write(
            '{"type":"response_item","payload":{"role":"user","content":"sync me"}}\n'
        )
    run()
    assert (ar / "status.json").stat().st_mtime_ns == t and not json.loads(
        run("view", "cx:a")
    )
    run("resume")
    assert json.loads(run("view", "cx:a"))[0]["text"] == "sync me"
    s = index()["cx:a"]
    assert (
        s["archived"]
        and not s["pinned"]
        and s["title"] == "two"
        and s["parent"] == "cx:b"
    )
    print("PASS")
    import zipfile

    z = d / "export.zip"
    with zipfile.ZipFile(z, "w") as fp:
        fp.writestr(
            "conversations.json",
            json.dumps(
                [
                    dict(
                        uuid="example",
                        name="Claude example",
                        chat_messages=[
                            dict(sender="human", text="test"),
                            dict(sender="assistant", text="reply"),
                        ],
                    )
                ]
            ),
        )
    run("import", str(z))
    assert [x["text"] for x in json.loads(run("view", "claude:example"))] == [
        "test",
        "reply",
    ]
    gpt = d / "gpt.json"
    gpt.write_text(
        json.dumps(
            [
                dict(
                    id="example",
                    title="a",
                    mapping=dict(
                        n1=dict(
                            message=dict(
                                author=dict(role="user"), content=dict(parts=["abc"])
                            )
                        ),
                        n2=dict(
                            parent="n1",
                            message=dict(
                                author=dict(role="assistant"),
                                content=dict(parts=["xyz"]),
                            ),
                        ),
                    ),
                    current_node="n2",
                )
            ]
        )
    )
    run("import", str(gpt))
    run("import", str(gpt))
    assert [x["text"] for x in json.loads(run("view", "gpt:example"))] == ["abc", "xyz"]
    assert len(index()) == 4
    print("ChatGPT & Claude ZIP/JSON PASS")
