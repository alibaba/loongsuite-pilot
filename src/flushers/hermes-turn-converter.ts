import { ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import type { ExtendedTelemetryHandler } from '@loongsuite/otel-util-genai';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry } from '../types/index.js';
import { isHermesAuxiliary } from '../normalization/hermes-auxiliary.js';
import { prepareDelegatedTurn } from './delegated-turn-converter.js';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';

// Auxiliary attempts are exported independently. The final native marker
// carries the usage of already completed AGENT/TOOL children across batches.
export function addHermesAuxiliaryUsage(records: AgentActivityEntry[], spans: ReadableSpan[]): void {
  const end = records.at(-1);
  if (end?.['agent.hermes.hook'] !== 'turn_end') return;
  const usage = end['agent.hermes.auxiliary_usage'];
  if (!usage || typeof usage !== 'object') return;
  const agent = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT'
    && s.spanContext().spanId === end['agent.hermes.agent_span_id']);
  if (!agent) return;
  for (const suffix of ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read.input_tokens', 'cache_creation.input_tokens']) {
    const key = 'gen_ai.usage.' + suffix;
    const value = (usage as Record<string, unknown>)[key];
    const current = agent.attributes[key] ?? 0;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && typeof current === 'number') {
      agent.attributes[key] = current + value;
    }
  }
}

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
  // A compression can finish while the native turn is still open. Only
  // reserve the top-level agent, never any subsequent nested invocation.
  let agentSpanId = input['agent.hermes.agent_span_id'];
  // The plugin publishes this identity before the first provider call. Do
  // not hold the main turn open waiting for optional background work.
  const wrapped = new Proxy(prepared.handler, {
    get(target, key) {
      if (key === 'startEntry') return (...args: Parameters<typeof handler.startEntry>) => {
        generator.reserve(input.span_id);
        try { return target.startEntry(...args); } finally { generator.clear(); }
      };
      if (key === 'startInvokeAgent' && agentSpanId) return (...args: Parameters<typeof handler.startInvokeAgent>) => {
        generator.reserve(agentSpanId);
        agentSpanId = undefined;
        try { return target.startInvokeAgent(...args); } finally { generator.clear(); }
      };
      return Reflect.get(target, key);
    },
  });
  return { records: prepared.records, handler: wrapped, get removedEntryCount() { return prepared.removedEntryCount; } };
}
