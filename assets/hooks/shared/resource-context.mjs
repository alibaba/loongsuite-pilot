// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_RESOURCE_FIELD_VALUE_LENGTH = 512;
const SENSITIVE_FIELD_NAME_RE = /(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE)([_.-]|$)|^(API_KEY|API_HEADER)$/i;

export const DEFAULT_RESOURCE_ENV_FIELD_MAP = {
  AGENTTEAMS_WORKER_NAME: 'agentteams.worker.name',
  AGENTTEAMS_INSTANCE_ID: 'agentteams.instance.id',
};

// Env carrying caller-supplied span attributes as `key=value,key=value`. The
// host process (e.g. multica daemon) sets this per agent invocation; the hook
// stamps the parsed pairs onto every record as top-level fields so the trace
// flusher can pass matching keys through to span attributes.
const DEFAULT_SPAN_ATTRIBUTES_ENV = 'LOONGSUITE_PILOT_SPAN_ATTRIBUTES';

// Exact managed identity keys accepted only when an adapter explicitly opts in.
// They are mapped to internal transport fields and consumed by InputManager,
// rather than being treated as generic span passthrough attributes.
export const INVOCATION_SESSION_ID_FIELD = 'agent.pilot.invocation.session.id';
export const INVOCATION_USER_ID_FIELD = 'agent.pilot.invocation.user.id';
const INVOCATION_IDENTITY_FIELD_MAP = {
  'gen_ai.session.id': INVOCATION_SESSION_ID_FIELD,
  'gen_ai.user.id': INVOCATION_USER_ID_FIELD,
};

// Prefixes reserved for converter-managed / pipeline fields. Caller-supplied
// keys matching these are dropped so they can't clobber pipeline semantics.
// Mirrors RESERVED_PREFIXES in src/normalization/global-attributes.ts.
const SPAN_ATTR_RESERVED_PREFIXES = [
  'gen_ai.',
  'git.',
  'workspace.',
  'event.',
  'trace_',
  'user.',
  'cost_',
  'agent.',
  'time_unix_nano',
  'observed_time_unix_nano',
];

function isReservedSpanAttrKey(key) {
  return SPAN_ATTR_RESERVED_PREFIXES.some((p) => key === p || key.startsWith(p));
}

function shouldSkipFieldName(name) {
  return SENSITIVE_FIELD_NAME_RE.test(String(name || ''));
}

function warnSkip(agentId, envName, reason) {
  try {
    process.stderr.write(`[${agentId || 'hook'}] skip resource marker ${envName}: ${reason}\n`);
  } catch {
    // fail-open: hook marker collection must never block the host agent
  }
}

export function collectResourceAttributesFromEnv(env = process.env, opts = {}) {
  const agentId = opts.agentId || 'hook';
  const fieldMap = opts.fieldMap || DEFAULT_RESOURCE_ENV_FIELD_MAP;
  const fields = {};

  for (const [envName, fieldName] of Object.entries(fieldMap)) {
    if (shouldSkipFieldName(envName) || shouldSkipFieldName(fieldName)) {
      warnSkip(agentId, envName, 'sensitive field name');
      continue;
    }

    const raw = env[envName];
    if (typeof raw !== 'string') continue;

    const value = raw.trim();
    if (!value) continue;
    if (value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) {
      warnSkip(agentId, envName, 'value too long');
      continue;
    }

    fields[fieldName] = value;
  }

  return fields;
}

// Keep only the applicable switches, never the task ID or the rest of the config.
let cachedMulticaConfig;
function readMulticaConfig(path) {
  const { ino, mtimeMs, ctimeMs } = statSync(path);
  const cached = cachedMulticaConfig;
  if (cached?.path === path && cached.ino === ino && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs) {
    return cached.settings;
  }
  const file = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  const settings = {
    mode: file?.pipeline?.multica?.mode,
    multicaEnabled: file?.pipeline?.multica?.enabled,
    pipelineEnabled: file?.pipeline?.enabled,
    fileCollectionEnabled: file?.fileCollection?.enabled,
  };
  cachedMulticaConfig = { path, ino, mtimeMs, ctimeMs, settings };
  return settings;
}

// This hook also ships standalone. Read Pilot settings only inside a Multica task.
function multicaCollectionEnabled(env) {
  const home = homedir();
  const dirs = [env.LOONGSUITE_PILOT_DATA_DIR, join(home, '.loongsuite-pilot')].filter(Boolean);
  const explicit = env.AGENT_DATA_COLLECTION_CONFIG?.trim();
  let settings;
  for (const path of explicit ? [explicit] : dirs.map(dir => join(dir, 'config.json'))) {
    try {
      const configPath = path.replace(/^~(?=[/\\]|$)/, () => home);
      settings = readMulticaConfig(configPath);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') break;
    }
  }
  const mode = env.LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE ?? settings?.mode;
  const enabled = (...flags) => {
    const flag = flags.find(v => typeof v === 'boolean' || (typeof v === 'string' && v.trim()));
    return flag !== false && !(typeof flag === 'string' && /^(false|0)$/i.test(flag.trim()));
  };
  return typeof mode === 'string' && mode.trim().toLowerCase() === 'on'
    && enabled(env.LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED, settings?.multicaEnabled)
    && enabled(env.LOONGSUITE_PILOT_PIPELINE_ENABLED, env.LOONGSUITE_PILOT_FILE_COLLECTION_ENABLED,
      settings?.pipelineEnabled, settings?.fileCollectionEnabled);
}

/**
 * Parse caller-supplied span attributes from an env var (`key=value,key=value`).
 * Returns a flat `{ field: value }` map suitable for spreading onto records as
 * top-level fields. Reserved-prefix keys, sensitive names, over-long values, and
 * malformed pairs are dropped. Never throws — collection must not block the host.
 */
export function parseSpanAttributesFromEnv(env = process.env, opts = {}) {
  const agentId = opts.agentId || 'hook';
  const envName = opts.envName || DEFAULT_SPAN_ATTRIBUTES_ENV;
  const allowInvocationIdentity = opts.allowInvocationIdentity === true;
  const out = {};
  const raw = env[envName];
  for (const pair of typeof raw === 'string' ? raw.split(',') : []) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;

    const inputKey = pair.slice(0, idx).trim();
    const key = inputKey === 'multica.task.id' ? 'gen_ai.task.id' : inputKey;
    const value = pair.slice(idx + 1).trim();
    if (!key || !value) continue;

    const invocationIdentityField = allowInvocationIdentity
      ? INVOCATION_IDENTITY_FIELD_MAP[key]
      : undefined;
    if (invocationIdentityField) {
      if (value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) {
        warnSkip(agentId, key, 'value too long');
        continue;
      }
      out[invocationIdentityField] = value;
      continue;
    }

    if (key !== 'gen_ai.task.id' && key !== 'gen_ai.task.name' && isReservedSpanAttrKey(key)) {
      warnSkip(agentId, key, 'reserved prefix');
      continue;
    }
    if (shouldSkipFieldName(key)) {
      warnSkip(agentId, key, 'sensitive field name');
      continue;
    }
    if (value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) {
      warnSkip(agentId, key, 'value too long');
      continue;
    }

    out[key] = value;
  }

  const taskId = typeof env.MULTICA_TASK_ID === 'string' && env.MULTICA_TASK_ID.trim();
  if (taskId && taskId.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH && multicaCollectionEnabled(env)) {
    out['gen_ai.task.id'] ??= taskId;
    // Never attach the native task's title or lookup context to an overridden ID.
    if (out['gen_ai.task.id'] === taskId && !out['gen_ai.task.name']) {
      const name = typeof env.MULTICA_TASK_NAME === 'string' && env.MULTICA_TASK_NAME.trim();
      const workspace = typeof env.MULTICA_WORKSPACE_ID === 'string' && env.MULTICA_WORKSPACE_ID.trim();
      if (name && name.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH) {
        out['gen_ai.task.name'] = name;
      } else if (workspace && workspace.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH && /^[a-z0-9_-]+$/i.test(workspace)) {
        out['agent.pilot.multica.workspace.id'] = workspace;
      }
    }
  }
  return out;
}

export function agentBaseFieldPatch(resourceAttributes = {}, opts = {}) {
  const nameField = opts.nameField || 'agentteams.worker.name';
  const agentName = resourceAttributes[nameField];
  return typeof agentName === 'string' && agentName.trim()
    ? { 'gen_ai.agent.name': agentName.trim() }
    : {};
}
