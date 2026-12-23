import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { HubUsage } from '../../../../src/inputs/trae-cn-log/hub-usage.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

it.each([true, false])('joins cache counts by call ID, with continuous stream=%s', async complete => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-hub-'));
  const hub = new HubUsage(root, complete);
  const reply = '1'.repeat(24), session = '2'.repeat(24);
  const event = (seq: number, type: string, data: Record<string, unknown>) => JSON.stringify({
    seq, type, data: JSON.stringify({ reply_to_message_id: reply, ...data }),
  });
  const response = (id: string) => ({
    'event.name': 'llm.response', 'gen_ai.session.id': session,
    'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'tool_call', id }] }],
  }) as AgentActivityEntry;
  try {
    await mkdir(join(root, 'task'));
    const file = join(root, 'task', reply + '.jsonl');
    await writeFile(file, [
      event(1, 'metadata', { session_id: session, trace_id: 'a'.repeat(32) }),
      event(2, 'plan_item', { id: 'pi_one', reasoning_content: 'check the title', tool_call_info: { meta: { llm_toolcall_id: 'call_example' } } }),
      event(3, 'token_usage', { reasoning_tokens: 1, cache_creation_input_tokens: 0, prompt_tokens: 300, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 100 }, total_tokens: 302 }),
      event(4, 'token_usage', { reasoning_tokens: 2, cache_creation_input_tokens: 0, prompt_tokens: 100, completion_tokens: 3, cache_read_input_tokens: 0, prompt_tokens_details: { cached_tokens: 77 }, total_tokens: 103 }),
      event(5, 'plan_item', { id: 'pi_one', reasoning_content: 'check the title again' }),
      event(complete ? 6 : 8, 'done', {}),
    ].join('\n') + '\n');
    await hub.refresh();
    await rm(file);
    await hub.refresh();
    const e = response('call_example');
    hub.enrich(e);
    const reasoning = JSON.stringify(e['gen_ai.output.messages']);
    expect(reasoning.includes('check the title again')).toBe(complete);
    expect(reasoning.match(/check the title/g)?.length ?? 0).toBe(complete ? 1 : 0);
    if (complete) expect(reasoning).toContain('"tool_call_id":"call_example"');
    expect(e['agent.trae-cn.hub.cache_hit_ratio_observed']).toBe(0.25);
    expect(e['gen_ai.usage.reasoning_tokens']).toBe(complete ? 3 : undefined);
    expect(e['gen_ai.usage.cache_creation.input_tokens']).toBe(complete ? 0 : undefined);
    expect(e['gen_ai.usage.total_tokens']).toBe(complete ? 405 : undefined);
    const withoutContent = {
      'event.name': 'llm.response',
      'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_example'],
    } as AgentActivityEntry;
    hub.enrich(withoutContent);
    expect(withoutContent['agent.trae-cn.hub.total_tokens_observed']).toBe(405);
    expect(withoutContent['gen_ai.usage.total_tokens']).toBe(complete ? 405 : undefined);
    expect(withoutContent['gen_ai.output.messages']).toBeUndefined();
    expect(withoutContent['agent.trae-cn.tool_call_ids']).toBeUndefined();
    const partialHook = response('call_example');
    partialHook['gen_ai.usage.input_tokens'] = 400;
    hub.enrich(partialHook);
    expect(partialHook['gen_ai.usage.cache_read.input_tokens']).toBe(complete ? 100 : undefined);
    const conflictingHook = response('call_example');
    conflictingHook['gen_ai.usage.input_tokens'] = 300;
    hub.enrich(conflictingHook);
    expect(conflictingHook['gen_ai.usage.cache_read.input_tokens']).toBeUndefined();
    const other = response('different');
    hub.enrich(other);
    expect(other['agent.trae-cn.hub.trace_id']).toBeUndefined();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { capture: false, matchesHubOwner: true, status: 'error' },
  { capture: true, matchesHubOwner: true, status: 'error' },
  { capture: false, matchesHubOwner: true, status: 'success' },
  { capture: true, matchesHubOwner: true, status: 'success' },
  { capture: true, matchesHubOwner: false, status: 'error' },
])('exports TodoWrite $status with capture=$capture and matching owner=$matchesHubOwner', async ({ capture, matchesHubOwner, status }) => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-todo-'));
  const hub = new HubUsage(root, capture);
  const reply = '1'.repeat(24), session = '2'.repeat(24);
  const args = { todos: [{ id: 'task', status: 'pending' }] };
  const result = status === 'error' ? { message: 'private error detail' } : { todo_list: args };
  try {
    await mkdir(join(root, 'task'));
    const rows = [
      ['metadata', { session_id: session, trace_id: 'a'.repeat(32),
        model_info: { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash', prompt_max_tokens: 936000 } }],
      ['plan_item', { id: 'read', tool_call_info: { meta: { llm_toolcall_id: 'read-call' } } }],
      ['plan_item', { id: 'todo', tool_call_info: { name: 'TodoWrite', params: args,
        result: { status, data: result }, meta: { llm_toolcall_id: 'todo-call' } } }],
      ['plan_item', { id: 'todo', tool_call_info: { name: 'TodoWrite', params: args,
        result: { status, data: { ...result, result: 'UI summary' } }, meta: { llm_toolcall_id: 'todo-call' } } }],
    ] as const;
    await writeFile(join(root, 'task', reply + '.jsonl'), rows.map(([type, data], seq) =>
      JSON.stringify({ type, seq, data: JSON.stringify({ ...data, reply_to_message_id: reply }) })).join('\n') + '\n');
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', trace_id: 'a'.repeat(32), parent_span_id: '1'.repeat(16),
      'gen_ai.session.id': session, 'agent.trae-cn.tool_call_ids': ['read-call'],
      'gen_ai.agent.type': 'trae-cn', 'gen_ai.agent.name': 'trae-cn', 'gen_ai.turn.id': 'turn',
      'gen_ai.step.id': 'step', time_unix_nano: '106', 'gen_ai.turn.end': true,
      ...(capture ? { 'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'Final answer' }] }] } : {}),
    } as unknown as AgentActivityEntry;
    const events = hub.enrich(entry, { expectedSeqs: () => undefined, complete: () => false,
      responses: () => ({ matchesHubOwner, rounds: [
        { id: '3'.repeat(24), at: '100', todos: [{ call: 'todo-call', start: '102', committedAt: '105' }] },
      ] }) });
    // A turn selected by session + tool ID alone may belong to another turn.
    // When the native trace/reply does not confirm ownership the usage is
    // rejected, so the cache model must not be backfilled onto this response
    // either -- otherwise it keeps a foreign turn's model with no usage.
    expect(entry['gen_ai.request.model']).toBe(matchesHubOwner ? 'glm-5.3-flash' : undefined);
    expect(entry['agent.trae-cn.hub.display_model']).toBe(matchesHubOwner ? 'GLM-5.3-Flash' : undefined);
    expect(entry['agent.trae-cn.hub.prompt_max_tokens']).toBe(matchesHubOwner ? 936000 : undefined);
    expect(events?.map(e => e['gen_ai.tool.call.id'])).toEqual(['todo-call', 'todo-call']);
    const includesBody = capture && matchesHubOwner;
    expect(events?.[0]['gen_ai.tool.call.arguments']).toEqual(includesBody ? args : undefined);
    expect(events?.[1]['gen_ai.tool.call.result']).toEqual(includesBody ? result : undefined);
    const answer = { role: 'assistant', parts: [{ type: 'text', content: 'Final answer' }] };
    expect(entry['gen_ai.output.messages']).toEqual(capture ? [
      { role: 'assistant', parts: [expect.objectContaining({ type: 'tool_call', id: 'todo-call' })] }, answer,
    ] : undefined);
    const expectedStatus = matchesHubOwner ? (status === 'error' ? 'failure' : 'success') : undefined;
    expect(events?.[1]['tool.result.status']).toBe(expectedStatus);
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, captureMessageContent: capture,
      protocol: 'http/protobuf', serviceName: 'test', endpoints: [{ name: 'test', endpoint: 'http://localhost:4318' }] },
      undefined, () => ({ export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, async shutdown() {} }));
    try {
      await flusher.sendBatch([{ ...entry, 'event.name': 'llm.request', time_unix_nano: '100', 'gen_ai.turn.end': false }, ...events!, entry]);
    } finally { await flusher.shutdown(); }
    const tool = spans.find(s => s.attributes['gen_ai.tool.call.id'] === 'todo-call');
    expect(tool).toBeDefined();
    expect(tool!.attributes['tool.result.status']).toBe(expectedStatus);
    expect(tool!.status.code === 2).toBe(expectedStatus === 'failure');
    if (!capture) {
      expect(tool!.attributes).not.toHaveProperty('gen_ai.tool.call.arguments');
      expect(tool!.attributes).not.toHaveProperty('gen_ai.tool.call.result');
      expect(JSON.stringify([events, ...spans.map(s => [s.attributes, s.events, s.status])])).not.toContain('private error detail');
    }
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('backfills the model from cache metadata and stamps usage_source=hub', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-model-'));
  const hub = new HubUsage(root, false);
  const reply = '1'.repeat(24), session = '2'.repeat(24);
  const event = (seq: number, type: string, data: Record<string, unknown>) => JSON.stringify({
    seq, type, data: JSON.stringify({ reply_to_message_id: reply, ...data }),
  });
  try {
    await mkdir(join(root, 'task'));
    await writeFile(join(root, 'task', reply + '.jsonl'), [
      event(1, 'metadata', { session_id: session, trace_id: 'a'.repeat(32),
        model_info: { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash', prompt_max_tokens: 936000 } }),
      event(2, 'plan_item', { id: 'pi_one', tool_call_info: { meta: { llm_toolcall_id: 'call_example' } } }),
      event(3, 'token_usage', { prompt_tokens: 300, completion_tokens: 2, total_tokens: 302 }),
      event(4, 'done', {}),
    ].join('\n') + '\n');
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_example'], 'gen_ai.request.model': 'unknown' } as AgentActivityEntry;
    hub.enrich(entry);
    expect(entry['gen_ai.request.model']).toBe('glm-5.3-flash');
    expect(entry['agent.trae-cn.hub.display_model']).toBe('GLM-5.3-Flash');
    expect(entry['agent.trae-cn.hub.prompt_max_tokens']).toBe(936000);
    expect(entry['agent.trae-cn.hub.usage_source']).toBe('hub');
    expect(entry['agent.trae-cn.hub.usage_received']).toBe(1);
    expect(entry['gen_ai.usage.total_tokens']).toBe(302);
    // An explicit model other than 'unknown' is never overwritten.
    const explicit = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_example'], 'gen_ai.request.model': 'gpt-4o' } as AgentActivityEntry;
    hub.enrich(explicit);
    expect(explicit['gen_ai.request.model']).toBe('gpt-4o');
    expect(explicit['agent.trae-cn.hub.usage_source']).toBe('hub');
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('falls back to a session-level model and stamps usage_source=hub_empty without token rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-empty-'));
  const hub = new HubUsage(root, false);
  const reply = '1'.repeat(24), session = '2'.repeat(24);
  const event = (seq: number, type: string, data: Record<string, unknown>) => JSON.stringify({
    seq, type, data: JSON.stringify({ reply_to_message_id: reply, ...data }),
  });
  try {
    await mkdir(join(root, 'task'));
    await writeFile(join(root, 'task', reply + '.jsonl'), [
      event(1, 'metadata', { session_id: session, trace_id: 'a'.repeat(32),
        model_info: { model_name: 'doubao-seed-code' } }),
      event(2, 'plan_item', { id: 'pi_one', tool_call_info: { meta: { llm_toolcall_id: 'call_example' } } }),
      event(3, 'done', {}),
    ].join('\n') + '\n');
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_example'] } as AgentActivityEntry;
    hub.enrich(entry);
    expect(entry['gen_ai.request.model']).toBe('doubao-seed-code');
    expect(entry['agent.trae-cn.hub.usage_source']).toBe('hub_empty');
    expect(entry['gen_ai.usage.total_tokens']).toBeUndefined();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([['forward', ['first', 'second']], ['reversed', ['second', 'first']]] as const)(
  'session fallback agrees per field across turns (%s metadata order)', async (_label, order) => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-order-'));
  const hub = new HubUsage(root, false);
  const session = '2'.repeat(24);
  // Name the two cache files so that the readdir order is actually reversed
  // between the two cases: the same-model turn is scanned first in one order
  // and last in the other.
  const replies = order === 'forward'
    ? { same: '1'.repeat(24), other: '3'.repeat(24) } as const
    : { same: '3'.repeat(24), other: '1'.repeat(24) } as const;
  const metas = {
    same: { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash', prompt_max_tokens: 8192 },
    other: { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash-128K', prompt_max_tokens: 16384 },
  };
  try {
    await mkdir(join(root, 'task'));
    for (const name of Object.keys(replies) as (keyof typeof replies)[]) {
      await writeFile(join(root, 'task', replies[name] + '.jsonl'), [
        JSON.stringify({ seq: 1, type: 'metadata', data: JSON.stringify({ reply_to_message_id: replies[name],
          session_id: session, trace_id: 'a'.repeat(32), model_info: metas[name] }) }),
        JSON.stringify({ seq: 2, type: 'done', data: JSON.stringify({ reply_to_message_id: replies[name] }) }),
      ].join('\n') + '\n');
    }
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_unmatched'] } as AgentActivityEntry;
    hub.enrich(entry);
    // The model name agrees across both turns; the optional fields conflict,
    // so neither is taken -- and the result does not depend on file scan order.
    expect(entry['gen_ai.request.model']).toBe('glm-5.3-flash');
    expect(entry['agent.trae-cn.hub.display_model']).toBeUndefined();
    expect(entry['agent.trae-cn.hub.prompt_max_tokens']).toBeUndefined();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('session fallback copies optional fields when all turns carrying them agree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-agree-'));
  const hub = new HubUsage(root, false);
  const session = '2'.repeat(24);
  const replies = ['1'.repeat(24), '3'.repeat(24)];
  const infos = [
    { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash', prompt_max_tokens: 8192 },
    { model_name: 'glm-5.3-flash', display_model_name: 'GLM-5.3-Flash', prompt_max_tokens: 16384 },
  ];
  try {
    await mkdir(join(root, 'task'));
    for (let i = 0; i < replies.length; i++) {
      await writeFile(join(root, 'task', replies[i] + '.jsonl'), [
        JSON.stringify({ seq: 1, type: 'metadata', data: JSON.stringify({ reply_to_message_id: replies[i],
          session_id: session, trace_id: 'a'.repeat(32), model_info: infos[i] }) }),
        JSON.stringify({ seq: 2, type: 'done', data: JSON.stringify({ reply_to_message_id: replies[i] }) }),
      ].join('\n') + '\n');
    }
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_unmatched'] } as AgentActivityEntry;
    hub.enrich(entry);
    expect(entry['gen_ai.request.model']).toBe('glm-5.3-flash');
    // display name agrees on both turns -> taken; prompt limit conflicts -> dropped.
    expect(entry['agent.trae-cn.hub.display_model']).toBe('GLM-5.3-Flash');
    expect(entry['agent.trae-cn.hub.prompt_max_tokens']).toBeUndefined();
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('stamps usage_source=unavailable when no cache turn exists and backfills the model per session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pilot-trae-unavail-'));
  const hub = new HubUsage(root, false);
  const reply = '1'.repeat(24), session = '2'.repeat(24), other = '3'.repeat(24);
  const event = (seq: number, type: string, data: Record<string, unknown>) => JSON.stringify({
    seq, type, data: JSON.stringify({ reply_to_message_id: reply, ...data }),
  });
  try {
    await mkdir(join(root, 'task'));
    // Only a foreign session is cached; the target session has no file at all.
    await writeFile(join(root, 'task', reply + '.jsonl'), [
      event(1, 'metadata', { session_id: other, trace_id: 'a'.repeat(32),
        model_info: { model_name: 'qwen3-coder' } }),
      event(2, 'done', {}),
    ].join('\n') + '\n');
    await hub.refresh();
    const entry = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_example'] } as AgentActivityEntry;
    hub.enrich(entry);
    expect(entry['agent.trae-cn.hub.usage_source']).toBe('unavailable');
    expect(entry['gen_ai.usage.total_tokens']).toBeUndefined();
    // Same-session turn already in memory backfills the model even after the
    // cache file is gone (file lifetime covers the whole turn).
    const secondReply = 'f'.repeat(24);
    await writeFile(join(root, 'task', secondReply + '.jsonl'), [
      JSON.stringify({ seq: 1, type: 'metadata', data: JSON.stringify({ reply_to_message_id: secondReply,
        session_id: session, trace_id: 'b'.repeat(32), model_info: { model_name: 'glm-5.3-flash' } }) }),
      JSON.stringify({ seq: 2, type: 'done', data: JSON.stringify({ reply_to_message_id: secondReply }) }),
    ].join('\n') + '\n');
    await hub.refresh();
    const next = { 'event.name': 'llm.response', 'gen_ai.session.id': session,
      'agent.trae-cn.tool_call_ids': ['call_other'] } as AgentActivityEntry;
    hub.enrich(next);
    expect(next['gen_ai.request.model']).toBe('glm-5.3-flash');
    expect(next['agent.trae-cn.hub.usage_source']).toBe('unavailable');
  } finally {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
