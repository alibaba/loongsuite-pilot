import { describe, it, expect } from 'vitest';
import { applyAgentContentPolicy } from '../../../src/normalization/agent-content-policy.js';
import { ClientType } from '../../../src/types/index.js';
import type { AgentActivityEntry, AgentsConfig } from '../../../src/types/index.js';

function makeEntry(overrides: Partial<AgentActivityEntry> = {}): AgentActivityEntry {
  return {
    time_unix_nano: '1700000000000000000',
    'event.id': 'event-1',
    'event.name': 'tool.result',
    'user.id': 'user-1',
    'gen_ai.session.id': 'session-1',
    'gen_ai.agent.type': ClientType.Cursor,
    'gen_ai.provider.name': 'openai',
    'gen_ai.request.model': 'gpt-5.5',
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.input.messages': [{ role: 'user', content: 'secret prompt' }],
    'gen_ai.input.messages_delta': [{ role: 'user', content: 'secret delta' }],
    'gen_ai.output.messages': [{ type: 'text', content: 'secret response' }],
    'gen_ai.tool.call.arguments': { command: 'cat secret.txt' },
    'gen_ai.tool.call.result': { output: 'secret output' },
    'gen_ai.system_instructions': [{ type: 'text', content: 'secret system prompt' }],
    'gen_ai.tool.description': 'internal description',
    'gen_ai.tool.definitions': [{ type: 'function', name: 'internal_tool' }],
    content: 'legacy secret',
    inlineDiffMessage: 'legacy diff',
    'agent.content': 'agent secret',
    'agent.inline_diff_message': 'agent diff',
    'agent.file_path': '/workspace/app.ts',
    ...overrides,
  };
}

describe('applyAgentContentPolicy', () => {
  it('preserves content fields when message content capture is enabled', () => {
    const entry = makeEntry();
    const result = applyAgentContentPolicy(entry, {
      [ClientType.Cursor]: { captureMessageContent: true },
    });

    expect(result).not.toBe(entry);
    expect(result['gen_ai.input.messages']).toEqual(entry['gen_ai.input.messages']);
    expect(result['gen_ai.tool.call.result']).toEqual(entry['gen_ai.tool.call.result']);
    expect(result.content).toBe('legacy secret');
    expect(result['agent.content']).toBe('agent secret');
  });

  it('deletes content fields when message content capture is disabled', () => {
    const result = applyAgentContentPolicy(makeEntry(), {
      [ClientType.Cursor]: { captureMessageContent: false },
    });

    expect(result).not.toHaveProperty('gen_ai.input.messages');
    expect(result).not.toHaveProperty('gen_ai.input.messages_delta');
    expect(result).not.toHaveProperty('gen_ai.output.messages');
    expect(result).not.toHaveProperty('gen_ai.tool.call.arguments');
    expect(result).not.toHaveProperty('gen_ai.tool.call.result');
    expect(result).not.toHaveProperty('gen_ai.system_instructions');
    expect(result).not.toHaveProperty('gen_ai.tool.definitions');
    expect(result).not.toHaveProperty('gen_ai.tool.description');
    expect(result).not.toHaveProperty('content');
    expect(result).not.toHaveProperty('inlineDiffMessage');
    expect(result).not.toHaveProperty('agent.content');
    expect(result).not.toHaveProperty('agent.inline_diff_message');
  });

  it('retains non-content metadata when message content capture is disabled', () => {
    const result = applyAgentContentPolicy(makeEntry(), {
      [ClientType.Cursor]: { captureMessageContent: false },
    });

    expect(result['event.name']).toBe('tool.result');
    expect(result['gen_ai.agent.type']).toBe(ClientType.Cursor);
    expect(result['gen_ai.session.id']).toBe('session-1');
    expect(result['gen_ai.request.model']).toBe('gpt-5.5');
    expect(result['gen_ai.usage.input_tokens']).toBe(12);
    expect(result['agent.file_path']).toBe('/workspace/app.ts');
  });

  it('removes guardrail reasons from records and nested attributes while keeping rule metadata', () => {
    const fields = {
      'gen_ai.guardrail.reason': 'Confidential customer acquisition terms: discount 37 percent',
      'gen_ai.guardrail.action': 'block' as const,
      'gen_ai.guardrail.rule_id': 'business-policy',
      'gen_ai.guardrail.rule_version': '2',
    };
    const result = applyAgentContentPolicy(makeEntry({ ...fields, attributes: fields }), {
      [ClientType.Cursor]: { captureMessageContent: false },
    });
    expect(result).not.toHaveProperty('gen_ai.guardrail.reason');
    expect(result.attributes).not.toHaveProperty('gen_ai.guardrail.reason');
    expect(result).toMatchObject({ 'gen_ai.guardrail.action': 'block', 'gen_ai.guardrail.rule_id': 'business-policy',
      'gen_ai.guardrail.rule_version': '2' });
    expect(result.attributes).toMatchObject({ 'gen_ai.guardrail.rule_id': 'business-policy' });
    const retained = applyAgentContentPolicy(makeEntry(fields), {
      [ClientType.Cursor]: { captureMessageContent: true },
    });
    expect(retained).not.toHaveProperty('gen_ai.guardrail.reason');
  });

  it('removes Qoder Work legacy body fields while preserving tool identity', () => {
    const result = applyAgentContentPolicy(makeEntry({
      'gen_ai.agent.type': ClientType.QoderWork,
      'agent._cinput': { command: 'private command' },
      'agent._ctext': 'private prompt',
      'agent._ccontent': 'private result',
      'agent._cthinking': 'private reasoning',
      'agent._cname': 'terminal',
      attributes: { _ctext: 'nested private prompt', _cid: 'tool-1' },
    }), { [ClientType.QoderWork]: { captureMessageContent: false } });

    for (const field of ['agent._cinput', 'agent._ctext', 'agent._ccontent', 'agent._cthinking']) {
      expect(result).not.toHaveProperty(field);
    }
    expect(result.attributes).not.toHaveProperty('_ctext');
    expect(result.attributes).toHaveProperty('_cid', 'tool-1');
    expect(result['agent._cname']).toBe('terminal');
  });

  it('does not mutate the input entry', () => {
    const entry = makeEntry();
    applyAgentContentPolicy(entry, {
      [ClientType.Cursor]: { captureMessageContent: false },
    });

    expect(entry['gen_ai.input.messages']).toBeDefined();
    expect(entry['gen_ai.tool.call.result']).toBeDefined();
    expect(entry['agent.content']).toBe('agent secret');
  });

  it('uses fail-open defaults for missing agent policy', () => {
    const result = applyAgentContentPolicy(makeEntry(), {});

    expect(result['gen_ai.input.messages']).toBeDefined();
    expect(result['gen_ai.tool.call.result']).toBeDefined();
  });

  it('ignores unsupported agent config fields for this stage', () => {
    const config = {
      [ClientType.Cursor]: {
        captureMessageContent: true,
        unknownFutureOption: true,
      },
    } as unknown as AgentsConfig;

    const result = applyAgentContentPolicy(makeEntry(), config);

    expect(result['gen_ai.input.messages']).toEqual([{ role: 'user', content: 'secret prompt' }]);
    expect(result['gen_ai.tool.call.result']).toEqual({ output: 'secret output' });
  });

  it('uses legacy agent.type as policy lookup fallback', () => {
    const result = applyAgentContentPolicy(makeEntry({
      'gen_ai.agent.type': undefined,
      'agent.type': ClientType.Cursor,
      'input.messages': [{ role: 'user', content: 'legacy secret' }],
    }), {
      [ClientType.Cursor]: { captureMessageContent: false },
    });

    expect(result).not.toHaveProperty('input.messages');
  });

  it('removes the Codex tool source along with disabled definitions on replay', () => {
    const entry = makeEntry({
      'gen_ai.agent.type': ClientType.CodexCliHook,
      'agent.codex.tool_definitions_source': 'request',
    });
    const result = applyAgentContentPolicy(entry, {
      codex: { captureMessageContent: true, captureToolDefinitions: false },
    });
    expect(result).not.toHaveProperty('gen_ai.tool.definitions');
    expect(result).not.toHaveProperty('gen_ai.tool.description');
    expect(result).not.toHaveProperty('agent.codex.tool_definitions_source');
    expect(result['gen_ai.input.messages']).toEqual(entry['gen_ai.input.messages']);
  });

  it('honors both Hermes keys on replay without changing user text or tool payloads', () => {
    const entry = makeEntry({
      'gen_ai.agent.type': ClientType.Hermes,
      'gen_ai.input.messages': [
        { role: 'user', parts: [{ type: 'text', content: 'literal system prompt' }] },
        { role: 'assistant', additional_tools: ['private-schema'], parts: [
          { type: 'tool_call', name: 'lookup', arguments: { tools: 'keep-arguments' } },
        ] },
      ],
      attributes: { 'input.messages_delta': [{ role: 'developer', content: 'private-prompt' }] },
    });
    const before = JSON.stringify(entry);
    const result = applyAgentContentPolicy(entry, {
      hermes: { captureMessageContent: true, captureToolDefinitions: false },
      'hermes-agent': { captureMessageContent: true, captureSystemInstructions: false },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-schema|private-prompt|secret system prompt|internal_tool/);
    expect(JSON.stringify(result)).toContain('literal system prompt');
    expect(JSON.stringify(result)).toContain('keep-arguments');
    expect(result['gen_ai.tool.call.result']).toEqual(entry['gen_ai.tool.call.result']);
    expect(JSON.stringify(entry)).toBe(before);
  });

  it('maps Hermes telemetry to the hermes-agent content policy', () => {
    const result = applyAgentContentPolicy(makeEntry({
      'gen_ai.agent.type': ClientType.Hermes,
    }), {
      'hermes-agent': { captureMessageContent: false },
    });

    expect(result).not.toHaveProperty('gen_ai.input.messages');
    expect(result).not.toHaveProperty('gen_ai.output.messages');
    expect(result).not.toHaveProperty('gen_ai.tool.call.arguments');
    expect(result).not.toHaveProperty('gen_ai.tool.call.result');
  });
});
