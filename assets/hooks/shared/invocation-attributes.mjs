// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';

// Producer-only carrier. A trusted adapter snapshots it at its native invocation
// boundary; the collector projects only admitted scalars, not this object.
export const INVOCATION_ATTRIBUTES_FIELD = 'pilot.invocation.attributes';
// In-process transport. Neither symbol is emitted in JSONL or passed to OTLP.
export const INVOCATION_MESSAGE_ID_FIELD = Symbol.for('loongsuite.pilot.invocation.messageId');
const NATIVE_REQUEST_ATTRIBUTES = Symbol.for('loongsuite.pilot.invocation.nativeRequestAttributes');
const PROJECTED_INVOCATION_KEYS = Symbol.for('loongsuite.pilot.invocation.attributeKeys');
const MAX_ATTRIBUTES = 32;
const MAX_ENCODED_BYTES = 16 * 1024;
const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const SENSITIVE = /(^|[_.-])(?:token|secret|password|credential|cookie|authorization|api[_.-]?key|api[_.-]?header)([_.-]|$)/i;
const RESERVED = /^(?:(?:agent|cost|error|event|gen_ai|git|host|observed|otel|pilot|process|resource|response|service|session|step|tool|trace|turn|usage|user|workspace)[_.-]|attributes$|resourceattributes$|parent_span_id$|span_id$|time_unix_nano$|constructor$|prototype$)/i;

export function isInvocationAttributeKey(key) {
  return typeof key === 'string' && KEY.test(key) && !RESERVED.test(key) && !SENSITIVE.test(key);
}

export function nativeInvocationMessageId(record) { return record[INVOCATION_MESSAGE_ID_FIELD]; }
export function copyNativeInvocationMessageId(record, entry) {
  const id = nativeInvocationMessageId(record);
  if (typeof id === 'string') entry[INVOCATION_MESSAGE_ID_FIELD] = id;
}

export function projectedInvocationAttributeKeys(entry) {
  return entry[PROJECTED_INVOCATION_KEYS] ?? [];
}

/** Reattach provenance only from Pilot's private journal, never from an Input
 * record. Values have already been admitted and may have since been masked. */
export function restoreProjectedInvocationAttributeKeys(entry, keys) {
  if (!Array.isArray(keys)) return;
  const restored = new Set();
  for (const key of keys) {
    if (!isInvocationAttributeKey(key) || !Object.hasOwn(entry, key)) continue;
    const value = entry[key];
    if (typeof value === 'string' || typeof value === 'boolean'
      || (typeof value === 'number' && Number.isFinite(value))) restored.add(key);
  }
  if (restored.size) entry[PROJECTED_INVOCATION_KEYS] = [...restored];
}

/** Strict policy for a single, already-associated native invocation. An empty
 * object is a valid snapshot. Invalid inputs never become partial attribution. */
export function parseInvocationAttributes(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new Error('invocation attributes must be a JSON object');
  }
  const entries = Object.entries(input);
  if (entries.length > MAX_ATTRIBUTES) throw new Error('too many invocation attributes');
  for (const [key, value] of entries) {
    if (!KEY.test(key)) throw new Error('invalid span attribute key');
    if (RESERVED.test(key) || SENSITIVE.test(key)) throw new Error('span attribute key is not allowed');
    if (!((typeof value === 'string' && value.length > 0 && value.length <= 512)
      || typeof value === 'boolean'
      || (typeof value === 'number' && Number.isFinite(value)
        && (!Number.isInteger(value) || Number.isSafeInteger(value))))) {
      throw new Error('invalid invocation attribute value');
    }
  }
  const attributes = Object.fromEntries(entries);
  if (Buffer.byteLength(JSON.stringify(attributes)) > MAX_ENCODED_BYTES) {
    throw new Error('invocation attributes exceed encoded size limit');
  }
  return attributes;
}

/** Project admitted fields after native schema normalization, before masking and
 * output. A malformed producer record or collision cannot override native data. */
export function projectInvocationAttributes(entry, input) {
  if (input === undefined) return;
  let attributes;
  try { attributes = parseInvocationAttributes(input); } catch { return; }
  const keys = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (entry[key] === undefined) {
      entry[key] = value;
      keys.push(key);
    }
  }
  if (keys.length) entry[PROJECTED_INVOCATION_KEYS] = [...new Set([...projectedInvocationAttributeKeys(entry), ...keys])];
}

const NATIVE_ID_SEPARATOR = '~pilot-v1~';
const NATIVE_ID_CAPSULE_MAX_LENGTH = 2048;
const BASE_ID = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'opencode-message': /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
  'mimo-message': /^msg_g[0-9a-f]{26}$/,
};
const BASE_ID_SIZE = { uuid: 36, 'opencode-message': 30, 'mimo-message': 31 };
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Bounded UUID carrier for producers that have to relay a native ID to the collector. */
export function retainNativeUuidRequestId(value) {
  return typeof value === 'string'
    && value.length <= BASE_ID_SIZE.uuid + NATIVE_ID_SEPARATOR.length + NATIVE_ID_CAPSULE_MAX_LENGTH
    && value.startsWith(NATIVE_ID_SEPARATOR, BASE_ID_SIZE.uuid)
    && BASE_ID.uuid.test(value.slice(0, BASE_ID_SIZE.uuid)) ? value : undefined;
}

// Hash the full native ID so distinct IDs do not collapse to the same prefix.
function opaqueNativeId(value) {
  return 'pilot-' + createHash('sha256').update(value).digest('hex');
}

/** Hermes uses colon-separated IDs derived from its native task_id. Normalize
 * the complete reporting ID (including parent references) without changing
 * any native lifecycle/trace identity or trying to read attributes from them. */
export function opaqueIdentityWithEmbeddedRequestId(value) {
  if (!value.includes(NATIVE_ID_SEPARATOR)) return value;
  if (value.split(':').some(part => part.startsWith(NATIVE_ID_SEPARATOR, BASE_ID_SIZE.uuid)
    && BASE_ID.uuid.test(part.slice(0, BASE_ID_SIZE.uuid)))) return opaqueNativeId(value);
  return value;
}

/** Decode only an adapter's verified native request ID, never prompt text or
 * arbitrary event fields. A recognized but invalid carrier remains opaque. */
export function readNativeIdInvocationAttributes(nativeId, kind = 'uuid') {
  if (!Object.hasOwn(BASE_ID, kind)) return undefined;
  const baseSize = BASE_ID_SIZE[kind];
  if (typeof nativeId !== 'string' || !nativeId.startsWith(NATIVE_ID_SEPARATOR, baseSize)
    || !BASE_ID[kind].test(nativeId.slice(0, baseSize))) return undefined;

  const id = opaqueNativeId(nativeId);
  const offset = baseSize + NATIVE_ID_SEPARATOR.length;
  if (nativeId.length > offset + NATIVE_ID_CAPSULE_MAX_LENGTH) return { id };

  const payload = nativeId.slice(offset);
  if (!BASE64URL.test(payload)) return { id };
  try {
    const bytes = Buffer.from(payload, 'base64url');
    if (bytes.toString('base64url') !== payload) return { id };
    return { id, attributes: parseInvocationAttributes(JSON.parse(utf8.decode(bytes))) };
  } catch {
    return { id };
  }
}

// Keep this provenance distinct from registry output. A reprocessed registry
// row must still honor its configured namespace and lookup policy.
export function hasNativeRequestInvocationAttributes(entry) {
  return entry[NATIVE_REQUEST_ATTRIBUTES] === true;
}

export function projectNativeRequestInvocationAttributes(entry, input) {
  entry[NATIVE_REQUEST_ATTRIBUTES] = true;
  projectInvocationAttributes(entry, input);
}

/** Qoder's transcript collector supplies the UUID of the real user row,
 * never of a synthetic/tool message. Keep plain IDs available for legacy joins. */
export function attachNativeMessageInvocationAttributes(record, entry) {
  const capsule = readNativeIdInvocationAttributes(nativeInvocationMessageId(record));
  if (!capsule) {
    copyNativeInvocationMessageId(record, entry);
    return;
  }
  projectNativeRequestInvocationAttributes(entry, capsule.attributes);
}
