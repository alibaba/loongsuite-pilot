import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { convertEventLogToReadableSpans } from '@loongsuite/otel-util-genai';
import { describe, expect, it } from 'vitest';
import { toInternalEvent } from '../../../assets/hooks/cursor/source-event.mjs';
import { assembleTurn } from '../../../assets/hooks/cursor/react-assembler.mjs';

function iso(ms: number): string {
  return new Date(Date.UTC(2026, 5, 8, 10, 0, 0, ms)).toISOString();
}

function ns(ms: number): string {
  return `${Date.UTC(2026, 5, 8, 10, 0, 0, ms)}000000`;
}

describe('Cursor react assembler', () => {
  it.each([true, false])('separates desktop tool batches with no thought between them (initial thought: %s)', async thought => {
    const hook = (ms: number, name: string, extra = {}) => ({
      ...toInternalEvent({ hook_event_name: name, conversation_id: 'session', generation_id: 'turn',
        cursor_version: 'headless', ...extra }), _journal_ts: iso(ms),
    });
    const tool = (group: number, index: number, seq: number, name: string) => ({
      tool_use_id: `call-0000000${group}-aaaa-4000-8000-000000000000-${seq}\nfc_1111111${group}-bbbb-4000-8000-111111111111_${index}`,
      tool_name: name,
    });
    const first = tool(1, 0, 4, 'Read');
    const grep = tool(2, 0, 5, 'Grep');
    const secondGrep = tool(2, 1, 6, 'Grep');
    const read = tool(3, 0, 7, 'Read');
    const other = tool(3, 1, 8, 'Read');
    const events = [
      hook(0, 'beforeSubmitPrompt', { prompt: 'Inspect' }),
      ...(thought ? [hook(10, 'afterAgentThought', { text: 'Plan' })] : []),
      hook(20, 'preToolUse', first), hook(30, 'postToolUse', first),
      ...(thought ? [hook(40, 'afterAgentThought', { text: 'Find' })] : []),
      hook(50, 'preToolUse', grep), hook(60, 'postToolUse', grep),
      hook(70, 'preToolUse', secondGrep), hook(80, 'postToolUse', secondGrep),
      hook(90, 'preToolUse', read), hook(91, 'preToolUse', other),
      hook(100, 'postToolUse', other), hook(110, 'postToolUse', read),
      hook(120, 'afterAgentResponse', { text: 'Done' }), hook(130, 'stop'),
    ];
    const { records } = assembleTurn(events);
    const calls = records.filter(r => r['event.name'] === 'tool.call');
    expect(calls.map(r => r['gen_ai.step.id'])).toEqual(['turn:s1', 'turn:s2', 'turn:s2', 'turn:s3', 'turn:s3']);
    expect(JSON.stringify(records)).not.toContain('fc_');
    const requests = records.filter(r => r['event.name'] === 'llm.request');
    expect(requests.map(r => r['gen_ai.input.messages'].length)).toEqual([1, 3, 6, 9]);
    expect(requests[2].time_unix_nano).toBe(ns(80));
    const { spans } = await convertEventLogToReadableSpans(records);
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toHaveLength(4);
    expect(spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL')).toHaveLength(5);
  });

  it('keeps overlapping or unmarked tools in the same step', () => {
    const hook = (ms: number, hook_event: string, extra = {}) => ({
      _journal_ts: iso(ms), conversation_id: 'session', generation_id: 'turn', hook_event, ...extra,
    });
    const call = (tool_use_id: string, tool_batch?: string) => ({ tool_name: 'Read', tool_use_id, tool_batch });
    const events = [
      hook(0, 'beforeSubmitPrompt', { prompt: 'Inspect' }),
      hook(1, 'afterAgentThought', { text: 'Plan' }),
      hook(2, 'preToolUse', call('a', 'first')), hook(3, 'preToolUse', call('b', 'first')),
      hook(4, 'postToolUse', call('a')), hook(5, 'preToolUse', call('c', 'other')),
      hook(6, 'postToolUse', call('b')), hook(7, 'postToolUse', call('c')),
      hook(8, 'preToolUse', call('d')), hook(9, 'postToolUse', call('d')),
      hook(10, 'afterAgentResponse', { text: 'Done' }), hook(11, 'stop'),
    ];
    const { records } = assembleTurn(events);
    expect(records.filter(r => r['event.name'] === 'llm.request')).toHaveLength(2);
  });

  it('propagates Cursor CLI workspace roots to every parent record', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-cli-workspace',
        generation_id: 'turn-cli-workspace',
        model: 'composer-cli',
        prompt: 'inspect the workspace',
        workspace_roots: ['C:\\Users\\alice\\project'],
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-cli-workspace',
        generation_id: 'turn-cli-workspace',
        model: 'composer-cli',
        text: 'done',
      },
      {
        _journal_ts: iso(200),
        hook_event: 'stop',
        conversation_id: 'conv-cli-workspace',
        generation_id: 'turn-cli-workspace',
      },
    ], { stopConversationId: 'conv-cli-workspace', variant: 'cursor-cli' });

    expect(records.length).toBeGreaterThan(0);
    expect(records.every(record => record['gen_ai.agent.type'] === 'cursor-cli')).toBe(true);
    expect(records.every(record => record['agent.cursor-cli.cwd'] === 'C:\\Users\\alice\\project')).toBe(true);
  });

  it('derives LLM and tool span timing from hook captured time and duration', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        model: 'gpt-5.4',
        prompt: 'inspect the workspace',
      },
      {
        _journal_ts: iso(500),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        model: 'gpt-5.4',
        text: 'I need to inspect a couple of files.',
        duration_ms: 300,
      },
      {
        _journal_ts: iso(600),
        hook_event: 'preToolUse',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        tool_name: 'Read',
        tool_use_id: 'call-read',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(700),
        hook_event: 'preToolUse',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        tool_name: 'Grep',
        tool_use_id: 'call-grep',
        tool_input: { pattern: 'foo' },
      },
      {
        _journal_ts: iso(900),
        hook_event: 'postToolUse',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        tool_name: 'Read',
        tool_use_id: 'call-read',
        tool_output: 'read result',
        duration_ms: 250,
      },
      {
        _journal_ts: iso(1000),
        hook_event: 'postToolUse',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        tool_name: 'Grep',
        tool_use_id: 'call-grep',
        tool_output: 'grep result',
        duration_ms: 200,
      },
      {
        _journal_ts: iso(1300),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        model: 'gpt-5.4',
        text: 'Now I have enough context.',
        duration_ms: 150,
      },
      {
        _journal_ts: iso(1500),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        model: 'gpt-5.4',
        text: 'done',
        input_tokens: 10,
        output_tokens: 2,
      },
      {
        _journal_ts: iso(1600),
        hook_event: 'stop',
        conversation_id: 'conv-1',
        generation_id: 'turn-1',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-1' });

    const firstStepRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'] === 'turn-1:s1'
    );
    const firstStepResponse = records.find(record =>
      record['event.name'] === 'llm.response' &&
      record['gen_ai.step.id'] === 'turn-1:s1'
    );
    const readCall = records.find(record =>
      record['event.name'] === 'tool.call' &&
      record['gen_ai.tool.call.id'] === 'call-read'
    );
    const readResult = records.find(record =>
      record['event.name'] === 'tool.result' &&
      record['gen_ai.tool.call.id'] === 'call-read'
    );
    const grepCall = records.find(record =>
      record['event.name'] === 'tool.call' &&
      record['gen_ai.tool.call.id'] === 'call-grep'
    );
    const grepResult = records.find(record =>
      record['event.name'] === 'tool.result' &&
      record['gen_ai.tool.call.id'] === 'call-grep'
    );

    expect(firstStepRequest).toMatchObject({
      time_unix_nano: ns(200),
      observed_time_unix_nano: ns(200),
      'agent.cursor.llm_request_time_source': 'thought_duration',
    });
    expect(firstStepResponse).toMatchObject({
      time_unix_nano: ns(600),
      observed_time_unix_nano: ns(500),
      'agent.cursor.llm_response_time_source': 'after_agent_thought',
      'agent.cursor.reasoning_observed_at': iso(500),
      'agent.cursor.first_tool_call_observed_at': iso(600),
      'agent.cursor.last_tool_call_observed_at': iso(700),
      'agent.cursor.thought_to_first_tool_ms': 100,
      'agent.cursor.tool_call_emission_ms': 200,
      'agent.cursor.tool_call_count': 2,
    });
    expect(readCall).toMatchObject({
      time_unix_nano: ns(600),
      observed_time_unix_nano: ns(600),
      'gen_ai.tool.call.duration': 250,
    });
    expect(readResult).toMatchObject({
      time_unix_nano: ns(900),
      observed_time_unix_nano: ns(900),
    });
    expect(grepCall).toMatchObject({
      time_unix_nano: ns(700),
      observed_time_unix_nano: ns(700),
      'gen_ai.tool.call.duration': 200,
    });
    expect(grepResult).toMatchObject({
      time_unix_nano: ns(1000),
      observed_time_unix_nano: ns(1000),
    });
  });

  it('deduplicates exact base/suffixed afterAgentThought pairs without a timing window', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        model: 'gpt-5.4',
        prompt: 'inspect the file',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        model: 'gpt-5.4',
        text: 'I will read the file.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        tool_name: 'Read',
        tool_use_id: 'call-thought-dedupe',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(300),
        hook_event: 'postToolUse',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        tool_name: 'Read',
        tool_use_id: 'call-thought-dedupe',
        tool_output: 'file contents',
        duration_ms: 100,
      },
      {
        // The duplicate is intentionally delayed well beyond 100ms.
        _journal_ts: iso(5000),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe-0-rgr9',
        model: 'gpt-5.4',
        text: 'I will read the file.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(5200),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        model: 'gpt-5.4',
        text: 'Now I can answer.',
        duration_ms: 100,
      },
      {
        _journal_ts: iso(5300),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        model: 'gpt-5.4',
        text: 'done',
      },
      {
        _journal_ts: iso(5400),
        hook_event: 'stop',
        conversation_id: 'conv-thought-dedupe',
        generation_id: 'turn-thought-dedupe',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-thought-dedupe' });

    const requests = records.filter(record => record['event.name'] === 'llm.request');
    const secondResponse = records.find(record =>
      record['event.name'] === 'llm.response' &&
      record['gen_ai.step.id'] === 'turn-thought-dedupe:s2'
    );
    const reasoningParts = secondResponse?.['gen_ai.output.messages']?.[0]?.parts
      ?.filter((part: Record<string, unknown>) => part.type === 'reasoning') ?? [];

    expect(requests).toHaveLength(2);
    expect(reasoningParts).toEqual([
      { type: 'reasoning', content: 'Now I can answer.' },
    ]);
  });

  it('does not deduplicate identical base afterAgentThought events without a suffixed pair', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-base-thoughts',
        generation_id: 'turn-base-thoughts',
        model: 'gpt-5.4',
        prompt: 'continue',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-base-thoughts',
        generation_id: 'turn-base-thoughts',
        model: 'gpt-5.4',
        text: 'Same text can be emitted by two real callbacks.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-base-thoughts',
        generation_id: 'turn-base-thoughts',
        model: 'gpt-5.4',
        text: 'Same text can be emitted by two real callbacks.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(300),
        hook_event: 'stop',
        conversation_id: 'conv-base-thoughts',
        generation_id: 'turn-base-thoughts',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-base-thoughts' });

    const response = records.find(record => record['event.name'] === 'llm.response');
    const reasoningParts = response?.['gen_ai.output.messages']?.[0]?.parts
      ?.filter((part: Record<string, unknown>) => part.type === 'reasoning') ?? [];

    expect(reasoningParts).toHaveLength(2);
  });

  it('does not open a new step while a synchronous tool is still active', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        model: 'gpt-5.4',
        prompt: 'inspect the file',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        model: 'gpt-5.4',
        text: 'I will inspect it.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        tool_name: 'Read',
        tool_use_id: 'call-active-read',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(300),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        model: 'gpt-5.4',
        text: 'This callback arrived before the read result.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(500),
        hook_event: 'postToolUse',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        tool_name: 'Read',
        tool_use_id: 'call-active-read',
        tool_output: 'file contents',
        duration_ms: 300,
      },
      {
        _journal_ts: iso(700),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        model: 'gpt-5.4',
        text: 'Now the result is available.',
        duration_ms: 100,
      },
      {
        _journal_ts: iso(800),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        model: 'gpt-5.4',
        text: 'done',
      },
      {
        _journal_ts: iso(900),
        hook_event: 'stop',
        conversation_id: 'conv-active-tool',
        generation_id: 'turn-active-tool',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-active-tool' });

    const requests = records.filter(record => record['event.name'] === 'llm.request');
    const firstResponse = records.find(record =>
      record['event.name'] === 'llm.response' &&
      record['gen_ai.step.id'] === 'turn-active-tool:s1'
    );
    const secondRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'] === 'turn-active-tool:s2'
    );
    const firstReasoning = firstResponse?.['gen_ai.output.messages']?.[0]?.parts
      ?.filter((part: Record<string, unknown>) => part.type === 'reasoning')
      ?.map((part: Record<string, unknown>) => part.content);

    expect(requests).toHaveLength(2);
    expect(firstReasoning).toEqual([
      'I will inspect it.',
      'This callback arrived before the read result.',
    ]);
    expect(BigInt(secondRequest!.time_unix_nano)).toBeGreaterThanOrEqual(BigInt(ns(500)));
    expect(secondRequest?.['gen_ai.input.messages_delta']?.map((message: Record<string, unknown>) => message.role))
      .toEqual(['assistant', 'tool']);
  });

  it('recovers the next step when a synchronous tool completion hook is missing', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        model: 'gpt-5.4',
        prompt: 'inspect and continue',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        model: 'gpt-5.4',
        text: 'I will inspect the file.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        tool_name: 'Read',
        tool_use_id: 'call-result-never-arrives',
        tool_input: { path: 'missing.ts' },
      },
      {
        _journal_ts: iso(400),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        model: 'gpt-5.4',
        text: 'I can continue despite the missing completion hook.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(500),
        hook_event: 'preToolUse',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        tool_name: 'Shell',
        tool_use_id: 'call-normal-shell',
        tool_input: { command: 'echo ok' },
      },
      {
        _journal_ts: iso(600),
        hook_event: 'postToolUse',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        tool_name: 'Shell',
        tool_use_id: 'call-normal-shell',
        tool_output: 'ok',
      },
      {
        _journal_ts: iso(800),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        model: 'gpt-5.4',
        text: 'The normal tool completed.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(900),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        model: 'gpt-5.4',
        text: 'done',
      },
      {
        _journal_ts: iso(1000),
        hook_event: 'stop',
        conversation_id: 'conv-missing-tool-result',
        generation_id: 'turn-missing-tool-result',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-missing-tool-result' });

    const requests = records.filter(record => record['event.name'] === 'llm.request');
    const responses = records.filter(record => record['event.name'] === 'llm.response');
    const secondRequest = requests.find(record =>
      record['gen_ai.step.id'] === 'turn-missing-tool-result:s2'
    );
    const thirdRequest = requests.find(record =>
      record['gen_ai.step.id'] === 'turn-missing-tool-result:s3'
    );

    expect(requests).toHaveLength(3);
    expect(responses).toHaveLength(3);
    expect(secondRequest?.['gen_ai.input.messages_delta']).toBeUndefined();
    const thirdDelta = thirdRequest?.['gen_ai.input.messages_delta'] ?? [];
    expect(thirdDelta.map((message: Record<string, unknown>) => message.role))
      .toEqual(['assistant', 'tool']);
    expect(thirdDelta[0]?.parts?.find((part: Record<string, unknown>) => part.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      id: 'call-normal-shell',
      name: 'Shell',
    });
    expect(thirdDelta[1]?.parts).toEqual([
      {
        type: 'tool_call_response',
        id: 'call-normal-shell',
        response: 'ok',
      },
    ]);
  });

  it('drains active synchronous tools on postToolUseFailure', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        model: 'gpt-5.4',
        prompt: 'read a missing file',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        model: 'gpt-5.4',
        text: 'I will read it.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        tool_name: 'Read',
        tool_use_id: 'call-failing-read',
        tool_input: { path: 'missing.ts' },
      },
      {
        _journal_ts: iso(300),
        hook_event: 'postToolUseFailure',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        tool_name: 'Read',
        tool_use_id: 'call-failing-read',
        error_message: 'File not found',
      },
      {
        _journal_ts: iso(500),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        model: 'gpt-5.4',
        text: 'The read failed, so I will recover.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(600),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        model: 'gpt-5.4',
        text: 'done',
      },
      {
        _journal_ts: iso(700),
        hook_event: 'stop',
        conversation_id: 'conv-tool-failure',
        generation_id: 'turn-tool-failure',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-tool-failure' });

    const requests = records.filter(record => record['event.name'] === 'llm.request');
    expect(requests).toHaveLength(2);
    const secondDelta = requests[1]?.['gen_ai.input.messages_delta'] ?? [];
    expect(secondDelta.map((message: Record<string, unknown>) => message.role))
      .toEqual(['assistant', 'tool']);
    expect(secondDelta[0]?.parts?.find((part: Record<string, unknown>) => part.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      id: 'call-failing-read',
    });
    expect(secondDelta[1]?.parts).toEqual([
      {
        type: 'tool_call_response',
        id: 'call-failing-read',
        response: 'File not found',
      },
    ]);
  });

  it('falls back to tool name when a completion hook omits tool_use_id', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        model: 'gpt-5.4',
        prompt: 'read a file',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        model: 'gpt-5.4',
        text: 'I will read it.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        tool_name: 'Read',
        tool_use_id: 'call-read-with-id',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(300),
        hook_event: 'postToolUseFailure',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        tool_name: 'Read',
        error_message: 'File not found',
      },
      {
        _journal_ts: iso(500),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        model: 'gpt-5.4',
        text: 'The completion omitted its id, but the next step must recover.',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(600),
        hook_event: 'stop',
        conversation_id: 'conv-result-without-id',
        generation_id: 'turn-result-without-id',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-result-without-id' });

    const requests = records.filter(record => record['event.name'] === 'llm.request');
    expect(requests).toHaveLength(2);
  });

  it('only pairs tool calls and results when both have non-empty ids', () => {
    const base = {
      conversation_id: 'conv-null-id-pairing',
      generation_id: 'turn-null-id-pairing',
    };
    const { records } = assembleTurn([
      { ...base, _journal_ts: iso(0), hook_event: 'beforeSubmitPrompt', prompt: 'inspect files' },
      { ...base, _journal_ts: iso(100), hook_event: 'afterAgentThought', text: 'Inspecting.', duration_ms: 50 },
      { ...base, _journal_ts: iso(200), hook_event: 'preToolUse', tool_name: 'Read', tool_use_id: 'call-read', tool_input: {} },
      { ...base, _journal_ts: iso(210), hook_event: 'preToolUse', tool_name: 'Shell', tool_input: {} },
      { ...base, _journal_ts: iso(220), hook_event: 'preToolUse', tool_name: 'Grep', tool_use_id: 'call-grep', tool_input: {} },
      { ...base, _journal_ts: iso(300), hook_event: 'postToolUse', tool_name: 'Read', tool_output: 'read without id' },
      { ...base, _journal_ts: iso(310), hook_event: 'postToolUse', tool_name: 'Grep', tool_use_id: 'call-grep', tool_output: 'grep with id' },
      { ...base, _journal_ts: iso(320), hook_event: 'postToolUse', tool_name: 'Shell', tool_output: 'shell without id' },
      { ...base, _journal_ts: iso(500), hook_event: 'afterAgentThought', text: 'Done inspecting.', duration_ms: 50 },
      { ...base, _journal_ts: iso(600), hook_event: 'stop', status: 'completed' },
    ], { stopConversationId: base.conversation_id });

    const secondRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'] === 'turn-null-id-pairing:s2'
    );
    const toolParts = (secondRequest?.['gen_ai.input.messages_delta'] ?? [])
      .filter((message: Record<string, unknown>) => message.role === 'tool')
      .map((message: { parts: Array<Record<string, unknown>> }) => message.parts[0]);

    expect(toolParts.map((part: Record<string, unknown>) => part.id))
      .toEqual(['call-grep', undefined, undefined]);
    expect(toolParts.map((part: Record<string, unknown>) => part.response))
      .toEqual(['grep with id', 'read without id', 'shell without id']);
  });

  it('guards LLM spans by moving start before the earliest buffered tool call', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-buffered',
        generation_id: 'turn-buffered',
        model: 'gpt-5.4',
        prompt: 'inspect with a delayed thought',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'preToolUse',
        conversation_id: 'conv-buffered',
        generation_id: 'turn-buffered',
        tool_name: 'Read',
        tool_use_id: 'call-buffered-read',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(200),
        hook_event: 'postToolUse',
        conversation_id: 'conv-buffered',
        generation_id: 'turn-buffered',
        tool_name: 'Read',
        tool_use_id: 'call-buffered-read',
        tool_output: 'read result',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(500),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-buffered',
        generation_id: 'turn-buffered',
        model: 'gpt-5.4',
        text: 'The tool call was decided before the reasoning text arrived.',
        duration_ms: 100,
      },
      {
        _journal_ts: iso(600),
        hook_event: 'stop',
        conversation_id: 'conv-buffered',
        generation_id: 'turn-buffered',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-buffered' });

    const firstStepRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'] === 'turn-buffered:s1'
    );
    const firstStepResponse = records.find(record =>
      record['event.name'] === 'llm.response' &&
      record['gen_ai.step.id'] === 'turn-buffered:s1'
    );

    expect(firstStepRequest).toMatchObject({
      time_unix_nano: ns(99),
      observed_time_unix_nano: ns(99),
      'agent.cursor.llm_request_time_source': 'thought_duration',
      'agent.cursor.llm_request_time_guard': 'earliest_tool_call_start_minus_1ms',
    });
    expect(firstStepResponse).toMatchObject({
      time_unix_nano: ns(500),
      observed_time_unix_nano: ns(500),
    });
  });

  it('marks the final tool step response as stop when the turn ends without another LLM step', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-final-tool',
        generation_id: 'turn-final-tool',
        model: 'gpt-5.4',
        prompt: 'inspect and finish',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-final-tool',
        generation_id: 'turn-final-tool',
        model: 'gpt-5.4',
        text: 'I need one tool call.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-final-tool',
        generation_id: 'turn-final-tool',
        tool_name: 'Read',
        tool_use_id: 'call-final-read',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(400),
        hook_event: 'postToolUse',
        conversation_id: 'conv-final-tool',
        generation_id: 'turn-final-tool',
        tool_name: 'Read',
        tool_use_id: 'call-final-read',
        tool_output: 'read result',
        duration_ms: 200,
      },
      {
        _journal_ts: iso(500),
        hook_event: 'stop',
        conversation_id: 'conv-final-tool',
        generation_id: 'turn-final-tool',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-final-tool' });

    const finalResponse = records.find(record =>
      record['event.name'] === 'llm.response' &&
      record['gen_ai.step.id'] === 'turn-final-tool:s1'
    );

    expect(finalResponse?.['gen_ai.response.finish_reasons']).toEqual(['stop']);
    expect(finalResponse?.['gen_ai.output.messages']?.[0]?.finish_reason).toBe('stop');
  });

  it('prefers synthesized Subagent result over duplicate Cursor postToolUse result', () => {
    const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-subagent-transcript-'));
    try {
      const parentTranscriptPath = path.join(transcriptDir, 'parent.jsonl');
      const subagentDir = path.join(transcriptDir, 'subagents');
      const childConvId = 'child-conv';
      fs.mkdirSync(subagentDir, { recursive: true });
      fs.writeFileSync(path.join(subagentDir, `${childConvId}.jsonl`), '', 'utf-8');

      const { records } = assembleTurn([
        {
          _journal_ts: iso(0),
          hook_event: 'beforeSubmitPrompt',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          model: 'gpt-5.4',
          prompt: 'delegate this',
        },
        {
          _journal_ts: iso(100),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          model: 'gpt-5.4',
          text: 'I will delegate this to a subagent.',
          duration_ms: 80,
        },
        {
          _journal_ts: iso(200),
          hook_event: 'preToolUse',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          tool_name: 'Subagent',
          tool_use_id: 'call-subagent',
          tool_input: { prompt: 'inspect details' },
        },
        {
          _journal_ts: iso(300),
          hook_event: 'afterAgentThought',
          conversation_id: childConvId,
          generation_id: 'child-turn',
          model: 'gpt-5.4',
          text: 'Child is inspecting.',
          duration_ms: 50,
        },
        {
          _journal_ts: iso(500),
          hook_event: 'afterAgentResponse',
          conversation_id: childConvId,
          generation_id: 'child-turn',
          model: 'gpt-5.4',
          text: 'child final result',
        },
        {
          _journal_ts: iso(650),
          hook_event: 'postToolUse',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          tool_name: 'Subagent',
          tool_use_id: 'call-subagent',
          tool_output: 'cursor postToolUse result',
          duration_ms: 450,
        },
        {
          _journal_ts: iso(900),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          model: 'gpt-5.4',
          text: 'Now I can summarize.',
          duration_ms: 120,
        },
        {
          _journal_ts: iso(1000),
          hook_event: 'stop',
          conversation_id: 'parent-conv',
          generation_id: 'turn-subagent',
          transcript_path: parentTranscriptPath,
          status: 'completed',
        },
      ], { stopConversationId: 'parent-conv', transcriptPath: parentTranscriptPath });

      const parentSubagentResults = records.filter(record =>
        record['event.name'] === 'tool.result' &&
        record['gen_ai.tool.call.id'] === 'call-subagent' &&
        record['gen_ai.agent.scope'] !== 'subagent'
      );
      const secondStepRequest = records.find(record =>
        record['event.name'] === 'llm.request' &&
        record['gen_ai.step.id'] === 'turn-subagent:s2'
      );
      const secondStepDelta = secondStepRequest?.['gen_ai.input.messages_delta'] ?? [];
      const secondStepFull = secondStepRequest?.['gen_ai.input.messages'] ?? [];

      expect(parentSubagentResults).toHaveLength(1);
      expect(parentSubagentResults[0]).toMatchObject({
        'agent.cursor.hook_event_name': 'subagent_result_synthesized',
        'gen_ai.tool.call.result': { summary: 'child final result' },
      });
      // Delta on s2 preserves the assistant call immediately before its result.
      expect(secondStepDelta).toHaveLength(2);
      expect(secondStepDelta.map(message => message.role)).toEqual(['assistant', 'tool']);
      expect(secondStepDelta[0]?.parts?.find(part => part.type === 'tool_call')).toMatchObject({
        type: 'tool_call',
        id: 'call-subagent',
        name: 'Subagent',
      });
      expect(secondStepDelta[1]?.parts).toHaveLength(1);
      expect(secondStepDelta[1]?.parts?.[0]).toMatchObject({
        type: 'tool_call_response',
        id: 'call-subagent',
        response: 'child final result',
      });
      // Full = cumulative user prompt + assistant call + tool result.
      expect(secondStepFull).toHaveLength(3);
      expect(secondStepFull[0]).toMatchObject({
        role: 'user',
        parts: [{ type: 'text', content: 'delegate this' }],
      });
      expect(secondStepFull[1]).toMatchObject({ role: 'assistant' });
      expect(secondStepFull[2]).toMatchObject({ role: 'tool' });
    } finally {
      fs.rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  it('does not consume a pre-collected Subagent result before its endTs', () => {
    const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-subagent-causality-'));
    try {
      const parentTranscriptPath = path.join(transcriptDir, 'parent.jsonl');
      const subagentDir = path.join(transcriptDir, 'subagents');
      const childConvId = 'child-causality';
      fs.mkdirSync(subagentDir, { recursive: true });
      fs.writeFileSync(path.join(subagentDir, `${childConvId}.jsonl`), '', 'utf-8');

      const { records } = assembleTurn([
        {
          _journal_ts: iso(0),
          hook_event: 'beforeSubmitPrompt',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          model: 'gpt-5.4',
          prompt: 'delegate this',
        },
        {
          _journal_ts: iso(100),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          model: 'gpt-5.4',
          text: 'I will delegate this.',
          duration_ms: 80,
        },
        {
          _journal_ts: iso(200),
          hook_event: 'preToolUse',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          tool_name: 'Task',
          tool_use_id: 'call-subagent-causality',
          tool_input: { prompt: 'inspect details' },
        },
        {
          _journal_ts: iso(300),
          hook_event: 'afterAgentThought',
          conversation_id: childConvId,
          generation_id: 'child-turn-causality',
          model: 'gpt-5.4',
          text: 'Child is working.',
          duration_ms: 50,
        },
        {
          // This is a distinct callback, but it is earlier than the child endTs.
          _journal_ts: iso(400),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          model: 'gpt-5.4',
          text: 'The child has not finished yet.',
          duration_ms: 100,
        },
        {
          _journal_ts: iso(800),
          hook_event: 'afterAgentResponse',
          conversation_id: childConvId,
          generation_id: 'child-turn-causality',
          model: 'gpt-5.4',
          text: 'child final result',
        },
        {
          // duration_ms backdates the raw request start to 500ms. The request
          // must still be clamped to the child result endTs at 800ms.
          _journal_ts: iso(900),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          model: 'gpt-5.4',
          text: 'Now I can use the child result.',
          duration_ms: 400,
        },
        {
          _journal_ts: iso(950),
          hook_event: 'afterAgentResponse',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          model: 'gpt-5.4',
          text: 'done',
        },
        {
          _journal_ts: iso(1000),
          hook_event: 'stop',
          conversation_id: 'parent-causality',
          generation_id: 'turn-subagent-causality',
          transcript_path: parentTranscriptPath,
          status: 'completed',
        },
      ], { stopConversationId: 'parent-causality', transcriptPath: parentTranscriptPath });

      const parentRequests = records.filter(record =>
        record['event.name'] === 'llm.request' &&
        !record['gen_ai.agent.scope']
      );
      const firstResponse = records.find(record =>
        record['event.name'] === 'llm.response' &&
        record['gen_ai.step.id'] === 'turn-subagent-causality:s1'
      );
      const secondRequest = records.find(record =>
        record['event.name'] === 'llm.request' &&
        record['gen_ai.step.id'] === 'turn-subagent-causality:s2'
      );
      const firstReasoning = firstResponse?.['gen_ai.output.messages']?.[0]?.parts
        ?.filter((part: Record<string, unknown>) => part.type === 'reasoning')
        ?.map((part: Record<string, unknown>) => part.content);

      expect(parentRequests).toHaveLength(2);
      expect(firstReasoning).toEqual([
        'I will delegate this.',
        'The child has not finished yet.',
      ]);
      expect(secondRequest).toMatchObject({
        time_unix_nano: ns(800),
        observed_time_unix_nano: ns(800),
        'agent.cursor.llm_request_time_source': 'previous_tool_result_end',
      });
      const secondDelta = secondRequest?.['gen_ai.input.messages_delta'] ?? [];
      expect(secondDelta.map((message: Record<string, unknown>) => message.role))
        .toEqual(['assistant', 'tool']);
      expect(secondDelta[1]?.parts?.[0]).toMatchObject({
        type: 'tool_call_response',
        id: 'call-subagent-causality',
        response: 'child final result',
      });
    } finally {
      fs.rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  it('keeps parallel Task calls from a duplicated thought in the same parent step', () => {
    const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-parallel-subagents-'));
    try {
      const parentTranscriptPath = path.join(transcriptDir, 'parent.jsonl');
      const subagentDir = path.join(transcriptDir, 'subagents');
      fs.mkdirSync(subagentDir, { recursive: true });
      fs.writeFileSync(path.join(subagentDir, 'child-task-1.jsonl'), '', 'utf-8');
      fs.writeFileSync(path.join(subagentDir, 'child-task-2.jsonl'), '', 'utf-8');

      const { records } = assembleTurn([
        {
          _journal_ts: iso(0),
          hook_event: 'beforeSubmitPrompt',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          model: 'composer-2.5-fast',
          prompt: 'run two subagents in parallel',
        },
        {
          _journal_ts: iso(100),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          model: 'composer-2.5-fast',
          text: 'I will launch both tasks in parallel.',
          duration_ms: 80,
        },
        {
          _journal_ts: iso(200),
          hook_event: 'preToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Task',
          tool_use_id: 'call-task-1',
          tool_input: { prompt: 'solve task 1' },
        },
        {
          _journal_ts: iso(210),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel-0-rgr9',
          model: 'composer-2.5-fast',
          text: 'I will launch both tasks in parallel.',
          duration_ms: 80,
        },
        {
          _journal_ts: iso(220),
          hook_event: 'preToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Task',
          tool_use_id: 'call-task-2',
          tool_input: { prompt: 'solve task 2' },
        },
        {
          _journal_ts: iso(300),
          hook_event: 'afterAgentThought',
          conversation_id: 'child-task-1',
          generation_id: 'child-turn-1',
          model: 'composer-2.5-fast',
          text: 'working on task 1',
          duration_ms: 40,
        },
        {
          _journal_ts: iso(320),
          hook_event: 'afterAgentThought',
          conversation_id: 'child-task-2',
          generation_id: 'child-turn-2',
          model: 'composer-2.5-fast',
          text: 'working on task 2',
          duration_ms: 40,
        },
        {
          _journal_ts: iso(500),
          hook_event: 'afterAgentResponse',
          conversation_id: 'child-task-1',
          generation_id: 'child-turn-1',
          model: 'composer-2.5-fast',
          text: 'task 1 result',
        },
        {
          _journal_ts: iso(600),
          hook_event: 'afterAgentResponse',
          conversation_id: 'child-task-2',
          generation_id: 'child-turn-2',
          model: 'composer-2.5-fast',
          text: 'task 2 result',
        },
        {
          _journal_ts: iso(700),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          model: 'composer-2.5-fast',
          text: 'Both tasks finished; I will verify them.',
          duration_ms: 60,
        },
        {
          _journal_ts: iso(710),
          hook_event: 'preToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Shell',
          tool_use_id: 'call-verify-1',
          tool_input: { command: 'verify task 1' },
        },
        {
          _journal_ts: iso(720),
          hook_event: 'preToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Shell',
          tool_use_id: 'call-verify-2',
          tool_input: { command: 'verify task 2' },
        },
        {
          _journal_ts: iso(800),
          hook_event: 'postToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Shell',
          tool_use_id: 'call-verify-1',
          tool_output: 'ok 1',
          duration_ms: 90,
        },
        {
          _journal_ts: iso(810),
          hook_event: 'postToolUse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          tool_name: 'Shell',
          tool_use_id: 'call-verify-2',
          tool_output: 'ok 2',
          duration_ms: 90,
        },
        {
          _journal_ts: iso(900),
          hook_event: 'afterAgentThought',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          model: 'composer-2.5-fast',
          text: 'Everything passed.',
          duration_ms: 50,
        },
        {
          _journal_ts: iso(950),
          hook_event: 'afterAgentResponse',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          model: 'composer-2.5-fast',
          text: 'done',
        },
        {
          _journal_ts: iso(1000),
          hook_event: 'stop',
          conversation_id: 'parent-parallel',
          generation_id: 'turn-parallel',
          transcript_path: parentTranscriptPath,
          status: 'completed',
        },
      ], { stopConversationId: 'parent-parallel', transcriptPath: parentTranscriptPath });

      const parentRecords = records.filter(record => !record['gen_ai.agent.scope']);
      const parentRequests = parentRecords.filter(record => record['event.name'] === 'llm.request');
      const firstStepTaskCalls = parentRecords.filter(record =>
        record['event.name'] === 'tool.call' &&
        record['gen_ai.step.id'] === 'turn-parallel:s1' &&
        record['gen_ai.tool.name'] === 'Task'
      );
      const secondRequest = parentRecords.find(record =>
        record['event.name'] === 'llm.request' &&
        record['gen_ai.step.id'] === 'turn-parallel:s2'
      );
      const secondStepDelta = secondRequest?.['gen_ai.input.messages_delta'] ?? [];

      expect(parentRequests).toHaveLength(3);
      expect(firstStepTaskCalls).toHaveLength(2);
      expect(secondStepDelta.map((message: Record<string, unknown>) => message.role))
        .toEqual(['assistant', 'tool', 'tool']);
      expect(secondStepDelta[0]?.parts
        ?.filter((part: Record<string, unknown>) => part.type === 'tool_call')).toHaveLength(2);
      expect(secondStepDelta.slice(1).every((message: Record<string, unknown>) =>
        Array.isArray(message.parts) && message.parts.length === 1
      )).toBe(true);
      expect(BigInt(secondRequest!.time_unix_nano)).toBeGreaterThanOrEqual(BigInt(ns(600)));
    } finally {
      fs.rmSync(transcriptDir, { recursive: true, force: true });
    }
  });

  it('uses Cursor postToolUse as Subagent result fallback when no child result exists', () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        model: 'gpt-5.4',
        prompt: 'delegate without child transcript',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        model: 'gpt-5.4',
        text: 'I will delegate this.',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        tool_name: 'Subagent',
        tool_use_id: 'call-subagent-fallback',
        tool_input: { prompt: 'inspect details' },
      },
      {
        _journal_ts: iso(500),
        hook_event: 'postToolUse',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        tool_name: 'Subagent',
        tool_use_id: 'call-subagent-fallback',
        tool_output: 'cursor fallback result',
        duration_ms: 300,
      },
      {
        _journal_ts: iso(900),
        hook_event: 'afterAgentThought',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        model: 'gpt-5.4',
        text: 'Now summarize.',
        duration_ms: 120,
      },
      {
        _journal_ts: iso(1000),
        hook_event: 'stop',
        conversation_id: 'parent-fallback',
        generation_id: 'turn-subagent-fallback',
        status: 'completed',
      },
    ], { stopConversationId: 'parent-fallback' });

    const parentSubagentResults = records.filter(record =>
      record['event.name'] === 'tool.result' &&
      record['gen_ai.tool.call.id'] === 'call-subagent-fallback'
    );
    const secondStepRequest = records.find(record =>
      record['event.name'] === 'llm.request' &&
      record['gen_ai.step.id'] === 'turn-subagent-fallback:s2'
    );
    const secondStepDelta = secondStepRequest?.['gen_ai.input.messages_delta'] ?? [];
    const secondStepFull = secondStepRequest?.['gen_ai.input.messages'] ?? [];

    expect(parentSubagentResults).toHaveLength(1);
    expect(parentSubagentResults[0]).toMatchObject({
      'agent.cursor.hook_event_name': 'postToolUse',
      'gen_ai.tool.call.result': 'cursor fallback result',
    });
    // Delta on s2 preserves the assistant call immediately before its result.
    expect(secondStepDelta).toHaveLength(2);
    expect(secondStepDelta.map(message => message.role)).toEqual(['assistant', 'tool']);
    expect(secondStepDelta[0]?.parts?.find((part: Record<string, unknown>) => part.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      id: 'call-subagent-fallback',
      name: 'Subagent',
    });
    expect(secondStepDelta[1]?.parts).toHaveLength(1);
    expect(secondStepDelta[1]?.parts?.[0]).toMatchObject({
      type: 'tool_call_response',
      id: 'call-subagent-fallback',
      response: 'cursor fallback result',
    });
    // Full = cumulative user prompt + assistant call + tool result.
    expect(secondStepFull).toHaveLength(3);
    expect(secondStepFull[0]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', content: 'delegate without child transcript' }],
    });
    expect(secondStepFull[1]).toMatchObject({ role: 'assistant' });
    expect(secondStepFull[2]).toMatchObject({ role: 'tool' });
  });

  // Skip: requires stopGenerationId generation-level isolation (not in this branch)
  it.skip('isolates assembly to the stopping generation when two generations share a conversation', () => {
    // Scenario: GPT quota exhaustion → Cursor auto-switches mid-prompt and
    // re-emits beforeSubmitPrompt with a new generation_id under the SAME
    // conversation_id. The aborted generation's events must not leak into
    // the live (completed) generation's assembled turn.
    const journalEvents = [
      // Gen A — aborted GPT attempt (no actual model output yet)
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-shared',
        generation_id: 'gen-a',
        model: 'gpt-5.4',
        prompt: 'do the task (gpt)',
      },
      // Gen B — auto-switched composer attempt with the same prompt text
      {
        _journal_ts: iso(50),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        model: 'composer-2.5-fast',
        prompt: 'do the task (composer)',
      },
      // Gen A stop arrives later (aborted) — but here we exercise the
      // assembler's generation-scoped filtering directly.
      {
        _journal_ts: iso(60),
        hook_event: 'stop',
        conversation_id: 'conv-shared',
        generation_id: 'gen-a',
        status: 'aborted',
      },
      // Gen B normal flow
      {
        _journal_ts: iso(200),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        model: 'composer-2.5-fast',
        text: 'composer thinking',
        duration_ms: 100,
      },
      {
        _journal_ts: iso(400),
        hook_event: 'preToolUse',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        tool_name: 'Write',
        tool_use_id: 'call-b-write',
        tool_input: { path: 'a.md' },
      },
      {
        _journal_ts: iso(600),
        hook_event: 'postToolUse',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        tool_name: 'Write',
        tool_use_id: 'call-b-write',
        tool_output: 'ok',
        duration_ms: 150,
      },
      {
        _journal_ts: iso(700),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        model: 'composer-2.5-fast',
        text: 'composer done',
        input_tokens: 5,
        output_tokens: 1,
      },
      {
        _journal_ts: iso(800),
        hook_event: 'stop',
        conversation_id: 'conv-shared',
        generation_id: 'gen-b',
        status: 'completed',
      },
    ];

    const { records, consumedConversationIds, consumedGenerationIds } = assembleTurn(journalEvents, {
      stopConversationId: 'conv-shared',
      stopGenerationId: 'gen-b',
    });

    // ENTRY user-prompt record must come from gen-b, not gen-a
    const entryRecord = records.find(r => r['event.name'] === 'other');
    expect(entryRecord?.['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content)
      .toBe('do the task (composer)');
    expect(entryRecord?.['gen_ai.turn.id']).toBe('gen-b');

    // No record should reference gen-a as turn id
    for (const r of records) {
      expect(r['gen_ai.turn.id']).toBe('gen-b');
    }

    // gen-b owns a tool.call/tool.result pair; gen-a's events must not appear
    const toolCalls = records.filter(r => r['event.name'] === 'tool.call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.['gen_ai.tool.call.id']).toBe('call-b-write');

    // Cleanup contract: parent conversation must NOT be globally consumed,
    // so gen-a's lingering events stay in the journal until the aborted
    // stop path cleans them by generation_id.
    expect(consumedGenerationIds.has('gen-b')).toBe(true);
    expect(consumedGenerationIds.has('gen-a')).toBe(false);
    expect(consumedConversationIds.has('conv-shared')).toBe(false);
  });

  // Skip: requires stopGenerationId generation-level isolation (not in this branch)
  it.skip('starts s2 LLM request at the last buffered tool result (composer ReAct split)', () => {
    // Scenario: composer-2.5-fast emits no afterAgentThought; tool calls and
    // results stream before any LLM event arrives. When afterAgentResponse
    // finally fires, the assembler splits into:
    //   s1 = tools + implicit response (finish=tool_calls)
    //   s2 = the final LLM answer
    // Bug guarded here: previously lastStepEndTs stayed at promptEventTs
    // because flushPendingTools never advanced it, so s2's LLM request
    // started at time 0 and the s2 span covered the entire turn.
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        model: 'composer-2.5-fast',
        prompt: 'do many things',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'preToolUse',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        tool_name: 'Read',
        tool_use_id: 'call-c-1',
        tool_input: { path: 'a.ts' },
      },
      {
        _journal_ts: iso(200),
        hook_event: 'postToolUse',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        tool_name: 'Read',
        tool_use_id: 'call-c-1',
        tool_output: 'r1',
        duration_ms: 100,
      },
      {
        _journal_ts: iso(300),
        hook_event: 'preToolUse',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        tool_name: 'Grep',
        tool_use_id: 'call-c-2',
        tool_input: { pattern: 'foo' },
      },
      {
        _journal_ts: iso(450),
        hook_event: 'postToolUse',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        tool_name: 'Grep',
        tool_use_id: 'call-c-2',
        tool_output: 'r2',
        duration_ms: 150,
      },
      {
        _journal_ts: iso(800),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        model: 'composer-2.5-fast',
        text: 'final answer',
        input_tokens: 10,
        output_tokens: 3,
      },
      {
        _journal_ts: iso(900),
        hook_event: 'stop',
        conversation_id: 'conv-composer-split',
        generation_id: 'turn-composer-split',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-composer-split', stopGenerationId: 'turn-composer-split' });

    const s1Request = records.find(r =>
      r['event.name'] === 'llm.request' && r['gen_ai.step.id'] === 'turn-composer-split:s1'
    );
    const s2Request = records.find(r =>
      r['event.name'] === 'llm.request' && r['gen_ai.step.id'] === 'turn-composer-split:s2'
    );
    const s2Response = records.find(r =>
      r['event.name'] === 'llm.response' && r['gen_ai.step.id'] === 'turn-composer-split:s2'
    );

    // s1 still anchors to prompt time (the LLM that decided to call tools)
    // — the timing-guard may pull it slightly back; we just want it not
    // exceeding the first tool's start.
    expect(BigInt(s1Request!.time_unix_nano as string))
      .toBeLessThanOrEqual(BigInt(ns(100)));

    // s2 must start AT or AFTER the last buffered tool.result (iso(450)).
    // Critically it must NOT fall back to prompt time (ns(0)).
    expect(s2Request).toBeDefined();
    expect(BigInt(s2Request!.time_unix_nano as string))
      .toBeGreaterThanOrEqual(BigInt(ns(450)));
    expect(s2Response?.time_unix_nano).toBe(ns(800));
  });

  it('emits assistant tool-call history before the matching result in raw events and the final LLM span', async () => {
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        model: 'gpt-5.4',
        prompt: 'list files',
      },
      {
        _journal_ts: iso(100),
        hook_event: 'afterAgentThought',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        model: 'gpt-5.4',
        text: 'will use ls',
        duration_ms: 50,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        tool_name: 'ls',
        tool_use_id: 'call-1',
        tool_input: { path: '.' },
      },
      {
        _journal_ts: iso(300),
        hook_event: 'postToolUse',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        tool_name: 'ls',
        tool_use_id: 'call-1',
        tool_output: 'a.txt b.txt',
        duration_ms: 80,
      },
      {
        _journal_ts: iso(400),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        model: 'gpt-5.4',
        text: 'done',
        duration_ms: 60,
      },
      {
        _journal_ts: iso(500),
        hook_event: 'stop',
        conversation_id: 'conv-msg',
        generation_id: 'turn-msg',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-msg' });

    const llmRequests = records.filter(r => r['event.name'] === 'llm.request');
    expect(llmRequests).toHaveLength(2);

    // s1: delta = full = [user prompt]
    expect(llmRequests[0]!['gen_ai.input.messages_delta']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'list files' }] },
    ]);
    expect(llmRequests[0]!['gen_ai.input.messages']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'list files' }] },
    ]);

    // s2: delta = [assistant tool call, tool result].
    const s2Delta = llmRequests[1]!['gen_ai.input.messages_delta'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(s2Delta.map(message => message.role)).toEqual(['assistant', 'tool']);
    expect(s2Delta[0]?.parts?.find((part: Record<string, unknown>) => part.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      id: 'call-1',
      name: 'ls',
      arguments: { path: '.' },
    });
    expect(s2Delta[1]?.parts?.[0]).toMatchObject({
      type: 'tool_call_response',
      id: 'call-1',
      response: 'a.txt b.txt',
    });

    const s2Full = llmRequests[1]!['gen_ai.input.messages'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(s2Full.map(message => message.role)).toEqual(['user', 'assistant', 'tool']);
    expect(s2Full[0]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', content: 'list files' }],
    });
    expect(s2Full[1]).toMatchObject({ role: 'assistant' });
    expect(s2Full[2]).toMatchObject({ role: 'tool' });
    expect(s2Full[2]?.parts?.[0]).toMatchObject({
      type: 'tool_call_response',
      id: 'call-1',
      response: 'a.txt b.txt',
    });

    const previousStability = process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
    const previousCapture = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = 'gen_ai_latest_experimental';
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'SPAN_ONLY';
    try {
      const conversion = await convertEventLogToReadableSpans(records);
      expect(conversion.warnings).toEqual([]);
      const llmSpans = conversion.spans
        .filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
      const convertedInput = JSON.parse(String(
        llmSpans[1]?.attributes['gen_ai.input.messages'],
      ));
      expect(convertedInput.map((message: Record<string, unknown>) => message.role))
        .toEqual(['user', 'assistant', 'tool']);
      expect(convertedInput[1].parts.find((part: Record<string, unknown>) => part.type === 'tool_call')).toMatchObject({
        type: 'tool_call',
        id: 'call-1',
      });
      expect(convertedInput[2].parts[0]).toMatchObject({
        type: 'tool_call_response',
        id: 'call-1',
      });
    } finally {
      if (previousStability === undefined) delete process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
      else process.env.OTEL_SEMCONV_STABILITY_OPT_IN = previousStability;
      if (previousCapture === undefined) delete process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
      else process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = previousCapture;
    }

    // Deep-clone isolation: mutating s2's full messages should not affect s1's full.
    s2Full[0]!.role = 'mutated';
    expect(llmRequests[0]!['gen_ai.input.messages']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'list files' }] },
    ]);
  });

  it('opens a final s2 for afterAgentResponse when no afterAgentThought is emitted (composer-2.5-fast)', () => {
    // composer-2.5-fast does not emit afterAgentThought: a turn may look like
    //   beforeSubmitPrompt → preToolUse×N → postToolUse×N → afterAgentResponse → stop
    // We still expect s1 = buffered tools, s2 = final afterAgentResponse text.
    const { records } = assembleTurn([
      {
        _journal_ts: iso(0),
        hook_event: 'beforeSubmitPrompt',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        prompt: 'solve leetcode 1',
      },
      {
        _journal_ts: iso(50),
        hook_event: 'preToolUse',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        tool_name: 'Read',
        tool_use_id: 'tool-aaa',
        tool_input: { file_path: '/tmp/foo.py' },
      },
      {
        _journal_ts: iso(120),
        hook_event: 'postToolUse',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        tool_name: 'Read',
        tool_use_id: 'tool-aaa',
        tool_output: 'class Solution: ...',
        duration_ms: 70,
      },
      {
        _journal_ts: iso(200),
        hook_event: 'preToolUse',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        tool_name: 'Write',
        tool_use_id: 'tool-bbb',
        tool_input: { file_path: '/tmp/foo.py', content: '...' },
      },
      {
        _journal_ts: iso(260),
        hook_event: 'postToolUse',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        tool_name: 'Write',
        tool_use_id: 'tool-bbb',
        tool_output: '{"success":true}',
        duration_ms: 60,
      },
      {
        _journal_ts: iso(320),
        hook_event: 'afterAgentResponse',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        model: 'composer-2.5-fast',
        text: 'Done, both files updated.',
        duration_ms: 40,
        input_tokens: 50000,
        output_tokens: 120,
      },
      {
        _journal_ts: iso(400),
        hook_event: 'stop',
        conversation_id: 'conv-fast',
        generation_id: 'turn-fast',
        status: 'completed',
      },
    ], { stopConversationId: 'conv-fast' });

    const s1Request = records.find(r =>
      r['event.name'] === 'llm.request' && r['gen_ai.step.id'] === 'turn-fast:s1'
    );
    const s1Response = records.find(r =>
      r['event.name'] === 'llm.response' && r['gen_ai.step.id'] === 'turn-fast:s1'
    );
    const s2Request = records.find(r =>
      r['event.name'] === 'llm.request' && r['gen_ai.step.id'] === 'turn-fast:s2'
    );
    const s2Response = records.find(r =>
      r['event.name'] === 'llm.response' && r['gen_ai.step.id'] === 'turn-fast:s2'
    );

    // s1 = buffered tools, s2 = final afterAgentResponse. Both must exist.
    expect(s1Request).toBeDefined();
    expect(s2Request).toBeDefined();
    expect(s1Response).toBeDefined();
    expect(s2Response).toBeDefined();

    // s1 input: delta = [user prompt]; full = [user prompt].
    expect(s1Request!['gen_ai.input.messages_delta']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'solve leetcode 1' }] },
    ]);
    expect(s1Request!['gen_ai.input.messages']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'solve leetcode 1' }] },
    ]);

    // s1's llm.response should carry the tool_call parts for both buffered tools.
    const s1Output = s1Response!['gen_ai.output.messages'] as Array<{ parts: Array<Record<string, unknown>> }>;
    const s1ToolParts = s1Output[0]!.parts!.filter(p => p.type === 'tool_call') as Array<Record<string, unknown>>;
    expect(s1ToolParts).toHaveLength(2);
    expect(s1ToolParts[0]).toMatchObject({ type: 'tool_call', id: 'tool-aaa', name: 'Read' });
    expect(s1ToolParts[1]).toMatchObject({ type: 'tool_call', id: 'tool-bbb', name: 'Write' });

    // s1 should contain both tool.call and tool.result records.
    const s1ToolCalls = records.filter(r =>
      r['event.name'] === 'tool.call' && r['gen_ai.step.id'] === 'turn-fast:s1'
    );
    const s1ToolResults = records.filter(r =>
      r['event.name'] === 'tool.result' && r['gen_ai.step.id'] === 'turn-fast:s1'
    );
    expect(s1ToolCalls).toHaveLength(2);
    expect(s1ToolResults).toHaveLength(2);

    // s2 input preserves the complete assistant output, then one response per tool.
    const s2Delta = s2Request!['gen_ai.input.messages_delta'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(s2Delta.map(message => message.role))
      .toEqual(['assistant', 'tool', 'tool']);
    expect(s2Delta[0].parts.filter(part => part.type === 'tool_call').map(part => part.id))
      .toEqual(['tool-aaa', 'tool-bbb']);
    expect(s2Delta.slice(1).map(message => message.parts[0]?.id))
      .toEqual(['tool-aaa', 'tool-bbb']);

    const s2Full = s2Request!['gen_ai.input.messages'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(s2Full.map(message => message.role))
      .toEqual(['user', 'assistant', 'tool', 'tool']);

    // s2 llm.response should carry the final text but NO tool_call parts.
    const s2Output = s2Response!['gen_ai.output.messages'] as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(s2Output[0]!.parts![0]).toMatchObject({ type: 'text', content: 'Done, both files updated.' });
    const s2ToolParts = s2Output[0]!.parts!.filter(p => p.type === 'tool_call');
    expect(s2ToolParts).toHaveLength(0);
  });
});
