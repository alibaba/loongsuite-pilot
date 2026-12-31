import { describe, expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { CursorHistory } from '../../../../src/flushers/cursor-history.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

const message = (role: string, content: string) => ({ role, parts: [{ type: 'text', content }] });
const call = { role: 'assistant', parts: [{ type: 'tool_call', id: 'read', name: 'Read', arguments: {} }] };
const result = { role: 'tool', parts: [{ type: 'tool_call_response', id: 'read', response: 'file' }] };

function turn(id: number, extra = {}): AgentActivityEntry[] {
  const user = message('user', 'question-' + id);
  const records: AgentActivityEntry[] = [];
  const append = (name: AgentActivityEntry['event.name'], fields: Partial<AgentActivityEntry>) => records.push({
    'user.id': 'user', 'event.name': name, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.session.id': 'session',
    'gen_ai.turn.id': 'turn-' + id, 'event.id': id + '-' + records.length, trace_id: String(id).padStart(32, '0'),
    time_unix_nano: String(1700000000000 + id * 1000 + records.length) + '000000', ...fields, ...extra,
  });
  append('other', { 'gen_ai.input.messages_delta': [user] });
  for (const step of [1, 2]) {
    const common = { 'gen_ai.step.id': 'step-' + step, 'gen_ai.response.id': id + '-' + step };
    append('llm.request', { ...common, 'gen_ai.request.model': 'test',
      'gen_ai.input.messages_delta': step === 1 ? [user] : [call, result],
      'gen_ai.input.messages': step === 1 ? [user] : [user, call, result] });
    append('llm.response', { ...common, 'gen_ai.response.model': 'test',
      'gen_ai.response.finish_reasons': [step === 1 ? 'tool_calls' : 'stop'],
      'gen_ai.output.messages': step === 1 ? [call] : [message('assistant', 'answer-' + id)] });
  }
  return records;
}

describe('Cursor turn history', () => {
  it.each(['cursor-cli', 'cursor'])('extends only %s LLM inputs', async agent => {
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'test',
      endpoints: [{ name: 'test', endpoint: 'http://localhost:4318' }] }, undefined,
      () => ({ export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} }));
    const second = turn(2, { 'gen_ai.agent.type': agent });
    try {
      await flusher.sendBatch(turn(1, { 'gen_ai.agent.type': agent }));
      await flusher.sendBatch(second);
    } finally {
      await flusher.shutdown();
    }
    const inputs = (kind: string) => spans.filter(s => s.spanContext().traceId === second[0].trace_id
      && s.attributes['gen_ai.span.kind'] === kind).map(s => JSON.parse(String(s.attributes['gen_ai.input.messages'])));
    const current = message('user', 'question-2');
    const history = [message('user', 'question-1'), call, result, message('assistant', 'answer-1')];
    expect(inputs('LLM')).toEqual([[...history, current], [...history, current, call, result]]);
    expect(inputs('AGENT')).toEqual([[current]]);
    expect(second[1]['gen_ai.input.messages']).toEqual([current]);
  });

  it('uses completed transcript turns without retaining reasoning or subagent input', () => {
    const history = new CursorHistory();
    const first = turn(1);
    first[4]['gen_ai.turn.end'] = true;
    delete first[4]['gen_ai.response.finish_reasons'];
    const thought = message('assistant', 'hidden');
    thought.parts[0].type = 'reasoning';
    first[3]['gen_ai.input.messages'] = [message('user', 'first'), thought, call, result];
    first[4]['gen_ai.output.messages'] = [{ role: 'assistant', parts: [...thought.parts, ...message('assistant', 'done').parts] }];
    const child = turn(1, { 'gen_ai.agent.scope': 'subagent' });
    history.prepare([...first, ...child]);
    const next = history.prepare([...turn(2), ...child]);
    expect(next[1]['gen_ai.input.messages']).toEqual([
      message('user', 'first'), call, result, message('assistant', 'done'), message('user', 'question-2'),
    ]);
    expect(next.slice(-child.length)).toEqual(child);
  });

  it('isolates sessions, workspaces, private and out-of-order turns', () => {
    const history = new CursorHistory();
    history.prepare(turn(2));
    const mixed = turn(3);
    mixed[3]['gen_ai.session.id'] = 'foreign';
    for (const rows of [turn(1), turn(2), mixed, turn(3, { 'gen_ai.session.id': 'another' }),
      turn(4, { 'workspace.path': '/other' }), turn(4, { 'gen_ai.agent.type': 'cursor' }), turn(5, { 'gen_ai.input.messages': undefined })]) {
      expect(history.prepare(rows)).toEqual(rows);
    }
    expect(history.prepare(turn(6))).toEqual(turn(6));
  });

  it('keeps whole recent exchanges only', () => {
    const history = new CursorHistory();
    for (let i = 1; i <= 5; i++) history.prepare(turn(i));
    const messages = history.prepare(turn(6))[1]['gen_ai.input.messages'];
    expect(messages).toHaveLength(17);
    expect(Array.isArray(messages) && messages[0]).toEqual(message('user', 'question-2'));
    history.prepare(turn(7, { 'gen_ai.input.messages': [message('user', 'x'.repeat(65536))] }));
    expect(history.prepare(turn(8))).toEqual(turn(8));
  });
});
