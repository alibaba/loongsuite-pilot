import { describe, expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { parseTaskContext } from '../../../../assets/hooks/shared/task-context.mjs';
import { buildCanonicalHookEntry } from '../../../../src/inputs/base/canonical-hook-record.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';

const task = {
  'gen_ai.task.id': '103',
  'autowonder.tenant.id': '7',
  'autowonder.task.type': 'workitem',
  'gen_ai.task.name': '实现登录,接口=一',
  'gen_ai.task.main_task.id': '100',
  'gen_ai.task.reference_task_ids': ['101', '101'],
  'gen_ai.task.reference_task_types': ['delegated_by', 'depends_on'],
};

describe('Qoder invocation task context', () => {
  it('rejects malformed, oversized and unrelated attributes without opening generic gen_ai passthrough', () => {
    for (const raw of ['', 'bad', 'null', '{}', '{"gen_ai.task.name":"x"}', 'x'.repeat(20000)]) {
      expect(parseTaskContext(raw)).toEqual({});
    }
    expect(parseTaskContext(JSON.stringify({
      ...task, 'gen_ai.user.id': 'spoof', 'autowonder.private': 'ignored', token: 'bad',
    }))).toEqual(task);
    const id = { 'gen_ai.task.id': 'one' };
    expect(parseTaskContext(JSON.stringify(id))).toEqual(id);
    for (const types of [['depends_on'], ['', ''], [null, 'typed']]) {
      const parsed = parseTaskContext(JSON.stringify({ ...task, 'gen_ai.task.reference_task_types': types }));
      expect(parsed['gen_ai.task.reference_task_types']).toBeUndefined();
    }
    const empty = parseTaskContext(JSON.stringify({ ...task, 'gen_ai.task.reference_task_ids': [] }));
    expect(empty['gen_ai.task.reference_task_ids']).toEqual([]);
    expect(empty['gen_ai.task.reference_task_types']).toBeUndefined();
  });

  it('exports repeated IDs and aligned arrays on all spans without leaking to the next turn', async () => {
    const spans: ReadableSpan[] = [];
    const out = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'pilot-test',
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({ export(batch, done) { spans.push(...batch); done({ code: 0 }); }, shutdown: async () => {} }));
    try {
      const conflicts: Record<number, Record<string, string>> = {
        3: { 'gen_ai.task.id': 'other' },
        4: { 'autowonder.tenant.id': '8' },
        5: { 'autowonder.task.type': 'scheduled_task_run' },
      };
      for (const turn of [1, 2, 3, 4, 5]) {
        const entries = ['other', 'llm.request', 'llm.response'].map((event, i) => buildCanonicalHookEntry({
          'gen_ai.session.id': 'shared', 'gen_ai.agent.type': 'qoder-cli', 'event.name': event,
          'event.id': String(i), 'gen_ai.turn.id': 't' + turn, 'gen_ai.step.id': 's' + turn,
          'gen_ai.request.id': 'r' + turn, 'gen_ai.response.id': 'r' + turn,
          'gen_ai.response.finish_reasons': ['stop'], 'gen_ai.request.model': 'test',
          trace_id: String(turn).padStart(32, '0'), time_unix_nano: String(1788220800000 + i) + '000000',
          ...(turn === 2 ? {} : task), ...(i === 1 ? conflicts[turn] : {}),
        }, 'qoder-cli')!);
        expect(entries.every(Boolean)).toBe(true);
        await out.sendBatch(entries);
      }
    } finally { await out.shutdown(); }
    expect(new Set(spans.map(s => s.spanContext().traceId)).size).toBe(5);
    for (const span of spans) {
      if (span.spanContext().traceId.endsWith('1')) expect(span.attributes).toMatchObject(task);
      else {
        expect(span.attributes['gen_ai.task.id']).toBeUndefined();
        expect(span.attributes['autowonder.tenant.id']).toBeUndefined();
        expect(span.attributes['autowonder.task.type']).toBeUndefined();
      }
      expect(span.resource.attributes['gen_ai.task.id']).toBeUndefined();
    }
  });
});
