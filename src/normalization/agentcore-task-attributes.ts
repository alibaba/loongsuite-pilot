// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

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

export function invocationSpanAttributeValueLimit(key: string): number {
  return key === DEPENDENCIES_KEY ? 16 * 1024 : 512;
}

/** DSH plugin records carry this Task snapshot next to the native event, not inside its payload. */
export function agentCoreTaskAttributes(record: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of TASK_ATTRIBUTE_KEYS) {
    const candidate = record[key];
    const value = typeof candidate === 'string' ? candidate.trim() : '';
    if (value && value.length <= invocationSpanAttributeValueLimit(key)) fields[key] = value;
  }
  return fields;
}
