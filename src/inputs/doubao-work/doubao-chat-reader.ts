import * as fs from 'node:fs/promises';
import path from 'node:path';
import { deserialize } from 'node:v8';
import { DoubaoWorkBudget, DoubaoWorkDeferred } from './doubao-work-budget.js';
import { doubaoAttachmentNames, MAX_DOUBAO_ATTACHMENTS } from './doubao-attachments.js';
import { chatCrc32c, chatTableEntries, decompressChatSnappy, readVarint as varint, unmaskChatCrc } from './doubao-chat-table.js';
import type { DoubaoClient } from '../../utils/doubao-work-paths.js';

const BLOCK_BYTES = 32 * 1024;
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 32;
const MAX_TASKS = 128;
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_WORK_INPUT_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const BLINK_ENVELOPE = Buffer.from('ff15fe000000000000000000000000ff0f', 'hex');
// Chromium IDBValueWrapper: raw Snappy (no framing) around the Blink value.
const BLINK_SNAPPY_WRAPPER = Buffer.from('ff1102', 'hex');
const ID = /^[a-zA-Z0-9_.:-]{1,256}$/;

interface Source {
  identity: string;
  offset: number;
  fragment: Buffer[];
  fragmentBytes: number;
  stores: Map<string, ChatStoreSnapshot>;
  touchedMs: number;
  anchor?: Buffer;
  anchorOffset?: number;
  tableChunks?: Buffer[];
  tableEntries?: Generator<{ key: Buffer; value: Buffer; sequence: bigint }>;
  tableBytes?: number;
  tableStores?: Map<string, ChatStoreSnapshot>;
  tableVersion?: string;
  tableParseFailure?: { error: unknown };
  readError?: unknown;
  recoveredRequests?: Set<string>;
}

interface ChatStoreSnapshot {
  key: string;
  sequence: bigint;
  tasks: Map<string, { sequence: bigint; value?: TaskContent }>;
}

interface DoubaoMessageInput {
  sessionId: string;
  localMessageId: string;
  sendMessageId: string;
  attachmentMessages?: { localMessageId: string; sendMessageId: string }[];
  attachmentNames?: string[];
  conversationId: string;
  queryMs: number;
  input: string;
}

export interface DoubaoChatContent extends DoubaoMessageInput {
  receiveMessageId: string;
  recovered?: true;
  output: string;
  finished: boolean;
  finishedFileReply?: string;
  finishMs?: number;
  finishReason?: string;
  modelId?: string;
}

export interface DoubaoWorkAttachmentInput extends DoubaoMessageInput {
  workMode: true;
  attachmentNames: string[];
}

type TaskContent = DoubaoChatContent | DoubaoWorkAttachmentInput;

/** Read only Chromium write-ahead logs and immutable tables. New messages rewrite the
 * client's task store there, including their exact request/session identities.
 * The database remains owned and locked by the client. Raw state never enters
 * Pilot checkpoints, and completed requests keep the existing log cursor.
 */
export class DoubaoChatReader {
  private readonly files = new Map<string, Source>();
  private bodyReadBytes = 0;

  constructor(private readonly userDataRoot: string, private readonly maxCacheBytes = MAX_CACHE_BYTES,
    private readonly client: DoubaoClient = 'doubao') {}

  clear(): void { this.files.clear(); }

  stats(): { files: number; bodyReadBytes: number; retainedBytes: number } {
    return { files: this.files.size, bodyReadBytes: this.bodyReadBytes,
      retainedBytes: [...this.files.values()].reduce((sum, source) => sum + source.fragmentBytes
        + (source.tableChunks?.reduce((bytes, chunk) => bytes + chunk.length, 0) ?? 0)
        + (source.tableBytes ?? 0)
        + storeBytes(source.tableStores)
        + storeBytes(source.stores), 0) };
  }

  async find(sessionId: string, budget: DoubaoWorkBudget): Promise<DoubaoChatContent | undefined> {
    const content = await this.findTask(sessionId, budget);
    return content && 'output' in content ? content : undefined;
  }

  async findWorkAttachment(sessionId: string, budget: DoubaoWorkBudget): Promise<DoubaoWorkAttachmentInput | undefined> {
    const content = await this.findTask(sessionId, budget);
    return content && 'workMode' in content ? content : undefined;
  }

  private async findTask(sessionId: string, budget: DoubaoWorkBudget): Promise<TaskContent | undefined> {
    if (!ID.test(sessionId)) return undefined;
    const names: string[] = [];
    const profiles = await fs.readdir(this.userDataRoot, { withFileTypes: true });
    const selectedProfiles = profiles.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()
      && /^(?:Default|Profile \d+)$/.test(entry.name));
    if (selectedProfiles.length > 16) throw new Error('Doubao chat profile capacity exceeded');
    for (const profile of selectedProfiles) {
      const storage = this.client === 'doubao' ? 'chrome_doubao-chat' : 'chrome_doubaowork-chat';
      const directory = path.join(this.userDataRoot, profile.name, 'IndexedDB', `${storage}_0.indexeddb.leveldb`);
      try {
        const logs = (await fs.readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile()
          && !entry.isSymbolicLink() && /^\d+\.(?:log|ldb)$/.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name));
        for (const log of logs) names.push(path.join(directory, log.name));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    if (names.length > MAX_FILES) throw new Error('Doubao chat file capacity exceeded');
    const observations = new Map<string, { sequence: bigint; value?: TaskContent }>();
    let readError: unknown;
    for (const name of this.files.keys()) if (!names.includes(name)) this.files.delete(name);
    for (const name of names) {
      try { await this.read(name, budget, sessionId); }
      catch (error) {
        if (error instanceof DoubaoWorkDeferred) throw error;
        readError = error; continue;
      }
      const source = this.files.get(name);
      if (source?.readError && !source.recoveredRequests?.has(sessionId)) { readError = source.readError; continue; }
      for (const snapshot of source?.stores.values() ?? []) {
        const observation = snapshot.tasks.get(sessionId);
        if (!observation) continue;
        const key = `${path.dirname(name)}:${snapshot.key}`;
        const previous = observations.get(key);
        if (!previous || observation.sequence > previous.sequence) observations.set(key, observation);
        else if (observation.sequence === previous.sequence
          && JSON.stringify(observation.value) !== JSON.stringify(previous.value)) return undefined;
      }
    }
    if (readError) throw readError;
    const results = [...observations.values()].flatMap(observation => observation.value ? [observation.value] : []);
    if (results.length > 1 && results.some(task => JSON.stringify(task) !== JSON.stringify(results[0]))) return undefined;
    return results[0];
  }

  private async read(name: string, budget: DoubaoWorkBudget, sessionId: string): Promise<void> {
    const isTable = name.endsWith('.ldb');
    const handle = await fs.open(name, 'r');
    try {
      const stat = await handle.stat({ bigint: true });
      const size = Number(stat.size);
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
      const tableVersion = isTable ? `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : undefined;
      let source = this.files.get(name);
      if (source?.anchor && source.anchorOffset !== undefined && size >= source.offset) {
        const anchor = Buffer.alloc(source.anchor.length);
        await budget.read(handle, anchor, anchor.length, source.anchorOffset, true);
        if (!source.anchor.equals(anchor)) source = undefined;
      }
      if (!source || source.identity !== identity || source.tableVersion !== tableVersion || size < source.offset) {
        source = { identity, tableVersion, offset: 0, fragment: [], fragmentBytes: 0, stores: new Map(), touchedMs: Date.now() };
        this.files.set(name, source);
      }
      if (isTable) {
        if (source.tableParseFailure) throw source.tableParseFailure.error;
        if (size > MAX_RECORD_BYTES) throw new Error('Doubao chat table capacity exceeded');
        source.tableChunks ??= [];
        while (source.offset < size) {
          const length = Math.min(64 * 1024, size - source.offset);
          if (budget.remainingBytes < length || budget.exhausted) throw new DoubaoWorkDeferred('cycle_budget');
          const chunk = Buffer.allocUnsafe(length);
          const bytes = await budget.read(handle, chunk, length, source.offset);
          if (bytes !== length) throw new Error('Doubao chat table changed during read');
          this.bodyReadBytes += bytes;
          source.tableChunks.push(chunk); source.offset += bytes;
        }
        if (source.tableChunks.length) {
          source.tableEntries = chatTableEntries(Buffer.concat(source.tableChunks));
          source.tableBytes = source.offset;
          source.tableStores = new Map();
          source.tableChunks = [];
        }
        while (source.tableEntries) {
          if (budget.exhausted) throw new DoubaoWorkDeferred('cycle_budget');
          let record;
          let snapshot;
          try {
            record = source.tableEntries.next();
            if (!record.done) snapshot = decodeChatValue(record.value.key, record.value.value, record.value.sequence);
          }
          catch (error) {
            source.tableStores = undefined; source.tableEntries = undefined; source.tableBytes = 0;
            // The same immutable bytes cannot decode on the next poll. Keep
            // the failure (not the table body) until the file version changes.
            source.tableParseFailure = { error };
            throw error;
          }
          if (record.done) {
            this.consume([...(source.tableStores?.values() ?? [])], source, sessionId);
            source.tableEntries = undefined; source.tableStores = undefined; source.tableBytes = 0; break;
          }
          if (snapshot) {
            mergeStoreObservation(source.tableStores!, snapshot);
            limitStoreTasks(source.tableStores!, sessionId);
          }
          budget.record(); await budget.yieldIfNeeded();
        }
        return;
      }
      while (source.offset < size) {
        const readStart = source.offset;
        const available = Math.min(BLOCK_BYTES - source.offset % BLOCK_BYTES, size - source.offset);
        if (available < 7) {
          if ((source.offset + available) % BLOCK_BYTES === 0) { source.offset += available; continue; }
          return;
        }
        if (budget.remainingBytes < available || budget.exhausted) throw new DoubaoWorkDeferred('cycle_budget');
        const buffer = Buffer.allocUnsafe(available);
        const bytes = await budget.read(handle, buffer, available, source.offset);
        this.bodyReadBytes += bytes;
        if (bytes !== available) throw new Error('Doubao chat WAL changed during read');
        let position = 0;
        while (position + 7 <= bytes) {
          const length = buffer.readUInt16LE(position + 4), type = buffer[position + 6];
          if (length === 0 && type === 0) { position = bytes; source.offset = readStart + bytes; break; }
          if (position + 7 + length > bytes) {
            const blockEnd = readStart + bytes;
            // Only the final incomplete block can gain the missing bytes.
            // Resume at the next block and require fresh request evidence.
            if (blockEnd % BLOCK_BYTES !== 0) break;
            source.offset = blockEnd;
            source.fragment = [];
            source.fragmentBytes = 0;
            source.readError = new Error('Invalid Doubao chat WAL record length');
            source.recoveredRequests = new Set();
            throw source.readError;
          }
          const payload = buffer.subarray(position + 7, position + 7 + length);
          if (chatCrc32c(buffer.subarray(position + 6, position + 7 + length)) !== unmaskChatCrc(buffer.readUInt32LE(position))) {
            source.offset = readStart + position + 7 + length;
            source.fragment = []; source.fragmentBytes = 0;
            source.readError = new Error('Doubao chat WAL checksum mismatch');
            source.recoveredRequests = new Set();
            throw source.readError;
          }
          if (type === 1 || type === 2) { source.fragment = []; source.fragmentBytes = 0; }
          if (![1, 2, 3, 4].includes(type) || ((type === 3 || type === 4) && source.fragmentBytes === 0)) {
            source.offset = readStart + position + 7 + length;
            source.fragment = []; source.fragmentBytes = 0;
            source.readError = new Error('Invalid Doubao chat WAL fragment');
            source.recoveredRequests = new Set();
            throw source.readError;
          }
          const fragments = [...source.fragment, Buffer.from(payload)];
          const fragmentBytes = source.fragmentBytes + payload.length;
          if (fragmentBytes > MAX_RECORD_BYTES) {
            source.offset = readStart + position + 7 + length;
            source.fragment = []; source.fragmentBytes = 0;
            source.readError = new Error('Doubao chat WAL record capacity exceeded');
            source.recoveredRequests = new Set();
            throw source.readError;
          }
          if (type === 1 || type === 4) {
            source.offset = readStart + position + 7 + length;
            source.fragment = []; source.fragmentBytes = 0;
            try { this.consume(decodeChatSnapshots(Buffer.concat(fragments)), source, sessionId); }
            catch (error) { source.readError = error; source.recoveredRequests = new Set(); throw error; }
            source.fragment = []; source.fragmentBytes = 0;
          } else { source.fragment = fragments; source.fragmentBytes = fragmentBytes; }
          budget.record();
          position += 7 + length;
          source.offset = readStart + position;
          await budget.yieldIfNeeded();
        }
        if (bytes - position < 7 && (readStart + bytes) % BLOCK_BYTES === 0) {
          source.offset = readStart + bytes; position = bytes;
        }
        // A trailing partial physical record is retried on the next cycle.
        if (position < bytes) return;
      }
    } finally {
      try {
        const source = this.files.get(name);
        if (source && !isTable && source.offset > 0 && budget.remainingBytes >= 32) {
          const length = Math.min(32, source.offset), anchor = Buffer.alloc(length);
          if (await budget.read(handle, anchor, length, source.offset - length, true) === length) {
            source.anchor = anchor; source.anchorOffset = source.offset - length;
          }
        }
      } finally { await handle.close(); }
    }
  }

  private consume(snapshots: ChatStoreSnapshot[], source: Source, sessionId: string): void {
    for (const snapshot of snapshots) {
      mergeStoreObservation(source.stores, snapshot);
      if (source.readError) {
        for (const [id, observation] of snapshot.tasks) if (observation.value) source.recoveredRequests?.add(id);
      }
    }
    limitStoreTasks(source.stores, sessionId);
    if (source.recoveredRequests) {
      const retainedIds = new Set([...source.stores.values()].flatMap(store => [...store.tasks.keys()]));
      for (const id of source.recoveredRequests) if (!retainedIds.has(id)) source.recoveredRequests.delete(id);
    }
    source.touchedMs = Date.now();
    const oldest = [...this.files.values()].sort((a, b) => a.touchedMs - b.touchedMs);
    for (const candidate of oldest) {
      while (this.stats().retainedBytes > this.maxCacheBytes && evictStoreTask(candidate.stores, sessionId)) {}
    }
  }
}

function mergeStoreObservation(stores: Map<string, ChatStoreSnapshot>, snapshot: ChatStoreSnapshot): void {
  let current = stores.get(snapshot.key);
  if (!current) {
    current = { key: snapshot.key, sequence: snapshot.sequence, tasks: new Map() };
    stores.set(snapshot.key, current);
  }
  if (snapshot.sequence > current.sequence) current.sequence = snapshot.sequence;
  for (const [id, observation] of snapshot.tasks) {
    const previous = current.tasks.get(id);
    if (!previous || observation.sequence > previous.sequence) current.tasks.set(id, observation);
  }
}

function storeBytes(stores: Map<string, ChatStoreSnapshot> | undefined): number {
  let bytes = 0;
  for (const snapshot of stores?.values() ?? []) {
    bytes += snapshot.key.length + 64;
    for (const observation of snapshot.tasks.values()) {
      bytes += 512;
      if (observation.value) {
        bytes += Buffer.byteLength(observation.value.input);
        if ('output' in observation.value) {
          bytes += Buffer.byteLength(observation.value.output) + Buffer.byteLength(observation.value.finishedFileReply ?? '');
        }
        for (const name of observation.value.attachmentNames ?? []) bytes += Buffer.byteLength(name) + 16;
        for (const attachment of observation.value.attachmentMessages ?? []) {
          bytes += 64 + attachment.localMessageId.length + attachment.sendMessageId.length;
        }
      }
    }
  }
  return bytes;
}

function evictStoreTask(stores: Map<string, ChatStoreSnapshot>, sessionId: string): boolean {
  for (const snapshot of stores.values()) {
    const id = [...snapshot.tasks.keys()].find(key => key !== sessionId);
    if (id) { snapshot.tasks.delete(id); return true; }
  }
  return false;
}

function limitStoreTasks(stores: Map<string, ChatStoreSnapshot>, sessionId: string): void {
  if (stores.size > MAX_TASKS) throw new Error('Doubao chat task-store capacity exceeded');
  let count = [...stores.values()].reduce((sum, snapshot) => sum + snapshot.tasks.size, 0);
  while (count > MAX_TASKS && evictStoreTask(stores, sessionId)) count--;
}

/** Chromium stores a Blink envelope around a V8-serialized plain object. */
export function decodeChatWriteBatch(record: Buffer): { sequence: bigint; value: DoubaoChatContent }[] {
  return decodeChatSnapshots(record).flatMap(snapshot => [...snapshot.tasks.values()].flatMap(observation =>
    observation.value && 'output' in observation.value ? [{ sequence: observation.sequence, value: observation.value }] : []));
}

function decodeChatSnapshots(record: Buffer): ChatStoreSnapshot[] {
  if (record.length < 12) throw new Error('Invalid Doubao chat write batch');
  const sequence = record.readBigUInt64LE(0), count = record.readUInt32LE(8);
  if (count > 65536) throw new Error('Doubao chat write batch capacity exceeded');
  let position = 12;
  const output: ChatStoreSnapshot[] = [];
  for (let index = 0; index < count; index++) {
    const type = record[position++];
    const keyLength = varint(record, position); position = keyLength.end;
    const key = record.subarray(position, position + keyLength.value); position += keyLength.value;
    if (position > record.length || ![0, 1].includes(type)) throw new Error('Invalid Doubao chat write batch entry');
    if (type === 0) {
      const snapshot = decodeChatValue(key, Buffer.alloc(0), sequence + BigInt(index));
      if (snapshot) output.push(snapshot);
      continue;
    }
    const valueLength = varint(record, position); position = valueLength.end;
    const value = record.subarray(position, position + valueLength.value); position += valueLength.value;
    if (position > record.length) throw new Error('Truncated Doubao chat write batch');
    const snapshot = decodeChatValue(key, value, sequence + BigInt(index));
    if (snapshot) output.push(snapshot);
  }
  if (position !== record.length) throw new Error('Invalid Doubao chat write batch length');
  return output;
}

function decodeChatValue(key: Buffer, value: Buffer, sequence: bigint): ChatStoreSnapshot | undefined {
  if (!isChatTaskKey(key)) return undefined;
  const snapshot: ChatStoreSnapshot = { key: key.toString('hex'), sequence, tasks: new Map() };
  if (!value.length) return snapshot;
  const version = varint(value, 0);
  let payload = value.subarray(version.end);
  if (!payload.length) return snapshot; // IndexedDB version-only record, no serialized tasks.
  if (payload.subarray(0, BLINK_SNAPPY_WRAPPER.length).equals(BLINK_SNAPPY_WRAPPER)) {
    payload = decompressChatSnappy(payload.subarray(BLINK_SNAPPY_WRAPPER.length));
  }
  if (!payload.subarray(0, BLINK_ENVELOPE.length).equals(BLINK_ENVELOPE)) {
    throw new Error('Unsupported Doubao chat task-store encoding');
  }
  const state = deserialize(payload.subarray(BLINK_ENVELOPE.length - 2));
  const tasks = state?.state?.mainTaskDataMap;
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) throw new Error('Invalid Doubao chat task-store snapshot');
  for (const [sessionId, task] of Object.entries(tasks).slice(-MAX_TASKS)) {
    const projected = projectChatTask(sessionId, task);
    if (ID.test(sessionId)) snapshot.tasks.set(sessionId, { sequence, value: projected });
  }
  return snapshot;
}

function isChatTaskKey(key: Buffer): boolean {
  if (key.length < 8) return false;
  // IndexedDB assigns database and object-store IDs per local installation.
  // The prefix encodes their byte lengths, followed by a data index ID of 1.
  const databaseBytes = (key[0] >> 5) + 1;
  const storeBytes = ((key[0] >> 2) & 7) + 1;
  const indexBytes = (key[0] & 3) + 1;
  const storeStart = 1 + databaseBytes;
  const indexStart = storeStart + storeBytes;
  const stringStart = indexStart + indexBytes;
  if (stringStart + 2 > key.length
    || !key.subarray(1, storeStart).some(byte => byte !== 0)
    || !key.subarray(storeStart, indexStart).some(byte => byte !== 0)
    || key[indexStart] !== 1 || key.subarray(indexStart + 1, stringStart).some(byte => byte !== 0)
    || key[stringStart] !== 1) return false;
  const length = varint(key, stringStart + 1);
  if (length.end + length.value * 2 !== key.length || length.value > 256) return false;
  const text = Buffer.from(key.subarray(length.end)); text.swap16();
  return /^im-sdk:user:\d+:default-chat-im-protocol-store$/.test(text.toString('utf16le'));
}

function projectChatTask(sessionId: string, value: unknown): TaskContent | undefined {
  const task = value as Record<string, any>;
  const option = task?.requestQuery?.syncTask?.option;
  if (!ID.test(sessionId) || task?.sessionId !== sessionId || option?.unique_key !== sessionId) return undefined;
  const sent = Object.values(task.sentMessages ?? {}) as Record<string, any>[];
  if (!sent.length || sent.length > 9) return undefined;
  // Office requests share the message store but not the chat reply protocol.
  // Only project a single text prompt and its same-conversation file sends.
  if (option.agent_mode === 1 && (option.conversation_mode === 2 || option.conversation_mode === undefined)
    && Number.isSafeInteger(option.create_time_ms)) {
    const input = projectSentMessages(sent, sessionId, false, sent[0]?.extra?.conversation_id);
    return input?.attachmentNames?.length && Buffer.byteLength(input.input) <= MAX_WORK_INPUT_BYTES ? { ...input, sessionId, queryMs: option.create_time_ms,
      attachmentNames: input.attachmentNames, workMode: true } : undefined;
  }
  if (option.conversation_mode !== undefined && option.conversation_mode !== 1) return undefined;
  const recovered = option.agent_mode === undefined && option.create_time_ms === undefined
    && option.recovery_option?.is_recovery === true && Number.isSafeInteger(task.createTime);
  if (!recovered && (option.agent_mode !== 2 || !Number.isSafeInteger(option.create_time_ms))) return undefined;
  const queryMs: number = recovered ? task.createTime : option.create_time_ms;
  const received = Object.values(task.receivedMessages ?? {}) as Record<string, any>[];
  if (received.length !== 1) return undefined;
  const output = received[0], b = output?.extra;
  if (output?.sessionId !== sessionId || b?.user_type !== 2 || !chatId(b.message_id)
    || !chatId(b.reply_id) || !chatId(b.conversation_id)) return undefined;
  const input = projectSentMessages(sent, sessionId, recovered, b.conversation_id, b.reply_id);
  if (!input || (recovered && !input.attachmentMessages?.length)) return undefined;
  const outputText = chatText(b.content_blocks_v2, !!input.attachmentMessages?.length);
  if (!outputText) return undefined;
  const finishMs = Number(b.ext?.finish_time_ms);
  return { ...input, sessionId, receiveMessageId: b.message_id,
    ...(recovered ? { recovered: true } : {}), queryMs, output: outputText.value,
    finished: b.ext?.is_finish === '1' && outputText.finished,
    ...(b.ext?.is_finish === undefined && outputText.finishedFileReply ? { finishedFileReply: outputText.finishedFileReply } : {}),
    ...(Number.isSafeInteger(finishMs) && finishMs >= queryMs ? { finishMs } : {}),
    ...(typeof b.ext?.finish_reason_chat === 'string' ? { finishReason: b.ext.finish_reason_chat.slice(0, 128) } : {}),
    ...(typeof b.ext?.model_id === 'string' && ID.test(b.ext.model_id) ? { modelId: b.ext.model_id } : {}) };
}

function projectSentMessages(sent: Record<string, any>[], sessionId: string, recovered: boolean, conversationId: unknown,
  replyTo?: string): Omit<DoubaoMessageInput, 'sessionId' | 'queryMs'> | undefined {
  if (!chatId(conversationId)) return undefined;
  const attachmentMessages: NonNullable<DoubaoMessageInput['attachmentMessages']> = [];
  const names: unknown[] = [];
  const sendIds = new Set<string>(), localIds = new Set<string>();
  let prompt: { localMessageId: string; sendMessageId: string; text: string } | undefined;
  for (const input of sent) {
    const a = input?.extra;
    // Recovery snapshots mint fresh wrapper IDs; the SDK keeps the original
    // local message ID carried by the recovered message itself.
    const localMessageId = recovered ? a?.local_message_id : input?.uniqueId;
    if (input?.sessionId !== sessionId || a?.user_type !== 1 || a.conversation_id !== conversationId
      || !chatId(localMessageId) || !chatId(a.message_id) || sendIds.has(a.message_id) || localIds.has(localMessageId)) return undefined;
    sendIds.add(a.message_id);
    localIds.add(localMessageId);
    const ids = { localMessageId, sendMessageId: a.message_id };
    const fileOnly = attachmentOnly(a.content_blocks_v2);
    if (replyTo === undefined ? !fileOnly : a.message_id === replyTo) {
      const text = chatText(a.content_blocks_v2, false);
      if (prompt || !text) return undefined;
      prompt = { ...ids, text: text.value };
    } else {
      if (!fileOnly) return undefined;
      attachmentMessages.push(ids);
      for (const block of a.content_blocks_v2) {
        for (const attachment of block.content.attachment_block.attachments.slice(0, MAX_DOUBAO_ATTACHMENTS)) {
          names.push(attachment?.file?.name);
        }
      }
    }
  }
  if (!prompt) return undefined;
  const attachmentNames = doubaoAttachmentNames(names);
  return { localMessageId: prompt.localMessageId, sendMessageId: prompt.sendMessageId, conversationId, input: prompt.text,
    ...(attachmentMessages.length ? { attachmentMessages } : {}),
    ...(attachmentNames.length ? { attachmentNames } : {}) };
}

function chatId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function attachmentOnly(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.length > 0 && blocks.length <= 128 && blocks.every(block => {
    const attachments = block?.content?.attachment_block?.attachments;
    return block?.block_type === 10052 && Array.isArray(attachments) && attachments.length > 0;
  });
}

const FILE_OPERATION_BLOCK = 10019;
const ATTACHMENT_REPLY_PRESENTATION = new Map<number, string>([
  [10091, 'elapsed_block'],
  [10040, 'thinking_block'],
  [FILE_OPERATION_BLOCK, 'file_operation_block'],
]);

function chatText(blocks: unknown, attachmentReply: boolean): { value: string; finished: boolean; finishedFileReply?: string } | undefined {
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 128) return undefined;
  const parts: string[] = [];
  let finished = true;
  let fileReplyStart = -1;
  let tailFinished = true;
  for (const block of blocks) {
    if (block?.block_type === 10000 && typeof block.content?.text_block?.text === 'string') {
      if (!attachmentReply || block.content.text_block.text.length > 0) parts.push(block.content.text_block.text);
      finished &&= block.is_finish === true;
      tailFinished &&= block.is_finish === true;
    } else {
      const presentation = attachmentReply ? ATTACHMENT_REPLY_PRESENTATION.get(block?.block_type) : undefined;
      const details = presentation ? block?.content?.[presentation] : undefined;
      if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
      // Only the finished text after the last completed file operation is a
      // candidate. An ended preamble or card alone is not a received answer.
      fileReplyStart = block.block_type === FILE_OPERATION_BLOCK && block.is_finish === true ? parts.length : -1;
      tailFinished = true;
    }
  }
  const text = parts.join('\n');
  if (Buffer.byteLength(text) > MAX_CONTENT_BYTES) return undefined;
  const fileReply = fileReplyStart >= 0 && tailFinished ? parts.slice(fileReplyStart).join('\n') : '';
  return { value: text, finished: finished && parts.length > 0, ...(fileReply.trim() ? { finishedFileReply: fileReply } : {}) };
}
