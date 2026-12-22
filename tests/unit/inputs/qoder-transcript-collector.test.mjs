import { InputRuntimeAccumulator } from '../../../src/inputs/base/input-runtime-metrics.ts';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { QoderTranscriptCollector } from '../../../assets/hooks/qoder/transcript-collector.mjs';
import { MAX_WAKEUP_BYTES, publishQoderWakeup, qoderWakeupRoot } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

let dataDir;
let transcript;
let clock;
let state;
let collector;
let agentId;
const base = Date.UTC(2026, 9, 31);
const progress = (name, ms) => ({ type: 'progress', timestamp: new Date(base + ms).toISOString(), data: { hookEvent: name } });
function turn(index = 0, { tool = false, terminal = true } = {}) {
  const at = ms => new Date(base + index * 10_000 + ms).toISOString();
  const rows = [progress('UserPromptSubmit', index * 10_000),
    { type: 'user', uuid: 'user-' + index, timestamp: at(10), message: { role: 'user', content: 'prompt ' + index } }];
  if (tool) rows.push(
    { type: 'assistant', timestamp: at(100), message: { id: 'call-' + index, role: 'assistant', model: 'synthetic-model', content: [{ type: 'tool_use', id: 'tool-' + index, name: 'Read', input: { path: 'test.txt' } }], stop_reason: 'tool_use' } },
    progress('PreToolUse', index * 10_000 + 120),
    { type: 'user', timestamp: at(200), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-' + index, content: 'ok' }] } },
    progress('PostToolUse', index * 10_000 + 220));
  rows.push({ type: 'assistant', uuid: 'answer-' + index, timestamp: at(300), message: { id: 'response-' + index, role: 'assistant', model: 'synthetic-model', content: [{ type: 'text', text: 'answer ' + index }], ...(terminal ? { stop_reason: 'end_turn' } : {}) } });
  if (terminal) rows.push(progress('Stop', index * 10_000 + 400));
  return rows;
}
function write(rows) { fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n'); }
function append(rows) { fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n'); }
function limitedTurn() {
  const [, user, assistant] = turn();
  const native = { sessionId: 'session', entrypoint: 'cli' };
  const truncated = { ...native, ...assistant, message: { ...assistant.message,
    content: [{ type: 'thinking', thinking: 'partial' }], stop_reason: 'max_tokens' } };
  const marker = { type: 'last-prompt', sessionId: 'session' };
  const resume = { ...native, type: 'user', uuid: 'resume', parentUuid: truncated.uuid, isMeta: true,
    timestamp: new Date(base + 350).toISOString(), message: { role: 'user',
      content: 'Output token limit hit before any answer or complete tool call.\nRestart from the visible conversation and verified tool results.' } };
  return { prefix: [{ ...native, ...user }, truncated, { type: 'active-leaf', sessionId: 'session' }, marker],
    resume, suffix: [...turn(1, { tool: true }).slice(2), marker] };
}
function wake(event = 'Stop', extra = {}) {
  expect(publishQoderWakeup({ session_id: 'session', transcript_path: transcript, hook_event_name: event, cwd: '/tmp/test', ...extra }, { dataDir, agentId })).toBe(true);
}
function exit(index) {
  return { type: 'user', uuid: 'native-cli-exit-' + index, entrypoint: 'cli', userType: 'external',
    timestamp: new Date(base + index * 10_000 + 500).toISOString(), message: { role: 'user',
      content: '<command-message>exit</command-message>\n<command-name>/exit</command-name>' } };
}
function wakeWithTask(taskId, extra) {
  const previous = process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
  process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = `gen_ai.task.id=${taskId},gen_ai.task.name=Title ${taskId},multica.workspace.id=workspace-1`;
  try { wake('Stop', extra); } finally {
    if (previous === undefined) delete process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES;
    else process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = previous;
  }
}
async function collect() {
  const batch = await collector.collect(state);
  state = batch.state;
  return batch;
}
async function settle() {
  const first = await collect();
  clock += 6000;
  const second = await collect();
  return [...first.records, ...second.records];
}
const userTexts = records => records.filter(row => row['event.name'] === 'other')
  .flatMap(row => row['gen_ai.input.messages_delta']?.flatMap(message => message.parts.map(part => part.content)) ?? []);

// qodercli stamps the prompt row and the terminal Hook payload with the same request id, so the
// collector can tell whose Turn a notice describes. These helpers build that stamped shape.
function stampedPrompt(uuid, requestSetId, ms) {
  return { type: 'user', uuid, requestSetId, sessionId: 'session', timestamp: new Date(base + ms).toISOString(),
    message: { role: 'user', content: uuid } };
}
function stampedAnswer(uuid, ms, text) {
  return { type: 'assistant', uuid, sessionId: 'session', timestamp: new Date(base + ms).toISOString(),
    message: { id: 'resp-' + uuid, role: 'assistant', model: 'synthetic-model',
      content: [{ type: 'text', text }], stop_reason: 'end_turn' } };
}
function stampedToolUse(ms, toolId) {
  return { type: 'assistant', uuid: 'tool-' + toolId, sessionId: 'session', timestamp: new Date(base + ms).toISOString(),
    message: { id: 'resp-tool-' + toolId, role: 'assistant', model: 'synthetic-model',
      content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { path: 'test.txt' } }], stop_reason: 'tool_use' } };
}
function stampedToolResult(ms, toolId) {
  return { type: 'user', uuid: 'result-' + toolId, sessionId: 'session', timestamp: new Date(base + ms).toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] } };
}
const turnIdFor = (records, text) => records
  .find(row => JSON.stringify(row['gen_ai.input.messages_delta'] ?? '').includes(text))?.['gen_ai.turn.id'];
const spansFor = (records, name, turnId) => records.filter(row => row['event.name'] === name && row['gen_ai.turn.id'] === turnId);

/** Rebuilds the collector so the deferred-collection reasons become assertable. */
function watchWarnings() {
  const reasons = [];
  collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock,
    warn: (message, fields) => reasons.push(fields?.reason) });
  return reasons;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-native-collector-'));
  transcript = path.join(dataDir, 'transcript.jsonl');
  clock = Date.now(); state = {}; agentId = 'qoder-cn';
  collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
});
afterEach(() => { vi.unstubAllEnvs(); collector.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe.each(['qoder', 'qoder-cn'])('native %s transcript collection', id => {
  beforeEach(() => { agentId = id; collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock }); });

  it('uses the final native CLI usage per request once, preserving measured tokens across fragments', async () => {
    const rows = turn(0, { tool: true });
    rows[1].entrypoint = 'cli';
    const [call, reply] = rows.filter(row => row.type === 'assistant');
    // Redacted CLI 1.1.109 / CN SDK 1.1.103 shape. The provider id and
    // native usage can live on different blocks of a streamed response.
    call.message.usage = { request_id: 'a', credits: 1, input_tokens: 16, output_tokens: 2 };
    rows.splice(3, 0, { type: 'assistant', timestamp: call.timestamp, message: {
      role: 'assistant', content: [], stop_reason: 'tool_use',
      usage: { request_id: 'a', credits: 0.125, original_credits: 3, billable: false },
    } });
    reply.message.usage = { request_id: 'b', credits: 0, input_tokens: 0, output_tokens: 0 };
    write(rows); wake();
    const records = await settle();
    const responses = records.filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => [row['gen_ai.response.id'], row['agent.client_request_id'],
      row['gen_ai.usage.credits.amount'], row['gen_ai.usage.credits.billable'],
      row['gen_ai.usage.input_tokens'], row['gen_ai.usage.output_tokens']])).toEqual([
      ['call-0', 'a', 0.125, false, 16, 2], ['response-0', 'b', 0, undefined, undefined, undefined],
    ]);
    expect(records.every(row => row['gen_ai.usage.credits.scope'] === undefined)).toBe(true);
    expect(records.filter(row => row['gen_ai.usage.credits.amount'] !== undefined)).toEqual(responses);
    wake();
    expect(await settle()).toEqual([]);
  });

  it.each([
    [{ credits: 0.011173663657142856 }, 0.011173663657142856, undefined],
    [{ credits: -1, billable: false }, undefined, false],
    [{ credits: '1', billable: 'false', original_credits: 10, total_credits: 11 }, undefined, undefined],
    [{ billable: true, input_tokens: 20, output_tokens: 0 }, undefined, true],
  ])('keeps amount and billing status independent for %j', async (usage, amount, billable) => {
    const rows = turn();
    rows[1].entrypoint = 'cli';
    rows[2].message.usage = { request_id: 'request', ...usage };
    if (billable !== undefined) rows[2].message.content = [];
    write(rows); wake();
    const responses = (await settle()).filter(row => row['event.name'] === 'llm.response');
    expect(responses).toHaveLength(1);
    expect(responses[0]['gen_ai.usage.credits.amount']).toBe(amount);
    expect(responses[0]['gen_ai.usage.credits.billable']).toBe(billable);
    expect(responses[0]['gen_ai.usage.input_tokens']).toBe(usage.input_tokens);
    expect(responses[0]['gen_ai.usage.output_tokens']).toBe(usage.output_tokens);
  });

  it('backs off repeated missing transcripts but a new Hook immediately resumes at the saved offset', async () => {
    write(turn(0)); wake();
    expect(userTexts(await settle())).toEqual(['prompt 0']);
    const saved = structuredClone(state);
    fs.renameSync(transcript, transcript + '.away');
    const stat = vi.spyOn(fsp, 'stat');
    const probes = () => stat.mock.calls.filter(([file]) => path.basename(file) === path.basename(transcript)).length;
    for (let i = 0; i < 3; i++) {
      clock += 10_000;
      expect((await collect()).changed).toBe(false);
    }
    expect(probes()).toBe(2);
    expect(state).toEqual(saved);
    fs.renameSync(transcript + '.away', transcript);
    append(turn(1)); wake();
    // Pin a new directory stamp even on coarse filesystems.
    const events = path.join(qoderWakeupRoot(dataDir, agentId), Object.keys(saved)[0], 'events');
    fs.utimesSync(events, new Date(clock), new Date(clock));
    expect(userTexts(await settle())).toEqual(['prompt 1']);
    expect((await collect()).records).toEqual([]);
  });

  it('coalesces missing source warnings and retries even without another Hook', async () => {
    const warn = vi.fn();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, warn });
    const files = [transcript, transcript + '.second'];
    for (const file of files) {
      fs.writeFileSync(file, turn().map(row => JSON.stringify(row)).join('\n') + '\n');
      wake('Stop', { transcript_path: file });
      fs.renameSync(file, file + '.away');
    }
    await collect(); await collect();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1].reason).toBe('ENOENT');
    fs.renameSync(transcript + '.away', transcript);
    clock += 61_000;
    expect(userTexts(await settle())).toEqual(['prompt 0']);
    expect((await collect()).records).toEqual([]);
    clock += 300_000;
    await collect();
    expect(warn.mock.calls.at(-1)[1].occurrences).toBeGreaterThan(1);
  });

  it.each(['restart', 'app', 'priority'])('bypasses missing-file backoff on %s', async trigger => {
    write(turn()); wake();
    fs.renameSync(transcript, transcript + '.away');
    await collect(); await collect();
    fs.renameSync(transcript + '.away', transcript);
    if (trigger === 'restart') {
      collector.stop();
      collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    } else if (trigger === 'app') {
      collector.appNoticesFor = () => [{ event: 'UserPromptSubmit', observedSize: 0 }];
    } else {
      const [key] = fs.readdirSync(qoderWakeupRoot(dataDir, agentId));
      collector.prioritySources.set(key, { name: key });
    }
    expect(userTexts(await settle())).toEqual(['prompt 0']);
    expect((await collect()).records).toEqual([]);
  });

  it('reuses an idle snapshot and rotates receipt cleanup without enumerating history every poll', async () => {
    const history = Object.fromEntries(Array.from({ length: 135 }, (_, i) =>
      [String(i).padStart(64, '0'), { offset: i }]));
    let enumerations = 0;
    const snapshot = new Proxy(Object.freeze(history), {
      ownKeys(target) { enumerations++; return Reflect.ownKeys(target); },
    });
    for (let i = 0; i < 5; i++) {
      await collector.acknowledge(snapshot);
      const idle = await collector.collect(snapshot);
      expect(idle.changed).toBe(false);
      expect(idle.state).toBe(snapshot);
    }
    expect(enumerations).toBe(1);
    state = snapshot;
    write(turn()); wake();
    expect(userTexts(await settle())).toEqual(['prompt 0']);
    const [key] = Object.keys(state).filter(k => !(k in history));
    const directory = path.join(qoderWakeupRoot(dataDir, agentId), key, 'events');
    expect(fs.readdirSync(directory)).toHaveLength(1);
    for (let i = 0; i < 3; i++) await collector.acknowledge(state);
    expect(fs.readdirSync(directory)).toEqual([]);
    const accepted = structuredClone(state);
    append(turn(1)); wake();
    const output = await collector.collect(Object.freeze(state));
    expect(output.changed).toBe(true);
    expect(state).toEqual(accepted);
    expect(output.state[key].offset).toBeGreaterThan(accepted[key].offset);
  });

  it('keeps the turn and task IDs when escaped dependency metadata exceeds the byte limit', async () => {
    const deps = JSON.stringify(Array.from({ length: 550 }, (_, i) => String(i).padStart(26, '0')));
    expect(deps.length).toBeLessThan(MAX_WAKEUP_BYTES);
    const attrs = { 'agentcore.task_id': 'T1', 'agentcore.subtask_id': 'B3',
      'agentcore.task_name': '汇总', 'agentcore.subtask_depends_on': deps, 'custom.team': 'red' };
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify(attrs));
    write(turn(0)); wake();
    const root = qoderWakeupRoot(dataDir, agentId);
    const source = path.join(root, fs.readdirSync(root)[0], 'source.json');
    expect(fs.statSync(source).size).toBeLessThanOrEqual(MAX_WAKEUP_BYTES);
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    const { 'agentcore.subtask_depends_on': omitted, ...retained } = attrs;
    for (const record of records) {
      expect(record).toMatchObject(retained);
      expect(record['agent.pilot.invocation.span_keys']).toEqual(Object.keys(retained));
      expect(record['agentcore.subtask_depends_on']).toBeUndefined();
    }

    const next = { ...attrs, 'agentcore.subtask_id': 'B4', 'agentcore.subtask_depends_on': '["B1","B2"]' };
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify(next));
    append(turn(1)); wake();
    const following = await settle();
    expect(userTexts(following)).toEqual(['prompt 1']);
    for (const record of following) expect(record).toMatchObject(next);
  });

  it('sheds oversized task titles before losing IDs or existing caller context', async () => {
    const custom = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['custom.k' + i, '界'.repeat(500)]));
    const ids = { 'agentcore.task_id': 'T1', 'agentcore.subtask_id': 'B3' };
    vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', JSON.stringify({ ...custom, ...ids,
      'agentcore.task_name': '主'.repeat(500), 'agentcore.subtask_name': '子'.repeat(500) }));
    write(turn(0)); wake();
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    for (const record of records) expect(record).toMatchObject({ ...custom, ...ids });
  });

  it('keeps max_tokens retries, tools and final answer on the original prompt only', async () => {
    const { prefix, resume, suffix } = limitedTurn();
    const second = { ...prefix[1], uuid: 'second', timestamp: new Date(base + 400).toISOString() };
    const retry = { ...resume, uuid: 'retry', parentUuid: second.uuid, timestamp: new Date(base + 450).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'Output token limit hit. Resume directly — no apology or recap.' }] } };
    write([...prefix, resume, second, prefix.at(-1), retry, ...suffix]); wake();
    append([...turn(2), prefix.at(-1)]); wake();
    const records = (await collect()).records;
    const first = records.filter(row => row['gen_ai.turn.id'] === records[0]['gen_ai.turn.id']);
    const responses = first.filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => row['agent.stop_reason'])).toEqual(['max_tokens', 'max_tokens', 'tool_use', 'end_turn']);
    expect(responses.at(-1)['gen_ai.output.messages'][0].parts[0].content).toBe('answer 1');
    expect(first.filter(row => row['gen_ai.turn.end'])).toEqual([responses.at(-1)]);
    expect(first.filter(row => row['event.name'].startsWith('tool.')).map(row => row['gen_ai.tool.call.id']))
      .toEqual(['tool-1', 'tool-1']);
    expect(userTexts(records)).toEqual(['prompt 0', 'prompt 2']);
    const requests = first.filter(row => row['event.name'] === 'llm.request');
    expect(requests.map(row => row['gen_ai.step.id'])).toEqual(responses.map(row => row['gen_ai.step.id']));
    expect(requests.slice(0, 3).map(row => row['gen_ai.input.messages_delta'][0].parts.map(part => part.content)))
      .toEqual([['prompt 0'], [resume.message.content], [retry.message.content[0].text]]);
    expect(new Set(first.map(row => row.trace_id)).size).toBe(1);
    expect(records.at(-1).trace_id).not.toBe(first[0].trace_id);
    expect((await collect()).records).toEqual([]);
  });

  it('keeps the tool and final answer on the original turn across late Hook progress', async () => {
    const { prefix, resume, suffix } = limitedTurn();
    write([...prefix, progress('UserPromptSubmit', 320), resume, ...suffix]); wake();
    const records = (await collect()).records;
    const responses = records.filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => row['agent.stop_reason'])).toEqual(['max_tokens', 'tool_use', 'end_turn']);
    expect(responses.at(-1)['gen_ai.output.messages'][0].parts[0].content).toBe('answer 1');
    expect(records.filter(row => row['event.name'].startsWith('tool.')).map(row => row['gen_ai.tool.call.id']))
      .toEqual(['tool-1', 'tool-1']);
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(new Set(records.map(row => row['gen_ai.turn.id'])).size).toBe(1);
  });

  it('closes a pending max_tokens immediately on SessionEnd', async () => {
    write([...limitedTurn().prefix, progress('SessionEnd', 320)]); wake('SessionEnd');
    const { records } = await collect();
    expect(records.at(-1)['agent.stop_reason']).toBe('max_tokens');
    expect(records.at(-1)['gen_ai.turn.end']).toBe(true);
    expect(await settle()).toEqual([]);
  });

  it('waits across a restart and a partial continuation, then ignores the stale Stop while the model runs', async () => {
    const { prefix, resume, suffix } = limitedTurn();
    write(prefix); wake();
    expect((await collect()).records).toEqual([]);
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    state = JSON.parse(JSON.stringify(state));
    const line = JSON.stringify(resume);
    fs.appendFileSync(transcript, line.slice(0, -4));
    expect(await settle()).toEqual([]);
    fs.appendFileSync(transcript, line.slice(-4) + '\n');
    append([{ type: 'active-leaf', sessionId: 'session', leafUuid: resume.uuid }]);
    wake(); // A late Stop can observe metadata after the continuation itself.
    expect(await settle()).toEqual([]);
    append([progress('Stop', 400)]);
    expect(await settle()).toEqual([]);
    append(suffix); wake();
    const records = (await collect()).records;
    expect(records.filter(row => row['event.name'] === 'llm.response')).toHaveLength(3);
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect((await collect()).records).toEqual([]);
  });

  it.each(['session', 'parent', 'meta', 'reason', 'text', 'missing-uuid'])('rejects a false continuation (%s)', async field => {
    const { prefix, resume, suffix } = limitedTurn();
    if (field === 'session') resume.sessionId = 'other';
    if (field === 'parent') resume.parentUuid = 'other';
    if (field === 'meta') delete resume.isMeta;
    if (field === 'reason') prefix[1].message.stop_reason = 'end_turn';
    if (field === 'text') resume.message.content = '[Image: source: /tmp/test.png]';
    if (field === 'missing-uuid') { delete prefix[1].uuid; delete resume.parentUuid; }
    write(prefix); wake();
    append([resume, ...suffix]); wake();
    const records = (await collect()).records;
    const first = records.filter(row => row['gen_ai.turn.id'] === records[0]['gen_ai.turn.id']);
    expect(first.map(row => row['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(first.at(-1)['agent.transcript.terminal_source']).toBe('last-prompt');
    expect(userTexts(records)).toEqual(field === 'meta' ? ['prompt 0', resume.message.content] : ['prompt 0']);
  });

  it('still closes a standalone max_tokens at stable EOF exactly once', async () => {
    write(limitedTurn().prefix); wake();
    const records = await settle();
    expect(records.map(row => row['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(records.at(-1)['gen_ai.turn.end']).toBe(true);
    expect(records.at(-1)['agent.transcript.terminal_source']).toBe('last-prompt');
    expect((await collect()).records).toEqual([]);
  });

  it.each(['before scan', 'after scan', 'after restart'])('accepts a fresh Stop %s for an unmarked resumed response', async timing => {
    const { prefix, resume } = limitedTurn();
    write([...prefix, progress('Stop', 320), { type: 'runtime-config', sessionId: 'session' }, resume]); wake();
    expect(await settle()).toEqual([]);
    append(turn(1, { terminal: false }).slice(2));
    if (timing !== 'before scan') {
      expect(await settle()).toEqual([]); // The earlier Stop does not cover this response.
      if (timing === 'after restart') {
        collector.stop();
        state = JSON.parse(JSON.stringify(state));
        collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
      }
    }
    wake();
    expect((await collect()).records).toEqual([]);
    clock += 6000;
    const { records } = await collect();
    expect(records).toHaveLength(5);
    expect(records.filter(row => row['event.name'] === 'llm.response').map(row => row['gen_ai.response.id']))
      .toEqual(['response-0', 'response-1']);
    expect(records.at(-1)['agent.transcript.terminal_source']).toBe('stable-terminal-eof');
    expect((await collect()).records).toEqual([]);
  });

  it('prefers native request charges over the same desktop total and never delays a CLI turn', async () => {
    const resolveTurnCredits = vi.fn().mockResolvedValue(0.125);
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, resolveTurnCredits });
    const native = (i, product) => {
      const rows = turn(i);
      Object.assign(rows[1], { businessIdentity: { product }, sessionId: 'session', requestSetId: 'turn-' + i });
      rows[2].message.usage = { request_id: 'r-' + i, credits: 0.125, billable: false };
      return rows;
    };
    write([...native(0, 'app'), { type: 'last-prompt' }]); wake();
    append([...native(1, 'cli'), { type: 'last-prompt' }]); wake();
    const records = (await collect()).records;
    expect(resolveTurnCredits).toHaveBeenCalledTimes(1);
    expect(resolveTurnCredits).toHaveBeenCalledWith('session', 'turn-0');
    expect(records.filter(row => row['gen_ai.usage.credits.amount'] !== undefined)
      .map(row => [row['event.name'], row['gen_ai.usage.credits.scope'], row['gen_ai.usage.credits.billable']]))
      .toEqual([['llm.response', undefined, false], ['llm.response', undefined, false]]);
  });

  it('retains a failure after last-prompt while waiting for Credits across restart', async () => {
    clock = base + 1000;
    const resolveTurnCredits = vi.fn().mockResolvedValue(null);
    const create = () => new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, resolveTurnCredits });
    collector = create();
    const rows = turn(0, { terminal: false });
    Object.assign(rows[1], { sessionId: 'session', businessIdentity: { product: 'app' }, requestSetId: 'failed' });
    write(rows.slice(0, 2));
    wake('UserPromptSubmit', { request_set_id: 'failed' });
    append([...rows.slice(2), { type: 'last-prompt' }, progress('StopFailure', 400), { type: 'active-leaf' }]);
    expect((await collect()).records).toEqual([]);
    expect(resolveTurnCredits).toHaveBeenCalledWith('session', 'failed');
    expect(collector.cacheSize).toBe(0);
    collector.stop();
    state = JSON.parse(JSON.stringify(state));
    collector = create();
    resolveTurnCredits.mockResolvedValue(0.125);
    append([...turn(1), { type: 'last-prompt' }]);
    wake();
    const ends = (await collect()).records.filter(row => row['gen_ai.turn.end']);
    expect(ends.map(row => [row['gen_ai.response.id'], row['error.type'], row['gen_ai.usage.credits.amount']]))
      .toEqual([['response-0', 'qoder.turn_failed', 0.125], ['response-1', undefined, undefined]]);
    expect((await collect()).records).toEqual([]);
  });

  it('settles a desktop turn once when its bill misses the deadline', async () => {
    clock = base + 500;
    const rows = turn(0, { tool: true });
    Object.assign(rows[1], { businessIdentity: { product: 'app' }, sessionId: 'session', requestSetId: 'turn-0' });
    const resolveTurnCredits = vi.fn().mockResolvedValue(null);
    const runtime = new InputRuntimeAccumulator();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, resolveTurnCredits, runtime: () => runtime });
    write([...rows, { type: 'last-prompt' }]);
    wake();
    expect((await collect()).records).toEqual([]);
    expect(resolveTurnCredits).toHaveBeenCalledWith('session', 'turn-0');
    expect(collector.cacheSize).toBe(0);
    const readBytes = runtime.finish(0).rawReadBytes;
    clock += 2000;
    expect((await collect()).records).toEqual([]);
    expect(runtime.finish(0).rawReadBytes).toBe(readBytes);
    expect(collector.cacheSize).toBe(0);
    clock += 8000;
    const settled = (await collect()).records;
    expect(userTexts(settled)).toEqual(['prompt 0']);
    expect(settled.filter(row => row['event.name'] === 'llm.response')).toHaveLength(2);
    expect(settled.every(row => row['gen_ai.usage.credits.amount'] === undefined)).toBe(true);
    resolveTurnCredits.mockResolvedValue(0.31);
    wake();
    expect((await collect()).records).toEqual([]);
  });

  it('counts consumed lines once across a partial append and idle rereads', async () => {
    const runtime = new InputRuntimeAccumulator();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, runtime: () => runtime });
    fs.writeFileSync(transcript, '');
    wake('UserPromptSubmit');
    await collect();
    const line = JSON.stringify(turn(0)[0]);
    const batch = line + '\n bad-json\n  \n';
    fs.appendFileSync(transcript, batch + '{"text":"');
    await collect();
    const counts = () => runtime.finish(0);
    expect(counts()).toMatchObject({ rawInRecords: 2, parseSuccessRecords: 1, parseFailedRecords: 1,
      rawInBytes: Buffer.byteLength(batch) });
    fs.appendFileSync(transcript, '中文"}\n');
    await collect();
    await collect();
    expect(counts()).toMatchObject({ rawInRecords: 3, parseSuccessRecords: 2, parseFailedRecords: 1,
      rawInBytes: Buffer.byteLength(batch + '{"text":"中文"}\n') });
    expect(counts().rawReadBytes).toBeGreaterThan(counts().rawInBytes);
  });

  it('bootstraps only the Hook-anchored turn and retains all later queued turns', async () => {
    write([...turn(0), ...turn(1)]);
    wake();
    append([...turn(2, { tool: true }), ...turn(3)]);
    wake();
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 1', 'prompt 2', 'prompt 3']);
    expect(new Set(records.map(row => row['event.id'])).size).toBe(records.length);
    expect(new Set(records.map(row => row['gen_ai.turn.id'])).size).toBe(3);
    expect(records.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(records.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
    expect((await collect()).records).toEqual([]);
  });

  it('ignores late third-party UserPromptSubmit progress when bootstrapping a Stop', async () => {
    const rows = turn(0, { tool: true });
    rows.splice(5, 0, progress('UserPromptSubmit', 250));
    write(rows); wake();
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(records.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(records.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
    expect(new Set(records.map(row => row['gen_ai.turn.id'])).size).toBe(1);
  });

  it('does not replay the previous turn when the first prompt Hook precedes the new user row', async () => {
    write(turn(0)); wake('UserPromptSubmit');
    await collect();
    append(turn(1, { tool: true })); wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('keeps streamed content together across late prompt progress notifications', async () => {
    write(turn(0, { tool: true }).slice(0, 1)); wake('UserPromptSubmit');
    append(turn(0, { tool: true }).slice(1, 5));
    expect((await collect()).records).toEqual([]);
    append([progress('UserPromptSubmit', 210), ...turn(0, { tool: true }).slice(5)]); wake();
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(records.filter(row => row['event.name'] === 'llm.response')).toHaveLength(2);
    expect(records.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
  });

  it('reads zero body bytes on unchanged polls and after duplicate notifications', async () => {
    write(turn(0, { tool: true })); wake();
    expect((await settle()).length).toBeGreaterThan(0);
    wake();
    const batch = await collect();
    expect(batch.records).toEqual([]);
    expect(batch.metrics.bytesRead).toBe(0);
  });

  it('does not create an empty Turn for the native CLI /exit envelope after a completed turn', async () => {
    const exit = { type: 'user', uuid: 'native-cli-exit', entrypoint: 'cli', userType: 'external',
      timestamp: new Date(base + 500).toISOString(), message: { role: 'user',
        content: '<command-message>exit</command-message>\n<command-name>/exit</command-name>' } };
    write(turn(0, { tool: true })); wake();
    const first = await settle();
    append([exit, progress('SessionEnd', 600)]); wake('SessionEnd');
    const tail = await settle();
    expect(tail).toEqual([]);
    expect(userTexts(first)).toEqual(['prompt 0']);
    expect(new Set(first.map(row => row['gen_ai.turn.id'])).size).toBe(1);
    expect(first.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(first.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
    expect(Object.values(state)[0].offset).toBe(fs.statSync(transcript).size);
    expect((await collect()).metrics.bytesRead).toBe(0);
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    expect((await settle())).toEqual([]);
  });

  it.each([false, true])('does not use task attributes from a different request set (trailing controls=%s)', async trailing => {
    const rows = turn(0);
    rows[1].requestSetId = 'current';
    write(trailing ? [...rows, { type: 'last-prompt' }, exit(0)] : rows);
    wakeWithTask('other-task', { request_set_id: 'other' });
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(records.every(r => r['gen_ai.task.id'] === undefined)).toBe(true);
  });

  it('prefers the matching request over a later Stop at the same watermark', async () => {
    const rows = turn(0);
    rows[1].requestSetId = 'current';
    write(rows);
    wakeWithTask('current-task', { request_set_id: 'current' });
    wakeWithTask('other-task', { request_set_id: 'other' });
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(records.every(r => r['gen_ai.task.id'] === 'current-task')).toBe(true);
  });

  it('uses the nearest terminal Hook attributes when Stop observes trailing CLI controls', async () => {
    write([...turn(0), { type: 'last-prompt' }, exit(0)]);
    wakeWithTask('task-1');
    append([...turn(1), { type: 'last-prompt' }, exit(1)]);
    wakeWithTask('task-2');
    const records = await settle();
    const first = records.filter(record => record['gen_ai.task.id'] === 'task-1');
    const second = records.filter(record => record['gen_ai.task.id'] === 'task-2');
    expect(records.every(record => record['gen_ai.task.name'] === `Title ${record['gen_ai.task.id']}`)).toBe(true);
    expect(userTexts(first)).toEqual(['prompt 0']);
    expect(userTexts(second)).toEqual(['prompt 1']);
    expect(records.every(record => record['multica.workspace.id'] === 'workspace-1')).toBe(true);
  });

  it.each([
    ['trailing CLI controls', () => [...turn(1), { type: 'last-prompt' }, exit(1)]],
    ['the next real prompt', () => turn(1, { terminal: false })],
  ])('does not borrow a later Stop context when the earlier turn ends with %s', async (_name, firstTurn) => {
    write(turn(0)); wake(); await settle();
    append(firstTurn());
    append([...turn(2), { type: 'last-prompt' }, exit(2)]);
    wakeWithTask('task-2');

    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 1', 'prompt 2']);
    const firstTurnId = records.find(record => userTexts([record]).includes('prompt 1'))['gen_ai.turn.id'];
    const secondTurnId = records.find(record => userTexts([record]).includes('prompt 2'))['gen_ai.turn.id'];
    expect(records.filter(record => record['gen_ai.turn.id'] === firstTurnId)
      .every(record => record['gen_ai.task.id'] === undefined)).toBe(true);
    expect(records.filter(record => record['gen_ai.turn.id'] === secondTurnId)
      .every(record => record['gen_ai.task.id'] === 'task-2')).toBe(true);
  });

  it('excludes local CLI controls from an active turn without dropping a later genuine command prompt', async () => {
    const controlText = '<command-message>exit</command-message>\n<command-name>/exit</command-name>';
    const control = { type: 'user', entrypoint: 'cli', timestamp: new Date(base + 250).toISOString(),
      message: { role: 'user', content: controlText } };
    const rows = turn(0, { tool: true });
    rows.splice(rows.length - 2, 0, control);
    write(rows); wake();
    const first = await settle();
    expect(JSON.stringify(first)).not.toContain('command-name');
    expect(first.filter(row => row['event.name'] === 'llm.response')).toHaveLength(2);
    const next = turn(1);
    next[1] = { ...next[1], entrypoint: 'cli', promptId: 'real-submitted-prompt',
      message: { role: 'user', content: controlText } };
    append(next); wake();
    const second = await settle();
    expect(userTexts(second)).toEqual([controlText]);
    expect(second.filter(row => row['event.name'] === 'llm.response')).toHaveLength(1);
  });

  it('does not bootstrap a new Turn from a CLI-only command transcript', async () => {
    write([{ type: 'user', entrypoint: 'cli', timestamp: new Date(base).toISOString(), message: {
      role: 'user', content: '<command-message>exit</command-message>\n<command-name>/exit</command-name>',
    } }, progress('SessionEnd', 10)]);
    wake('SessionEnd');
    expect(await settle()).toEqual([]);
    append(turn(1)); wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('resumes complete offsets after restart without duplicating tools or Turns', async () => {
    write(turn(0)); wake();
    const previous = await settle();
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    append(turn(1, { tool: true })); wake();
    const next = await settle();
    expect(userTexts(previous)).toEqual(['prompt 0']);
    expect(userTexts(next)).toEqual(['prompt 1']);
    expect(next.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(next.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
  });

  it('keeps a partial final record uncommitted and recovers its suffix', async () => {
    const rows = turn(0);
    write(rows.slice(0, -2));
    const suffix = JSON.stringify(rows.at(-2));
    fs.appendFileSync(transcript, suffix.slice(0, 50)); wake();
    const partial = await collect();
    expect(partial.records).toEqual([]);
    expect(Object.values(state)[0].offset).toBeLessThan(fs.statSync(transcript).size);
    fs.appendFileSync(transcript, suffix.slice(50) + '\n');
    append([rows.at(-1)]); wake();
    expect(userTexts(await settle())).toEqual(['prompt 0']);
  });

  it('waits for late model output after Stop and preserves tools', async () => {
    const rows = turn(0, { tool: true });
    write(rows.slice(0, -2)); append([rows.at(-1)]); wake();
    expect((await collect()).records).toEqual([]);
    clock += 1000;
    append([rows.at(-2)]);
    expect((await collect()).records).toEqual([]);
    clock += 6000;
    const records = (await collect()).records;
    expect(records.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(records.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
    expect(records.filter(row => row['event.name'] === 'llm.response')).toHaveLength(2);
  });

  it('leaves staged source progress replayable when the Input did not commit it', async () => {
    write([...turn(0), { type: 'last-prompt' }]); wake();
    const uncommitted = await collector.collect({});
    const replayed = await collector.collect({});
    expect(uncommitted.records.length).toBeGreaterThan(0);
    expect(replayed.records.map(row => row['event.id'])).toEqual(uncommitted.records.map(row => row['event.id']));
  });

  it('migrates the previous line cursor without replaying already committed turns', async () => {
    const previous = turn(0);
    write(previous);
    const sessionHash = crypto.createHash('sha256').update('session').digest('hex');
    const directory = path.join(dataDir, 'state/hooks', `${agentId}-line-records`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, sessionHash + '.json'), JSON.stringify({ session_id: 'session', transcript_path: transcript, last_line_count: previous.length }));
    append(turn(1, { tool: true })); wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('uses the earliest legacy retry anchor when concurrent notifications arrive out of order', async () => {
    write([...turn(0), ...turn(1)]);
    wake('Stop', { legacy_trigger_line: turn(0).length + turn(1).length - 1 });
    wake('Stop', { legacy_trigger_line: turn(0).length - 1 });
    expect(userTexts(await settle())).toEqual(['prompt 0', 'prompt 1']);
  });

  it('retains checkpoint state when the native source temporarily disappears', async () => {
    write(turn(0)); wake(); await settle();
    const before = JSON.stringify(state);
    fs.renameSync(transcript, transcript + '.away');
    expect((await collect()).records).toEqual([]);
    expect(JSON.stringify(state)).toBe(before);
    fs.renameSync(transcript + '.away', transcript);
    append(turn(1)); wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('recovers a valid final JSON record without a newline', async () => {
    write(turn(0).slice(0, -2));
    fs.appendFileSync(transcript, JSON.stringify(turn(0).at(-2))); wake();
    await collect(); clock += 6000;
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 0']);
    expect(Object.values(state)[0].committedOffset).toBe(fs.statSync(transcript).size);
    expect((await collect()).records).toEqual([]);
  });

  it('uses the real Hook Stop fact when native terminal markers are absent', async () => {
    write(turn(0, { terminal: false })); wake();
    expect(userTexts(await settle())).toEqual(['prompt 0']);
  });

  it('detects same-inode rewrites and does not reuse the previous Turn ID', async () => {
    write(turn(0)); wake(); const previous = await settle();
    const inode = fs.statSync(transcript).ino;
    write(turn(1)); wake();
    expect(fs.statSync(transcript).ino).toBe(inode);
    const next = await settle();
    expect(userTexts(next)).toEqual(['prompt 1']);
    expect(next[0]['gen_ai.turn.id']).not.toBe(previous[0]['gen_ai.turn.id']);
  });

  it('does not publish a mixed generation when a transcript is replaced during a scan', async () => {
    write([...turn(0), { type: 'last-prompt' }]); wake();
    const open = collector.open.bind(collector);
    vi.spyOn(collector, 'open').mockImplementationOnce(async file => {
      fs.writeFileSync(transcript + '.new', [...turn(1), { type: 'last-prompt' }].map(row => JSON.stringify(row)).join('\n') + '\n');
      fs.renameSync(transcript + '.new', transcript);
      return open(file);
    });
    expect((await collect()).records).toEqual([]);
    expect(state).toEqual({});
    wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('does not inherit invocation identity into a later unobserved turn', async () => {
    process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES = 'gen_ai.session.id=old-invocation';
    try { write(turn(0)); wake(); } finally { delete process.env.LOONGSUITE_PILOT_SPAN_ATTRIBUTES; }
    expect(JSON.stringify(await settle())).toContain('old-invocation');
    await collector.acknowledge(state);
    append(turn(1));
    const records = await settle();
    expect(userTexts(records)).toEqual(['prompt 1']);
    expect(JSON.stringify(records)).not.toContain('old-invocation');
  });

  it('reclaims only observations covered by the saved completed-turn cursor', async () => {
    write(turn(0, { terminal: false })); wake('PreToolUse');
    await collect(); await collector.acknowledge(state);
    const directory = path.join(qoderWakeupRoot(dataDir, agentId), Object.keys(state)[0], 'events');
    expect(fs.readdirSync(directory)).toHaveLength(1);
    append([progress('Stop', 400)]); wake();
    await settle(); await collector.acknowledge(state);
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(fs.existsSync(path.join(directory, '..', 'source.json'))).toBe(true);
    expect((await collect()).records).toEqual([]);
  });

  it('preserves a new same-watermark observation published while an old one is acknowledged', async () => {
    write([...turn(0), { type: 'last-prompt' }]); wake(); await settle();
    const directory = path.join(qoderWakeupRoot(dataDir, agentId), Object.keys(state)[0], 'events');
    const file = path.join(directory, fs.readdirSync(directory)[0]);
    const open = fsp.open.bind(fsp);
    let replaced = false;
    vi.spyOn(fsp, 'open').mockImplementation(async (name, ...args) => {
      const handle = await open(name, ...args);
      if (name === file && !replaced) {
        const read = handle.read.bind(handle);
        handle.read = async (...readArgs) => {
          const result = await read(...readArgs);
          replaced = true;
          fs.writeFileSync(transcript + '.new', [...turn(1), { type: 'last-prompt' }].map(JSON.stringify).join('\n') + '\n');
          expect(fs.statSync(transcript + '.new').size).toBe(fs.statSync(transcript).size);
          fs.renameSync(transcript + '.new', transcript);
          wake();
          return result;
        };
      }
      return handle;
    });
    await collector.acknowledge(state);
    expect(replaced).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    expect(userTexts(await settle())).toEqual(['prompt 1']);
    expect((await collect()).records).toEqual([]);
  });

  it('defers while a legacy worker is alive and migrates its final cursor afterward', async () => {
    write(turn(0)); wake();
    const directory = path.join(dataDir, 'hooks/.retry-locks');
    fs.mkdirSync(directory, { recursive: true });
    const lock = path.join(directory, crypto.createHash('sha1').update(transcript).digest('hex') + '.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: 0 }));
    expect(await collector.legacyWorkerAlive(transcript)).toBe(true);
    expect((await collect()).records).toEqual([]);
    expect(state).toEqual({});
    fs.unlinkSync(lock);
    expect(userTexts(await settle())).toEqual(['prompt 0']);
  });

  it('coalesces concurrent cycles and stops further reads until restarted', async () => {
    write([...turn(0), { type: 'last-prompt' }]); wake();
    const first = collector.collect(state);
    expect(collector.collect(state)).toBe(first);
    expect(userTexts((await first).records)).toEqual(['prompt 0']);
    collector.stop();
    const stopped = await collector.collect(state);
    expect(stopped.records).toEqual([]);
    expect(stopped.metrics.bytesRead).toBe(0);
    collector.start();
    expect(userTexts((await collect()).records)).toEqual(['prompt 0']);
  });
  it('stops a Turn whose StopFailure lands past the closure row from exporting as success', async () => {
    // qodercli writes last-prompt before its own StopFailure progress row lands, so the
    // Hook watermark points into the control tail instead of at the closure row.
    write([progress('UserPromptSubmit', 0), turn(0)[1], { type: 'last-prompt', sessionId: 'session' }]);
    append([progress('StopFailure', 600)]);
    wake('StopFailure');
    const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['error.type']).toBe('qoder.turn_failed');
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['error']);
  });

  it('does not borrow a StopFailure across a real next prompt', async () => {
    write([...turn(0), { type: 'last-prompt', sessionId: 'session' }]); wake();
    expect((await collect()).records.find(row => row['gen_ai.turn.end'] === true)['error.type']).toBeUndefined();
    // The next Turn's prompt lands before the StopFailure Hook is observed, so that
    // watermark reaches past a real prompt instead of across a lifecycle-only tail.
    append([...turn(1).slice(0, 3), { type: 'last-prompt', sessionId: 'session' },
      progress('UserPromptSubmit', 20_000), { ...turn(2)[1], uuid: 'user-next' }]);
    wake('StopFailure');
    const records = await settle();
    const prompt = records.find(row => row['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content === 'prompt 1');
    const second = records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === prompt['gen_ai.turn.id']);
    expect(second['error.type']).toBeUndefined();
  });

  it('spells a session that ended before any model reply as a cancelled Turn', async () => {
    write([progress('UserPromptSubmit', 0), turn(0)[1], progress('SessionEnd', 400)]);
    wake('SessionEnd');
    const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    expect(terminal['error.type']).toBeUndefined();
  });

  it('marks a Turn whose reply never completed as cancelled once the session ends', async () => {
    write([...turn(0, { terminal: false }), progress('SessionEnd', 600)]);
    wake('SessionEnd');
    const terminals = (await settle()).filter(row => row['gen_ai.turn.end'] === true);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]['error.type']).toBeUndefined();
    expect(terminals[0]['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
  });

  it('keeps a Turn with a native end_turn answer unmarked when the session ends', async () => {
    // qodercli stamps a finished answer with stop_reason=end_turn; partial output is not
    // proof of completion, but proven completion must survive an ordinary `/exit`.
    const [, user, answer] = turn(0, { terminal: false });
    write([progress('UserPromptSubmit', 0), user,
      { ...answer, message: { ...answer.message, stop_reason: 'end_turn' } }, progress('SessionEnd', 600)]);
    wake('SessionEnd');
    const terminals = (await settle()).filter(row => row['gen_ai.turn.end'] === true);
    expect(terminals[0]['gen_ai.response.finish_reasons']).not.toEqual(['cancelled']);
  });

  it('does not cancel a reply-less Turn with the SessionEnd of a later Turn', async () => {
    // The exit marker sits past a complete second Turn, so the bytes between the two
    // closures are not a control tail: it proves the session ended, never how Turn one did.
    const prompt = (index, requestSetId) => ({ type: 'user', uuid: 'user-' + index, requestSetId, sessionId: 'session',
      timestamp: new Date(base + index * 1_000).toISOString(), message: { role: 'user', content: 'prompt-' + index } });
    write([progress('UserPromptSubmit', 0), prompt(0, 'request-one')]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }]);
    for (let cycle = 0; cycle < 2; cycle++) {
      clock += 100;
      expect((await collect()).records).toEqual([]);
    }
    append([prompt(1, 'request-two'),
      { type: 'assistant', uuid: 'answer-two', timestamp: new Date(base + 1_100).toISOString(),
        message: { id: 'response-two', role: 'assistant', model: 'synthetic-model',
          content: [{ type: 'text', text: 'answer two' }], stop_reason: 'end_turn' } },
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('SessionEnd');
    const records = await settle();
    const terminalFor = text => {
      const turnId = records.find(row => row['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content === text)?.['gen_ai.turn.id'];
      return records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === turnId);
    };
    const first = terminalFor('prompt-0');
    expect(first['agent.transcript.terminal_source']).toBe('next-prompt');
    expect(first['gen_ai.response.finish_reasons']).toBeUndefined();
    expect(first['error.type']).toBeUndefined();
    expect(terminalFor('prompt-1')['gen_ai.response.finish_reasons']).toEqual(['end_turn']);
  });

  it('cancels a killed Turn that closed on its own marker once the session is gone', async () => {
    write([progress('UserPromptSubmit', 0), turn(0)[1], { type: 'last-prompt', sessionId: 'session' },
      { type: 'active-leaf', sessionId: 'session' }]);
    wake('SessionEnd');
    const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    expect(terminal['error.type']).toBeUndefined();
  });

  it('leaves a reply-less Turn whose SessionEnd was observed before the closure unmarked', async () => {
    // The exit Hook is older than the row that sealed the Turn, so it cannot prove the
    // Turn is finished — the reply may still be on its way.
    write([progress('UserPromptSubmit', 0), turn(0)[1]]);
    wake('SessionEnd');
    append([{ type: 'last-prompt', sessionId: 'session' }, { type: 'active-leaf', sessionId: 'session' }]);
    const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.response.finish_reasons']).toBeUndefined();
    expect(terminal['error.type']).toBeUndefined();
  });

  it('leaves a completed Stop-terminated Turn without any failure marker', async () => {
    write([...turn(0), { type: 'last-prompt', sessionId: 'session' }]); wake();
    const terminals = (await settle()).filter(row => row['gen_ai.turn.end'] === true);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]['error.type']).toBeUndefined();
    expect(terminals[0]['gen_ai.response.finish_reasons']).not.toEqual(['error']);
  });

  it('does not move a StopFailure onto a later Turn when the payload names the earlier request', async () => {
    // qodercli stamps the terminal Hook with the request it ended, and notices are
    // reclaimed once acknowledged. A StopFailure that arrives while a newer Turn is open
    // can only describe the request it names — never the Turn its watermark lands in.
    const prompt = (uuid, requestSetId) => ({ type: 'user', uuid, requestSetId, sessionId: 'session',
      timestamp: new Date(base + Buffer.byteLength(uuid) * 10).toISOString(), message: { role: 'user', content: uuid } });
    write([progress('UserPromptSubmit', 0), prompt('user-first', 'request-one'),
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('Stop', { parent_request_set_id: 'request-one' });
    expect(userTexts((await collect()).records)).toContain('user-first');
    append([prompt('user-next', 'request-two'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('StopFailure', { parent_request_set_id: 'request-one' });
    const records = await settle();
    const turnId = records.find(row => row['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content === 'user-next')['gen_ai.turn.id'];
    const terminal = records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === turnId);
    expect(terminal['error.type']).toBeUndefined();
    expect(terminal['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it('keeps a StopFailure that names the Turn still awaiting its reply', async () => {
    const prompt = (uuid, requestSetId) => ({ type: 'user', uuid, requestSetId, sessionId: 'session',
      timestamp: new Date(base + Buffer.byteLength(uuid) * 10).toISOString(), message: { role: 'user', content: uuid } });
    write([progress('UserPromptSubmit', 0), prompt('user-crashed', 'request-one'),
      { type: 'last-prompt', sessionId: 'session' }, prompt('user-live', 'request-two'),
      progress('StopFailure', 20_000)]);
    wake('StopFailure', { parent_request_set_id: 'request-two' });
    const records = await settle();
    const turnId = records.find(row => row['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content === 'user-live')['gen_ai.turn.id'];
    const terminal = records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === turnId);
    expect(terminal['error.type']).toBe('qoder.turn_failed');
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['error']);
  });

  it('does not let a delayed Stop that names an earlier request close the Turn awaiting its reply', async () => {
    // A Stop for the previous request can land while a newer Turn is open and the transcript has
    // not grown. Its watermark covers the open range, but the request id says otherwise: closing
    // here truncates the Turn at the tool call and strands the tool result and the final reply.
    write([progress('UserPromptSubmit', 0), stampedPrompt('user-first', 'request-one', 10),
      stampedAnswer('answer-first', 100, 'first answer')]);
    wake('UserPromptSubmit', { request_set_id: 'request-one' });
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }, progress('UserPromptSubmit', 300),
      stampedPrompt('user-live', 'request-two', 310), stampedToolUse(400, 'tool-live'), progress('PreToolUse', 420)]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    expect(JSON.stringify((await collect()).records)).toContain('first answer');
    wake('Stop', { parent_request_set_id: 'request-one' });
    clock += 6000;
    expect((await collect()).records).toEqual([]);
    clock += 6000;
    expect((await collect()).records).toEqual([]);
    append([stampedToolResult(500, 'tool-live'), progress('PostToolUse', 520),
      stampedAnswer('answer-live', 600, 'live final answer'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('Stop', { parent_request_set_id: 'request-two' });
    const records = await settle();
    const turnId = turnIdFor(records, 'user-live');
    expect(turnId).toBeTruthy();
    expect(spansFor(records, 'tool.call', turnId)).toHaveLength(1);
    expect(spansFor(records, 'tool.result', turnId)).toHaveLength(1);
    expect(spansFor(records, 'llm.response', turnId)).toHaveLength(2);
    expect(JSON.stringify(records)).toContain('live final answer');
    const terminal = records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === turnId);
    expect(terminal['error.type']).toBeUndefined();
  });

  it('does not let a stale Stop truncate a Turn that keeps growing', async () => {
    // Same request-id rule when the transcript does grow: the covering watermark is not evidence
    // about this Turn, so the reply written after the tool result still has to be exported.
    write([progress('UserPromptSubmit', 0), stampedPrompt('user-first', 'request-one', 10),
      stampedAnswer('answer-first', 100, 'first answer'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('UserPromptSubmit', { request_set_id: 'request-one' });
    await collect();
    append([progress('UserPromptSubmit', 300), stampedPrompt('user-live', 'request-two', 310), stampedToolUse(400, 'tool-live')]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    await collect();
    // The transcript grows with the tool result while the older request's Stop lands.
    append([stampedToolResult(500, 'tool-live'), progress('PostToolUse', 520)]);
    wake('Stop', { parent_request_set_id: 'request-one' });
    const settled = await settle();
    append([stampedAnswer('answer-live', 600, 'live final answer'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('Stop', { parent_request_set_id: 'request-two' });
    const records = [...settled, ...await settle()];
    const turnId = turnIdFor(records, 'user-live');
    expect(turnId).toBeTruthy();
    expect(spansFor(records, 'tool.result', turnId)).toHaveLength(1);
    expect(spansFor(records, 'llm.response', turnId)).toHaveLength(2);
    expect(JSON.stringify(records)).toContain('live final answer');
  });

  it('still closes a Turn with a Stop that names its own request', async () => {
    write([progress('UserPromptSubmit', 0), stampedPrompt('user-live', 'request-two', 10), stampedToolUse(100, 'tool-live')]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    await collect();
    wake('Stop', { parent_request_set_id: 'request-two' });
    const records = await settle();
    const terminal = records.find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.turn.id']).toBe(turnIdFor(records, 'user-live'));
    expect(terminal['agent.transcript.terminal_source']).toBe('stable-terminal-eof');
  });

  it('still closes a Turn with a legacy Stop that carries no request id', async () => {
    // Older workers stamp neither the prompt row nor the Hook payload, and the watermark is the
    // only evidence there is. Rejecting on a missing id would leave those Turns open forever.
    write([progress('UserPromptSubmit', 0), turn(0)[1], turn(0, { tool: true, terminal: false })[2]]);
    wake('UserPromptSubmit');
    await collect();
    wake('Stop');
    const records = await settle();
    expect(records.find(row => row['gen_ai.turn.end'] === true)).toBeTruthy();
  });

  // Three open Turns of ~192 KiB against a cache that fits one of them: every idle poll would
  // have to rehydrate from disk again. A cycle that cannot use the rows must not ask for them.
  // `staleStopBeforePrompt` stamps the Stop while the file still holds only its control row, so the
  // watermark sits exactly on the boundary the prompt row later opens.
  const thrashingCollector = ({ staleStopBeforePrompt = false, failureSource = false } = {}) => {
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock,
      maxTurnBytes: 256 * 1024, cacheBytes: 256 * 1024 });
    const chunk = 'x'.repeat(96 * 1024);
    const line = row => JSON.stringify(row) + '\n';
    const marks = [];
    const files = [0, 1, 2].map(index => {
      const file = path.join(dataDir, `idle-${index}.jsonl`);
      const stub = { type: 'progress', timestamp: new Date(base + index * 1000).toISOString(),
        data: { hookEvent: 'UserPromptSubmit' } };
      const rows = [
      { type: 'user', uuid: 'user-' + index, requestSetId: 'request-' + index, sessionId: 'session-' + index,
        timestamp: new Date(base + index * 1000 + 10).toISOString(), message: { role: 'user', content: 'user-' + index } },
      { type: 'assistant', uuid: `partial-${index}-0`,
        sessionId: 'session-' + index, timestamp: new Date(base + index * 1000 + 100).toISOString(),
        message: { id: 'resp-' + index, role: 'assistant', model: 'synthetic-model',
          content: [{ type: 'text', text: chunk }], stop_reason: 'tool_use' } },
      { type: 'assistant', uuid: `partial-${index}-1`,
        sessionId: 'session-' + index, timestamp: new Date(base + index * 1000 + 101).toISOString(),
        message: { id: 'resp-' + index, role: 'assistant', model: 'synthetic-model',
          content: [{ type: 'text', text: chunk }], stop_reason: 'tool_use' } }];
      if (failureSource) {
        const old = { ...stampedPrompt('old', 'old', 10), sessionId: 'session-' + index };
        fs.writeFileSync(file, [stub, old, { type: 'last-prompt' }].map(line).join(''));
        expect(publishQoderWakeup({ session_id: 'session-' + index, transcript_path: file,
          hook_event_name: 'StopFailure', cwd: '/tmp/test', parent_request_set_id: 'old' }, { dataDir, agentId })).toBe(true);
        fs.appendFileSync(file, rows.map(line).join(''));
      } else if (staleStopBeforePrompt) {
        fs.writeFileSync(file, line(stub));
        expect(publishQoderWakeup({ session_id: 'session-' + index, transcript_path: file,
          hook_event_name: 'Stop', cwd: '/tmp/test', parent_request_set_id: `stale-${index}` }, { dataDir, agentId })).toBe(true);
        marks.push(fs.statSync(file).size);
        fs.appendFileSync(file, rows.map(line).join(''));
      } else {
        fs.writeFileSync(file, [stub, ...rows].map(line).join(''));
      }
      expect(publishQoderWakeup({ session_id: 'session-' + index, transcript_path: file,
        hook_event_name: 'UserPromptSubmit', cwd: '/tmp/test' }, { dataDir, agentId })).toBe(true);
      return { file, session: 'session-' + index };
    });
    return { files, marks };
  };

  it.each(['request_set_id', 'parent_request_set_id'])('rejects a stale parent-file SubagentStop with %s', async field => {
    // A SubagentStop with no agent_id lands in the parent source still stamped with the parent
    // request id, so it has to be weighed by the same rule — otherwise its watermark seals the open
    // Turn at the tool call exactly like a stale Stop would.
    write([progress('UserPromptSubmit', 0), stampedPrompt('user-first', 'request-one', 10),
      stampedAnswer('answer-first', 100, 'first answer')]);
    wake('UserPromptSubmit', { request_set_id: 'request-one' });
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }, progress('UserPromptSubmit', 300),
      stampedPrompt('user-live', 'request-two', 310), stampedToolUse(400, 'tool-live')]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    expect(JSON.stringify((await collect()).records)).toContain('first answer');
    wake('SubagentStop', { [field]: 'request-one' });
    // "Still in flight" is the assertion that matters here: an empty batch alone also passes when the
    // Turn was sealed and exported, so the open range itself has to stay unsealed.
    const openTurn = () => {
      const active = Object.values(state).filter(item => item.activeStart !== null);
      expect(active, 'the Turn was closed by the stale notice').toHaveLength(1);
      expect(active[0].terminal).toBe(false);
    };
    clock += 6000;
    await collect();
    openTurn();
    clock += 6000;
    expect((await collect()).records).toEqual([]);
    openTurn();
    append([stampedToolResult(500, 'tool-live'), progress('PostToolUse', 520),
      stampedAnswer('answer-live', 600, 'live final answer'), { type: 'last-prompt', sessionId: 'session' }]);
    // The SubagentStop that does name this Turn still seals it.
    wake('SubagentStop', { request_set_id: 'request-two' });
    const records = await settle();
    const turnId = turnIdFor(records, 'user-live');
    expect(turnId).toBeTruthy();
    expect(spansFor(records, 'tool.result', turnId)).toHaveLength(1);
    expect(spansFor(records, 'llm.response', turnId)).toHaveLength(2);
    expect(JSON.stringify(records)).toContain('live final answer');
  });

  it('reads nothing on idle polls once the turn cache cannot hold the open Turns', async () => {
    thrashingCollector();
    let quiet = 0;
    for (let i = 0; i < 12 && quiet < 3; i++) {
      clock += 1000;
      quiet = (await collect()).metrics.bytesRead === 0 ? quiet + 1 : 0;
    }
    expect(quiet, 'idle polls keep re-reading the cached Turns').toBeGreaterThanOrEqual(3);
    let idleRead = 0;
    for (let i = 0; i < 40; i++) {
      clock += 1000;
      idleRead += (await collect()).metrics.bytesRead;
    }
    expect(idleRead).toBe(0);
  });

  it('does not rehydrate for a Stop stamped on the boundary the Turn opens at', async () => {
    // The lower bound is strict on purpose: a Stop observed while the file held only its control row
    // carries the same watermark as the offset the prompt row opens at, so it cannot cover this Turn.
    // Relaxing the bound makes every idle poll pay for a re-read that can never seal anything.
    const { marks } = thrashingCollector({ staleStopBeforePrompt: true });
    for (let i = 0; i < 12; i++) { clock += 1000; await collect(); }
    const starts = Object.values(state).map(item => item.activeStart);
    expect(new Set(starts).size).toBe(1);
    expect(starts[0]).toBe(marks[0]);
    let idleRead = 0;
    for (let i = 0; i < 12; i++) {
      clock += 1000;
      idleRead += (await collect()).metrics.bytesRead;
    }
    expect(idleRead, 'idle polls rehydrated evicted Turns for a Stop that cannot weigh them').toBe(0);
  });

  it.each(['Stop', 'SubagentStop', 'StopFailure'])('skips stale %s before rehydrating evicted turns', async event => {
    const { files } = thrashingCollector({ failureSource: event === 'StopFailure' });
    for (let i = 0; i < 12; i++) { clock += 1000; await collect(); }
    await collector.acknowledge(state);
    if (event !== 'StopFailure') {
      for (const { file, session } of files) {
        expect(publishQoderWakeup({ session_id: session, transcript_path: file, hook_event_name: event,
          cwd: '/tmp/test', request_set_id: 'old' }, { dataDir, agentId })).toBe(true);
      }
    }
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, cacheBytes: 256 * 1024 });
    for (let i = 0; i < 12; i++) {
      clock += 1000;
      const batch = await collect();
      expect(batch.records).toEqual([]);
      expect(batch.metrics.bytesRead).toBe(0);
    }
    const { file, session } = files[2];
    expect(publishQoderWakeup({ session_id: session, transcript_path: file, hook_event_name: 'StopFailure',
      cwd: '/tmp/test', parent_request_set_id: 'request-2' }, { dataDir, agentId })).toBe(true);
    const records = await settle();
    expect(records.filter(row => row['error.type'] === 'qoder.turn_failed')).toHaveLength(1);
    expect(turnIdFor(records, 'user-2')).toBeTruthy();
  });

  it('recovers ownership once for an older active checkpoint without an assistant flag', async () => {
    const { file, session } = thrashingCollector().files[2];
    for (let i = 0; i < 12; i++) { clock += 1000; await collect(); }
    for (const cursor of Object.values(state)) {
      delete cursor.activeRequestSetId;
      delete cursor.hasAssistant;
    }
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, cacheBytes: 256 * 1024 });
    expect(publishQoderWakeup({ session_id: session, transcript_path: file, hook_event_name: 'Stop',
      cwd: '/tmp/test', request_set_id: 'old' }, { dataDir, agentId })).toBe(true);
    expect((await collect()).metrics.bytesRead).toBeGreaterThan(0);
    expect((await collect()).metrics.bytesRead).toBe(0);
    expect(publishQoderWakeup({ session_id: session, transcript_path: file, hook_event_name: 'Stop',
      cwd: '/tmp/test', request_set_id: 'request-2' }, { dataDir, agentId })).toBe(true);
    expect((await settle()).filter(row => row['gen_ai.turn.end'])).toHaveLength(1);
  });

  it('still reads an evicted Turn when a late StopFailure has to weigh it', async () => {
    const { file, session } = thrashingCollector().files[2];
    for (let i = 0; i < 12; i++) { clock += 1000; await collect(); }
    expect((await collect()).metrics.bytesRead).toBe(0);
    expect(publishQoderWakeup({ session_id: session, transcript_path: file, hook_event_name: 'StopFailure',
      cwd: '/tmp/test', parent_request_set_id: 'request-2' }, { dataDir, agentId })).toBe(true);
    const records = await settle();
    const terminal = records.find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['error.type']).toBe('qoder.turn_failed');
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['error']);
  });

  it('cancels only the Turn an aborted QueryEnd names', async () => {
    // QueryEnd is the one end event stamped with request_set_id, so it can name the Turn it
    // interrupted. A reply-less Turn that opens afterwards must not inherit that marker.
    const prompt = (index, requestSetId) => ({ type: 'user', uuid: 'user-' + index, requestSetId, sessionId: 'session',
      timestamp: new Date(base + index * 1_000).toISOString(), message: { role: 'user', content: 'prompt-' + index } });
    const terminalFor = (records, text) => {
      const turnId = records.find(row => row['gen_ai.input.messages_delta']?.[0]?.parts?.[0]?.content === text)?.['gen_ai.turn.id'];
      return records.find(row => row['gen_ai.turn.end'] === true && row['gen_ai.turn.id'] === turnId);
    };
    write([progress('UserPromptSubmit', 0), prompt(0, 'request-one'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('QueryEnd', { request_set_id: 'request-one', reason: 'abort' });
    expect(terminalFor(await settle(), 'prompt-0')['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    append([prompt(1, 'request-two'), { type: 'last-prompt', sessionId: 'session' }]);
    wake('QueryEnd', { request_set_id: 'request-one', reason: 'abort' });
    expect(terminalFor(await settle(), 'prompt-1')['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it('cancels an interrupted Turn whose partial answer never completed', async () => {
    // Live qodercli stops generation by appending a `<synthetic>` row after the partial
    // answer, so output on its own does not prove the Turn finished.
    const prompt = { type: 'user', uuid: 'user-cut', requestSetId: 'request-cut', sessionId: 'session',
      timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt-cut' } };
    const partial = { type: 'assistant', uuid: 'partial-cut', timestamp: new Date(base + 200).toISOString(),
      message: { id: 'response-cut', role: 'assistant', model: 'synthetic-model',
        content: [{ type: 'text', text: 'half an answer' }] } };
    const stopped = { type: 'assistant', uuid: 'synthetic-cut', timestamp: new Date(base + 300).toISOString(),
      message: { id: 'interrupted-cut', role: 'assistant', model: '<synthetic>',
        content: [{ type: 'text', text: 'Model response interrupted. Completed output is preserved.' }] } };
    write([progress('UserPromptSubmit', 0), prompt, partial, stopped,
      { type: 'last-prompt', sessionId: 'session' },
      { type: 'runtime-config', sessionId: 'session', timestamp: new Date(base + 400).toISOString() }]);
    wake('QueryEnd', { request_set_id: 'request-cut', reason: 'abort' });
    const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    expect(terminal['error.type']).toBeUndefined();
  });

  it('does not spell a QueryEnd that ended the request normally as cancelled', async () => {
    const prompt = { type: 'user', uuid: 'user-quiet', requestSetId: 'request-quiet', sessionId: 'session',
      timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt-quiet' } };
    write([progress('UserPromptSubmit', 0), prompt, { type: 'last-prompt', sessionId: 'session' }]);
    wake('QueryEnd', { request_set_id: 'request-quiet', reason: 'end_turn' });
    const records = await settle();
    const terminal = records.find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['gen_ai.response.finish_reasons']).toBeUndefined();
    expect(terminal['error.type']).toBeUndefined();
  });

  it('seals a native final answer at the end of the file without a terminal notice', async () => {
    const [, user, answer] = turn(0, { terminal: false });
    write([progress('UserPromptSubmit', 0), user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ ...answer, message: { ...answer.message, stop_reason: 'end_turn' } },
      { type: 'last-prompt', sessionId: 'session' }]);
    const terminal = (await collect()).records.find(row => row['gen_ai.turn.end'] === true);
    expect(terminal).toBeDefined();
    expect(terminal['error.type']).toBeUndefined();
    expect(terminal['gen_ai.response.finish_reasons']).not.toEqual(['cancelled']);
  });

  it.each([
    ['stop_sequence', ['end_turn']],
    ['max_tokens', ['max_tokens']],
    // The record path forces `end_turn` on the last boundary, so a native spelling the
    // producer might normalize to stays out of `cancelled` here as well. The set membership
    // is what keeps it out of the witness branch, and the raw value stays auditable.
    ['refusal', ['end_turn']],
    ['stop', ['end_turn']],
    ['cancelled', ['end_turn']],
    ['error', ['end_turn']],
  ])(
    'keeps a Turn that closed on %s out of cancelled when only the session ends', async (reason, expected) => {
      // The Hook processor commits a Turn on any terminal stop_reason and on real transcripts
      // stop_sequence is sometimes the turn's only terminal row, so the cancelled judge has to
      // read that same set rather than end_turn alone.
      const [, user, answer] = turn(0, { terminal: false });
      write([progress('UserPromptSubmit', 0), user,
        { ...answer, message: { ...answer.message, stop_reason: reason } },
        { type: 'last-prompt', sessionId: 'session' }]);
      wake('SessionEnd', { reason: 'abort' });
      const terminal = (await settle()).find(row => row['gen_ai.turn.end'] === true);
      expect(terminal['gen_ai.response.finish_reasons']).toEqual(expected);
      expect(terminal['agent.stop_reason']).toBe(reason);
      expect(terminal['error.type']).toBeUndefined();
    });

  it('exports a crashed Turn whose first observation is the prompt-time notice', async () => {
    // A stale settings.json from an earlier build can still register UserPromptSubmit. Anchoring
    // on that notice must not park the in-flight Turn: its StopFailure is the only ending it
    // will ever receive, and the transcript never writes a closure row for it.
    const warnings = watchWarnings();
    const prompt = (index, requestSetId, ms) => ({ type: 'user', uuid: 'user-' + index, requestSetId,
      sessionId: 'session', timestamp: new Date(base + ms).toISOString(), message: { role: 'user', content: 'prompt-' + index } });
    const answer = { type: 'assistant', uuid: 'answer-0', timestamp: new Date(base + 300).toISOString(),
      message: { id: 'response-0', role: 'assistant', model: 'synthetic-model',
        content: [{ type: 'text', text: 'answer 0' }], stop_reason: 'end_turn' } };
    write([progress('UserPromptSubmit', 0), prompt(0, 'request-one', 10), answer,
      { type: 'last-prompt', sessionId: 'session' }, progress('UserPromptSubmit', 10_000), prompt(1, 'request-two', 10_010)]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    expect((await collect()).records).toEqual([]);
    wake('StopFailure', { parent_request_set_id: 'request-two' });
    const records = await settle();
    const failed = records.filter(row => row['error.type'] === 'qoder.turn_failed');
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed[0]['gen_ai.input.messages_delta'])).toContain('prompt-1');
    expect(failed[0]['gen_ai.turn.end']).toBe(true);
    expect(failed[0]['gen_ai.response.finish_reasons']).toEqual(['error']);
    // A terminal notice naming the same request proves the closed prefix already ended, so
    // bootstrap never waits on an ownership proof the App database cannot supply.
    expect(warnings).not.toContain('initial-prompt-owner-unavailable');
  });

  it.each(['previous', undefined])('does not replay a closed prompt (%s) when submit precedes the new write', async oldId => {
    write([stampedPrompt('old-private-text', oldId, 10), stampedAnswer('old', 100, 'old-private-reply'),
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('UserPromptSubmit', { request_set_id: 'current' });
    append([stampedPrompt('new-text', 'current', 310), stampedAnswer('new', 400, 'new-reply'),
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('Stop', { parent_request_set_id: 'current' });
    const records = await settle();
    expect(JSON.stringify(records)).not.toContain('old-private');
    expect(spansFor(records, 'llm.response', turnIdFor(records, 'new-text'))).toHaveLength(1);
    expect(records.filter(row => row['gen_ai.turn.end'])).toHaveLength(1);
    expect(await settle()).toEqual([]);
  });

  it.each(['StopFailure', 'end_turn'])('skips history ending in %s without a last-prompt row', async end => {
    write([stampedPrompt('old-private-text', 'previous', 10),
      end === 'StopFailure' ? progress('StopFailure', 100) : stampedAnswer('old', 100, 'old-private-reply')]);
    wake('UserPromptSubmit', { request_set_id: 'current' });
    append([stampedPrompt('new-text', 'current', 310), { type: 'last-prompt', sessionId: 'session' }]);
    wake('StopFailure', { parent_request_set_id: 'current' });
    const records = await settle();
    expect(JSON.stringify(records)).not.toContain('old-private');
    expect(turnIdFor(records, 'new-text')).toBeTruthy();
    expect(records.filter(row => row['error.type'] === 'qoder.turn_failed')).toHaveLength(1);
    expect(await settle()).toEqual([]);
  });

  it('keeps the closed boundary across reverse scan windows and restart', async () => {
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock, scanBytes: 64 * 1024 });
    write([stampedPrompt('old-private-text', 'previous', 10), stampedAnswer('old', 100, 'x'.repeat(70 * 1024)),
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('UserPromptSubmit', { request_set_id: 'current' });
    append([stampedPrompt('new-text', 'current', 310), stampedAnswer('new', 400, 'new-reply'),
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('Stop', { parent_request_set_id: 'current' });
    expect((await collect()).records).toEqual([]);
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    const records = [];
    for (let i = 0; i < 5; i++) records.push(...await settle());
    expect(JSON.stringify(records)).not.toContain('old-private');
    expect(records.filter(row => row['gen_ai.turn.end'])).toHaveLength(1);
    expect(turnIdFor(records, 'new-text')).toBeTruthy();
  });

  it('anchors a closed prefix whose prompt-time notice already has its terminal witness', async () => {
    // Same shape, but the ending was observed before bootstrap ever ran (restart replays both
    // notices). Parking here would strand a Turn whose only ownership proof is the notice pair.
    const warnings = watchWarnings();
    const prompt = { type: 'user', uuid: 'user-witnessed', requestSetId: 'request-witnessed', sessionId: 'session',
      timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt-witnessed' } };
    write([progress('UserPromptSubmit', 0), prompt, { type: 'last-prompt', sessionId: 'session' }]);
    wake('UserPromptSubmit', { request_set_id: 'request-witnessed' });
    wake('StopFailure', { parent_request_set_id: 'request-witnessed' });
    const records = await settle();
    expect(JSON.stringify(records)).toContain('prompt-witnessed');
    expect(records.filter(row => row['error.type'] === 'qoder.turn_failed')).toHaveLength(1);
    expect(warnings).not.toContain('initial-prompt-owner-unavailable');
    expect(Object.values(state)[0].unresolvedPrompt).toBeUndefined();
  });

  it('parks a closed prefix whose prompt-time notice has no terminal witness', async () => {
    // Without a notice naming the ending, the same prefix could be unreadable history from an
    // earlier session, and guessing would attribute it to the wrong Turn. The park is loud.
    const warnings = watchWarnings();
    const prompt = { type: 'user', uuid: 'user-parked', requestSetId: 'request-parked', sessionId: 'session',
      timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt-parked' } };
    write([progress('UserPromptSubmit', 0), prompt,
      { type: 'last-prompt', sessionId: 'session' }]);
    wake('UserPromptSubmit', { request_set_id: 'request-parked' });
    expect(await settle()).toEqual([]);
    expect(warnings).toContain('initial-prompt-owner-unavailable');
    // The park is recorded, not silently forgotten: nothing is committed and the pending prompt
    // keeps its watermark so a later terminal notice can release the same prefix.
    const parked = Object.values(state)[0];
    expect(parked.unresolvedPrompt).toEqual({ through: parked.offset });
    expect(parked.committedOffset).toBe(0);
  });

  it.each([true, false])('rejects a conflicting SessionEnd at the seal or after metadata (tail=%s)', async tail => {
    write([stampedPrompt('live', 'request-two', 10), { type: 'last-prompt' },
      ...(tail ? [{ type: 'runtime-config' }] : [])]);
    wake('SessionEnd', { request_set_id: 'request-one' });
    const ends = (await settle()).filter(row => row['gen_ai.turn.end']);
    expect(ends).toHaveLength(1);
    expect(ends[0]['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it.each([true, false])('keeps an unproven seal open across a control tail and restart (native=%s)', async native => {
    write([stampedPrompt('live', 'request-two', 10)]);
    wake('UserPromptSubmit', { request_set_id: 'request-two' });
    await collect();
    append([{ type: 'last-prompt' }, { type: 'runtime-config' }, { type: 'active-leaf' }]);
    expect((await collect()).records).toEqual([]);
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    clock += 100;
    if (native) append([progress('StopFailure', 600)]);
    else wake('StopFailure', { parent_request_set_id: 'request-two' });
    const ends = (await settle()).filter(row => row['gen_ai.turn.end']);
    expect(ends).toHaveLength(1);
    expect(ends[0]['error.type']).toBe('qoder.turn_failed');
    expect(ends[0]['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(await settle()).toEqual([]);
  });

  it('waits out an unproven closure instead of exporting a guessed outcome', async () => {
    // last-prompt is written before the terminal Hook fires, so a closure sitting at the end
    // of the file for a Turn with no answer proves the request stopped but not how.
    const [, user] = turn(0);
    write([progress('UserPromptSubmit', 0), user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }]);
    for (let cycle = 0; cycle < 2; cycle++) {
      clock += 100;
      expect((await collect()).records).toEqual([]);
    }
    clock += 6000;
    const terminal = (await collect()).records.find(row => row['gen_ai.turn.end'] === true);
    expect(terminal['agent.transcript.terminal_source']).toBe('last-prompt');
    expect(terminal['error.type']).toBeUndefined();
    expect(terminal['gen_ai.response.finish_reasons']).toBeUndefined();
  });

  it('keeps a failure row written after the closure when the Turn is replayed without notices', async () => {
    const [, user] = turn(0);
    write([progress('UserPromptSubmit', 0), user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }, progress('StopFailure', 600)]);
    wake('StopFailure');
    const live = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(live['error.type']).toBe('qoder.turn_failed');
    // Notices are reclaimed once acknowledged, so a replay from a reset cursor only has the
    // native rows left — the failure must not silently turn back into a clean Turn.
    const root = qoderWakeupRoot(dataDir, agentId);
    for (const key of fs.readdirSync(root)) {
      const directory = path.join(root, key, 'events');
      for (const name of fs.readdirSync(directory).filter(file => file.includes('-StopFailure-'))) {
        fs.rmSync(path.join(directory, name));
      }
    }
    state = {};
    const replay = (await settle()).find(row => row['gen_ai.turn.end'] === true);
    expect(replay['error.type']).toBe('qoder.turn_failed');
    expect(replay['gen_ai.response.finish_reasons']).toEqual(['error']);
  });

  it('keeps a failure written after a closure when the next Turn is already complete', async () => {
    // The seal consumes the contiguous control rows after the closure and stops at the row that
    // opens the next Turn, so the next Turn being present in the same scan cannot hide the failure.
    const [prompt, user] = turn(0);
    write([prompt, user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }, progress('StopFailure', 600), ...turn(1)]);
    const records = await settle();
    const ends = records.filter(row => row['gen_ai.turn.end'] === true);
    // r2 is the file's last Turn, so nothing after it can name its ending and the stable-EOF seal
    // is the anchor; once a later prompt follows the same row would be reported as next-prompt.
    expect(ends.map(row => row['agent.transcript.terminal_source'])).toEqual(['last-prompt', 'stable-terminal-eof']);
    expect(ends[0]['error.type']).toBe('qoder.turn_failed');
    expect(ends[0]['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(ends[1]['error.type']).toBeUndefined();
    expect(userTexts(records)).toEqual(['prompt 0', 'prompt 1']);
  });

  it('does not fold a failure that follows the next Turn back into the closed Turn', async () => {
    // Symmetric to the above: the closure is settled by the next Turn's prompt, so a failure row
    // written after it describes that newer Turn and must not be adopted by the older one.
    const [prompt, user] = turn(0);
    write([prompt, user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    append([{ type: 'last-prompt', sessionId: 'session' }, ...turn(1), progress('StopFailure', 9_000)]);
    const ends = (await settle()).filter(row => row['gen_ai.turn.end'] === true);
    expect(ends[0]['agent.transcript.terminal_source']).toBe('last-prompt');
    expect(ends[0]['error.type']).toBeUndefined();
    expect(ends[0]['gen_ai.response.finish_reasons']).toBeUndefined();
    // The trailing failure belongs to the Turn it trails. Its Turn-level label says error while the
    // answer row keeps the native end_turn, so the two fields are read as a pair, not as a conflict.
    expect(ends[1]['error.type']).toBe('qoder.turn_failed');
    expect(ends[1]['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(ends[1]['agent.stop_reason']).toBe('end_turn');
  });

  it('retains a pending seal when the scan budget stops before the next Turn', async () => {
    // A control tail longer than one cycle's budget cannot be reached by the scan that saw the
    // closure. Committing the seal there would strand the failure row past the cursor, so it waits.
    collector = new QoderTranscriptCollector({ dataDir, agentId, scanBytes: 64 * 1024, now: () => clock });
    const [prompt, user] = turn(0);
    write([prompt, user]);
    wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);
    const control = bytes => ({ type: 'runtime-config', sessionId: 'session',
      timestamp: new Date(base + 200).toISOString(), blob: 'y'.repeat(bytes) });
    append([{ type: 'last-prompt', sessionId: 'session' }, control(60_000), control(60_000),
      progress('StopFailure', 600), ...turn(1)]);
    expect((await collect()).records.filter(row => row['gen_ai.turn.end'] === true)).toEqual([]);
    expect(Object.values(state)[0].pendingSeal).toBeDefined();
    const ends = (await settle()).filter(row => row['gen_ai.turn.end'] === true);
    expect(ends.length).toBeGreaterThan(0);
    expect(ends[0]['error.type']).toBe('qoder.turn_failed');
    expect(ends[0]['gen_ai.response.finish_reasons']).toEqual(['error']);
    expect(JSON.stringify(ends[0]['gen_ai.input.messages_delta'])).toContain('prompt 0');
    expect(Object.values(state)[0].pendingSeal).toBeUndefined();
  });
});

it('bounds scan work across cycles and does not retain all historical bodies', async () => {
  const rows = Array.from({ length: 400 }, (_, index) => turn(index)).flat();
  write(rows); wake();
  collector = new QoderTranscriptCollector({ dataDir, agentId, scanBytes: 64 * 1024, now: () => clock });
  const result = [];
  for (let cycle = 0; cycle < 8 && result.length === 0; cycle++) {
    result.push(...(await collect()).records);
    clock += 6000;
  }
  expect(userTexts(result)).toEqual(['prompt 399']);
  expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(4096);
});

it('discovers more than 1024 historical sources without permanent admission starvation', async () => {
  for (let index = 0; index < 1030; index++) {
    const file = path.join(dataDir, `source-${index}.jsonl`);
    fs.writeFileSync(file, [...turn(index), { type: 'last-prompt' }].map(JSON.stringify).join('\n') + '\n');
    expect(publishQoderWakeup({ session_id: `session-${index}`, transcript_path: file, hook_event_name: 'Stop' }, { dataDir, agentId })).toBe(true);
  }
  const records = [];
  for (let cycle = 0; cycle < 40; cycle++) records.push(...(await collect()).records);
  expect(new Set(userTexts(records)).size).toBe(1030);
  expect(userTexts(records)).toHaveLength(1030);
  expect(collector.metadataBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
});

it('quarantines an oversized record and continues without replaying healthy turns', async () => {
  const warnings = [];
  const options = { dataDir, agentId, maxTurnBytes: 64 * 1024, warn: (...args) => warnings.push(args), now: () => clock };
  collector = new QoderTranscriptCollector(options);
  const oversized = turn(0); oversized[2].message.content = 'x'.repeat(70 * 1024);
  write(oversized.slice(0, 1)); wake('UserPromptSubmit'); await collect();
  append([...oversized.slice(1), { type: 'last-prompt' }]); wake();
  const original = fs.readFileSync(transcript);
  const healthy = path.join(dataDir, 'healthy.jsonl');
  fs.writeFileSync(healthy, [...turn(1), { type: 'last-prompt' }].map(JSON.stringify).join('\n') + '\n');
  publishQoderWakeup({ session_id: 'healthy', transcript_path: healthy, hook_event_name: 'Stop' }, { dataDir, agentId });
  const records = await settle();
  expect(userTexts(records).sort()).toEqual(['prompt 0', 'prompt 1']);
  const incomplete = records.filter(record => record['agent.transcript_incomplete']);
  expect(userTexts(incomplete)).toEqual(['prompt 0']);
  expect(incomplete.some(record => record['event.name'] === 'llm.response')).toBe(false);
  expect(warnings.some(([, fields]) => fields.reason.includes('byte-limit'))).toBe(true);
  expect(collector.cacheSize).toBeLessThanOrEqual(collector.cacheLimit);
  const badKey = crypto.createHash('sha256').update(JSON.stringify(['session', fs.realpathSync(transcript)])).digest('hex');
  expect(state[badKey].committedOffset).toBe(original.length);
  expect(state[badKey].quarantines).toHaveLength(1);
  expect(fs.readFileSync(transcript)).toEqual(original);
  append([...turn(2), { type: 'last-prompt' }]); wake();
  const later = await settle();
  expect(userTexts(later)).toEqual(['prompt 2']);
  expect(later.some(record => record['agent.transcript_incomplete'])).toBe(false);
  collector.stop(); collector = new QoderTranscriptCollector(options);
  expect((await settle())).toEqual([]);
});

it('retains unread context on a metadata failure and resumes after it is repaired', async () => {
  write([...turn(0), { type: 'last-prompt' }]); wake();
  const source = fs.readdirSync(qoderWakeupRoot(dataDir, agentId))[0];
  const directory = path.join(qoderWakeupRoot(dataDir, agentId), source, 'events');
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, '{');
  expect((await collect()).records).toEqual([]); expect(state).toEqual({});
  fs.writeFileSync(file, original);
  expect(userTexts((await collect()).records)).toEqual(['prompt 0']);
  expect(collector.cache.size).toBe(0); // Completed sources retain no body-cache entries.
});
