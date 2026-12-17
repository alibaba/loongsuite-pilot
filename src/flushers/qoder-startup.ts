import { createHash } from 'node:crypto';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';
import { ROOT_CONTEXT, SpanStatusCode, TraceFlags, isSpanContextValid, trace, type Span, type Tracer } from '@opentelemetry/api';
import { startupPhases, type QoderStartupPhase } from '../../assets/hooks/shared/qoder-startup.mjs';
import { projectedInvocationAttributeKeys } from '../../assets/hooks/shared/invocation-attributes.mjs';
import { taskAttributes } from '../../assets/hooks/shared/resource-context.mjs';
import type { AgentActivityEntry } from '../types/index.js';

export function emitQoderStartup(
  records: AgentActivityEntry[], tracer: Tracer, ids: ReservedSpanIdGenerator, labelKeys: readonly string[] = [],
): void {
  const input = records.find(r => Array.isArray(r['agent.qoder.startup.phases']));
  if (!input || !input.trace_id || !input.parent_span_id) return;
  const sessionId = input['gen_ai.session.id'];
  if (typeof sessionId !== 'string' || !sessionId.trim()) return;
  const task = taskAttributes(input);
  if (!task['gen_ai.task.id'] || records.some(r => r['gen_ai.task.id'] !== input['gen_ai.task.id']
    || r['autowonder.tenant.id'] !== input['autowonder.tenant.id']
    || r['gen_ai.session.id'] !== sessionId
    || r['autowonder.task.type'] !== input['autowonder.task.type'] || r.trace_id !== input.trace_id
    || (r['event.name'] === 'other' && r.parent_span_id && r.parent_span_id !== input.parent_span_id))) return;
  const upstream = { traceId: input.trace_id, spanId: input.parent_span_id, traceFlags: TraceFlags.SAMPLED, isRemote: true };
  if (!isSpanContextValid(upstream)) return;
  // Startup bypasses the converter. Only use fields admitted on the owning input.
  const labels: Record<string, string | number | boolean> = {};
  for (const key of labelKeys) {
    const value = input[key];
    if (typeof value === 'string') labels[key] = value;
  }
  for (const key of projectedInvocationAttributeKeys(input)) {
    const value = input[key];
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      labels[key] = value;
    }
  }
  const parent = trace.setSpanContext(ROOT_CONTEXT, upstream);
  const created = new Map<string, { phase: QoderStartupPhase; span: Span }>();
  // Parent operations finish after their children in the native log.
  const raw = input['agent.qoder.startup.phases'] as unknown[];
  if (raw.length > 64) return;
  const phases = raw.filter((v): v is QoderStartupPhase => {
    if (!v || typeof v !== 'object') return false;
    const p = v as QoderStartupPhase;
    return startupPhases.has(p.step) && Number.isSafeInteger(p.start) && Number.isSafeInteger(p.end)
      && p.start > 0 && p.end > p.start && (p.status === 'resolved' || p.status === 'rejected');
  });
  // Definitions list parents before children, even when a millisecond clock
  // gives a child exactly the same start and end as its parent.
  const order = [...startupPhases.keys()];
  phases.sort((a, b) => a.start - b.start || b.end - a.end || order.indexOf(a.step) - order.indexOf(b.step));
  for (const phase of phases) {
    const def = startupPhases.get(phase.step)!;
    const outer = def.parent && created.get(def.parent);
    const context = outer && phase.start >= outer.phase.start && phase.end <= outer.phase.end
      ? trace.setSpan(parent, outer.span) : parent;
    // The native run can be read again after a cursor reset or collector restart.
    const id = createHash('sha256').update(JSON.stringify([upstream.traceId, upstream.spanId,
      sessionId, phase.step, phase.start, phase.end])).digest('hex').slice(0, 16);
    ids.reserve(id);
    let span: Span;
    try {
      span = tracer.startSpan('qoder.startup.' + def.name, {
        startTime: phase.start,
        attributes: { ...labels, ...task, 'gen_ai.session.id': sessionId, 'qoder.startup.step': phase.step },
      }, context);
    } finally {
      ids.clear();
    }
    if (phase.status === 'rejected') span.setStatus({ code: SpanStatusCode.ERROR });
    span.end(phase.end);
    created.set(phase.step, { phase, span });
  }
}
