import { ClaudeNativeOtlp } from '../../src/inputs/claude-code-log/native-otlp.ts';
import { CodexTurnJournal } from '../../src/flushers/codex-turn-journal.ts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { StateStore } from '../../src/checkpoints/state-store.ts';
import { ClaudeCodeLogInput } from '../../src/inputs/claude-code-log/claude-code-log-input.ts';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.ts';
import { enqueueStop, hashStopText } from '../../assets/hooks/claude-code/state.mjs';

const HOOKS = fileURLToPath(new URL('../../assets/hooks', import.meta.url));
const start = Date.now() - 10_000;
const timestamp = (step) => new Date(start + step * 100).toISOString();
const user = (promptId, text, step) => ({
  promptId, type: 'user', timestamp: timestamp(step), message: { role: 'user', content: text },
});
const assistant = (id, content, step, reason = 'end_turn') => ({
  type: 'assistant', timestamp: timestamp(step), message: {
    id, role: 'assistant', model: 'synthetic-claude', content, stop_reason: reason, usage: { input_tokens: 120, output_tokens: 8 },
  },
});
const answer = (id, text, step) => assistant(id, [{ type: 'text', text }], step);
const records = (...rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');

let dataDir;
let transcriptPath;
let configPath;
let queue;
let env;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-pending-stop-'));
  transcriptPath = path.join(dataDir, 'transcript.jsonl');
  configPath = path.join(dataDir, 'config.json');
  queue = ClaudeCodeLogInput.pendingStopsDir(dataDir);
  const destination = path.join(dataDir, 'hooks');
  fs.mkdirSync(destination);
  for (const asset of ['claude-code-hook-processor.mjs', 'agent-event-normalizer.mjs', 'claude-code', 'shared']) {
    fs.cpSync(path.join(HOOKS, asset), path.join(destination, asset), { recursive: true });
  }
  env = { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir, AGENT_DATA_COLLECTION_CONFIG: configPath };
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function runHook(command, payload = {}, extraEnv = {}) {
  const run = spawnSync(process.execPath, [path.join(dataDir, 'hooks', 'claude-code-hook-processor.mjs'), command], {
    input: JSON.stringify(payload), env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 9000,
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
  const response = JSON.parse(run.stdout);
  if (command === 'pre-tool-use') return response.hookSpecificOutput.updatedInput;
  expect(response).toEqual({});
}

function stop(promptId, reply, extraEnv) {
  runHook('stop', { session_id: 'session', transcript_path: transcriptPath, prompt_id: promptId, last_assistant_message: reply }, extraEnv);
}

async function collect() {
  const stateStore = new StateStore(path.join(dataDir, 'collector-state.json'));
  await stateStore.load();
  const input = new ClaudeCodeLogInput({ dataDir, stateStore });
  const entries = [];
  input.on('entries', (batch) => entries.push(...batch));
  try { await input.start(); }
  finally { await input.stop(); }
  return entries;
}

async function exportSpans(entries) {
  const spans = [];
  const flusher = new OtlpTraceFlusher({
    enabled: true, dataDir, serviceName: 'synthetic-claude',
    endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
  }, undefined, () => ({
    export(batch, cb) { spans.push(...batch); cb({ code: 0 }); },
    async shutdown() {},
  }));
  try {
    await flusher.sendBatch(entries);
    await flusher.flush();
  } finally {
    await flusher.shutdown();
  }
  return spans;
}

function rawResponses() {
  const dir = path.join(dataDir, 'logs', 'claude-code');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).flatMap((name) =>
    fs.readFileSync(path.join(dir, name), 'utf8').trimEnd().split('\n').map(JSON.parse)
      .filter((event) => event['event.name'] === 'llm.response'));
}

describe('Claude Code late Stop transcript', () => {
  test('an on-time Stop writes hook JSONL before any collector runs', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'hello', 0), answer('response-a', 'already written', 1)));
    stop('prompt-a', 'already written');
    expect(rawResponses().map((event) => event['gen_ai.response.id'])).toEqual(['response-a']);
    expect(fs.existsSync(queue)).toBe(false);
    expect((await collect()).filter((event) => event['event.name'] === 'llm.response')).toHaveLength(1);
    expect(await collect()).toEqual([]);
  });

  test.each([false, true])('resumes all unread turns after an established cursor when the current Stop is late=%s', async (late) => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first', 0), answer('response-a', 'first reply', 1)));
    stop('prompt-a', 'first reply');
    const responseB = answer('response-b', 'second reply', 3);
    const responseC = answer('response-c', 'third reply', 5);
    fs.appendFileSync(transcriptPath, records(user('prompt-b', 'second', 2), responseB, user('prompt-c', 'third', 4)));
    if (!late) fs.appendFileSync(transcriptPath, records(responseC));
    stop('prompt-c', 'third reply');
    if (late) fs.appendFileSync(transcriptPath, records(responseC));

    const entries = await collect();
    expect(entries.filter((event) => event['event.name'] === 'llm.response').map((event) => event['gen_ai.response.id']))
      .toEqual(['response-a', 'response-b', 'response-c']);
    expect(await collect()).toEqual([]);
  });

  test('a StopFailure without prompt_id recovers the native error following a pending Stop', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first', 0)));
    stop('prompt-a', 'first reply');
    fs.appendFileSync(transcriptPath, records(
      answer('response-a', 'first reply', 1),
      user('prompt-b', 'trigger failure', 2),
    ));
    runHook('stop-failure', {
      hook_event_name: 'StopFailure', session_id: 'session', transcript_path: transcriptPath,
      error: 'server_error', last_assistant_message: 'private fixture error',
    });
    fs.appendFileSync(transcriptPath, records(
      {
        ...answer('response-error', 'private transcript error', 3),
        isApiErrorMessage: true, apiErrorStatus: 529, error: 'server_error', requestId: 'request-error',
      },
      user('prompt-c', 'recover', 4),
      answer('response-c', 'third reply', 5),
    ));
    stop('prompt-c', 'third reply');

    const entries = await collect();
    const responses = entries.filter((event) => event['event.name'] === 'llm.response');
    expect(responses).toHaveLength(3);
    expect(responses[1]).toMatchObject({
      'gen_ai.request.id': 'request-error', 'gen_ai.response.finish_reasons': ['error'],
      'http.response.status_code': 529, 'error.type': 'server_error',
    });
    expect(responses[2]['gen_ai.response.id']).toBe('response-c');
    expect(JSON.stringify(entries)).not.toContain('private fixture error');
    expect(await collect()).toEqual([]);
  });

  test.each(['second reply', undefined])('a queued Stop without prompt_id leaves the next prompt unread with reply %s', async (reply) => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first prompt', 0)));
    stop('prompt-a', 'first reply');
    fs.appendFileSync(transcriptPath, records(
      answer('response-a', 'first reply', 1),
      user('prompt-b', 'second prompt', 2), answer('response-b', 'second reply', 3),
    ));
    stop(undefined, reply);
    const nextPromptOffset = fs.statSync(transcriptPath).size;
    fs.appendFileSync(transcriptPath, records(user('prompt-c', 'third prompt', 4)));
    expect(fs.readdirSync(queue)).toHaveLength(2);

    const first = (await collect()).filter((event) => event['event.name'] === 'llm.response');
    expect(first.map((event) => event['gen_ai.response.id'])).toEqual(['response-a', 'response-b']);
    const checkpoint = path.join(dataDir, 'state', 'claude-code', 'sessions', 'session.json');
    const { transcript_offset: savedOffset } = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));

    fs.appendFileSync(transcriptPath, records(answer('response-c', 'third reply', 5)));
    stop('prompt-c', 'third reply');
    const spans = await exportSpans(await collect());
    const response = spans.find((span) => span.attributes['gen_ai.span.kind'] === 'LLM');
    expect(response?.attributes).toMatchObject({
      'gen_ai.response.id': 'response-c', 'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 8,
    });
    const entry = spans.find((span) => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(entry.attributes['gen_ai.input.messages']).toContain('third prompt');
    expect(entry.spanContext().traceId).toBe(response.spanContext().traceId);
    expect(savedOffset).toBe(nextPromptOffset);
    expect(fs.readdirSync(queue)).toEqual([]);
    expect(await collect()).toEqual([]);
  });

  test('a queued Stop without prompt_id waits for its own response when only a later reply is visible', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first prompt', 0)));
    stop('prompt-a', 'first reply');
    fs.appendFileSync(transcriptPath, records(answer('response-a', 'first reply', 1)));
    const nextPromptOffset = fs.statSync(transcriptPath).size;
    fs.appendFileSync(transcriptPath, records(user('prompt-b', 'second prompt', 2)));
    stop(undefined, 'same reply');
    fs.appendFileSync(transcriptPath, records(
      user('prompt-c', 'third prompt', 3), answer('response-c', 'same reply', 4),
    ));

    const entries = await collect();
    expect(entries.filter((event) => event['event.name'] === 'llm.response').map((event) => event['gen_ai.response.id']))
      .toEqual(['response-a']);
    const checkpoint = path.join(dataDir, 'state', 'claude-code', 'sessions', 'session.json');
    expect(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).transcript_offset).toBe(nextPromptOffset);
    expect(fs.readdirSync(queue)).toHaveLength(1);
  });

  test('a full queue falls back to reading the visible calls when this session has no pending Stop', () => {
    fs.mkdirSync(queue, { recursive: true });
    const now = Date.now();
    for (let index = 0; index < 512; index++) {
      const name = `${now}-${'a'.repeat(32)}-00000000-0000-0000-0000-${String(index).padStart(12, '0')}.json`;
      fs.writeFileSync(path.join(queue, name), '');
    }
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'use a tool', 0),
      assistant('response-tool', [{ type: 'tool_use', name: 'Read', id: 'tool-a', input: {} }], 1, 'tool_use'),
    ));
    stop('prompt-a', 'answer still being written');
    expect(rawResponses().map((event) => event['gen_ai.response.id'])).toEqual(['response-tool']);
  });

  test('a user-only snapshot stays pending across collector restarts and an incomplete UTF-8 line', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'hello', 0)));
    stop('prompt-a', 'answer 完成');

    expect(await collect()).toEqual([]);
    expect(fs.readdirSync(queue)).toHaveLength(1);
    const reply = Buffer.from(records(answer('response-a', 'answer 完成', 1)));
    const half = reply.indexOf(Buffer.from('完')) + 1;
    fs.appendFileSync(transcriptPath, reply.subarray(0, half));
    expect(await collect()).toEqual([]);
    fs.appendFileSync(transcriptPath, reply.subarray(half));

    const spans = await exportSpans(await collect());
    const response = spans.find((span) => span.attributes['gen_ai.span.kind'] === 'LLM');
    const entry = spans.find((span) => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(response.attributes).toMatchObject({
      'gen_ai.response.id': 'response-a',
      'gen_ai.usage.input_tokens': 120,
      'gen_ai.usage.output_tokens': 8,
    });
    expect(entry.attributes['gen_ai.input.messages']).toContain('hello');
    expect(entry.attributes['gen_ai.output.messages']).toContain('answer 完成');
    expect(response.spanContext().traceId).toBe(entry.spanContext().traceId);
    expect(fs.readdirSync(queue)).toEqual([]);
    expect(await collect()).toEqual([]);
  });

  test('a later prompt and identical reply do not claim an earlier tool turn', async () => {
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'use a tool', 0),
      assistant('response-tool', [{ type: 'tool_use', name: 'Read', id: 'tool-a', input: { file_path: '/fixture' } }], 1, 'tool_use'),
      user('prompt-a', [{ type: 'tool_result', tool_use_id: 'tool-a', content: 'tool output' }], 2),
    ));
    stop('prompt-a', 'same answer');
    expect(await collect()).toEqual([]);

    fs.appendFileSync(transcriptPath, records(
      answer('response-a', 'same answer', 3),
      user('prompt-b', 'another question', 4),
      answer('response-b', 'same answer', 5),
    ));
    stop('prompt-b', 'same answer');
    const spans = await exportSpans(await collect());
    const turns = spans.filter((span) => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(turns).toHaveLength(2);
    const traceA = turns.find((span) => span.attributes['gen_ai.input.messages'].includes('use a tool')).spanContext().traceId;
    const traceB = turns.find((span) => span.attributes['gen_ai.input.messages'].includes('another question')).spanContext().traceId;
    const idOf = (id) => spans.find((span) => span.attributes['gen_ai.span.kind'] === 'LLM'
      && span.attributes['gen_ai.response.id'] === id).spanContext().traceId;
    expect(idOf('response-a')).toBe(traceA);
    expect(idOf('response-tool')).toBe(traceA);
    expect(idOf('response-b')).toBe(traceB);
    expect(spans.find((span) => span.attributes['gen_ai.span.kind'] === 'TOOL').spanContext().traceId).toBe(traceA);
    expect(await collect()).toEqual([]);
  });

  test('a later prompt without an ID does not join the earlier turn', async () => {
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'first prompt', 0), answer('response-a', 'same reply', 1),
      user(undefined, 'legacy prompt', 2), answer('response-b', 'same reply', 3),
    ));
    stop('prompt-a', 'same reply');
    stop('prompt-b', 'same reply');

    const entries = await collect();
    const responses = entries.filter((event) => event['event.name'] === 'llm.response');
    expect(responses.map((event) => event['gen_ai.response.id'])).toEqual(['response-a', 'response-b']);
    expect(new Set(responses.map((event) => event.trace_id)).size).toBe(2);
    expect(fs.existsSync(queue)).toBe(false);
    expect(await collect()).toEqual([]);
  });

  test.each(['prompt-c', undefined])('an unkeyed prompt still drains from the saved cursor with next prompt ID %s', async (nextId) => {
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'first prompt', 0), answer('response-a', 'first reply', 1),
    ));
    stop('prompt-a', 'first reply');
    expect((await collect()).filter((event) => event['event.name'] === 'llm.response')).toHaveLength(1);

    fs.appendFileSync(transcriptPath, records(
      user(undefined, 'legacy prompt', 2), answer('response-b', 'same reply', 3),
      user(nextId, 'next prompt', 4), answer('response-c', 'same reply', 5),
    ));
    stop('prompt-b', 'same reply');
    stop('prompt-c', 'same reply');
    const responses = (await collect()).filter((event) => event['event.name'] === 'llm.response');
    expect(responses.map((event) => event['gen_ai.response.id'])).toEqual(['response-b', 'response-c']);
    expect(new Set(responses.map((event) => event.trace_id)).size).toBe(2);
    expect(await collect()).toEqual([]);
  });

  test('an unkeyed prefix with a different reply cannot claim the later matching response', async () => {
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'first prompt', 0), answer('response-a', 'first reply', 1),
    ));
    stop('prompt-a', 'first reply');
    expect((await collect()).filter((event) => event['event.name'] === 'llm.response')).toHaveLength(1);

    fs.appendFileSync(transcriptPath, records(
      user(undefined, 'legacy prompt', 2), answer('response-b', 'different reply', 3),
      user('prompt-c', 'next prompt', 4), answer('response-c', 'matching reply', 5),
    ));
    stop('prompt-b', 'matching reply');
    stop('prompt-c', 'matching reply');
    expect(await collect()).toEqual([]);
    expect(fs.readdirSync(queue)).toHaveLength(2);
  });

  test.each([false, true])('an unkeyed turn keeps the next incomplete prompt available with a saved cursor=%s', async (savedCursor) => {
    if (savedCursor) {
      fs.writeFileSync(transcriptPath, records(
        user('prompt-a', 'first prompt', 0), answer('response-a', 'first reply', 1),
      ));
      stop('prompt-a', 'first reply');
      expect((await collect()).filter((event) => event['event.name'] === 'llm.response')).toHaveLength(1);
    }
    fs.appendFileSync(transcriptPath, records(
      user(undefined, 'legacy prompt', 2), answer('response-b', 'legacy reply', 3),
      user('prompt-c', 'next prompt', 4),
    ));
    stop('prompt-b', 'legacy reply');
    const first = (await collect()).filter((event) => event['event.name'] === 'llm.response');
    expect(first.map((event) => event['gen_ai.response.id'])).toEqual(['response-b']);

    fs.appendFileSync(transcriptPath, records(answer('response-c', 'next reply', 5)));
    stop('prompt-c', 'next reply');
    const next = (await collect()).filter((event) => event['event.name'] === 'llm.response');
    expect(next.map((event) => event['gen_ai.response.id'])).toEqual(['response-c']);
    expect(next[0].trace_id).not.toBe(first[0].trace_id);
    expect(await collect()).toEqual([]);
  });

  test('keeps the original Stop identity and content policy after an output write fails', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agents: { 'claude-code': { captureMessageContent: false } } }));
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'private prompt', 0)));
    stop('prompt-a', 'private reply', { LOONGSUITE_PILOT_USER_ID: 'stop-user' });
    fs.appendFileSync(transcriptPath, records(answer('response-a', 'private reply', 1)));
    const stopPath = path.join(queue, fs.readdirSync(queue)[0]);
    expect(fs.readFileSync(stopPath, 'utf8')).not.toContain('private reply');
    fs.writeFileSync(configPath, '{}');

    const logs = path.join(dataDir, 'logs');
    fs.writeFileSync(logs, '');
    runHook('drain-stops');
    expect(fs.existsSync(stopPath)).toBe(true);
    fs.unlinkSync(logs);

    const entries = await collect();
    expect(entries.find((event) => event['event.name'] === 'llm.response')).toMatchObject({
      'user.id': 'stop-user', 'gen_ai.response.id': 'response-a', 'gen_ai.usage.output_tokens': 8,
    });
    const raw = fs.readdirSync(path.join(logs, 'claude-code')).filter((name) => name.endsWith('.jsonl'))
      .map((name) => fs.readFileSync(path.join(logs, 'claude-code', name), 'utf8')).join('');
    expect(raw).not.toContain('private prompt');
    expect(raw).not.toContain('private reply');
    expect(await collect()).toEqual([]);
  });

  test('checkpoint failure before publication cannot duplicate a deferred turn on retry', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first', 0)));
    stop('prompt-a', 'late response');
    fs.appendFileSync(transcriptPath, records(answer('response-a', 'late response', 1)));

    const checkpoint = path.join(dataDir, 'state', 'claude-code', 'sessions', 'session.json');
    fs.mkdirSync(checkpoint, { recursive: true });
    runHook('drain-stops');
    runHook('drain-stops');
    expect(rawResponses()).toEqual([]);
    expect(fs.readdirSync(queue)).toHaveLength(1);
    fs.rmdirSync(checkpoint);

    await collect();
    expect(rawResponses().map((event) => event['gen_ai.response.id'])).toEqual(['response-a']);
    expect(await collect()).toEqual([]);
    expect(fs.readdirSync(queue)).toEqual([]);
  });

  test('an expired Stop with no model record allows the next prompt to progress', async () => {
    fs.writeFileSync(transcriptPath, records(
      user('prompt-a', 'lost before source was written', 0),
      user('prompt-b', 'available prompt', 1),
      answer('response-b', 'available answer', 2),
    ));
    enqueueStop(dataDir, {
      observedAt: Date.now() - 65_000, sessionId: 'session', transcriptPath, promptId: 'prompt-a',
      replyHash: hashStopText('unavailable'), stopReason: 'end_turn', context: { userId: 'test' },
    });
    stop('prompt-b', 'available answer');
    const spans = await exportSpans(await collect());
    const turns = spans.filter((span) => span.attributes['gen_ai.span.kind'] === 'ENTRY');
    expect(turns).toHaveLength(1);
    expect(turns[0].attributes['gen_ai.input.messages']).toContain('available prompt');
    expect(turns[0].attributes['gen_ai.output.messages']).toContain('available answer');
    expect(fs.readdirSync(queue)).toEqual([]);
  });

  test('a repeat Stop after a committed prompt does not block the next prompt', async () => {
    fs.writeFileSync(transcriptPath, records(user('prompt-a', 'first', 0)));
    stop('prompt-a', 'answer a');
    fs.appendFileSync(transcriptPath, records(answer('response-a', 'answer a', 1)));
    expect((await collect()).filter((event) => event['event.name'] === 'llm.response')).toHaveLength(1);

    stop('prompt-a', 'answer a');
    fs.appendFileSync(transcriptPath, records(user('prompt-b', 'second', 2), answer('response-b', 'answer b', 3)));
    stop('prompt-b', 'answer b');
    const events = await collect();
    const responses = events.filter((event) => event['event.name'] === 'llm.response');
    expect(responses.map((event) => event['gen_ai.response.id'])).toEqual(['response-b']);
    expect(fs.readdirSync(queue)).toEqual([]);
  });
});

describe('Claude Code live transcript', () => {
  const submit = { session_id: 'session', prompt_id: 'live' };
  const tool = id => ({ type: 'tool_use', id, name: 'Read', input: { limit: 3, file_path: id } });
  const result = (id, step) => user('live', [{ type: 'tool_result', tool_use_id: id, content: 'value-' + id }], step);
  const kind = span => span.attributes['gen_ai.span.kind'];
  const id = span => span.spanContext().spanId;

  test('an occupied native port leaves the existing listener and transcript collection intact', async () => {
    const owner = new ClaudeNativeOtlp();
    const route = '/' + 'af'.repeat(16) + '/v1/traces';
    const port = await owner.start({ port: 0, path: route });
    const endpoint = 'http://127.0.0.1:' + port + route;
    const stateStore = new StateStore(path.join(dataDir, 'collector-state.json'));
    const input = new ClaudeCodeLogInput({ dataDir, stateStore, nativeOtlpEndpoint: endpoint });
    const entries = [];
    input.on('entries', batch => entries.push(...batch));
    try {
      await stateStore.load();
      runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
      fs.writeFileSync(transcriptPath, records(user('live', 'read', 0),
        { ...assistant('m1', [tool('a')], 1, 'tool_use'), requestId: 'native-unavailable' }, result('a', 2)));
      await input.start();
      expect(entries.map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response', 'tool.call', 'tool.result']);
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"resourceSpans":[]}',
      });
      expect(response.status).toBe(200);
      await response.text();
    } finally {
      await input.stop();
      await owner.stop();
    }
  });

  async function nativeFixture() {
    const native = new ClaudeNativeOtlp();
    const route = '/' + 'ca'.repeat(16) + '/v1/traces';
    const port = await native.start({ port: 0, path: route });
    const spans = [];
    const flusher = new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'live-native-claude',
      endpoints: [{ name: 'fixture', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, async shutdown() {},
    }), new CodexTurnJournal(path.join(dataDir, 'journal'), 100, ['claude-code']));
    const traceId = 'ab'.repeat(16);
    const upstream = 'cd'.repeat(8);
    const interaction = '12'.repeat(8);
    const leaf = '34'.repeat(8);
    const second = '56'.repeat(8);
    const session = { key: 'session.id', value: { stringValue: 'session' } };
    const sample = (spanId, request) => ({
      traceId, spanId, name: 'claude_code.llm_request', parentSpanId: interaction,
      attributes: [session, { key: 'request_id', value: { stringValue: request } },
        { key: 'ttft_ms', value: { intValue: '24' } }],
    });
    async function post(...batch) {
      const response = await fetch('http://127.0.0.1:' + port + route, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: batch }] }] }),
      });
      expect(response.status).toBe(200);
    }
    return { native, spans, flusher, traceId, upstream, interaction, leaf, second, session, sample, post };
  }

  test.each(['before', 'after'])('preserves the reserved Bash parent when native join runs %s PreToolUse', async order => {
    // An existing exporter forwards native traces, but Claude does not supply
    // TRACEPARENT to the hooks. Pilot therefore reserves a local trace.
    delete env.TRACEPARENT;
    delete env.CLAUDE_CODE_PROPAGATE_TRACEPARENT;
    fs.writeFileSync(configPath, JSON.stringify({
      upstreamLink: { enabled: true, propagateToTools: true, generateTraceWhenMissing: true },
    }));
    const { native, spans, flusher, traceId, leaf, second, sample, post } = await nativeFixture();
    let checkpoint;
    async function drain() {
      const entries = await collect();
      checkpoint = await native.join(entries, checkpoint);
      await flusher.sendBatch(entries);
    }
    try {
      runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
      const bash = { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo ok' } };
      fs.writeFileSync(transcriptPath, records(user('live', 'run', 0),
        { ...assistant('m1', [bash], 1, 'tool_use'), requestId: 'request-one' }));
      if (order === 'before') {
        await post(sample(leaf, 'request-one'));
        await drain();
        expect(spans.map(kind)).toEqual(['LLM']);
      }
      const updated = runHook('pre-tool-use', { ...submit, tool_name: bash.name, tool_use_id: bash.id, tool_input: bash.input });
      const [, propagated, parent] = /TRACEPARENT='00-([a-f0-9]{32})-([a-f0-9]{16})-01'/.exec(updated.command);
      expect(propagated).not.toBe(traceId);
      fs.appendFileSync(transcriptPath, records(result('shell', 2)));
      if (order === 'after') await post(sample(leaf, 'request-one'));
      await drain();
      expect(spans.find(s => kind(s) === 'TOOL').spanContext()).toMatchObject({ traceId: propagated, spanId: parent });

      fs.appendFileSync(transcriptPath, records({ ...answer('m2', 'done', 3), requestId: 'request-two' }));
      stop('live', 'done');
      await post(sample(second, 'request-two'));
      await drain();
      await flusher.flush();
      expect(spans.map(kind).sort()).toEqual(['AGENT', 'ENTRY', 'LLM', 'LLM', 'STEP', 'STEP', 'TOOL']);
      expect(new Set(spans.map(s => s.spanContext().traceId))).toEqual(new Set([propagated]));
      expect(spans.map(id)).not.toContain(leaf);
      expect(spans.map(id)).not.toContain(second);
      expect(spans.filter(s => kind(s) === 'LLM').map(s => s.attributes['gen_ai.response.time_to_first_token']))
        .toEqual([24_000_000, 24_000_000]);
    } finally {
      await native.stop();
      await flusher.shutdown();
    }
  });

  test('keeps the upstream Bash reservation on a legacy Stop without prompt IDs', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ upstreamLink: { enabled: true, propagateToTools: true } }));
    const { native, flusher, sample, post, leaf } = await nativeFixture();
    const traceId = 'be'.repeat(16);
    env.TRACEPARENT = '00-' + traceId + '-' + '11'.repeat(8) + '-01';
    try {
      const bash = { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo ok' } };
      const updated = runHook('pre-tool-use', {
        session_id: 'session', tool_name: bash.name, tool_use_id: bash.id, tool_input: bash.input,
      });
      fs.writeFileSync(transcriptPath, records(user(undefined, 'run', 0),
        { ...assistant('m1', [bash], 1, 'tool_use'), requestId: 'request-one' },
        user(undefined, [{ type: 'tool_result', tool_use_id: bash.id, content: 'ok' }], 2),
        answer('m2', 'done', 3)));
      stop(undefined, 'done');
      await post(sample(leaf, 'request-one'));
      const entries = await collect();
      await native.join(entries);
      const tool = entries.find(e => e['event.name'] === 'tool.call');
      expect(updated.command).toContain('00-' + tool.trace_id + '-' + tool.span_id + '-01');
      expect(new Set(entries.map(e => e.trace_id))).toEqual(new Set([traceId]));
    } finally {
      await native.stop();
      await flusher.shutdown();
    }
  });

  test('uses native gateway parent IDs before Stop and finishes under the SDK caller without duplicate leaves', async () => {
    const { native, spans, flusher, traceId, upstream, interaction, leaf, second, session, sample, post } = await nativeFixture();
    try {
      runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
      fs.writeFileSync(transcriptPath, records(user('live', 'read', 0),
        { ...assistant('m1', [tool('a')], 1, 'tool_use'), requestId: 'request-one' }, result('a', 2)));
      await post(sample(leaf, 'request-one'));
      const first = await collect();
      const state = await native.join(first);
      await flusher.sendBatch(first);
      expect(spans.map(kind).sort()).toEqual(['LLM', 'STEP', 'TOOL']);
      const llm = spans.find(span => kind(span) === 'LLM');
      expect(llm.spanContext()).toMatchObject({ traceId, spanId: leaf });
      expect(llm.attributes['gen_ai.response.time_to_first_token']).toBe(24_000_000);
      fs.appendFileSync(transcriptPath, records({ ...answer('m2', 'done', 3), requestId: 'request-two' }));
      stop('live', 'done');
      await post(sample(second, 'request-two'),
        { name: 'claude_code.interaction', traceId, spanId: interaction, parentSpanId: upstream, attributes: [session] });
      const last = await collect();
      await native.join(last, state);
      await flusher.sendBatch(last);
      await flusher.flush();
      expect(spans.filter(s => kind(s) === 'LLM').map(id)).toEqual([leaf, second]);
      expect(spans.every(s => s.spanContext().traceId === traceId)).toBe(true);
      expect(spans.find(s => kind(s) === 'ENTRY').parentSpanId).toBe(upstream);
    } finally {
      await native.stop();
      await flusher.shutdown();
    }
  });

  test('publishes completed leaves, then the parallel step, across restarts and a late Stop', async () => {
    const spans = [];
    const make = () => new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'live-claude',
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); },
      async shutdown() {},
    }), new CodexTurnJournal(path.join(dataDir, 'journal'), 100, ['claude-code']));
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('old', 'history', -2), answer('old', 'old response', -1),
      user('live', 'hello', 0), assistant('m1', [{ type: 'text', text: 'hello there' }], 1, null)));
    expect(await collect()).toEqual([]);
    const row = records({ ...assistant('m1', [tool('a'), tool('b')], 2, 'tool_use'), requestId: 'req-test' });
    fs.appendFileSync(transcriptPath, row.slice(0, -2));
    expect(await collect()).toEqual([]);
    fs.appendFileSync(transcriptPath, row.slice(-2));
    const first = await collect();
    expect(first.map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    let flusher = make();
    try {
      await flusher.sendBatch(first);
      expect(spans.map(kind)).toEqual(['LLM']);
      fs.appendFileSync(transcriptPath, records(result('b', 3)));
      await flusher.sendBatch(await collect());
      expect(spans.map(kind)).toEqual(['LLM', 'TOOL']);
      await flusher.shutdown();
      flusher = make();
      await flusher.start();
      expect(spans.map(kind)).toEqual(['LLM', 'TOOL']);
      fs.appendFileSync(transcriptPath, records(result('a', 4)));
      await flusher.sendBatch(await collect());
      expect(spans.map(kind)).toEqual(['LLM', 'TOOL', 'TOOL', 'STEP']);
      expect(spans.slice(0, 3).every(span => span.parentSpanId === id(spans[3]))).toBe(true);
      fs.appendFileSync(transcriptPath, records(assistant('m2', [tool('c')], 5, 'tool_use'), result('c', 6)));
      await flusher.sendBatch(await collect());
      expect(spans.slice(4).map(kind)).toEqual(['LLM', 'TOOL', 'STEP']);
      expect(spans[4].attributes['gen_ai.input.messages']).toContain('value-a');
      expect(spans[4].attributes['gen_ai.input.messages']).toContain('hello');
      expect(await collect()).toEqual([]);
      stop('live', 'all done');
      fs.appendFileSync(transcriptPath, records(answer('m3', 'all done', 7)));
      const tail = await collect();
      expect(tail.filter(e => e['gen_ai.turn.end'])).toHaveLength(1);
      await flusher.sendBatch(tail);
      expect(spans.slice(7).map(kind)).toEqual(['LLM', 'STEP', 'AGENT', 'ENTRY']);
      const agent = spans.find(s => kind(s) === 'AGENT');
      expect(spans.filter(s => kind(s) === 'STEP').every(s => s.parentSpanId === id(agent))).toBe(true);
      expect(agent.parentSpanId).toBe(id(spans.at(-1)));
      expect(new Set(spans.map(s => s.spanContext().traceId)).size).toBe(1);
      expect(new Set(spans.map(id)).size).toBe(spans.length);
      expect(rawResponses().map(e => e['gen_ai.response.id'])).toEqual(['m1', 'm2', 'm3']);
      expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(360);
    } finally { await flusher.shutdown(); }
  });

  function childFile(agent) {
    const dir = path.join(dataDir, 'transcript', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'agent-' + agent + '.jsonl');
  }

  function appendChild(agentId, ...rows) {
    fs.appendFileSync(childFile(agentId), records(...rows.map(row => ({
      sessionId: 'session', agentId, isSidechain: true, ...row,
    }))));
  }

  function sidecar(agentId, toolUseId, finished) {
    fs.writeFileSync(childFile(agentId).replace('.jsonl', '.meta.json'), JSON.stringify({ toolUseId, finished }));
  }

  const delegate = id => ({ ...tool(id), name: 'Agent', input: { prompt: 'do ' + id } });
  const accepted = (id, agentId, step) => ({
    ...result(id, step), toolUseResult: { agentId, agentType: 'general-purpose', isAsync: true, status: 'async_launched' },
  });

  test('streams an independent child after parent Stop and attributes delivery to the receiving turn', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [delegate('delegate')], 1, 'tool_use'), accepted('delegate', 'child', 2)));
    appendChild('child', user('live', 'question', 3),
      assistant('c1', [tool('lookup')], 4, 'tool_use'), result('lookup', 5));
    sidecar('child', 'delegate', false);
    const parent = await collect();
    const invoke = parent.find(e => e['event.name'] === 'gen_ai.agent.invoke');
    const invocation = invoke['gen_ai.agent.invocation.id'];
    expect(invoke['gen_ai.agent.peer.id']).toBe('child');
    fs.appendFileSync(transcriptPath, records(answer('m2', 'done', 6)));
    stop('live', 'done');
    const next = await collect();
    const child = next.filter(r => r['gen_ai.agent.scope'] === 'subagent');
    expect(child.filter(e => e['event.name'] === 'llm.response')).toHaveLength(1);
    expect(child.every(r => r['gen_ai.agent.parent.invocation.id'] === invocation
      && r['gen_ai.agent.id'] === 'child' && r['gen_ai.turn.id'] !== invocation
      && r['gen_ai.turn.id'] !== invoke['gen_ai.turn.id'] && !r['gen_ai.turn.end'])).toBe(true);
    const spans = [];
    const flusher = new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'delegate',
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); },
      async shutdown() {},
    }));
    try {
      await flusher.sendBatch(parent);
      await flusher.sendBatch(next);
      expect(spans.filter(s => kind(s) === 'ENTRY')).toHaveLength(1);
      expect(spans.filter(s => kind(s) === 'AGENT')).toHaveLength(1);
      const childLlm = spans.find(s => s.attributes['gen_ai.response.id'] === 'c1');
      const step = spans.find(s => id(s) === childLlm.parentSpanId);
      expect(kind(step)).toBe('STEP');
      expect(spans.filter(s => kind(s) === 'TOOL' && s.parentSpanId === id(step))).toHaveLength(1);
      sidecar('child', 'delegate', true);
      runHook('subagent-stop', { ...submit, agent_id: 'child', transcript_path: transcriptPath,
        last_assistant_message: 'child done' });
      expect(await collect()).toEqual([]);
      appendChild('child', answer('c2', 'child done', 7));
      const tail = await collect();
      expect(tail.filter(r => r['gen_ai.turn.end'])).toHaveLength(1);
      expect([...parent, ...next, ...tail].some(r => r['event.name'] === 'gen_ai.agent.result')).toBe(false);
      await flusher.sendBatch(tail);
      const toolSpan = spans.find(s => kind(s) === 'TOOL' && s.attributes['gen_ai.tool.name'] === 'Agent');
      expect(toolSpan.attributes['gen_ai.agent.invocation.id']).toBe(invocation);
      const agent = spans.find(s => kind(s) === 'AGENT' && s.parentSpanId === id(toolSpan));
      expect(step.parentSpanId).toBe(id(agent));
      expect(spans.filter(s => kind(s) === 'AGENT').map(s => s.attributes['gen_ai.usage.input_tokens'])).toEqual([240, 240]);
      expect(new Set(spans.map(id)).size).toBe(13);
      expect(spans).toHaveLength(13);
      expect(new Set(spans.map(s => s.spanContext().traceId)).size).toBe(1);
    } finally { await flusher.shutdown(); }
    const message = '<task-notification><task-id>child</task-id><tool-use-id>delegate</tool-use-id>'
      + '<status>completed</status><result>child reply</result></task-notification>';
    for (const fromSystem of [false, true]) {
      const promptId = fromSystem ? 'receive' : 'pasted';
      runHook('user-prompt-submit', { ...submit, prompt_id: promptId, transcript_path: transcriptPath });
      fs.appendFileSync(transcriptPath, records({ ...user(promptId, message, 8), uuid: 'native-' + promptId,
        ...(fromSystem ? { origin: { kind: 'task-notification' }, promptSource: 'system' } : {}),
      }, answer(promptId, 'received', 9)));
      stop(promptId, 'received');
      const received = await collect();
      const deliveries = received.filter(e => e['event.name'] === 'gen_ai.agent.result');
      expect(deliveries).toHaveLength(fromSystem ? 1 : 0);
      if (fromSystem) {
        expect(deliveries[0]).toMatchObject({ 'gen_ai.agent.invocation.id': invocation,
          'gen_ai.agent.peer.id': 'child', 'gen_ai.turn.id': received[0]['gen_ai.turn.id'] });
        expect(deliveries[0]['gen_ai.turn.id']).not.toBe(invoke['gen_ai.turn.id']);
      }
      expect(await collect()).toEqual([]);
    }
  });

  test('joins parallel and nested sidechains only by native work IDs and isolates reused agents', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [delegate('a'), delegate('b')], 1, 'tool_use'),
      accepted('b', 'second', 2), accepted('a', 'first', 3), answer('m2', 'done', 4)));
    appendChild('second', user('live', 'two', 2), answer('c2', 'two done', 5));
    appendChild('first', user('live', 'one', 3), assistant('c1', [delegate('c')], 4, 'tool_use'),
      accepted('c', 'third', 5), answer('c3', 'one done', 6));
    appendChild('third', user('live', 'nested', 5), answer('c4', 'nested done', 7));
    for (const [agent, call] of [['first', 'a'], ['second', 'b'], ['third', 'c']]) sidecar(agent, call, true);
    stop('live', 'done');
    const events = [...await collect(), ...await collect(), ...await collect()];
    const links = events.filter(e => e['event.name'] === 'gen_ai.agent.invoke');
    expect(links).toHaveLength(3);
    for (const link of links) {
      const peer = link['gen_ai.agent.peer.id'];
      const response = events.find(e => e['event.name'] === 'llm.response' && e['gen_ai.agent.id'] === peer);
      expect(response).toMatchObject({ 'gen_ai.agent.parent.invocation.id': link['gen_ai.agent.invocation.id'],
        'gen_ai.agent.depth': peer === 'third' ? 2 : 1, 'gen_ai.agent.parent.id': peer === 'third' ? 'first' : 'session' });
    }
    const spans = await exportSpans(events);
    expect(spans.filter(s => kind(s) === 'ENTRY')).toHaveLength(1);
    expect(spans.filter(s => kind(s) === 'AGENT')).toHaveLength(4);
    for (const span of spans.filter(s => kind(s) === 'TOOL')) {
      expect(spans.filter(s => kind(s) === 'AGENT' && s.parentSpanId === id(span))).toHaveLength(1);
    }
    runHook('user-prompt-submit', { ...submit, prompt_id: 'again', transcript_path: transcriptPath });
    fs.appendFileSync(transcriptPath, records(user('again', 'resume', 8),
      assistant('m3', [delegate('d')], 9, 'tool_use'), { ...accepted('d', 'first', 10), promptId: 'again' },
      answer('m4', 'ok', 11)));
    appendChild('first', user('again', 'resume one', 10), answer('new-child', 'new', 12));
    sidecar('first', 'd', true);
    stop('again', 'ok');
    const resumed = [...await collect(), ...await collect()];
    const responses = resumed.filter(e => e['event.name'] === 'llm.response' && e['gen_ai.agent.id'] === 'first');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['new-child']);
    expect(responses[0].trace_id).not.toBe(events[0].trace_id);
    expect(await collect()).toEqual([]);
  });

  test('ignores mismatched sidechain ownership and never guesses between competing metadata', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    for (const agent of ['one', 'two']) {
      runHook('subagent-start', { ...submit, agent_id: agent, transcript_path: transcriptPath });
      appendChild(agent, user('live', 'foreign', 1), { ...answer(agent, 'private', 2), sessionId: 'foreign' });
      sidecar(agent, 'a', true);
    }
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0), assistant('m1', [delegate('a')], 1, 'tool_use')));
    const first = await collect();
    expect(first.some(e => e['event.name'] === 'gen_ai.agent.invoke')).toBe(false);
    fs.appendFileSync(transcriptPath, records(accepted('a', 'one', 3)));
    expect((await collect()).filter(e => e['event.name'] === 'gen_ai.agent.invoke')).toHaveLength(1);
    expect(await collect()).toEqual([]);
    expect(rawResponses().map(e => e['gen_ai.response.id'])).toEqual(['m1']);
  });

  test('correlates a foreground child before the parent tool returns and honors content-off for audits', async () => {
    fs.writeFileSync(configPath, JSON.stringify({ agents: { 'claude-code': { captureMessageContent: false } } }));
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'private parent', 0),
      assistant('m1', [delegate('foreground')], 1, 'tool_use')));
    const first = await collect();
    expect(first.filter(r => r['event.name'] === 'llm.response')).toHaveLength(1);
    appendChild('front', user('live', 'private child', 2),
      assistant('c1', [tool('lookup')], 3, 'tool_use'), result('lookup', 4));
    sidecar('front', 'foreground', false);
    runHook('subagent-start', { ...submit, agent_id: 'front', transcript_path: transcriptPath });
    const prefix = [...await collect(), ...await collect()];
    const invoke = prefix.find(e => e['event.name'] === 'gen_ai.agent.invoke');
    expect(invoke['gen_ai.agent.peer.id']).toBe('front');
    expect(prefix.find(e => e['gen_ai.response.id'] === 'c1')['gen_ai.agent.parent.invocation.id'])
      .toBe(invoke['gen_ai.agent.invocation.id']);
    expect(prefix.some(e => e['event.name'] === 'gen_ai.agent.result')).toBe(false);
    appendChild('front', answer('c2', 'private reply', 5));
    fs.appendFileSync(transcriptPath, records({ ...result('foreground', 6), toolUseResult: { agentId: 'front' } },
      answer('m2', 'done', 7)));
    stop('live', 'done');
    const events = [...first, ...prefix, ...await collect(), ...await collect()];
    expect(events.filter(e => e['event.name'] === 'gen_ai.agent.result')).toHaveLength(1);
    expect(events.filter(e => e['gen_ai.turn.end'])).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/do foreground|private |value-foreground|value-lookup/);
    const spans = await exportSpans(events);
    const parentTool = spans.find(s => kind(s) === 'TOOL' && s.attributes['gen_ai.tool.name'] === 'Agent');
    expect(spans.find(s => kind(s) === 'AGENT' && s.parentSpanId === id(parentTool))).toBeDefined();
  });

  test('avoids re-reading a spilled turn until Stop and retains its earlier delivery receipts', async () => {
    const spans = [];
    const journal = new CodexTurnJournal(path.join(dataDir, 'journal'), 100, ['claude-code']);
    const load = journal.loadBatches.bind(journal);
    let reads = 0;
    journal.loadBatches = (...args) => { reads++; return load(...args); };
    const flusher = new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'spill',
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); },
      async shutdown() {},
    }), journal);
    try {
      runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
      fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
        assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
      await flusher.sendBatch(await collect());
      expect(spans.map(kind)).toEqual(['LLM', 'TOOL', 'STEP']);
      reads = 0; // Exclude the initial startup and per-key recovery probes.
      fs.appendFileSync(transcriptPath, records(assistant('m2', [tool('b')], 3, 'tool_use'), result('b', 4)));
      const large = await collect();
      large[0]['test.padding'] = 'x'.repeat(8 * 1024 * 1024);
      await flusher.sendBatch(large);
      fs.appendFileSync(transcriptPath, records(assistant('m3', [tool('c')], 5, 'tool_use'), result('c', 6)));
      await flusher.sendBatch(await collect());
      expect(reads).toBe(0);
      expect(spans).toHaveLength(3);
      fs.appendFileSync(transcriptPath, records(answer('m4', 'done', 7)));
      stop('live', 'done');
      await flusher.sendBatch(await collect());
      expect(reads).toBe(1);
      expect(spans).toHaveLength(13);
      expect(new Set(spans.map(id)).size).toBe(13);
    } finally { await flusher.shutdown(); }
  });

  test('reuses a worker across appends, leaves an idle checkpoint unchanged and releases on stop', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
    const store = new StateStore(path.join(dataDir, 'collector-state.json'));
    await store.load();
    const input = new ClaudeCodeLogInput({ dataDir, stateStore: store });
    try {
      await input.start();
      const worker = input.worker;
      expect(worker).toBeDefined();
      const file = path.join(queue, fs.readdirSync(queue)[0]);
      const info = fs.statSync(file);
      for (let i = 0; i < 10; i++) expect(await input.collect()).toEqual([]);
      expect(fs.statSync(file).mtimeMs).toBe(info.mtimeMs);
      fs.appendFileSync(transcriptPath, records(answer('m2', 'done', 3)));
      expect((await input.collect()).filter(e => e['event.name'] === 'llm.response')).toHaveLength(1);
      expect(input.worker).toBe(worker);
    } finally { await input.stop(); }
    expect(input.worker).toBeUndefined();
  });

  test('joins a late StopFailure without a prompt ID to the active step', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
    const first = await collect();
    runHook('stop-failure', { session_id: 'session', transcript_path: transcriptPath, error: 'server_error' });
    expect(await collect()).toEqual([]);
    fs.appendFileSync(transcriptPath, records({
      ...answer('m2', 'private transcript error', 3), isApiErrorMessage: true, apiErrorStatus: 529,
      error: 'server_error', requestId: 'request-error',
    }));
    const tail = await collect();
    expect(tail.map(e => e['event.name'])).toEqual(['llm.request', 'llm.response']);
    expect(tail.at(-1)).toMatchObject({ 'gen_ai.turn.end': true, 'error.type': 'server_error',
      'gen_ai.turn.id': first[0]['gen_ai.turn.id'], 'http.response.status_code': 529 });
  });

  test('an explicit final model response can precede Stop without sealing the turn', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0), answer('m1', 'response', 1)));
    const spans = [];
    const flusher = new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'live-claude',
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); },
      async shutdown() {},
    }));
    try {
      await flusher.sendBatch(await collect());
      await flusher.flush();
      expect(spans.map(kind)).toEqual(['LLM', 'STEP']);
      stop('live', 'response');
      await flusher.sendBatch(await collect());
      expect(spans.map(kind)).toEqual(['LLM', 'STEP', 'AGENT', 'ENTRY']);
      expect(spans[2].attributes['gen_ai.output.messages']).toContain('response');
      expect(spans[2].attributes['gen_ai.usage.input_tokens']).toBe(120);
    } finally { await flusher.shutdown(); }
  });

  test('retries only the missing destination and closes an interrupted prefix with content disabled', async () => {
    const received = { normal: [], retry: [] };
    let fail = true;
    const flusher = new OtlpTraceFlusher({
      enabled: true, dataDir, serviceName: 'live-claude', captureMessageContent: false,
      endpoints: [{ name: 'normal', endpoint: 'http://127.0.0.1:4318' },
        { name: 'retry', endpoint: 'http://127.0.0.1:4319' }],
    }, undefined, ({ name }) => ({
      export(batch, cb) {
        if (name === 'retry' && fail) return cb({ code: 1, error: new Error('HTTP 503') });
        received[name].push(...batch);
        cb({ code: 0 });
      },
      async shutdown() {},
    }), new CodexTurnJournal(path.join(dataDir, 'journal'), 100, ['claude-code']));
    fs.writeFileSync(configPath, JSON.stringify({ agents: { 'claude-code': { captureMessageContent: false } } }));
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'private prompt', 0),
      assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
    try {
      const first = await collect();
      expect(JSON.stringify(first)).not.toMatch(/private prompt|value-a/);
      await flusher.sendBatch(first);
      expect(received.normal.map(kind)).toEqual(['LLM', 'TOOL', 'STEP']);
      expect(received.retry).toHaveLength(0);
      fail = false;
      runHook('interrupt', { session_id: 'session', transcript_path: transcriptPath });
      const tail = await collect();
      expect(tail.map(e => e['agent.claude-code.end_reason'])).toEqual(['cancelled']);
      await flusher.sendBatch(tail);
      expect(received.normal.map(kind)).toEqual(['LLM', 'TOOL', 'STEP', 'AGENT', 'ENTRY']);
      expect(received.retry.map(id)).toEqual(received.normal.map(id));
      for (const span of received.normal.slice(-2)) {
        expect(span.status.code).toBe(2);
        expect(span.attributes['agent.claude-code.end_reason']).toBe('cancelled');
      }
      expect(JSON.stringify(received.normal.map(s => s.attributes))).not.toMatch(/private prompt|value-a/);
    } finally { await flusher.shutdown(); }
  });

  test('expires an abandoned prefix even after the transcript disappeared', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
    const first = await collect();
    expect(first.filter(e => e['gen_ai.turn.start'])).toHaveLength(1);
    const file = path.join(queue, fs.readdirSync(queue).find(n => n.endsWith('.active')));
    const meta = JSON.parse(fs.readFileSync(file));
    expect(JSON.stringify(meta)).not.toMatch(/hello|value-a/);
    fs.writeFileSync(file, JSON.stringify({ ...meta, checkedAt: Date.now() - 90_000_000,
      observedAt: Date.now() - 90_000_000 }));
    fs.unlinkSync(transcriptPath);
    await collect();
    const tail = await collect();
    expect(tail).toHaveLength(1);
    expect(tail[0]['gen_ai.turn.end']).toBe(true);
    expect(tail[0]['gen_ai.turn.id']).toBe(first[0]['gen_ai.turn.id']);
    expect(tail[0]['agent.claude-code.end_reason']).toBe('incomplete');
    expect(fs.readdirSync(queue)).toEqual([]);
  });

  test('retains the following prompt when an earlier Stop is missing', async () => {
    runHook('user-prompt-submit', { ...submit, transcript_path: transcriptPath });
    fs.writeFileSync(transcriptPath, records(user('live', 'hello', 0),
      assistant('m1', [tool('a')], 1, 'tool_use'), result('a', 2)));
    const first = await collect();
    fs.appendFileSync(transcriptPath, records(user('next', 'hello again', 3), answer('m2', 'done', 4)));
    stop('next', 'done');
    const tail = [...await collect(), ...await collect()];
    expect(tail[0]['gen_ai.turn.id']).toBe(first[0]['gen_ai.turn.id']);
    expect(tail[0]['agent.claude-code.end_reason']).toBe('incomplete');
    expect(tail.at(-1)['gen_ai.turn.id']).not.toBe(first[0]['gen_ai.turn.id']);
    expect(rawResponses().map(e => e['gen_ai.response.id'])).toEqual(['m1', 'm2']);
  });
});
