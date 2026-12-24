import gzip
import json
import os
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

with tempfile.TemporaryDirectory() as directory:
    home = Path(directory).resolve()
    archive = home / "Library/Application Support/LoongSuite Pilot/SessionArchive"

    def run(command):
        start = time.monotonic()
        result = subprocess.check_output(
            [
                "/usr/bin/python3",
                "-IB",
                str(Path(__file__).with_name("save.py").resolve()),
                command,
            ],
            env=dict(os.environ, HOME=str(home)),
            timeout=120,
        )
        print(command, result.strip(), round(time.monotonic() - start, 2))

    def sessions():
        return json.loads((archive / "sessions.json").read_text())

    source = home / ".claude/projects/example"
    source.mkdir(parents=True)
    line = '{"type":"user","message":{"role":"user","content":"example"}}\n'
    for i in range(2000):
        (source / f"{i}.jsonl").write_text(line * 100)
    run("resume")
    assert len(sessions()) == 2000
    run("sync")
    with (source / "0.jsonl").open("a") as stream:
        stream.write(line * 10000)
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(run, ["sync"] * 4))
    records = sessions()
    assert len({s["id"] for s in records}) == 2000
    for s in records:
        with gzip.open(archive / s["path"], "rt") as saved:
            assert saved.read() == line * (10100 if s["id"] == "cc:0" else 100)
    (source / "bad.jsonl").write_text(
        '{"type":"user","message":42}\n' + line + '{"partial"'
    )
    run("sync")
    assert len(sessions()) == 2001
    print("PASS")
