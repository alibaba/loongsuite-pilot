// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry } from '../types/index.js';

// DSH can reuse a call ID across steps. Pair the converter's copies by the
// reserved span ID before orphan filtering, then restore the native ID below.
export function prepareDshToolCalls(records: AgentActivityEntry[]): void {
  // An ambiguous batch can have a reserved call but no matching result.
  // Rewriting just that call would pair its result with a different call.
  const paired = new Set(records.filter(r => r['event.name'] === 'tool.result').map(r => r.span_id));
  for (const record of records) {
    if (record.span_id && paired.has(record.span_id) && (record['event.name'] === 'tool.call' || record['event.name'] === 'tool.result')) {
      record['gen_ai.tool.call.id'] = record.span_id;
    }
  }
}

export function enrichDshDelegations(
  records: AgentActivityEntry[], spans: ReadableSpan[], hierarchyKeys: readonly string[],
): void {
  const terminal = records.find(r => r['gen_ai.turn.end'] && r['gen_ai.agent.parent.id']);
  const calls = new Map<string, AgentActivityEntry>();
  for (const record of records) {
    if (record.span_id && record['gen_ai.tool.call.id'] && (!calls.has(record.span_id) || record['gen_ai.agent.invocation.id'])) {
      calls.set(record.span_id, record);
    }
  }
  if (!terminal?.['error.type'] && !calls.size) return;
  for (const span of spans) {
    const kind = span.attributes['gen_ai.span.kind'];
    if (terminal?.['error.type'] && (kind === 'AGENT' || kind === 'ENTRY')) {
      // An interruption before the first response leaves only metadata.
      // The converter skips these records when resolving turn identity.
      for (const key of ['gen_ai.session.id', ...hierarchyKeys]) {
        const value = terminal[key];
        if (typeof value === 'string' || typeof value === 'number') span.attributes[key] ??= value;
      }
      span.attributes['error.type'] = terminal['error.type'];
      Object.assign(span.status, { code: SpanStatusCode.ERROR });
    }
    if (kind !== 'TOOL') continue;
    const call = calls.get(span.spanContext().spanId);
    if (!call) continue;
    for (const key of ['gen_ai.tool.call.id', 'gen_ai.agent.invocation.id', 'gen_ai.agent.peer.id']) {
      const value = call[key];
      if (typeof value === 'string') span.attributes[key] = value;
    }
  }
}
