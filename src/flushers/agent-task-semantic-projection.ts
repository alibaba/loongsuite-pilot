// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { SpanKind } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry } from '../types/index.js';
import { invocationSpanAttributeValueLimit } from '../normalization/agentcore-task-attributes.js';

const SEMANTIC_TASK_ID = 'gen_ai.task.id';
const MAIN_TASK_ID = 'agentcore.task_id';
const SUBTASK_ID = 'agentcore.subtask_id';

/** The standard namespace opts into implemented projections, not raw reserved attributes. */
export function agentTaskProjectionEnabled(prefixes: readonly string[]): boolean {
  return prefixes.includes('gen_ai.') || prefixes.includes('gen_ai.task.') || prefixes.includes(SEMANTIC_TASK_ID);
}

function validId(key: string, value: unknown): string | undefined {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id !== 'null' && id.length <= invocationSpanAttributeValueLimit(key) ? id : undefined;
}

function nestedAgent(attributes: Record<string, unknown>): boolean {
  const depth = attributes['gen_ai.agent.depth'];
  return attributes['gen_ai.agent.scope'] === 'subagent' || (typeof depth === 'number' && depth > 0)
    || Boolean(attributes['gen_ai.agent.parent.id'] || attributes['gen_ai.subagent.parent_tool_call.id']);
}

/** Only the managed invocation's uniquely attributable Task can be projected. */
export function resolveManagedAgentTaskId(records: readonly AgentActivityEntry[]): string | undefined {
  let main: string | undefined;
  let current: string | undefined;
  for (const record of records) {
    if (nestedAgent(record)) continue;
    const task = validId(MAIN_TASK_ID, record[MAIN_TASK_ID]);
    if (!task) continue;
    const subtask = record[SUBTASK_ID];
    const id = subtask == null || subtask === 'null' ? task : validId(SUBTASK_ID, subtask);
    if (!id || (current !== undefined && (current !== id || main !== task))) return undefined;
    main = task;
    current = id;
  }
  return current;
}

export function projectManagedAgentTaskId(spans: readonly ReadableSpan[], taskId: string, flatTurn: boolean): void {
  // The streamed converter only accepts flat turns. For batch output prove
  // this is the local turn's Agent below its ENTRY, not a remote Client span.
  const entries = flatTurn ? undefined : new Set(spans
    .filter(span => span.attributes['gen_ai.span.kind'] === 'ENTRY')
    .map(span => span.spanContext().spanId));
  for (const span of spans) {
    const attrs = span.attributes;
    if ((flatTurn || (span.parentSpanId !== undefined && entries?.has(span.parentSpanId)))
      && (span.kind === SpanKind.CLIENT || span.kind === SpanKind.INTERNAL)
      && attrs['gen_ai.span.kind'] === 'AGENT'
      && attrs['gen_ai.operation.name'] === 'invoke_agent'
      && !nestedAgent(attrs)
      && attrs[SEMANTIC_TASK_ID] === undefined) {
      // Legacy convertEventLogToTrace labels the local Agent invocation CLIENT.
      // Keep that export unchanged unless this invocation opts in and has a Task.
      if (span.kind === SpanKind.CLIENT) Object.assign(span, { kind: SpanKind.INTERNAL });
      attrs[SEMANTIC_TASK_ID] = taskId;
    }
  }
}
