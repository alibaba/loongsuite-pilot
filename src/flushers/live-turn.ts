// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { ExtendedTelemetryHandler } from '@loongsuite/otel-util-genai';
import type { AgentActivityEntry } from '../types/index.js';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';
import { prepareDelegatedTurn, prepareIndependentTurn } from './delegated-turn-converter.js';

/** Only producers with an explicit turn end, stable leaf IDs and a completed
 * step witness can publish before the final conversion. */
export function isLiveTurn(entry: AgentActivityEntry): boolean {
  return entry['gen_ai.agent.type'] === 'claude-code' && entry['agent.claude-code.collection'] === 'transcript-v1';
}

/** Convert only changed steps. Restore earlier input deltas once on the first
 * selected request, so every LLM gets the same history as at terminal flush. */
export function progressRecords(records: AgentActivityEntry[], from: number) {
  const steps = new Set<string>();
  const ready = new Set<string>();
  for (let i = from; i < records.length; i++) {
    const r = records[i];
    if (typeof r['agent.claude-code.step_complete'] !== 'boolean' || !r['gen_ai.step.id']) continue;
    steps.add(r['gen_ai.step.id']);
  }
  if (!steps.size) return;
  const selected: AgentActivityEntry[] = [];
  const history = [];
  let instructions: AgentActivityEntry['gen_ai.system_instructions'];
  for (const record of records) {
    const step = record['gen_ai.step.id'];
    if (record['event.name'] === 'other') selected.push(record);
    if (!step) continue;
    if (!steps.has(step)) {
      instructions = record['gen_ai.system_instructions'] ?? instructions;
      const delta = record['gen_ai.input.messages_delta'];
      if (record['event.name'] === 'llm.request' && Array.isArray(delta)) {
        for (const message of delta) history.push(message);
      }
      continue;
    }
    if (record['agent.claude-code.step_complete'] && record.parent_span_id) ready.add(record.parent_span_id);
    if (record['event.name'] === 'llm.request' && (history.length || instructions)) {
      const delta = record['gen_ai.input.messages_delta'];
      selected.push({ ...record,
        'gen_ai.system_instructions': record['gen_ai.system_instructions'] ?? instructions,
        'gen_ai.input.messages_delta': [...history, ...(Array.isArray(delta) ? delta : [])] });
      instructions = undefined;
      history.length = 0;
    } else selected.push(record);
  }
  return { selected, ready };
}

/** Reserve structural IDs before the SDK starts each span. Inline subagents
 * have their own context, even if their step rounds overlap the parent's. */
export function prepareLiveTurn(
  records: AgentActivityEntry[], handler: ExtendedTelemetryHandler, generator: ReservedSpanIdGenerator,
) {
  // Preserve native step IDs for reservations. Only the projection consumed
  // by the delegated converter uses the attachment hint on every record.
  const parent = records[0]['agent.claude-code.parent_tool_span'];
  const delegated = typeof parent === 'string' && /^[0-9a-f]{16}$/.test(parent)
    && records.every(r => r['agent.claude-code.parent_tool_span'] === parent);
  const independent = delegated
    ? prepareDelegatedTurn(records.map(r => ({ ...r, parent_span_id: parent })), handler, generator)
    : prepareIndependentTurn(records, handler, generator);
  const turn = records[0]['gen_ai.turn.id'];
  const steps = new Map<number, string>();
  for (const record of records) {
    if (!record.parent_span_id) continue;
    const round = record['gen_ai.step.id']?.match(/:s(\d+)$/);
    if (round) steps.set(Number(round[1]), record.parent_span_id);
  }
  const structuralId = (kind: string) =>
    createHash('sha256').update(JSON.stringify([turn, kind])).digest('hex').slice(0, 16);
  let rootAgent: unknown;
  const wrapped = new Proxy(independent.handler, {
    get(target, key) {
      if (key === 'startEntry') return (...args: Parameters<typeof handler.startEntry>) => {
        generator.reserve(structuralId('entry'));
        try { return target.startEntry(...args); } finally { generator.clear(); }
      };
      if (key === 'startInvokeAgent') return (...args: Parameters<typeof handler.startInvokeAgent>) => {
        if (rootAgent) return target.startInvokeAgent(...args);
        generator.reserve(structuralId('agent'));
        try {
          const agent = target.startInvokeAgent(...args);
          rootAgent = agent.contextToken;
          return agent;
        } finally { generator.clear(); }
      };
      if (key === 'startReactStep') return (...args: Parameters<typeof handler.startReactStep>) => {
        if (args[1] === rootAgent) generator.reserve(steps.get(args[0].round ?? -1));
        try { return target.startReactStep(...args); } finally { generator.clear(); }
      };
      return Reflect.get(target, key);
    },
  });
  return { records: independent.records, handler: wrapped,
    get removedEntryCount() { return independent.removedEntryCount; } };
}
