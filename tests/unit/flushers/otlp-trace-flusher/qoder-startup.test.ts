import { describe, expect, it } from 'vitest';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ReservedSpanIdGenerator } from '../../../../src/flushers/span-id-reservation.js';
import { projectInvocationAttributes } from '../../../../assets/hooks/shared/invocation-attributes.mjs';
import { emitQoderStartup } from '../../../../src/flushers/qoder-startup.js';
import { buildCanonicalHookEntry } from '../../../../src/inputs/base/canonical-hook-record.js';

describe('Qoder startup OTLP spans', () => {
  it('uses the upstream parent on the input event, and keeps stable child ids on replay', async () => {
    const traceId = '1'.repeat(32), upstream = '2'.repeat(16);
    const base = { trace_id: traceId, 'gen_ai.agent.type': 'qoder-cli', 'gen_ai.task.id': '103',
      'gen_ai.session.id': 's1', 'gen_ai.turn.id': 't1', 'user.id': 'test' };
    const start = 1796962000000;
    const entries = [
      buildCanonicalHookEntry({ ...base, 'event.name': 'other', parent_span_id: upstream,
        'agent.qoder.startup.phases': [
          { step: 'command_tree.external_registry', start: start + 5, end: start + 3000, status: 'rejected' },
          { step: 'main.command_tree', start, end: start + 3000, status: 'resolved' },
          { step: 'run.first_session', start, end: start + 4000, status: 'resolved' },
        ] }, 'qoder-cli')!,
      buildCanonicalHookEntry({ ...base, 'event.name': 'llm.request' }, 'qoder-cli')!,
    ];
    const attributes = { 'memory.user_id': 'user-A', 'audit.attempt': 2, 'audit.enabled': false };
    projectInvocationAttributes(entries[0], attributes);
    entries[0]['audit.other'] = 'unmarked';
    projectInvocationAttributes(entries[1], { 'audit.llm_only': 'other' });
    const ids = new ReservedSpanIdGenerator();
    const out = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ idGenerator: ids, spanProcessors: [new SimpleSpanProcessor(out)] });
    try {
      const tracer = provider.getTracer('test');
      emitQoderStartup(entries, tracer, ids);
      emitQoderStartup(entries, tracer, ids);
      emitQoderStartup([entries[0], { ...entries[1], 'gen_ai.task.id': 'other' }], tracer, ids);
      await provider.forceFlush();
      const spans = out.getFinishedSpans();
      expect(spans).toHaveLength(6);
      for (const span of spans) {
        expect(span.attributes).toMatchObject(attributes);
        expect(span.attributes['audit.other']).toBeUndefined();
        expect(span.attributes['audit.llm_only']).toBeUndefined();
      }
      const [root, tree, registry] = spans;
      expect(root.parentSpanId).toBe(upstream);
      expect(tree.parentSpanId).toBe(root.spanContext().spanId);
      expect(registry.parentSpanId).toBe(tree.spanContext().spanId);
      expect(registry.status.code).toBe(2);
      expect(registry.attributes['gen_ai.task.id']).toBe('103');
      expect(spans.every(s => s.attributes['gen_ai.session.id'] === 's1')).toBe(true);
      expect(spans.every(s => s.spanContext().traceId === traceId)).toBe(true);
      expect(spans.slice(0,3).map(s => s.spanContext().spanId)).toEqual(spans.slice(3).map(s => s.spanContext().spanId));
    } finally { await provider.shutdown(); }
  });

  it('skips startup spans when a replayed event lacks a usable session ID', async () => {
    const entry = buildCanonicalHookEntry({
      'event.name': 'other', 'gen_ai.agent.type': 'qoder-cli', 'gen_ai.task.id': '103',
      trace_id: '1'.repeat(32), parent_span_id: '2'.repeat(16),
      'agent.qoder.startup.phases': [{ step: 'run.first_session', start: 1000, end: 2000, status: 'resolved' }],
    }, 'qoder-cli')!;
    const ids = new ReservedSpanIdGenerator();
    const out = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ idGenerator: ids, spanProcessors: [new SimpleSpanProcessor(out)] });
    try {
      const tracer = provider.getTracer('test');
      for (const session of [undefined, null, 42, '', '   ']) {
        const replayed = Object.assign({}, entry, { 'gen_ai.session.id': session });
        emitQoderStartup([replayed], tracer, ids);
      }
      await provider.forceFlush();
      expect(out.getFinishedSpans()).toHaveLength(0);
    } finally { await provider.shutdown(); }
  });
});
