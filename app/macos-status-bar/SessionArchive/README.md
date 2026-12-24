# Session archive for the macOS menu bar

Build from source on macOS 13 or later with Swift and Python 3.9+ at `/usr/bin/python3`. From `app/macos-status-bar`, run

```sh
python3 -IB SessionArchive/test.py
python3 -IB SessionArchive/stress.py
./build-archive-preview.sh
open ".build/LoongSuite Archive Preview.app"
```

The standalone preview opens the archive without requiring the Pilot daemon. It shares the archive directory with the regular source build. Existing release binaries do not include this change.

## What gets saved

Automatic archiving starts off. Once enabled, the menu bar process checks for changes about once a minute while running. It copies JSONL transcripts under `~/.codex/sessions`, `~/.codex/archived_sessions` and `~/.claude/projects`. Optional read-only Codex metadata supplies titles and pin state where available. Project pins are matched by folder name. Branches and subagents depend on metadata in the source. There is no write-back to the original apps.

Pausing stops automatic writes. Resuming catches up from files still on disk. Deleting a source transcript does not delete the local copy. Automatic copying stops when less than 10 GiB is free.

Import a ChatGPT or Claude Chat conversation JSON or ZIP independently of automatic archiving. The importer reads conversation JSON entries in place, with a 512 MiB limit on the input and on combined uncompressed conversation files. It stores complete conversation objects. The reader displays text along the active ChatGPT branch or the exported Claude message list. Separate attachments are skipped. Import a fresh export to update chats.

## Privacy and removal

Copies can include source code, tool output, credentials, and messages hidden in the reader. The archive uses gzip compression without encryption. The index includes titles and relative paths. No transcript upload or cloud login is involved. Opening an original chat link uses the default browser.

Data is retained until removed. Quit the menu bar app and any preview, then remove `~/Library/Application Support/LoongSuite Pilot/SessionArchive` to erase copies, previous versions, imports, indexes and preferences. This leaves the source files alone.
