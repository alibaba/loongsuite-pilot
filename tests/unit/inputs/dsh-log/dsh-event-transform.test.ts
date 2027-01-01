import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { projectLogEntry } from '../../../../src/normalization/entry-builder.js';
import { applyInvocationIdentity, INVOCATION_USER_ID_FIELD } from '../../../../src/normalization/invocation-identity.js';
import { ClientType } from '../../../../src/types/index.js';
import {
  transformDshRecord,
  transformDshRecordEntries,
  newState,
} from '../../../../src/inputs/dsh/dsh-event-transform.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

// Ground-truth fixture: real dsh 3-step / 2-tool ReAct run captured by
// the loongsuite-pilot-observability probe plugin (issue AGE-1534,
// attachment 019ffc45). 155 records, 18 distinct event types. Do NOT
// synthesize or alter — every assertion below ties to a real line.
const FIXTURE = path.join(__dirname, '..', '..', '..', 'fixtures', 'dsh', 'dsh-probe-events-real.jsonl');
const FIXTURE_SID = 'session-d79193cc-deea-4e24-bc36-52dabbf8530f';

interface LoadedRecords {
  records: Record<string, unknown>[];
  entries: AgentActivityEntry[];
}

async function loadAll(): Promise<LoadedRecords> {
  const text = await fs.readFile(FIXTURE, 'utf-8');
  const records = text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  const state = newState();
  const entries: AgentActivityEntry[] = [];
  for (const r of records) {
    const e = transformDshRecord(r as Record<string, unknown>, ClientType.Dsh, state);
    if (e) entries.push(e);
  }
  return { records, entries };
}

describe('dsh-event-transform (real fixture)', () => {
  it('processes the full fixture without throwing', async () => {
    const { records, entries } = await loadAll();
    expect(records.length).toBe(155);
    expect(entries.length).toBeGreaterThan(0);
  });

  it('emits exactly one llm.response per LLM call (3 steps → 3 responses)', async () => {
    const { entries } = await loadAll();
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses.length).toBe(3);
    const stepIds = responses.map(e => e['gen_ai.step.id']).sort();
    expect(stepIds).toEqual([
      `${FIXTURE_SID}:1:1`,
      `${FIXTURE_SID}:1:2`,
      `${FIXTURE_SID}:1:3`,
    ]);
  });

  it('emits exactly one llm.request per LLM call', async () => {
    const { entries } = await loadAll();
    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    expect(requests.length).toBe(3);
    for (const r of requests) {
      expect(r['gen_ai.request.model']).toBe('deepseek-v4-flash');
      expect(r['gen_ai.provider.name']).toBe('deepseek-official');
    }
  });

  it('every llm.request carries non-empty gen_ai.input.messages', async () => {
    const { entries } = await loadAll();
    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    expect(requests.length).toBe(3);
    for (const r of requests) {
      const input = r['gen_ai.input.messages'];
      expect(input).toBeDefined();
      const arr = input as unknown[];
      expect(arr.length).toBeGreaterThan(0);
      for (const msg of arr) {
        const m = msg as { role: string; parts: unknown[] };
        expect(['user', 'assistant', 'tool']).toContain(m.role);
        expect(Array.isArray(m.parts)).toBe(true);
      }
    }
  });

  it('llm.request input.messages grows across ReAct steps', async () => {
    const { entries } = await loadAll();
    const requests = entries
      .filter(e => e['event.name'] === 'llm.request')
      .sort((a, b) => (a['gen_ai.step.id'] as string).localeCompare(b['gen_ai.step.id'] as string));
    expect(requests.length).toBe(3);
    const accumulatedDelta: unknown[] = [];
    for (const request of requests) {
      const delta = request['gen_ai.input.messages_delta'] as unknown[];
      expect(delta).toBeDefined();
      accumulatedDelta.push(...delta);
      expect(accumulatedDelta).toEqual(request['gen_ai.input.messages']);
    }
    const step1 = requests[0]['gen_ai.input.messages'] as unknown[];
    expect(step1.length).toBeGreaterThanOrEqual(1);
    expect((step1[0] as { role: string }).role).toBe('user');
    const step2 = requests[1]['gen_ai.input.messages'] as unknown[];
    expect(step2.length).toBeGreaterThan(step1.length);
    const step2Roles = step2.map(m => (m as { role: string }).role);
    expect(step2Roles).toContain('user');
    expect(step2Roles).toContain('assistant');
    expect(step2Roles).toContain('tool');
    const step3 = requests[2]['gen_ai.input.messages'] as unknown[];
    expect(step3.length).toBeGreaterThan(step2.length);
  });

  it('each LLM response has non-empty output.messages, non-zero usage', async () => {
    const { entries } = await loadAll();
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    for (const r of responses) {
      const out = r['gen_ai.output.messages'];
      expect(out).toBeDefined();
      const arr = out as unknown[];
      expect(arr.length).toBeGreaterThan(0);
      expect(r['gen_ai.usage.input_tokens']).toBeGreaterThan(0);
      expect(r['gen_ai.usage.output_tokens']).toBeGreaterThan(0);
      const input = r['gen_ai.usage.input_tokens'] as number;
      const output = r['gen_ai.usage.output_tokens'] as number;
      const total = r['gen_ai.usage.total_tokens'] as number | undefined;
      if (total !== undefined) expect(total).toBe(input + output);
    }
  });

  it('maps real DSH disjoint usage into cumulative Pilot token fields', async () => {
    const { entries } = await loadAll();
    const responses = entries
      .filter(e => e['event.name'] === 'llm.response')
      .sort((a, b) => (a['gen_ai.step.id'] as string).localeCompare(b['gen_ai.step.id'] as string));

    expect(responses.map(r => ({
      input: r['gen_ai.usage.input_tokens'],
      output: r['gen_ai.usage.output_tokens'],
      cacheRead: r['gen_ai.usage.cache_read.input_tokens'],
    }))).toEqual([
      { input: 7_493, output: 105, cacheRead: 0 },
      { input: 7_632, output: 46, cacheRead: 7_552 },
      { input: 7_723, output: 36, cacheRead: 7_552 },
    ]);
  });

  it('includes cache writes in input without double-counting reasoning', () => {
    const r = transformDshRecord({
      type: 'assistant/message',
      sid: 's',
      time: 1000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          source: { provider: 'test', model: 'test-model' },
        },
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 20,
          cacheWriteTokens: 30,
          reasoningTokens: 4,
        },
      },
    }, ClientType.Dsh, newState());

    expect(r!['gen_ai.usage.input_tokens']).toBe(60);
    expect(r!['gen_ai.usage.output_tokens']).toBe(5);
    expect(r!['gen_ai.usage.reasoning.output_tokens']).toBe(4);
    expect(r!['gen_ai.usage.cache_read.input_tokens']).toBe(20);
    expect(r!['gen_ai.usage.cache_creation.input_tokens']).toBe(30);
  });

  it.each([undefined, null, -1, 1.5, '2', Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'omits an invalid reasoning count (%s) without changing output usage', reasoningTokens => {
      const response = transformDshRecord({
        type: 'assistant/message', sid: 's', time: 1000,
        data: { turn: 1, step: 1, usage: { outputTokens: 20, reasoningTokens } },
      }, ClientType.Dsh, newState());

      expect(response!['gen_ai.usage.output_tokens']).toBe(20);
      expect(projectLogEntry(response!)['gen_ai.usage.reasoning.output_tokens']).toBeUndefined();
    },
  );

  it('emits paired tool.call + tool.result with matching call.id', async () => {
    const { entries } = await loadAll();
    const calls = entries.filter(e => e['event.name'] === 'tool.call');
    const results = entries.filter(e => e['event.name'] === 'tool.result');
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(results.length).toBe(calls.length);
    const callIds = calls.map(c => c['gen_ai.tool.call.id']);
    const resultIds = results.map(r => r['gen_ai.tool.call.id']);
    expect(resultIds.sort()).toEqual(callIds.sort());
    expect(calls[0]['gen_ai.tool.name']).toBe('write');
    expect(calls[1]['gen_ai.tool.name']).toBe('read');
    expect(results.map(r => r['gen_ai.tool.name'])).toEqual(['write', 'read']);
  });

  it('all events share a per-turn stable trace_id', async () => {
    const { entries } = await loadAll();
    const traceIds = new Set(entries.map(e => e.trace_id));
    expect(traceIds.size).toBe(1);
    expect([...traceIds][0]).toMatch(/^[a-f0-9]{32}$/);
  });

  it('emits top-level input only for the original source.kind=user message', async () => {
    const { records, entries } = await loadAll();
    const messageSources = records
      .filter(record => record.type === 'user/message')
      .map(record => (record.data as { source?: { kind?: string } }).source?.kind);
    expect(messageSources).toEqual(['user', 'plugin']);

    const userEvents = entries.filter(e => e['event.name'] === 'other');
    expect(userEvents).toHaveLength(1);
    const delta = userEvents[0]['gen_ai.input.messages_delta'] as { role: string; parts: unknown[] }[];
    expect(delta[0].role).toBe('user');
    expect(delta[0].parts.length).toBeGreaterThan(0);
    expect(JSON.stringify(delta)).toContain('Create a hello.txt file');
    expect(JSON.stringify(delta)).not.toContain('Current runtime context');

    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    const firstInput = JSON.stringify(requests[0]['gen_ai.input.messages']);
    expect(firstInput).toContain('Create a hello.txt file');
    expect(firstInput).toContain('Current runtime context');
  });

  it('llm.request and llm.response timestamps differ (non-zero LLM duration)', async () => {
    const { entries } = await loadAll();
    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(requests.length).toBe(responses.length);
    for (let i = 0; i < requests.length; i++) {
      const reqTs = BigInt(requests[i].time_unix_nano as string);
      const respTs = BigInt(responses[i].time_unix_nano as string);
      expect(respTs).toBeGreaterThan(reqTs);
    }
  });

  it('uses native request/context or step/start boundaries instead of first chunks', async () => {
    const { entries } = await loadAll();
    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    expect(requests.map(e => e.time_unix_nano)).toEqual([
      '1786643725829000000',
      '1786643727189000000',
      '1786643727920000000',
    ]);
  });

  it('reports TTFT from the request boundary to the first native output delta', async () => {
    const { entries } = await loadAll();
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.time_to_first_token'])).toEqual([
      671_000_000,
      591_000_000,
      943_000_000,
    ]);
  });

  it('finish_reasons are populated from the streamed finish chunk', async () => {
    const { entries } = await loadAll();
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    const reasons = responses.map(r => r['gen_ai.response.finish_reasons']);
    expect(reasons).toContainEqual(['tool_calls']);
    expect(reasons).toContainEqual(['stop']);
  });

  it('ignores telemetry-only events (session/created, permission, sandbox, title)', async () => {
    const { entries } = await loadAll();
    // Every emitted entry must be a real leaf event (llm/tool/other)
    for (const e of entries) {
      expect(['llm.request', 'llm.response', 'tool.call', 'tool.result', 'other'])
        .toContain(e['event.name']);
    }
  });

  it('does not fabricate tokens/messages when fields are missing', async () => {
    const state = newState();
    const r = transformDshRecord({
      type: 'assistant/message',
      sid: 's',
      time: 1000,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [], source: {} } },
    }, ClientType.Dsh, state);
    expect(r).toBeDefined();
    expect(r!['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(r!['gen_ai.usage.output_tokens']).toBeUndefined();
    expect(r!['gen_ai.response.model']).toBeUndefined();
  });

  it('returns null for session/created and other telemetry events', async () => {
    expect(transformDshRecord({ type: 'session/created', sid: 's', time: 1 }, ClientType.Dsh, newState())).toBeNull();
    expect(transformDshRecord({ type: 'permission/preset', sid: 's', time: 1, data: {} }, ClientType.Dsh, newState())).toBeNull();
    expect(transformDshRecord({ type: 'turn/start', sid: 's', time: 1, data: { turn: 1 } }, ClientType.Dsh, newState())).toBeNull();
  });

  it('returns null when record lacks type or time', async () => {
    expect(transformDshRecord({ sid: 's', time: 1 }, ClientType.Dsh, newState())).toBeNull();
    expect(transformDshRecord({ type: 'user/message' }, ClientType.Dsh, newState())).toBeNull();
  });

  it('omits gen_ai.input.messages when accumulator is empty (no fabrication)', () => {
    // Step 1 with no preceding user/message — pathological case. The
    // transform must NOT fabricate a placeholder input.messages; the
    // field is omitted entirely (硬门禁 #3: 缺失则缺).
    const state = newState();
    state.currentTurnHeader = { model: 'm', provider: 'p', system: 's' };
    state.currentTurn = 1;
    state.currentStep = 1;
    const r = transformDshRecord({
      type: 'assistant/chunk',
      sid: 's',
      time: 1000,
      data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);
    expect(r).toBeDefined();
    expect(r!['event.name']).toBe('llm.request');
    expect(r!['gen_ai.input.messages']).toBeUndefined();
    expect(r!['gen_ai.input.messages_delta']).toBeUndefined();
  });

  it('records TTFT when the first assistant chunk is already an output delta', () => {
    const state = newState();
    transformDshRecord({
      type: 'turn/start', sid: 's', time: 1000, data: { turn: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 's', time: 1010, data: { turn: 1, step: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/header', sid: 's', time: 1020,
      data: { header: { config: { provider: 'p', model: 'm' } } },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/context', sid: 's', time: 1030, data: { turn: 1, step: 1 },
    }, ClientType.Dsh, state);

    const request = transformDshRecord({
      type: 'assistant/chunk', sid: 's', time: 1090,
      data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'hello' } },
    }, ClientType.Dsh, state);
    expect(request?.['event.name']).toBe('llm.request');

    const response = transformDshRecord({
      type: 'assistant/message', sid: 's', time: 1200,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'r', content: [{ type: 'text', text: 'hello' }] },
      },
    }, ClientType.Dsh, state);
    expect(response?.['gen_ai.response.time_to_first_token']).toBe(60_000_000);
  });

  it('omits TTFT when no native request boundary or output delta is available', () => {
    const state = newState();
    state.currentTurn = 1;
    state.currentStep = 1;
    state.currentTurnHeader = { model: 'm', provider: 'p' };
    transformDshRecord({
      type: 'assistant/chunk', sid: 's', time: 1000,
      data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);
    const response = transformDshRecord({
      type: 'assistant/message', sid: 's', time: 1100,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'r', content: [{ type: 'text', text: 'done' }] },
      },
    }, ClientType.Dsh, state);
    expect(response?.['gen_ai.response.time_to_first_token']).toBeUndefined();
  });

  it('emits gen_ai.system_instructions and gen_ai.tool.definitions on llm.request from real request/header', async () => {
    // Bug #2: real dsh request/header carries header.system (system prompt)
    // and header.tools (tool definitions). Both MUST be surfaced onto each
    // llm.request so the OTLP trace's LLM span exposes the agent's
    // instructions and tool surface to ARMS — no fabrication when absent.
    const { entries } = await loadAll();
    const requests = entries.filter(e => e['event.name'] === 'llm.request');
    expect(requests.length).toBe(3);
    for (const r of requests) {
      // header.system is a non-empty string in the fixture
      expect(r['gen_ai.system_instructions']).toBeDefined();
      expect(r['gen_ai.system_instructions']).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'text' }),
      ]));
      // header.tools has 25 entries in the fixture
      expect(r['gen_ai.tool.definitions']).toBeDefined();
      const tools = r['gen_ai.tool.definitions'] as unknown;
      expect(tools).toBeInstanceOf(Array);
      expect((tools as unknown[]).length).toBe(25);
      // Each tool exposes { name, description, parameters }
      const first = (tools as unknown[])[0] as { name?: string; description?: string; parameters?: unknown };
      expect(typeof first.name).toBe('string');
      expect(first.name!.length).toBeGreaterThan(0);
    }
  });

  it('omits gen_ai.tool.definitions when request/header has no tools (no fabrication)', () => {
    // 缺失则缺: when request/header carries no `tools` field, the
    // transform must NOT fabricate an empty array or default value.
    const state = newState();
    state.currentTurnHeader = { model: 'm', provider: 'p', system: 's' }; // no tools
    state.currentTurn = 1;
    state.currentStep = 1;
    const r = transformDshRecord({
      type: 'assistant/chunk',
      sid: 's',
      time: 1000,
      data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);
    expect(r).toBeDefined();
    expect(r!['gen_ai.system_instructions']).toEqual([{ type: 'text', content: 's' }]);
    expect(r!['gen_ai.tool.definitions']).toBeUndefined();
  });

  it('reuses the last session header when a later turn omits request/header', () => {
    const state = newState();
    transformDshRecord({
      type: 'turn/start', sid: 'session-a', time: 1, data: { turn: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 'session-a', time: 2, data: { turn: 1, step: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/header', sid: 'session-a', time: 3,
      data: {
        header: {
          config: { provider: 'deepseek-official', model: 'deepseek-model' },
          system: 'follow the session instructions',
        },
      },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'turn/end', sid: 'session-a', time: 4, data: { turn: 1 },
    }, ClientType.Dsh, state);

    transformDshRecord({
      type: 'turn/start', sid: 'session-a', time: 5, data: { turn: 2 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 'session-a', time: 6, data: { turn: 2, step: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'user/message', sid: 'session-a', time: 7,
      data: { turn: 2, content: [{ type: 'text', text: 'continue' }] },
    }, ClientType.Dsh, state);
    const request = transformDshRecord({
      type: 'assistant/chunk', sid: 'session-a', time: 8,
      data: { turn: 2, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);

    expect(request?.['event.name']).toBe('llm.request');
    expect(request?.['gen_ai.provider.name']).toBe('deepseek-official');
    expect(request?.['gen_ai.request.model']).toBe('deepseek-model');
    expect(request?.['gen_ai.system_instructions']).toEqual([
      { type: 'text', content: 'follow the session instructions' },
    ]);
    expect(JSON.stringify(request?.['gen_ai.input.messages'])).toContain('continue');
  });

  it('prefers a new turn header over the last session header', () => {
    const state = newState();
    state.lastKnownHeader = {
      provider: 'old-provider',
      model: 'old-model',
      system: 'old-system',
    };
    transformDshRecord({
      type: 'turn/start', sid: 'session-a', time: 1, data: { turn: 2 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 'session-a', time: 2, data: { turn: 2, step: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/header', sid: 'session-a', time: 3,
      data: {
        header: {
          config: { provider: 'new-provider', model: 'new-model' },
          system: 'new-system',
        },
      },
    }, ClientType.Dsh, state);
    const request = transformDshRecord({
      type: 'assistant/chunk', sid: 'session-a', time: 4,
      data: { turn: 2, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);

    expect(request?.['gen_ai.provider.name']).toBe('new-provider');
    expect(request?.['gen_ai.request.model']).toBe('new-model');
    expect(request?.['gen_ai.system_instructions']).toEqual([
      { type: 'text', content: 'new-system' },
    ]);
    expect(state.lastKnownHeader).toEqual({
      provider: 'new-provider',
      model: 'new-model',
      system: 'new-system',
      tools: undefined,
    });
  });

  it('ignores a malformed header instead of replacing the last valid header', () => {
    const state = newState();
    state.lastKnownHeader = {
      provider: 'valid-provider',
      model: 'valid-model',
      system: 'valid-system',
    };
    transformDshRecord({
      type: 'turn/start', sid: 'session-a', time: 1, data: { turn: 2 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 'session-a', time: 2, data: { turn: 2, step: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/header', sid: 'session-a', time: 3, data: { header: 'malformed' },
    }, ClientType.Dsh, state);
    const request = transformDshRecord({
      type: 'assistant/chunk', sid: 'session-a', time: 4,
      data: { turn: 2, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);

    expect(state.lastKnownHeader).toEqual({
      provider: 'valid-provider',
      model: 'valid-model',
      system: 'valid-system',
    });
    expect(request?.['gen_ai.provider.name']).toBe('valid-provider');
    expect(request?.['gen_ai.request.model']).toBe('valid-model');
  });

  it('still emits llm.request when no header has ever been observed', () => {
    const state = newState();
    transformDshRecord({
      type: 'turn/start', sid: 'session-a', time: 1, data: { turn: 1 },
    }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'step/start', sid: 'session-a', time: 2, data: { turn: 1, step: 1 },
    }, ClientType.Dsh, state);
    const request = transformDshRecord({
      type: 'assistant/chunk', sid: 'session-a', time: 3,
      data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
    }, ClientType.Dsh, state);

    expect(request?.['event.name']).toBe('llm.request');
    expect(request?.['gen_ai.request.model']).toBeUndefined();
    expect(request?.['gen_ai.system_instructions']).toBeUndefined();
  });
});

// DSH session format v2+ settles a compact stream on assistant/message,
// without top-level assistant/chunk events. Shape verified against published
// @deepseek-ai/dsh-agent-loop@0.1.5-rc.2 and dsh-llm AssistantStreamRecord.
describe('dsh-event-transform (embedded assistant streams)', () => {
  function response(stream: unknown, extra: Record<string, unknown> = {}) {
    return {
      type: 'assistant/message', sid: 'embedded-session', time: 200,
      data: {
        turn: 1, step: 1,
        message: { id: 'response-1', content: [{ type: 'text', text: 'done' }] },
        usage: { inputTokens: 10, outputTokens: 5 },
        stream,
        ...extra,
      },
    };
  }

  it.each([
    ['stop', 'stop'], ['tool-calls', 'tool_calls'], ['max-tokens', 'length'],
    ['error', 'error'], ['aborted', 'cancelled'],
  ])('reads native %s from the same message stream', (kind, expected) => {
    const entry = transformDshRecord(response([
      { type: 'text-chunks', time0: 120, index: 0, dt: [10], texts: ['do', 'ne'] },
      { type: 'chunk', time: 190, chunk: { type: 'finish', reason: { kind } } },
    ]), ClientType.Dsh, newState());
    expect(entry?.['gen_ai.response.finish_reasons']).toEqual([expected]);
    expect(entry?.['gen_ai.response.id']).toBe('response-1');
    expect(entry?.['gen_ai.usage.output_tokens']).toBe(5);
  });

  it('does not borrow an earlier legacy finish for an unknown embedded reason', () => {
    const state = newState();
    transformDshRecord({
      type: 'assistant/chunk', sid: 'embedded-session', time: 100,
      data: { turn: 1, step: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } },
    }, ClientType.Dsh, state);
    const entry = transformDshRecord(response([
      { type: 'chunk', time: 190, chunk: { type: 'finish', reason: { kind: 'future-kind' } } },
    ]), ClientType.Dsh, state);
    expect(entry?.['gen_ai.response.finish_reasons']).toBeUndefined();
    expect(state.pendingFinish.size).toBe(0);
  });

  it('uses the native interruption marker for a cancelled prefix without a finish chunk', () => {
    const entry = transformDshRecord(response([
      { type: 'text-chunks', time0: 120, index: 0, dt: [], texts: ['partial'] },
    ], { interrupted: true }), ClientType.Dsh, newState());
    expect(entry?.['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
  });

  it.each([[], null, [{ type: 'chunk', time: 190, chunk: { type: 'usage' } }]])(
    'leaves absent finish information unknown (%j)', (stream) => {
      const entry = transformDshRecord(response(stream), ClientType.Dsh, newState());
      expect(entry?.['gen_ai.response.finish_reasons']).toBeUndefined();
    },
  );

  it('does not duplicate a request when both legacy chunks and an embedded stream are present', () => {
    const state = newState();
    const request = transformDshRecordEntries({
      type: 'assistant/chunk', sid: 'embedded-session', time: 100,
      data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'done' } },
    }, ClientType.Dsh, state);
    const settled = transformDshRecordEntries(response([
      { type: 'chunk', time: 190, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
    ]), ClientType.Dsh, state);
    expect(request.map(entry => entry['event.name'])).toEqual(['llm.request']);
    expect(settled.map(entry => entry['event.name'])).toEqual(['llm.response']);
    expect(settled[0]['gen_ai.response.finish_reasons']).toEqual(['tool_calls']);
  });

  it.each(['max-tokens', 'aborted'])('also maps native %s in legacy chunks', (kind) => {
    const state = newState();
    transformDshRecord({
      type: 'assistant/chunk', sid: 'embedded-session', time: 100,
      data: { turn: 1, step: 1, chunk: { type: 'finish', reason: { kind } } },
    }, ClientType.Dsh, state);
    const { stream: _stream, ...data } = response([]).data;
    const entry = transformDshRecord({ ...response([]), data }, ClientType.Dsh, state);
    expect(entry?.['gen_ai.response.finish_reasons'])
      .toEqual([kind === 'max-tokens' ? 'length' : 'cancelled']);
  });

  it('settles a legacy failure at the retry boundary and resets the first output clock', () => {
    const state = newState();
    const collect = (type: string, time: number, chunk?: unknown) => transformDshRecordEntries({
      type, time, sid: 's', data: { turn: 1, step: 1, chunk },
    }, ClientType.Dsh, state);
    const records = [
      ...collect('step/start', 10),
      ...collect('assistant/chunk', 20, { type: 'text-delta', text: 'partial' }),
      ...collect('assistant/chunk', 21, { type: 'usage', usage: { outputTokens: 1 } }),
      ...collect('assistant/chunk', 22, { type: 'usage', usage: { outputTokens: 2 } }),
      ...collect('assistant/chunk', 30, { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } } }),
      ...collect('llm/retry', 40), ...collect('llm/retry-started', 100),
      ...collect('assistant/chunk', 110, { type: 'text-delta', text: '' }),
      ...collect('assistant/chunk', 115, { type: 'tool-call-delta', argumentsDelta: '' }),
      ...collect('assistant/chunk', 120, { type: 'tool-call-delta', argumentsDelta: '', name: 'read' }),
      ...collect('assistant/message', 130),
    ];
    expect(records.map(e => e.time_unix_nano)).toEqual(['10000000', '30000000', '100000000', '130000000']);
    expect(records[1]).toMatchObject({ 'error.type': 'TIMEOUT', 'gen_ai.usage.output_tokens': 2 });
    expect(records[3]['gen_ai.usage.output_tokens']).toBeUndefined();
    expect(records[3]['gen_ai.response.time_to_first_token']).toBe(20_000_000);
  });

  it.each(['text-chunks', 'reasoning-chunks', 'tool-call-chunks', 'chunk'])(
    'reads first output timing from %s without expanding the stream', (type) => {
      const state = newState();
      transformDshRecord({
        type: 'step/start', sid: 'embedded-session', time: 100,
        data: { turn: 1, step: 1 },
      }, ClientType.Dsh, state);
      const first = type === 'chunk'
        ? { type, time: 120, chunk: { type: 'text-delta', text: 'done' } }
        : { type, time0: 120, index: 0, dt: [], texts: ['done'], args: ['{}'] };
      const entries = transformDshRecordEntries(response([
        first,
        { type: 'chunk', time: 190, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ]), ClientType.Dsh, state);
      expect(entries.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      expect(entries[1]['gen_ai.response.time_to_first_token']).toBe(20_000_000);
    },
  );
});

describe('dsh-event-transform (message sources)', () => {
  it.each(['plugin', 'future-injected-source'])(
    'keeps source.kind=%s in LLM context without emitting top-level user input',
    (kind) => {
      const state = newState();
      state.currentTurn = 1;
      state.currentStep = 1;

      const injected = transformDshRecord({
        type: 'user/message',
        sid: 'session-a',
        time: 1,
        data: {
          turn: 1,
          source: { kind },
          content: [{ type: 'text', text: 'injected context' }],
        },
      }, ClientType.Dsh, state);
      expect(injected).toBeNull();

      const request = transformDshRecord({
        type: 'assistant/chunk',
        sid: 'session-a',
        time: 2,
        data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
      }, ClientType.Dsh, state);
      expect(JSON.stringify(request?.['gen_ai.input.messages'])).toContain('injected context');
      expect(JSON.stringify(request?.['gen_ai.input.messages_delta'])).toContain('injected context');
    },
  );

  it('preserves the top-level projection for legacy records without source', () => {
    const entry = transformDshRecord({
      type: 'user/message',
      sid: 'legacy-session',
      time: 1,
      data: { content: [{ type: 'text', text: 'legacy prompt' }] },
    }, ClientType.Dsh, newState());

    expect(entry?.['event.name']).toBe('other');
    expect(JSON.stringify(entry?.['gen_ai.input.messages_delta'])).toContain('legacy prompt');
  });

  it('does not treat a malformed present source as a human prompt', () => {
    const entry = transformDshRecord({
      type: 'user/message',
      sid: 'session-a',
      time: 1,
      data: {
        source: {},
        content: [{ type: 'text', text: 'unclassified context' }],
      },
    }, ClientType.Dsh, newState());

    expect(entry).toBeNull();
  });
});

describe('dsh-event-transform (correlation isolation)', () => {
  it('scopes native turn and step numbers by session id', () => {
    const run = (sid: string) => {
      const state = newState();
      transformDshRecord({ type: 'turn/start', sid, time: 1, data: { turn: 1 } }, ClientType.Dsh, state);
      transformDshRecord({ type: 'step/start', sid, time: 2, data: { turn: 1, step: 1 } }, ClientType.Dsh, state);
      transformDshRecord({
        type: 'request/header', sid, time: 3,
        data: { header: { config: { provider: 'p', model: 'm' } } },
      }, ClientType.Dsh, state);
      return transformDshRecord({
        type: 'assistant/chunk', sid, time: 4,
        data: { turn: 1, step: 1, chunk: { type: 'block-start' } },
      }, ClientType.Dsh, state)!;
    };

    const a = run('session-a');
    const b = run('session-b');
    expect(a['gen_ai.turn.id']).toBe('session-a:1');
    expect(b['gen_ai.turn.id']).toBe('session-b:1');
    expect(a['gen_ai.step.id']).toBe('session-a:1:1');
    expect(b['gen_ai.step.id']).toBe('session-b:1:1');
    expect(a['gen_ai.turn.id']).not.toBe(b['gen_ai.turn.id']);
    expect(a.trace_id).not.toBe(b.trace_id);
  });

  it('matches parallel tool results by call id and drops an orphan result', () => {
    const state = newState();
    const base = { sid: 'session-a', time: 10, data: { turn: 1, step: 1 } };
    transformDshRecord({
      ...base,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [
          { type: 'tool-call', id: 'call-a', name: 'read', arguments: '{}' },
          { type: 'tool-call', id: 'call-b', name: 'write', arguments: '{}' },
        ] },
      },
    }, ClientType.Dsh, state);

    const result = (callId: string) => transformDshRecord({
      ...base,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] },
      },
    }, ClientType.Dsh, state);

    expect(result('call-b')?.['gen_ai.tool.name']).toBe('write');
    expect(result('call-a')?.['gen_ai.tool.name']).toBe('read');
    expect(result('orphan')).toBeNull();
  });

  it('clears unfinished turn state at turn/end', () => {
    const state = newState();
    state.currentTurn = 1;
    state.currentStep = 1;
    state.currentTurnHeader = { model: 'old-model', provider: 'old-provider' };
    state.lastKnownHeader = state.currentTurnHeader;
    state.inputMessages.push({ role: 'user', parts: [] });
    state.toolNames.set('call', 'read');
    state.requestStartTimes.set('session-a:1:1', 1);
    state.firstOutputTimes.set('session-a:1:1', 2);

    transformDshRecord({
      type: 'turn/end', sid: 'session-a', time: 2, data: { turn: 1 },
    }, ClientType.Dsh, state);

    expect(state.currentTurn).toBeUndefined();
    expect(state.currentStep).toBeUndefined();
    expect(state.currentTurnHeader).toBeUndefined();
    expect(state.lastKnownHeader).toEqual({ model: 'old-model', provider: 'old-provider' });
    expect(state.inputMessages).toEqual([]);
    expect(state.lastRequestInputMessageCount).toBe(0);
    expect(state.toolNames.size).toBe(0);
    expect(state.requestStartTimes.size).toBe(0);
    expect(state.firstOutputTimes.size).toBe(0);
  });
});

describe('dsh-event-transform (privacy)', () => {
  it('does not carry API keys / credentials from sensitive fields', async () => {
    // Plugin redacts before write; verify transform treats missing/filtered
    // sensitive fields gracefully (no echo, no fabrication).
    const r = transformDshRecord({
      type: 'user/message',
      sid: 's',
      time: 1,
      data: { content: [{ type: 'text', text: 'hi' }], id: 'm1' },
    }, ClientType.Dsh, newState());
    expect(r).toBeDefined();
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/API_KEY|SECRET|PASSWORD|TOKEN|CREDENTIAL/i);
  });
});

describe('dsh-event-transform (agentteams worker identity)', () => {
  const userMessage = {
    type: 'user/message',
    sid: 's',
    time: 1,
    data: { content: [{ type: 'text', text: 'hi' }], id: 'm1' },
  };

  it.each([false, true])('keeps explicit aliases out of native model resolution (source=%s)', hasSource => {
    const custom = { 'request.model': 'caller-model', 'provider.name': 'caller-provider' };
    const source = hasSource ? { model: 'native-model', provider: 'native-provider' } : undefined;
    const entries = transformDshRecordEntries({
      type: 'assistant/message', sid: 'native-session', time: 20,
      ...custom, 'agent.pilot.invocation.span_keys': Object.keys(custom),
      [INVOCATION_USER_ID_FIELD]: 'caller-user',
      data: {
        turn: 1, step: 1,
        message: { id: 'reply', source, content: [{ type: 'text', text: 'ok' }] },
        stream: [{ type: 'chunk', time: 10, chunk: { type: 'text-delta' } }],
      },
    }, ClientType.Dsh, newState());

    expect(entries.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
    for (const entry of entries) {
      applyInvocationIdentity(entry, 'configured-user', 'fallback-user');
      expect(entry['gen_ai.request.model']).toBeUndefined();
      expect(entry['gen_ai.provider.name']).toBe(entry === entries[1] && hasSource ? 'native-provider' : 'unknown');
      expect(projectLogEntry(entry)).toMatchObject({
        ...custom, 'user.id': 'caller-user', 'gen_ai.session.id': 'native-session',
      });
    }
    expect(entries[1]['gen_ai.response.model']).toBe(source?.model);
  });

  it('copies the plugin-stamped worker name onto every emitted entry', () => {
    const entry = transformDshRecord({
      ...userMessage,
      'agent.dsh.preset': 'support',
      'agent.pilot.invocation.span_keys': ['custom.labels', 'custom.team', 'custom.token', 'gen_ai.user.id'],
      'custom.labels': '["a,b","c"]',
      'custom.team': 'Team, A',
      'custom.token': 'must-not-leak',
      'agentcore.task_id': 'dsh-task',
      'agentcore.subtask_depends_on': '["B1","B2"]',
      'agentcore.not_allowlisted': 'not exported',
      resourceAttributes: {
        'agentteams.worker.name': ' planner ',
        'agentteams.instance.id': 'task-42-worker-1',
        'agentteams.token': 'must-not-leak',
      },
    }, ClientType.Dsh, newState());

    expect(entry?.['gen_ai.agent.name']).toBe('planner');
    expect(entry?.['agent.dsh.preset']).toBe('support');
    expect(entry?.['agent.pilot.invocation.span_keys']).toEqual(['custom.labels', 'custom.team']);
    expect(entry?.['custom.labels']).toBe('["a,b","c"]');
    expect(entry?.['custom.team']).toBe('Team, A');
    expect(entry?.['agentcore.task_id']).toBe('dsh-task');
    expect(entry?.['agentcore.subtask_depends_on']).toBe('["B1","B2"]');
    expect(entry?.['agentcore.not_allowlisted']).toBeUndefined();
    expect(entry?.resourceAttributes).toEqual({
      'agentteams.worker.name': 'planner',
      'agentteams.instance.id': 'task-42-worker-1',
    });
    expect(JSON.stringify(entry)).not.toContain('must-not-leak');
  });

  it('uses the selected preset ID for the agent name, independent of the launch profile', () => {
    const entry = transformDshRecord({
      ...userMessage, 'agent.dsh.profile': 'web', 'agent.dsh.preset': 'Support.客服',
    }, ClientType.Dsh);
    expect(entry?.['gen_ai.agent.name']).toBe('dsh:Support.客服');
    expect(entry?.['agent.dsh.preset']).toBe('Support.客服');
    expect(entry?.resourceAttributes).toBeUndefined();
  });

  it('never substitutes a profile or a previous selection for a missing or malformed preset', () => {
    const state = newState();
    transformDshRecord({ ...userMessage, 'agent.dsh.preset': 'standard' }, ClientType.Dsh, state);
    for (const preset of [undefined, {}, ' ', 'a\nb', 'x'.repeat(513)]) {
      const entry = transformDshRecord({
        ...userMessage, 'agent.dsh.profile': 'sdk', 'agent.dsh.preset': preset,
      }, ClientType.Dsh, state);
      expect(entry).not.toBeNull();
      expect(entry?.['agent.dsh.preset']).toBeUndefined();
      expect(entry?.['gen_ai.agent.name']).toBeUndefined();
    }
  });

  it('leaves agent identity unchanged when the source line has no worker context', () => {
    const entry = transformDshRecord(userMessage, ClientType.Dsh, newState());
    expect(entry?.['gen_ai.agent.name']).toBeUndefined();
    expect(entry?.resourceAttributes).toBeUndefined();
  });

  it('drops a blank or oversized worker name', () => {
    const blank = transformDshRecord({
      ...userMessage,
      resourceAttributes: { 'agentteams.worker.name': '   ' },
    }, ClientType.Dsh, newState());
    expect(blank?.['gen_ai.agent.name']).toBeUndefined();
    expect(blank?.resourceAttributes).toBeUndefined();

    const oversized = transformDshRecord({
      ...userMessage,
      resourceAttributes: { 'agentteams.worker.name': 'x'.repeat(513) },
    }, ClientType.Dsh, newState());
    expect(oversized?.['gen_ai.agent.name']).toBeUndefined();
    expect(oversized?.resourceAttributes).toBeUndefined();
  });
});

describe('dsh-event-transform (resolved response model)', () => {
  // Real capture (2026-12-17, session 30bd86dc): with the tokenhub "auto"
  // router configured, assistant/message source.model stays the alias "auto"
  // while the pi-ai replay state carries the gateway-resolved model. The
  // response must report the model that actually served the call.
  const assistantWithSource = (source: Record<string, unknown>) => ({
    type: 'assistant/message',
    sid: 'session-auto',
    time: 200,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        id: 'resp-1',
        content: [{ type: 'text', text: 'ok' }],
        source,
      },
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  });

  it('prefers source.replayState.response.responseModel over the alias', () => {
    const entry = transformDshRecord(assistantWithSource({
      kind: 'model',
      provider: 'tokenhub',
      model: 'auto',
      replayState: {
        response: {
          kind: 'pi-ai',
          api: 'openai-completions',
          provider: 'tokenhub',
          model: 'auto',
          responseModel: 'moma_deepseek-v4.1-flash',
          responseId: 'chatcmpl-1',
          stopReason: 'stop',
        },
      },
    }), ClientType.Dsh, newState());

    expect(entry?.['event.name']).toBe('llm.response');
    expect(entry?.['gen_ai.response.model']).toBe('moma_deepseek-v4.1-flash');
    expect(entry?.['gen_ai.provider.name']).toBe('tokenhub');
  });

  it('falls back to source.model when no replay responseModel exists', () => {
    const entry = transformDshRecord(assistantWithSource({
      kind: 'model',
      provider: 'tokenhub',
      model: 'moma_glm-5.3',
    }), ClientType.Dsh, newState());

    expect(entry?.['gen_ai.response.model']).toBe('moma_glm-5.3');
  });

  it.each([
    ['an empty responseModel', { responseModel: '' }],
    ['a non-string responseModel', { responseModel: 42 }],
    ['a malformed replayState', undefined],
  ])('ignores %s and keeps source.model', (_label, response) => {
    const entry = transformDshRecord(assistantWithSource({
      kind: 'model',
      provider: 'tokenhub',
      model: 'auto',
      ...(response === undefined ? { replayState: 'not-an-object' } : { replayState: { response } }),
    }), ClientType.Dsh, newState());

    expect(entry?.['gen_ai.response.model']).toBe('auto');
  });

  it('leaves the request model as the configured alias', () => {
    const state = newState();
    transformDshRecord({ type: 'turn/start', sid: 'session-auto', time: 1, data: { turn: 1 } }, ClientType.Dsh, state);
    transformDshRecord({
      type: 'request/header', sid: 'session-auto', time: 2,
      data: { header: { config: { provider: 'tokenhub', model: 'auto' } } },
    }, ClientType.Dsh, state);
    const record = assistantWithSource({
      kind: 'model',
      provider: 'tokenhub',
      model: 'auto',
      replayState: { response: { responseModel: 'moma_deepseek-v4.1-flash' } },
    });
    // A request only pairs with its response when the embedded stream records
    // when the first output token arrived.
    const data = record.data as Record<string, unknown>;
    const entries = transformDshRecordEntries({
      ...record,
      data: { ...data, stream: [{ type: 'chunk', time: 100, chunk: { type: 'text-delta' } }] },
    }, ClientType.Dsh, state);

    const request = entries.find(e => e['event.name'] === 'llm.request');
    const response = entries.find(e => e['event.name'] === 'llm.response');
    expect(request?.['gen_ai.request.model']).toBe('auto');
    expect(response?.['gen_ai.response.model']).toBe('moma_deepseek-v4.1-flash');
  });
});
