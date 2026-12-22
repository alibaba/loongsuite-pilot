#!/usr/bin/env bash
# Copyright 2026 Alibaba Group Holding Limited
# SPDX-License-Identifier: Apache-2.0

set +e

hook_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
if [[ -n "$hook_dir" && -r "$hook_dir/shared/node-runtime.sh" ]]; then
  # CodeBuddy's GUI need not inherit the collector's environment.
  export LOONGSUITE_PILOT_DATA_DIR="${hook_dir%/*}"
  source "$hook_dir/shared/node-runtime.sh"
  node_bin="$(resolve_pilot_node_bin 2>/dev/null)"
  if [[ -n "$node_bin" && -r "$hook_dir/codebuddy-ide-stop-wakeup.mjs" ]]; then
    "$node_bin" "$hook_dir/codebuddy-ide-stop-wakeup.mjs" >/dev/null 2>&1
  fi
fi

# Never provide additional context, a permission verdict, or a nonzero exit.
printf '{}\n'
exit 0
