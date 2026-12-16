// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { publishQoderWakeup } from '../../../assets/hooks/qoder/hook-wakeup.mjs';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';
import { QoderTraceInput } from '../../../src/inputs/qoder-trace/qoder-trace-input.js';
import { QoderCnTraceInput } from '../../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.js';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import { MockStateStore } from '../../helpers/mock-state-store.js';

const local = vi.hoisted(() => ({ file: '', edition: '' }));
vi.mock('../../../src/inputs/qoder-trace/sqlite-token-reader.js', async importOriginal => {
  const reader = await importOriginal<typeof import('../../../src/inputs/qoder-trace/sqlite-token-reader.js')>();
  return { ...reader, resolveAllQoderDbPaths: () => local.edition === 'qoder' ? [local.file] : [],
    readSqliteTokensForSession: (session: string) => reader.readSqliteTokensFromCandidates(session, [local.file], () => false) };
});
vi.mock('../../../src/inputs/qoder-cn-trace/sqlite-token-reader.js', async () => {
  const reader = await import('../../../src/inputs/qoder-trace/sqlite-token-reader.js');
  return { resolveQoderCnDbPaths: () => local.edition === 'qoder-cn' ? [local.file] : [],
    readSqliteTokensForSession: (session: string) => reader.readSqliteTokensFromCandidates(session, [local.file], () => true) };
});

const Database = loadDatabaseSync();
const base = 1_780_000_000_000;
const at = (ms: number) => new Date(base + ms).toISOString();
const ns = (ms: number) => String(BigInt(base + ms) * 1_000_000n);
let root: string;
class Input extends QoderTraceInput {
  read() { return this.collect(); }
}
class CnInput extends QoderCnTraceInput {
  read() { return this.collect(); }
}

describe.skipIf(!Database).each(['qoder', 'qoder-cn'] as const)('%s IDE serial tools', agentId => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-serial-'));
    local.file = path.join(root, 'local.db');
    local.edition = agentId;
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  type Mode = 'serial' | 'independent' | 'unproven' | 'missing usage' | 'missing both' | 'duplicate'
    | 'explicit stop' | 'oversized' | 'ambiguous time' | 'different message'
    | 'late approval' | 'one late tool' | 'ambiguous prompt' | 'desktop' | 'cli';
  async function collect(mode: Mode, requestSetId?: string) {
    const wait = ['late approval', 'one late tool', 'ambiguous prompt'].includes(mode) ? 12_000 : 0;
    const db = new Database!(local.file);
    try {
      db.exec('CREATE TABLE chat_record(session_id TEXT, request_id TEXT, extra TEXT)');
      if (mode === 'serial' || wait) db.prepare("INSERT INTO chat_record VALUES('session','req',?)")
        .run(JSON.stringify({ modelConfig: { key: 'auto' } }));
      db.exec('CREATE TABLE chat_message(id TEXT PRIMARY KEY, session_id TEXT, request_id TEXT, role TEXT, gmt_create INTEGER, token_info TEXT, model_info TEXT, tool_result TEXT)');
      const stmt = db.prepare("INSERT INTO chat_message VALUES(?, 'session', 'req', ?, ?, ?, ?, ?)");
      const assistant = (n: number, ms: number, usage = true) => stmt.run('m' + n, 'assistant', base + ms,
        usage ? JSON.stringify({ prompt_tokens: n * 10, completion_tokens: n }) : null,
        JSON.stringify({ model_key: 'model-' + n }), null);
      const tool = (id: string, ms: number, call = id) => stmt.run(id, 'tool', base + ms, null, null,
        JSON.stringify({ toolCallId: call }));
      stmt.run('u', 'user', base - wait - 2, null, null, null);
      if (mode === 'ambiguous prompt') db.prepare("INSERT INTO chat_message VALUES('u2','session','other','user',?,NULL,NULL,NULL)")
        .run(base - wait + 1);
      assistant(1, 100 - wait);
      tool('a', 900);
      if (mode === 'independent' || mode === 'missing usage' || mode === 'missing both') assistant(2, 2100, mode === 'independent');
      if (mode === 'missing both') db.exec("UPDATE chat_message SET model_info=NULL WHERE id='m2'");
      if (mode !== 'one late tool') tool('b', 2400, mode === 'unproven' || mode === 'ambiguous time' ? 'unknown' : 'b');
      if (mode === 'duplicate') tool('duplicate', 2401, 'b');
      if (mode === 'oversized') db.prepare("UPDATE chat_message SET tool_result=? WHERE id='b'")
        .run(JSON.stringify({ toolCallId: 'b', result: 'x'.repeat(4 * 1024 * 1024) }));
      assistant(3, 3600 + wait);
    } finally { db.close(); }
    const file = path.join(root, 'session.jsonl');
    const msg = (type: string, time: number, block: object) =>
      ({ type, timestamp: at(time), message: { role: type, content: [block] } });
    const call = (id: string, t: number) => {
      const row = msg('assistant', t, { type: 'tool_use', name: 'Read', id, input: { path: id } });
      if (mode === 'explicit stop' && id === 'a') Object.assign(row.message, { stop_reason: 'tool_use' });
      if (mode === 'different message' && id === 'a') Object.assign(row.message, { id: 'other-assistant' });
      return row;
    };
    const result = (id: string, t: number) => msg('user', t, { type: 'tool_result', tool_use_id: id, content: 'result-' + id });
    const rows = [
      { ...msg('user', -wait, { type: 'text', text: 'inspect' }), uuid: 'prompt', requestSetId,
        ...(mode === 'cli' ? { businessIdentity: { product: 'cli' } } : {}) },
      ...(wait ? [] : [msg('assistant', 103, { type: 'thinking', thinking: 'read' })]),
      call('a', 105), result('a', 900),
      ...(mode === 'one late tool' ? [] : [
        call('b', mode === 'ambiguous time' ? 3596 : 2104),
        result('b', mode === 'ambiguous time' ? 3598 : 2400),
      ]),
      msg('assistant', 3604 + wait, { type: 'text', text: 'done' }),
      { type: 'progress', timestamp: at(3610 + wait), data: { hookEvent: 'Stop' } },
    ];
    fs.writeFileSync(file, rows.map(row => JSON.stringify({ ...row, sessionId: 'session' })).join('\n') + '\n');
    expect(publishQoderWakeup({ session_id: 'session', transcript_path: file, hook_event_name: 'Stop', cwd: root,
      ...(mode === 'desktop' ? { parent_business_info: { product: 'app' } } : {}) }, { dataDir: root, agentId })).toBe(true);
    const store = new MockStateStore();
    vi.useFakeTimers({ toFake: ['Date'] });
    const Adapter = agentId === 'qoder-cn' ? CnInput : Input;
    const input = new Adapter({ dataDir: root, logDir: root, stateStore: store as any });
    try {
      const events = await input.read();
      await store.save();
      vi.setSystemTime(Date.now() + 6000);
      events.push(...await input.read());
      await store.save();
      expect(await input.read()).toEqual([]);
      return events;
    } finally { await input.stop(); }
  }

  it.each([undefined, 'req'])('keeps tools with their SQLite assistant and rebuilds the next input (request %s)', async id => {
    const entries = await collect('serial', id);
    const replies = entries.filter(e => e['event.name'] === 'llm.response');
    expect(replies.map(e => e['gen_ai.agent.type'])).toEqual([agentId, agentId]);
    expect(replies.map(e => e['gen_ai.request.model'])).toEqual(
      agentId === 'qoder-cn' ? ['auto', 'auto'] : ['model-1', 'model-3']);
    expect(replies.map(e => e['gen_ai.response.id'])).toEqual(['m1', 'm3']);
    expect(replies.map(e => e['gen_ai.usage.total_tokens'])).toEqual([11, 33]);
    expect(entries.filter(e => e['event.name'].startsWith('tool.')).map(e => e['gen_ai.step.id']))
      .toEqual(Array(4).fill(replies[0]['gen_ai.step.id']));
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'test',
      endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }], protocol: 'http/protobuf' },
    undefined, () => ({ export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, shutdown: async () => {} }));
    try { await flusher.sendBatch(entries); await flusher.flush(); } finally { await flusher.shutdown(); }
    const byKind = (kind: string) => spans.filter(s => s.attributes['gen_ai.span.kind'] === kind);
    const steps = byKind('STEP');
    expect(steps.map(s => s.attributes['gen_ai.react.round'])).toEqual([1, 2]);
    const llms = byKind('LLM');
    expect(llms.map(s => s.attributes['gen_ai.response.model'])).toEqual(['model-1', 'model-3']);
    const ms = ([s, n]: number[]) => s * 1000 + n / 1e6 - base;
    expect(llms.map(s => [ms(s.startTime), ms(s.endTime)])).toEqual([[0, 100], [2400, 3600]]);
    expect(byKind('TOOL').map(s => [s.parentSpanId, ms(s.startTime), ms(s.endTime)])).toEqual([
      [steps[0].spanContext().spanId, 105, 900], [steps[0].spanContext().spanId, 2104, 2400],
    ]);
    const history = JSON.parse(String(llms[1].attributes['gen_ai.input.messages']));
    expect(history.flatMap((m: any) => m.parts).filter((p: any) => p.type === 'tool_call_response')
      .map((p: any) => p.id)).toEqual(['a', 'b']);
  });

  it.each([undefined, 'req'])('matches a tool written after a long approval wait (request %s)', async id => {
    const entries = await collect('late approval', id);
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['m1', 'm3']);
    expect(responses.map(e => e['gen_ai.usage.total_tokens'])).toEqual([11, 33]);
    expect(responses.map(e => e.time_unix_nano)).toEqual([ns(-11900), ns(15600)]);
    expect(entries.filter(e => e['event.name'] === 'tool.call').map(e => e.time_unix_nano))
      .toEqual([ns(105), ns(2104)]);
  });

  it('recovers usage after approval even without a second tool to merge', async () => {
    const responses = (await collect('one late tool')).filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.usage.total_tokens'])).toEqual([11, 33]);
  });

  it('does not guess the request across ambiguous prompt clocks', async () => {
    const entries = await collect('ambiguous prompt');
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.usage.total_tokens'])).toEqual([0, 0, 33]);
  });

  it.each(['cli', 'desktop'] as const)('keeps %s boundaries independent of the IDE database', async mode => {
    const responses = (await collect(mode)).filter(e => e['event.name'] === 'llm.response');
    expect(responses).toHaveLength(3);
    if (agentId === 'qoder-cn') expect(responses.map(e => e['gen_ai.usage.total_tokens'])).toEqual([11, 33, 0]);
  });

  it('preserves a separate model call that only emits a tool', async () => {
    const responses = (await collect('independent')).filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['m1', 'm2', 'm3']);
  });

  it('respects a conflicting transcript message ID', async () => {
    const responses = (await collect('different message')).filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['other-assistant', undefined, 'm3']);
    expect(responses[1]['gen_ai.response.model']).toBeUndefined();
  });

  it('does not use the wider fallback when two steps compete for a row', async () => {
    const responses = (await collect('ambiguous time')).filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['m1', undefined, undefined]);
    expect(responses[2].time_unix_nano).toBe(ns(3604));
  });

  it('uses an independently identified assistant model even when token_info is missing', async () => {
    const entries = await collect('missing usage');
    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.model'])).toEqual(['model-1', 'model-2', 'model-3']);
    expect(responses.map(e => e['gen_ai.usage.total_tokens'])).toEqual([11, 0, 33]);
    expect(entries.filter(e => e['event.name'] === 'llm.request').map(e => e['gen_ai.request.model']))
      .toEqual(['model-1', 'model-2', 'model-3']);
  });

  it.each(['unproven', 'missing both', 'duplicate', 'explicit stop', 'oversized'] as const)('does not shift the final response across a gap (%s)', async mode => {
    const responses = (await collect(mode)).filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => e['gen_ai.response.id'])).toEqual(['m1', undefined, 'm3']);
    expect(responses[1]['gen_ai.response.model']).toBeUndefined();
    expect(responses[1].time_unix_nano).toBe(ns(2104));
    expect(responses[2]['gen_ai.usage.total_tokens']).toBe(33);
  });
});
