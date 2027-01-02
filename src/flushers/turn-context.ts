// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import type { EventLogRecord } from '@loongsuite/otel-util-genai';

export function validId(value: unknown, length: 16 | 32): value is string {
  return typeof value === 'string' && value.length === length
    && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
}

/** Match the util converter's turn grouping and upstream-parent semantics. */
export function independentTraceIds(records: EventLogRecord[]): Set<string> {
  const turns = new Map<string, { traceId?: string; upstream: boolean }>();
  for (const record of records) {
    const turn = record['gen_ai.turn.id'];
    const session = record['gen_ai.session.id'];
    const key = typeof turn === 'string' && turn ? `turn:${turn}`
      : typeof session === 'string' && session ? `session:${session}` : '__no_turn__';
    let group = turns.get(key);
    if (!group) { group = { upstream: false }; turns.set(key, group); }
    if (!group.traceId && validId(record.trace_id, 32)) group.traceId = record.trace_id;
    // LLM/TOOL parent_span_id fields describe internal edges, not an upstream
    // ENTRY parent. A real upstream id of 000...001 must also be preserved.
    if (record['event.name'] === 'other' && validId(record.parent_span_id, 16)) group.upstream = true;
  }
  const roots = new Set<string>();
  const linked = new Set<string>();
  for (const group of turns.values()) {
    if (group.traceId) (group.upstream ? linked : roots).add(group.traceId);
  }
  // Be conservative if several turns reuse a trace id with mixed provenance.
  for (const id of linked) roots.delete(id);
  return roots;
}
