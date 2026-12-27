import { describe, expect, it } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { TraceExporterLike } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

interface CapturedSpan extends ReadableSpan {
  attributes: Record<string, unknown>;
}

function makeConfig() {
  return {
    enabled: true,
    endpoints: [{ name: 'primary', endpoint: 'http://localhost:4318/v1/traces', headers: {} }],
    protocol: 'http/protobuf' as const,
    serviceName: 'session-alias-test',
    debug: false,
  };
}

function makeCapturingExporter(captured: CapturedSpan[]): TraceExporterLike {
  return {
    export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
      captured.push(...spans as CapturedSpan[]);
      callback({ code: ExportResultCode.SUCCESS });
    },
    shutdown: async () => {},
  };
}

function makeTurn(): AgentActivityEntry[] {
  const common = {
    'user.id': 'user-1',
    'gen_ai.session.id': 'session-1',
    'gen_ai.turn.id': 'turn-1',
    'gen_ai.agent.type': 'claude-code',
    'gen_ai.provider.name': 'anthropic',
  } as const;

  return [
    {
      ...common,
      time_unix_nano: '1700000000000000000',
      'event.id': 'request',
      'event.name': 'llm.request',
      'gen_ai.step.id': 'step-1',
      'gen_ai.response.id': 'response-1',
      'gen_ai.request.model': 'claude-test',
    },
    {
      ...common,
      time_unix_nano: '1700000001000000000',
      'event.id': 'response',
      'event.name': 'llm.response',
      'gen_ai.step.id': 'step-1',
      'gen_ai.response.id': 'response-1',
      'gen_ai.response.model': 'claude-test',
      'gen_ai.response.finish_reasons': ['stop'],
    },
  ];
}

async function convert(records: AgentActivityEntry[]): Promise<CapturedSpan[]> {
  const captured: CapturedSpan[] = [];
  const flusher = new OtlpTraceFlusher(
    makeConfig(),
    undefined,
    () => makeCapturingExporter(captured),
  );
  await flusher.sendBatch(records);
  await flusher.shutdown();
  return captured;
}

describe('OtlpTraceFlusher session alias attributes', () => {
  it('carries gen_ai.conversation.id and session.id on every exported span', async () => {
    const spans = await convert(makeTurn());
    const kinds = spans.map(span => String(span.attributes['gen_ai.span.kind'] ?? 'UNKNOWN'));

    // The turn fans out to more than just LLM/AGENT spans; ENTRY/STEP must be covered too.
    expect(spans.length).toBeGreaterThan(2);
    expect(kinds).toContain('ENTRY');
    for (const span of spans) {
      expect(span.attributes['gen_ai.session.id']).toBe('session-1');
      expect(span.attributes['gen_ai.conversation.id']).toBe('session-1');
      expect(span.attributes['session.id']).toBe('session-1');
    }
  });

  it('does not overwrite a conversation id a converter already set', async () => {
    const spans = await convert(makeTurn());
    const withConversation = spans.filter(span => span.attributes['gen_ai.conversation.id'] === 'session-1');

    // LLM/AGENT spans already derive gen_ai.conversation.id; the alias pass keeps it as-is.
    expect(withConversation.length).toBeGreaterThan(0);
    for (const span of withConversation) {
      expect(span.attributes['session.id']).toBe('session-1');
      expect(Object.keys(span.attributes).filter(key => key === 'gen_ai.conversation.id')).toHaveLength(1);
    }
  });

  it('adds no aliases when the session id is absent', async () => {
    const records = makeTurn();
    for (const record of records) delete record['gen_ai.session.id'];
    const spans = await convert(records);

    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.attributes['gen_ai.conversation.id']).toBeUndefined();
      expect(span.attributes['session.id']).toBeUndefined();
    }
  });
});
