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

export function agentBaseFieldPatch(resourceAttributes = {}, opts = {}) {
  const nameField = opts.nameField || 'agentteams.worker.name';
  const agentName = resourceAttributes[nameField];
  return typeof agentName === 'string' && agentName.trim()
    ? { 'gen_ai.agent.name': agentName.trim() }
    : {};
}

// Keep decoding in sync with hooks/shared/resource-context.mjs. Plugins deploy separately.
export function spanAttributeEntries(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  if (/^\s*(?:\{|\[)/.test(raw)) {
    if (raw.length > 16384) return [];
    try {
      const fields = JSON.parse(raw);
      return fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.entries(fields) : [];
    } catch {
      // Never reinterpret pieces of malformed JSON as comma-separated labels.
      return [];
    }
  }
  const pairs = [];
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx > 0) pairs.push([pair.slice(0, idx), pair.slice(idx + 1)]);
  }
  return pairs;
}
