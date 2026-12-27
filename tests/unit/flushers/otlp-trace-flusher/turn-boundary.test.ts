import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import { TurnBoundaryProcessor } from '../../../../src/normalization/turn-boundary-processor.js';

vi.mock('@loongsuite/otel-util-genai', () => ({
  convertEventLogToTrace: vi.fn(() => ({ traceIds: [], spanCount: 0, warnings: [] })),
  ExtendedTelemetryHandler: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../../../src/flushers/otlp-http-trace-exporter.js', () => ({
  OTLPTraceExporter: vi.fn().mockImplementation(() => ({
    export: vi.fn((_spans, cb) => cb({ code: 0 })),
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
}));

function makeConfig() {
  return {
    enabled: true,
    endpoints: [{ name: 'primary', endpoint: 'http://localhost:4318', headers: { 'x-test': '1' } }],
    protocol: 'http/protobuf' as const,
    serviceName: 'test-pilot',
  };
}

function makeEntry(overrides: Record<string, unknown> = {}): AgentActivityEntry {
  return {
    'event.name': 'llm.response',
    'gen_ai.agent.type': 'claude-code',
    'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    ...overrides,
  } as unknown as AgentActivityEntry;
}

describe('OtlpTraceFlusher - turn boundary detection', () => {
  let flusher: OtlpTraceFlusher;

  beforeEach(() => {
    flusher = new OtlpTraceFlusher(makeConfig());
  });

  afterEach(async () => {
    await flusher.shutdown();
  });

  it('caps completed Antigravity buffers that still have pending planners and releases them on cancellation', async () => {
    const turn = (index: number, fields: Record<string, unknown>) => makeEntry({
      'gen_ai.agent.type': 'antigravity',
      'gen_ai.session.id': `session-${index}`,
      'gen_ai.turn.id': `turn-${index}`,
      ...fields,
    });
    const pending = () => flusher.getTraceRuntimeSnapshot()
      .find(row => row.agent_type === 'antigravity')?.pending_buffers;
    const indices = Array.from({ length: 71 }, (_, index) => index);
    await flusher.sendBatch(indices.flatMap(index => [
      turn(index, {
        'gen_ai.response.id': `pending-${index}`,
        'gen_ai.turn.end': false,
        'agent.antigravity.planner_pending': true,
      }),
      turn(index, {
        'gen_ai.response.id': `second-${index}`,
        'gen_ai.turn.end': true,
        'gen_ai.response.finish_reasons': ['stop'],
      }),
    ]));
    expect(pending()).toBe(64);
    await flusher.sendBatch(indices.map(index => turn(index, {
      'gen_ai.response.id': `cancelled-${index}`,
      'gen_ai.turn.end': true,
      'gen_ai.response.finish_reasons': ['cancelled'],
    })));
    expect(pending()).toBe(0);
  });

  it('waits for V2 execution completion but preserves V1 stop behavior', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const convert = vi.mocked(convertEventLogToTrace);
    convert.mockClear();
    const entry = (fields: Record<string, unknown>) => makeEntry({
      'gen_ai.agent.type': 'opencode', 'agent.opencode.collection': 'v2', ...fields,
    });
    await flusher.send(entry({ 'event.name': 'llm.request' }));
    await flusher.send(entry({ 'gen_ai.response.finish_reasons': ['error'] }));
    await flusher.send(entry({ 'gen_ai.response.finish_reasons': ['stop'] }));
    expect(convert).not.toHaveBeenCalled();
    await flusher.send(entry({ 'event.name': 'other', 'gen_ai.turn.end': true }));
    expect(convert).toHaveBeenCalledOnce();
    await flusher.shutdown();
    flusher = new OtlpTraceFlusher(makeConfig());
    convert.mockClear();
    await flusher.send(makeEntry({ trace_id: '5bf92f3577b34da6a3ce929d0e0e4736', 'event.name': 'llm.request', 'gen_ai.agent.type': 'opencode' }));
    await flusher.send(makeEntry({ trace_id: '5bf92f3577b34da6a3ce929d0e0e4736', 'gen_ai.agent.type': 'opencode', 'gen_ai.response.finish_reasons': ['stop'] }));
    expect(convert).toHaveBeenCalledOnce();
  });

  it('keeps incremental Hermes retries and overlapping same-session turns until their explicit ends', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const convert = vi.mocked(convertEventLogToTrace);
    convert.mockClear();
    const boundaries = new TurnBoundaryProcessor();
    const base = { 'gen_ai.agent.type': 'hermes', 'agent.hermes.collection': 'realtime-v1', 'gen_ai.session.id': 'im-session' };
    const entry = (turn: string, name: string, fields = {}) => {
      const value = makeEntry({
        ...base, trace_id: (turn === 'a' ? 'a' : 'b').repeat(32),
        'gen_ai.turn.id': turn, 'gen_ai.step.id': turn + ':s1', 'event.name': name, ...fields,
      });
      boundaries.enrich([value]);
      return value;
    };
    await flusher.send(entry('a', 'llm.request'));
    await flusher.send(entry('a', 'llm.response', { 'gen_ai.response.finish_reasons': ['error'] }));
    await flusher.send(entry('b', 'llm.request'));
    await flusher.send(entry('b', 'llm.response', { 'gen_ai.response.finish_reasons': ['stop'] }));
    expect(convert).not.toHaveBeenCalled();
    await flusher.send(entry('a', 'other', { 'gen_ai.turn.end': true }));
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert.mock.calls[0][0].every(r => r['gen_ai.turn.id'] === 'a')).toBe(true);
    await flusher.send(entry('b', 'other', { 'gen_ai.turn.end': true }));
    await vi.waitFor(() => expect(convert).toHaveBeenCalledTimes(2));
  });

  it.each(['antigravity', 'antigravity-cli'])(
    'keeps %s background tools attached to the older turn across separate watcher batches',
    async (agentType) => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const convert = vi.mocked(convertEventLogToTrace);
      convert.mockClear();
      const entry = (turn: 'a' | 'b', event: string, fields: Record<string, unknown> = {}) => makeEntry({
        'event.name': event,
        'gen_ai.agent.type': agentType,
        'gen_ai.session.id': 'shared-session',
        'gen_ai.turn.id': turn,
        'gen_ai.step.id': `${turn}:step:1`,
        trace_id: turn.repeat(32),
        ...fields,
      });
      await flusher.sendBatch([
        entry('a', 'llm.request'),
        entry('a', 'llm.response', { 'gen_ai.response.finish_reasons': ['tool_call'] }),
        entry('a', 'tool.call', {
          'gen_ai.turn.end': false,
          'gen_ai.tool.call.id': 'background-call',
        }),
      ]);
      await flusher.send(entry('b', 'llm.request'));
      expect(convert).not.toHaveBeenCalled();

      // The delayed result must neither split turn a nor preempt the newer turn b.
      await flusher.send(entry('a', 'tool.result', {
        'gen_ai.turn.end': true,
        'gen_ai.tool.call.id': 'background-call',
      }));
      await vi.waitFor(() => expect(convert).toHaveBeenCalledOnce());
      expect(convert.mock.calls[0][0].map(record => record['event.name'])).toEqual([
        'llm.request', 'llm.response', 'tool.call', 'tool.result',
      ]);
      expect(convert.mock.calls[0][0].every(record => record['gen_ai.turn.id'] === 'a')).toBe(true);

      await flusher.send(entry('b', 'llm.response', { 'gen_ai.turn.end': true }));
      await vi.waitFor(() => expect(convert).toHaveBeenCalledTimes(2));
      expect(convert.mock.calls[1][0].map(record => record['event.name'])).toEqual(['llm.request', 'llm.response']);
      expect(convert.mock.calls[1][0].every(record => record['gen_ai.turn.id'] === 'b')).toBe(true);
    },
  );

  it('does not apply OTLP idle sealing while an Antigravity background tool is known pending', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const convert = vi.mocked(convertEventLogToTrace);
    convert.mockClear();
    await flusher.shutdown();
    vi.useFakeTimers();
    try {
      flusher = new OtlpTraceFlusher({ ...makeConfig(), turnIdleTimeoutMs: 100 });
      const fields = {
        'gen_ai.agent.type': 'antigravity',
        'gen_ai.session.id': 'idle-session',
        'gen_ai.turn.id': 'background-turn',
        'gen_ai.step.id': 'background-step',
        'gen_ai.tool.call.id': 'background-tool',
      };
      await flusher.send(makeEntry({ ...fields, 'event.name': 'tool.call', 'gen_ai.turn.end': false }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(convert).not.toHaveBeenCalled();

      await flusher.send(makeEntry({ ...fields, 'event.name': 'tool.result', 'gen_ai.turn.end': true }));
      expect(convert).toHaveBeenCalledOnce();
      expect(convert.mock.calls[0][0].map(record => record['event.name'])).toEqual(['tool.call', 'tool.result']);
    } finally {
      await flusher.shutdown();
      vi.useRealTimers();
    }
  });

  it('flushes a failed legacy OpenClaw turn without llm_output', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const convert = vi.mocked(convertEventLogToTrace);
    convert.mockClear();
    await flusher.send(makeEntry({ 'gen_ai.agent.type': 'openclaw', 'event.name': 'llm.request' }));
    await flusher.send(makeEntry({ 'gen_ai.agent.type': 'openclaw', 'gen_ai.response.finish_reasons': ['error'] }));
    expect(convert).not.toHaveBeenCalled();
    await flusher.send(makeEntry({
      'gen_ai.agent.type': 'openclaw', 'event.name': 'other',
      'agent.openclaw.compatibility': 'legacy', 'agent.openclaw.hook': 'agent_end',
      'agent.openclaw.success': false, 'gen_ai.turn.end': true,
    }));
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert.mock.calls[0][0]).toHaveLength(3);
  });

  it('flushes incomplete legacy cleanup without claiming a model failure', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const convert = vi.mocked(convertEventLogToTrace);
    convert.mockClear();
    await flusher.send(makeEntry({ 'gen_ai.agent.type': 'openclaw', 'event.name': 'llm.request' }));
    const terminal = makeEntry({ 'gen_ai.agent.type': 'openclaw', 'event.name': 'other',
      'agent.openclaw.compatibility': 'legacy', 'agent.openclaw.hook': 'legacy_cleanup',
      'agent.openclaw.collection.incomplete': true, 'gen_ai.turn.end': true });
    await flusher.send(terminal);
    expect(convert).toHaveBeenCalledOnce();
    expect(terminal['error.type']).toBeUndefined();
    expect(terminal['agent.openclaw.success']).toBeUndefined();
  });

  it('Signal A: finish_reason=stop triggers immediate flush', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    await flusher.send(makeEntry({ 'event.name': 'llm.request' }));
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.send(makeEntry({
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    // Should have been called (turn completed by Signal A)
    expect(mockConvert).toHaveBeenCalledTimes(1);
    const records = mockConvert.mock.calls[0][0];
    expect(records).toHaveLength(2);
  });

  it('Signal A: finish_reason=cancelled triggers immediate flush', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    await flusher.send(makeEntry({ 'event.name': 'llm.request' }));
    await flusher.send(makeEntry({
      'gen_ai.response.finish_reasons': ['cancelled'],
      'agent.codex.turn_status': 'interrupted',
    }));

    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(2);
  });

  it('does not close a Codex turn on intermediate root or subagent stops', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();
    const turnId = 'parent:turn-1';

    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'codex',
      'event.name': 'llm.request',
    }));
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'codex',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'codex',
      'gen_ai.agent.scope': 'subagent',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'codex',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'codex',
      'event.name': 'other',
      'agent.codex.turn_status': 'completed',
      'gen_ai.turn.end': true,
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(5);
  });

  it('trae-agent: a mid-run natural stop does not close the turn, only the stamped turn.end does', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    const turnId = 'trae-session:t1';
    const base = {
      'gen_ai.turn.id': turnId,
      'gen_ai.agent.type': 'trae-agent',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };

    // Step 1: ordinary tool-call step.
    await flusher.send(makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:s1` }));
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.response',
      'gen_ai.step.id': `${turnId}:s1`,
      'gen_ai.response.finish_reasons': ['tool_calls'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // Step 2: the model returns plain text mid-run -> natural finish_reason='stop'.
    // trae-agent keeps going, so this must NOT be treated as the turn boundary.
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.response',
      'gen_ai.step.id': `${turnId}:s2`,
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // Step 3: finalized last step — the converter stamps the explicit turn.end.
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.response',
      'gen_ai.step.id': `${turnId}:s3`,
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.turn.end': true,
    }));

    // Exactly ONE flush carrying all 4 records — no duplicate/split trace.
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
  });

  it('trae-agent: flush-only completion marker closes the turn but is hidden from conversion', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    const base = {
      'gen_ai.turn.id': 'trae-finalize-late',
      'gen_ai.session.id': 'trae-finalize-late',
      'gen_ai.agent.type': 'trae-agent',
      'gen_ai.provider.name': 'openrouter',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };
    const request = makeEntry({
      ...base,
      'event.name': 'llm.request',
      'gen_ai.step.id': 'trae-finalize-late:s1',
    });
    const response = makeEntry({
      ...base,
      'event.name': 'llm.response',
      'gen_ai.step.id': 'trae-finalize-late:s1',
      'gen_ai.response.id': 'response-1',
      'gen_ai.response.finish_reasons': ['tool_calls'],
      'gen_ai.usage.input_tokens': 26_052,
      'gen_ai.usage.output_tokens': 381,
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'final answer' }] }],
    });
    await flusher.sendBatch([request, response]);
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.send(makeEntry({
      ...base,
      'event.name': 'other',
      'gen_ai.step.id': 'trae-finalize-late:s1',
      'gen_ai.turn.end': true,
      'agent.trajectory.flush_only': true,
      'gen_ai.response.finish_reasons': undefined,
    }));

    expect(mockConvert).toHaveBeenCalledTimes(1);
    const records = mockConvert.mock.calls[0][0] as Record<string, unknown>[];
    expect(records).toHaveLength(2);
    expect(records.filter(record => record['event.name'] === 'llm.response')).toHaveLength(1);
    expect(records.some(record => record['agent.trajectory.flush_only'] === true)).toBe(false);
    expect(records.reduce((sum, record) => sum + Number(record['gen_ai.usage.input_tokens'] ?? 0), 0)).toBe(26_052);
    expect(records.at(-1)?.['gen_ai.output.messages']).toEqual(response['gen_ai.output.messages']);
  });

  it('trae-agent: source-replacement marker closes the old turn and preserves incomplete diagnostics', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    const base = {
      'gen_ai.turn.id': 'trae-replaced-run',
      'gen_ai.session.id': 'trae-replaced-run',
      'gen_ai.agent.type': 'trae-agent',
      'gen_ai.provider.name': 'openrouter',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };
    await flusher.sendBatch([
      makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': 'trae-replaced-run:s1' }),
      makeEntry({ ...base, 'event.name': 'llm.response', 'gen_ai.step.id': 'trae-replaced-run:s1' }),
    ]);
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.send(makeEntry({
      ...base,
      'event.name': 'other',
      'gen_ai.step.id': 'trae-replaced-run:s1',
      'gen_ai.turn.end': true,
      'agent.trajectory.flush_only': true,
      'agent.trajectory.collection.incomplete': true,
      'agent.trajectory.completion.reason': 'source_replaced',
    }));

    expect(mockConvert).toHaveBeenCalledTimes(1);
    const records = mockConvert.mock.calls[0][0] as Record<string, unknown>[];
    expect(records).toHaveLength(2);
    expect(records.every(record => record['agent.trajectory.collection.incomplete'] === true)).toBe(true);
    expect(records.every(record =>
      record['agent.trajectory.completion.reason'] === 'source_replaced')).toBe(true);
    expect(records.some(record => record['agent.trajectory.flush_only'] === true)).toBe(false);
  });

  it('trae-agent: a marker-only buffer does not synthesize an empty trace', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    await flusher.send(makeEntry({
      'event.name': 'other',
      'gen_ai.agent.type': 'trae-agent',
      'gen_ai.turn.id': 'trae-marker-only',
      'gen_ai.session.id': 'trae-marker-only',
      'gen_ai.turn.end': true,
      'agent.trajectory.flush_only': true,
      'gen_ai.response.finish_reasons': undefined,
    }));

    expect(mockConvert).not.toHaveBeenCalled();
  });

  it('claude-code: a mid-turn error span does NOT end the turn; turn.end does', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    // A retried attempt carries finish_reasons=['error'] but is not terminal:
    // more attempts follow in the same turn, so it must not flush the buffer.
    await flusher.send(makeEntry({ 'event.name': 'llm.request' }));
    await flusher.send(makeEntry({
      'gen_ai.response.finish_reasons': ['error'],
      'error.type': 'RateLimitError',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // The terminal failure carries both ['error'] and turn.end=true — the turn
    // boundary is the turn.end signal, not the error finish reason.
    await flusher.send(makeEntry({
      'gen_ai.response.finish_reasons': ['error'],
      'error.type': 'RateLimitError',
      'gen_ai.turn.end': true,
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(3);
  });

  it('pi-coding-agent: a mid-turn error span does NOT end the turn; retried records still export', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();
    const base = {
      'gen_ai.agent.type': 'pi-coding-agent',
      'gen_ai.turn.id': 'pi-retried-turn',
      'gen_ai.session.id': 'pi-retried-session',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };

    // First attempt of step s1 fails with a gateway error (e.g. 502): the
    // turn must NOT flush here, or every post-retry record would be dropped
    // as a late entry for an already-flushed turn.
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.request',
      'gen_ai.step.id': 'pi-retried-turn:s1',
    }));
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.step.id': 'pi-retried-turn:s1',
      'gen_ai.response.finish_reasons': ['error'],
      'error.type': 'llm_error',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // Pi retries the same turn with step ids restarting at :s1; the retried
    // attempt succeeds with the final answer.
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.request',
      'gen_ai.step.id': 'pi-retried-turn:s1',
    }));
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.step.id': 'pi-retried-turn:s1',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
  });

  it('pi-coding-agent: stop and cancelled end the turn, tool_call does not', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();
    const base = {
      'gen_ai.agent.type': 'pi-coding-agent',
      'gen_ai.turn.id': 'pi-boundary-turn',
      'gen_ai.session.id': 'pi-boundary-session',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };

    // A tool-calling step keeps the ReAct loop going.
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.step.id': 'pi-boundary-turn:s1',
      'gen_ai.response.finish_reasons': ['tool_call'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // The final answer ends the turn.
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.step.id': 'pi-boundary-turn:s2',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);

    // A user abort (pi maps stopReason 'aborted' to 'cancelled') also ends
    // its own turn in a fresh buffer.
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.turn.id': 'pi-abort-turn',
      'gen_ai.session.id': 'pi-abort-session',
      'trace_id': '5bf92f3577b34da6a3ce929d0e0e4736',
      'gen_ai.step.id': 'pi-abort-turn:s1',
      'gen_ai.response.finish_reasons': ['cancelled'],
    }));
    await vi.waitFor(() => expect(mockConvert).toHaveBeenCalledTimes(2));
    expect(mockConvert.mock.calls[1][0]).toHaveLength(1);
  });

  it('pi-coding-agent: the explicit agent_settled marker ends a terminal error turn immediately under default config', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();
    const base = {
      'gen_ai.agent.type': 'pi-coding-agent',
      'gen_ai.turn.id': 'pi-settled-error-turn',
      'gen_ai.session.id': 'pi-settled-error-session',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };

    await flusher.send(makeEntry({
      ...base,
      'event.name': 'llm.request',
      'gen_ai.step.id': 'pi-settled-error-turn:s1',
    }));
    await flusher.send(makeEntry({
      ...base,
      'gen_ai.step.id': 'pi-settled-error-turn:s1',
      'gen_ai.response.finish_reasons': ['error'],
      'error.type': 'llm_error',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // Current plugins write gen_ai.turn.end=true on the turn's final settle
    // record: a terminal failure (non-retryable error or exhausted retries)
    // exports right away, with no idle timeout configured and before any
    // explicit flush or shutdown.
    await flusher.send(makeEntry({
      ...base,
      'event.name': 'other',
      'gen_ai.turn.end': true,
      'gen_ai.response.finish_reasons': ['error'],
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(3);
  });

  it('pi-coding-agent: legacy error-only producers export after the bounded fallback, retries keep the turn open', async () => {
    vi.useFakeTimers();
    try {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();
      const base = {
        'gen_ai.agent.type': 'pi-coding-agent',
        'gen_ai.turn.id': 'pi-legacy-retry-turn',
        'gen_ai.session.id': 'pi-legacy-retry-session',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
      };

      await flusher.send(makeEntry({
        ...base,
        'event.name': 'llm.request',
        'gen_ai.step.id': 'pi-legacy-retry-turn:s1',
      }));
      await flusher.send(makeEntry({
        ...base,
        'gen_ai.step.id': 'pi-legacy-retry-turn:s1',
        'gen_ai.response.finish_reasons': ['error'],
        'error.type': 'llm_error',
      }));

      // Pi's default retry backoff (2s/4s/8s) fits well inside the bounded
      // window: the retried attempt keeps the turn open and cancels the timer.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockConvert).not.toHaveBeenCalled();

      await flusher.send(makeEntry({
        ...base,
        'gen_ai.step.id': 'pi-legacy-retry-turn:s2',
        'gen_ai.response.finish_reasons': ['stop'],
      }));
      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(3);

      // A legacy producer whose final error is never retried (non-retryable
      // failure or exhausted retries) still exports once the bounded quiet
      // period passes, before any explicit flush or shutdown.
      const finalBase = {
        'gen_ai.agent.type': 'pi-coding-agent',
        'gen_ai.turn.id': 'pi-legacy-final-turn',
        'gen_ai.session.id': 'pi-legacy-final-session',
        'trace_id': '5bf92f3577b34da6a3ce929d0e0e4736',
      };
      await flusher.send(makeEntry({
        ...finalBase,
        'event.name': 'llm.request',
        'gen_ai.step.id': 'pi-legacy-final-turn:s1',
      }));
      await flusher.send(makeEntry({
        ...finalBase,
        'gen_ai.step.id': 'pi-legacy-final-turn:s1',
        'gen_ai.response.finish_reasons': ['error'],
        'error.type': 'llm_error',
      }));
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(mockConvert).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.waitFor(() => expect(mockConvert).toHaveBeenCalledTimes(2));
      expect(mockConvert.mock.calls[1][0]).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Signal A: finish_reason=tool_calls does NOT end turn', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    await flusher.send(makeEntry({
      'gen_ai.response.finish_reasons': ['tool_calls'],
    }));
    // Should NOT trigger conversion
    expect(mockConvert).not.toHaveBeenCalled();
  });

  it('OpenClaw uses llm_output as its default boundary even after a per-call stop', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();
    const base = {
      'gen_ai.agent.type': 'openclaw',
      'gen_ai.turn.id': 'openclaw-default-boundary',
      'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
    };

    await flusher.send(makeEntry({
      ...base,
      'agent.openclaw.hook': 'before_message_write',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.send(makeEntry({
      ...base,
      'event.name': 'other',
      'agent.openclaw.hook': 'llm_output',
      'gen_ai.response.finish_reasons': undefined,
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(2);
  });

  it('Signal B: new groupKey triggers flush of old buffer', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    // A confirmed same session makes the new group key a turn boundary.
    await flusher.send(makeEntry({
      'gen_ai.session.id': 'session-a',
      'trace_id': 'aaaa2f3577b34da6a3ce929d0e0e4736',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // New trace_id → old turn should flush
    await flusher.send(makeEntry({
      'gen_ai.session.id': 'session-a',
      'trace_id': 'bbbb2f3577b34da6a3ce929d0e0e4736',
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    const records = mockConvert.mock.calls[0][0];
    expect(records).toHaveLength(1);
  });

  it('Signal B: does NOT preempt when session identity is unavailable', async () => {
    // An unknown session cannot prove that a different group key represents
    // sequential user flow rather than a concurrent turn.
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    // First turn — only llm.request, no llm.response and no session id.
    await flusher.send(makeEntry({
      'event.name': 'llm.request',
      'trace_id': 'aaaa2f3577b34da6a3ce929d0e0e4736',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // A different group key must not preempt the unknown-session buffer.
    await flusher.send(makeEntry({
      'event.name': 'llm.request',
      'trace_id': 'bbbb2f3577b34da6a3ce929d0e0e4736',
    }));
    expect(mockConvert).not.toHaveBeenCalled();

    // The old turn still flushes normally on its own terminal Signal A.
    await flusher.send(makeEntry({
      'event.name': 'llm.response',
      'trace_id': 'aaaa2f3577b34da6a3ce929d0e0e4736',
      'gen_ai.response.finish_reasons': ['stop'],
    }));
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(2);
  });

  it('Signal C: shutdown drains all pending buffers', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    await flusher.send(makeEntry());
    await flusher.send(makeEntry());
    expect(mockConvert).not.toHaveBeenCalled();

    await flusher.shutdown();
    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(2);
  });

  it('backfills gen_ai.turn.id when using trace_id as group key', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    const traceId = 'aaaa2f3577b34da6a3ce929d0e0e4736';
    await flusher.send(makeEntry({ 'trace_id': traceId }));
    await flusher.send(makeEntry({
      'trace_id': traceId,
      'gen_ai.response.finish_reasons': ['stop'],
    }));

    const records = mockConvert.mock.calls[0][0] as Record<string, unknown>[];
    for (const r of records) {
      expect(r['gen_ai.turn.id']).toBe(traceId);
    }
  });

  describe('sendBatch — regression vs master sequential send()', () => {
    it('Codex-like step: tool_call response then tools in same batch does not early-flush', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'session-1:t1';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'codex',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
      };

      // Per-step order from codex-hook-processor: llm.response(tool_call) → tool.call → tool.result
      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:s1` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s1`,
          'gen_ai.response.finish_reasons': ['tool_call'],
        }),
        makeEntry({ ...base, 'event.name': 'tool.call', 'gen_ai.step.id': `${turnId}:s1` }),
        makeEntry({ ...base, 'event.name': 'tool.result', 'gen_ai.step.id': `${turnId}:s1` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s2`,
          'gen_ai.response.finish_reasons': ['stop'],
        }),
        makeEntry({
          ...base,
          'event.name': 'other',
          'agent.codex.turn_status': 'completed',
          'gen_ai.turn.end': true,
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(6);
    });

    it('Hermes retry batch: error response does not drop the successful retry', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'hermes-session:retry-turn';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'hermes',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
      };
      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:s1` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s1`,
          'gen_ai.response.finish_reasons': ['error'],
          'error.type': 'RateLimitError',
        }),
        makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:s2` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s2`,
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
    });

    it('OpenClaw error/recovery across batches waits for the llm_output marker', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'openclaw-session:error-turn';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'openclaw',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
        'gen_ai.step.id': `${turnId}:model:1`,
      };
      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request' }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'agent.openclaw.hook': 'model_call_ended',
          'agent.openclaw.outcome': 'error',
          'gen_ai.response.finish_reasons': ['error'],
        }),
      ]);
      expect(mockConvert).not.toHaveBeenCalled();

      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:model:2` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:model:2`,
          'agent.openclaw.hook': 'before_message_write',
          'gen_ai.response.finish_reasons': ['stop'],
          'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'recovered' }], finish_reason: 'stop' }],
          'gen_ai.usage.input_tokens': 7,
          'gen_ai.usage.output_tokens': 2,
        }),
      ]);
      expect(mockConvert).not.toHaveBeenCalled();

      await flusher.sendBatch([
        makeEntry({
          ...base,
          'event.name': 'other',
          'gen_ai.step.id': undefined,
          'agent.openclaw.hook': 'llm_output',
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      const convertedRecords = mockConvert.mock.calls[0][0] as Record<string, unknown>[];
      expect(convertedRecords).toHaveLength(5);
      expect(convertedRecords.at(-1)).toMatchObject({
        'agent.openclaw.hook': 'llm_output',
        'event.name': 'other',
      });
    });

    it('Claude-like batch: tools sorted before stop are all included in one flush', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'session-1:t1';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'claude-code',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
      };

      // claude-code-hook-processor sorts by time_unix_nano so tools precede stop
      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request' }),
        makeEntry({ ...base, 'event.name': 'tool.call' }),
        makeEntry({ ...base, 'event.name': 'tool.result' }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
    });

    it('Cursor-like batch: records after stop in same batch are kept (differs from master send loop)', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'gen-abc';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'cursor',
        'trace_id': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      };

      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request' }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
        makeEntry({
          ...base,
          'event.name': 'llm.request',
          'gen_ai.agent.scope': 'subagent',
          'gen_ai.subagent.parent_tool_call.id': 'call-sub',
        }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.agent.scope': 'subagent',
          'gen_ai.subagent.parent_tool_call.id': 'call-sub',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
    });

    it('trae-agent: a mid-run stop across polls does not split the turn (single flush)', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'trae-session:t1';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'trae-agent',
        'trace_id': '4bf92f3577b34da6a3ce929d0e0e4736',
      };

      // Poll 1 — partial trajectory (step 1), run still in progress, no terminal.
      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request', 'gen_ai.step.id': `${turnId}:s1` }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s1`,
          'gen_ai.response.finish_reasons': ['tool_calls'],
        }),
      ]);
      expect(mockConvert).not.toHaveBeenCalled();

      // Poll 2 — finalized: step 2 carries a natural mid-run stop, step 3 is the
      // stamped tail. Only the tail closes the turn; one flush with all records.
      await flusher.sendBatch([
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s2`,
          'gen_ai.response.finish_reasons': ['stop'],
        }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.step.id': `${turnId}:s3`,
          'gen_ai.response.finish_reasons': ['stop'],
          'gen_ai.turn.end': true,
        }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(4);
    });

    it('multi-turn batch: each completed turn flushes once at batch end', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      await flusher.sendBatch([
        makeEntry({
          'gen_ai.turn.id': 'session:t1',
          'gen_ai.agent.type': 'codex',
          'event.name': 'llm.response',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
        makeEntry({
          'gen_ai.turn.id': 'session:t2',
          'gen_ai.agent.type': 'codex',
          'event.name': 'llm.request',
        }),
        makeEntry({
          'gen_ai.turn.id': 'session:t2',
          'gen_ai.agent.type': 'codex',
          'event.name': 'llm.response',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ]);
      // sendBatch defers triggerFlush; wait for in-flight exports before asserting
      await flusher.flush();

      expect(mockConvert).toHaveBeenCalledTimes(2);
      expect(mockConvert.mock.calls[0][0]).toHaveLength(1);
      expect(mockConvert.mock.calls[1][0]).toHaveLength(2);
    });

    it('cross-batch late entries after stop are still dropped (dual-root guard unchanged)', async () => {
      const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
      const mockConvert = vi.mocked(convertEventLogToTrace);
      mockConvert.mockClear();

      const turnId = 'session-1:t1';
      const base = {
        'gen_ai.turn.id': turnId,
        'gen_ai.agent.type': 'claude-code',
      };

      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'llm.request' }),
        makeEntry({
          ...base,
          'event.name': 'llm.response',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ]);
      expect(mockConvert).toHaveBeenCalledTimes(1);

      await flusher.sendBatch([
        makeEntry({ ...base, 'event.name': 'tool.call' }),
      ]);

      expect(mockConvert).toHaveBeenCalledTimes(1);
    });
  });

  it('drops late entries for already-flushed turns (prevents dual-root)', async () => {
    const { convertEventLogToTrace } = await import('@loongsuite/otel-util-genai');
    const mockConvert = vi.mocked(convertEventLogToTrace);
    mockConvert.mockClear();

    const turnId = 'session-1:t1';

    // Entry 1: llm.request
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'event.name': 'llm.request',
    }));

    // Entry 2: llm.response with stop → triggers Signal A flush
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'event.name': 'llm.response',
      'gen_ai.response.finish_reasons': ['stop'],
    }));

    expect(mockConvert).toHaveBeenCalledTimes(1);
    expect(mockConvert.mock.calls[0][0]).toHaveLength(2);

    // Entry 3: late tool.call for the SAME turn (arrives after flush)
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'event.name': 'tool.call',
    }));

    // Entry 4: another late tool.call
    await flusher.send(makeEntry({
      'gen_ai.turn.id': turnId,
      'event.name': 'tool.call',
    }));

    // Should NOT trigger a second conversion — late entries are dropped
    expect(mockConvert).toHaveBeenCalledTimes(1);

    await flusher.shutdown();

    // Still only 1 conversion total (shutdown should not flush dropped entries)
    expect(mockConvert).toHaveBeenCalledTimes(1);
  });
});
