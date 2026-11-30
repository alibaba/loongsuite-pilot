import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { DoubaoWorkInput } from '../../../src/inputs/doubao-work/doubao-work-input.js';
import { DoubaoChatReader, decodeChatWriteBatch } from '../../../src/inputs/doubao-work/doubao-chat-reader.js';
import { DoubaoWorkBudget } from '../../../src/inputs/doubao-work/doubao-work-budget.js';
import { applyAgentContentPolicy } from '../../../src/normalization/agent-content-policy.js';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import { InputManager } from '../../../src/core/input-manager.js';
import { MultiFlusher } from '../../../src/flushers/multi-flusher.js';
import { JsonlFlusher } from '../../../src/flushers/jsonl-flusher.js';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { chatBatch, chatTable, chatWal } from '../../helpers/doubao-chat-fixture.js';
import { readVarint } from '../../../src/inputs/doubao-work/doubao-chat-table.js';
import { DOUBAO_EPOCH, DOUBAO_FILE, doubaoLine } from '../../helpers/doubao-work-fixture.js';
import { parseDoubaoLogLine } from '../../../src/inputs/doubao-work/doubao-work-log.js';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async () => ({ ...await vi.importActual<typeof import('node:os')>('node:os'), homedir: () => fixture.home }));
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const roots: string[] = [];
class Probe extends DoubaoWorkInput { poll() { return this.collect(); } }
const budget = () => new DoubaoWorkBudget(null, { bytes: 16 * 1024 * 1024, records: 65536, milliseconds: Infinity });

afterEach(async () => {
  Object.defineProperty(process, 'platform', platform); vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function setup(client: 'doubao' | 'doubao-work' = 'doubao') {
  fixture.home = await mkdtemp(path.join(tmpdir(), 'doubao-chat-')); roots.push(fixture.home);
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const work = client === 'doubao-work';
  const root = path.join(fixture.home, 'Library/Application Support', work ? 'DoubaoWork' : 'Doubao');
  const directory = path.join(root, 'Profile 2/IndexedDB', `chrome_${work ? 'doubaowork' : 'doubao'}-chat_0.indexeddb.leveldb`);
  const logs = path.join(root, 'sdk_storage/log');
  await mkdir(directory, { recursive: true }); await mkdir(logs, { recursive: true });
  const file = path.join(directory, '000003.log'), log = path.join(logs, DOUBAO_FILE);
  await writeFile(file, ''); await writeFile(log, '');
  return { root, file, log, store: new StateStore(path.join(fixture.home, 'state.json')) };
}

function lifecycle(session = 'synthetic-chat-turn', queryMs = DOUBAO_EPOCH, terminal: Record<string, unknown> = {},
  ids: Record<string, unknown> = {}): string {
  const meta = { chat_session_id: session, query_send_timestamp: queryMs, mode_type: 'fast',
    send_message_id: 'synthetic-query', receive_message_id: 'synthetic-answer', ...ids };
  return doubaoLine('on_message_session_start', meta, 10) + doubaoLine('on_message_sending_end', meta, 500)
    + doubaoLine('on_message_receiving_end', meta, 2000) + doubaoLine('on_message_session_end', { ...meta, ...terminal }, 3000);
}

function unsupportedChatValue(batch: Buffer): Buffer {
  const keyLength = readVarint(batch, 13);
  const valueLength = readVarint(batch, keyLength.end + keyLength.value);
  const version = readVarint(batch, valueLength.end);
  const unsupported = Buffer.from(batch);
  unsupported[version.end] ^= 1;
  return unsupported;
}

describe('Doubao Work attachment inputs', () => {
  it.each([0, 6_000])('completes a Work trace despite an unsupported attachment table (pending age %d ms)', async age => {
    const { file, store } = await setup('doubao-work');
    const conversation = 'synthetic-conversation', question = 'Explain the synthetic report';
    const sessionsRoot = path.join(fixture.home, 'sessions');
    const system = path.join(sessionsRoot, conversation, 'agents', 'm_main', 'system');
    await mkdir(system, { recursive: true });
    await writeFile(path.join(system, 'assignment.md'), `## [${new Date(DOUBAO_EPOCH + 12).toISOString()}] 需求\n${question}\n`);
    await writeFile(path.join(system, 'trajectory.jsonl'), [
      { role: 'user', content: 'Earlier prompt' }, { role: 'assistant', content: 'a'.repeat(35 * 1024) },
      { role: 'user', content: 'Another earlier prompt' }, { role: 'assistant', content: 'b'.repeat(35 * 1024) },
      { role: 'user', content: question }, { role: 'assistant', content: 'WORK_ANSWER' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    // A real LevelDB table with valid checksums. The unsupported value leaves
    // fewer than 64 bytes of the dual-listener budget for the native graph.
    const target = 4 * 1024 * 1024 - 64;
    const padded = (length: number) => chatBatch({ output: 'x'.repeat(length) });
    const padding = target - chatTable(padded(0)).length;
    const adjustment = target - chatTable(padded(padding)).length;
    const table = chatTable(unsupportedChatValue(padded(padding + adjustment)));
    expect(table.length).toBe(target);
    await writeFile(path.join(path.dirname(file), '000004.ldb'), table);

    const turnId = 'synthetic-budget-turn';
    const terminal = parseDoubaoLogLine(doubaoLine('on_message_session_end', {
      chat_session_id: turnId, mode_type: 'work_task', conversation_id: conversation, query_send_timestamp: DOUBAO_EPOCH,
      send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local', receive_success: '1',
    }, 3_000).trimEnd(), DOUBAO_FILE)!;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    store.set('doubao-work', { extra: { doubaoWork: { schema: 1, client: 'doubao-work', sinceMs: DOUBAO_EPOCH - 1,
      files: {}, completed: {}, pending: { [`${turnId}:${DOUBAO_EPOCH}`]: {
        turnId, queryMs: DOUBAO_EPOCH, conversationId: conversation, modeType: 'work_task', startObserved: true,
        sendMessageId: 'synthetic-upload', localMessageId: 'synthetic-upload-local', updatedMs: now - age, terminal,
      } } } } });
    // Keep the production byte/record budget. Disable wall-time slicing only
    // so the result does not depend on test-machine or CI speed.
    const input = new Probe({ stateStore: store, sessionsRoot, resourceShare: 2, workBudget: { milliseconds: Infinity } });
    let records = await input.poll();
    for (let i = 0; i < 3 && !records.length; i++) records = await input.poll();
    expect(records).toHaveLength(2);
    expect(records[1]['gen_ai.output.messages']).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: 'WORK_ANSWER' }] }]);
    const privateReader = (input as unknown as { chatReader: DoubaoChatReader }).chatReader;
    expect(privateReader.stats().bodyReadBytes).toBe(age === 0 ? table.length : 0);
    const spans: ReadableSpan[] = [];
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-work-attachment-budget' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await trace.sendBatch(records); await trace.flush();
      expect(spans.map(span => span.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY', 'LLM', 'STEP']);
      expect(spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')?.attributes['gen_ai.output.messages']).toContain('WORK_ANSWER');
    } finally { await trace.shutdown(); }
    expect(await input.poll()).toEqual([]);
  });

  it.each([
    { client: 'doubao', graph: true, matched: true },
    { client: 'doubao-work', graph: true, matched: true },
    { client: 'doubao', graph: false, matched: true },
    { client: 'doubao-work', graph: true, matched: false },
    { client: 'doubao-work', graph: true, matched: true, resume: true },
  ] as const)('exports only names with exact Work request identity: $client graph=$graph matched=$matched resumed=$resume', async scenario => {
    const { file, log, store } = await setup(scenario.client);
    const resume = 'resume' in scenario;
    const sessionsRoot = path.join(fixture.home, 'sessions');
    const conversation = 'synthetic-conversation', question = 'Summarize the attached notes';
    if (scenario.graph) {
      const system = path.join(sessionsRoot, conversation, 'agents', 'm_main', 'system');
      await mkdir(system, { recursive: true });
      await writeFile(path.join(system, 'assignment.md'), `## [${new Date(DOUBAO_EPOCH + 12).toISOString()}] 需求\n${question}\n`);
      await writeFile(path.join(system, 'trajectory.jsonl'), [{ role: 'user', content: question },
        // Budget reconstruction across several polls without adding other visible replies.
        ...Array.from({ length: resume ? 1024 : 0 }, () => ({ role: 'assistant', content: '' })),
        { role: 'assistant', content: 'WORK_ANSWER' }].map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    const input = new Probe({ stateStore: store, inputId: scenario.client, sessionsRoot,
      workBudget: { milliseconds: Infinity, ...(resume ? { records: 128 } : {}) } });
    const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(DOUBAO_EPOCH - 1);
    await input.poll();
    const now = Date.now();
    if (resume) clock.mockReturnValue(now);
    await appendFile(log, lifecycle(undefined, DOUBAO_EPOCH, {}, { mode_type: 'work_task', conversation_id: conversation,
      send_message_id: 'synthetic-upload', send_local_message_id: scenario.matched ? 'synthetic-upload-local' : 'another-local-id' }));
    await writeFile(file, chatWal([chatBatch({ workMode: true, withoutReply: true, input: question, attachment: { names: ['任务.docx'] } })]));
    let records = await input.poll();
    if (resume) {
      const jobs = (input as unknown as { reconstructionJobs: Map<string, unknown> }).reconstructionJobs;
      for (let i = 0; i < 20 && !jobs.size && !records.length; i++) records = await input.poll();
      expect(jobs.size).toBe(1);
      expect(records).toEqual([]);
      clock.mockReturnValue(now + 6_000);
      for (let i = 0; i < 20 && !records.length; i++) records = await input.poll();
    }
    expect(records).toHaveLength(2);
    const messages = [{ role: 'user', parts: [...(scenario.matched ? [{ type: 'text', content: '附件：任务.docx' }] : []),
      { type: 'text', content: question }] }];
    expect(records[0]['gen_ai.input.messages_delta']).toEqual(messages);
    expect(JSON.stringify(records)).not.toMatch(/private-attachment|synthetic-private-uri|907023/);
    const off = records.map(record => applyAgentContentPolicy(record, { [scenario.client]: { captureMessageContent: false } }));
    expect(JSON.stringify(off)).not.toMatch(/任务\.docx|Summarize the attached notes/);
    const spans: ReadableSpan[] = [];
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-work-attachment' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await trace.sendBatch(records); await trace.flush();
      expect(spans.map(span => span.attributes['gen_ai.span.kind']).sort())
        .toEqual(scenario.graph ? ['AGENT', 'ENTRY', 'LLM', 'STEP'] : ['AGENT', 'ENTRY']);
      for (const span of spans.filter(s => ['ENTRY', 'AGENT', 'LLM'].includes(String(s.attributes['gen_ai.span.kind'])))) {
        expect(span.attributes['gen_ai.input.messages']).toBe(JSON.stringify(messages));
      }
      expect(JSON.stringify(spans.map(span => span.attributes))).not.toMatch(/private-attachment|synthetic-private-uri|907023/);
    } finally { await trace.shutdown(); }
    expect(await input.poll()).toEqual([]);
  });
});

describe('Doubao ordinary chat collection', () => {
  it('decodes only the task-store key and retains evidenced message identities', () => {
    const result = decodeChatWriteBatch(chatBatch());
    expect(result).toHaveLength(1);
    expect(result[0].value).toMatchObject({ sessionId: 'synthetic-chat-turn', input: 'SYNTHETIC_CHAT_INPUT',
      output: 'SYNTHETIC_CHAT_OUTPUT', finished: true, modelId: '38' });
    const unrelated = chatBatch(); unrelated[17] = 0;
    expect(decodeChatWriteBatch(unrelated)).toEqual([]);
  });

  it('decodes Chromium Snappy-wrapped values independently of LevelDB table compression', async () => {
    const packed = chatBatch({ compressedValue: true });
    expect(decodeChatWriteBatch(packed)[0].value.output).toBe('SYNTHETIC_CHAT_OUTPUT');
    const { root, file } = await setup();
    await writeFile(path.join(path.dirname(file), '000004.ldb'), chatTable(packed, true));
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.finished).toBe(true);
  });

  it('handles a version-only backing-store record without losing a prior observation', async () => {
    const { root, file } = await setup();
    const reader = new DoubaoChatReader(root);
    await writeFile(file, chatWal([chatBatch(), chatBatch({ sequence: 2, versionOnly: true })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
  });

  it.each([
    [0, 1, 1, 1, 1],
    [0, 3, 7, 1, 1],
    [36, 1, 1, 2, 1, 1, 1],
  ])('reads installation-assigned IndexedDB IDs in key prefix %j', async (...keyPrefix) => {
    const batch = chatBatch({ keyPrefix });
    expect(decodeChatWriteBatch(batch)[0].value.input).toBe('SYNTHETIC_CHAT_INPUT');
    const { root, file } = await setup();
    await writeFile(file, chatWal([batch]));
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    await rm(file);
    await writeFile(path.join(path.dirname(file), '000004.ldb'), chatTable(batch, true));
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
  });

  it.each([
    [0, 0, 1, 1, 1],
    [0, 1, 0, 1, 1],
    [0, 1, 1, 2, 1],
    [0, 1, 1, 1, 2],
  ])('rejects metadata and invalid IndexedDB key prefix %j', (...keyPrefix) => {
    expect(decodeChatWriteBatch(chatBatch({ keyPrefix }))).toEqual([]);
  });

  it('retries half-records, validates checksums and reads no body on unchanged polls', async () => {
    const { root, file } = await setup(); const reader = new DoubaoChatReader(root);
    const raw = chatWal([chatBatch()]); await writeFile(file, raw.subarray(0, raw.length - 5));
    expect(await reader.find('synthetic-chat-turn', budget())).toBeUndefined();
    await appendFile(file, raw.subarray(raw.length - 5));
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    const previous = reader.stats().bodyReadBytes; await reader.find('synthetic-chat-turn', budget());
    expect(reader.stats().bodyReadBytes).toBe(previous);
    const corrupt = Buffer.from(raw); corrupt[50] ^= 1; await writeFile(file, corrupt);
    await expect(new DoubaoChatReader(root).find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
  });

  it('recovers a specific request after a damaged full WAL block', async () => {
    const { root, file } = await setup();
    const block = Buffer.alloc(32 * 1024);
    const first = chatWal([chatBatch()]);
    first.copy(block);
    // A physical WAL record cannot cross a 32 KiB block. This header
    // describes missing bytes in a block that is already complete.
    block.writeUInt16LE(block.length, first.length + 4);
    block[first.length + 6] = 1;
    await writeFile(file, block);
    await appendFile(file, chatWal([chatBatch({ sequence: 2, session: 'other-chat-turn' })]));

    const reader = new DoubaoChatReader(root);
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('WAL record length');
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('WAL record length');
    await appendFile(file, chatWal([chatBatch({ sequence: 3, output: 'AFTER_DAMAGED_BLOCK' })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('AFTER_DAMAGED_BLOCK');
  });

  it('continues fragmented batches across bounded collection cycles', async () => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch({ output: 'x'.repeat(180000) })]));
    const reader = new DoubaoChatReader(root); let result;
    for (let cycle = 0; cycle < 10 && !result; cycle++) {
      try { result = await reader.find('synthetic-chat-turn', new DoubaoWorkBudget(null, { bytes: 65536, milliseconds: Infinity })); }
      catch (error) { expect((error as Error).message).toBe('cycle_budget'); }
    }
    expect(result?.output).toHaveLength(180000);
  });

  it.each([false, true])('recovers from immutable tables after WAL rotation (compressed=%s)', async compressed => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch({ finished: false })]));
    const reader = new DoubaoChatReader(root);
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(false);
    await writeFile(path.join(path.dirname(file), '000004.ldb'), chatTable(chatBatch({ sequence: 2 }), compressed));
    await rm(file);
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
  });

  it('recovers subsequent valid writes after corruption and same-inode replacement', async () => {
    const { root, file } = await setup();
    const corrupt = chatWal([chatBatch()]); corrupt[50] ^= 1;
    await writeFile(file, corrupt);
    const reader = new DoubaoChatReader(root);
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await appendFile(file, chatWal([chatBatch({ sequence: 2 })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    await writeFile(file, chatWal([chatBatch({ sequence: 3, output: 'replacement'.repeat(300) })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('replacement'.repeat(300));
  });

  it('keeps a request pending when another source could contain a newer unreadable record', async () => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const newer = path.join(path.dirname(file), '000004.log');
    const corrupt = chatWal([chatBatch({ sequence: 2, output: 'NEWER_OUTPUT' })]);
    corrupt[50] ^= 1;
    await writeFile(newer, corrupt);
    const reader = new DoubaoChatReader(root);
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await writeFile(newer, chatWal([chatBatch({ sequence: 3, output: 'RECOVERED_OUTPUT' })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('RECOVERED_OUTPUT');
  });

  it('keeps corruption pending until this request has a valid later observation', async () => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const newer = path.join(path.dirname(file), '000004.log');
    const corrupt = chatWal([chatBatch({ sequence: 2, output: 'UNREADABLE_RESPONSE' })]);
    corrupt[50] ^= 1;
    await writeFile(newer, corrupt);
    const reader = new DoubaoChatReader(root);
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await appendFile(newer, chatWal([chatBatch({ sequence: 3, session: 'other-chat-turn' })]));
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('checksum');
    await appendFile(newer, chatWal([chatBatch({ sequence: 4, output: 'VALID_REQUEST_RESPONSE' })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('VALID_REQUEST_RESPONSE');
  });

  it.each(['empty', 'delete', 'other-task'])('retains exact request observations after transient task-store cleanup (%s)', async change => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const reader = new DoubaoChatReader(root);
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    const newer = path.join(path.dirname(file), '000004.log');
    await writeFile(newer, chatWal([chatBatch({ sequence: 2, emptyStore: change === 'empty',
      deleteStore: change === 'delete', session: change === 'other-task' ? 'other-chat-turn' : undefined })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
    await appendFile(newer, chatWal([chatBatch({ sequence: 3, output: 'VALID_NEW_SNAPSHOT' })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('VALID_NEW_SNAPSHOT');
  });

  it.each([false, true])('retains request observations across a transient store deletion in a table (compressed=%s)', async compressed => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const reader = new DoubaoChatReader(root);
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    await writeFile(path.join(path.dirname(file), '000004.ldb'), chatTable(chatBatch({ sequence: 2, deleteStore: true }), compressed));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
    expect((await new DoubaoChatReader(root).find('synthetic-chat-turn', budget()))?.output).toBe('SYNTHETIC_CHAT_OUTPUT');
  });

  it('uses the latest observation of the same request, including an unprojectable update', async () => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const reader = new DoubaoChatReader(root);
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    const newer = path.join(path.dirname(file), '000004.log');
    await writeFile(newer, chatWal([chatBatch({ sequence: 2, localMessage: '' })]));
    expect(await reader.find('synthetic-chat-turn', budget())).toBeUndefined();
    await appendFile(newer, chatWal([chatBatch({ sequence: 3, emptyStore: true })]));
    expect(await new DoubaoChatReader(root).find('synthetic-chat-turn', budget())).toBeUndefined();
    await appendFile(newer, chatWal([chatBatch({ sequence: 4, output: 'VALID_UPDATED_REQUEST' })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('VALID_UPDATED_REQUEST');
  });

  it('does not reread an unchanged unsupported table, but retries a same-size rewrite without accepting stale content', async () => {
    const { root, file } = await setup();
    await writeFile(file, chatWal([chatBatch()]));
    const batch = chatBatch({ sequence: 2, output: 'RECOVERED_TABLE_RESPONSE' });
    const newer = path.join(path.dirname(file), '000004.ldb');
    await writeFile(newer, chatTable(unsupportedChatValue(batch)));
    const reader = new DoubaoChatReader(root);
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('encoding');
    const previousBytes = reader.stats().bodyReadBytes;
    await expect(reader.find('synthetic-chat-turn', budget())).rejects.toThrow('encoding');
    expect(reader.stats().bodyReadBytes).toBe(previousBytes);
    await writeFile(newer, chatTable(batch));
    expect((await reader.find('synthetic-chat-turn', budget()))?.output).toBe('RECOVERED_TABLE_RESPONSE');
  });

  it('recovers completed request observations after client cleanup and checkpoint reload', async () => {
    const { root, store, file, log } = await setup();
    const reader = new DoubaoChatReader(root);
    await writeFile(file, chatWal([chatBatch()]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    await appendFile(file, chatWal([chatBatch({ sequence: 2, emptyStore: true })]));
    expect((await reader.find('synthetic-chat-turn', budget()))?.finished).toBe(true);
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    const finishedLifecycle = lifecycle();
    const terminalStart = finishedLifecycle.lastIndexOf('[100:');
    await appendFile(log, finishedLifecycle.slice(0, terminalStart));
    expect(await input.poll()).toEqual([]); await store.save();
    const reloaded = new StateStore(path.join(fixture.home, 'state.json')); await reloaded.load();
    const next = new Probe({ stateStore: reloaded, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    expect(await next.poll()).toEqual([]);
    await appendFile(log, finishedLifecycle.slice(terminalStart));
    const events = await next.poll(); expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).toContain('SYNTHETIC_CHAT_OUTPUT');
    expect(await next.poll()).toEqual([]);
  });

  it('preserves pending content through checkpoint reload and late final write', async () => {
    const { store, file, log } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    await appendFile(log, lifecycle()); await writeFile(file, chatWal([chatBatch({ finished: false })]));
    expect(await input.poll()).toEqual([]); await store.save();
    const reloaded = new StateStore(path.join(fixture.home, 'state.json')); await reloaded.load();
    await writeFile(path.join(path.dirname(file), '000004.ldb'), chatTable(chatBatch({ sequence: 2 }), true)); await rm(file);
    const next = new Probe({ stateStore: reloaded, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    expect(await next.poll()).toHaveLength(2); expect(await next.poll()).toEqual([]);
  });

  it('waits for late final content, uses default App input and survives checkpoint reload', async () => {
    const { store, file, log } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    await appendFile(log, lifecycle()); await writeFile(file, chatWal([chatBatch({ finished: false })]));
    expect(await input.poll()).toEqual([]);
    await appendFile(file, chatWal([chatBatch({ sequence: 2 })]));
    const events = await input.poll(); expect(events).toHaveLength(2);
    expect(events.every(event => event['gen_ai.agent.type'] === 'doubao')).toBe(true);
    expect(events[0]['gen_ai.input.messages_delta']).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'SYNTHETIC_CHAT_INPUT' }] }]);
    expect(events[0]['agent.doubao_work.chat_response_end']).toBe(String(BigInt(DOUBAO_EPOCH + 2000) * 1000000n + 123000n));
    expect(events[1]['gen_ai.output.messages']).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: 'SYNTHETIC_CHAT_OUTPUT' }] }]);
    expect(JSON.stringify(events.map(event => applyAgentContentPolicy(event, { doubao: { captureMessageContent: false } })))).not.toContain('SYNTHETIC_CHAT');
    await store.save(); const reloaded = new StateStore(path.join(fixture.home, 'state.json')); await reloaded.load();
    expect(await new Probe({ stateStore: reloaded, inputId: 'doubao', workBudget: { milliseconds: Infinity } }).poll()).toEqual([]);
  });

  it('waits for a late receive boundary before completing a successful chat', async () => {
    const { store, file, log } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    const [start, sending, receiving, end] = lifecycle().trimEnd().split('\n');
    await appendFile(log, `${start}\n${sending}\n${end}\n`);
    await writeFile(file, chatWal([chatBatch()]));
    expect(await input.poll()).toEqual([]);
    await store.save();
    const reloaded = new StateStore(path.join(fixture.home, 'state.json'));
    await reloaded.load();
    const restarted = new Probe({ stateStore: reloaded, inputId: 'doubao', workBudget: { milliseconds: Infinity } });

    await appendFile(log, `${receiving}\n`);
    const records = await restarted.poll();
    expect(records).toHaveLength(2);
    expect(records[0]['agent.doubao_work.chat_response_end']).toBe(((BigInt(DOUBAO_EPOCH) + 2000n) * 1_000_000n + 123_000n).toString());
    expect(await restarted.poll()).toEqual([]);
  });

  it('refuses a mismatched native message and isolates repeated requests in one conversation', async () => {
    const { store, file, log } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    await appendFile(log, lifecycle()); await writeFile(file, chatWal([chatBatch({ localMessage: 'unrelated' })]));
    expect(await input.poll()).toEqual([]);
    await appendFile(file, chatWal([chatBatch({ sequence: 2 })]));
    const first = await input.poll(); expect(first).toHaveLength(2);
    await appendFile(log, lifecycle('next-chat-turn', DOUBAO_EPOCH + 100));
    await appendFile(file, chatWal([chatBatch({ sequence: 3, session: 'next-chat-turn', reused: true, queryMs: DOUBAO_EPOCH + 110 })]));
    const second = await input.poll(); expect(second).toHaveLength(2);
    expect(second[0].trace_id).not.toBe(first[0].trace_id); expect(await input.poll()).toEqual([]);
  });

  it('exports a second chat turn when the SDK identifies the Excel message and the reply references the text prompt', async () => {
    const { file, log, store } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    vi.spyOn(Date, 'now').mockReturnValueOnce(DOUBAO_EPOCH - 1);
    await input.poll();
    await appendFile(log, lifecycle());
    await writeFile(file, chatWal([chatBatch()]));
    const first = await input.poll();
    expect(first).toHaveLength(2);

    const session = 'synthetic-excel-turn', queryMs = DOUBAO_EPOCH + 100;
    const ids = { send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local' };
    await appendFile(log, lifecycle(session, queryMs, {}, ids));
    const workbook = { session, queryMs: queryMs + 10, reused: true, input: 'Add up the workbook cells', output: 'The sum is 55.' };
    await writeFile(file, chatWal([chatBatch(), chatBatch({ ...workbook, sequence: 2,
      attachment: { conversation: 'unrelated-conversation' } })]));
    expect(await input.poll()).toEqual([]);
    // A send ID must be paired with the local ID of the same source message.
    await writeFile(file, chatWal([chatBatch(), chatBatch({ ...workbook, sequence: 3,
      attachment: { localId: 'mismatched-upload' } })]));
    expect(await input.poll()).toEqual([]);
    await writeFile(file, chatWal([chatBatch(), chatBatch({ ...workbook, sequence: 4, attachment: {
      names: ['样表.xlsx', 'notes.pdf', '样表.xlsx', undefined, 'https://example.invalid/private-attachment', 'C:\\PRIVATE_DIR\\unsafe.docx'],
    } })]));
    const second = await input.poll();
    expect(second).toHaveLength(2);
    expect(second[0].trace_id).not.toBe(first[0].trace_id);
    expect(second[0]['gen_ai.session.id']).toBe(first[0]['gen_ai.session.id']);
    const inputMessages = [{ role: 'user', parts: [{ type: 'text', content: '附件：样表.xlsx' }, { type: 'text', content: '附件：notes.pdf' },
      { type: 'text', content: workbook.input }] }];
    expect(second[0]['gen_ai.input.messages_delta']).toEqual(inputMessages);
    expect(second[1]['gen_ai.output.messages']).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: workbook.output }] }]);
    expect(JSON.stringify(second)).not.toMatch(/PRIVATE_SHEET_CONTENT|private-attachment|PRIVATE_DIR|synthetic-private-uri|907023/);

    const spans: ReadableSpan[] = [];
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-excel-chat' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await trace.sendBatch([...first, ...second]); await trace.flush();
      const tree = spans.filter(span => span.spanContext().traceId === second[0].trace_id);
      expect(tree.map(span => span.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY', 'LLM', 'STEP']);
      expect(tree.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')?.attributes).toMatchObject({
        'gen_ai.input.messages': JSON.stringify(inputMessages),
        'gen_ai.output.messages': JSON.stringify(second[1]['gen_ai.output.messages']),
        'gen_ai.response.id': 'synthetic-answer',
      });
      expect(JSON.stringify(tree.map(span => span.attributes))).not.toMatch(/PRIVATE_SHEET_CONTENT|private-attachment|PRIVATE_DIR|synthetic-private-uri|907023/);
    } finally { await trace.shutdown(); }
    expect(await input.poll()).toEqual([]);
  });

  it.each([true, false])('waits for attachment reply text and does not invent it when absent (late=%s)', async late => {
    const { file, log, store } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1);
    await input.poll();
    clock.mockReturnValue(now);
    const ids = { send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local' };
    const options = { attachment: {}, input: 'SYNTHETIC_PROMPT' };
    await appendFile(log, lifecycle('synthetic-chat-turn', DOUBAO_EPOCH, {}, ids));
    await writeFile(file, chatWal([chatBatch({ ...options, finished: false, output: 'INCOMPLETE_PREAMBLE' })]));
    expect(await input.poll()).toEqual([]);
    await store.save();
    const reloaded = new StateStore(path.join(fixture.home, 'state.json'));
    await reloaded.load();
    const restarted = new Probe({ stateStore: reloaded, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    clock.mockReturnValue(now + 14_000);
    expect(await restarted.poll()).toEqual([]);
    if (late) await appendFile(file, chatWal([chatBatch({ ...options, sequence: 2, output: 'COMPLETE_ANSWER' })]));
    clock.mockReturnValue(now + 16_000);
    const records = await restarted.poll();
    expect(records).toHaveLength(2);
    expect(JSON.stringify(records)).not.toContain('INCOMPLETE_PREAMBLE');
    const spans: ReadableSpan[] = [];
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-attachment-fallback' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await trace.sendBatch(records); await trace.flush();
      const status = 'loongsuite.doubao_work.chat_content_status';
      if (late) {
        expect(spans.map(span => span.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY', 'LLM', 'STEP']);
        expect(JSON.stringify(records)).toContain('COMPLETE_ANSWER');
        expect(records[1][status]).toBeUndefined();
      } else {
        expect(spans.map(span => span.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY']);
        expect(records[1]['gen_ai.output.messages']).toBeUndefined();
        expect(records[1][status]).toBe('output_unavailable');
        expect(spans.every(span => span.attributes[status] === 'output_unavailable')).toBe(true);
        expect(JSON.stringify(spans.map(span => span.attributes))).toContain('SYNTHETIC_PROMPT');
      }
    } finally { await trace.shutdown(); }
    expect(await restarted.poll()).toEqual([]);
  });

  it.each([
    { label: 'exact SDK receipt and finished answer', completed: true },
    { label: 'preamble followed by file cards', completed: false, fileReplyLayout: 'preamble-only' as const },
    { label: 'answer block still streaming', completed: false, finished: false },
    { label: 'explicitly unfinished message', completed: false, messageFinish: '0' as const },
    { label: 'file operation still running', completed: false, fileOperationFinished: false },
    { label: 'receive end for a different message', completed: false, receiveMismatch: true },
    { label: 'session ended without confirmation', completed: false, unconfirmed: true },
  ])('requires a native answer and successful matching receipt for a file reply: $label', async variant => {
    const { file, log, store } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1);
    await input.poll();
    clock.mockReturnValue(now);
    const session = 'b0000000-0000-4000-8000-000000000002';
    const wire = { chat_session_id: session, resumed: '1', is_async_task: '0', query_send_timestamp: undefined,
      send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local', receive_message_id: 'synthetic-answer' };
    await appendFile(log, doubaoLine('on_message_session_start', wire, 10) + doubaoLine('on_message_sending_end', wire, 500)
      + doubaoLine('on_message_receiving_end', { ...wire, receive_message_id: variant.receiveMismatch ? 'other-answer' : wire.receive_message_id }, 2000)
      + doubaoLine('on_message_session_end', { ...wire, ...(variant.unconfirmed ? { receive_success: '0' } : {}) }, 3000));
    const reply = 'The workbook total is 55.';
    await writeFile(file, chatWal([chatBatch({ session, recovered: true, attachment: {}, input: 'Sum the attached workbook', output: reply,
      messageFinish: variant.messageFinish ?? 'missing', fileReplyLayout: variant.fileReplyLayout ?? 'answer-after-file',
      fileOperationFinished: variant.fileOperationFinished, finished: variant.finished })]));
    let records = await input.poll();
    if (!variant.completed) {
      expect(records).toEqual([]);
      clock.mockReturnValue(now + 16_000);
      records = await input.poll();
      if (variant.unconfirmed) { expect(records).toEqual([]); return; }
      expect(records).toHaveLength(2);
      expect(records[1]['loongsuite.doubao_work.chat_content_status']).toBe('output_unavailable');
      expect(records[1]['gen_ai.output.messages']).toBeUndefined();
      expect(records[0]['agent.doubao_work.chat_response_end']).toBeUndefined();
      return;
    }
    expect(records).toHaveLength(2);
    expect(records[1]['gen_ai.output.messages']).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: reply }] }]);
    expect(JSON.stringify(records)).not.toMatch(/FINISHED_PREAMBLE|PRIVATE_SHEET_CONTENT|private-synthetic|private-attachment/);
    const spans: ReadableSpan[] = [];
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-finished-file-reply' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await trace.sendBatch(records); await trace.flush();
      const [entry, agent, step, llm] = ['ENTRY', 'AGENT', 'STEP', 'LLM']
        .map(kind => spans.find(span => span.attributes['gen_ai.span.kind'] === kind)!);
      expect(spans).toHaveLength(4);
      expect([agent.parentSpanId, step.parentSpanId, llm.parentSpanId])
        .toEqual([entry, agent, step].map(span => span.spanContext().spanId));
      expect(spans.every(span => span.attributes['loongsuite.doubao_work.chat_output_source'] === 'finished_file_reply_text_block')).toBe(true);
      expect(llm.attributes).toMatchObject({
        'gen_ai.output.messages': JSON.stringify(records[1]['gen_ai.output.messages']),
        'gen_ai.response.id': 'synthetic-answer',
        'loongsuite.doubao_work.timing_basis': 'client_session_start_to_receive_end',
      });
      expect(llm.attributes['gen_ai.request.model']).toBeUndefined();
      expect(llm.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
      expect(llm.attributes['gen_ai.usage.output_tokens']).toBeUndefined();
    } finally { await trace.shutdown(); }
    expect(await input.poll()).toEqual([]);
  });

  it('uses a resumed attachment lifecycle without query timestamp or mode only after an exact native recovery match', async () => {
    const { file, log, store } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1);
    await input.poll();
    clock.mockRestore();
    const session = 'b0000000-0000-4000-8000-000000000001';
    const wire = { resumed: '1', is_async_task: '0', mode_type: undefined, query_send_timestamp: undefined,
      send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local' };
    await appendFile(log, lifecycle(session, DOUBAO_EPOCH, {}, wire));
    const task = { session, attachment: {}, input: 'Sum the workbook', output: '55' };
    await writeFile(file, chatWal([chatBatch(task)]));
    expect(await input.poll()).toEqual([]);
    await appendFile(file, chatWal([chatBatch({ ...task, sequence: 2, recovered: true, queryMs: DOUBAO_EPOCH + 9,
      attachment: { localId: 'synthetic-wrong-local' } })]));
    expect(await input.poll()).toEqual([]);
    await appendFile(file, chatWal([chatBatch({ ...task, sequence: 3, recovered: true, queryMs: DOUBAO_EPOCH + 9 })]));
    const records = await input.poll();
    expect(records).toHaveLength(2);
    expect(records[0]['loongsuite.doubao_work.chat_start_source']).toBe('client_session_start_log');
    expect(records[0].time_unix_nano).toBe(String(BigInt(DOUBAO_EPOCH + 10) * 1_000_000n));
    expect(JSON.stringify(records[1]['gen_ai.output.messages'])).toContain('55');
    await appendFile(log, lifecycle(session, DOUBAO_EPOCH, {}, wire));
    expect(await input.poll()).toEqual([]);
  });

  it('exports a complete chat tree using the source receive boundary and content policy', async () => {
    const { store, file, log } = await setup();
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    await appendFile(log, lifecycle()); await writeFile(file, chatWal([chatBatch()]));
    const records = await input.poll(); const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }],
      serviceName: 'synthetic-doubao-chat' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await flusher.sendBatch(records); await flusher.flush();
      expect(spans).toHaveLength(4);
      expect(spans.map(span => span.attributes['gen_ai.span.kind']).sort()).toEqual(['AGENT', 'ENTRY', 'LLM', 'STEP']);
      const llm = spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')!;
      expect(llm.attributes['gen_ai.input.messages']).toContain('SYNTHETIC_CHAT_INPUT');
      expect(llm.attributes['gen_ai.output.messages']).toContain('SYNTHETIC_CHAT_OUTPUT');
      expect(llm.attributes['gen_ai.request.model']).toBeUndefined();
      expect(llm.endTime).toEqual([Math.floor((DOUBAO_EPOCH + 2000) / 1000), ((DOUBAO_EPOCH + 2000) % 1000) * 1000000 + 123000]);
      expect(llm.attributes['loongsuite.doubao_work.timing_basis']).toBe('client_submit_to_receive_end');
      expect(spans.every(span => span.attributes['loongsuite.doubao_work.mode'] === 'chat')).toBe(true);
      for (const span of spans.filter(span => span.parentSpanId)) {
        expect(spans.some(parent => parent.spanContext().spanId === span.parentSpanId)).toBe(true);
      }
    } finally { await flusher.shutdown(); }
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])(
    'applies masking and content policy through JSONL and OTLP (capture=%s, file reply=%s)', async (capture, attachment) => {
    const { store, file, log } = await setup(), spans: ReadableSpan[] = [];
    const secret = 'sk-' + 'x'.repeat(24), outputDir = path.join(fixture.home, 'output');
    const trace = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }], serviceName: 'synthetic-chat-mask' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    const output = new MultiFlusher([new JsonlFlusher({ enabled: true, outputDir, rotateDaily: false }), trace]);
    const manager = new InputManager(); manager.setFlusher(output); manager.setConfiguredUserId('synthetic-user');
    manager.setAgentsConfig({ doubao: { captureMessageContent: capture } });
    manager.setMaskConfig({ mode: 'all', types: [] });
    const input = new Probe({ stateStore: store, inputId: 'doubao', pollIntervalMs: 100, workBudget: { milliseconds: Infinity } });
    manager.registerInput(input);
    try {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
      await output.start(); await manager.startInput('doubao');
      const ids = attachment ? { send_message_id: 'synthetic-upload', send_local_message_id: 'synthetic-upload-local' } : {};
      const nativeReply = attachment ? { attachment: { names: [secret + '.xlsx'] }, messageFinish: 'missing' as const,
        fileReplyLayout: 'answer-after-file' as const } : {};
      await appendFile(log, lifecycle(undefined, undefined, {}, ids));
      await writeFile(file, chatWal([chatBatch({ input: secret, output: secret, ...nativeReply })]));
      await vi.waitFor(() => expect(spans).toHaveLength(4)); await manager.stopAll(); await output.flush();
      const events = await readFile(path.join(outputDir, 'doubao-all.jsonl'), 'utf8');
      expect(events).not.toContain(secret); expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain(secret);
      if (!capture) {
        expect(events).not.toContain('gen_ai.input.messages'); expect(events).not.toContain('gen_ai.output.messages');
        expect(spans.every(span => span.attributes['gen_ai.input.messages'] === undefined && span.attributes['gen_ai.output.messages'] === undefined)).toBe(true);
      } else if (attachment) {
        expect(events).toContain('附件：');
        expect(spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')?.attributes['gen_ai.input.messages']).toContain('附件：');
      }
      expect(spans.some(span => span.attributes['gen_ai.user.id'] === 'synthetic-user')).toBe(true);
    } finally { await manager.stopAll(); await output.shutdown(); }
  });

  it.each([{ cancel_source: 'user' }, { session_success: 0 }])('preserves explicit client failure and partial output (%j)', async terminal => {
    const { store, file, log } = await setup(), spans: ReadableSpan[] = [];
    const input = new Probe({ stateStore: store, inputId: 'doubao', workBudget: { milliseconds: Infinity } });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(DOUBAO_EPOCH - 1); await input.poll(); clock.mockRestore();
    const [start, sending, , end] = lifecycle('synthetic-chat-turn', DOUBAO_EPOCH, terminal).trimEnd().split('\n');
    await appendFile(log, `${start}\n${sending}\n${end}\n`);
    await writeFile(file, chatWal([chatBatch({ finished: false, output: 'PARTIAL_OUTPUT' })]));
    const records = await input.poll(); expect(records).toHaveLength(2);
    const flusher = new OtlpTraceFlusher({ enabled: true, endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:1' }], serviceName: 'synthetic-chat-error' }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {},
    }));
    try {
      await flusher.sendBatch(records); await flusher.flush(); expect(spans).toHaveLength(4);
      const llm = spans.find(span => span.attributes['gen_ai.span.kind'] === 'LLM')!;
      expect(llm.status.code).toBe(2); expect(llm.attributes['error.type']).toMatch(/doubao.client_request/);
      expect(llm.attributes['gen_ai.output.messages']).toContain('PARTIAL_OUTPUT');
      expect(llm.endTime).toEqual([Math.floor((DOUBAO_EPOCH + 3000) / 1000), ((DOUBAO_EPOCH + 3000) % 1000) * 1000000 + 123000]);
      expect(llm.attributes['loongsuite.doubao_work.timing_basis']).toBe('client_submit_to_session_end');
      expect(llm.attributes['gen_ai.response.finish_reasons']).toBeUndefined();
    } finally { await flusher.shutdown(); }
  });
});
