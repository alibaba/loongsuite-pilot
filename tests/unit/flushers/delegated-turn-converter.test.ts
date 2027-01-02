// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { convertEventLogToTrace, ExtendedTelemetryHandler } from '@loongsuite/otel-util-genai';
import { prepareIndependentTurn } from '../../../src/flushers/delegated-turn-converter.js';
import { ReservedSpanIdGenerator } from '../../../src/flushers/span-id-reservation.js';

it.each(['turn', 'session'])('scopes an explicit parent without a trace id to its %s in a mixed batch', async group => {
  const upstream = '0000000000000001';
  const linked = 'a'.repeat(32);
  const standalone = 'b'.repeat(32);
  function records(id: string, traceId: string, parent?: string) {
    const base = {
      'gen_ai.session.id': group === 'session' ? id : 'shared-session',
      'gen_ai.turn.id': group === 'turn' ? id : undefined,
      'gen_ai.agent.type': 'claude-code',
    };
    const model = { ...base, trace_id: traceId, 'gen_ai.step.id': id, 'gen_ai.response.id': id, 'gen_ai.request.model': 'test' };
    return [
      { ...base, 'event.name': 'other', time_unix_nano: '1000000', parent_span_id: parent },
      { ...model, 'event.name': 'llm.request', time_unix_nano: '2000000' },
      { ...model, 'event.name': 'llm.response', time_unix_nano: '3000000', 'gen_ai.response.finish_reasons': ['stop'] },
    ];
  }

  const exporter = new InMemorySpanExporter();
  const idGenerator = new ReservedSpanIdGenerator();
  const provider = new BasicTracerProvider({ idGenerator, spanProcessors: [new SimpleSpanProcessor(exporter)] });
  try {
    const handler = new ExtendedTelemetryHandler({ tracerProvider: provider });
    const batch = [...records('a', linked, upstream), ...records('b', standalone)];
    const prepared = prepareIndependentTurn(batch, handler, idGenerator);
    convertEventLogToTrace(prepared.records, { handler: prepared.handler });
    await provider.forceFlush();
    const entries = exporter.getFinishedSpans().filter(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(entries).toHaveLength(2);
    expect(entries.find(span => span.spanContext().traceId === linked)!.parentSpanId).toBe(upstream);
    expect(entries.find(span => span.spanContext().traceId === standalone)!.parentSpanId).toBeUndefined();
  } finally { await provider.shutdown(); }
});
