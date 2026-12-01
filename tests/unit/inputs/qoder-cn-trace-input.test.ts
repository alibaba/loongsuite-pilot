import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSql as runSql, hasNodeSqlite } from '../../helpers/sqlite-fixture.mjs';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { MockStateStore } from '../../helpers/mock-state-store.js';

let tmpHome: string = os.tmpdir();

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => tmpHome,
    default: { ...actual, homedir: () => tmpHome },
  };
});

const { QoderCnTraceInput } = await import('../../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.js');
const { getTodayDateString } = await import('../../../src/utils/fs-utils.js');

let logDir: string;
let dbPath: string;
let stateStore: MockStateStore;

beforeEach(async () => {
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qodercn-trace-test-'));

  logDir = path.join(tmpHome, '.loongsuite-pilot', 'logs', 'qoder-cn', 'history');
  await fs.mkdir(logDir, { recursive: true });

  const dbDir = process.platform === 'darwin'
    ? path.join(tmpHome, 'Library', 'Application Support', 'QoderCN', 'SharedClientCache', 'cache', 'db')
    : path.join(tmpHome, '.config', 'QoderCN', 'SharedClientCache', 'cache', 'db');
  await fs.mkdir(dbDir, { recursive: true });
  dbPath = path.join(dbDir, 'local.db');
  await createSchema(dbPath);

  stateStore = new MockStateStore();
  // Most tests exercise ordinary incremental collection. Seed the byte cursor
  // explicitly so they do not accidentally depend on cold-start semantics.
  stateStore.set('qoder-cn-trace', {
    lastFile: `qoder-cn-${getTodayDateString()}.jsonl`,
    lastOffset: 0,
  });
});

afterEach(async () => {
  try { await fs.rm(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe.skipIf(!hasNodeSqlite())('QoderCnTraceInput.collect (session-level enrich)', () => {
  it('bounds session anchors collected from hook records under sustained session churn', async () => {
    const anchors = Array.from({ length: 502 }, (_, index) => ({
      ...buildEntry({ event: 'llm.request', turn: `turn-${index}`, step: `turn-${index}:s1`,
        session: `session-${index}`, ts: 1_780_000_000_000 + index }),
      'event.name': 'other',
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'fixture' }] }],
    }));
    await writeHookJsonl(logDir, anchors);
    const input = new QoderCnTraceInput({ stateStore: stateStore as never, logDir });
    await input.start();
    try {
      const { sessionAnchor } = input as unknown as { sessionAnchor: ReadonlyMap<string, unknown> };
      expect(sessionAnchor.size).toBe(500);
      expect(sessionAnchor.has('session-0')).toBe(false);
      expect(sessionAnchor.has('session-501')).toBe(true);
    } finally {
      await input.stop();
    }
  });

  it('baselines existing incremental history when the input checkpoint is missing', async () => {
    const oldEntries = [
      buildEntry({ event: 'llm.response', turn: 'historical-turn-1', step: 'historical-turn-1:s1', session: '', ts: 1_780_000_000_000 }),
      buildEntry({ event: 'llm.response', turn: 'historical-turn-2', step: 'historical-turn-2:s1', session: '', ts: 1_780_000_001_000 }),
    ];
    for (const entry of oldEntries) {
      entry['agent.transcript.cursor_mode'] = 'incremental';
    }
    await writeHookJsonl(logDir, oldEntries);

    // Reproduce a redeploy/state-loss boundary while the daily history remains.
    stateStore = new MockStateStore();
    const input = new QoderCnTraceInput({
      stateStore: stateStore as any,
      logDir,
      pollIntervalMs: 60_000,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => collected.push(...batch));

    await input.start();
    expect(collected).toEqual([]);

    const logFileName = `qoder-cn-${getTodayDateString()}.jsonl`;
    const logFile = path.join(logDir, logFileName);
    const baselineSize = (await fs.stat(logFile)).size;
    expect(stateStore.get('qoder-cn-trace')).toMatchObject({
      lastFile: logFileName,
      lastOffset: baselineSize,
      extra: { hookHistoryInitialized: true },
    });

    const nextEntry = buildEntry({
      event: 'llm.response',
      turn: 'turn-after-baseline',
      step: 'turn-after-baseline:s1',
      session: '',
      ts: 1_780_000_002_000,
    });
    nextEntry['agent.transcript.cursor_mode'] = 'incremental';
    await fs.appendFile(logFile, `${JSON.stringify(nextEntry)}\n`, 'utf-8');

    const appended = await (input as any).collect() as AgentActivityEntry[];
    await input.stop();
    expect(appended.map(entry => entry['gen_ai.turn.id'])).toEqual(['turn-after-baseline']);
  });

  it('aggregates multiple turns in the same session into one enrich pass', async () => {
    // SQLite has 2 assistant rows (one per LLM call); hook JSONL has 2 turns
    // referencing those calls. With session-level aggregation matchIdeTurnsBySqliteOrder
    // succeeds and tokens/response.id are written via the high-confidence path.
    const sessionId = 'sess-abc';
    await insertRow(dbPath, {
      id: 'msg-1', session_id: sessionId, request_id: 'req-1', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 }),
      gmt_create: 1_780_000_001_000,
    });
    await insertRow(dbPath, {
      id: 'msg-2', session_id: sessionId, request_id: 'req-2', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 200, completion_tokens: 20, cached_tokens: 150 }),
      gmt_create: 1_780_000_002_000,
    });

    await writeHookJsonl(logDir, [
      buildEntry({ event: 'llm.request', turn: 'turn-A', step: 'turn-A:s1', session: sessionId, ts: 1_780_000_000_000 }),
      buildEntry({ event: 'llm.response', turn: 'turn-A', step: 'turn-A:s1', session: sessionId, ts: 1_780_000_001_000 }),
      buildEntry({ event: 'llm.request', turn: 'turn-B', step: 'turn-B:s1', session: sessionId, ts: 1_780_000_001_500 }),
      buildEntry({ event: 'llm.response', turn: 'turn-B', step: 'turn-B:s1', session: sessionId, ts: 1_780_000_002_000 }),
    ]);

    const entries = await collectOnce();

    const responses = entries.filter(e => e['event.name'] === 'llm.response');
    expect(responses).toHaveLength(2);

    const respA = responses.find(e => e['gen_ai.turn.id'] === 'turn-A')!;
    const respB = responses.find(e => e['gen_ai.turn.id'] === 'turn-B')!;
    expect(respA['gen_ai.usage.input_tokens']).toBe(100);
    expect(respA['gen_ai.usage.output_tokens']).toBe(10);
    expect(respA['gen_ai.response.id']).toBe('msg-1');
    expect(respB['gen_ai.usage.input_tokens']).toBe(200);
    expect(respB['gen_ai.usage.output_tokens']).toBe(20);
    expect(respB['gen_ai.response.id']).toBe('msg-2');
  });

  it('enriches from the IDE plugin layout without ever relabelling agent.type', async () => {
    // Only the ~/.qoder-cn/shared_client layout exists here. Tokens must still land,
    // and agent.type must stay 'qoder-cn': identity comes from the hook record, never
    // from which candidate DB matched (design D3).
    await fs.rm(path.dirname(dbPath), { recursive: true, force: true });
    const pluginDbDir = path.join(tmpHome, '.qoder-cn', 'shared_client', 'cache', 'db');
    await fs.mkdir(pluginDbDir, { recursive: true });
    const pluginDbPath = path.join(pluginDbDir, 'local.db');
    await createSchema(pluginDbPath);

    const sessionId = 'sess-plugin-layout';
    await insertRow(pluginDbPath, {
      id: 'msg-plugin', session_id: sessionId, request_id: 'req-plugin', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 300, completion_tokens: 30, cached_tokens: 0 }),
      gmt_create: 1_780_000_021_000,
    });

    await writeHookJsonl(logDir, [
      buildEntry({ event: 'llm.request', turn: 'turn-P', step: 'turn-P:s1', session: sessionId, ts: 1_780_000_020_000 }),
      buildEntry({ event: 'llm.response', turn: 'turn-P', step: 'turn-P:s1', session: sessionId, ts: 1_780_000_021_000 }),
    ]);

    const entries = await collectOnce();

    const response = entries.find(e => e['event.name'] === 'llm.response')!;
    expect(response['gen_ai.usage.input_tokens']).toBe(300);
    expect(response['gen_ai.usage.output_tokens']).toBe(30);
    expect(response['gen_ai.response.id']).toBe('msg-plugin');
    expect(entries.every(e => e['gen_ai.agent.type'] === 'qoder-cn')).toBe(true);
  });

  it.each([
    { selected: 'auto', reported: 'auto', legacy: undefined, req: 'auto', resp: undefined },
    { selected: 'dfmodel', reported: 'custom_model', legacy: undefined, req: 'dfmodel', resp: undefined },
    { selected: 'auto', reported: 'qfmodel', legacy: undefined, req: 'auto', resp: 'qfmodel' },
    { selected: 'custom_model', reported: 'custom_model', legacy: undefined, req: undefined, resp: undefined },
    { selected: 'qfmodel', reported: undefined, legacy: 'custom_model', req: 'qfmodel', resp: undefined },
  ])('uses independent request and assistant model evidence ($selected, $reported, $legacy)', async variant => {
    const sessionId = 'separate-model-sources';
    const responseTime = 1_780_000_001_000;
    await execSql(dbPath, 'INSERT INTO chat_record (request_id, session_id, extra) VALUES (?, ?, ?)', [
      'request-model-sources', sessionId, JSON.stringify({ modelConfig: { key: variant.selected } }),
    ]);
    await insertRow(dbPath, {
      id: 'message-model-sources', session_id: sessionId, request_id: 'request-model-sources', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 42, completion_tokens: 8, cached_tokens: 10 }),
      model_info: JSON.stringify({ model_key: variant.reported }),
      gmt_create: responseTime,
    });
    const base = { turn: 'model-sources-turn', step: 'model-sources-turn:s1', session: sessionId };
    await writeHookJsonl(logDir, [{
      ...buildEntry({ ...base, event: 'llm.request', ts: responseTime - 350 }),
      'gen_ai.request.model': variant.legacy,
      'gen_ai.response.model': undefined,
    }, {
      ...buildEntry({ ...base, event: 'llm.response', ts: responseTime }),
      'gen_ai.request.model': variant.legacy,
      'gen_ai.response.model': variant.legacy,
      'agent.qoder.selected_request_model': variant.legacy !== undefined,
    }]);

    const entries = await collectOnce();
    const request = entries.find(e => e['event.name'] === 'llm.request');
    const response = entries.find(e => e['event.name'] === 'llm.response');
    expect(request?.['gen_ai.request.model']).toBe(variant.req);
    expect(response?.['gen_ai.request.model']).toBe(variant.req);
    expect(response?.['gen_ai.response.model']).toBe(variant.resp);
    expect(response?.['gen_ai.usage.input_tokens']).toBe(42);
    expect(response?.['gen_ai.usage.output_tokens']).toBe(8);
    expect(response?.['gen_ai.usage.cache_read.input_tokens']).toBe(10);
  });

  it('assigns a distinct trace_id per turn even when sessionId is shared', async () => {
    const sessionId = 'sess-trace';
    await insertRow(dbPath, {
      id: 'msg-x', session_id: sessionId, request_id: 'req-x', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 5, completion_tokens: 5, cached_tokens: 0 }),
      gmt_create: 1_780_000_010_000,
    });
    await insertRow(dbPath, {
      id: 'msg-y', session_id: sessionId, request_id: 'req-y', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 6, completion_tokens: 6, cached_tokens: 0 }),
      gmt_create: 1_780_000_011_000,
    });

    await writeHookJsonl(logDir, [
      buildEntry({ event: 'llm.response', turn: 'turn-1', step: 'turn-1:s1', session: sessionId, ts: 1_780_000_010_000 }),
      buildEntry({ event: 'llm.response', turn: 'turn-2', step: 'turn-2:s1', session: sessionId, ts: 1_780_000_011_000 }),
    ]);

    const entries = await collectOnce();
    const traceForTurn1 = entries.find(e => e['gen_ai.turn.id'] === 'turn-1')!.trace_id;
    const traceForTurn2 = entries.find(e => e['gen_ai.turn.id'] === 'turn-2')!.trace_id;
    expect(traceForTurn1).toBeTruthy();
    expect(traceForTurn2).toBeTruthy();
    expect(traceForTurn1).not.toBe(traceForTurn2);
  });

  it('deduplicates events within a turn by (step_id, event_name, tool_call_id)', async () => {
    // When the hook processor writes events for the same turn multiple times
    // (partial turn from an earlier retry + complete turn from Stop retry),
    // only the last event per key should be emitted.
    const sessionId = 'sess-dedupe';
    const baseTs = 1_780_000_200_000;
    await insertRow(dbPath, {
      id: 'msg-d1', session_id: sessionId, request_id: 'req-d', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 10, completion_tokens: 2, cachedTokens: 0 }),
      gmt_create: baseTs,
    });
    await insertRow(dbPath, {
      id: 'msg-d2', session_id: sessionId, request_id: 'req-d2', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 15, completion_tokens: 3, cachedTokens: 0 }),
      gmt_create: baseTs + 100,
    });

    await writeHookJsonl(logDir, [
      // First batch: partial turn (missing llm.response for step 2)
      buildEntry({ event: 'llm.request', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs }),
      buildEntry({ event: 'llm.response', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs }),
      buildEntry({ event: 'tool.call', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs }),
      // Second batch: complete turn with same step IDs (simulates Stop retry reprocessing)
      buildEntry({ event: 'llm.request', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs + 1 }),
      buildEntry({ event: 'llm.response', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs + 1 }),
      buildEntry({ event: 'tool.call', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs + 1 }),
      buildEntry({ event: 'tool.result', turn: 'turn-d', step: 'turn-d:s1', session: sessionId, ts: baseTs + 2 }),
      buildEntry({ event: 'llm.response', turn: 'turn-d', step: 'turn-d:s2', session: sessionId, ts: baseTs + 100 }),
      buildEntry({ event: 'llm.request', turn: 'turn-d', step: 'turn-d:s2', session: sessionId, ts: baseTs + 99 }),
    ]);

    const entries = await collectOnce();
    // Only one llm.request for step 1. Enrichment places it one nanosecond
    // after the Turn boundary without discarding the deduplication result.
    const step1Requests = entries.filter(e => e['event.name'] === 'llm.request' && e['gen_ai.step.id'] === 'turn-d:s1');
    expect(step1Requests).toHaveLength(1);
    expect(step1Requests[0].time_unix_nano).toBe(
      String(BigInt(baseTs) * 1_000_000n + 1n),
    );

    // Only one llm.response for step 1
    const step1Responses = entries.filter(e => e['event.name'] === 'llm.response' && e['gen_ai.step.id'] === 'turn-d:s1');
    expect(step1Responses).toHaveLength(1);

    // tool.call for step 1 kept (last occurrence)
    const toolCalls = entries.filter(e => e['event.name'] === 'tool.call' && e['gen_ai.step.id'] === 'turn-d:s1');
    expect(toolCalls).toHaveLength(1);

    // tool.result for step 1 kept
    const toolResults = entries.filter(e => e['event.name'] === 'tool.result' && e['gen_ai.step.id'] === 'turn-d:s1');
    expect(toolResults).toHaveLength(1);

    // step 2 events kept
    const step2Requests = entries.filter(e => e['event.name'] === 'llm.request' && e['gen_ai.step.id'] === 'turn-d:s2');
    const step2Responses = entries.filter(e => e['event.name'] === 'llm.response' && e['gen_ai.step.id'] === 'turn-d:s2');
    expect(step2Requests).toHaveLength(1);
    expect(step2Responses).toHaveLength(1);
  });

  it('preserves +1ms gap between tool.call and tool.result in a step with llm.response', async () => {
    const sessionId = 'sess-tool-dur';
    // Simulate: step s1 has llm.response (at T+500ms), tool.call (at T+500ms), tool.result (at T+501ms, +1ms).
    // expandContainerTimes must NOT collapse the +1ms gap by pushing tool.result to turn max.
    const baseTs = 1_780_000_050_000;
    await insertRow(dbPath, {
      id: 'msg-t', session_id: sessionId, request_id: 'req-t', role: 'assistant',
      token_info: JSON.stringify({ prompt_tokens: 10, completion_tokens: 2, cached_tokens: 0 }),
      gmt_create: baseTs,
    });

    await writeHookJsonl(logDir, [
      buildEntry({ event: 'llm.response', turn: 'turn-t', step: 'turn-t:s1', session: sessionId, ts: baseTs }),
      buildEntry({ event: 'tool.call', turn: 'turn-t', step: 'turn-t:s1', session: sessionId, ts: baseTs }),
      buildEntry({ event: 'tool.result', turn: 'turn-t', step: 'turn-t:s1', session: sessionId, ts: baseTs + 1 }),
    ]);

    const entries = await collectOnce();
    const tc = entries.find(e => e['event.name'] === 'tool.call')!;
    const tr = entries.find(e => e['event.name'] === 'tool.result')!;
    const tcMs = Number(BigInt(tc.time_unix_nano as string) / BigInt(1_000_000));
    const trMs = Number(BigInt(tr.time_unix_nano as string) / BigInt(1_000_000));
    expect(trMs - tcMs).toBeGreaterThanOrEqual(1);
  });

  it('skips SQLite enrich for entries without a sessionId but still injects trace_id', async () => {
    await writeHookJsonl(logDir, [
      buildEntry({ event: 'llm.response', turn: 'orphan-turn', step: 'orphan:s1', session: '', ts: 1_780_000_020_000 }),
    ]);

    const entries = await collectOnce();
    expect(entries).toHaveLength(1);
    expect(entries[0].trace_id).toBeTruthy();
    // No tokens were enriched (no session id to look up)
    expect(entries[0]['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('preserves safe invocation attributes on canonical Qoder CN records', async () => {
    const record = buildEntry({
      event: 'llm.response',
      turn: 'custom-attribute-turn',
      step: 'custom-attribute-turn:s1',
      session: '',
      ts: 1_780_000_021_000,
    });
    record['multica.issue.id'] = 'AGE-992';
    record['multica.user.id'] = 'staff-1';
    record['multica.api_token'] = 'blocked';
    record['agentcore.task_id'] = 'task-managed-runtime';
    record['agentcore.subtask_id'] = 'subtask-managed-runtime';
    await writeHookJsonl(logDir, [record]);

    const entries = await collectOnce();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      'multica.issue.id': 'AGE-992',
      'multica.user.id': 'staff-1',
      'agentcore.task_id': 'task-managed-runtime',
      'agentcore.subtask_id': 'subtask-managed-runtime',
    });
    expect(entries[0]).not.toHaveProperty('multica.api_token');
  });

  it('repairs a qoderclicn turn from the CN segments root and the CN intercept', async () => {
    // The defect this covers: the CLI hook stamps llm.request and llm.response
    // from the same progress tick, so the span carries no duration, and the
    // transcript reports no usage. Duration has to come from the segment pair
    // and usage from the runtime intercept; neither source alone is enough.
    const sessionId = 'cli-sess-join';
    const clientRequestId = 'creq-join-1';
    const responseId = 'resp-join-1';
    const now = Date.now();

    const request = buildEntry({
      event: 'llm.request', turn: 'cli-turn', step: 'cli-turn:s1', session: sessionId, ts: now,
    });
    request['agent.client_request_id'] = clientRequestId;
    const response = buildEntry({
      event: 'llm.response', turn: 'cli-turn', step: 'cli-turn:s1', session: sessionId, ts: now,
    });
    response['agent.client_request_id'] = clientRequestId;
    response['gen_ai.response.id'] = responseId;
    await writeHookJsonl(logDir, [request, response]);

    await writeSegments(cnSegmentsRoot(), sessionId, clientRequestId, now - 4000, now - 1000);
    await writeCnIntercept([{
      type: 'token',
      id: responseId,
      ts: now,
      prompt_tokens: 1234,
      completion_tokens: 56,
      cached_tokens: 1000,
      total_tokens: 1290,
    }]);

    const entries = await collectOnce();
    const outRequest = entries.find(e => e['event.name'] === 'llm.request')!;
    const outResponse = entries.find(e => e['event.name'] === 'llm.response')!;

    expect(outResponse['gen_ai.usage.input_tokens']).toBe(1234);
    expect(outResponse['gen_ai.usage.output_tokens']).toBe(56);
    expect(outResponse['gen_ai.usage.cache_read.input_tokens']).toBe(1000);
    expect(spanDurationMs(outRequest, outResponse)).toBe(3000);
    expect(outResponse['gen_ai.response.model']).toBe('qwen3-max');
  });

  it('still applies intercept usage when the segments have not landed yet', async () => {
    // Segments are written by the CLI and can lag behind the hook record. Routing
    // such a turn to the IDE path meant its intercept was never read, and because
    // the Hook offset is committed before enrichment those tokens were gone for
    // good. Usage joins on an exact gen_ai.response.id, so it does not depend on
    // the segments at all; only the duration does.
    const sessionId = 'cli-sess-no-segments';
    const clientRequestId = 'creq-no-segments';
    const responseId = 'resp-no-segments';
    const now = Date.now();

    const request = buildEntry({
      event: 'llm.request', turn: 'cli-turn', step: 'cli-turn:s1', session: sessionId, ts: now,
    });
    request['agent.client_request_id'] = clientRequestId;
    const response = buildEntry({
      event: 'llm.response', turn: 'cli-turn', step: 'cli-turn:s1', session: sessionId, ts: now,
    });
    response['agent.client_request_id'] = clientRequestId;
    response['gen_ai.response.id'] = responseId;
    await writeHookJsonl(logDir, [request, response]);

    // Deliberately no writeSegments call.
    await writeCnIntercept([{
      type: 'token',
      id: responseId,
      ts: now,
      prompt_tokens: 700,
      completion_tokens: 42,
      cached_tokens: 0,
      total_tokens: 742,
    }]);

    const entries = await collectOnce();
    const outRequest = entries.find(e => e['event.name'] === 'llm.request')!;
    const outResponse = entries.find(e => e['event.name'] === 'llm.response')!;

    expect(outResponse['gen_ai.usage.input_tokens']).toBe(700);
    expect(outResponse['gen_ai.usage.output_tokens']).toBe(42);
    // The duration stays zero: only the segments carry the response timings, and
    // that is the accepted residual loss rather than an oversight.
    expect(spanDurationMs(outRequest, outResponse)).toBe(0);
  });

  it('never reads the international segments root for a QoderCN session', async () => {
    // The two product lines mint session ids independently, so one id can exist
    // under both roots. Reading ~/.qoder here would stamp these entries with
    // another product's clock instead of leaving them unrepaired.
    const sessionId = 'cli-sess-wrong-root';
    const clientRequestId = 'creq-wrong-root';
    const now = Date.now();

    const request = buildEntry({
      event: 'llm.request', turn: 'cli-turn-2', step: 'cli-turn-2:s1', session: sessionId, ts: now,
    });
    request['agent.client_request_id'] = clientRequestId;
    const response = buildEntry({
      event: 'llm.response', turn: 'cli-turn-2', step: 'cli-turn-2:s1', session: sessionId, ts: now,
    });
    response['agent.client_request_id'] = clientRequestId;
    await writeHookJsonl(logDir, [request, response]);

    const internationalRoot = path.join(tmpHome, '.qoder', 'logs', 'sessions');
    await writeSegments(internationalRoot, sessionId, clientRequestId, now - 4000, now - 1000);

    const entries = await collectOnce();
    const outRequest = entries.find(e => e['event.name'] === 'llm.request')!;
    const outResponse = entries.find(e => e['event.name'] === 'llm.response')!;

    expect(spanDurationMs(outRequest, outResponse)).toBe(0);
    expect(outResponse['gen_ai.response.model']).toBe('auto');
  });

  it('hands this batch client request ids to the segment reader', async () => {
    // Without the exact ids the reader cannot tell an empty snapshot apart from
    // one that is merely late, and the Hook offset is already committed by the
    // time enrichment runs, so a late record would never be attached at all.
    const sessionId = 'cli-sess-expected-ids';
    const now = Date.now();
    const records: Record<string, unknown>[] = [];
    for (const [index, requestId] of ['creq-a', 'creq-b'].entries()) {
      const turn = `cli-turn-ids-${index}`;
      const request = buildEntry({
        event: 'llm.request', turn, step: `${turn}:s1`, session: sessionId, ts: now + index,
      });
      request['agent.client_request_id'] = requestId;
      const response = buildEntry({
        event: 'llm.response', turn, step: `${turn}:s1`, session: sessionId, ts: now + index,
      });
      response['agent.client_request_id'] = requestId;
      response['gen_ai.response.id'] = `resp-${requestId}`;
      records.push(request, response);
    }
    await writeHookJsonl(logDir, records);

    class TestInput extends QoderCnTraceInput {
      observedRequestIds: string[] = [];

      protected override async readCliSegments(
        _sessionId: string,
        expectedRequestIds: readonly string[],
      ): Promise<[]> {
        this.observedRequestIds = [...expectedRequestIds];
        return [];
      }
    }

    const input = new TestInput({
      stateStore: stateStore as any,
      logDir,
      pollIntervalMs: 60_000,
    });
    await input.start();
    await input.stop();

    expect(input.observedRequestIds).toEqual(['creq-a', 'creq-b']);
  });

  it('keeps active anchors through session churn and preserves orphan ids after eviction', async () => {
    class ProbeInput extends QoderCnTraceInput {
      poll() { return this.collect(); }

      protected override async readIdeSqliteTokens() {
        return { rows: [], matchedDbPath: null };
      }
    }

    const options = { stateStore: stateStore as never, logDir };
    const input = new ProbeInput(options);
    const logFileName = `qoder-cn-${getTodayDateString()}.jsonl`;
    const logFile = path.join(logDir, logFileName);
    const anchor = (index: number) => ({
      ...buildEntry({
        event: 'llm.request', turn: `anchor-${index}`, step: `anchor-${index}:s1`,
        session: `session-${index}`, ts: 1_780_000_020_000 + index,
      }),
      'event.name': 'other',
      'gen_ai.input.messages_delta': JSON.stringify([{ role: 'user', content: 'hello' }]),
    });
    const tool = (session: string, turn: string, ts: number) => buildEntry({
      event: 'tool.call', turn, step: `${turn}:s1`, session, ts,
    });
    const append = (entries: Record<string, unknown>[]) =>
      fs.appendFile(logFile, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`, 'utf-8');

    await append(Array.from({ length: 500 }, (_, index) => anchor(index)));
    const first = await input.poll();
    expect(new Set(first.map(entry => entry['gen_ai.session.id'])).size).toBe(500);

    // Session 0 is the oldest insertion but just resumed after being idle.
    await append([tool('session-0', 'first-orphan', 1_780_050_000_000)]);
    expect(await input.poll()).toEqual([expect.objectContaining({
      'gen_ai.turn.id': 'anchor-0',
      'gen_ai.step.id': 'anchor-0:s2',
    })]);

    await append([anchor(500)]);
    await input.poll();
    await append([
      tool('session-0', 'active-orphan', 1_780_050_001_000),
      tool('session-1', 'evicted-orphan', 1_780_050_001_001),
    ]);
    expect(await input.poll()).toEqual([
      expect.objectContaining({
        'gen_ai.session.id': 'session-0',
        'gen_ai.turn.id': 'anchor-0',
        'gen_ai.step.id': 'anchor-0:s3',
      }),
      expect.objectContaining({
        'gen_ai.session.id': 'session-1',
        'gen_ai.turn.id': 'evicted-orphan',
        'gen_ai.step.id': 'evicted-orphan:s1',
      }),
    ]);

    await stateStore.save();
    expect(stateStore.getPersistedState(input.id)).toMatchObject({
      lastFile: logFileName,
      lastOffset: (await fs.stat(logFile)).size,
    });
    expect(await new ProbeInput(options).poll()).toEqual([]);
  });

  it('never commits a half-written record and reads it on the next poll', async () => {
    // stat() can return while the hook is still appending. Committing stat.size
    // would step over the tail of a record whose JSON.parse just failed, so that
    // event would be lost permanently rather than merely delayed.
    const sessionId = 'sess-partial';
    const completeRecords = [
      buildEntry({
        event: 'llm.request', turn: 'turn-complete', step: 'turn-complete:s1',
        session: sessionId, ts: 1_780_000_030_000,
      }),
      buildEntry({
        event: 'llm.response', turn: 'turn-complete', step: 'turn-complete:s1',
        session: sessionId, ts: 1_780_000_031_000,
      }),
    ];
    const lateRecord = buildEntry({
      event: 'llm.response', turn: 'turn-late', step: 'turn-late:s1',
      session: sessionId, ts: 1_780_000_032_000,
    });

    const logFileName = `qoder-cn-${getTodayDateString()}.jsonl`;
    const logFile = path.join(logDir, logFileName);
    const completeText = `${completeRecords.map(r => JSON.stringify(r)).join('\n')}\n`;
    const lateLine = JSON.stringify(lateRecord);
    const splitAt = Math.floor(lateLine.length / 2);
    await fs.writeFile(logFile, completeText + lateLine.slice(0, splitAt), 'utf-8');

    const input = new QoderCnTraceInput({
      stateStore: stateStore as any,
      logDir,
      pollIntervalMs: 60_000,
    });

    const first = await (input as any).collect() as AgentActivityEntry[];
    expect(first.map(e => e['gen_ai.turn.id'])).toEqual(['turn-complete', 'turn-complete']);
    // The offset stops at the last newline, not at stat.size.
    expect(stateStore.get('qoder-cn-trace')).toMatchObject({
      lastFile: logFileName,
      lastOffset: Buffer.byteLength(completeText, 'utf-8'),
    });

    await fs.appendFile(logFile, `${lateLine.slice(splitAt)}\n`, 'utf-8');

    const second = await (input as any).collect() as AgentActivityEntry[];
    expect(second.map(e => e['gen_ai.turn.id'])).toEqual(['turn-late']);
  });

  it('holds the offset when the batch contains no complete record at all', async () => {
    const logFileName = `qoder-cn-${getTodayDateString()}.jsonl`;
    const logFile = path.join(logDir, logFileName);
    const record = buildEntry({
      event: 'llm.response', turn: 'turn-only-partial', step: 'turn-only-partial:s1',
      session: 'sess-only-partial', ts: 1_780_000_033_000,
    });
    const line = JSON.stringify(record);
    await fs.writeFile(logFile, line.slice(0, 20), 'utf-8');

    const input = new QoderCnTraceInput({
      stateStore: stateStore as any,
      logDir,
      pollIntervalMs: 60_000,
    });

    expect(await (input as any).collect()).toEqual([]);
    expect(stateStore.get('qoder-cn-trace')?.lastOffset ?? 0).toBe(0);

    await fs.appendFile(logFile, `${line.slice(20)}\n`, 'utf-8');

    const second = await (input as any).collect() as AgentActivityEntry[];
    expect(second.map(e => e['gen_ai.turn.id'])).toEqual(['turn-only-partial']);
  });
});

// --- Test helpers ---

async function collectOnce(): Promise<AgentActivityEntry[]> {
  const input = new QoderCnTraceInput({
    stateStore: stateStore as any,
    logDir,
    pollIntervalMs: 60_000,
  });
  const collected: AgentActivityEntry[] = [];
  input.on('entries', (batch: AgentActivityEntry[]) => collected.push(...batch));
  await input.start();
  await input.stop();
  return collected;
}

interface BuildOpts {
  event: 'llm.request' | 'llm.response' | 'tool.call' | 'tool.result';
  turn: string;
  step: string;
  session: string;
  ts: number;
}

function buildEntry(opts: BuildOpts): Record<string, unknown> {
  return {
    'event.id': `${opts.turn}-${opts.event}-${opts.step}`,
    'event.name': opts.event,
    'gen_ai.session.id': opts.session,
    'gen_ai.turn.id': opts.turn,
    'gen_ai.step.id': opts.step,
    'gen_ai.agent.type': 'qoder-cn',
    'gen_ai.provider.name': 'qwen',
    'gen_ai.request.model': 'auto',
    'gen_ai.response.model': 'auto',
    time_unix_nano: `${opts.ts}000000`,
    observed_time_unix_nano: `${opts.ts}000000`,
  };
}

async function writeHookJsonl(dir: string, records: Record<string, unknown>[]): Promise<void> {
  const today = getTodayDateString();
  const logFile = path.join(dir, `qoder-cn-${today}.jsonl`);
  const lines = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  await fs.writeFile(logFile, lines, 'utf-8');
}

async function createSchema(p: string): Promise<void> {
  await execSql(p, `
    CREATE TABLE chat_message (
      id varchar(64) PRIMARY KEY,
      session_id VARCHAR(64),
      request_id VARCHAR(64),
      role VARCHAR(64),
      content TEXT,
      summary TEXT,
      summary_modified INTEGER,
      summary_trigger INTEGER DEFAULT 0,
      tool_result TEXT,
      token_info TEXT,
      model_info TEXT,
      extra TEXT DEFAULT '',
      gmt_create INTEGER
    )
  `);
  await execSql(p, `
    CREATE TABLE chat_record (
      request_id varchar(64) PRIMARY KEY,
      session_id varchar(64),
      extra TEXT DEFAULT ''
    )
  `);
}

async function insertRow(p: string, row: {
  id: string;
  session_id: string;
  request_id: string;
  role: string;
  token_info: string;
  model_info?: string;
  gmt_create: number;
}): Promise<void> {
  await execSql(
    p,
    `INSERT INTO chat_message (id, session_id, request_id, role, token_info, model_info, gmt_create)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.session_id, row.request_id, row.role, row.token_info, row.model_info ?? null, row.gmt_create],
  );
}

function execSql(dbPath: string, sql: string, params: unknown[] = []): Promise<void> {
  runSql(dbPath, sql, params);
  return Promise.resolve();
}

function cnSegmentsRoot(): string {
  return path.join(tmpHome, '.qoder-cn', 'logs', 'sessions');
}

async function writeSegments(
  root: string,
  sessionId: string,
  requestId: string,
  startTs: number,
  endTs: number,
): Promise<void> {
  const dir = path.join(root, 'Users-project', sessionId, 'segments');
  await fs.mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'model.request.started',
      request_id: requestId,
      loop_id: `loop-${requestId}`,
      ts: startTs,
    }),
    // Zero token counts on purpose: this build reports only `credits` in the
    // segment, which is why usage must come from the intercept instead.
    JSON.stringify({
      type: 'model.response.completed',
      request_id: requestId,
      loop_id: `loop-${requestId}`,
      ts: endTs,
      data: { input_tokens: 0, output_tokens: 0, model: 'qwen3-max' },
    }),
  ];
  await fs.writeFile(path.join(dir, 'segment-0.jsonl'), `${lines.join('\n')}\n`, 'utf-8');
}

async function writeCnIntercept(records: Record<string, unknown>[]): Promise<void> {
  const dir = path.join(tmpHome, '.loongsuite-pilot', 'logs');
  await fs.mkdir(dir, { recursive: true });
  const lines = records.map(r => JSON.stringify(r)).join('\n');
  await fs.writeFile(path.join(dir, 'qoderclicn-intercept.jsonl'), `${lines}\n`, 'utf-8');
}

function spanDurationMs(request: AgentActivityEntry, response: AgentActivityEntry): number {
  const requestNs = BigInt(request.time_unix_nano as string);
  const responseNs = BigInt(response.time_unix_nano as string);
  return Number((responseNs - requestNs) / 1_000_000n);
}
