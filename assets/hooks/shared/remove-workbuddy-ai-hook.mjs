// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

/** Match only this installation's WorkBuddy AI wrapper and arguments. */
export function removeWorkBuddyAIHooks(data, script, windows = process.platform === 'win32') {
  if (!data?.hooks || typeof data.hooks !== 'object') return false;
  if (windows) script = script.replace(/\\/g, '/');
  const posix = /^[a-zA-Z0-9_./:-]+$/.test(script) ? script : `'${script.replace(/'/g, `'"'"'`)}'`;
  const prefix = windows
    ? `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}"`
    : posix;
  let changed = false;
  for (const event of EVENTS) {
    const groups = data.hooks[event];
    if (!Array.isArray(groups)) continue;
    const subcommand = event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
    const owned = new Set([prefix, script,
      ...(windows ? [`powershell -NoProfile -ExecutionPolicy Bypass -File ${script}`] : []),
    ].map(command => `${command} workbuddy-ai ${subcommand}`));
    const next = groups.flatMap(group => {
      if (!Array.isArray(group?.hooks)) return [group];
      const keep = group.hooks.filter(h => !owned.has(h?.command));
      if (keep.length === group.hooks.length) return [group];
      changed = true;
      return keep.length ? [{ ...group, hooks: keep }] : [];
    });
    if (next.length) data.hooks[event] = next;
    else if (groups.length) delete data.hooks[event];
  }
  if (changed && Object.keys(data.hooks).length === 0) delete data.hooks;
  return changed;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = realpathSync(process.argv[2]);
  const data = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
  if (removeWorkBuddyAIHooks(data, process.argv[3])) {
    const temporary = `${target}.pilot-cleanup-${randomUUID()}`;
    const mode = statSync(target).mode & 0o777;
    try {
      writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode });
      chmodSync(temporary, mode);
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}
