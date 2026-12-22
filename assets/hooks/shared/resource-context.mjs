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

// Env carrying caller-supplied span attributes as KV pairs or a JSON object. The
// host process (e.g. multica daemon) sets this per agent invocation; the hook
// records the accepted keys so the trace flusher can identify caller attributes.
const DEFAULT_SPAN_ATTRIBUTES_ENV = 'LOONGSUITE_PILOT_SPAN_ATTRIBUTES';

// Exact managed identity keys accepted only when an adapter explicitly opts in.
// They are mapped to internal transport fields and consumed by InputManager,
// rather than being treated as generic span passthrough attributes.
export const INVOCATION_SESSION_ID_FIELD = 'agent.pilot.invocation.session.id';
export const INVOCATION_USER_ID_FIELD = 'agent.pilot.invocation.user.id';
export const INVOCATION_SPAN_KEYS = 'agent.pilot.invocation.span_keys';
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

// Match invocationSpanKeys before merging labels into the native event.
// Filtering only at export is too late for fields such as parent_span_id.
const STRUCTURAL_KEYS = new Set([
  'prototype', 'span_id', 'parent_span_id', 'resourceAttributes',
  'attributes', 'workspace_roots', 'tool.result.status', 'sessionId', 'agentType', 'actionType',
]);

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

const DEPENDENCIES_KEY = 'agentcore.subtask_depends_on';
const MAX_DEPENDENCIES_LENGTH = 16 * 1024;

function spanAttributeValue(key, raw) {
  const dependencies = key === DEPENDENCIES_KEY;
  if (typeof raw === 'string') return raw.trim() ? raw : '';
  if (!Array.isArray(raw) || isReservedSpanAttrKey(key) || (key.startsWith('agentcore.') && !dependencies)
    || !raw.every(item => typeof item === 'string' && item.trim())) return '';
  return JSON.stringify(raw);
}

function spanAttributeEntries(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  if (/^\s*(?:\{|\[)/.test(raw)) {
    if (raw.length > 64 * 1024) return [];
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
    } catch {
      return [];
    }
  }
  return raw.split(',').flatMap(pair => {
    const index = pair.indexOf('=');
    return index > 0 ? [[pair.slice(0, index), pair.slice(index + 1).trim()]] : [];
  });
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

// Optional name and types are opt-ins at the producer, never inferred from a prompt.
const valid = value => typeof value === 'string' && value.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH && !!value.trim();
const ID = 'gen_ai.task.id';
const NAME = 'gen_ai.task.name';
const MAIN = 'gen_ai.task.main_task.id';
const REFS = 'gen_ai.task.reference_task_ids';
const TYPES = 'gen_ai.task.reference_task_types';

export function taskAttributes(fields) {
  if (!valid(fields?.[ID])) return {};
  const result = { [ID]: fields[ID] };
  for (const key of [NAME, MAIN, 'autowonder.tenant.id', 'autowonder.task.type']) {
    if (valid(fields[key])) result[key] = fields[key];
  }
  const ids = fields[REFS];
  const types = fields[TYPES];
  if (Array.isArray(ids) && ids.length <= 128 && ids.every(valid)) {
    result[REFS] = ids;
    if (ids.length && Array.isArray(types) && types.length === ids.length &&
        types.every(value => value === '' || valid(value)) && types.some(valid)) {
      result[TYPES] = types;
    }
  }
  return result;
}

/**
 * Parse caller-supplied span attributes from legacy key=value pairs or a JSON object.
 * Returns top-level fields and an internal list of explicit attribute names.
 * Skip reserved, sensitive, oversized and malformed inputs without blocking the host.
 */
export function parseSpanAttributesFromEnv(env = process.env, opts = {}) {
  const agentId = opts.agentId || 'hook';
  const envName = opts.envName || DEFAULT_SPAN_ATTRIBUTES_ENV;
  const allowInvocationIdentity = opts.allowInvocationIdentity === true;
  const out = {};
  const links = {};
  const keys = new Set();
  for (const [input, rawValue] of spanAttributeEntries(env[envName])) {
    const inputKey = input.trim();
    const key = inputKey === 'multica.task.id' ? ID : inputKey;
    if (!key || Object.hasOwn(Object.prototype, key)) continue;
    if (STRUCTURAL_KEYS.has(key) || /^(error|host|service)\./.test(key)) continue;
    const taskField = key.startsWith('gen_ai.task.') ||
      key === 'autowonder.tenant.id' || key === 'autowonder.task.type';
    if (taskField && opts.allowTaskAttributes === false) continue;
    if (key === MAIN || key === REFS || key === TYPES) {
      links[key] = rawValue;
      continue;
    }
    // Keep task semantics separate from caller-defined labels and their export keys.
    const value = taskField ? (typeof rawValue === 'string' ? rawValue.trim() : '') : spanAttributeValue(key, rawValue);
    if (!value) continue;

    const allowIdentity = allowInvocationIdentity
      || (opts.allowInvocationUserId === true && key === 'gen_ai.user.id');
    const invocationIdentityField = allowIdentity && Object.hasOwn(INVOCATION_IDENTITY_FIELD_MAP, key)
      ? INVOCATION_IDENTITY_FIELD_MAP[key]
      : undefined;
    if (invocationIdentityField) {
      if (value.length > MAX_RESOURCE_FIELD_VALUE_LENGTH) {
        warnSkip(agentId, key, 'value too long');
        continue;
      }
      out[invocationIdentityField] = value.trim();
      continue;
    }

    if (key !== ID && key !== NAME && isReservedSpanAttrKey(key)) {
      warnSkip(agentId, key, 'reserved prefix');
      continue;
    }
    if (shouldSkipFieldName(key)) {
      warnSkip(agentId, key, 'sensitive field name');
      continue;
    }
    if (value.length > (key === DEPENDENCIES_KEY ? MAX_DEPENDENCIES_LENGTH : MAX_RESOURCE_FIELD_VALUE_LENGTH)) {
      warnSkip(agentId, key, 'value too long');
      continue;
    }

    out[key] = value;
    if (!taskField) keys.add(key);
  }

  if (keys.size) out[INVOCATION_SPAN_KEYS] = [...keys];
  if (opts.allowTaskAttributes === false) return out;
  // Never attach a caller's references to an ID inferred from a different source.
  if (out[ID]) Object.assign(out, taskAttributes({ ...links, [ID]: out[ID] }));

  const taskId = typeof env.MULTICA_TASK_ID === 'string' && env.MULTICA_TASK_ID.trim();
  if (taskId && taskId.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH && multicaCollectionEnabled(env)) {
    out['gen_ai.task.id'] ??= taskId;
    // Never attach the native task's title or lookup context to an overridden ID.
    if (out['gen_ai.task.id'] === taskId) {
      const name = typeof env.MULTICA_TASK_NAME === 'string' && env.MULTICA_TASK_NAME.trim();
      const workspace = typeof env.MULTICA_WORKSPACE_ID === 'string' && env.MULTICA_WORKSPACE_ID.trim();
      if (name && name.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH) {
        out['gen_ai.task.name'] ??= name;
      }
      // A title supplied by the launcher does not resolve the task's relationships.
      if (workspace && workspace.length <= MAX_RESOURCE_FIELD_VALUE_LENGTH && /^[a-z0-9_-]+$/i.test(workspace)) {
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
