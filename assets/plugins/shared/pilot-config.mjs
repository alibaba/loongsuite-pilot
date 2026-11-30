// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the config-file location aligned with src/utils/data-dir.ts. The data
// directory controls where raw logs go; it does not relocate config.json.
export function pilotConfigPath(env = process.env) {
  const configured = (env.AGENT_DATA_COLLECTION_CONFIG ?? '').trim();
  if (!configured) return path.join(os.homedir(), '.loongsuite-pilot', 'config.json');
  if (configured === '~') return os.homedir();
  if (configured.startsWith('~/') || (process.platform === 'win32' && configured.startsWith('~\\'))) {
    return path.join(os.homedir(), configured.slice(2));
  }
  return configured;
}

export function readPilotConfig(configPath = pilotConfigPath()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}


// Only the SDK-owned install layout opts in. A missing or invalid control
// file disables this plug-in instance; it must never fall back to another
// Pilot's production configuration. A short cache bounds hot-path reads.
export function embeddedSdkContext(moduleUrl) {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  const plugins = path.dirname(dir);
  const managed = path.dirname(plugins);
  if (path.basename(plugins) !== 'plugins' || path.basename(managed) !== 'sdk-managed') return undefined;
  const dataDir = path.dirname(managed);
  const controlPath = path.join(dir, 'pilot-sdk-instance.json');
  let expiresAt = 0;
  let current = { enabled: false };
  function read() {
    const now = Date.now();
    if (now >= expiresAt) {
      expiresAt = now + 250;
      const config = readPilotConfig(controlPath);
      current = config.schema === 1 ? config : { enabled: false };
    }
    return current;
  }
  return { dataDir, read };
}
