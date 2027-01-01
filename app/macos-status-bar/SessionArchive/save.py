import datetime
import fcntl
import gzip
import json
import os
import shutil
import stat
import sys
from pathlib import Path

os.umask(0o077)
H = Path.home()
engine = Path(__file__).resolve().parent
D = H / "Library/Application Support/LoongSuite Pilot/SessionArchive"
D.mkdir(mode=0o700, parents=True, exist_ok=True)
os.chdir(D)

sys.path.insert(0, str(engine))
import catalog  # noqa: E402

cmd = sys.argv[1] if len(sys.argv) > 1 else "sync"
if cmd == "view":
    catalog.view(sys.argv[2])
    raise SystemExit


def write(path, doc):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    tmp.replace(path)


flag = Path("paused")
lock = open(".lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX)
if cmd == "pause":
    flag.touch()
enabled = Path("enabled")
if cmd == "resume":
    enabled.touch()
    flag.unlink(missing_ok=True)
if cmd == "import":
    import chats

    chats.ingest(Path(sys.argv[2]), catalog.seconds, write)
    path = Path("sessions.json")
    items = {s["id"]: s for s in json.loads(path.read_text())} if path.exists() else {}
    chats.merge(items)
    write(path, list(items.values()))
    write(Path("status.json"), dict(checked=0, errors=[]))
    raise SystemExit
if not enabled.exists():
    raise SystemExit
if flag.exists():
    raise SystemExit(0 if cmd in ("pause", "sync") else 1)
now = datetime.datetime.now()
stamp = now.strftime("%Y%m%d-%H%M%S-%f")

index = Path("index.json")
state = json.loads(index.read_text()) if index.exists() else {}
errors = []
count = 0


def save(p):
    global count
    if p.is_symlink() or not p.is_file() or p.resolve() != p:
        return
    key = str(p.relative_to(H))
    with p.open("rb") as src:
        st = os.fstat(src.fileno())
        if not stat.S_ISREG(st.st_mode):
            return
        sig = [st.st_ino, st.st_size, st.st_mtime_ns]
        old = state.get(key, {})
        target = Path(old.get("file", "missing"))
        target.resolve().relative_to(D)
        intact = target.is_file() and target.stat().st_size == old.get("compressed")
        if intact and old["sig"] == sig:
            count += 1
            return
        append = (
            intact
            and p.suffix == ".jsonl"
            and old["sig"][0] == sig[0]
            and old["sig"][1] < sig[1]
        )
        if append:
            with gzip.open(target, "rb") as check:
                while True:
                    b = check.read(1024 * 1024)
                    if not b:
                        break
                    if src.read(len(b)) != b:
                        append = False
                        break
        if not append:
            src.seek(0)
            target = Path("records") / key
            target = target.with_name(target.name + ".gz")
            if target.exists():
                target = Path("versions") / stamp / (key + ".gz")
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".part")
        if append:
            shutil.copyfile(target, tmp)
        left = st.st_size - src.tell()
        with gzip.open(tmp, "ab" if append else "wb", compresslevel=3) as out:
            while left > 0:
                b = src.read(min(left, 1024 * 1024))
                if not b:
                    raise IOError("source changed")
                out.write(b)
                left -= len(b)
        tmp.replace(target)
        state[key] = dict(sig=sig, file=str(target), compressed=target.stat().st_size)
        count += 1


def run():
    if shutil.disk_usage(D).free < 10 * 1024**3:
        raise IOError("less than 10 GiB free")
    for pattern in [
        ".codex/sessions/**/*.jsonl",
        ".codex/archived_sessions/**/*.jsonl",
        ".claude/projects/**/*.jsonl",
    ]:
        for p in H.glob(pattern):
            try:
                save(p)
            except Exception as e:
                errors.append(["transcript", type(e).__name__])
    if not index.exists() or json.loads(index.read_text()) != state:
        write(index, state)
    catalog.sync(state, write, errors)


try:
    run()
except Exception as e:
    errors.append(["sync", type(e).__name__])
write(Path("status.json"), dict(time=now.isoformat(), checked=count, errors=errors))
print(count, len(errors))
raise SystemExit(bool(errors))
