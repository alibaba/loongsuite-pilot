// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared by the task-side hooks and the collector. An unset pipeline switch
// allows explicit Multica opt-in even though the general file pipeline defaults off.
export function resolvePipelineActivation(file, env, warnInvalidMode) {
  const flag = (name, fallback) => {
    const raw = env[name];
    const value = process.platform === 'win32' ? raw?.trim() : raw;
    return value?.trim() ? value !== 'false' && value !== '0' : fallback;
  };
  const configured = file?.pipeline?.enabled ?? file?.fileCollection?.enabled;
  const pipeline = flag('LOONGSUITE_PILOT_PIPELINE_ENABLED',
    flag('LOONGSUITE_PILOT_FILE_COLLECTION_ENABLED', configured));
  const multica = file?.pipeline?.multica;
  // The Multica activation gate also accepts a case-insensitive hard disable.
  const legacy = env.LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED?.trim().toLowerCase();
  const enabled = legacy ? legacy !== 'false' && legacy !== '0' : multica?.enabled ?? true;
  const raw = env.LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE ?? multica?.mode ?? 'off';
  const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (mode !== 'on' && mode !== 'off') warnInvalidMode?.();
  return {
    enabled: pipeline ?? false,
    multica: {
      enabled,
      mode: mode === 'on' ? 'on' : 'off',
      discoverLocalSources: enabled && mode === 'on' && (pipeline ?? true) ? true : undefined,
    },
  };
}

// Read the ID in the invocation that owns it. A collector can serve many tasks.
export function multicaTaskAttributes(env, maxLength) {
  const taskId = typeof env.MULTICA_TASK_ID === 'string' && env.MULTICA_TASK_ID.trim();
  if (!taskId || taskId.length > maxLength) return {};
  const configPath = env.AGENT_DATA_COLLECTION_CONFIG?.trim() || '~/.loongsuite-pilot/config.json';
  let file;
  try {
    const expanded = configPath === '~' || configPath.startsWith('~/')
      || (process.platform === 'win32' && configPath.startsWith('~\\'))
      ? path.join(os.homedir(), configPath.slice(2)) : configPath;
    file = JSON.parse(fs.readFileSync(expanded, 'utf8').replace(/^\uFEFF/, ''));
  } catch { /* The collector also supports environment-only configuration. */ }
  return resolvePipelineActivation(file, env).multica.discoverLocalSources
    ? { 'multica.task.id': taskId } : {};
}
