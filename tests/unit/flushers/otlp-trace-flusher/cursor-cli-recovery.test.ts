import { describe, expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { buildCursorCliRecordsFromCompletedTurn } from '../../../../assets/hooks/cursor/transcript-assembler.mjs';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { CursorHookInput } from '../../../../src/inputs/cursor-hook/cursor-hook-input.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

class TestCursorHookInput extends CursorHookInput {
  normalize(record: Record<string, unknown>) {
    return this.transformRecord(record);
  }
}

async function recoveredTurn(): Promise<AgentActivityEntry[]> {
  const session = 'fixture-cursor-session';
  const startMs = Date.parse('2026-11-10T01:00:00.000Z');
  const event = (name: string, elapsedMs: number, extra = {}) => ({
    hook_event: name, conversation_id: session, _journal_ts: new Date(startMs + elapsedMs).toISOString(),
    model: 'fixture-cursor-model', ...extra,
  });
  const tool = { tool_name: 'Read', tool_use_id: 'fixture-tool-id' };
  const end = event('sessionEnd', 3000);
  const records = buildCursorCliRecordsFromCompletedTurn({
    turnId: 'fixture-recovered-turn', startMs,
    entries: [
      { role: 'user', message: { content: [{ type: 'text', text: 'Read a test file.' }] } },
      { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { path: 'test.txt' } }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'The file is ready.' }] } },
    ],
  }, [
    event('afterAgentThought', 500),
    event('preToolUse', 600, tool),
    event('postToolUse', 1000, { ...tool, tool_output: 'fixture data' }),
    event('afterAgentThought', 1600),
    end,
  ], end, {});
  const input = new TestCursorHookInput({ stateStore: new StateStore('unused-input-state.json') });
  return Promise.all(records.map(async (raw: Record<string, unknown>) => {
    const entry = await input.normalize(raw);
    if (!entry) throw new Error('the recovered fixture must be accepted by CursorHookInput');
    return entry;
  }));
}

function captureExports() {
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({
    enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    protocol: 'http/protobuf', serviceName: 'cursor-regression', turnIdleTimeoutMs: 0,
  }, undefined, () => ({
    export: (batch, done) => { spans.push(...batch); done({ code: 0 }); },
    shutdown: async () => {},
  }));
  return { flusher, spans };
}

const kinds = (spans: ReadableSpan[]) => spans.map(span => span.attributes['gen_ai.span.kind']);

describe('Cursor CLI Trace export', () => {
  it('exports the recovered turn while running, only after its final response', async () => {
    const records = await recoveredTurn();
    const final = records.at(-1)!;
    expect(final['event.name']).toBe('llm.response');
    expect(final['gen_ai.turn.end']).toBe(true);
    expect(final['agent.cursor.transcript_recovery']).toBe(true);
    expect(final['gen_ai.response.finish_reasons']).toBeUndefined();
    const { flusher, spans } = captureExports();
    try {
      await flusher.sendBatch(records.slice(0, -1));
      expect(spans).toHaveLength(0);
      await flusher.sendBatch([final]);
      expect(kinds(spans)).toEqual(expect.arrayContaining(['ENTRY', 'AGENT']));
      expect(kinds(spans).filter(kind => kind === 'LLM')).toHaveLength(2);
      expect(kinds(spans).filter(kind => kind === 'TOOL')).toHaveLength(1);
      expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
      const exportedCount = spans.length;
      await flusher.sendBatch(records);
      expect(spans).toHaveLength(exportedCount);
    } finally { await flusher.shutdown(); }
  });

  it.each(['ordinary-cli', 'desktop', 'subagent'])('does not broaden explicit terminal handling to %s', async (variant) => {
    const records = (await recoveredTurn()).map(entry => ({
      ...entry,
      'gen_ai.agent.type': variant === 'desktop' ? 'cursor' : 'cursor-cli',
      'agent.cursor.transcript_recovery': variant === 'ordinary-cli' ? undefined : true,
      'gen_ai.agent.scope': variant === 'subagent' ? 'subagent' : undefined,
    }));
    const { flusher, spans } = captureExports();
    try {
      await flusher.sendBatch(records);
      expect(spans).toHaveLength(0);
    } finally { await flusher.shutdown(); }
  });

  it('still exports ordinary Cursor CLI turns when the last response reports stop', async () => {
    const records = (await recoveredTurn()).map(entry => ({
      ...entry, 'agent.cursor.transcript_recovery': undefined, 'gen_ai.turn.end': undefined,
    }));
    const final = { ...records.at(-1)!, 'gen_ai.response.finish_reasons': ['stop'] };
    const { flusher, spans } = captureExports();
    try {
      await flusher.sendBatch([...records.slice(0, -1), final]);
      expect(kinds(spans).filter(kind => kind === 'LLM')).toHaveLength(2);
    } finally { await flusher.shutdown(); }
  });
});
