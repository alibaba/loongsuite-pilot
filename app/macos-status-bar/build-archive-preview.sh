#!/bin/bash
set -eu
cd "$(dirname "$0")"
out="${1:-$PWD/.build/LoongSuite Archive Preview.app}"
mkdir -p "$out/Contents/MacOS" "$out/Contents/Resources/SessionArchive"
cp SessionArchive/{catalog,chats,save}.py "$out/Contents/Resources/SessionArchive/"
swiftc -parse-as-library -DARCHIVE_PREVIEW -target "$(uname -m)-apple-macosx13.0" -module-cache-path "${TMPDIR:-/tmp}/pilot-archive-swift-cache" Sources/LoongSuitePilotMenuBarApp/*.swift -o "$out/Contents/MacOS/PilotArchive"
python3 - "$out" <<'PY'
import sys,plistlib,pathlib
info=dict(CFBundleExecutable='PilotArchive',CFBundleIdentifier='local.loongsuite.archive.preview',CFBundleName='LoongSuite Archive Preview',CFBundleVersion='1',CFBundleShortVersionString='1.0',CFBundlePackageType='APPL',LSUIElement=True,NSHighResolutionCapable=True)
(pathlib.Path(sys.argv[1])/'Contents/Info.plist').write_bytes(plistlib.dumps(info))
PY
codesign --force --sign - "$out"
codesign --verify "$out"
