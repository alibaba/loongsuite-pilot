import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { convertEventLogToReadableSpans, type EventLogRecord } from '@loongsuite/otel-util-genai';
import { QoderTraceInput } from '../../src/inputs/qoder-trace/qoder-trace-input.js';
import { QoderCnTraceInput } from '../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.js';
import { InputManager } from '../../src/core/input-manager.js';
import { StateStore } from '../../src/checkpoints/state-store.js';
import { JsonlFlusher } from '../../src/flushers/jsonl-flusher.js';
import { MultiFlusher } from '../../src/flushers/multi-flusher.js';
import { loadDatabaseSync } from '../../src/utils/node-sqlite.js';
import * as creditsReader from '../../src/inputs/qoder-trace/turn-credits-reader.js';
import { MockStateStore } from '../helpers/mock-state-store.js';
import { MockFlusher } from '../helpers/mock-flusher.js';
import { publishQoderWakeup } from '../../assets/hooks/qoder/hook-wakeup.mjs';
import type { AgentActivityEntry } from '../../src/types/index.js';

const secret = 'sk-' + 'synthetic'.repeat(4); // Construct an artificial mask fixture, never a credential.
const maskedSecret = '[APIKEY_MASKED]{sk-s' + '*'.repeat(31) + 'etic}';
const epoch = Date.now() - 60_000;
const historicalTime = (turn: number, ms: number) => new Date(epoch + turn * 10_000 + ms).toISOString();
function rows(turn: number, cli: boolean, at = historicalTime) {
  const progress = (hookEvent: string, ms: number) => ({ type: 'progress', timestamp: at(turn, ms), data: { hookEvent } });
  return [progress('UserPromptSubmit', 0),
    { type: 'user', uuid: `user-${turn}`, timestamp: at(turn, 10), ...(cli ? { entrypoint: 'cli' } : {}), message: { role: 'user', content: `prompt ${turn} ${secret}` } },
    // Native progress can arrive after its user row; it must not split the Turn.
    progress('UserPromptSubmit', 20),
    { type: 'assistant', timestamp: at(turn, 100), message: { id: `response-${turn}-0`, model: 'synthetic-model', role: 'assistant', usage: { request_id: `req-${turn}-0` }, content: [{ type: 'tool_use', id: `tool-${turn}`, name: 'Read', input: { path: secret } }], stop_reason: 'tool_use' } },
    progress('PreToolUse', 120),
    { type: 'user', timestamp: at(turn, 200), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${turn}`, content: `result ${secret}` }] } },
    progress('PostToolUse', 220),
    { type: 'assistant', timestamp: at(turn, 300), message: { id: `response-${turn}-1`, model: 'synthetic-model', role: 'assistant', usage: { request_id: `req-${turn}-1` }, content: [{ type: 'text', text: `answer ${turn} ${secret}` }], stop_reason: 'end_turn' } },
    progress('Stop', 400), { type: 'last-prompt' },
    // Real CLI 1.1.81 also persists local command envelopes as user records.
    // They must not add execution IDs or inputs between the model turns.
    ...(cli ? [{ type: 'user', entrypoint: 'cli', timestamp: at(turn, 500),
      message: { role: 'user', content: '<command-message>exit</command-message>\n<command-name>/exit</command-name>' } }] : [])];
}
const jsonl = (value: object[]) => value.map(row => JSON.stringify(row)).join('\n') + '\n';
let root: string;
let manager: InputManager | undefined;
afterEach(async () => {
  await manager?.stopAll(); manager = undefined;
  if (root) await fs.rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.skipIf(!loadDatabaseSync()).each(['qoder', 'qoder-cn'] as const)('%s desktop turn Credits', agentId => {
  it('exports a late turn charge once on the final audit response after a restart', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-turn-credits-'));
    const transcript = path.join(root, 'native.jsonl');
    const statePath = path.join(root, 'state.json');
    const dbPath = path.join(root, 'main.sqlite');
    vi.spyOn(creditsReader, 'resolveQoderTurnCreditsDbPath').mockReturnValue(dbPath);
    const Database = loadDatabaseSync()!;
    const sessionId = 'desktop-session';
    const db = new Database(dbPath);
    const flusher = new MockFlusher();
    const audit = new JsonlFlusher({ enabled: true, outputDir: path.join(root, 'audit'),
      rotateDaily: false, maxFileSizeMb: 10 });
    await audit.start();
    const wake = () => expect(publishQoderWakeup({
      session_id: sessionId, transcript_path: transcript, hook_event_name: 'Stop', cwd: root,
    }, { dataDir: root, agentId })).toBe(true);
    const now = Date.now() - 2500;
    const desktopRows = (turn: number) => rows(turn, false, (t, ms) => new Date(now + t * 1000 + ms).toISOString())
      .map(row => {
        if (row.type === 'user' && 'uuid' in row) {
          return { ...row, sessionId, requestSetId: `turn-${turn}`, businessIdentity: { product: 'app' } };
        }
        if (row.type === 'assistant') {
          const step = row.message?.id?.endsWith('-0') ? 0 : 1;
          return { ...row, message: { ...row.message, usage: {
            input_tokens: 100 + 20 * turn + 10 * step, output_tokens: 10 + 2 * turn + step,
          } } };
        }
        return row;
      }).flatMap(row => row.type === 'assistant' && row.message?.id?.endsWith('-1')
        ? [row, { ...row, message: { ...row.message, content: [] } }]
        : [row]);
    const start = async () => {
      const stateStore = new StateStore(statePath);
      await stateStore.load();
      const Ctor = agentId === 'qoder' ? QoderTraceInput : QoderCnTraceInput;
      const input = new Ctor({ stateStore, dataDir: root, logDir: path.join(root, 'history'), pollIntervalMs: 60_000 });
      vi.spyOn(input as any, 'readIdeSqliteTokens').mockResolvedValue({ rows: [], matchedDbPath: null });
      vi.spyOn(input as any, 'readCliIntercept').mockResolvedValue({ systemPrompt: null, tokens: [] });
      vi.spyOn(input as any, 'readCliSegments').mockResolvedValue([]);
      manager = new InputManager();
      manager.setFlusher(new MultiFlusher([flusher, audit]));
      manager.registerInput(input);
      await input.start();
      await (input as any).cyclePromise;
      return input;
    };

    try {
      db.exec(`CREATE TABLE chat_session_messages (
        session_id TEXT, turn_id TEXT, turn_credits_request_set_id TEXT,
        role TEXT, status TEXT, turn_credits REAL)`);
      const addCharge = db.prepare("INSERT INTO chat_session_messages VALUES (?, ?, ?, 'assistant', 'completed', ?)");
      addCharge.run(sessionId, 'turn-0', 'previous-request', 12);
      addCharge.run('another-session', 'turn-0', 'turn-0', 8);
      addCharge.run(sessionId, 'turn-1', 'turn-1', 0);
      const first = desktopRows(0);
      await fs.writeFile(transcript, jsonl(first.slice(0, 2)));
      wake();
      // The next prompt closes the first turn before its debit is written.
      await fs.appendFile(transcript, jsonl([...first.slice(2, -1), ...desktopRows(1)]));
      wake();
      await start();
      expect(flusher.batchCalls).toEqual([]);
      await manager!.stopAll();
      expect(await fs.readFile(statePath, 'utf8')).toContain('"pendingCreditClose": "next-prompt"');

      addCharge.run(sessionId, 'turn-0', 'turn-0', 0.31);
      const input = await start();
      const entries = flusher.batchCalls.flat();
      const openers = entries.filter(row => row['gen_ai.turn.start'] === true);
      const responses = entries.filter(row => row['event.name'] === 'llm.response');
      expect(responses.map(row => [row['gen_ai.response.id'], row['gen_ai.usage.input_tokens'],
        row['gen_ai.usage.output_tokens']])).toEqual([
        ['response-0-0', 100, 10], ['response-0-1', 110, 11],
        ['response-1-0', 120, 12], ['response-1-1', 130, 13],
      ]);
      const charged = entries.filter(row => row['gen_ai.usage.credits.amount'] !== undefined);
      expect(charged).toEqual([responses[1], responses[3]]);
      expect(charged.map(row => row['gen_ai.turn.id'])).toEqual(openers.map(row => row['gen_ai.turn.id']));
      expect(charged.map(row => row['gen_ai.usage.credits.amount'])).toEqual([0.31, 0]);
      expect(charged.map(row => row['gen_ai.usage.credits.scope'])).toEqual(['turn', 'turn']);
      expect(charged[0]['gen_ai.usage.credits.billable']).toBe(true);
      expect(charged[1]).not.toHaveProperty('gen_ai.usage.credits.billable');
      expect(entries.filter(row => !charged.includes(row)).every(row =>
        row['gen_ai.usage.credits.billable'] === undefined && row['gen_ai.usage.credits.scope'] === undefined)).toBe(true);
      expect(new Set(entries.map(row => row['event.id'])).size).toBe(entries.length);

      // A repeated Stop after the durable turn cursor has advanced adds no audit carrier.
      await manager!.stopAll();
      wake();
      const resumed = await start();
      expect(flusher.batchCalls.flat()).toHaveLength(entries.length);

      addCharge.run(sessionId, 'turn-2', 'turn-2', 0.42);
      const noResponse = desktopRows(2).filter(row => (row.type === 'user' && 'uuid' in row)
        || row.type === 'last-prompt');
      await fs.appendFile(transcript, jsonl(noResponse));
      wake();
      await (resumed as any).runCycle();
      const after = flusher.batchCalls.flat();
      expect(after.slice(entries.length).filter(row => row['event.name'] === 'llm.response')).toEqual([]);
      expect(after.slice(entries.length).filter(row => row['gen_ai.usage.credits.amount'] !== undefined))
        .toEqual([expect.objectContaining({ 'event.name': 'other', 'gen_ai.usage.credits.amount': 0.42 })]);

      await audit.flush();
      const outputAgent = responses[0]['gen_ai.agent.type'];
      const written = (await fs.readFile(path.join(root, 'audit', outputAgent + '-all.jsonl'), 'utf8'))
        .trim().split('\n').map(line => JSON.parse(line) as AgentActivityEntry);
      const auditResponses = written.filter(row => row['event.name'] === 'llm.response');
      expect(auditResponses.map(row => [row['gen_ai.response.id'], row['gen_ai.usage.input_tokens'],
        row['gen_ai.usage.output_tokens'], row['gen_ai.usage.credits.amount'],
        row['gen_ai.usage.credits.billable'], row['gen_ai.usage.credits.scope']])).toEqual([
        ['response-0-0', 100, 10, undefined, undefined, undefined],
        ['response-0-1', 110, 11, 0.31, true, 'turn'],
        ['response-1-0', 120, 12, undefined, undefined, undefined],
        ['response-1-1', 130, 13, 0, undefined, 'turn'],
      ]);
      expect(new Set(auditResponses.map(row => row['event.id'])).size).toBe(4);
    } finally {
      db.close();
      await audit.shutdown();
    }
  });
});

describe.each(['qoder', 'qoder-cn'] as const)('%s native transcript to enriched output', agentId => {
  it.each([false, true])('retains exact Turn/tool/token counts across queued turns, duplicate Hooks and restart (CLI=%s)', async cli => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-native-pipeline-'));
    const transcript = path.join(root, 'native.jsonl');
    const stateStore = new MockStateStore();
    const flusher = new MockFlusher();
    const wake = () => expect(publishQoderWakeup({ session_id: 'synthetic-session', transcript_path: transcript, hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId })).toBe(true);
    await fs.writeFile(transcript, jsonl(rows(0, cli).slice(0, 2)));
    wake(); // Capture the first turn before a later turn is queued.
    await fs.appendFile(transcript, jsonl([...rows(0, cli).slice(2), ...rows(1, cli)]));
    wake();

    const createInput = () => {
      const Ctor = agentId === 'qoder' ? QoderTraceInput : QoderCnTraceInput;
      const input = new Ctor({ stateStore: stateStore as any, dataDir: root,
        logDir: path.join(root, 'custom-history'), pollIntervalMs: 60_000 });
      const sqlite = Array.from({ length: 3 }, (_, turn) => [0, 1].map(step => ({
        sessionId: 'synthetic-session', requestId: cli ? `req-${turn}-${step}` : `req-${turn}`, messageId: `response-${turn}-${step}`,
        gmtCreate: epoch + turn * 10_000 + (step === 0 ? 100 : 300), inputTokens: 100 + turn * 20 + step * 10,
        outputTokens: 10 + turn * 2 + step, cacheReadTokens: 50, model: 'synthetic-model',
      }))).flat();
      vi.spyOn(input as any, 'readIdeSqliteTokens').mockImplementation(async () => {
        const end = epoch + ((await fs.readFile(transcript, 'utf8')).includes('prompt 2') ? 30_000 : 20_000);
        return { rows: sqlite.filter(row => row.gmtCreate < end), matchedDbPath: null };
      });
      vi.spyOn(input as any, 'readCliSegments').mockResolvedValue([]);
      vi.spyOn(input as any, 'readCliIntercept').mockResolvedValue({ systemPrompt: null,
        tokens: sqlite.map(row => ({ id: row.messageId, ts: row.gmtCreate,
          promptTokens: row.inputTokens, completionTokens: row.outputTokens, cachedTokens: row.cacheReadTokens,
          reasoningTokens: 0, totalTokens: row.inputTokens + row.outputTokens })) });
      manager = new InputManager(); manager.setFlusher(flusher);
      manager.setMaskConfig({ mode: 'all', types: [] });
      manager.registerInput(input);
      return input;
    };
    let input = createInput();
    await input.start();
    await (input as any).cyclePromise;
    await vi.waitFor(() => expect(flusher.batchCalls.flat().filter(row => row['event.name'] === 'llm.response')).toHaveLength(4));
    // Duplicate observations must not re-enrich/re-emit a committed turn.
    wake();
    const queuedBeforeDuplicate = flusher.batchCalls.length;
    // Exercise the real collect -> queue -> save cycle; direct collect() leaves
    // its metadata checkpoint optimistic and does not model a durable restart.
    await (input as any).runCycle();
    expect(flusher.batchCalls.length).toBe(queuedBeforeDuplicate);
    await manager!.stopAll();
    const initial = flusher.batchCalls.flat();
    const userTexts = (event: string) => initial.filter(row => row['event.name'] === event)
      .flatMap(row => row['gen_ai.input.messages_delta'] ?? [])
      .filter(message => message.role === 'user')
      .flatMap(message => message.parts.filter(part => part.type === 'text').map(part => part.content));
    expect(userTexts('other')).toEqual([`prompt 0 ${maskedSecret}`, `prompt 1 ${maskedSecret}`]);
    expect(userTexts('llm.request')).toEqual([`prompt 0 ${maskedSecret}`, `prompt 1 ${maskedSecret}`]);
    expect(new Set(initial.map(row => row['gen_ai.turn.id'])).size).toBe(2);
    expect(initial.filter(row => row['event.name'] === 'tool.call')).toHaveLength(2);
    expect(initial.filter(row => row['event.name'] === 'tool.result')).toHaveLength(2);

    await fs.appendFile(transcript, jsonl(rows(2, cli))); wake();
    input = createInput();
    await input.start(); await manager!.stopAll();
    const entries = flusher.batchCalls.flat();
    const responses = entries.filter(row => row['event.name'] === 'llm.response');
    expect(responses).toHaveLength(6);
    expect(entries.filter(row => row['event.name'] === 'llm.request')).toHaveLength(6);
    expect(entries.filter(row => row['event.name'] === 'tool.call')).toHaveLength(3);
    expect(entries.filter(row => row['event.name'] === 'tool.result')).toHaveLength(3);
    expect(new Set(entries.map(row => row['event.id'])).size).toBe(entries.length);
    expect(new Set(entries.map(row => row.trace_id)).size).toBe(3);
    expect(responses.map(row => row['gen_ai.usage.input_tokens'])).toEqual([100, 110, 120, 130, 140, 150]);
    expect(responses.reduce((sum, row) => sum + Number(row['gen_ai.usage.output_tokens']), 0)).toBe(75);
    expect(JSON.stringify(entries)).not.toContain(secret);
    expect(JSON.stringify(entries)).toContain('[APIKEY_MASKED]');
    expect(entries.filter(row => row['event.name'] === 'tool.call').map(row => row['gen_ai.tool.call.arguments']))
      .toEqual(Array.from({ length: 3 }, () => ({ path: maskedSecret })));

    const converted = await convertEventLogToReadableSpans(entries.filter(row => row['event.name'] !== 'agent.input') as unknown as EventLogRecord[], { strict: false });
    const spans = converted.spans;
    const llms = spans.filter(span => span.attributes['gen_ai.operation.name'] === 'chat');
    const tools = spans.filter(span => span.attributes['gen_ai.operation.name'] === 'execute_tool');
    expect(llms).toHaveLength(6);
    expect(tools).toHaveLength(3);
    expect(llms.reduce((sum, span) => sum + Number(span.attributes['gen_ai.usage.input_tokens']), 0)).toBe(750);
    expect(llms.reduce((sum, span) => sum + Number(span.attributes['gen_ai.usage.output_tokens']), 0)).toBe(75);
    expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(3);
  });
});
