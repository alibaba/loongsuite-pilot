#!/usr/bin/env bash
set +e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
PROCESSOR="$SCRIPT_DIR/workbuddy-hook-event-writer.mjs"
CLIENT="workbuddy"
if [[ "${1:-}" == "workbuddy-ai" ]]; then
  CLIENT="workbuddy-ai"
  shift
fi
SUBCOMMAND="${1:-unknown}"
NODE_BIN=""

# A test or managed install can place the assets and node pin in a custom data dir.
if [[ -n "$SCRIPT_DIR" ]]; then
  PIN_FILE="${LOONGSUITE_PILOT_DATA_DIR:-${SCRIPT_DIR%/*}}/node-bin"
  if [[ -f "$PIN_FILE" ]]; then
    NODE_BIN="$(tr -d '\r\n' < "$PIN_FILE" 2>/dev/null)"
    [[ -x "$NODE_BIN" ]] || NODE_BIN=""
  fi
fi

for candidate in \
  "$HOME/.loongsuite-pilot/node-bin" \
  "$HOME/.volta/bin/node" \
  "$HOME/.fnm/aliases/default/bin/node" \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  "$HOME/.local/bin/node"
do
  [[ -z "$NODE_BIN" ]] || break
  if [[ "$candidate" == *.loongsuite-pilot/node-bin && -f "$candidate" ]]; then
    candidate="$(tr -d '[:space:]' < "$candidate" 2>/dev/null)"
  fi
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    NODE_BIN="$candidate"
    break
  fi
done

if [[ -z "$NODE_BIN" ]] && command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi

if [[ -n "$NODE_BIN" && -f "$PROCESSOR" ]]; then
  "$NODE_BIN" "$PROCESSOR" "$SUBCOMMAND" "$CLIENT" >/dev/null 2>&1 || true
fi
printf '{}\n'
exit 0
