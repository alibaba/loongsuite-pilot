import { InputRuntimeAccumulator } from '../../../src/inputs/base/input-runtime-metrics.ts';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { QoderTranscriptCollector } from '../../../assets/hooks/qoder/transcript-collector.mjs';
import { publishQoderWakeup, qoderWakeupRoot } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

let dataDir;
let transcript;
let clock;
let state;
let collector;
let agentId;
const base = Date.UTC(2026, 9, 31);
const progress = (name, ms) => ({ type: 'progress', timestamp: new Date(base + ms).toISOString(), data: { hookEvent: name } });
const runtimeContext = (contextWindow, generation) => ({
  type: 'runtime-config', generation, model: 'synthetic-model', timestamp: base - generation * 100,
  ...(contextWindow === undefined ? {} : { contextWindow }),
});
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

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-native-collector-'));
  transcript = path.join(dataDir, 'transcript.jsonl');
  clock = Date.now(); state = {}; agentId = 'qoder-cn';
  collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
});
afterEach(() => { collector.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe.each(['qoder', 'qoder-cn'])('native %s transcript collection', id => {
  beforeEach(() => { agentId = id; collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock }); });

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

  it('collects a compact boundary once through the installed transcript source', async () => {
    const rows = turn(0);
    rows.splice(2, 0, { type: 'system', subtype: 'compact_boundary', uuid: 'compression-source-id',
      timestamp: new Date(base + 50).toISOString(), compactMetadata: { preTokens: 10000, postTokens: 2500, durationMs: 1500 } });
    write(rows); wake();
    const records = await settle();
    const compression = records.filter(r => r['event.name'] === 'gen_ai.context.compress');
    expect(compression).toHaveLength(1);
    expect(compression[0]['gen_ai.context.compress.duration']).toBe(1.5);
    expect(compression[0]['gen_ai.context.compression_ratio']).toBe(0.25);
    const ordinary = records.filter(r => r['event.name'] !== 'gen_ai.context.compress');
    ordinary.forEach((record, index) => {
      const expected = crypto.createHash('sha256').update(JSON.stringify([
        record['gen_ai.turn.id'], index, record['event.name'], record['gen_ai.tool.call.id'],
      ])).digest('hex');
      expect(record['event.id']).toBe(expected);
    });
    expect((await collect()).records).toEqual([]);
  });

  it.each([false, true])('keeps the compaction summary in its live turn without leaking it as a prompt (legacy checkpoint=%s)', async legacy => {
    const rows = turn(0, { tool: true });
    rows[2].message.usage = { request_id: 'shared', input_tokens: 10000, output_tokens: 3000,
      context_usage_ratio: 10000 / 64000 };
    rows[6].message.usage = { request_id: 'shared', input_tokens: 4000, context_usage_ratio: 0.4 };
    rows[1].entrypoint = 'cli';
    write([runtimeContext(64000, 1), ...rows.slice(0, 2)]); wake('UserPromptSubmit');
    expect((await collect()).records).toEqual([]);

    const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'boundary-0',
      // Also exercise a clock tie: the source installs the compaction after
      // the first assistant row even if their timestamps match.
      timestamp: legacy ? rows[2].timestamp : new Date(base + 250).toISOString(),
      compactMetadata: { preTokens: 10000, postTokens: 2500, durationMs: 30 } };
    const summary = { type: 'user', uuid: 'summary-0', entrypoint: 'cli', isCompactSummary: true,
      timestamp: new Date(base + 250).toISOString(), message: { role: 'user', content: 'synthetic compaction summary' } };
    append([...rows.slice(2, 6), boundary, summary, runtimeContext(128000, 2)]);
    const prefix = (await collect()).records;
    collector.stop();
    state = JSON.parse(JSON.stringify(state));
    if (legacy) {
      const checkpoint = Object.values(state)[0];
      delete checkpoint.runtimeContextWindow;
      delete checkpoint.activeRuntimeContextWindow;
    }
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    append([...rows.slice(6), { type: 'last-prompt' }]); wake();
    const records = [...prefix, ...await settle()];
    expect(userTexts(records)).toEqual(['prompt 0']);
    const operation = records.find(r => r['event.name'] === 'gen_ai.context.compress');
    expect(operation['gen_ai.context.summary']).toBe('synthetic compaction summary');
    expect(JSON.stringify(records.filter(r => r !== operation))).not.toContain('synthetic compaction summary');
    expect(new Set(records.map(row => row['gen_ai.turn.id'])).size).toBe(1);
    expect(new Set(records.map(row => row.trace_id)).size).toBe(1);
    expect(records.filter(row => row['event.name'] === 'gen_ai.context.compress')).toHaveLength(1);
    const requests = records.filter(row => row['event.name'] === 'llm.request');
    expect(requests.map(row => row['gen_ai.conversation.compacted'])).toEqual([undefined, true]);
    expect(requests.map(row => row['gen_ai.context.window_size'])).toEqual([64000, 128000]);
    const responses = records.filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => row['gen_ai.context.window_size'])).toEqual([64000, 128000]);
    for (const row of [...requests, ...responses]) {
      expect(row).not.toHaveProperty('gen_ai.context.tokens_used');
      expect(row).not.toHaveProperty('gen_ai.context.window_utilization');
      expect(row).not.toHaveProperty('gen_ai.context.window_usage_pct');
    }
    expect(BigInt(requests[1].time_unix_nano)).toBeGreaterThan(BigInt(Date.parse(boundary.timestamp)) * 1_000_000n);
    expect(records.filter(row => row['event.name'] === 'tool.call')).toHaveLength(1);
    expect(records.filter(row => row['event.name'] === 'tool.result')).toHaveLength(1);
  });

  it('does not bootstrap a user turn from a standalone compaction summary', async () => {
    write([
      { type: 'system', subtype: 'compact_boundary', uuid: 'standalone-boundary', timestamp: new Date(base + 10).toISOString() },
      { type: 'user', isCompactSummary: true, uuid: 'standalone-summary', entrypoint: 'cli',
        timestamp: new Date(base + 20).toISOString(), message: { role: 'user', content: 'synthetic standalone summary' } },
      { type: 'last-prompt' },
    ]); wake();
    const records = await settle();
    expect(records.map(row => row['event.name'])).toEqual(['gen_ai.context.compress']);
    expect(records[0]['gen_ai.context.compress.standalone']).toBe(true);
    expect(records[0]['gen_ai.context.summary']).toBe('synthetic standalone summary');
    append([...turn(1), { type: 'last-prompt' }]); wake();
    expect(userTexts(await settle())).toEqual(['prompt 1']);
  });

  it('takes the context window from the preceding native configuration, including bootstrap and restart', async () => {
    const rows = turn(0, { tool: true });
    rows[1].entrypoint = 'cli';
    // The first Stop anchors this turn after the first runtime-config. Later
    // generations deliberately have older clocks; file order owns the join.
    write([runtimeContext(64000, 1), ...rows.slice(0, 6), runtimeContext(128000, 2), ...rows.slice(6),
      { type: 'last-prompt' }, runtimeContext(256000, 3)]);
    wake();
    const windows = records => records.filter(row => row['event.name'] === 'llm.request')
      .map(row => row['gen_ai.context.window_size']);
    expect(windows(await settle())).toEqual([64000, 128000]);

    collector.stop();
    state = JSON.parse(JSON.stringify(state));
    collector = new QoderTranscriptCollector({ dataDir, agentId, now: () => clock });
    append([...turn(1), { type: 'last-prompt' }]); wake();
    expect(windows(await settle())).toEqual([256000]);
  });

  it.each([undefined, null, 0, -1, 1.5, '128000'])('does not carry an old window across an unknown configuration (%s)', async invalid => {
    const rows = turn(0, { tool: true });
    write([runtimeContext(64000, 1), ...rows.slice(0, 6), runtimeContext(invalid, 2), ...rows.slice(6),
      { type: 'last-prompt' }]); wake();
    const requests = (await settle()).filter(row => row['event.name'] === 'llm.request');
    expect(requests.map(row => row['gen_ai.context.window_size'])).toEqual([64000, undefined]);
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
