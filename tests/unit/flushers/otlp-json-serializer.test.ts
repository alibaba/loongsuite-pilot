import { describe, expect, it } from 'vitest';
import { SpanKind, SpanStatusCode, createTraceState } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import {
  createReadableSpanToOtlpSpanJsonArray,
  parseOtlpSpanJsonRecord,
} from '../../../src/flushers/otlp-json-serializer.js';

function makeSpan() {
  const traceState = createTraceState('vendor=value');
  return {
    spanContext: () => ({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      traceFlags: 1,
      traceState,
    }),
    parentSpanId: 'c'.repeat(16),
    name: 'replay-span',
    kind: SpanKind.CLIENT,
    startTime: [1000, 123] as [number, number],
    endTime: [1001, 456] as [number, number],
    attributes: {
      'gen_ai.agent.type': 'claude-code',
      'gen_ai.request.model': 'test-model',
      'gen_ai.retry.count': 2,
      'gen_ai.cached': true,
      'gen_ai.tags': ['a', 'b'],
    },
    status: { code: SpanStatusCode.ERROR, message: 'upstream failed' },
    resource: new Resource({
      'service.name': 'test-pilot-claude-code',
      'gen_ai.agent.type': 'claude-code',
    }),
    events: [{
      name: 'exception',
      time: [1000, 500] as [number, number],
      attributes: { 'exception.type': 'TypeError' },
      droppedAttributesCount: 1,
    }],
    links: [{
      context: {
        traceId: 'd'.repeat(32),
        spanId: 'e'.repeat(16),
        traceFlags: 1,
        traceState,
      },
      attributes: { 'link.kind': 'upstream' },
      droppedAttributesCount: 2,
    }],
    duration: [1, 333] as [number, number],
    ended: true,
    instrumentationLibrary: { name: 'test-instrumentation', version: '1.2.3' },
    droppedAttributesCount: 3,
    droppedEventsCount: 4,
    droppedLinksCount: 5,
  };
}

describe('otlp-json-serializer', () => {
  it('round-trips a persisted failed-log span through the replay parser', () => {
    const [line] = createReadableSpanToOtlpSpanJsonArray([makeSpan() as any]);
    const persisted = JSON.parse(line);
    persisted._error = { code: 2, message: 'HTTP 503' };

    const restored = parseOtlpSpanJsonRecord(JSON.stringify(persisted));
    expect(restored).toBeDefined();
    const context = restored!.spanContext();
    expect(context.traceId).toBe('a'.repeat(32));
    expect(context.spanId).toBe('b'.repeat(16));
    expect(context.traceFlags).toBe(1);
    expect(context.traceState?.serialize()).toBe('vendor=value');
    expect(restored!.parentSpanId).toBe('c'.repeat(16));
    expect(restored!.name).toBe('replay-span');
    expect(restored!.kind).toBe(SpanKind.CLIENT);
    expect(restored!.startTime).toEqual([1000, 123]);
    expect(restored!.endTime).toEqual([1001, 456]);
    expect(restored!.duration).toEqual([1, 333]);
    expect(restored!.attributes).toEqual({
      'gen_ai.agent.type': 'claude-code',
      'gen_ai.request.model': 'test-model',
      'gen_ai.retry.count': 2,
      'gen_ai.cached': true,
      'gen_ai.tags': ['a', 'b'],
    });
    expect(restored!.status).toEqual({ code: SpanStatusCode.ERROR, message: 'upstream failed' });
    expect(restored!.resource.attributes).toEqual({
      'service.name': 'test-pilot-claude-code',
      'gen_ai.agent.type': 'claude-code',
    });
    expect(restored!.events).toHaveLength(1);
    expect(restored!.events[0]).toMatchObject({
      name: 'exception',
      time: [1000, 500],
      attributes: { 'exception.type': 'TypeError' },
      droppedAttributesCount: 1,
    });
    expect(restored!.links).toHaveLength(1);
    expect(restored!.links[0].context.traceId).toBe('d'.repeat(32));
    expect(restored!.links[0].context.traceState?.serialize()).toBe('vendor=value');
    expect((restored as any).instrumentationLibrary).toEqual({
      name: 'test-instrumentation',
      version: '1.2.3',
    });
    expect(restored!.droppedAttributesCount).toBe(3);
    expect(restored!.droppedEventsCount).toBe(4);
    expect(restored!.droppedLinksCount).toBe(5);
  });

  it('reconstructs legacy failed-log records that predate trace flags and instrumentation', () => {
    const legacy = {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      parentSpanId: 'invalid-parent',
      name: 'legacy-span',
      kind: 0,
      startTimeUnixNano: '1000000000000',
      endTimeUnixNano: '1001000000000',
      attributes: { 'gen_ai.agent.type': 'codex', unsupported: { nested: true } },
      status: { code: 0 },
      resource: { 'gen_ai.agent.type': 'codex' },
      events: [{ name: 'bad-event', timeUnixNano: 'not-a-time' }],
      links: [{ traceId: 'bad', spanId: 'also-bad' }],
    };

    const restored = parseOtlpSpanJsonRecord(JSON.stringify(legacy));
    expect(restored).toBeDefined();
    expect(restored!.spanContext().traceFlags).toBe(1);
    expect(restored!.parentSpanId).toBeUndefined();
    expect(restored!.attributes).toEqual({ 'gen_ai.agent.type': 'codex' });
    expect(restored!.events).toEqual([]);
    expect(restored!.links).toEqual([]);
    expect(restored!.startTime).toEqual([1000, 0]);
    expect(restored!.endTime).toEqual([1001, 0]);
    expect((restored as any).instrumentationLibrary).toEqual({ name: 'loongsuite-pilot' });
  });

  it.each([
    ['', 'empty'],
    ['not-json', 'malformed json'],
    ['[]', 'non-object'],
    [JSON.stringify({ traceId: 'bad', spanId: 'b'.repeat(16), name: 'x', startTimeUnixNano: '1', endTimeUnixNano: '2' }), 'bad trace id'],
    [JSON.stringify({ traceId: '0'.repeat(32), spanId: 'b'.repeat(16), name: 'x', startTimeUnixNano: '1', endTimeUnixNano: '2' }), 'zero trace id'],
    [JSON.stringify({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: '', startTimeUnixNano: '1', endTimeUnixNano: '2' }), 'missing name'],
    [JSON.stringify({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'x', startTimeUnixNano: 'bad', endTimeUnixNano: '2' }), 'bad start time'],
  ])('rejects malformed record: %s (%s)', (line, _label) => {
    expect(parseOtlpSpanJsonRecord(line)).toBeUndefined();
  });

  it('shares Resource instances through the replay resource cache', () => {
    const cache = new Map();
    const [line] = createReadableSpanToOtlpSpanJsonArray([makeSpan() as any]);
    const first = parseOtlpSpanJsonRecord(line, cache);
    const second = parseOtlpSpanJsonRecord(line, cache);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first!.resource).toBe(second!.resource);
  });

  it('keeps valid records serializable for the real OTLP exporter', () => {
    const [line] = createReadableSpanToOtlpSpanJsonArray([makeSpan() as any]);
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      traceFlags: 1,
      traceState: 'vendor=value',
      instrumentationLibrary: { name: 'test-instrumentation', version: '1.2.3' },
    });
  });
});
