import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { applyAgentContentPolicy } from '../../../../src/normalization/agent-content-policy.js';
import { DshLogInput } from '../../../../src/inputs/dsh-log/dsh-log-input.js';
import type { InputRuntimeDelta } from '../../../../src/inputs/base/input-runtime-metrics.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

class TestDshLogInput extends DshLogInput {
  runCollect(): Promise<AgentActivityEntry[]> {
    return this.collect();
  }
}

function prefix(
  sid: string,
  provider: string,
  prompt: string,
  system = `${provider}-system`,
): Record<string, unknown>[] {
  return [
    { type: 'turn/start', sid, time: 1, data: { turn: 1 } },
    { type: 'step/start', sid, time: 2, data: { turn: 1, step: 1 } },
    { type: 'user/message', sid, time: 3, data: { content: [{ type: 'text', text: prompt }] } },
    {
      type: 'request/header', sid, time: 4,
      data: { header: { config: { provider, model: `${provider}-model` }, system } },
    },
    { type: 'request/context', sid, time: 5, data: { provider, model: `${provider}-model` } },
  ];
}

function chunk(sid: string, time = 10, turn = 1, step = 1): Record<string, unknown> {
  return {
    type: 'assistant/chunk', sid, time,
    data: { turn, step, chunk: { type: 'block-start' } },
  };
}

async function appendRecords(filePath: string, records: Record<string, unknown>[]): Promise<void> {
  await fs.appendFile(filePath, records.map(record => JSON.stringify(record)).join('\n') + '\n');
}

function serializeRecords(records: Record<string, unknown>[]): string {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n';
}

describe('DshLogInput state isolation and restart recovery', () => {
  let tmpDir: string;
  let statePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-log-input-'));
    statePath = path.join(tmpDir, 'input-state.json');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function makeInput(store = new StateStore(statePath)): Promise<{
    store: StateStore;
    input: TestDshLogInput;
  }> {
    await store.load();
    return {
      store,
      input: new TestDshLogInput({ stateStore: store, sessionDir: tmpDir }),
    };
  }

  type PersistedState = Record<string, {
    lastOffset?: number;
    extra?: Record<string, unknown>;
  }>;

  async function readPersistedState(): Promise<PersistedState> {
    return JSON.parse(await fs.readFile(statePath, 'utf-8')) as PersistedState;
  }

  async function writePersistedState(state: PersistedState): Promise<void> {
    await fs.writeFile(statePath, JSON.stringify(state));
  }

  function stateKey(filePath: string): string {
    return `dsh-log:${filePath}`;
  }

  async function poll(input: TestDshLogInput) {
    const entries: AgentActivityEntry[] = [];
    const collectEntries = (batch: AgentActivityEntry[]) => entries.push(...batch);
    const delta = new Promise<InputRuntimeDelta>(resolve => input.once('input-runtime-delta', resolve));
    input.on('entries', collectEntries);
    try {
      await input.start();
      await input.stop();
      return { entries, metrics: await delta };
    } finally {
      input.off('entries', collectEntries);
    }
  }

  it('rechecks a restored header under stricter content settings', async () => {
    const file = path.join(tmpDir, 'dsh-a.jsonl');
    const records = prefix('a', 'provider', 'keep-prompt');
    records[3].data = { header: { system: 'private-system', tools: [{ name: 'private-schema' }] } };
    await appendRecords(file, records);
    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();
    expect(await fs.readFile(statePath, 'utf8')).not.toMatch(/private-system|private-schema/);
    await appendRecords(file, [chunk('a')]);
    const [request] = await (await makeInput()).input.runCollect();
    expect(JSON.stringify(request)).toContain('private-schema');
    const filtered = applyAgentContentPolicy(request, {
      dsh: { captureMessageContent: true, captureSystemInstructions: false, captureToolDefinitions: false },
    });
    expect(JSON.stringify(filtered)).not.toMatch(/private-system|private-schema/);
    expect(JSON.stringify(filtered)).toContain('keep-prompt');
  });

  it('keeps the shared checkpoint clean on idle polls, including old checkpoint metadata', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'prompt-a'),
      chunk('session-a'),
      { type: 'turn/end', sid: 'session-a', time: 11, data: { turn: 1 } },
    ]);
    const first = await makeInput();
    await poll(first.input);
    const persisted = await readPersistedState();
    delete persisted[stateKey(file)].extra!.dshDiscardedLineStartOffset;
    persisted['another-input'] = { extra: { retained: 'unrelated checkpoint' } };
    await writePersistedState(persisted);

    const second = await makeInput();
    const update = vi.spyOn(second.store, 'update');
    expect((await poll(second.input)).entries).toEqual([]);
    const idle = await poll(second.input);
    expect(idle.entries).toEqual([]);
    expect(idle.metrics).toMatchObject({ rawReadCalls: 0, rawReadBytes: 0, rawInBytes: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(await readPersistedState()).toEqual(persisted);
  });

  it('decodes a complete 12 MiB record and restores its header after restart', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const header = {
      ...prefix('session-a', 'provider-a', 'prompt-a')[3],
      padding: '字'.repeat(4 * 1024 * 1024),
    };
    await appendRecords(file, [header]);
    const bytes = (await fs.stat(file)).size;

    const first = await makeInput();
    const result = await poll(first.input);
    expect(first.store.getOffset(stateKey(file))).toBe(bytes);
    expect(result.metrics).toMatchObject({
      rawReadBytes: bytes,
      rawInBytes: bytes,
      rawInRecords: 1,
      rawInMaxRecordBytes: bytes,
      rawBacklogBytesMax: bytes,
      parseSuccessRecords: 1,
      parseFailedRecords: 0,
    });
    expect(result.metrics.rawReadCalls).toBeGreaterThan(1);
    expect(result.metrics.rawInMaxBatchBytes).toBeLessThanOrEqual(256 * 1024);

    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'prompt-a').slice(0, 3),
      chunk('session-a'),
    ]);
    const second = await makeInput();
    const resumed = await poll(second.input);
    const requests = resumed.entries.filter(entry => entry['event.name'] === 'llm.request');
    expect(requests.map(entry => entry['gen_ai.request.model'])).toEqual(['provider-a-model']);
    // Header restoration reads bytes too, but does not count them as new records.
    expect(resumed.metrics.rawReadBytes).toBeGreaterThan(resumed.metrics.rawInBytes);
    expect(resumed.metrics.rawInRecords).toBe(4);
  });

  it('resumes skipping an oversized line after restart and collects the next records', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const records = prefix('session-a', 'provider-a', 'prompt-a');
    const turnStart = serializeRecords(records.slice(0, 1));
    const oversized = JSON.stringify({ type: 'ignored', padding: 'x'.repeat(25 * 1024 * 1024) }) + '\n';
    const turnStartBytes = Buffer.byteLength(turnStart);
    await fs.writeFile(file, turnStart + oversized);
    const first = await makeInput();
    const initial = await poll(first.input);
    expect(initial.entries).toEqual([]);
    expect(initial.metrics.rawReadBytes).toBe(8 * 1024 * 1024);
    expect(first.store.getOffset(stateKey(file))).toBe(turnStartBytes);

    const skipping = await poll(first.input);
    expect(skipping.metrics.rawReadBytes).toBe(16 * 1024 * 1024);
    expect(skipping.metrics.rawInRecords).toBe(0);
    expect(first.store.getOffset(stateKey(file))).toBe(turnStartBytes + 16 * 1024 * 1024);

    const suffix = serializeRecords([...records.slice(1), chunk('session-a')]);
    await fs.appendFile(file, suffix);
    const second = await makeInput();
    const continued = await poll(second.input);
    expect(continued.entries).toEqual([]);
    // Recovery replays the turn start, not the discarded 16 MiB prefix.
    expect(continued.metrics.rawReadBytes).toBe(turnStartBytes + 8 * 1024 * 1024);
    const resumeOffset = turnStartBytes + 24 * 1024 * 1024;
    expect(second.store.getOffset(stateKey(file))).toBe(resumeOffset);

    const resumed = await poll(second.input);
    expect(resumed.entries.map(entry => entry['event.name'])).toEqual(['other', 'llm.request']);
    const bytes = turnStartBytes + Buffer.byteLength(oversized) + Buffer.byteLength(suffix);
    expect(resumed.metrics).toMatchObject({
      rawReadBytes: bytes - resumeOffset,
      rawInMaxRecordBytes: Buffer.byteLength(oversized),
      rawInRecords: 6,
      parseSuccessRecords: 5,
      parseFailedRecords: 1,
    });
    expect(second.store.getOffset(stateKey(file))).toBe(bytes);
    expect((await poll(second.input)).metrics.rawReadBytes).toBe(0);
  });

  it.each(['truncated', 'replaced'] as const)(
    'clears oversized-line progress when the file is %s',
    async variant => {
      const file = path.join(tmpDir, 'dsh-session-a.jsonl');
      await fs.writeFile(file, 'x'.repeat(16 * 1024 * 1024));
      const first = await makeInput();
      await poll(first.input);
      expect(first.store.getOffset(stateKey(file))).toBe(16 * 1024 * 1024);

      const replacement = variant === 'truncated' ? file : path.join(tmpDir, 'replacement.jsonl');
      await fs.writeFile(replacement, serializeRecords([
        ...prefix('session-new', 'new-provider', 'new-prompt'), chunk('session-new'),
      ]));
      if (variant === 'replaced') await fs.rename(replacement, file);
      const second = await makeInput();
      const resumed = await poll(second.input);
      const requests = resumed.entries.filter(entry => entry['event.name'] === 'llm.request');
      expect(requests.map(entry => entry['gen_ai.session.id'])).toEqual(['session-new']);
      expect(resumed.metrics.parseFailedRecords).toBe(0);
    },
  );

  it('does not re-read a static incomplete tail and collects it after append', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const initial = serializeRecords(prefix('session-a', 'provider-a', 'prompt-a'));
    const partial = JSON.stringify(chunk('session-a'));
    await fs.writeFile(file, initial + partial);
    const { input, store } = await makeInput();
    expect((await poll(input)).metrics).toMatchObject({
      rawReadBytes: Buffer.byteLength(initial + partial),
      rawInBytes: Buffer.byteLength(initial),
      rawInRecords: 5,
    });
    const update = vi.spyOn(store, 'update');
    expect((await poll(input)).metrics).toMatchObject({
      rawReadBytes: 0,
      rawInBytes: 0,
      rawBacklogBytesMax: Buffer.byteLength(partial),
    });
    expect(update).not.toHaveBeenCalled();
    await fs.appendFile(file, '\n{bad json}\n');
    const resumed = await poll(input);
    expect(resumed.entries.map(entry => entry['event.name'])).toEqual(['llm.request']);
    expect(resumed.metrics).toMatchObject({
      rawReadBytes: Buffer.byteLength(partial + '\n{bad json}\n'),
      rawInRecords: 2,
      parseSuccessRecords: 1,
      parseFailedRecords: 1,
    });
  });

  it('restores attempt IDs without re-emitting the failed call after restart', async () => {
    const sid = 'retry';
    const file = path.join(tmpDir, 'dsh-retry.jsonl');
    const failure = { type: 'assistant/attempt', sid, time: 6, seq: 6, data: { turn: 1, step: 1, stream: [] } };
    await appendRecords(file, [...prefix(sid, 'provider', 'hello'), failure]);
    const first = await makeInput();
    const initial = await first.input.runCollect();
    await first.store.save();
    await appendRecords(file, [
      failure,
      { type: 'llm/retry-started', sid, time: 7 },
      { type: 'request/context', sid, time: 8 },
      { type: 'assistant/message', sid, time: 12, seq: 9, data: {
        message: { id: 'ok', content: [] },
        stream: [{ type: 'reasoning-chunks', texts: ['', 'yes'], time0: 9, dt: [1] }],
      } },
      failure,
      { type: 'turn/end', sid, time: 13, seq: 10, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);
    const resumed = await (await makeInput()).input.runCollect();
    expect(resumed.map(e => e['event.name'])).toEqual(['llm.request', 'llm.response']);
    expect(resumed[1]['gen_ai.response.time_to_first_token']).toBe(2_000_000);
    const replay = await (await makeInput(new StateStore(path.join(tmpDir, 'replay.json')))).input.runCollect();
    const ids = (events: AgentActivityEntry[]) => events.filter(e => e.span_id).map(e => [e['event.id'], e.span_id]);
    expect(ids(replay)).toEqual(ids([...initial, ...resumed]));
    expect(ids(replay)).toHaveLength(4);
    expect(new Set(ids(replay).map(([, spanId]) => spanId)).size).toBe(2);
  });

  it('collects embedded streams across restart with one paired request and response per step', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, prefix('session-a', 'provider-a', 'private-prompt'));
    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();

    const message = (step: number, kind: string, time: number) => ({
      type: 'assistant/message', sid: 'session-a', time,
      data: {
        turn: 1, step,
        message: {
          id: `response-${step}`,
          source: { provider: 'provider-a', model: 'provider-a-model' },
          content: [{ type: 'text', text: `answer-${step}` }],
        },
        usage: { inputTokens: 10, outputTokens: 5 },
        stream: [
          { type: 'chunk', time: time - 4, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { type: 'text-chunks', time0: time - 3, index: 0, dt: [1], texts: ['answer', `-${step}`] },
          { type: 'chunk', time: time - 1, chunk: { type: 'finish', reason: { kind } } },
        ],
      },
    });
    await appendRecords(file, [message(1, 'tool-calls', 11)]);
    const second = await makeInput();
    const entries = await second.input.runCollect();
    expect(entries.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
    expect(entries[0]['time_unix_nano']).toBe('5000000');
    expect(entries[1]['gen_ai.response.time_to_first_token']).toBe(3_000_000);
    expect(entries[1]['gen_ai.response.finish_reasons']).toEqual(['tool_calls']);
    expect(JSON.stringify(entries[0]['gen_ai.input.messages'])).toContain('private-prompt');
    expect(JSON.stringify(entries[0]['gen_ai.input.messages'])).not.toContain('answer-1');
    await second.store.save();

    await appendRecords(file, [
      { type: 'step/start', sid: 'session-a', time: 12, data: { turn: 1, step: 2 } },
      message(2, 'stop', 20),
      { type: 'turn/end', sid: 'session-a', time: 21, data: { turn: 1 } },
    ]);
    const third = await makeInput();
    const later = await third.input.runCollect();
    expect(later.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
    expect(later[1]['gen_ai.response.finish_reasons']).toEqual(['stop']);
    expect(JSON.stringify(later[0]['gen_ai.input.messages_delta'])).toContain('answer-1');
    expect(JSON.stringify(later[0]['gen_ai.input.messages_delta'])).not.toContain('private-prompt');
    expect(JSON.stringify(later[0]['gen_ai.input.messages'])).not.toContain('answer-2');
    expect(await third.input.runCollect()).toEqual([]);
    expect(await fs.readFile(statePath, 'utf-8')).not.toContain('private-prompt');
  });

  it('keeps aggregators isolated when two session files advance across poll cycles', async () => {
    const fileA = path.join(tmpDir, 'dsh-session-a.jsonl');
    const fileB = path.join(tmpDir, 'dsh-session-b.jsonl');
    await appendRecords(fileA, prefix('session-a', 'provider-a', 'prompt-a'));
    await appendRecords(fileB, prefix('session-b', 'provider-b', 'prompt-b'));

    const { input } = await makeInput();
    await input.runCollect();
    await appendRecords(fileA, [chunk('session-a')]);
    await appendRecords(fileB, [chunk('session-b')]);
    const entries = await input.runCollect();
    const requests = entries.filter(entry => entry['event.name'] === 'llm.request');

    expect(requests).toHaveLength(2);
    const requestA = requests.find(entry => entry['gen_ai.session.id'] === 'session-a')!;
    const requestB = requests.find(entry => entry['gen_ai.session.id'] === 'session-b')!;
    expect(requestA['gen_ai.provider.name']).toBe('provider-a');
    expect(requestB['gen_ai.provider.name']).toBe('provider-b');
    expect(JSON.stringify(requestA['gen_ai.input.messages'])).toContain('prompt-a');
    expect(JSON.stringify(requestA['gen_ai.input.messages'])).not.toContain('prompt-b');
    expect(JSON.stringify(requestB['gen_ai.input.messages'])).toContain('prompt-b');
    expect(JSON.stringify(requestB['gen_ai.input.messages'])).not.toContain('prompt-a');
  });

  it('rehydrates an active turn after restart without persisting prompt content', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, prefix('session-a', 'provider-a', 'private-prompt'));

    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();
    expect(await fs.readFile(statePath, 'utf-8')).not.toContain('private-prompt');

    await appendRecords(file, [chunk('session-a')]);
    const second = await makeInput();
    const entries = await second.input.runCollect();
    const request = entries.find(entry => entry['event.name'] === 'llm.request');

    expect(request?.['gen_ai.provider.name']).toBe('provider-a');
    expect(JSON.stringify(request?.['gen_ai.input.messages'])).toContain('private-prompt');
    expect(JSON.stringify(request?.['gen_ai.input.messages_delta'])).toContain('private-prompt');
  });

  it('rebuilds the request delta cursor when restarting between ReAct steps', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'private-prompt'),
      chunk('session-a'),
      {
        type: 'assistant/message', sid: 'session-a', time: 11,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'response-1',
            source: { provider: 'provider-a', model: 'provider-a-model' },
            content: [{
              type: 'tool-call', id: 'call-1', name: 'read', arguments: { path: 'README.md' },
            }],
          },
        },
      },
      {
        type: 'tool/result', sid: 'session-a', time: 12,
        data: {
          turn: 1,
          step: 1,
          message: {
            source: { callId: 'call-1' },
            content: [{ type: 'text', text: '# README' }],
          },
        },
      },
      { type: 'step/start', sid: 'session-a', time: 13, data: { turn: 1, step: 2 } },
      { type: 'request/context', sid: 'session-a', time: 14, data: { turn: 1, step: 2 } },
    ]);

    const first = await makeInput();
    const firstEntries = await first.input.runCollect();
    await first.store.save();
    const firstRequest = firstEntries.find(entry => entry['event.name'] === 'llm.request');
    expect(JSON.stringify(firstRequest?.['gen_ai.input.messages_delta'])).toContain('private-prompt');

    await appendRecords(file, [chunk('session-a', 15, 1, 2)]);
    const second = await makeInput();
    const entries = await second.input.runCollect();
    const request = entries.find(entry => entry['event.name'] === 'llm.request');
    const delta = request?.['gen_ai.input.messages_delta'] as Array<{ role: string }>;

    expect(delta.map(message => message.role)).toEqual(['assistant', 'tool']);
    expect(delta[1]).toEqual({ role: 'tool', parts: [{
      type: 'tool_call_response', id: 'call-1', response: { output: '# README' },
    }] });
    expect(JSON.stringify(delta)).not.toContain('private-prompt');
    expect(JSON.stringify(request?.['gen_ai.input.messages'])).toContain('private-prompt');
  });

  it('restores the last header after a completed turn and pairs a headerless next turn', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'first-prompt', 'private-system'),
      chunk('session-a'),
      {
        type: 'assistant/message', sid: 'session-a', time: 11,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: 'response-1',
            content: [{ type: 'text', text: 'first answer' }],
            source: { provider: 'provider-a', model: 'provider-a-model' },
          },
        },
      },
      { type: 'turn/end', sid: 'session-a', time: 12, data: { turn: 1 } },
    ]);

    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();
    const persisted = await fs.readFile(statePath, 'utf-8');
    expect(persisted).toContain('dshLastHeaderOffset');
    expect(persisted).not.toContain('private-system');
    expect(persisted).not.toContain('first-prompt');

    await appendRecords(file, [
      { type: 'turn/start', sid: 'session-a', time: 20, data: { turn: 2 } },
      { type: 'step/start', sid: 'session-a', time: 21, data: { turn: 2, step: 1 } },
      {
        type: 'user/message', sid: 'session-a', time: 22,
        data: { turn: 2, content: [{ type: 'text', text: 'continue-session' }] },
      },
      { type: 'request/context', sid: 'session-a', time: 23, data: { turn: 2, step: 1 } },
      chunk('session-a', 24, 2),
      {
        type: 'assistant/message', sid: 'session-a', time: 25,
        data: {
          turn: 2,
          step: 1,
          message: {
            id: 'response-2',
            content: [{ type: 'text', text: 'second answer' }],
            source: { provider: 'provider-a', model: 'provider-a-model' },
          },
        },
      },
      { type: 'turn/end', sid: 'session-a', time: 26, data: { turn: 2 } },
    ]);

    const second = await makeInput();
    const entries = await second.input.runCollect();
    expect(entries.map(entry => entry['event.name'])).toEqual([
      'other',
      'llm.request',
      'llm.response',
    ]);
    const request = entries[1];
    expect(request['gen_ai.provider.name']).toBe('provider-a');
    expect(request['gen_ai.request.model']).toBe('provider-a-model');
    expect(request['gen_ai.system_instructions']).toEqual([
      { type: 'text', content: 'private-system' },
    ]);
    expect(JSON.stringify(request['gen_ai.input.messages'])).toContain('continue-session');
  });

  it('does not checkpoint a malformed header over the last valid header', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'first-prompt', 'valid-system'),
      { type: 'request/header', sid: 'session-a', time: 6, data: { header: null } },
      chunk('session-a', 7),
      { type: 'turn/end', sid: 'session-a', time: 8, data: { turn: 1 } },
    ]);

    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();
    await appendRecords(file, [
      { type: 'turn/start', sid: 'session-a', time: 20, data: { turn: 2 } },
      { type: 'step/start', sid: 'session-a', time: 21, data: { turn: 2, step: 1 } },
      { type: 'user/message', sid: 'session-a', time: 22, data: { turn: 2, content: [{ type: 'text', text: 'continue' }] } },
      chunk('session-a', 23, 2),
    ]);

    const second = await makeInput();
    const entries = await second.input.runCollect();
    const request = entries.find(entry => entry['event.name'] === 'llm.request');
    expect(request?.['gen_ai.provider.name']).toBe('provider-a');
    expect(request?.['gen_ai.request.model']).toBe('provider-a-model');
    expect(request?.['gen_ai.system_instructions']).toEqual([
      { type: 'text', content: 'valid-system' },
    ]);
  });

  it('migrates a legacy checkpoint by locating the last header once', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'first-prompt'),
      chunk('session-a'),
      { type: 'turn/end', sid: 'session-a', time: 12, data: { turn: 1 } },
    ]);
    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();

    const rawState = JSON.parse(await fs.readFile(statePath, 'utf-8')) as Record<
      string,
      { extra?: Record<string, unknown> }
    >;
    const stateKey = Object.keys(rawState)[0];
    delete rawState[stateKey].extra?.dshLastHeaderOffset;
    await fs.writeFile(statePath, JSON.stringify(rawState));
    await appendRecords(file, [
      { type: 'turn/start', sid: 'session-a', time: 20, data: { turn: 2 } },
      { type: 'step/start', sid: 'session-a', time: 21, data: { turn: 2, step: 1 } },
      chunk('session-a', 22, 2),
    ]);

    const second = await makeInput();
    const entries = await second.input.runCollect();
    expect(entries.find(entry => entry['event.name'] === 'llm.request')?.['gen_ai.request.model'])
      .toBe('provider-a-model');
    await second.store.save();
    expect(await fs.readFile(statePath, 'utf-8')).toContain('dshLastHeaderOffset');
  });

  it('persists a null header offset after a legacy scan finds no header', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      { type: 'turn/start', sid: 'session-a', time: 1, data: { turn: 1 } },
      { type: 'step/start', sid: 'session-a', time: 2, data: { turn: 1, step: 1 } },
      chunk('session-a', 3),
      { type: 'turn/end', sid: 'session-a', time: 4, data: { turn: 1 } },
    ]);
    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();

    const legacyState = await readPersistedState();
    delete legacyState[stateKey(file)].extra?.dshLastHeaderOffset;
    await writePersistedState(legacyState);

    const second = await makeInput();
    expect(await second.input.runCollect()).toEqual([]);
    await second.store.save();
    const migrated = await readPersistedState();
    expect(migrated[stateKey(file)].extra?.dshLastHeaderOffset).toBeNull();
  });

  it.each(['out-of-range', 'wrong-record-type', 'session-mismatch'] as const)(
    'drops an invalid last-header checkpoint (%s)',
    async (variant) => {
      const file = path.join(tmpDir, 'dsh-session-a.jsonl');
      const completedTurn = [
        ...prefix('session-a', 'provider-a', 'first-prompt'),
        chunk('session-a'),
        { type: 'turn/end', sid: 'session-a', time: 12, data: { turn: 1 } },
      ];
      let mismatchedHeaderOffset: number | undefined;
      if (variant === 'session-mismatch') {
        mismatchedHeaderOffset = Buffer.byteLength(serializeRecords(completedTurn));
        completedTurn.push({
          type: 'request/header', sid: 'session-b', time: 13,
          data: {
            header: {
              config: { provider: 'provider-b', model: 'provider-b-model' },
              system: 'provider-b-system',
            },
          },
        });
      }
      await appendRecords(file, completedTurn);

      const first = await makeInput();
      await first.input.runCollect();
      await first.store.save();
      const persisted = await readPersistedState();
      const checkpoint = persisted[stateKey(file)];
      const invalidOffset = variant === 'out-of-range'
        ? (checkpoint.lastOffset ?? 0) + 1
        : variant === 'wrong-record-type'
          ? 0
          : mismatchedHeaderOffset!;
      checkpoint.extra!.dshLastHeaderOffset = invalidOffset;
      await writePersistedState(persisted);

      await appendRecords(file, [
        { type: 'turn/start', sid: 'session-a', time: 20, data: { turn: 2 } },
        { type: 'step/start', sid: 'session-a', time: 21, data: { turn: 2, step: 1 } },
        chunk('session-a', 22, 2),
        { type: 'turn/end', sid: 'session-a', time: 23, data: { turn: 2 } },
      ]);

      const second = await makeInput();
      const entries = await second.input.runCollect();
      const request = entries.find(entry => entry['event.name'] === 'llm.request');
      expect(request).toBeDefined();
      expect(request?.['gen_ai.request.model']).toBeUndefined();
      expect(request?.['gen_ai.system_instructions']).toBeUndefined();
      await second.store.save();
      const recovered = await readPersistedState();
      expect(recovered[stateKey(file)].extra?.dshLastHeaderOffset).toBeNull();
    },
  );

  it.each(['truncated', 'replaced'] as const)(
    'does not reuse a stale header after the session file is %s',
    async (variant) => {
      const file = path.join(tmpDir, 'dsh-session-a.jsonl');
      await appendRecords(file, [
        ...prefix('session-old', 'old-provider', 'x'.repeat(10_000)),
        chunk('session-old'),
        { type: 'turn/end', sid: 'session-old', time: 12, data: { turn: 1 } },
      ]);
      const first = await makeInput();
      await first.input.runCollect();
      await first.store.save();

      const replacement = serializeRecords([
        { type: 'turn/start', sid: 'session-new', time: 20, data: { turn: 1 } },
        { type: 'step/start', sid: 'session-new', time: 21, data: { turn: 1, step: 1 } },
        chunk('session-new', 22),
        { type: 'turn/end', sid: 'session-new', time: 23, data: { turn: 1 } },
      ]);
      if (variant === 'truncated') {
        await fs.writeFile(file, replacement);
      } else {
        const replacementPath = path.join(tmpDir, 'replacement.jsonl');
        await fs.writeFile(replacementPath, replacement);
        await fs.rename(replacementPath, file);
      }

      const second = await makeInput();
      const entries = await second.input.runCollect();
      const request = entries.find(entry => entry['event.name'] === 'llm.request');
      expect(request?.['gen_ai.session.id']).toBe('session-new');
      expect(request?.['gen_ai.request.model']).toBeUndefined();
      expect(request?.['gen_ai.system_instructions']).toBeUndefined();
      await second.store.save();
      const recovered = await readPersistedState();
      expect(recovered[stateKey(file)].extra?.dshBoundSessionId).toBe('session-new');
      expect(recovered[stateKey(file)].extra?.dshLastHeaderOffset).toBeNull();
    },
  );

  it('does not duplicate an already emitted request after restart replay', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [...prefix('session-a', 'provider-a', 'prompt-a'), chunk('session-a')]);

    const first = await makeInput();
    const initial = await first.input.runCollect();
    expect(initial.filter(entry => entry['event.name'] === 'llm.request')).toHaveLength(1);
    await first.store.save();

    await appendRecords(file, [chunk('session-a', 11)]);
    const second = await makeInput();
    const resumed = await second.input.runCollect();
    expect(resumed.filter(entry => entry['event.name'] === 'llm.request')).toHaveLength(0);
  });

  it('rehydrates the first-output boundary for TTFT after restart', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'prompt-a'),
      {
        type: 'assistant/chunk', sid: 'session-a', time: 15,
        data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: 'thinking' } },
      },
    ]);

    const first = await makeInput();
    expect((await first.input.runCollect()).filter(e => e['event.name'] === 'llm.request')).toHaveLength(1);
    await first.store.save();

    await appendRecords(file, [{
      type: 'assistant/message', sid: 'session-a', time: 20,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'response-a',
          content: [{ type: 'reasoning', text: 'thinking' }],
          source: { provider: 'provider-a', model: 'provider-a-model' },
        },
      },
    }]);
    const second = await makeInput();
    const resumed = await second.input.runCollect();
    expect(resumed.filter(entry => entry['event.name'] === 'llm.request')).toHaveLength(0);
    const response = resumed.find(entry => entry['event.name'] === 'llm.response');
    expect(response?.['gen_ai.response.time_to_first_token']).toBe(10_000_000);
  });

  it.each([undefined, 'support'])('restores tool call names across restart with preset %s', async preset => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const identity = preset ? { 'agent.dsh.preset': preset } : {};
    await appendRecords(file, [
      ...prefix('session-a', 'provider-a', 'prompt-a'),
      chunk('session-a'),
      {
        type: 'assistant/message', sid: 'session-a', time: 12,
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'tool-call', id: 'call-a', name: 'read', arguments: '{}' }] },
        },
      },
      {
        type: 'tool/call', sid: 'session-a', time: 13,
        data: { turn: 1, step: 1, callId: 'call-a', name: 'read', arguments: '{}' },
      },
    ].map(record => ({ ...record, ...identity })));

    const first = await makeInput();
    const initial = await first.input.runCollect();
    const call = initial.find(entry => entry['event.name'] === 'tool.call');
    expect(call?.['gen_ai.tool.call.id']).toBe('call-a');
    expect(call?.['agent.dsh.preset']).toBe(preset);
    await first.store.save();
    await appendRecords(file, [{
      ...identity,
      type: 'tool/result', sid: 'session-a', time: 14,
      data: {
        turn: 1,
        step: 1,
        message: { source: { callId: 'call-a' }, content: [{ type: 'text', text: 'done' }] },
      },
    }]);

    const second = await makeInput();
    const entries = await second.input.runCollect();
    const result = entries.find(entry => entry['event.name'] === 'tool.result');
    expect(result?.['gen_ai.tool.call.id']).toBe('call-a');
    expect(result?.['gen_ai.tool.name']).toBe('read');
    expect(result?.['agent.dsh.preset']).toBe(preset);
    expect(result?.['gen_ai.agent.name']).toBe(preset ? `dsh:${preset}` : undefined);
    expect(entries.map(entry => entry['event.name'])).toEqual(['tool.result']);
    expect(second.store.getOffset(stateKey(file))).toBe((await fs.stat(file)).size);
    expect(await second.input.runCollect()).toEqual([]);
  });

  it('keeps a late tool result from an earlier turn out of a resumed request', async () => {
    const sid = 'session-a';
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const record = (type: string, time: number, data: Record<string, unknown>) => ({ type, sid, time, data });
    const result = (turn: number | undefined, time: number, callId: string, text: string) => record('tool/result', time, {
      turn, step: 1, message: { source: { callId }, content: [{ type: 'text', text }] },
    });
    await appendRecords(file, [
      ...prefix(sid, 'provider-a', 'previous-prompt'),
      record('tool/call', 6, { turn: 1, step: 1, callId: 'call-a', name: 'old-read' }),
      record('turn/end', 7, { turn: 1 }),
      record('turn/start', 8, { turn: 2 }),
      record('step/start', 9, { turn: 2, step: 1 }),
      record('user/message', 10, { turn: 2, content: [{ type: 'text', text: 'current-prompt' }] }),
      chunk(sid, 11, 2),
      record('assistant/message', 12, { turn: 2, step: 1, message: { id: 'current-response', content: [
        { type: 'tool-call', id: 'call-a', name: 'current-read', arguments: '{}' },
        { type: 'tool-call', id: 'call-b', name: 'find', arguments: '{}' },
      ] } }),
      record('tool/call', 13, { turn: 2, step: 1, callId: 'call-a', name: 'current-read' }),
      record('tool/call', 14, { turn: 2, step: 1, callId: 'call-b', name: 'find' }),
    ]);
    const first = await makeInput();
    await first.input.runCollect();
    await first.store.save();

    await appendRecords(file, [
      result(1, 15, 'call-a', 'previous-tool-output'),
      result(2, 16, 'call-b', 'current-find-output'),
      result(undefined, 17, 'call-a', 'current-read-output'),
      record('step/start', 18, { turn: 2, step: 2 }),
      chunk(sid, 19, 2, 2),
    ]);
    const second = await makeInput();
    const entries = await second.input.runCollect();
    const results = entries.filter(entry => entry['event.name'] === 'tool.result');
    expect(results.map(entry => [entry['gen_ai.turn.id'], entry['gen_ai.tool.call.id'], entry['gen_ai.tool.name']]))
      .toEqual([['session-a:2', 'call-b', 'find'], ['session-a:2', 'call-a', 'current-read']]);
    const request = entries.find(entry => entry['event.name'] === 'llm.request');
    for (const field of ['gen_ai.input.messages', 'gen_ai.input.messages_delta'] as const) {
      expect(request?.[field]).toEqual(expect.arrayContaining([
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 'call-b', response: { output: 'current-find-output' } }] },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 'call-a', response: { output: 'current-read-output' } }] },
      ]));
      expect(JSON.stringify(request?.[field])).not.toContain('previous-tool-output');
    }
  });

  it('does not advance past a partial final JSONL record', async () => {
    const file = path.join(tmpDir, 'dsh-session-a.jsonl');
    const complete = prefix('session-a', 'provider-a', 'prompt-a');
    await appendRecords(file, complete);
    const partial = JSON.stringify(chunk('session-a'));
    await fs.appendFile(file, partial.slice(0, Math.floor(partial.length / 2)));

    const first = await makeInput();
    expect((await first.input.runCollect()).filter(e => e['event.name'] === 'llm.request')).toHaveLength(0);
    await first.store.save();
    await fs.appendFile(file, partial.slice(Math.floor(partial.length / 2)) + '\n');

    const second = await makeInput();
    expect((await second.input.runCollect()).filter(e => e['event.name'] === 'llm.request')).toHaveLength(1);
  });
});
