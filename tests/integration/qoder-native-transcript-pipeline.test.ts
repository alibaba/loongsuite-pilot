import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { convertEventLogToReadableSpans, type EventLogRecord } from '@loongsuite/otel-util-genai';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { GlobalAttributesProvider } from '../../src/normalization/global-attributes.js';
import { TraceLinker } from '../../src/core/upstream-link/trace-linker.js';
import { CorrelationStore } from '../../src/core/upstream-link/correlation-store.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { QoderTraceInput } from '../../src/inputs/qoder-trace/qoder-trace-input.js';
import { QoderCnTraceInput } from '../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.js';
import { InputManager } from '../../src/core/input-manager.js';
import { WorkspacePolicy } from '../../src/core/workspace-policy.js';
import { StateStore } from '../../src/checkpoints/state-store.js';
import { JsonlFlusher } from '../../src/flushers/jsonl-flusher.js';
import { MultiFlusher } from '../../src/flushers/multi-flusher.js';
import { loadDatabaseSync } from '../../src/utils/node-sqlite.js';
import { readQoderTurnCredits } from '../../src/inputs/qoder-trace/turn-credits-reader.js';
import * as appDiscovery from '../../src/inputs/qoder-trace/app-transcript-discovery.js';
import { MockStateStore } from '../helpers/mock-state-store.js';
import { MockFlusher } from '../helpers/mock-flusher.js';
import { MultimodalProcessor } from '../../src/multimodal/processor.js';
import { FakeUploader } from '../unit/multimodal/fake-uploader.js';
import * as fsUtils from '../../src/utils/fs-utils.js';
import { publishQoderWakeup } from '../../assets/hooks/qoder/hook-wakeup.mjs';
import type { AgentActivityEntry, MultimodalUploadMode } from '../../src/types/index.js';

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

async function collectCnCliImages(uploadMode: MultimodalUploadMode, allowedRootPaths: string[], excluded = false) {
  const uploader = new FakeUploader();
  const processor = new MultimodalProcessor('oss://test/images', uploader);
  const resolveImage = vi.spyOn(processor, 'pathToUri');
  const input = new QoderCnTraceInput({ stateStore: new MockStateStore() as any, dataDir: root,
    logDir: path.join(root, 'history'), pollIntervalMs: 60_000,
    multimodal: { enabled: true, processor, uploadMode, allowedRootPaths } });
  vi.spyOn(input as any, 'readCliSegments').mockResolvedValue([]);
  vi.spyOn(input as any, 'readCliIntercept').mockResolvedValue({ systemPrompt: null, tokens: [] });
  const flusher = new MockFlusher();
  manager = new InputManager();
  if (excluded) manager.setWorkspacePolicy(new WorkspacePolicy([root]));
  manager.setFlusher(flusher);
  manager.setMaskConfig({ mode: 'all', types: [] });
  manager.registerInput(input);
  try {
    await input.start();
    await (input as any).cyclePromise;
    await manager.stopAll();
  } finally { await processor.shutdown(); }
  return { entries: flusher.batchCalls.flat(), uploader, resolveImage };
}

it.each([
  ['input', false], ['all', false], ['none', false], ['output', false], ['input', true],
] as const)('collects Qoder CN CLI image inputs with uploadMode=%s, excluded=%s', async (uploadMode, excluded) => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-cn-images-')));
  vi.spyOn(fsUtils, 'resolveHome').mockImplementation(file => file.replace(/^~/, root));
  const sessionId = 'synthetic-session';
  const transcript = path.join(root, 'native.jsonl');
  const files = path.join(root, 'attachments');
  const cache = path.join(root, '.qoder-cn', 'tmp', 'project', 'images', sessionId);
  const attachment = path.join(files, 'with spaces.png');
  const second = path.join(files, 'second.png');
  const missing = path.join(files, 'missing.png');
  const paste = path.join(cache, '0-clipboard-123.png');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const images = [1, 2, 3].map(id => Buffer.concat([png, Buffer.of(id)]));
  await fs.mkdir(files, { recursive: true });
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(attachment, images[0]);
  await fs.writeFile(second, images[1]);
  await fs.writeFile(paste, images[2]);
  const url = 'https://example.invalid/private-image';
  const turn = (index: number) => {
    const [progress, user, ...rest] = rows(index, true);
    const common = { sessionId, promptId: 'prompt-' + index, entrypoint: 'cli' };
    const text = { type: 'text', text: index ? '[Image #0] describe' : 'compare with @' + path.join(files, 'ignored.png') };
    const content = index ? [text, { type: 'image', source: { type: 'url', url } }] : [text];
    const meta = { ...common, type: 'user', isMeta: true, parentUuid: 'env',
      message: { role: 'user', content: [{ type: 'text', text: '[Image: source: ' + paste + ', original 40x20, displayed at 20x10.]' }] } };
    const file = (filename: string) => ({ type: 'attachment', sessionId, parentUuid: user.uuid,
      attachment: { type: 'image_file', filename, url } });
    return [progress, { ...user, ...common, cwd: root, message: { role: 'user', content } },
      ...(index ? [
        { type: 'attachment', uuid: 'env', parentUuid: user.uuid, attachment: { type: 'environment' } },
        meta, meta,
      ] : [
        { ...file(attachment), uuid: 'first' },
        { type: 'attachment', sessionId, uuid: 'notes', parentUuid: 'first',
          attachment: { type: 'file', filename: path.join(files, 'notes.md'), content: 'private notes' } },
        { ...file(second), uuid: 'second', parentUuid: 'notes' },
        file(missing), file(path.join(root, 'outside.png')), file(path.join(files, 'video.mp4')),
        file(path.join(cache, '..', 'another-session', 'other.png'))]),
      ...rest];
  };
  const wake = () => expect(publishQoderWakeup({ session_id: sessionId, transcript_path: transcript,
    hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId: 'qoder-cn' })).toBe(true);
  await fs.writeFile(transcript, jsonl(turn(0)));
  wake();
  await fs.appendFile(transcript, jsonl(turn(1)));
  wake();
  const { entries, uploader, resolveImage } = await collectCnCliImages(uploadMode, [files], excluded);
  if (excluded) {
    expect(entries).toHaveLength(0);
    expect(resolveImage).not.toHaveBeenCalled();
    return;
  }
  const enabled = uploadMode === 'input' || uploadMode === 'all';
  expect(entries.filter(row => row['event.name'] === 'other')).toHaveLength(2);
  expect(uploader.items.map(item => item.data)).toEqual(enabled ? images : []);
  expect(resolveImage.mock.calls.map(([file]) => file)).toEqual(enabled ? [attachment, second, missing, paste] : []);
  const enriched = entries.filter(row => row['gen_ai.input.multimodal_metadata_delta']);
  const inputEvents = ['other', 'agent.input', 'llm.request'];
  const metadata = uploader.items.map(item => ({ uri: 'oss://test/images/' + item.targetPath }));
  const perTurn = enabled ? [metadata.slice(0, 2), metadata.slice(2)] : [];
  expect(enriched).toMatchObject(perTurn.flatMap(images => inputEvents.map(event => ({
    'event.name': event,
    'gen_ai.input.multimodal_metadata_delta': images,
  }))));
  for (const event of inputEvents) {
    const messages = entries.filter(row => row['event.name'] === event).flatMap(row => row['gen_ai.input.messages_delta'] ?? [])
      .filter(message => message.role === 'user');
    expect(messages.map(message => message.parts.map(part => part.type))).toEqual(
      enabled ? [['text', 'uri', 'uri'], ['text', 'uri']] : [['text'], ['text']]);
  }
  const serialized = JSON.stringify(entries);
  expect(serialized).toContain('[Image #0] describe');
  for (const hidden of ['agent.qoder.attachments', 'Image: source:', 'clipboard-123', 'with spaces.png',
    'second.png', 'notes.md', 'private notes', url]) {
    expect(serialized).not.toContain(hidden);
  }
});

it.each(['default', 'alias', 'target'])('checks redirected Qoder CN CLI image directories with %s roots', async mode => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-cn-links-')));
  const home = path.join(root, 'home');
  const target = path.join(root, 'storage');
  const sessionId = 'session';
  const cache = path.join('.qoder-cn', 'tmp', 'project', 'images', sessionId);
  await fs.mkdir(path.join(target, cache), { recursive: true });
  await fs.symlink(target, home, process.platform === 'win32' ? 'junction' : 'dir');
  vi.spyOn(fsUtils, 'resolveHome').mockImplementation(file => file.replace(/^~/, home));
  const attachment = path.join(home, 'image.png');
  const paste = path.join(home, cache, 'paste.png');
  const images = [1, 2].map(id => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, id]));
  await fs.writeFile(attachment, images[0]);
  await fs.writeFile(paste, images[1]);
  const [progress, user, ...rest] = rows(0, true);
  const prompt = { ...user, sessionId, promptId: 'p', cwd: root, message: { role: 'user',
    content: [{ type: 'text', text: 'compare' }, { type: 'image' }] } };
  const transcript = path.join(root, 'native.jsonl');
  await fs.writeFile(transcript, jsonl([progress, prompt,
    { type: 'attachment', sessionId, parentUuid: user.uuid, attachment: { type: 'image_file', filename: attachment } },
    { ...prompt, uuid: 'meta', isMeta: true, message: { role: 'user', content: `[Image: source: ${paste}]` } },
    ...rest]));
  expect(publishQoderWakeup({ session_id: sessionId, transcript_path: transcript,
    hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId: 'qoder-cn' })).toBe(true);
  const roots = mode === 'default' ? [] : [mode === 'alias' ? home : target];
  const { uploader } = await collectCnCliImages('input', roots);
  expect(uploader.items.map(item => item.data)).toEqual(mode === 'default' ? [] : images);
});

it('exports a resumed Qoder CLI turn after restart without a forced flush', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-resume-'));
  const transcript = path.join(root, 'native.jsonl');
  const sessionId = 'synthetic-session';
  const spans: ReadableSpan[] = [];
  const otlp = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'qoder-resume',
    endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }] }, undefined,
  () => ({ export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} }));
  const scan = async () => {
    const stateStore = new StateStore(path.join(root, 'state.json'));
    await stateStore.load();
    manager = new InputManager();
    manager.setFlusher(otlp);
    manager.setMaskConfig({ mode: 'all', types: [] });
    const input = new QoderTraceInput({ dataDir: root, stateStore, logDir: path.join(root, 'history'), pollIntervalMs: 60_000 });
    manager.registerInput(input);
    await input.start();
    await (input as any).cyclePromise;
    await manager.stopAll();
    await stateStore.save();
  };
  const wake = () => expect(publishQoderWakeup({ session_id: sessionId, transcript_path: transcript,
    hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId: 'qoder' })).toBe(true);
  const [progress, prompt, ...rest] = rows(0, true);
  try {
    await fs.writeFile(transcript, jsonl([progress, { ...prompt, sessionId },
      { type: 'assistant', sessionId, uuid: 'partial', timestamp: historicalTime(0, 50), message: { id: 'partial-response',
        model: 'synthetic-model', role: 'assistant', content: [{ type: 'thinking', thinking: 'partial' }],
        stop_reason: 'max_tokens', usage: { input_tokens: 101, output_tokens: 11 } } },
      { type: 'last-prompt', sessionId }]));
    wake(); await scan();
    expect(spans).toHaveLength(0);
    await fs.appendFile(transcript, jsonl([{ type: 'user', sessionId, uuid: 'resume', parentUuid: 'partial',
      timestamp: historicalTime(0, 70), isMeta: true, message: { role: 'user', content: `Output token limit hit. Resume directly — no apology or recap.\n${secret}` } }, ...rest]));
    wake(); await scan(); await scan();
    // flush() would also export a truncated prefix ending in max_tokens.
    const byKind = (kind: string) => spans.filter(span => span.attributes['gen_ai.span.kind'] === kind);
    expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
    expect(byKind('ENTRY')).toHaveLength(1);
    expect(byKind('LLM')).toHaveLength(3);
    expect(byKind('TOOL').map(span => span.attributes['gen_ai.tool.call.id'])).toEqual(['tool-0']);
    expect(byKind('ENTRY')[0].attributes['gen_ai.input.messages']).not.toContain('Output token limit');
    expect(byKind('ENTRY')[0].attributes['gen_ai.output.messages']).toContain('answer 0');
    const resumed = byKind('LLM').find(span => span.attributes['gen_ai.response.id'] === 'response-0-0');
    expect(resumed?.attributes['gen_ai.input.messages']).toContain('Output token limit');
    expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain(secret);
  } finally { await otlp.shutdown(); }
});

it.skipIf(!loadDatabaseSync())('skips ambiguous, invalid and unindexed desktop charges without waiting', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-credits-schema-'));
  const file = path.join(root, 'main.sqlite');
  const Database = loadDatabaseSync()!;
  const db = new Database(file);
  const read = () => readQoderTurnCredits(file, 'session', 'turn');
  try {
    db.exec(`CREATE TABLE chat_session_messages (session_id TEXT, turn_id TEXT, turn_credits_request_set_id TEXT,
      role TEXT, status TEXT, turn_credits REAL);
      INSERT INTO chat_session_messages VALUES ('session', 'turn', 'turn', 'assistant', 'completed', 0.25)`);
    expect(await read()).toBeUndefined();
    db.exec('CREATE INDEX chat_session_messages_turn_sequence ON chat_session_messages(session_id, turn_id)');
    expect(await read()).toBe(0.25);
    db.exec('INSERT INTO chat_session_messages SELECT * FROM chat_session_messages');
    expect(await read()).toBeUndefined();
    db.exec('DELETE FROM chat_session_messages WHERE rowid = 2; UPDATE chat_session_messages SET turn_credits = -10');
    expect(await read()).toBeUndefined();
    db.exec("UPDATE chat_session_messages SET status = 'streaming', turn_credits = 0.25");
    expect(await read()).toBeNull();
  } finally { db.close(); }
});

describe.skipIf(!loadDatabaseSync()).each(['qoder', 'qoder-cn'] as const)('%s desktop turn Credits', agentId => {
  it('exports a late turn charge once on the final audit response after a restart', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-turn-credits-'));
    const transcript = path.join(root, 'native.jsonl');
    const statePath = path.join(root, 'state.json');
    const dbPath = path.join(root, 'main.sqlite');
    vi.spyOn(appDiscovery, 'resolveQoderDesktopDbPath').mockReturnValue(dbPath);
    const Database = loadDatabaseSync()!;
    const sessionId = 'desktop-session';
    const db = new Database(dbPath);
    const flusher = new MockFlusher();
    const audit = new JsonlFlusher({ enabled: true, outputDir: path.join(root, 'audit'),
      rotateDaily: false, maxFileSizeMb: 10 });
    await audit.start();
    const wake = (requestSetId?: string) => expect(publishQoderWakeup({
      session_id: sessionId, transcript_path: transcript, hook_event_name: 'Stop', cwd: root,
      ...(requestSetId ? { request_set_id: requestSetId } : {}),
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
        role TEXT, status TEXT, turn_credits REAL);
        CREATE INDEX chat_session_messages_turn_sequence ON chat_session_messages(session_id,turn_id)`);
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
      expect(await fs.readFile(statePath, 'utf8')).toContain('"terminalSource": "next-prompt"');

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
      // A reply-less seal needs a terminal witness for this specific request.
      wake('turn-2');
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

async function setupCnIdePipeline(enabled = true) {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cn-ide-pipeline-')));
  vi.spyOn(fsUtils, 'resolveHome').mockImplementation(file => file.replace(/^~/, root));
  const session = 'synthetic-session';
  const transcript = path.join(root, 'native.jsonl');
  const cache = path.join(root, 'images');
  const appData = process.platform === 'win32' ? root :
    path.join(root, process.platform === 'darwin' ? 'Library/Application Support' : '.config');
  const dbDir = path.join(appData, 'QoderCN', 'SharedClientCache', 'cache', 'db');
  await fs.mkdir(dbDir, { recursive: true });
  await fs.mkdir(cache);
  const image = path.join(cache, 'paste.png');
  const second = path.join(cache, 'second.png');
  await fs.writeFile(image, Buffer.from('89504e470d0a1a0a01', 'hex'));
  await fs.writeFile(second, Buffer.from('89504e470d0a1a0a02', 'hex'));
  const Database = loadDatabaseSync()!;
  const db = new Database(path.join(dbDir, 'local.db'));
  const flusher = new MockFlusher();
  const uploaders: FakeUploader[] = [];
  const wake = () => expect(publishQoderWakeup({ session_id: session, transcript_path: transcript,
    hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId: 'qoder-cn' })).toBe(true);
  const notify = (event: string, id: string) => expect(publishQoderWakeup({
    session_id: session, request_set_id: id, transcript_path: transcript, hook_event_name: event, cwd: root,
  }, { dataDir: root, agentId: 'qoder-cn' })).toBe(true);

  const usage = JSON.stringify({ prompt_tokens: 17, completion_tokens: 3 });
  const start = async (late = false) => {
    const stateStore = new StateStore(path.join(root, 'state.json'));
    await stateStore.load();
    const uploader = new FakeUploader();
    uploaders.push(uploader);
    const processor = new MultimodalProcessor('oss://test/images', uploader);
    const input = new QoderCnTraceInput({ stateStore, dataDir: root, logDir: path.join(root, 'history'),
      pollIntervalMs: 60_000, multimodal: { enabled, uploadMode: 'input', processor, allowedRootPaths: [cache] } });
    if (late) {
      // The transcript is complete, but the assistant's usage (and thus its
      // request ID) only becomes visible after the initial token snapshot.
      const read = input['readIdeSqliteTokens'].bind(input);
      vi.spyOn(input as any, 'readIdeSqliteTokens').mockImplementationOnce(async () => {
        const snapshot = await read(session);
        db.prepare("UPDATE chat_message SET token_info=? WHERE role='assistant'").run(usage);
        return snapshot;
      });
    }
    manager = new InputManager();
    manager.setFlusher(flusher);
    manager.setMultimodalProcessor(processor);
    manager.setMaskConfig({ mode: 'all', types: [] });
    manager.registerInput(input);
    await input.start();
    await (input as any).cyclePromise;
    return input;
  };
  vi.stubEnv('APPDATA', root);
  db.exec(`
    CREATE TABLE chat_record(session_id TEXT, request_id varchar(64) PRIMARY KEY, extra TEXT);
    CREATE TABLE chat_message(id TEXT, session_id TEXT, request_id TEXT, role TEXT, gmt_create INTEGER,
      token_info TEXT, model_info TEXT);
  `);
  return { db, session, transcript, image, second, flusher, uploaders, usage, wake, notify, start };
}

it.skipIf(!loadDatabaseSync()).each([true, false])(
  'requires ownership beyond the assistant clock for a late CN IDE user row (current image=%s)', async current => {
    const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline();
    try {
      const id = current ? 'current' : 'previous';
      db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, id, JSON.stringify({ attachedImagePaths: [image] }));
      const message = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL)');
      message.run('u', session, id, 'user', current ? epoch : epoch - 3000);
      message.run('a', session, id, 'assistant', epoch + 100);
      await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
      notify('UserPromptSubmit', 'current');
      await fs.appendFile(transcript, jsonl([
        { type: 'progress', sessionId: session, timestamp: historicalTime(0, 0), data: { hookEvent: 'UserPromptSubmit' } },
        { type: 'user', sessionId: session, timestamp: historicalTime(0, 10), message: { role: 'user', content: 'check' } },
        { type: 'assistant', sessionId: session, timestamp: historicalTime(0, 100),
          message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
      ]));
      notify('Stop', 'current');
      await fs.appendFile(transcript, jsonl([
        { type: 'progress', sessionId: session, timestamp: historicalTime(0, 120), data: { hookEvent: 'Stop' } },
        { type: 'last-prompt' },
      ]));
      await start();
      await manager!.stopAll();
      const events = flusher.batchCalls.flat();
      const requests = events.filter(e => e['event.name'] === 'llm.request');
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('cnImageRequestId');
      expect(uploaders[0].items).toHaveLength(current ? 1 : 0);
      expect(!!requests[0]['gen_ai.input.multimodal_metadata_delta']).toBe(current);
    } finally {
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([
  { wait: 2000, pure: false, verified: true },
  { wait: 2000, pure: false, verified: false },
  { wait: 12000, pure: false, verified: true },
  { wait: 12000, pure: false, verified: false },
  { wait: 2000, pure: true, verified: true },
  { wait: 12000, pure: true, verified: true },
  { wait: 12000, pure: true, verified: false },
  { wait: 2000, pure: false, verified: true, late: 'hooks' },
  { wait: 12000, pure: false, verified: true, late: 'hooks' },
  { wait: 2000, pure: false, verified: true, late: 'native' },
  { wait: 2000, pure: false, verified: false, late: 'hooks' },
  { wait: 2000, pure: false, verified: true, late: 'missing' },
  { wait: 12000, pure: false, verified: true, late: 'missing' },
  { wait: 12000, pure: false, verified: true, late: 'wrong' },
  { wait: 12000, pure: false, verified: true, late: 'hooks', afterAssistant: true },
])('requires a verified CN IDE tool owner after approval (%o)',
  async ({ wait, pure, verified, late, afterAssistant }) => {
    const { db, session, transcript, image, flusher, uploaders, notify, wake, start } = await setupCnIdePipeline();
    try {
      db.exec('ALTER TABLE chat_message ADD COLUMN tool_result TEXT');
      db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, 'req', JSON.stringify({ attachedImagePaths: [image] }));
      const message = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL,?)');
      message.run('u', session, 'req', 'user', epoch, null);
      message.run('m1', session, 'req', 'assistant', epoch + 100, null);
      message.run('tool', session, 'req', 'tool', epoch + wait + 900, JSON.stringify({ toolCallId: verified ? 'a' : 'unrelated' }));
      message.run('m2', session, 'req', 'assistant', epoch + wait + 1600, null);
      const block = (role: string, ms: number, content: object) => ({
        type: role, sessionId: session, timestamp: historicalTime(0, ms), message: { role, content: [content] },
      });
      await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
      const paired = pure || late === 'hooks' || late === 'wrong';
      const hookId = late === 'wrong' ? 'different' : 'req';
      const userTime = afterAssistant ? 110 : late ? 10 : 2;
      if (paired) notify('UserPromptSubmit', hookId);
      await fs.appendFile(transcript, jsonl([
        ...(paired ? [{ type: 'progress', sessionId: session, timestamp: historicalTime(0, 0),
          data: { hookEvent: 'UserPromptSubmit' } }] : []),
        ...(pure ? [] : [{ ...block('user', userTime, { type: 'text', text: 'inspect' }),
          uuid: 'prompt', requestSetId: late === 'native' ? 'req' : undefined }]),
        block('assistant', wait + 105, { type: 'tool_use', name: 'Read', id: 'a', input: {} }),
        block('user', wait + 900, { type: 'tool_result', tool_use_id: 'a', content: 'result' }),
        block('assistant', wait + 1600, { type: 'text', text: 'done' }),
        { type: 'last-prompt' },
      ]));
      if (paired) notify('Stop', hookId);
      else wake();
      vi.useFakeTimers({ toFake: ['Date'] });
      const input = await start();
      vi.setSystemTime(Date.now() + 6000);
      await (input as any).runCycle();
      await manager!.stopAll();
      const requests = flusher.batchCalls.flat().filter(entry => entry['event.name'] === 'llm.request');
      const expected = verified && late !== 'missing' && late !== 'wrong' && !afterAssistant;
      expect(uploaders[0].items).toHaveLength(expected ? 1 : 0);
      if (pure && !verified) return;
      expect(requests).toHaveLength(2);
      expect(!!requests[0]['gen_ai.input.multimodal_metadata_delta']).toBe(expected);
      expect(requests[1]['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
    } finally {
      vi.useRealTimers();
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([
  { scan: 'batch' },
  { scan: 'split' },
  { scan: 'restart' },
  { scan: 'restart', progress: true },
  { scan: 'restart', lateResult: true },
  { scan: 'split', wrong: 'tool' },
  { scan: 'restart', wrong: 'request' },
  { scan: 'restart', wrong: 'missing' },
  { scan: 'batch', parallel: 'rows' },
  { scan: 'split', parallel: 'rows' },
  { scan: 'restart', parallel: 'rows', progress: true },
  { scan: 'split', parallel: 'blocks' },
  { scan: 'restart', parallel: 'rows', partial: true },
  { scan: 'split', parallel: 'blocks', earlyBytes: 65536, waitMs: 40_000 },
  { scan: 'restart', parallel: 'blocks', earlyBytes: 65537 },
  { scan: 'split', parallel: 'rows', earlyBytes: 65537 },
  { scan: 'batch', parallel: 'rows', wrong: 'second' },
])('waits for the opening CN IDE image tool to finish before settling (%o)', async scenario => {
  const { scan, progress, lateResult, wrong, parallel, partial, earlyBytes, waitMs } = scenario;
  const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline();
  const hook = (hookEvent: string, ms: number) => ({ type: 'progress', sessionId: session,
    timestamp: historicalTime(0, ms), data: { hookEvent } });
  const block = (role: string, ms: number, content: object) => ({
    type: role, sessionId: session, timestamp: historicalTime(0, ms),
    message: { role, content: Array.isArray(content) ? content : [content] },
  });
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    db.exec('ALTER TABLE chat_message ADD COLUMN tool_result TEXT');
    db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, 'picture', JSON.stringify({ attachedImagePaths: [image] }));
    const message = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL,?)');
    message.run('u', session, 'picture', 'user', epoch + 12, null);
    const calls = parallel ? ['read1', 'read2'] : ['read1'];
    const tools = calls.map(id => ({ type: 'tool_use', name: 'Read', id, input: {} }));
    // Parallel calls can occupy separate assistant rows without message IDs.
    // Complete them in reverse order to verify pairing by ID.
    const results = [...calls].reverse().map((id, i) => {
      const output = { type: 'tool_result', tool_use_id: id, content: 'result-' + id };
      const row = block('user', 20000 + i, output);
      // Count the entire JSONL record including its newline.
      if (!i && earlyBytes) output.content += 'x'.repeat(earlyBytes - Buffer.byteLength(jsonl([row])));
      return { id, ms: 20000 + i, row, output };
    });
    const expectedOutputs = results.map(r => r.output.content).reverse();
    const writeResult = ({ id, ms }: typeof results[number]) =>
      message.run('result-' + id, session, wrong === 'request' ? 'other' : 'picture', 'tool', epoch + ms,
        JSON.stringify({ toolCallId: wrong === 'tool' || (wrong === 'second' && id === 'read2') ? 'other' : id }));
    await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
    notify('UserPromptSubmit', 'picture');
    await fs.appendFile(transcript, jsonl([
      hook('UserPromptSubmit', 10),
      ...(parallel === 'rows' ? tools.map((tool, i) => block('assistant', 12100 + i * 2, tool))
        : [block('assistant', 12100, tools)]),
      ...(progress ? [hook('PreToolUse', 12200)] : []),
    ]));
    const early = partial || earlyBytes ? results.shift() : undefined;
    if (early) await fs.appendFile(transcript, jsonl([early.row]));
    const writeOpening = () => {
      message.run('m1', session, 'picture', 'assistant', epoch + 100, null);
      if (early) writeResult(early);
    };
    if (!earlyBytes) writeOpening();
    let input = scan === 'batch' ? undefined : await start();
    if (input) {
      // The tool is still running after the ordinary SQLite settling window.
      vi.setSystemTime(Date.now() + (waitMs ?? (parallel ? 10_000 : 6000)));
      if (scan === 'restart') {
        await manager!.stopAll();
        input = await start();
      }
      await (input as any).runCycle();
      expect(flusher.batchCalls.flat()).toEqual([]);
      expect(uploaders.flatMap(u => u.items)).toEqual([]);
    }
    if (earlyBytes) writeOpening(); // SQLite catches up after the settling window.
    const commitResult = () => {
      results.forEach(writeResult);
      message.run('m2', session, 'picture', 'assistant', epoch + 21000, null);
    };
    if (!lateResult && wrong !== 'missing') commitResult();
    await fs.appendFile(transcript, jsonl([
      ...results.map(result => result.row),
      block('assistant', 21000, { type: 'text', text: 'done' }),
      hook('Stop', 21100),
    ]));
    notify('Stop', 'picture');
    if (wrong) {
      await fs.appendFile(transcript, jsonl([
        block('user', 22000, { type: 'text', text: 'next' }),
        block('assistant', 22100, { type: 'text', text: 'next answer' }), hook('Stop', 22200),
        ...(wrong === 'missing' ? [{ type: 'last-prompt' }] : []),
      ]));
      notify('Stop', 'next');
    }
    input ??= await start();
    await (input as any).runCycle();
    if (lateResult || wrong === 'missing') {
      expect(flusher.batchCalls.flat()).toEqual([]);
      await manager!.stopAll();
      if (lateResult) commitResult();
      input = await start();
    }
    vi.setSystemTime(Date.now() + 6000);
    await (input as any).runCycle();
    const events = flusher.batchCalls.flat();
    const byName = (name: string) => events.filter(e => e['event.name'] === name);
    const requests = byName('llm.request'), replies = byName('llm.response');
    expect(requests).toHaveLength(wrong ? 1 : 2);
    expect(replies.map(e => e['gen_ai.step.id'])).toEqual(requests.map(e => e['gen_ai.step.id']));
    expect(JSON.stringify(replies.at(-1)?.['gen_ai.output.messages'])).toContain(wrong ? 'next answer' : 'done');
    expect(new Set(events.map(e => e['gen_ai.turn.id'])).size).toBe(1);
    expect(requests.map(e => !!e['gen_ai.input.multimodal_metadata_delta'])).toEqual(wrong ? [false] : [true, false]);
    expect(events.filter(e => e['gen_ai.turn.end'])).toEqual([replies.at(-1)]);
    expect(new Set(events.map(e => e['event.id'])).size).toBe(events.length);
    for (const name of ['tool.call', 'tool.result']) {
      expect(byName(name).map(e => e['gen_ai.tool.call.id'])).toEqual(wrong ? [] : calls);
      expect(byName(name).every(e => e['gen_ai.step.id'] === requests[0]['gen_ai.step.id'])).toBe(true);
    }
    expect(byName('tool.result').map(e => e['gen_ai.tool.call.result'])).toEqual(wrong ? [] : expectedOutputs);
    notify('Stop', 'picture');
    vi.setSystemTime(Date.now() + 6000);
    await (input as any).runCycle();
    expect(flusher.batchCalls.flat()).toHaveLength(events.length);
    expect(uploaders.flatMap(u => u.items.map(item => item.data))).toEqual(wrong ? [] : [await fs.readFile(image)]);
  } finally {
    vi.useRealTimers();
    db.close();
    vi.unstubAllEnvs();
  }
});

it.skipIf(!loadDatabaseSync()).each(['sqlite', 'stop', 'missing'])(
  'bounds unreadable CN IDE tool lookahead across polls and restart (evidence at deadline: %s)', async evidence => {
    const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline();
    const hook = (hookEvent: string, ms: number) => ({ type: 'progress', sessionId: session,
      timestamp: historicalTime(0, ms), data: { hookEvent } });
    const message = (role: string, ms: number, ...content: object[]) => ({
      type: role, sessionId: session, timestamp: historicalTime(0, ms), message: { role, content },
    });
    const result = (id: string, ms: number, content: string) =>
      message('user', ms, { type: 'tool_result', tool_use_id: id, content });
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      const observed = Date.now();
      db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, 'picture', JSON.stringify({ attachedImagePaths: [image] }));
      const insert = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL)');
      insert.run('u', session, 'picture', 'user', epoch + 12);
      await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
      notify('UserPromptSubmit', 'picture');
      const calls = ['a', 'b'].map(id => ({ type: 'tool_use', name: 'Read', id, input: {} }));
      // A partial write makes the tail unreadable. Completing the line proves
      // a tool is still running but must not reset the original deadline.
      await fs.appendFile(transcript, jsonl([
        hook('UserPromptSubmit', 10), message('assistant', 100, ...calls), result('b', 200, 'small'),
      ]).slice(0, -1));
      const first = await start();
      vi.setSystemTime(observed + 10_000);
      await fs.appendFile(transcript, '\n');
      await (first as any).runCycle();
      await manager!.stopAll();
      const input = await start();
      const poll = async (ms: number) => {
        vi.setSystemTime(observed + ms);
        await (input as any).runCycle();
      };
      // The native Stop is beyond the peek limit. The next request's
      // external Stop must not release the image candidate.
      await fs.appendFile(transcript, jsonl([
        result('a', 300, 'x'.repeat(65536)), message('assistant', 400, { type: 'text', text: 'image answer' }),
        hook('Stop', 410), message('user', 500, { type: 'text', text: 'next' }),
        message('assistant', 600, { type: 'text', text: 'next answer' }), hook('Stop', 610),
      ]));
      notify('Stop', 'next');
      await poll(20_000);
      await poll(29_999);
      expect(flusher.batchCalls.flat()).toHaveLength(0);
      const complete = () => insert.run('m1', session, 'picture', 'assistant', epoch + 100);
      if (evidence === 'sqlite') complete();
      if (evidence === 'stop') notify('Stop', 'picture');
      await poll(30_000);
      if (evidence === 'stop') {
        expect(flusher.batchCalls.flat()).toHaveLength(0);
        complete();
        await poll(31_000);
      }
      await poll(36_000);
      const events = flusher.batchCalls.flat();
      const replies = events.filter(e => e['event.name'] === 'llm.response');
      expect(replies).toHaveLength(evidence === 'missing' ? 1 : 3);
      expect(JSON.stringify(replies.at(-1)?.['gen_ai.output.messages'])).toContain('next answer');
      expect(events.filter(e => e['gen_ai.turn.end'])).toHaveLength(evidence === 'missing' ? 1 : 2);
      expect(uploaders.flatMap(u => u.items)).toHaveLength(evidence === 'missing' ? 0 : 1);
    } finally {
      vi.useRealTimers();
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([
  { scan: 'batch', end: 'StopFailure' },
  { scan: 'split', end: 'StopFailure' },
  { scan: 'restart', end: 'StopFailure' },
  { scan: 'batch', end: 'StopFailure', native: 'before' },
  { scan: 'batch', end: 'StopFailure', native: 'after' },
  { scan: 'batch', end: 'StopFailure', tool: true },
  { scan: 'batch', end: 'Stop' },
  { scan: 'batch', end: 'StopFailure', native: 'before', noId: true, disabled: true },
  { scan: 'batch', end: 'StopFailure', native: 'before', noId: true },
  { scan: 'split', end: 'StopFailure', native: 'before', noId: true },
  { scan: 'restart', end: 'StopFailure', native: 'before', noId: true },
  { scan: 'batch', end: 'Stop', native: 'before', noId: true },
  { scan: 'restart', end: 'StopFailure', native: 'before', noId: true, tool: true },
])('keeps a late CN IDE submit on its existing request (%o)', async ({ scan, end, native, tool, noId, disabled }) => {
  const { db, session, transcript, flusher, uploaders, notify, start } = await setupCnIdePipeline(!disabled);
  const progress = (hookEvent: string, ms: number) => ({ type: 'progress', sessionId: session,
    timestamp: historicalTime(0, ms), data: { hookEvent } });
  const message = (role: string, ms: number, content: object, id?: string) => ({
    type: role, sessionId: session, timestamp: historicalTime(0, ms), message: { role, id, content: [content] },
  });
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
    if (noId) notify('SessionStart', '');
    await fs.appendFile(transcript, jsonl([
      { ...message('user', 10, { type: 'text', text: 'original question' }), uuid: 'prompt', requestSetId: noId ? undefined : 'req' },
      ...(native === 'before' ? [progress(end, 15)] : []),
    ]));
    notify('UserPromptSubmit', 'req');
    await fs.appendFile(transcript, jsonl([progress('UserPromptSubmit', 20)]));
    const first = scan === 'batch' ? undefined : await start();
    if (scan === 'restart') await manager!.stopAll();
    await fs.appendFile(transcript, jsonl([
      ...(tool ? [
        message('assistant', 100, { type: 'tool_use', name: 'Read', id: 'call', input: {} }, 'opening'),
        message('user', 200, { type: 'tool_result', tool_use_id: 'call', content: 'tool output' }),
      ] : []),
      message('assistant', 300, { type: 'text', text: 'original answer' }, 'answer'),
    ]));
    notify(end, 'req');
    if (native === 'after') await fs.appendFile(transcript, jsonl([progress('StopFailure', 310)]));
    const input = first && scan !== 'restart' ? first : await start();
    await (input as any).runCycle();
    vi.setSystemTime(Date.now() + 6000);
    await (input as any).runCycle();
    const delivered = flusher.batchCalls.flat().length;
    notify(end, 'req');
    vi.setSystemTime(Date.now() + 6000);
    await (input as any).runCycle();
    const events = flusher.batchCalls.flat();
    expect(events).toHaveLength(delivered);
    const byName = (name: string) => events.filter(e => e['event.name'] === name);
    const requests = byName('llm.request'), replies = byName('llm.response');
    expect(requests).toHaveLength(tool ? 2 : 1);
    expect(JSON.stringify(requests[0]['gen_ai.input.messages_delta'])).toContain('original question');
    expect(replies.map(e => e['gen_ai.response.id'])).toEqual(tool ? ['opening', 'answer'] : ['answer']);
    expect(JSON.stringify(replies.at(-1)?.['gen_ai.output.messages'])).toContain('original answer');
    expect(replies.map(e => e['gen_ai.step.id'])).toEqual(requests.map(e => e['gen_ai.step.id']));
    expect(new Set(events.map(e => e['gen_ai.turn.id'])).size).toBe(1);
    expect(events.filter(e => e['gen_ai.turn.end'])).toEqual([replies.at(-1)]);
    expect(replies.at(-1)?.['error.type']).toBe(end === 'StopFailure' ? 'qoder.turn_failed' : undefined);
    if (end === 'StopFailure') expect(replies.at(-1)?.['gen_ai.response.finish_reasons']).toEqual(['error']);
    for (const name of ['tool.call', 'tool.result']) {
      expect(byName(name).map(e => e['gen_ai.tool.call.id'])).toEqual(tool ? ['call'] : []);
    }
    expect(uploaders.flatMap(u => u.items)).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    db.close();
    vi.unstubAllEnvs();
  }
});

it.skipIf(!loadDatabaseSync()).each([
  ...['batch', 'split', 'restart'].flatMap(scan => [true, false].flatMap(native =>
    [true, false].map(enabled => ({ scan, native, enabled, picture: false })))),
  { scan: 'batch', native: true, enabled: true, picture: true },
  { scan: 'restart', native: false, enabled: true, picture: true },
])('distinguishes a late CN IDE submit after a tool result from a new image turn (%o)',
  async ({ scan, native, enabled, picture }) => {
    const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline(enabled);
    const progress = (hookEvent: string, ms: number) => ({ type: 'progress', sessionId: session,
      timestamp: historicalTime(0, ms), data: { hookEvent } });
    const message = (role: string, ms: number, content: object, id?: string) => ({
      type: role, sessionId: session, timestamp: historicalTime(0, ms), message: { role, id, content: [content] },
    });
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      const record = db.prepare('INSERT INTO chat_record VALUES (?,?,?)');
      const insert = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL)');
      record.run(session, 'req', JSON.stringify({ attachedImagePaths: [] }));
      insert.run('user', session, 'req', 'user', epoch + 10);
      insert.run('open', session, 'req', 'assistant', epoch + 100);
      insert.run('result', session, 'req', 'tool', epoch + 200);
      await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
      notify('SessionStart', '');
      // No requestSetId or earlier submit identifies the active text request.
      await fs.appendFile(transcript, jsonl([
        message('user', 10, { type: 'text', text: 'original question' }),
        message('assistant', 100, { type: 'tool_use', name: 'Read', id: 'read1', input: {} }, 'open'),
        message('user', 200, { type: 'tool_result', tool_use_id: 'read1', content: 'tool output' }),
        ...(native ? [progress('Stop', 210)] : []),
      ]));
      if (!native) notify('Stop', 'req');
      const id = picture ? 'picture' : 'req';
      notify('UserPromptSubmit', id);
      await fs.appendFile(transcript, jsonl([progress('UserPromptSubmit', 220)]));
      const first = scan === 'batch' ? undefined : await start();
      if (scan === 'restart') await manager!.stopAll();
      if (picture) {
        record.run(session, id, JSON.stringify({ attachedImagePaths: [image] }));
        insert.run('picture-user', session, id, 'user', epoch + 222);
      }
      insert.run('final', session, id, 'assistant', epoch + 300);
      await fs.appendFile(transcript, jsonl([message('assistant', 300, { type: 'text', text: 'final answer' }, 'final')]));
      if (picture) notify('Stop', id);
      const input = first && scan !== 'restart' ? first : await start();
      await (input as any).runCycle();
      vi.setSystemTime(Date.now() + 6000);
      await (input as any).runCycle();
      const events = flusher.batchCalls.flat();
      const byName = (name: string) => events.filter(e => e['event.name'] === name);
      const requests = byName('llm.request'), replies = byName('llm.response');
      expect(replies.map(e => e['gen_ai.response.id'])).toEqual(['open', 'final']);
      if (!picture) {
        expect(events).toHaveLength(8); // Seven native events plus agent.input.
        expect(JSON.stringify(requests[1]['gen_ai.input.messages_delta'])).toContain('tool output');
      }
      expect(replies.map(e => e['gen_ai.step.id'])).toEqual(requests.map(e => e['gen_ai.step.id']));
      expect(new Set(requests.map(e => e['gen_ai.step.id'])).size).toBe(2);
      expect(new Set(events.map(e => e['gen_ai.turn.id'])).size).toBe(picture ? 2 : 1);
      expect(events.filter(e => e['gen_ai.turn.end'])).toEqual(picture ? replies : [replies[1]]);
      expect(JSON.stringify(requests[0]['gen_ai.input.messages_delta'])).toContain('original question');
      expect(JSON.stringify(replies[1]['gen_ai.output.messages'])).toContain('final answer');
      for (const name of ['tool.call', 'tool.result']) {
        expect(byName(name).map(e => [e['gen_ai.tool.call.id'], e['gen_ai.step.id']]))
          .toEqual([['read1', requests[0]['gen_ai.step.id']]]);
      }
      expect(byName('tool.result')[0]['gen_ai.tool.call.result']).toBe('tool output');
      expect(requests.map(e => !!e['gen_ai.input.multimodal_metadata_delta'])).toEqual([false, picture]);
      expect(uploaders.flatMap(u => u.items)).toHaveLength(picture ? 1 : 0);
    } finally {
      vi.useRealTimers();
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([
  { split: false, submit: 'picture', late: false },
  { split: true, submit: 'picture', late: false },
  { split: false, submit: 'picture', late: true },
  { split: true, submit: 'picture', late: true },
  { split: false, submit: 'picture', late: false, externalStop: 'text' },
  { split: true, submit: 'picture', late: false, externalStop: 'text' },
  { split: false, submit: 'picture', late: false, externalStop: 'unrelated' },
  { split: true, submit: 'picture', late: false, externalStop: 'unrelated' },
  { split: false, submit: 'picture', late: false, externalStop: 'text', history: true },
  { split: true, submit: 'picture', late: false, externalStop: 'text', history: true },
  { split: true, submit: 'picture', late: true, externalStop: 'text', history: true },
  { split: false, submit: 'picture', late: false, externalStop: 'older', history: true },
  { split: false, submit: 'picture', late: false, pictureStop: 'external' },
  { split: true, submit: 'picture', late: false, pictureStop: 'external' },
  { split: true, submit: 'picture', late: true, pictureStop: 'external' },
  { split: true, submit: 'picture', late: false, pictureStop: 'late' },
  { split: false, submit: 'picture', late: false, pictureStop: 'wrong' },
  { split: false, submit: 'picture', late: false, lateTextSubmit: true },
  { split: true, submit: 'picture', late: true, lateTextSubmit: true },
  { split: false, submit: 'unrelated', late: false },
  { split: true, submit: 'unrelated', late: false },
])('requires matching CN IDE evidence to start a turn without a user row (%o)',
  async ({ split, submit, late, externalStop, history, pictureStop, lateTextSubmit }) => {
    const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline();
    const append = async (turn: number, id: string) => {
      const picture = id === 'picture';
      const time = (ms: number) => historicalTime(turn, ms);
      const message = db.prepare('INSERT INTO chat_message VALUES (?, ?, ?, ?, ?, NULL, NULL)');
      message.run('u-' + id, session, id, 'user', Date.parse(time(12)));
      if (!picture || !late) message.run('a-' + id, session, id, 'assistant', Date.parse(time(100)));
      db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, id,
        JSON.stringify({ attachedImagePaths: picture ? [image] : [] }));
      await fs.appendFile(transcript, jsonl([{ type: 'session_meta', sessionId: session, timestamp: time(0) }]));
      if (!picture && lateTextSubmit) {
        notify('SessionStart', '');
        await fs.appendFile(transcript, jsonl([
          { type: 'user', sessionId: session, timestamp: time(12), message: { role: 'user', content: id } },
          { type: 'progress', sessionId: session, timestamp: time(15), data: { hookEvent: 'StopFailure' } },
        ]));
      }
      notify('UserPromptSubmit', picture ? submit : id);
      // Qoder CN IDE 1.46.0 writes the submit progress directly before the
      // assistant for image-only prompts. Neither row has a requestSetId.
      await fs.appendFile(transcript, jsonl([
        { type: 'progress', sessionId: session, timestamp: time(!picture && lateTextSubmit ? 20 : 10),
          data: { hookEvent: 'UserPromptSubmit' } },
        ...(!picture && !lateTextSubmit ? [{ type: 'user', sessionId: session, timestamp: time(13), message: { role: 'user', content: id } }] : []),
        { type: 'assistant', sessionId: session, timestamp: time(100),
          message: { role: 'assistant', content: [{ type: 'text', text: id + ' reply' }] } },
      ]));
      // Some clients publish Stop without a corresponding progress row.
      if (!picture && lateTextSubmit) return notify('StopFailure', id);
      if (externalStop && id === 'text') return notify('Stop', externalStop);
      if (picture && pictureStop) {
        if (pictureStop !== 'late') notify('Stop', pictureStop === 'wrong' ? 'text' : id);
        return;
      }
      notify('Stop', id);
      await fs.appendFile(transcript, jsonl([
        { type: 'progress', sessionId: session, timestamp: time(120), data: { hookEvent: 'Stop' } },
      ]));
    };
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      if (history) await append(-1, 'older');
      await append(0, 'text');
      if (!split) await append(1, 'picture');
      const input = await start();
      const restoreAssistant = () => db.prepare('INSERT INTO chat_message VALUES (?, ?, ?, ?, ?, NULL, NULL)')
        .run('a-picture', session, 'picture', 'assistant', Date.parse(historicalTime(1, 100)));
      if (late && !split) restoreAssistant();
      vi.setSystemTime(Date.now() + 6000);
      await (input as any).runCycle();
      if (split) {
        await append(1, 'picture');
        await (input as any).runCycle();
      }
      await manager!.stopAll();
      if (late && split) restoreAssistant();
      // The final turn may still be waiting for a stable EOF at restart.
      vi.setSystemTime(Date.now() + 6000);
      const resumed = await start();
      if (pictureStop === 'late' || pictureStop === 'wrong') {
        // An idle EOF or an older request's Stop cannot finish the picture turn.
        vi.setSystemTime(Date.now() + 60_000);
        await (resumed as any).runCycle();
        expect(flusher.batchCalls.flat().filter(e => e['event.name'] === 'llm.response')).toHaveLength(1);
        expect(uploaders.flatMap(u => u.items)).toHaveLength(0);
      }
      if (pictureStop !== 'external') notify('Stop', 'picture');
      if (pictureStop) await (resumed as any).runCycle();
      if (submit !== 'picture') {
        // An unverified reply cannot contaminate the preceding answer or
        // indefinitely block a later text prompt.
        await fs.appendFile(transcript, jsonl([
          { type: 'user', sessionId: session, timestamp: historicalTime(2, 10), message: { role: 'user', content: 'next' } },
          { type: 'assistant', sessionId: session, timestamp: historicalTime(2, 100),
            message: { role: 'assistant', content: [{ type: 'text', text: 'last reply' }], stop_reason: 'end_turn' } },
          { type: 'last-prompt' },
        ]));
        notify('Stop', 'next');
      }
      vi.setSystemTime(Date.now() + 6000);
      await (resumed as any).runCycle();
      if (pictureStop) {
        expect(uploaders.flatMap(u => u.items)).toHaveLength(1);
        notify('Stop', 'picture');
        vi.setSystemTime(Date.now() + 6000);
        await (resumed as any).runCycle();
      }
      await manager!.stopAll();
      const events = flusher.batchCalls.flat();
      const requests = events.filter(e => e['event.name'] === 'llm.request');
      if (externalStop && externalStop !== 'text') {
        expect(uploaders.flatMap(u => u.items)).toHaveLength(0);
        expect(events.some(e => e['gen_ai.input.multimodal_metadata_delta'])).toBe(false);
        return;
      }
      if (submit !== 'picture') {
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(events)).not.toContain('picture reply');
        expect(JSON.stringify(events)).toContain('last reply');
        expect(uploaders.flatMap(u => u.items)).toHaveLength(0);
        return;
      }
      const expected = history ? ['older', 'text', 'picture'] : ['text', 'picture'];
      expect(requests).toHaveLength(expected.length);
      expect(new Set(events.map(e => e['event.id'])).size).toBe(events.length);
      expect(new Set(requests.map(e => e['gen_ai.turn.id'])).size).toBe(expected.length);
      const replies = events.filter(e => e['event.name'] === 'llm.response');
      expect(replies.map(e => e['gen_ai.turn.id'])).toEqual(requests.map(e => e['gen_ai.turn.id']));
      if (lateTextSubmit) expect(replies.map(e => e['error.type'])).toEqual(['qoder.turn_failed', undefined]);
      for (const [i, reply] of replies.entries()) {
        expect(expected.filter(id => JSON.stringify(reply).includes(id + ' reply'))).toEqual([expected[i]]);
      }
      expect(requests.every(e => e['gen_ai.step.id']?.endsWith(':s1'))).toBe(true);
      expect(events.every(e => !e['agent.pilot.interceptor.correlation'])).toBe(true);
      expect(requests.map(e => e['gen_ai.input.multimodal_metadata_delta']?.length ?? 0))
        .toEqual(expected.map(id => id === 'picture' ? 1 : 0));
      expect(events.filter(e => e['gen_ai.input.multimodal_metadata_delta']).map(e => e['event.name']))
        .toEqual(['other', 'agent.input', 'llm.request']);
      expect(uploaders.flatMap(u => u.items).map(item => item.data)).toEqual([await fs.readFile(image)]);
    } finally {
      vi.useRealTimers();
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each(['missing', 'outside', 'empty'])(
  'keeps a valid CN IDE user message when the only image is %s', async reason => {
    const { db, session, transcript, image, flusher, uploaders, notify, start } = await setupCnIdePipeline();
    try {
      const file = reason === 'outside' ? path.join(root, 'outside.png') : image;
      if (reason === 'outside') await fs.copyFile(image, file);
      if (reason === 'missing') await fs.unlink(file);
      if (reason === 'empty') await fs.writeFile(file, '');
      db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, 'image', JSON.stringify({ attachedImagePaths: [file] }));
      const message = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,NULL,NULL)');
      message.run('u', session, 'image', 'user', epoch);
      message.run('a', session, 'image', 'assistant', epoch + 100);
      await fs.writeFile(transcript, jsonl([{ type: 'session_meta', sessionId: session }]));
      notify('UserPromptSubmit', 'image');
      await fs.appendFile(transcript, jsonl([
        { type: 'progress', sessionId: session, timestamp: historicalTime(0, 0), data: { hookEvent: 'UserPromptSubmit' } },
        { type: 'assistant', sessionId: session, timestamp: historicalTime(0, 100),
          message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }], stop_reason: 'end_turn' } },
        { type: 'last-prompt' },
      ]));
      notify('Stop', 'image');
      await start();
      await manager!.stopAll();
      const events = flusher.batchCalls.flat();
      expect(events.map(e => e['event.name'])).toEqual(['other', 'agent.input', 'llm.request', 'llm.response']);
      for (const entry of events.slice(0, 3)) {
        expect(entry['gen_ai.input.messages_delta']).toEqual([{ role: 'user', parts: [] }]);
        expect(entry['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
      }
      expect(uploaders[0].items).toHaveLength(0);
      expect(JSON.stringify(events)).not.toContain(path.basename(file));
    } finally {
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([false, true])(
  'collects the only new CN IDE image turn without current usage (previous usage=%s)', async previousUsage => {
    const { db, session, transcript, image, flusher, uploaders, usage, wake, start } = await setupCnIdePipeline();
    try {
      // SQLite retains the preceding text turn. Only the new prompt is in this batch.
      const record = db.prepare('INSERT INTO chat_record VALUES (?, ?, ?)');
      record.run(session, 'previous', '{}');
      record.run(session, 'current', JSON.stringify({ attachedImagePaths: [image] }));
      const message = db.prepare('INSERT INTO chat_message VALUES (?, ?, ?, ?, ?, ?, NULL)');
      message.run('u1', session, 'previous', 'user', epoch - 2000, null);
      message.run('a1', session, 'previous', 'assistant', epoch - 1400, previousUsage ? usage : null);
      message.run('u2', session, 'current', 'user', epoch + 10, null);
      message.run('a2', session, 'current', 'assistant', epoch + 100, null);
      await fs.writeFile(transcript, jsonl([
        { type: 'progress', timestamp: historicalTime(0, 0), data: { hookEvent: 'UserPromptSubmit' } },
        { type: 'user', uuid: 'u2', requestSetId: 'current', timestamp: historicalTime(0, 10),
          message: { role: 'user', content: 'describe this image' } },
        { type: 'assistant', timestamp: historicalTime(0, 100), message: { role: 'assistant', id: 'a2',
          model: 'synthetic-model', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
        { type: 'progress', timestamp: historicalTime(0, 120), data: { hookEvent: 'Stop' } },
        { type: 'last-prompt' },
      ]));
      wake();
      await start();
      await manager!.stopAll();
      const requests = flusher.batchCalls.flat().filter(entry => entry['event.name'] === 'llm.request');
      expect(requests).toHaveLength(1);
      expect(uploaders[0].items.map(item => item.data)).toEqual([await fs.readFile(image)]);
      expect(requests[0]['gen_ai.input.multimodal_metadata_delta']).toEqual([
        expect.objectContaining({ uri: 'oss://test/images/' + uploaders[0].items[0].targetPath }),
      ]);
      const responses = flusher.batchCalls.flat().filter(entry => entry['event.name'] === 'llm.response');
      expect(responses).toHaveLength(1);
      for (const entry of [requests[0], responses[0]]) {
        expect(entry['gen_ai.request.id']).not.toBe('previous');
        expect(entry['agent.request_id']).not.toBe('previous');
      }
      expect(responses[0]['gen_ai.response.id']).toBe('a2');
      expect(responses[0]['gen_ai.usage.input_tokens']).toBeUndefined();
      expect(responses[0]['gen_ai.usage.output_tokens']).toBeUndefined();
      expect(responses[0].time_unix_nano).toBe(String(BigInt(epoch + 100) * 1_000_000n));
    } finally {
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(!loadDatabaseSync()).each([
  { usage: 'late', gap: 10_000 },
  { usage: 'missing', gap: 1800 },
  { usage: 'zero', gap: 4 },
])('collects CN IDE images once across tool steps, duplicate notifications and restart ($usage usage, $gap ms)', async scenario => {
  const { db, session, transcript, image, second, flusher, uploaders, usage, wake, start } = await setupCnIdePipeline();
  const empty = scenario.usage === 'zero' ? JSON.stringify({ prompt_tokens: 0, completion_tokens: 0 }) : null;
  const append = async (turn: number, images: string[]) => {
    const id = 'request-' + turn;
    db.prepare('INSERT INTO chat_record VALUES (?,?,?)').run(session, id, JSON.stringify({ attachedImagePaths: images }));
    const insert = db.prepare('INSERT INTO chat_message VALUES (?,?,?,?,?,?,NULL)');
    const time = turn === 2 ? epoch + 10_000 + scenario.gap : epoch + turn * 10_000;
    const clock = (ms: number) => time + ms + (turn === 2 && ms >= 100 ? 500 : 0);
    insert.run('user-' + turn, session, id, 'user', time + 10, null);
    // Only the image follow-up has usage in the two sparse batches.
    const tokens = turn === 2 || (turn === 1 && scenario.usage === 'late') ? usage : empty;
    for (const [step, ms] of [100, 300].entries()) {
      insert.run('response-' + turn + '-' + step, session, id, 'assistant', clock(ms), tokens);
    }
    const records = rows(turn, false, (_, ms) => new Date(clock(ms)).toISOString()).map(row => row.type === 'assistant'
      ? { ...row, message: { ...row.message, usage: {} } } : row);
    await fs.appendFile(transcript, jsonl(records));
    wake();
  };
  try {
    await append(0, [image, second]);
    const input = await start(scenario.usage === 'late');
    expect(uploaders[0].items).toHaveLength(2);
    wake();
    await (input as any).runCycle();
    await manager!.stopAll();
    expect(uploaders[0].items).toHaveLength(2);
    await append(1, []);
    await append(2, [image]);
    await start();
    await manager!.stopAll();
    const events = flusher.batchCalls.flat();
    expect(uploaders[1].items).toHaveLength(1);
    const responses = events.filter(e => e['event.name'] === 'llm.response');
    expect(responses).toHaveLength(6);
    for (const response of responses.slice(2, 4)) {
      expect(response['gen_ai.request.id']).not.toBe('request-2');
      expect(response['gen_ai.usage.input_tokens'] ?? 0).toBe(scenario.usage === 'late' ? 17 : 0);
    }
    expect(responses.slice(-2).map(r => [r['gen_ai.request.id'], r['gen_ai.response.id'],
      r['gen_ai.usage.input_tokens'], r['gen_ai.usage.output_tokens']])).toEqual([
      ['request-2', 'response-2-0', 17, 3], ['request-2', 'response-2-1', 17, 3],
    ]);
    expect(new Set(events.map(e => e['event.id'])).size).toBe(events.length);
    const inputs = events.filter(e => e['gen_ai.input.multimodal_metadata_delta']);
    const inputEvents = ['other', 'agent.input', 'llm.request'];
    expect(inputs.map(e => e['event.name'])).toEqual([...inputEvents, ...inputEvents]);
    for (const [i, uploader] of uploaders.entries()) {
      const metadata = uploader.items.map(item => ({ uri: 'oss://test/images/' + item.targetPath }));
      for (const event of inputs.slice(i * inputEvents.length, (i + 1) * inputEvents.length)) {
        expect(event['gen_ai.input.multimodal_metadata_delta']).toMatchObject(metadata);
        expect(JSON.stringify(event['gen_ai.input.messages_delta'])).toContain(i === 0 ? 'prompt 0' : 'prompt 2');
      }
    }
    expect(JSON.stringify(events)).not.toContain('paste.png');
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {
    db.close();
    vi.unstubAllEnvs();
  }
});

describe.each(['qoder', 'qoder-cn'] as const)('%s native transcript to enriched output', agentId => {
  it.each([false, true])('retains exact Turn/tool/token counts across queued turns, duplicate Hooks and restart (CLI=%s)', async cli => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-native-pipeline-'));
    const transcript = path.join(root, 'native.jsonl');
    const stateStore = new MockStateStore();
    const flusher = new MockFlusher();
    const wake = () => expect(publishQoderWakeup({ session_id: 'synthetic-session', transcript_path: transcript, hook_event_name: 'Stop', cwd: root }, { dataDir: root, agentId })).toBe(true);
    // Redacted multi-step CLI usage. Replay, intercept enrichment and a
    // checkpoint restart must preserve one adjusted amount per response.
    const nativeRows = (turn: number) => rows(turn, cli).map(row => {
      if (!cli || row.type !== 'assistant') return row;
      const credits = row.message?.id?.endsWith('-0') ? 0.1272368448 : 0.033640468800000004;
      return { ...row, message: { ...row.message, usage: { ...row.message?.usage, credits, billable: true } } };
    });
    await fs.writeFile(transcript, jsonl(nativeRows(0).slice(0, 2)));
    wake(); // Capture the first turn before a later turn is queued.
    await fs.appendFile(transcript, jsonl([...nativeRows(0).slice(2), ...nativeRows(1)]));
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

    await fs.appendFile(transcript, jsonl(nativeRows(2))); wake();
    input = createInput();
    await input.start(); await manager!.stopAll();
    const entries = flusher.batchCalls.flat();
    const responses = entries.filter(row => row['event.name'] === 'llm.response');
    expect(responses).toHaveLength(6);
    const charged = entries.filter(row => row['gen_ai.usage.credits.amount'] !== undefined);
    expect(charged).toEqual(cli ? responses : []);
    expect(charged.map(row => [row['gen_ai.usage.credits.amount'], row['gen_ai.usage.credits.billable']]))
      .toEqual(cli ? Array(3).fill([[0.1272368448, true], [0.033640468800000004, true]]).flat() : []);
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


it.each(['kv', 'json'])('parents native Qoder startup under the propagated dispatch with %s span attributes', async format => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-startup-pipeline-'));
  const session = 'synthetic-session';
  const run = 'test-run-p321';
  const project = path.join(root, 'projects', 'work');
  const transcript = path.join(project, session + '.jsonl');
  const runDir = path.join(root, 'logs', 'runs', run);
  const segments = path.join(root, 'logs', 'sessions', 'work', session, 'segments');
  for (const dir of [project, runDir, segments]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(segments, run + '.jsonl'), '');
  await fs.writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({ run_id: run, process_role: 'main', pid: 321, started_at: historicalTime(0, -5000) }));
  await fs.writeFile(path.join(runDir, 'qodercli.log'), [
    historicalTime(0, -4000) + ' INFO  debug.message [startup-trace] step=main.command_tree state=started {',
    '  pid: 321,', '  is_main_thread: true,', '  observation_id: 1', '}',
    historicalTime(0, -1000) + ' INFO  debug.message [startup-trace] step=main.command_tree state=finished {',
    '  pid: 321,', '  is_main_thread: true,', '  observation_id: 1,', "  status: 'resolved'", '}',
    historicalTime(0, -500) + ' INFO  debug.message [startup-trace] milestone=session_opened {', "  scope: 'synthetic-session'", '}',
  ].join('\n'));
  await fs.writeFile(transcript, jsonl(rows(0, true)));
  const trace = 'a'.repeat(32), parent = 'b'.repeat(16);
  vi.stubEnv('TRACEPARENT', '00-' + trace + '-' + parent + '-01');
  const task = format === 'kv' ? { 'gen_ai.task.id': '103' } : {
    'gen_ai.task.id': '103', 'gen_ai.task.name': '登录,CLI=任务',
    'gen_ai.task.main_task.id': '100',
    'gen_ai.task.reference_task_ids': ['101', '101'],
    'gen_ai.task.reference_task_types': ['delegated_by', 'depends_on'],
    'autowonder.tenant.id': '7', 'autowonder.task.type': 'workitem',
  };
  const labels = {
    'project.stage': 'staging', 'project.label': '开发,stage=1',
    'custom.label': 'explicit', 'private.token': 'blocked',
    'agentcore.subtask_depends_on': ['B1', 'B2'],
  };
  vi.stubEnv('LOONGSUITE_PILOT_SPAN_ATTRIBUTES', format === 'kv'
    ? 'gen_ai.task.id=103,project.stage=staging,custom.label=explicit,private.token=blocked' : JSON.stringify({ ...task, ...labels }));
  try {
    expect(publishQoderWakeup({ session_id: session, transcript_path: transcript, hook_event_name: 'Stop' }, { dataDir: root, agentId: 'qoder' })).toBe(true);
  } finally { vi.unstubAllEnvs(); }
  const linker = new TraceLinker(new CorrelationStore(path.join(root, 'acp-correlate')), { retries: 0 });
  const input = new QoderTraceInput({ stateStore: new MockStateStore() as any, dataDir: root,
    logDir: path.join(root, 'history'), pollIntervalMs: 60_000, resolveTraceContext: entries => linker.stamp(entries) });
  const spans: ReadableSpan[] = [];
  const globalLabels = new GlobalAttributesProvider({ team: 'infra' }, path.join(root, 'labels.json'));
  const out = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'test',
    spanAttributePassthroughPrefixes: ['project.'], endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }] },
    globalLabels, () => ({ export(batch, done) { spans.push(...batch); done({ code: 0 }); }, shutdown: async () => {} }));
  try {
    manager = new InputManager(); manager.setFlusher(out); manager.registerInput(input);
    await input.start(); await (input as any).cyclePromise;
    await vi.waitFor(() => expect(spans.some(s => s.name === 'qoder.startup.build_command_tree')).toBe(true));
    const startup = spans.find(s => s.name === 'qoder.startup.open_first_session')!;
    expect(startup.parentSpanId).toBe(parent);
    expect(spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')?.parentSpanId).toBe(parent);
    expect(spans.some(s => s.attributes['gen_ai.span.kind'] === 'LLM')).toBe(true);
    expect(spans.find(s => s.name === 'qoder.startup.build_command_tree')!.parentSpanId).toBe(startup.spanContext().spanId);
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(trace);
      expect(span.attributes).toMatchObject(task);
      expect(span.attributes, span.name).toMatchObject({ 'project.stage': 'staging', team: 'infra' });
      if (format === 'json') {
        expect(span.attributes['project.label'], span.name).toBe('开发,stage=1');
        expect(span.attributes['agentcore.subtask_depends_on']).toBe('["B1","B2"]');
      }
      expect(span.attributes['custom.label']).toBe('explicit');
      expect(span.attributes['private.token']).toBeUndefined();
      expect(span.attributes['agent.pilot.invocation.span_keys']).toBeUndefined();
    }
  } finally { await manager?.stopAll(); manager = undefined; await out.shutdown(); }
});
