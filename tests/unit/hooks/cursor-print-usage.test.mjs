// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { createPrintUsage } from '../../../assets/hooks/cursor/print-usage.mjs';

const init = { type: 'system', subtype: 'init', cwd: '/project', model: 'Model' };
const user = { type: 'user', message: { content: 'private' } };
const answer = { type: 'assistant', model_call_id: 'second', message: { content: 'private' } };
const usage = { inputTokens: 0, outputTokens: 9, cacheReadTokens: 4, cacheWriteTokens: 1 };
const measured = { type: 'usage', subtype: 'model_call', model_call_id: 'second', usage };
const result = { type: 'result', subtype: 'success', request_id: 'request', usage };
const tool = (subtype, call_id) => ({ type: 'tool_call', subtype, call_id, model_call_id: 'first' });

function parse(...events) {
  const parser = createPrintUsage();
  for (const event of events) parser.observe({ session_id: 'session', ...event });
  return parser.finish();
}

describe('Cursor CLI per-call usage', () => {
  it('accepts only a timed rejection with its original tool ID when validation skipped the start', () => {
    const error = { error: 'Tool execution error', readToolDefReminder: 'Invalid arguments: private' };
    const raw = { toolCallId: 'a', startedAtMs: '1798729147003', completedAtMs: '1798729147009',
      mcpToolCall: { result: { error } } };
    const reject = (overrides = {}) => ({ ...tool('completed', 'a'), tool_call: { ...raw, ...overrides } });
    const end = { ...measured, model_call_id: 'first' };
    const parser = createPrintUsage();
    for (const event of [init, user, reject(), end, result]) parser.observe({ session_id: 'session', ...event });
    expect(parser.finish().calls[0].toolIds).toEqual(['a']);
    expect(parser.content.tools.get('a')).toMatchObject({ tool_name: 'CallDynamicTool', error_message: error.error });
    expect(parser.content.tools.get('a').tool_input).toBeUndefined();
    expect(JSON.stringify(parser.finish())).not.toContain('private');
    for (const invalid of [{ toolCallId: 'b' }, { startedAtMs: undefined }, { mcpToolCall: { result: { success: {} } } },
      { mcpToolCall: { result: { error: { error: 'unknown' } } } }]) {
      expect(parse(init, user, reject(invalid), end, result)).toBeUndefined();
    }
    expect(parse(init, user, reject(), reject(), end, result)).toBeUndefined();
  });

  it('keeps a named discovery and failed dynamic call out of retry metadata', () => {
    const parser = createPrintUsage();
    const definition = { tool: 'ReadLints', description: 'private', inputSchema: { type: 'object' } };
    const complete = (id, data) => ({ ...tool('completed', id), tool_call: {
      toolCallId: id, startedAtMs: '1800000000001', completedAtMs: '1800000000002', ...data,
    } });
    const lookup = name => ({ getMcpToolsToolCall: {
      args: { server: 'cursor', toolName: name }, result: { success: { content: JSON.stringify(definition) } },
    } });
    for (const event of [init, user,
      tool('started', 'a'), complete('a', lookup('ReadLints')),
      tool('started', 'b'), complete('b', { readLintsToolCall: {
        args: { paths: ['private'] }, result: { error: { errorMessage: 'unavailable' } },
      } }),
      tool('started', 'c'), complete('c', lookup('Other')),
      { ...measured, model_call_id: 'first' }, result,
    ]) parser.observe({ session_id: 'session', ...event });
    expect(parser.content.tools.get('a').tool_output).toEqual(definition);
    expect(parser.content.tools.get('b')).toMatchObject({
      tool_name: 'CallDynamicTool', error_message: 'unavailable',
      tool_input: { namespace: 'cursor', toolName: 'ReadLints', arguments: { paths: ['private'] } },
    });
    expect(parser.content.tools.has('c')).toBe(false);
    expect(JSON.stringify(parser.finish())).not.toContain('private');
  });

  it('keeps visible text out of retry data and drops oversized answers without losing usage', () => {
    const parser = createPrintUsage();
    const message = text => ({ content: [{ type: 'text', text }, { type: 'thinking', text: 'hidden' }] });
    for (const event of [init, { ...user, message: message('private') },
      { ...answer, message: message('a'.repeat(1024 * 1024)) }, measured, result]) {
      parser.observe({ session_id: 'session', ...event });
    }
    expect(parser.content.prompt).toBe('private');
    expect(parser.content.answers.size).toBe(0);
    expect(parser.finish().calls).toHaveLength(1);
    expect(JSON.stringify(parser.finish())).not.toContain('private');
  });

  it('keeps parallel tools in start order and counts cached inputs once', () => {
    const turn = parse(init, user,
      tool('started', 'a'), tool('started', 'b'), tool('completed', 'b'), tool('completed', 'a'),
      { ...measured, model_call_id: 'first', usage: {
        inputTokens: 5, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 2,
      } },
      { type: 'thinking', subtype: 'delta', text: 'private' },
      answer, answer, measured,
      { ...result, usage: { ...usage, inputTokens: 5, outputTokens: 12, reasoningTokens: 2 } },
    );
    expect(turn).toEqual({
      sessionId: 'session', requestId: 'request', cwd: '/project', model: 'Model',
      calls: [
        { id: 'first', toolIds: ['a', 'b'], usage: {
          'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 3, 'gen_ai.usage.total_tokens': 8,
          'gen_ai.usage.cache_read.input_tokens': 0, 'gen_ai.usage.cache_creation.input_tokens': 0,
          'gen_ai.usage.reasoning.output_tokens': 2,
        } },
        { id: 'second', toolIds: [], usage: {
          'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 9, 'gen_ai.usage.total_tokens': 14,
          'gen_ai.usage.cache_read.input_tokens': 4, 'gen_ai.usage.cache_creation.input_tokens': 1,
        } },
      ],
    });
  });

  it('keeps both calls across permission and retry frames', () => {
    const turn = parse(init, user,
      tool('started', 'a'),
      { type: 'interaction_query', subtype: 'request', query: { text: 'private' } },
      { type: 'interaction_query', subtype: 'response' },
      tool('completed', 'a'),
      { ...measured, model_call_id: 'first', usage: { ...usage, outputTokens: 3 } },
      { type: 'retry' },
      { type: 'connection', subtype: 'reconnected' },
      answer, measured,
      { ...result, usage: { ...usage, outputTokens: 12, cacheReadTokens: 8, cacheWriteTokens: 2 } },
    );
    expect(turn.calls.map(call => [call.id, call.toolIds, call.usage['gen_ai.usage.output_tokens']]))
      .toEqual([['first', ['a'], 3], ['second', [], 9]]);
  });

  it('retains only the index of a successful discovery, never its arguments or result', () => {
    const success = { content: 'private catalog' };
    const complete = result => ({ ...tool('completed', 'a'), tool_call: {
      getMcpToolsToolCall: { args: 'private arguments', result },
      hookAdditionalContexts: ['private context'], toolCallId: 'a', startedAtMs: 123, completedAtMs: 124,
    } });
    const mixed = complete({ success });
    mixed.tool_call.readToolCall = {};
    expect(parse(init, user, tool('started', 'a'), mixed, { ...measured, model_call_id: 'first' }, result)
      .calls[0].discoveryIndex).toBeUndefined();
    for (const response of [{ success }, { error: 'failed' }, { success, error: 'ambiguous' }]) {
      const turn = parse(init, user, tool('started', 'a'), complete(response),
        { ...measured, model_call_id: 'first' }, result);
      expect(turn.calls[0].discoveryIndex).toBe(response.error ? undefined : 0);
      expect(JSON.stringify(turn)).not.toContain('private');
    }
  });

  it('preserves explicit zero counts', () => {
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const turn = parse(init, user, answer, { ...measured, usage: zero }, { ...result, usage: zero });
    expect(turn.calls[0].usage).toMatchObject({
      'gen_ai.usage.total_tokens': 0, 'gen_ai.usage.reasoning.output_tokens': 0,
    });
  });

  it.each([
    ['missing init', [user, answer, measured, result]],
    ['repeated init', [init, init, user, answer, measured, result]],
    ['repeated user', [init, user, user, answer, measured, result]],
    ['different session', [init, user, { ...answer, session_id: 'another' }, measured, result]],
    ['cross-session retry', [init, user, answer, { type: 'retry', session_id: 'other' }, measured, result]],
    ['unknown frame', [init, user, answer, { type: 'unknown', model_call_id: answer.model_call_id }, measured, result]],
    ['legacy summary', [init, user, answer, result]],
    ['missing call ID', [init, user, { type: 'assistant' }, measured, result]],
    ['mismatched IDs', [init, user, { ...answer, model_call_id: 'first' }, measured, result]],
    ['orphan usage', [init, user, measured, result]],
    ['repeated usage', [init, user, answer, measured, measured, result]],
    ['unfinished call', [init, user, answer, measured, { type: 'thinking', subtype: 'delta' }, result]],
    ['repeated result', [init, user, answer, measured, result, result]],
    ['missing request ID', [init, user, answer, measured, { ...result, request_id: '' }]],
    ['error', [init, user, answer, measured, { ...result, is_error: true }]],
    ['missing result', [init, user, answer, measured]],
    ['wrong reasoning', [init, user, answer, measured, { ...result, usage: { ...usage, reasoningTokens: 2 } }]],
    ['different full IDs', [init, user, tool('started', 'a\nx'), tool('completed', 'a\ny'),
      { ...measured, model_call_id: 'first' }, result]],
    ['incomplete tool', [init, user, tool('started', 'a'), { ...measured, model_call_id: 'first' }, result]],
    ['orphan completion', [init, user, { ...tool('completed', 'a'), model_call_id: 'second' }, measured, result]],
    ['wrong breakdown', [init, user, answer, measured, { ...result, usage: { ...usage, cacheReadTokens: 3, cacheWriteTokens: 2 } }]],
  ])('rejects %s', (_, events) => {
    expect(parse(...events)).toBeUndefined();
  });

  it.each([undefined, null, -1, 0.1, '1', Number.MAX_SAFE_INTEGER])('rejects incomplete or unsafe counts (%s)', value => {
    const invalid = { ...usage, inputTokens: value };
    expect(parse(init, user, answer, { ...measured, usage: invalid }, { ...result, usage: invalid })).toBeUndefined();
  });

  it('rejects duplicate tool IDs even when each pair is complete', () => {
    const pair = [tool('started', 'a'), tool('completed', 'a')];
    expect(parse(init, user, ...pair, ...pair, { ...measured, model_call_id: 'first' }, result)).toBeUndefined();
  });
});
