import { ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { ExtendedTelemetryHandler } from '@loongsuite/otel-util-genai';
import type { AgentActivityEntry } from '../types/index.js';
import { isHermesAuxiliary } from '../normalization/hermes-auxiliary.js';
import { prepareDelegatedTurn } from './delegated-turn-converter.js';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';

export function prepareHermesTurn(
  records: AgentActivityEntry[], handler: ExtendedTelemetryHandler, generator: ReservedSpanIdGenerator,
) {
  const first = records[0];
  if (first && isHermesAuxiliary(first)) {
    const { trace_id: traceId, parent_span_id: spanId } = first;
    if (typeof traceId === 'string' && /^(?!0{32}$)[0-9a-f]{32}$/.test(traceId)
      && typeof spanId === 'string' && /^(?!0{16}$)[0-9a-f]{16}$/.test(spanId)
      && records.every(r => r.parent_span_id === spanId && r.trace_id === traceId && isHermesAuxiliary(r))) {
      // The original ENTRY may already be exported. Pass its context directly
      // to the normal LLM converter without inventing another user turn/step.
      const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED });
      let removed = 0;
      const wrapped = new Proxy(handler, {
        get(target, key) {
          if (key === 'startEntry' || key === 'startInvokeAgent' || key === 'startReactStep') {
            return (inv: { contextToken?: typeof parent }) => {
              removed++;
              inv.contextToken = parent;
              return inv;
            };
          }
          if (key === 'stopEntry' || key === 'stopInvokeAgent' || key === 'stopReactStep') return (inv: unknown) => inv;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return { records, handler: wrapped, get removedEntryCount() { return removed; } };
    }
  }

  const prepared = prepareDelegatedTurn(records, handler, generator);
  const input = records.find(r => r['agent.hermes.hook'] === 'turn_start' && r['gen_ai.agent.scope'] !== 'subagent');
  if (!input?.span_id) return prepared;
  // The plugin publishes this identity before the first provider call. Do
  // not hold the main turn open waiting for optional background work.
  const wrapped = new Proxy(prepared.handler, {
    get(target, key) {
      if (key === 'startEntry') return (...args: Parameters<typeof handler.startEntry>) => {
        generator.reserve(input.span_id);
        try { return target.startEntry(...args); } finally { generator.clear(); }
      };
      return Reflect.get(target, key);
    },
  });
  return { records: prepared.records, handler: wrapped, get removedEntryCount() { return prepared.removedEntryCount; } };
}
