/**
 * cursor-transcript-assembler.test.mjs
 *
 * Unit tests for buildCursorRecordsFromTranscript.
 * Uses real-world-shaped fixtures derived from Windows Cursor hook data.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCursorCliTranscriptRecords, buildCursorRecordsFromTranscript } from '../../../assets/hooks/cursor/transcript-assembler.mjs';

// ─── Fixtures ───────────────────────────────────────────────────────────────

function iso(offsetMs = 0) {
  return new Date(Date.UTC(2026, 5, 17, 10, 0, 0, offsetMs)).toISOString();
}

function makePromptEvent(overrides = {}) {
  return {
    _journal_ts: iso(0),
    hook_event: 'beforeSubmitPrompt',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    model: 'default',
    prompt: '你好',
    composer_mode: 'agent',
    ...overrides,
  };
}

function makeThoughtEvent(overrides = {}) {
  return {
    _journal_ts: iso(1000),
    hook_event: 'afterAgentThought',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    model: 'default',
    text: '用户想了解天气。',
    duration_ms: 800,
    input_tokens: 100,
    output_tokens: 30,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    ...overrides,
  };
}

function makePreToolUse(overrides = {}) {
  return {
    _journal_ts: iso(1500),
    hook_event: 'preToolUse',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    tool_name: 'WebSearch',
    tool_use_id: 'tool-001',
    tool_input: JSON.stringify({ query: '上海天气' }),
    ...overrides,
  };
}

function makePostToolUse(overrides = {}) {
  return {
    _journal_ts: iso(3000),
    hook_event: 'postToolUse',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    tool_name: 'WebSearch',
    tool_use_id: 'tool-001',
    tool_output: '晴天 28℃',
    duration_ms: 1500,
    ...overrides,
  };
}

function makeResponseEvent(overrides = {}) {
  return {
    _journal_ts: iso(5000),
    hook_event: 'afterAgentResponse',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    model: 'default',
    text: '根据最新天气预报...',
    input_tokens: 500,
    output_tokens: 200,
    cache_read_tokens: 100,
    cache_write_tokens: 0,
    ...overrides,
  };
}

function makeStopEvent(overrides = {}) {
  return {
    _journal_ts: iso(5200),
    hook_event: 'stop',
    conversation_id: 'conv-abc',
    generation_id: 'turn-abc',
    input_tokens: 500,
    output_tokens: 200,
    ...overrides,
  };
}

/** Write a transcript JSONL file to a temp path and return the path */
function writeTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-transcript-test-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
  return filePath;
}

function simpleTranscript(userText, assistantText) {
  return writeTranscript([
    { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${userText}\n</user_query>` }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: assistantText }] } },
    { type: 'turn_ended', status: 'success' },
  ]);
}

const WEATHER_PROGRESS = '正在查询上海当前天气。\n\n[REDACTED]';

function weatherTranscript() {
  // Simulates a 2-step turn: first step has tool_use, second step is final answer
  return writeTranscript([
    { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\n查询上海天气\n</user_query>' }] } },
    {
      role: 'assistant',
      message: {
        content: [
          { type: 'text', text: WEATHER_PROGRESS },
          { type: 'tool_use', id: '', name: 'WebSearch', input: { query: '上海天气' } },
        ],
      },
    },
    {
      role: 'assistant',
      message: {
        content: [
          { type: 'text', text: '根据最新预报，上海今天晴天，28℃。' },
        ],
      },
    },
    { type: 'turn_ended', status: 'success' },
  ]);
}

function multiTurnTranscript(prevUserText, prevAssistantText, currentUserText, currentAssistantText) {
  // Two turns in same file (simulates Cursor appending turns)
  return writeTranscript([
    { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${prevUserText}\n</user_query>` }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: prevAssistantText }] } },
    { type: 'turn_ended', status: 'success' },
    { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${currentUserText}\n</user_query>` }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: currentAssistantText }] } },
    { type: 'turn_ended', status: 'success' },
  ]);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('buildCursorCliTranscriptRecords', () => {
  const timeMs = Date.parse(iso());
  const message = (role, text) => ({ role, message: { content: [{ type: 'text', text }] } });
  const prompt = message('user', '<timestamp>2026-06-17</timestamp>\n<user_query>\nRead <user_query>\n</user_query>');
  const tool = { role: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Read', input: { path: 'secret.txt' } },
  ] } };
  const entries = [prompt, tool, message('assistant', 'Done')];
  const assemble = (rows, config = {}) => buildCursorCliTranscriptRecords(rows, 'session', 'turn', '/repo', timeMs, config);

  it('uses stable identifiers and only the metadata observed without hooks', () => {
    const records = assemble(entries);
    expect(assemble(entries)).toEqual(records);
    expect(records.map(r => r['event.name'])).toEqual([
      'other', 'llm.request', 'tool.call', 'llm.response', 'llm.request', 'llm.response',
    ]);
    expect(records[0]['gen_ai.input.messages_delta'][0].parts[0].content).toBe('Read <user_query>');
    expect(records[0]['gen_ai.turn.start']).toBe(true);
    expect(records.at(-1)['gen_ai.turn.end']).toBe(true);
    expect(records[2]['gen_ai.tool.call.arguments']).toEqual({ path: 'secret.txt' });
    for (const record of records) {
      expect(record).toMatchObject({
        'gen_ai.agent.type': 'cursor-cli', 'gen_ai.session.id': 'session', 'gen_ai.turn.id': 'turn',
        'agent.cursor-cli.cwd': '/repo',
        time_unix_nano: `${timeMs}000000`, observed_time_unix_nano: `${timeMs}000000`,
      });
      expect(Object.keys(record).join(' ')).not.toMatch(/transcript_recovery|hook_event_name|_time_source|\.usage\.|\.model|provider\.name|duration/);
    }
  });

  it('closes only the final text response and rejects incomplete turns', () => {
    const records = assemble([prompt, message('assistant', 'Checking'), message('assistant', 'Done')]);
    const responses = records.filter(r => r['event.name'] === 'llm.response');
    expect(responses.map(r => r['gen_ai.response.finish_reasons'])).toEqual([undefined, ['stop']]);
    expect(assemble([prompt])).toEqual([]);
    expect(assemble([tool])).toEqual([]);
  });

  it('carries visible progress into the next request once without inventing tool results', () => {
    const update = message('assistant', 'Checking');
    update.message.content.push(...tool.message.content);
    const records = assemble([prompt, update, message('assistant', 'Done')]);
    const request = records.filter(r => r['event.name'] === 'llm.request')[1];
    expect(request['gen_ai.input.messages']).toBeUndefined();
    expect(request['gen_ai.input.messages_delta']).toEqual([
      { role: 'assistant', parts: records[3]['gen_ai.output.messages'][0].parts },
    ]);
    expect(request['gen_ai.input.messages_delta'][0].parts[0]).toEqual({ type: 'text', content: 'Checking' });
  });

  it('keeps indexed CLI thoughts separate from visible text and rejects gaps and duplicates', () => {
    const read = (indices, answer) => {
      const hooks = indices.map(i => makeThoughtEvent({
        conversation_id: 'session', generation_id: `ca67955c-1195-40c5-8451-acbff57b439d-${i}-abcd`, text: i === 1 && answer ? answer : 'reason ' + i,
      }));
      const records = buildCursorCliTranscriptRecords(entries, 'session', 'turn', '/repo', timeMs, {}, hooks);
      return records.filter(r => r['event.name'] === 'llm.response').map(r => r['gen_ai.output.messages'][0].parts);
    };
    const [first, last] = read([0, 1]);
    if (process.platform === 'win32') {
      expect(read([0, 1])).toEqual(read([]));
      return;
    }
    expect(read([0, 1], 'Done [REDACTED]')[1]).toEqual(read([])[1]);
    expect(first[0]).toEqual({ type: 'reasoning', content: 'reason 0' });
    expect(last).toEqual([{ type: 'reasoning', content: 'reason 1' }, { type: 'text', content: 'Done' }]);
    for (const indices of [[0], [0, 0], [0, 2]]) expect(read(indices)).toEqual(read([]));
  });

  it('honors CLI content opt-out for prompts, tool arguments and answers', () => {
    const records = assemble(entries, { agents: { 'cursor-cli': { captureMessageContent: false } } });
    expect(records).toHaveLength(6);
    expect(JSON.stringify(records)).not.toMatch(/Read <user_query>|secret\.txt|Done/);
  });
});

describe('buildCursorRecordsFromTranscript', () => {
  it('returns null when transcript file does not exist', () => {
    const result = buildCursorRecordsFromTranscript(
      '/nonexistent/path/session.jsonl',
      [makePromptEvent()],
      {},
    );
    expect(result).toBeNull();
  });

  it('returns null when no beforeSubmitPrompt event in journal', () => {
    const transcriptPath = simpleTranscript('你好', '你好！');
    const result = buildCursorRecordsFromTranscript(
      transcriptPath,
      [makeStopEvent()],
      {},
    );
    expect(result).toBeNull();
  });

  it('isolates the latest CLI turn when resume replaced the previous end marker', () => {
    const row = (role, text) => ({ role, message: { content: [{ type: 'text', text }] } });
    const file = writeTranscript([
      row('user', 'continue'), row('assistant', 'earlier'),
      row('user', 'continue'), row('assistant', 'done'),
      { type: 'turn_ended', status: 'success' },
    ]);
    const records = buildCursorRecordsFromTranscript(file, [makePromptEvent(), makeStopEvent()], { variant: 'cursor-cli' });
    const replies = records.filter(r => r['event.name'] === 'llm.response');
    expect(replies).toHaveLength(1);
    expect(replies[0]['gen_ai.output.messages'][0].parts).toEqual([{ type: 'text', content: 'done' }]);
  });

  it('preserves Cursor CLI identity and cwd on the Windows transcript path', () => {
    const transcriptPath = simpleTranscript('inspect', 'done');
    const records = buildCursorRecordsFromTranscript(
      transcriptPath,
      [
        makePromptEvent({ cwd: 'C:\\Users\\alice\\project' }),
        makeResponseEvent({ text: 'done' }),
        makeStopEvent(),
      ],
      { stopConversationId: 'conv-abc', variant: 'cursor-cli' },
    );

    expect(records).not.toBeNull();
    expect(records.every(record => record['gen_ai.agent.type'] === 'cursor-cli')).toBe(true);
    expect(records.every(record => record['agent.cursor-cli.cwd'] === 'C:\\Users\\alice\\project')).toBe(true);
  });

  const timestamp = '<timestamp>Thursday, Dec 31, 2026, 10:00 AM (UTC+8)</timestamp>';
  const query = '  Explain <timestamp>now</timestamp> and <user_query>example</user_query>.';
  it.each([
    ['cursor-cli', `${timestamp}\n<user_query>\n${query}\n</user_query>`, query],
    ['cursor-cli', `<user_query>\r\n${query}\r\n</user_query>`, query],
    ['cursor-cli', `${timestamp}\n${query}`, `${timestamp}\n${query}`],
    ['cursor', `${timestamp}\n<user_query>\nhello\n</user_query>`, `${timestamp}\nhello`],
  ])('unwraps only the expected %s prompt envelope in %s', (variant, text, expected) => {
    const transcript = writeTranscript([
      { role: 'user', message: { content: [{ type: 'text', text }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
    ]);
    const [entry, request] = buildCursorRecordsFromTranscript(transcript, [makePromptEvent()], { variant });
    const messages = [{ role: 'user', parts: [{ type: 'text', content: expected }] }];
    expect(entry['gen_ai.input.messages_delta']).toEqual(messages);
    expect(request['gen_ai.input.messages']).toEqual(messages);
  });

  it.each([makeThoughtEvent().text, '天气�'])('uses only transcript text despite duplicate CLI hooks (%s)', text => {
    const records = buildCursorRecordsFromTranscript(weatherTranscript(), [
      makePromptEvent(), makeThoughtEvent({ text }), makePreToolUse(), makePostToolUse(),
      makeThoughtEvent({ generation_id: 'turn-abc-1-abcd', text }),
      makeResponseEvent(), makeStopEvent(),
    ], { variant: 'cursor-cli' });

    const [first, last] = records.filter(r => r['event.name'] === 'llm.response');
    const parts = first['gen_ai.output.messages'][0].parts;
    expect(parts).toEqual([
      { type: 'text', content: WEATHER_PROGRESS },
      expect.objectContaining({ type: 'tool_call', id: 'tool-001' }),
    ]);
    expect(last['gen_ai.output.messages'][0].parts).toEqual([
      { type: 'text', content: '根据最新预报，上海今天晴天，28℃。' },
    ]);
    const next = records.filter(r => r['event.name'] === 'llm.request')[1];
    for (const key of ['gen_ai.input.messages', 'gen_ai.input.messages_delta']) {
      expect(next[key].filter(m => m.role === 'assistant')).toEqual([{ role: 'assistant', parts }]);
    }
  });

  it('carries a tool-only CLI step forward before the result hook arrives', () => {
    const transcript = writeTranscript([
      { role: 'user', message: { content: [{ type: 'text', text: 'Read the file.' }] } },
      { role: 'assistant', message: { content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
    ]);
    const records = buildCursorRecordsFromTranscript(transcript, [makePromptEvent(), makeStopEvent()], { variant: 'cursor-cli' });
    const next = records.filter(r => r['event.name'] === 'llm.request')[1];
    expect(next['gen_ai.input.messages_delta']).toEqual([
      { role: 'assistant', parts: [expect.objectContaining({ type: 'tool_call', name: 'Read' })] },
    ]);
  });

  it.each([
    ['partial', [makeThoughtEvent()]],
    ['duplicate', [
      makeThoughtEvent({ text: WEATHER_PROGRESS }),
      makeThoughtEvent({ _journal_ts: iso(4000), text: '[REDACTED]' }),
    ]],
  ])('preserves CLI progress without tool hooks and skips %s thoughts', (_, thoughts) => {
    const records = buildCursorRecordsFromTranscript(weatherTranscript(), [
      makePromptEvent(), ...thoughts, makeStopEvent(),
    ], { variant: 'cursor-cli' });
    const next = records.filter(r => r['event.name'] === 'llm.request')[1];
    expect(next['gen_ai.input.messages'][1].parts).toEqual([
      { type: 'text', content: WEATHER_PROGRESS },
      expect.objectContaining({ type: 'tool_call' }),
    ]);
  });

  describe('simple turn (no tool calls)', () => {
    let records;
    let transcriptPath;

    beforeEach(() => {
      transcriptPath = simpleTranscript('你好', '你好！我是 AI 助手。');
      const journalEvents = [
        makePromptEvent(),
        makeResponseEvent({ text: '你好！我是 AI 助手。' }),
        makeStopEvent(),
      ];
      records = buildCursorRecordsFromTranscript(
        transcriptPath,
        journalEvents,
        { stopConversationId: 'conv-abc' },
      );
    });

    it('returns 3 records: other + llm.request + llm.response', () => {
      expect(records).not.toBeNull();
      expect(records).toHaveLength(3);
    });

    it('first record is "other" with user text from transcript', () => {
      const other = records[0];
      expect(other['event.name']).toBe('other');
      const delta = other['gen_ai.input.messages_delta'];
      expect(delta[0].parts[0].content).toBe('你好');
    });

    it('llm.request has step.id', () => {
      const req = records[1];
      expect(req['event.name']).toBe('llm.request');
      expect(req['gen_ai.step.id']).toMatch(/:s1$/);
    });

    it('llm.request emits the user message as both delta and full input', () => {
      const req = records[1];
      const expected = [
        { role: 'user', parts: [{ type: 'text', content: '你好' }] },
      ];

      expect(req['gen_ai.input.messages_delta']).toEqual(expected);
      expect(req['gen_ai.input.messages']).toEqual(expected);
    });

    it('llm.request and llm.response share the same response.id', () => {
      const req = records[1];
      const resp = records[2];
      expect(req['gen_ai.response.id']).toBeDefined();
      expect(req['gen_ai.response.id']).toBe(resp['gen_ai.response.id']);
    });

    it('llm.response has correct text from transcript (not garbled)', () => {
      const resp = records[2];
      const parts = resp['gen_ai.output.messages'][0].parts;
      expect(parts[0].type).toBe('text');
      expect(parts[0].content).toBe('你好！我是 AI 助手。');
    });

    it('llm.response finish_reason is "stop"', () => {
      const resp = records[2];
      const msg = resp['gen_ai.output.messages'][0];
      expect(msg.finish_reason).toBe('stop');
      expect(resp['gen_ai.response.finish_reasons']).toEqual(['stop']);
    });

    it('llm.response has tokens from journal responseEvent', () => {
      const resp = records[2];
      expect(resp['gen_ai.usage.input_tokens']).toBe(500);
      expect(resp['gen_ai.usage.output_tokens']).toBe(200);
      expect(resp['gen_ai.usage.cache_read.input_tokens']).toBe(100);
    });

    it('all records have gen_ai.agent.id', () => {
      for (const r of records) {
        expect(r['gen_ai.agent.id']).toBeDefined();
        expect(r['gen_ai.agent.id']).toBe('conv-abc');
      }
    });

    it('all records have required base fields', () => {
      for (const r of records) {
        expect(r['gen_ai.session.id']).toBe('conv-abc');
        expect(r['gen_ai.turn.id']).toBeDefined();
        expect(r['gen_ai.agent.type']).toBe('cursor');
        expect(r['user.id']).toBeDefined();
        expect(r['trace_id']).toBeDefined();
        expect(r['event.id']).toBeDefined();
        expect(r['time_unix_nano']).toBeDefined();
      }
    });
  });

  describe('turn with tool call (2-step weather query)', () => {
    let records;

    beforeEach(() => {
      const transcriptPath = weatherTranscript();
      const journalEvents = [
        makePromptEvent({ prompt: '查询上海天气' }),
        makeThoughtEvent({ text: '用户要查天气，我调用 WebSearch。', input_tokens: 200, output_tokens: 25 }),
        makePreToolUse({ tool_use_id: 'tool-ws-001' }),
        makePostToolUse({ tool_use_id: 'tool-ws-001' }),
        makeResponseEvent({ text: '根据最新预报，上海今天晴天，28℃。' }),
        makeStopEvent(),
      ];
      records = buildCursorRecordsFromTranscript(
        transcriptPath,
        journalEvents,
        { stopConversationId: 'conv-abc' },
      );
    });

    it('returns 7 records: other + s1(req,call,result,resp) + s2(req,resp)', () => {
      // other=1, s1: req+tool.call+tool.result+resp=4, s2: req+resp=2
      expect(records).not.toBeNull();
      expect(records).toHaveLength(7);
    });

    it('event names in correct order', () => {
      const names = records.map(r => r['event.name']);
      expect(names).toEqual([
        'other', 'llm.request', 'tool.call', 'tool.result', 'llm.response',
        'llm.request', 'llm.response',
      ]);
    });

    it('step 1 llm.response has reasoning part + tool_call part', () => {
      const s1Resp = records[4];
      expect(s1Resp['gen_ai.step.id']).toMatch(/:s1$/);
      const parts = s1Resp['gen_ai.output.messages'][0].parts;
      const types = parts.map(p => p.type);
      expect(types).toContain('reasoning');
      expect(types).toContain('tool_call');
    });

    it('step 1 llm.response finish_reason is "tool_calls"', () => {
      const s1Resp = records[4];
      const msg = s1Resp['gen_ai.output.messages'][0];
      expect(msg.finish_reason).toBe('tool_calls');
      expect(s1Resp['gen_ai.response.finish_reasons']).toEqual(['tool_calls']);
    });

    it('step 1 llm.response tokens are 0 (intermediate step)', () => {
      const s1Resp = records[4];
      expect(s1Resp['gen_ai.usage.input_tokens']).toBe(0);
      expect(s1Resp['gen_ai.usage.output_tokens']).toBe(0);
    });

    it('step 2 input preserves the assistant tool call before its matching result', () => {
      const messages = records[5]['gen_ai.input.messages'];
      expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool']);
      expect(messages[1].parts.find(part => part.type === 'tool_call')).toMatchObject({
        type: 'tool_call',
        id: 'tool-ws-001',
        name: 'WebSearch',
        arguments: { query: '上海天气' },
      });
      expect(messages[2].parts[0]).toMatchObject({
        type: 'tool_call_response',
        id: 'tool-ws-001',
        response: '',
      });
    });

    it('step 2 input delta contains only the new assistant call and tool result', () => {
      const delta = records[5]['gen_ai.input.messages_delta'];

      expect(delta.map(message => message.role)).toEqual(['assistant', 'tool']);
      expect(delta[0].parts[0]).toMatchObject({
        type: 'tool_call',
        id: 'tool-ws-001',
        name: 'WebSearch',
        arguments: { query: '上海天气' },
      });
      expect(delta[1].parts[0]).toEqual({
        type: 'tool_call_response',
        id: 'tool-ws-001',
        response: '',
      });
    });

    it('step 2 llm.response has correct final text', () => {
      const s2Resp = records[6];
      expect(s2Resp['gen_ai.step.id']).toMatch(/:s2$/);
      const parts = s2Resp['gen_ai.output.messages'][0].parts;
      expect(parts[0].type).toBe('text');
      expect(parts[0].content).toBe('根据最新预报，上海今天晴天，28℃。');
    });

    it('step 2 llm.response finish_reason is "stop"', () => {
      const s2Resp = records[6];
      const msg = s2Resp['gen_ai.output.messages'][0];
      expect(msg.finish_reason).toBe('stop');
    });

    it('step 2 llm.response has real tokens', () => {
      const s2Resp = records[6];
      expect(s2Resp['gen_ai.usage.input_tokens']).toBe(500);
      expect(s2Resp['gen_ai.usage.output_tokens']).toBe(200);
    });

    it('tool.call has correct tool_use_id from journal', () => {
      const toolCall = records[2];
      expect(toolCall['event.name']).toBe('tool.call');
      expect(toolCall['gen_ai.tool.call.id']).toBe('tool-ws-001');
      expect(toolCall['gen_ai.tool.name']).toBe('WebSearch');
    });

    it('tool.result has correct tool_use_id from journal', () => {
      const toolResult = records[3];
      expect(toolResult['event.name']).toBe('tool.result');
      expect(toolResult['gen_ai.tool.call.id']).toBe('tool-ws-001');
    });

    it('s1 llm.request and llm.response share response.id', () => {
      const s1Req = records[1];
      const s1Resp = records[4];
      expect(s1Req['gen_ai.response.id']).toBe(s1Resp['gen_ai.response.id']);
    });

    it('s2 llm.request and llm.response share response.id', () => {
      const s2Req = records[5];
      const s2Resp = records[6];
      expect(s2Req['gen_ai.response.id']).toBe(s2Resp['gen_ai.response.id']);
    });

    it('s1 and s2 have different response.ids', () => {
      const s1Resp = records[4];
      const s2Resp = records[6];
      expect(s1Resp['gen_ai.response.id']).not.toBe(s2Resp['gen_ai.response.id']);
    });

    it('s2 llm.request timestamp > last tool.result timestamp', () => {
      const toolResult = records[3];
      const s2Req = records[5];
      const trTs = BigInt(toolResult['time_unix_nano']);
      const reqTs = BigInt(s2Req['time_unix_nano']);
      expect(reqTs).toBeGreaterThanOrEqual(trTs);
    });
  });

  describe('multi-turn transcript', () => {
    it('only processes current turn, not previous turn text', () => {
      const transcriptPath = multiTurnTranscript(
        '旧问题', '旧回答', '新问题', '新回答'
      );
      const journalEvents = [
        makePromptEvent({ prompt: '新问题' }),
        makeResponseEvent({ text: '新回答' }),
        makeStopEvent(),
      ];
      const records = buildCursorRecordsFromTranscript(
        transcriptPath,
        journalEvents,
        { stopConversationId: 'conv-abc' },
      );
      expect(records).not.toBeNull();
      const other = records[0];
      const delta = other['gen_ai.input.messages_delta'];
      // Should use current turn's user text, not previous turn's
      expect(delta[0].parts[0].content).toBe('新问题');
      // Response should be current turn's answer
      const resp = records[records.length - 1];
      const parts = resp['gen_ai.output.messages'][0].parts;
      expect(parts[0].content).toBe('新回答');
    });
  });

  describe('model resolution', () => {
    it('resolves model from afterAgentThought event (not "unknown")', () => {
      const transcriptPath = simpleTranscript('你好', '你好！');
      const journalEvents = [
        makePromptEvent({ model: 'unknown' }),
        makeThoughtEvent({ model: 'claude-3-5-sonnet', input_tokens: 100, output_tokens: 30 }),
        makeResponseEvent({ model: 'claude-3-5-sonnet' }),
        makeStopEvent(),
      ];
      const records = buildCursorRecordsFromTranscript(
        transcriptPath, journalEvents, { stopConversationId: 'conv-abc' },
      );
      const req = records.find(r => r['event.name'] === 'llm.request' && r['gen_ai.step.id']);
      expect(req['gen_ai.request.model']).toBe('claude-3-5-sonnet');
    });
  });

  describe('content capture policy', () => {
    it.each(['cursor', 'cursor-cli'])('removes %s messages when capture is disabled', variant => {
      const transcriptPath = simpleTranscript('private prompt', 'private response');
      const records = buildCursorRecordsFromTranscript(
        transcriptPath,
        [
          makePromptEvent({ prompt: 'private prompt' }),
          makeThoughtEvent(),
          makeResponseEvent({ text: 'private response' }),
          makeStopEvent(),
        ],
        {
          variant,
          stopConversationId: 'conv-abc',
          runtimeConfig: {
            agents: { cursor: { captureMessageContent: false } },
          },
        },
      );

      for (const record of records) {
        expect(record['gen_ai.input.messages_delta']).toBeUndefined();
        expect(record['gen_ai.input.messages']).toBeUndefined();
        expect(record['gen_ai.output.messages']).toBeUndefined();
      }
    });
  });

  describe('synthetic tool calls (no journal preToolUse — Cursor hook timing race)', () => {
    let records;

    beforeEach(() => {
      // Transcript has tool_use but journal has NO preToolUse events
      const transcriptPath = weatherTranscript();
      const journalEvents = [
        makePromptEvent({ prompt: '查询上海天气' }),
        // Only thought and response events — preToolUse/postToolUse arrived after stop
        makeThoughtEvent({ input_tokens: 200, output_tokens: 25 }),
        makeResponseEvent({ input_tokens: 500, output_tokens: 200 }),
        makeStopEvent(),
      ];
      records = buildCursorRecordsFromTranscript(
        transcriptPath, journalEvents, { stopConversationId: 'conv-abc' },
      );
    });

    it('still generates tool.call from transcript data', () => {
      expect(records).not.toBeNull();
      const toolCalls = records.filter(r => r['event.name'] === 'tool.call');
      expect(toolCalls.length).toBeGreaterThan(0);
    });

    it('tool.call has correct tool name from transcript', () => {
      const toolCall = records.find(r => r['event.name'] === 'tool.call');
      expect(toolCall['gen_ai.tool.name']).toBe('WebSearch');
    });

    it('tool.call has synthetic stable ID (turnId:sN:tN format)', () => {
      const toolCall = records.find(r => r['event.name'] === 'tool.call');
      expect(toolCall['gen_ai.tool.call.id']).toMatch(/:s1:t1$/);
    });

    it('tool.call has tool arguments from transcript', () => {
      const toolCall = records.find(r => r['event.name'] === 'tool.call');
      expect(toolCall['gen_ai.tool.call.arguments']).toBeDefined();
    });

    it('step 1 llm.response has tool_call part and finish_reason=tool_calls', () => {
      const s1Resp = records.find(r =>
        r['event.name'] === 'llm.response' && (r['gen_ai.step.id'] || '').endsWith(':s1'),
      );
      const msg = s1Resp['gen_ai.output.messages'][0];
      const partTypes = msg.parts.map(p => p.type);
      expect(partTypes).toContain('tool_call');
      expect(msg.finish_reason).toBe('tool_calls');
    });

    it('final step llm.response has correct text', () => {
      const lastResp = records.filter(r => r['event.name'] === 'llm.response').pop();
      const parts = lastResp['gen_ai.output.messages'][0].parts;
      expect(parts.some(p => p.type === 'text')).toBe(true);
    });
  });

  it('expands multiple previous tools into independent assistant/tool message pairs', () => {
    const transcriptPath = writeTranscript([
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\ninspect\n</user_query>' }] } },
      {
        role: 'assistant',
        message: { content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'call-read', name: 'Read', input: { file_path: 'a' } },
          { type: 'tool_use', id: 'call-shell', name: 'Shell', input: { command: 'pwd' } },
        ] },
      },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
      { type: 'turn_ended', status: 'success' },
    ]);
    const records = buildCursorRecordsFromTranscript(transcriptPath, [
      makePromptEvent({ prompt: 'inspect' }),
      makeThoughtEvent({ text: 'checking' }),
      makePreToolUse({ tool_name: 'Read', tool_use_id: 'call-read' }),
      makePostToolUse({ tool_name: 'Read', tool_use_id: 'call-read' }),
      makePreToolUse({ tool_name: 'Shell', tool_use_id: 'call-shell', _journal_ts: iso(3200) }),
      makePostToolUse({ tool_name: 'Shell', tool_use_id: 'call-shell', _journal_ts: iso(4000) }),
      makeResponseEvent({ text: 'done' }),
      makeStopEvent(),
    ], { stopConversationId: 'conv-abc' });

    const secondRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'].endsWith(':s2')
    );
    expect(secondRequest['gen_ai.input.messages'].map(message => message.role))
      .toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(secondRequest['gen_ai.input.messages'][1].parts.map(part => part.type))
      .toEqual(['reasoning', 'tool_call', 'tool_call']);
    expect(secondRequest['gen_ai.input.messages'].slice(2)
      .map(message => message.parts[0].id))
      .toEqual(['call-read', 'call-shell']);
  });

  it('only pairs tool calls and results when both have non-empty ids', () => {
    const transcriptPath = writeTranscript([
      { role: 'user', message: { content: [{ type: 'text', text: '<user_query>inspect</user_query>' }] } },
      {
        role: 'assistant',
        message: { content: [
          { type: 'text', text: 'checking' },
          { type: 'tool_use', id: 'transcript-read', name: 'Read', input: {} },
          { type: 'tool_use', id: 'transcript-shell', name: 'Shell', input: {} },
          { type: 'tool_use', id: 'transcript-grep', name: 'Grep', input: {} },
        ] },
      },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
      { type: 'turn_ended', status: 'success' },
    ]);
    const records = buildCursorRecordsFromTranscript(transcriptPath, [
      makePromptEvent({ prompt: 'inspect' }),
      makeThoughtEvent({ text: 'checking' }),
      makePreToolUse({ tool_name: 'Read', tool_use_id: 'call-read', _journal_ts: iso(1500) }),
      makePreToolUse({ tool_name: 'Shell', tool_use_id: undefined, _journal_ts: iso(1600) }),
      makePreToolUse({ tool_name: 'Grep', tool_use_id: 'call-grep', _journal_ts: iso(1700) }),
      makePostToolUse({ tool_name: 'Read', tool_use_id: undefined, _journal_ts: iso(3000) }),
      makePostToolUse({ tool_name: 'Grep', tool_use_id: 'call-grep', _journal_ts: iso(3100) }),
      makePostToolUse({ tool_name: 'Shell', tool_use_id: undefined, _journal_ts: iso(3200) }),
      makeResponseEvent({ text: 'done' }),
      makeStopEvent(),
    ], { stopConversationId: 'conv-abc' });

    const secondRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'].endsWith(':s2')
    );
    expect(secondRequest['gen_ai.input.messages'].slice(2)
      .map(message => message.parts[0].id))
      .toEqual(['call-grep', undefined, undefined]);
  });

  describe('transcript tool alignment', () => {
    const tool = (name, input) => ({ type: 'tool_use', name, input });
    const call = (name, id, input) => makePreToolUse({ tool_name: name, tool_use_id: id, tool_input: input });
    const result = (name, id, ms = 3000) => makePostToolUse({ tool_name: name, tool_use_id: id, _journal_ts: iso(ms) });
    function assemble(steps, hooks, options) {
      const file = writeTranscript([
        { role: 'user', message: { content: [{ type: 'text', text: 'inspect' }] } },
        ...steps.map(content => ({ role: 'assistant', message: { content } })),
        { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
      ]);
      const records = buildCursorRecordsFromTranscript(file, [makePromptEvent(), ...hooks, makeStopEvent()], options);
      return name => records.filter(r => r['event.name'] === name);
    }

    it('matches reordered parallel reads, preserving the latest completion as the next request start', () => {
      const events = assemble([[tool('Read', { path: '甲' }), tool('Read', { path: '乙' })]], [
        call('Read', 'b', JSON.stringify({ file_path: '乙' })), call('Read', 'a', { file_path: '甲' }),
        result('Read', 'b', 2000), result('Read', 'a', 2500),
      ]);
      expect(events('tool.call').map(r => r['gen_ai.tool.call.id'])).toEqual(['a', 'b']);
      const next = events('llm.request')[1];
      expect(next.time_unix_nano).toBe(String(Date.parse(iso(2500))) + '000000');
      expect(next['gen_ai.input.messages'].slice(2).map(m => m.parts[0].id)).toEqual(['a', 'b']);
    });

    it('does not shift later shell commands or results across missing callbacks', () => {
      const events = assemble(['one', 'two', 'three'].map(command => [tool('Shell', { command })]), [
        call('Shell', '3', { command: 'three' }), call('Shell', '2', { command: 'two' }),
        result('Shell', 'orphan'), result('Shell', '3'),
      ]);
      expect(events('tool.call').map(r => r['gen_ai.tool.call.id'])).toEqual(['turn-abc:s1:t1', '2', '3']);
      expect(events('tool.result').map(r => [r['gen_ai.step.id'], r['gen_ai.tool.call.id']]))
        .toEqual([['turn-abc:s3', '3']]);
    });

    it('matches Glob when both the transcript and hook use the default directory', () => {
      const events = assemble([[tool('Glob', { glob_pattern: '*.txt' })]], [
        call('Grep', 'g', { pattern: '', glob: '**/*.txt' }), result('Grep', 'g'),
      ]);
      expect(events('tool.result')[0]).toMatchObject({ 'gen_ai.tool.name': 'Glob', 'gen_ai.tool.call.id': 'g' });
    });

    it.each(['', 'regex'])('checks the Grep pattern before treating it as Glob (%s)', pattern => {
      const events = assemble([[tool('Glob', { target_directory: 'src', glob_pattern: '*' })]], [
        call('Grep', 'g', { file_path: 'src', glob: '**/*', pattern }), result('Grep', 'g'),
      ]);
      expect(events('tool.call')[0]['gen_ai.tool.name']).toBe('Glob');
      expect(events('tool.result').map(r => r['gen_ai.tool.name'])).toEqual(pattern ? [] : ['Glob']);
    });

    it.each([
      ['cursor-cli', 'postToolUse', ['src/a.ts']],
      ['cursor-cli', 'postToolUseFailure', ''],
      ['cursor', 'postToolUse', ''],
    ])('carries matched Glob output into %s inputs after %s', (variant, hook_event, expected) => {
      const events = assemble([[tool('Glob', { target_directory: 'src', glob_pattern: '*' })]], [
        call('Grep', 'g', { file_path: 'src', glob: '**/*', pattern: '' }),
        { ...result('Grep', 'g'), hook_event, tool_output: '["src/a.ts"]' },
      ], { variant });
      const next = events('llm.request')[1];
      for (const key of ['gen_ai.input.messages', 'gen_ai.input.messages_delta']) {
        expect(next[key].at(-1).parts).toEqual([{ type: 'tool_call_response', id: 'g', response: expected }]);
      }
    });

    it('rejects duplicate call IDs, duplicate results and conflicting arguments', () => {
      const events = assemble([[
        tool('Read', { path: 'a' }), tool('Read', { path: 'b' }),
        tool('Read', { path: 'c' }), tool('Shell', { command: 'one' }),
      ]], [
        call('Read', 'shared', { path: 'a' }), call('Read', 'shared', { path: 'b' }), result('Read', 'shared'),
        call('Read', 'c', { path: 'c' }), result('Read', 'c'), result('Read', 'c'),
        call('Shell', 's', { command: 'two' }), result('Shell', 's'),
      ]);
      expect(events('tool.call').map(r => r['gen_ai.tool.call.id']))
        .toEqual(['turn-abc:s1:t1', 'turn-abc:s1:t2', 'c', 'turn-abc:s1:t4']);
      expect(events('tool.result')).toEqual([]);
    });

    it('retains the UTF-8 transcript for a single damaged Windows hook without guessing on duplicate keys', () => {
      const events = assemble([[
        tool('Read', { path: '项目.txt' }), tool('Shell', { command: 'pwd' }), tool('Shell', { command: 'pwd' }),
      ]], [
        call('Read', 'r', { file_path: '??.txt' }), result('Read', 'r'),
        call('Shell', 's', { command: 'pwd' }), result('Shell', 's'),
      ]);
      expect(events('tool.call')[0]['gen_ai.tool.call.arguments']).toEqual({ path: '项目.txt' });
      expect(events('tool.result').map(r => r['gen_ai.tool.call.id'])).toEqual(['r']);
    });
  });

  describe('SPEC compliance', () => {
    it('STEP count == LLM call count', () => {
      const transcriptPath = weatherTranscript();
      const journalEvents = [
        makePromptEvent({ prompt: '查询上海天气' }),
        makeThoughtEvent(),
        makePreToolUse(),
        makePostToolUse(),
        makeResponseEvent(),
        makeStopEvent(),
      ];
      const records = buildCursorRecordsFromTranscript(
        transcriptPath, journalEvents, { stopConversationId: 'conv-abc' },
      );
      const requests = records.filter(r => r['event.name'] === 'llm.request' && r['gen_ai.step.id']);
      const responses = records.filter(r => r['event.name'] === 'llm.response');
      expect(requests.length).toBe(responses.length);
      expect(requests.length).toBe(2); // 2 steps
    });

    it('only last llm.response has non-zero tokens', () => {
      const transcriptPath = weatherTranscript();
      const journalEvents = [
        makePromptEvent({ prompt: '查询上海天气' }),
        makeThoughtEvent({ input_tokens: 100, output_tokens: 30 }),
        makePreToolUse(),
        makePostToolUse(),
        makeResponseEvent({ input_tokens: 500, output_tokens: 200 }),
        makeStopEvent(),
      ];
      const records = buildCursorRecordsFromTranscript(
        transcriptPath, journalEvents, { stopConversationId: 'conv-abc' },
      );
      const responses = records.filter(r => r['event.name'] === 'llm.response');
      // Only last response should have tokens
      expect(responses[0]['gen_ai.usage.input_tokens']).toBe(0);
      expect(responses[1]['gen_ai.usage.input_tokens']).toBe(500);
    });
  });
});
