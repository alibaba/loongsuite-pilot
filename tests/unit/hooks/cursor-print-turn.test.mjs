// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { assemblePrintTurn } from '../../../assets/hooks/cursor/print-turn.mjs';

const stream = {
  cwd: process.cwd(), sessionId: 'session', requestId: 'request', model: 'test',
  calls: [
    { id: 'a', toolIds: ['native'], usage: { 'gen_ai.usage.input_tokens': 10 } },
    { id: 'b', toolIds: [], usage: { 'gen_ai.usage.input_tokens': 20 } },
  ],
};

function hooks() {
  return [
    { hook_event: 'afterAgentThought', generation_id: 'a' },
    { hook_event: 'preToolUse', tool_name: 'Shell', tool_use_id: 'local' },
    { hook_event: 'postToolUse', tool_name: 'Shell', tool_use_id: 'local' },
    { hook_event: 'afterAgentThought', generation_id: 'b' },
    { hook_event: 'afterAgentResponse', input_tokens: 30 },
  ].map((e, i) => ({
    ...e, session_id: 'session', conversation_id: 'session', cursor_version: '2026.12.23-045d656',
    cwd: stream.cwd, _journal_ts: new Date(1800000000000 + i * 100).toISOString(),
  }));
}

describe('Cursor print turn matching', () => {
  it('recovers a standalone discovery and a failed dynamic tool only on matching steps', () => {
    const [first, , , second, end] = hooks();
    const third = { ...second, generation_id: 'c', _journal_ts: new Date(Date.parse(second._journal_ts) + 40).toISOString() };
    const events = [first, second, third, end];
    const calls = [{ ...stream.calls[0], discoveryIndex: 0 }, { ...stream.calls[1], toolIds: ['lint'] }, { ...stream.calls[1], id: 'c' }];
    const start = Date.parse(first._journal_ts);
    const content = { answers: new Map(), tools: new Map([
      ['native', { tool_name: 'GetDynamicTools', startedAtMs: start + 1, completedAtMs: start + 2,
        tool_input: { namespace: 'cursor', toolName: 'ReadLints' }, tool_output: { tool: 'ReadLints' } }],
      ['lint', { tool_name: 'CallDynamicTool', startedAtMs: start + 201, completedAtMs: start + 202,
        tool_input: { toolName: 'ReadLints' }, error_message: 'unavailable' }],
    ]) };
    const run = cfg => assemblePrintTurn(events, { ...stream, calls }, cfg, content);
    const rows = run({});
    expect(rows.filter(r => r['event.name'] === 'tool.result').map(r => r['gen_ai.tool.call.id'])).toEqual(['native', 'lint']);
    expect(rows.find(r => r['tool.result.status'] === 'failure')['gen_ai.tool.call.id']).toBe('lint');
    expect(run({ agents: { 'cursor-cli': { captureToolDefinitions: false } } })).toBeUndefined();
    first.generation_id = 'other';
    expect(run({})).toBeUndefined();
  });

  it('keeps early tool callbacks with their own generation', () => {
    const [first, pre, post, second, end] = hooks();
    const events = [first, pre, post, { ...pre, tool_use_id: 'early' }, { ...post, tool_use_id: 'early' },
      second, { ...second, generation_id: 'c' }, end];
    events.forEach((e, i) => { e._journal_ts = new Date(1800000000000 + i * 100).toISOString(); });
    const calls = [stream.calls[0], { id: 'b', toolIds: ['early'] }, { ...stream.calls[1], id: 'c' }];
    const rows = assemblePrintTurn(events, { ...stream, calls });
    const tools = rows.filter(r => r['event.name'] === 'tool.call');
    expect(tools[1]['gen_ai.step.id']).toBe(rows.filter(r => r['event.name'] === 'llm.response')[1]['gen_ai.step.id']);
    expect(tools[1].time_unix_nano).toBe('1800000000300000000');
  });

  it.each([['native', 'Glob'], ['other', 'Grep']])('keeps the native tool name for %s without arguments', (id, name) => {
    const events = hooks();
    for (const e of events.slice(1, 3)) Object.assign(e, { tool_name: 'Grep', tool_use_id: 'native' });
    const calls = [{ ...stream.calls[0], globIds: [id] }, stream.calls[1]];
    const rows = assemblePrintTurn(events, { ...stream, calls });
    expect(rows.filter(r => r['gen_ai.tool.call.id']).map(r => r['gen_ai.tool.name'])).toEqual([name, name]);
  });

  it('matches one local shell ID within a verified call and replaces the turn total', () => {
    const records = assemblePrintTurn(hooks(), stream);
    expect(records.filter(r => r['event.name'] === 'llm.response')
      .map(r => [r['gen_ai.response.id'], r['gen_ai.usage.input_tokens']])).toEqual([['a', 10], ['b', 20]]);
    expect(records.find(r => r['event.name'] === 'tool.call')['gen_ai.tool.call.id']).toBe('local');
  });

  it('requires an exact parallel hook pair for a missing discovery', () => {
    const events = hooks();
    const first = { ...stream.calls[0], toolIds: ['discovery', 'native'], discoveryIndex: 0 };
    const match = () => assemblePrintTurn(events, { ...stream, calls: [first, stream.calls[1]] });
    expect(match()).toBeUndefined(); // A local Shell ID cannot anchor discovery.
    events[1].tool_use_id = events[2].tool_use_id = 'discovery';
    expect(match()).toBeUndefined(); // The missing tool is not discovery.
    events[1].tool_use_id = events[2].tool_use_id = 'native';
    expect(match()).toBeDefined();
    const time = Date.parse(events.at(-1)._journal_ts) + 1000;
    const content = { answers: new Map(), tools: new Map([['discovery', {
      startedAtMs: time, completedAtMs: time, tool_name: 'GetDynamicTools', tool_input: { namespace: 'cursor' },
      tool_output: { mode: 'namespace', namespace: 'cursor', tools: [] },
    }]]) };
    // A late discovery must not move to the second step or drop its usage.
    const rows = assemblePrintTurn(events, { ...stream, calls: [first, stream.calls[1]] }, {}, content);
    expect(rows.filter(r => r['event.name'] === 'llm.response').map(r => r['gen_ai.usage.input_tokens'])).toEqual([10, 20]);
    expect(rows.some(r => r['gen_ai.tool.call.id'] === 'discovery')).toBe(false);
    delete first.discoveryIndex;
    expect(match()).toBeUndefined();
  });

  it.each([
    ['workspace', e => { e[1].cwd += '/other'; }],
    ['session', e => { e[1].session_id = 'other'; }],
    ['desktop', e => { e[2].cursor_version = '2.4.0'; }],
    ['swapped IDs', e => { e[0].generation_id = 'b'; e[3].generation_id = 'a'; }],
    ['missing result', e => e.splice(2, 1)],
    ['wrong result', e => { e[2].tool_use_id = 'other'; }],
    ['missing tool ID', e => { delete e[1].tool_use_id; delete e[2].tool_use_id; }],
    ['unverified local tool', e => e.splice(0, 1)],
    ['multiple responses', e => e.push(e.at(-1))],
  ])('rejects conflicting evidence (%s)', (_, change) => {
    const events = hooks();
    change(events);
    expect(assemblePrintTurn(events, stream)).toBeUndefined();
  });
});
