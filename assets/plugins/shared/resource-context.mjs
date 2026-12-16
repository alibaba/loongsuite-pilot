// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

// Plugins are installed as a self-contained tree under $PILOT_DATA/plugins,
// so they keep a plugin-local copy of the resource-context helper used by
// hook processors. Keep its fixed mapping and validation rules aligned with
// assets/hooks/shared/resource-context.mjs.

const MAX_RESOURCE_FIELD_VALUE_LENGTH = 512;
const SENSITIVE_FIELD_NAME_RE = /(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE)([_.-]|$)|^(API_KEY|API_HEADER)$/i;

export const DEFAULT_RESOURCE_ENV_FIELD_MAP = {
  AGENTTEAMS_WORKER_NAME: 'agentteams.worker.name',
  AGENTTEAMS_INSTANCE_ID: 'agentteams.instance.id',
};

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
    process.stderr.write(`[${agentId || 'plugin'}] skip resource marker ${envName}: ${reason}\n`);
  } catch {
    // fail-open: resource marker collection must never block the host agent
  }
}

export function collectResourceAttributesFromEnv(env = process.env, opts = {}) {
  const agentId = opts.agentId || 'plugin';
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

export function spanAttributeEntries(raw) {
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

/**
 * Parse caller-supplied span attributes from legacy key=value pairs or a JSON object.
 * Returns top-level fields and an internal list of explicit attribute names.
 * Skip reserved, sensitive, oversized and malformed inputs without blocking the host.
 */
export function parseSpanAttributesFromEnv(env = process.env, opts = {}) {
  const agentId = opts.agentId || 'plugin';
  const envName = opts.envName || DEFAULT_SPAN_ATTRIBUTES_ENV;
  const allowInvocationIdentity = opts.allowInvocationIdentity === true;
  const out = {};

  const raw = env[envName];
  if (typeof raw !== 'string' || raw.length === 0) return out;

  // Only explicit custom fields qualify. Identity and automatic enrichment have separate rules.
  const keys = new Set();
  for (const [rawKey, rawValue] of spanAttributeEntries(raw)) {
    const key = rawKey.trim();
    const value = spanAttributeValue(key, rawValue);
    if (!key || !value || Object.hasOwn(Object.prototype, key)) continue;
    if (STRUCTURAL_KEYS.has(key) || /^(error|host|service)\./.test(key)) continue;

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

    if (isReservedSpanAttrKey(key)) {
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
    keys.add(key);
  }

  if (keys.size) out[INVOCATION_SPAN_KEYS] = [...keys];
  return out;
}

export function agentBaseFieldPatch(resourceAttributes = {}, opts = {}) {
  const nameField = opts.nameField || 'agentteams.worker.name';
  const agentName = resourceAttributes[nameField];
  return typeof agentName === 'string' && agentName.trim()
    ? { 'gen_ai.agent.name': agentName.trim() }
    : {};
}
