import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTranscript } from '../../../../assets/hooks/codex/transcript-parser.mjs';
import { buildCodexAbortedTurnEntries } from '../../../../src/inputs/codex-aborted-turn/codex-aborted-turn-builder.js';
import { extractAbortedTurn } from '../../../../src/inputs/codex-aborted-turn/codex-aborted-turn-extractor.js';
import { buildCodexTranscriptEntries } from '../../../../src/inputs/codex-transcript/codex-transcript-builder.js';
import { extractCodexTerminalTurn } from '../../../../src/inputs/codex-transcript/codex-transcript-extractor.js';

describe.each<[Record<string, unknown>, number, number?]>([
  [{ cache_write_input_tokens: 120 }, 120],
  [{ cache_creation_input_tokens: 20 }, 20],
  [{ cache_creation_input_tokens: 0, cache_write_input_tokens: 120 }, 0],
  [{ cache_creation_input_tokens: 20, cache_write_input_tokens: 120 }, 20],
  [{ cache_creation_input_tokens: null, cache_write_input_tokens: 120 }, 120],
  [{ cache_creation_input_tokens: 'invalid', cache_write_input_tokens: 120 }, 120],
  [{ cache_write_input_tokens: 'invalid' }, 0],
  [{}, 0],
  // Only the legacy hook accepts token counts encoded as strings.
  [{ cache_creation_input_tokens: '20' }, 0, 20],
  [{ cache_write_input_tokens: '120' }, 0, 120],
])('Codex cache usage %j', (fields, expected, hookExpected = expected) => {
  const usage = {
    input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, ...fields,
  };
  const expectedUsage = {
    'gen_ai.usage.cache_creation.input_tokens': expected,
    'gen_ai.usage.cache_read.input_tokens': 800,
    'gen_ai.usage.total_tokens': 1050,
  };

  function records(terminal: 'task_complete' | 'turn_aborted') {
    return [
      { type: 'task_started', turn_id: 'turn' },
      { type: 'agent_message', message: 'Hello' },
      { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage } },
      { type: terminal, turn_id: 'turn' },
    ].map((payload, i) => ({ type: 'event_msg', timestamp: new Date(1000 + i).toISOString(), payload }));
  }

  it('reports the write count on a completed response', () => {
    const turn = extractCodexTerminalTurn(records('task_complete'), null, 'session', 'turn');
    if (!turn) throw new Error('Expected a parsed Codex turn');
    const entries = buildCodexTranscriptEntries(turn);
    expect(entries.find(e => e['event.name'] === 'llm.response')).toMatchObject(expectedUsage);
  });

  it('reports the write count on an interrupted response', () => {
    const turn = extractAbortedTurn(records('turn_aborted'), null, 'session', 'turn');
    if (!turn) throw new Error('Expected a parsed Codex turn');
    const entries = buildCodexAbortedTurnEntries(turn);
    expect(entries.find(e => e['event.name'] === 'llm.response')).toMatchObject(expectedUsage);
  });

  it('reports the write count in hook events and cumulative usage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-usage-'));
    try {
      const file = join(dir, 'rollout.jsonl');
      writeFileSync(file, records('task_complete').map(r => JSON.stringify(r)).join('\n') + '\n');
      const data = parseTranscript(file);
      if (!data) throw new Error('Expected a parsed Codex transcript');
      const counts = { cacheCreationTokens: hookExpected, cachedInputTokens: 800, totalTokens: 1050 };
      expect(data.tokenEventsByTurn.get('turn')).toMatchObject([counts]);
      expect(data.totalUsage).toMatchObject(counts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
