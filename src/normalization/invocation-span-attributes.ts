// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { isReservedKey } from './global-attributes.js';

// Producer transport only. Retained by the turn journal, omitted from every log output.
export const INVOCATION_SPAN_KEYS = 'agent.pilot.invocation.span_keys';
const SENSITIVE_NAME = /(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE)([_.-]|$)|^(API_KEY|API_HEADER)$/i;
const STRUCTURAL_KEYS = new Set([
  'prototype', 'span_id', 'parent_span_id', 'resourceAttributes',
  'attributes', 'workspace_roots', 'tool.result.status', 'sessionId', 'agentType', 'actionType',
]);
const DEPENDENCIES_KEY = 'agentcore.subtask_depends_on';
const TASK_ATTRIBUTE_KEYS = [
  'agentcore.task_id',
  'agentcore.subtask_id',
  'agentcore.task_name',
  'agentcore.subtask_name',
  'agentcore.delegated_from_task_id',
  'agentcore.delegated_from_subtask_id',
  DEPENDENCIES_KEY,
] as const;

export function isInvocationAttribute(key: string, value: unknown): value is string {
  return !!key && !isReservedKey(key) && !SENSITIVE_NAME.test(key) && !Object.hasOwn(Object.prototype, key)
    && typeof value === 'string' && !!value.trim()
    && value.length <= (key === DEPENDENCIES_KEY ? 16 * 1024 : 512);
}

export function invocationSpanKeys(record: Record<string, unknown>): string[] {
  const keys = record[INVOCATION_SPAN_KEYS];
  if (!Array.isArray(keys)) return [];
  return keys.filter(key => typeof key === 'string' && Object.hasOwn(record, key)
    && !STRUCTURAL_KEYS.has(key) && !/^(error|host|service)\./.test(key)
    && isInvocationAttribute(key, record[key]));
}

/** Narrow readers (Pi, DSH and Qoder) must not copy arbitrary native fields. */
export function invocationFields(record: Record<string, unknown>): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  const keys = invocationSpanKeys(record);
  if (keys.length) fields[INVOCATION_SPAN_KEYS] = keys;
  // Keep unmarked task records from older producers available for prefix-based export.
  for (const key of [...TASK_ATTRIBUTE_KEYS, ...keys]) {
    const value = record[key];
    if (isInvocationAttribute(key, value)) fields[key] = value;
  }
  return fields;
}
