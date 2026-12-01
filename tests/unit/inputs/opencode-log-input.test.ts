import { describe, expect, it } from 'vitest';
import { OpenCodeLogInput } from '../../../src/inputs/opencode-log/opencode-log-input.js';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { nativeInvocationMessageId, projectedInvocationAttributeKeys } from '../../../assets/hooks/shared/invocation-attributes.mjs';

class TestInput extends OpenCodeLogInput {
  normalize(record: Record<string, unknown>) { return this.transformRecord(record); }
}

describe('OpenCode tool payload normalization', () => {
  const input = new TestInput({ stateStore: new StateStore('/unused-state.json') });
  it('retains the V1 user message only as an in-process join key', async () => {
    const record = {
      'event.name': 'llm.response',
      'gen_ai.session.id': 'session-A',
      'gen_ai.turn.id': 'turn-A',
      'agent.opencode.native_response_id': 'msg_assistant',
      'pilot.opencode.user_message_id': 'msg_user',
    };
    const entry = await input.normalize(record);
    expect(entry).not.toBeNull();
    expect(nativeInvocationMessageId(entry!)).toBe('msg_user');
    expect(JSON.stringify(entry)).not.toContain('msg_user');
    expect(entry).not.toHaveProperty('pilot.opencode.user_message_id');
    expect(record['pilot.opencode.user_message_id']).toBe('msg_user');
    const { 'pilot.opencode.user_message_id': _, ...withoutNative } = record;
    const legacy = await input.normalize(withoutNative);
    expect(nativeInvocationMessageId(legacy!)).toBeUndefined();
  });
  it('projects typed attributes from the V1 user message, not the response ID or flat fields', async () => {
    const attributes = { 'memory.user_id': 'tenant:a', 'memory.attempt': 2, 'memory.cached': false };
    const prefix = 'msg_0123456789abAB12CD34EF56GH';
    const requestId = prefix + '~pilot-v1~' + Buffer.from(JSON.stringify(attributes)).toString('base64url');
    const entry = await input.normalize({
      'event.name': 'llm.response',
      'pilot.opencode.user_message_id': requestId,
      'agent.opencode.native_response_id': 'msg_assistant',
      'memory.user_id': 'old flat value',
    });
    expect(entry).toMatchObject(attributes);
    expect(projectedInvocationAttributeKeys(entry!)).toEqual(Object.keys(attributes));
    expect(nativeInvocationMessageId(entry!)).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain('~pilot-v1~');

    const withoutUserMessage = await input.normalize({
      'event.name': 'llm.response',
      'agent.opencode.native_response_id': requestId,
    });
    expect(projectedInvocationAttributeKeys(withoutUserMessage!)).toEqual([]);
    expect(withoutUserMessage?.['memory.user_id']).toBeUndefined();
  });
  it('restores V1 JSON strings and preserves native V2 values without mutating source records', async () => {
    const legacy = { 'event.name': 'tool.call', 'gen_ai.tool.call.arguments': '{"path":"synthetic.txt"}', 'gen_ai.tool.call.result': '[{"type":"text","content":"result"}]' };
    const oldEntry = await input.normalize(legacy);
    const newEntry = await input.normalize({ ...legacy, 'gen_ai.tool.call.arguments': { path: 'synthetic.txt' }, 'gen_ai.tool.call.result': [{ type: 'text', content: 'result' }] });
    expect(oldEntry?.['gen_ai.tool.call.arguments']).toEqual(newEntry?.['gen_ai.tool.call.arguments']);
    expect(oldEntry?.['gen_ai.tool.call.result']).toEqual(newEntry?.['gen_ai.tool.call.result']);
    expect(typeof legacy['gen_ai.tool.call.arguments']).toBe('string');
  });
  it('only projects a validated V2 invocation snapshot when it has a turn identity', async () => {
    const attrs = { 'memory.user_id': 'tenant:a', 'app.attempt': 2, 'app.cached': false };
    const raw = { 'event.name': 'llm.response', 'gen_ai.session.id': 'session-a', 'gen_ai.turn.id': 'turn-a',
      'agent.opencode.collection': 'v2', 'pilot.invocation.attributes': attrs };
    const entry = await input.normalize(raw);
    expect(entry).toMatchObject(attrs);
    expect(projectedInvocationAttributeKeys(entry!)).toEqual(Object.keys(attrs));
    expect(entry).not.toHaveProperty('pilot.invocation.attributes');
    for (const invalid of [
      { ...raw, 'agent.opencode.collection': 'v1' },
      { ...raw, 'gen_ai.turn.id': undefined },
      { ...raw, 'pilot.invocation.attributes': { ...attrs, 'gen_ai.turn.id': 'foreign' } },
    ]) {
      const value = await input.normalize(invalid);
      expect(value?.['memory.user_id']).toBeUndefined();
      expect(projectedInvocationAttributeKeys(value!)).toEqual([]);
    }
  });
  it.each(['plain tool output', '{truncated JSON'])('retains textual payload: %s', async value => {
    const entry = await input.normalize({ 'event.name': 'tool.result', 'gen_ai.tool.call.result': value });
    expect(entry?.['gen_ai.tool.call.result']).toBe(value);
  });
});
