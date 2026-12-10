import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { QoderTranscriptCollector } from '../../../assets/hooks/qoder/transcript-collector.mjs';
import { publishQoderWakeup } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

const base = Date.UTC(2026, 9, 31);
const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const upstreamSpanId = '00f067aa0ba902b7';
const traceparent = `00-${upstreamTraceId}-${upstreamSpanId}-01`;

let dataDir;
let transcript;
let collector;
let state;
let clock;
let previousEnv;

const progress = (name, ms) => ({ type: 'progress', timestamp: new Date(base + ms).toISOString(), data: { hookEvent: name } });
const turnRows = () => [
  progress('UserPromptSubmit', 0),
  { type: 'user', uuid: 'user-0', timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt 0' } },
  { type: 'assistant', uuid: 'answer-0', timestamp: new Date(base + 300).toISOString(), message: {
    id: 'response-0', role: 'assistant', model: 'synthetic-model',
    content: [{ type: 'text', text: 'answer 0' }], stop_reason: 'end_turn' } },
  progress('Stop', 400),
];

const dispatchRows = () => [
  progress('UserPromptSubmit', 0),
  { type: 'user', uuid: 'user-0', timestamp: new Date(base + 10).toISOString(), message: { role: 'user', content: 'prompt 0' } },
  { type: 'assistant', uuid: 'answer-0', timestamp: new Date(base + 300).toISOString(), entrypoint: 'cli', message: {
    id: 'response-0', role: 'assistant', model: 'synthetic-model',
    content: [{ type: 'tool_use', id: 'toolu-agent-0', name: 'Agent',
      input: { prompt: 'list files', subagent_type: 'synthetic-reader' } }], stop_reason: 'tool_use' } },
  progress('Stop', 400),
];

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

async function turnRecordWithAmbientTraceparent() {
  fs.writeFileSync(transcript, turnRows().map(row => JSON.stringify(row)).join('\n') + '\n');
  expect(publishQoderWakeup({ session_id: 'session', transcript_path: transcript, hook_event_name: 'Stop', cwd: '/tmp/test' },
    { dataDir, agentId: 'qoder-cn' })).toBe(true);
  const records = await settle();
  return records.find(row => row['event.name'] === 'other');
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-upstream-link-'));
  transcript = path.join(dataDir, 'transcript.jsonl');
  clock = Date.now();
  state = {};
  collector = new QoderTranscriptCollector({ dataDir, agentId: 'qoder-cn', now: () => clock });
  previousEnv = { config: process.env.AGENT_DATA_COLLECTION_CONFIG, link: process.env.LOONGSUITE_PILOT_UPSTREAM_LINK,
    traceparent: process.env.TRACEPARENT };
  // AGENT_DATA_COLLECTION_CONFIG outranks dataDir, so a developer's own file would
  // otherwise decide these cases instead of the fixture below.
  delete process.env.AGENT_DATA_COLLECTION_CONFIG;
  delete process.env.LOONGSUITE_PILOT_UPSTREAM_LINK;
  process.env.TRACEPARENT = traceparent;
});

afterEach(() => {
  collector.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const [key, value] of [['AGENT_DATA_COLLECTION_CONFIG', previousEnv.config],
    ['LOONGSUITE_PILOT_UPSTREAM_LINK', previousEnv.link], ['TRACEPARENT', previousEnv.traceparent]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

describe('qoder turn caller context', () => {
  it('leaves the turn independent when upstream linking is disabled', async () => {
    const turn = await turnRecordWithAmbientTraceparent();
    expect(turn.trace_id).not.toBe(upstreamTraceId);
    expect(turn.parent_span_id).toBeUndefined();
  });

  it('adopts the ambient traceparent when upstream linking is enabled', async () => {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ upstreamLink: { enabled: true } }));
    const turn = await turnRecordWithAmbientTraceparent();
    expect(turn.trace_id).toBe(upstreamTraceId);
    expect(turn.parent_span_id).toBe(upstreamSpanId);
  });

  it('honours the LOONGSUITE_PILOT_UPSTREAM_LINK override', async () => {
    process.env.LOONGSUITE_PILOT_UPSTREAM_LINK = '1';
    const turn = await turnRecordWithAmbientTraceparent();
    expect(turn.trace_id).toBe(upstreamTraceId);
    expect(turn.parent_span_id).toBe(upstreamSpanId);
  });

  it('keeps an adapter-stamped turn ahead of the ambient traceparent', async () => {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ upstreamLink: { enabled: true } }));
    const adapterTraceId = 'c'.repeat(32);
    const adapterSpanId = '3'.repeat(16);
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId: 'qoder-cn', now: () => clock,
      resolveTraceContext: entries => { for (const entry of entries) {
        entry.trace_id = adapterTraceId; entry.parent_span_id = adapterSpanId; } } });
    state = {};
    const turn = await turnRecordWithAmbientTraceparent();
    expect(turn.trace_id).toBe(adapterTraceId);
    expect(turn.parent_span_id).toBe(adapterSpanId);
  });
});

describe('qoder dispatching turn caller context', () => {
  const useCliCollector = () => {
    collector.stop();
    collector = new QoderTranscriptCollector({ dataDir, agentId: 'qoder', now: () => clock });
    state = {};
  };
  const wake = event => publishQoderWakeup({ session_id: 'session', transcript_path: transcript,
    hook_event_name: event, cwd: '/tmp/test' }, { dataDir, agentId: 'qoder' });

  it('adopts the ambient traceparent when a UserPromptSubmit wakeup precedes the dispatch', async () => {
    useCliCollector();
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ upstreamLink: { enabled: true } }));
    const rows = dispatchRows();
    fs.writeFileSync(transcript, rows.slice(0, 2).map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(wake('UserPromptSubmit')).toBe(true);
    fs.appendFileSync(transcript, rows.slice(2).map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(wake('Stop')).toBe(true);
    const records = await settle();
    const turn = records.find(row => row['event.name'] === 'other');
    expect(turn.trace_id).toBe(upstreamTraceId);
    expect(turn.parent_span_id).toBe(upstreamSpanId);
  });

  it('keeps a dispatching turn local when only Stop observed the caller context', async () => {
    useCliCollector();
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ upstreamLink: { enabled: true } }));
    fs.writeFileSync(transcript, dispatchRows().map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(wake('Stop')).toBe(true);
    const records = await settle();
    const turn = records.find(row => row['event.name'] === 'other');
    expect(turn.trace_id).not.toBe(upstreamTraceId);
    expect(turn.parent_span_id).toBeUndefined();
  });
});
