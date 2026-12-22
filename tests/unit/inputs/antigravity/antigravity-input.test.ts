import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

const sqliteMockState = vi.hoisted(() => ({ unavailable: false }));
const watchMockState = vi.hoisted(() => ({ watch: undefined as typeof import('node:fs').watch | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: (...args: Parameters<typeof actual.watch>) => (watchMockState.watch ?? actual.watch)(...args),
  };
});
vi.mock('../../../../src/utils/node-sqlite.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/utils/node-sqlite.js')>();
  return {
    ...actual,
    loadDatabaseSync: () => (sqliteMockState.unavailable ? null : actual.loadDatabaseSync()),
  };
});

import { AntigravityDbReadCache } from '../../../../src/inputs/antigravity/sqlite-reader.js';
import * as sqliteReader from '../../../../src/inputs/antigravity/sqlite-reader.js';
import { type DatabaseSyncInstance, loadDatabaseSync, SQLITE_SYNC_PAGE } from '../../../../src/utils/node-sqlite.js';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { ClientType, MULTIMODAL_SUPPORTED_AGENT_IDS, type AgentActivityEntry } from '../../../../src/types/index.js';
import { resolveAgentSystem } from '../../../../src/normalization/agent-system-map.js';
import { expandAgentInputEvents } from '../../../../src/normalization/agent-input-dual-write.js';
import { applyAgentContentPolicy } from '../../../../src/normalization/agent-content-policy.js';
import { WorkspacePolicy } from '../../../../src/core/workspace-policy.js';
import { MultimodalProcessor, type PathToUriFn } from '../../../../src/multimodal/index.js';
import {
  AntigravityInput,
  type AntigravityClientType,
  decodeProtoFields,
  extractWorkspacePathFromBlob,
  modelNameFromId,
  normalizeAntigravityModel,
  parseDurationNs,
  parseTimestampMs,
  readAntigravityConversationDb,
  readAntigravityTranscript,
  resolveAntigravityProvider,
} from '../../../../src/inputs/antigravity/index.js';

class TestAntigravityInput extends AntigravityInput {
  poll(): void { this.onPoll(); }
}

// --- Minimal Protobuf encoder helpers for test fixtures ---

function encodeVarint(value: number | bigint): Uint8Array {
  let v = BigInt(value);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return new Uint8Array(bytes);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function protoVarintField(fieldNumber: number, value: number | bigint): Uint8Array {
  return concatBytes(encodeVarint((fieldNumber << 3) | 0), encodeVarint(value));
}

function protoBytesField(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes(encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload);
}

function protoStringField(fieldNumber: number, text: string): Uint8Array {
  return protoBytesField(fieldNumber, new TextEncoder().encode(text));
}

function protoTimestamp(seconds: number, nanos = 0): Uint8Array {
  return concatBytes(
    protoVarintField(1, seconds),
    ...(nanos > 0 ? [protoVarintField(2, nanos)] : []),
  );
}

function protoDuration(seconds: number, nanos = 0): Uint8Array {
  return concatBytes(
    ...(seconds > 0 ? [protoVarintField(1, seconds)] : []),
    ...(nanos > 0 ? [protoVarintField(2, nanos)] : []),
  );
}

interface UsageFixture {
  modelId?: number;
  inputTokens?: number;
  totalOutputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
  visibleOutputTokens?: number;
  provider?: number;
  messageId?: string;
  responseId?: string;
  providerAssignedMessageId?: string;
}

function encodeModelUsage(u: UsageFixture): Uint8Array {
  const parts: Uint8Array[] = [];
  if (u.modelId) parts.push(protoVarintField(1, u.modelId));
  if (u.inputTokens) parts.push(protoVarintField(2, u.inputTokens));
  if (u.totalOutputTokens) parts.push(protoVarintField(3, u.totalOutputTokens));
  if (u.cacheCreationTokens) parts.push(protoVarintField(4, u.cacheCreationTokens));
  if (u.cacheReadTokens) parts.push(protoVarintField(5, u.cacheReadTokens));
  if (u.provider) parts.push(protoVarintField(6, u.provider));
  if (u.messageId) parts.push(protoStringField(7, u.messageId));
  if (u.reasoningTokens) parts.push(protoVarintField(9, u.reasoningTokens));
  if (u.visibleOutputTokens) parts.push(protoVarintField(10, u.visibleOutputTokens));
  if (u.responseId) parts.push(protoStringField(11, u.responseId));
  if (u.providerAssignedMessageId) parts.push(protoStringField(12, u.providerAssignedMessageId));
  return concatBytes(...parts);
}

function encodeGeneratorMetadata(opts: {
  model?: string;
  modelId?: number;
  usage?: UsageFixture;
  retries?: UsageFixture[];
  timestampSec?: number;
  ttftSec?: number;
  streamSec?: number;
  stepIndices?: number[];
}): Uint8Array {
  const chatParts: Uint8Array[] = [];
  if (opts.modelId) chatParts.push(protoVarintField(3, opts.modelId));
  if (opts.usage) chatParts.push(protoBytesField(4, encodeModelUsage(opts.usage)));
  if (opts.timestampSec) {
    chatParts.push(protoBytesField(9, protoBytesField(4, protoTimestamp(opts.timestampSec))));
  }
  if (opts.ttftSec !== undefined) {
    const secs = Math.floor(opts.ttftSec);
    const nanos = Math.round((opts.ttftSec - secs) * 1e9);
    chatParts.push(protoBytesField(11, protoDuration(secs, nanos)));
  }
  if (opts.streamSec !== undefined) {
    const secs = Math.floor(opts.streamSec);
    const nanos = Math.round((opts.streamSec - secs) * 1e9);
    chatParts.push(protoBytesField(12, protoDuration(secs, nanos)));
  }
  for (const retry of opts.retries ?? []) {
    chatParts.push(protoBytesField(17, protoBytesField(2, encodeModelUsage(retry))));
  }
  if (opts.model) chatParts.push(protoStringField(19, opts.model));

  const rootParts: Uint8Array[] = [protoBytesField(1, concatBytes(...chatParts))];
  if (opts.stepIndices && opts.stepIndices.length > 0) {
    const packed = concatBytes(...opts.stepIndices.map((i) => encodeVarint(i)));
    rootParts.push(protoBytesField(2, packed));
  }
  return concatBytes(...rootParts);
}

function encodeStepMetadata(opts: {
  timestampSec?: number;
  usage?: UsageFixture;
  model?: string;
  modelId?: number;
  provider?: number;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (opts.timestampSec) parts.push(protoBytesField(1, protoTimestamp(opts.timestampSec)));
  if (opts.usage) parts.push(protoBytesField(9, encodeModelUsage(opts.usage)));
  if (opts.model || opts.modelId || opts.provider) {
    const info: Uint8Array[] = [];
    if (opts.modelId) info.push(protoVarintField(1, opts.modelId));
    if (opts.provider) info.push(protoVarintField(7, opts.provider));
    if (opts.model) info.push(protoStringField(12, opts.model));
    parts.push(protoBytesField(24, concatBytes(...info)));
  }
  return concatBytes(...parts);
}

function createConversationDb(
  dbPath: string,
  opts: {
    genRows: Array<[number, Uint8Array]>;
    stepRows?: Array<[number, Uint8Array]>;
    trajectoryBlob?: Uint8Array;
  },
): void {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) throw new Error('node:sqlite required for tests');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB);
    `);
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    for (const [idx, blob] of opts.genRows) {
      insGen.run(idx, blob, blob.length);
    }
    const insStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
    for (const [idx, blob] of opts.stepRows ?? []) {
      insStep.run(idx, blob);
    }
    if (opts.trajectoryBlob) {
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
        'main',
        opts.trajectoryBlob,
      );
    }
  } finally {
    db.close();
  }
}

function createForkReferences(db: DatabaseSyncInstance, type: number, parentEnd = 1) {
  db.exec(`
    CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_type INTEGER);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    UPDATE steps SET step_type = 15;
  `);
  db.prepare("INSERT INTO trajectory_meta VALUES ('branch', ?)").run(type);
  if (type === 22) db.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (?, 101, x'')").run(parentEnd + 1);
  const add = db.prepare('INSERT INTO parent_references VALUES (?, ?)');
  return (idx: number, parent: string, end: number) => add.run(idx, concatBytes(
    protoStringField(1, 'trajectory'), protoVarintField(2, end), protoVarintField(3, 4),
    protoVarintField(4, 15), protoVarintField(5, 2), protoStringField(6, parent),
  ));
}

function captureTraceSpans(turnIdleTimeoutMs?: number) {
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({
    enabled: true,
    serviceName: 'antigravity-test',
    endpoints: [{ endpoint: 'http://127.0.0.1:4318/v1/traces' }],
    turnIdleTimeoutMs,
  }, undefined, () => ({
    export(batch, callback) {
      spans.push(...batch);
      callback({ code: ExportResultCode.SUCCESS });
    },
    shutdown: async () => {},
  }));
  return { spans, flusher };
}

describe('Antigravity protobuf & model normalizer', () => {
  it('decodes protobuf timestamps, durations, and rejects truncated blobs', () => {
    const ts = parseTimestampMs(protoTimestamp(1_778_000_000, 250_000_000));
    expect(ts).toBe(1_778_000_000_250);

    const dur = parseDurationNs(protoDuration(1, 500_000_000));
    expect(dur).toBe(1_500_000_000);
    // Reject nanos >= 1e9
    expect(parseDurationNs(protoDuration(0, 1_500_000_000))).toBeUndefined();

    // Extract workspace URI cleanly with spaces (%20), non-ASCII UTF-8, and adjacent protobuf fields
    const wsBlob = concatBytes(
      protoStringField(1, 'file:///Users/dev/my%20repo/%E4%B8%AD%E6%96%87'),
      protoStringField(15, 'adjacent-field-with-tag-z'),
    );
    expect(extractWorkspacePathFromBlob(wsBlob)).toBe('/Users/dev/my repo/中文');

    // Truncated length-delimited field throws cleanly
    expect(() => decodeProtoFields(new Uint8Array([0x0a, 0x10, 0x01, 0x02]))).toThrow();
    // Overflowing varint (>10 bytes) throws cleanly
    expect(() => decodeProtoFields(new Uint8Array(12).fill(0x80))).toThrow();
  });

  it('normalizes Antigravity display names, model IDs, and providers', () => {
    expect(normalizeAntigravityModel('Gemini 3.8 Flash (High)')).toBe('gemini-3.8-flash-high');
    expect(normalizeAntigravityModel('Gemini 4 Neon (Medium)')).toBe('gemini-4-neon-medium');
    expect(normalizeAntigravityModel('model_placeholder_m318')).toBe('gemini-3.8-flash-high');
    expect(modelNameFromId(1318)).toBe('gemini-3.8-flash-high');
    expect(modelNameFromId(1402)).toBe('claude-opus-5-5');
    expect(resolveAntigravityProvider('gemini-4-neon-medium')).toBe('gcp.gemini');
    expect(resolveAntigravityProvider('claude-opus-5-5')).toBe('anthropic');
    expect(resolveAntigravityProvider('gpt-oss-120b-medium')).toBe('openai');
  });

  it('maps all three Antigravity client types to the antigravity agent system', () => {
    expect(resolveAgentSystem(ClientType.Antigravity)).toBe('antigravity');
    expect(resolveAgentSystem(ClientType.AntigravityCli)).toBe('antigravity');
  });
});

describe('Antigravity SQLite reader & AntigravityInput', () => {
  let tmpDir: string;
  let stateStore: StateStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-antigravity-test-'));
    stateStore = new StateStore(path.join(tmpDir, 'state.json'));
    await stateStore.load();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('reads step usage and every explicit workspace root before gen_metadata exists', async () => {
    const dbPath = path.join(tmpDir, 'steps-only.db');
    const folder = path.join(tmpDir, 'folder');
    const gitRoot = path.join(tmpDir, 'git root');
    const secondary = path.join(tmpDir, 'secondary');
    createConversationDb(dbPath, {
      genRows: [],
      stepRows: [[0, encodeStepMetadata({
        timestampSec: 1_778_000_010,
        usage: { inputTokens: 30, responseId: 'steps-only' },
      })]],
      trajectoryBlob: protoBytesField(1, concatBytes(
        protoStringField(1, pathToFileURL(folder).href),
        protoStringField(2, pathToFileURL(gitRoot).href),
      )),
    });
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('DROP TABLE gen_metadata');
      const insert = db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)');
      for (let i = 0; i < 32; i++) insert.run(String(i), new Uint8Array());
      insert.run('secondary', protoStringField(7, pathToFileURL(secondary).href));
    } finally {
      db.close();
    }

    const snapshot = await readAntigravityConversationDb(dbPath);
    expect(snapshot?.workspacePath).toBe(folder);
    expect(snapshot?.workspacePaths).toEqual([folder, gitRoot, secondary]);
    expect(snapshot?.events.map(event => event.messageId)).toEqual(['steps-only']);
  });

  it('keeps SQLite tables on one snapshot while a writer commits between pages', async () => {
    const dbPath = path.join(tmpDir, 'wal-snapshot.db');
    const generation = (responseId: string) => encodeGeneratorMetadata({
      usage: { inputTokens: 30, responseId },
      stepIndices: [1],
    });
    createConversationDb(dbPath, {
      genRows: [[0, generation('before')]],
      stepRows: Array.from({ length: SQLITE_SYNC_PAGE }, (_, i) => [
        i,
        encodeStepMetadata({ timestampSec: 1_778_000_010 }),
      ]),
    });
    const DatabaseSync = loadDatabaseSync()!;
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; DROP TABLE trajectory_metadata_blob;');
      let checks = 0;
      const snapshot = await readAntigravityConversationDb(dbPath, () => {
        // The first step page establishes the snapshot. Commit before the second page.
        if (++checks === 3) {
          writer.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0').run(generation('after'));
        }
        return true;
      });
      expect(snapshot?.events.map(event => event.messageId)).toEqual(['before']);
      const next = await readAntigravityConversationDb(dbPath);
      expect(next?.events.map(event => event.messageId)).toEqual(['after']);
    } finally {
      writer.close();
    }
  });

  it('reads gen_metadata + steps, deduplicates mirrors/retries, and extracts workspace', async () => {
    const dbPath = path.join(tmpDir, 'session-1.db');
    const primaryUsage: UsageFixture = {
      inputTokens: 400,
      totalOutputTokens: 200,
      cacheCreationTokens: 30,
      cacheReadTokens: 500,
      reasoningTokens: 50,
      visibleOutputTokens: 150,
      responseId: 'resp-1',
    };
    const retryUsage: UsageFixture = {
      inputTokens: 100,
      totalOutputTokens: 20,
      visibleOutputTokens: 20,
      responseId: 'resp-retry-1',
    };
    const continuationUsage: UsageFixture = {
      inputTokens: 300,
      totalOutputTokens: 100,
      reasoningTokens: 25,
      visibleOutputTokens: 75,
      responseId: 'resp-2',
    };

    const trajBlob = concatBytes(
      protoBytesField(2, protoTimestamp(1_778_000_000)),
      protoStringField(10, 'file:///Users/dev/project-alpha'),
    );

    createConversationDb(dbPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: primaryUsage,
            // Include a mirror of primaryUsage (must be dropped) + one real retry (must be kept)
            retries: [primaryUsage, retryUsage],
            timestampSec: 1_778_000_010,
            ttftSec: 0.4,
            streamSec: 1.2,
            stepIndices: [1],
          }),
        ],
        [
          1,
          // Continuation without model inherits Gemini 3.8 Flash (High)
          encodeGeneratorMetadata({
            usage: continuationUsage,
            timestampSec: 1_778_000_020,
            stepIndices: [3],
          }),
        ],
      ],
      stepRows: [
        // Duplicate of primaryUsage in steps table should merge, not double-count
        [1, encodeStepMetadata({ timestampSec: 1_778_000_010, usage: primaryUsage })],
      ],
      trajectoryBlob: trajBlob,
    });

    const snapshot = await readAntigravityConversationDb(dbPath);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.sessionId).toBe('session-1');
    expect(snapshot!.workspacePath).toBe('/Users/dev/project-alpha');
    // primaryUsage (merged), retryUsage, continuationUsage -> 3 unique events
    expect(snapshot!.events).toHaveLength(3);

    const primary = snapshot!.events.find((e) => e.messageId === 'resp-1')!;
    expect(primary.model).toBe('gemini-3.8-flash-high');
    expect(primary.freshInputTokens).toBe(400);
    expect(primary.cacheReadTokens).toBe(500);
    expect(primary.cacheCreationTokens).toBe(30);
    expect(primary.totalOutputTokens).toBe(200);
    expect(primary.ttftNs).toBe(400_000_000);
    expect(primary.isRetry).toBe(false);
    expect(primary.sourceKeys).toEqual(['step:session-1:1', 'gen:session-1:0', 'gen-retry:session-1:0:0']);

    const retry = snapshot!.events.find((e) => e.messageId === 'resp-retry-1')!;
    expect(retry.isRetry).toBe(true);
    expect(retry.sourceKeys).toEqual(['gen-retry:session-1:0:1']);

    const cont = snapshot!.events.find((e) => e.messageId === 'resp-2')!;
    expect(cont.model).toBe('gemini-3.8-flash-high');
  });

  it('keeps distinct generation rows separate when they share a step or a weaker native ID', async () => {
    const dbPath = path.join(tmpDir, 'distinct-attempts.db');
    const first = { inputTokens: 20, totalOutputTokens: 10, messageId: 'shared', responseId: 'first' };
    const second = { ...first, responseId: 'second' };
    const anonymous = { inputTokens: 25, totalOutputTokens: 15 };
    createConversationDb(dbPath, {
      stepRows: [[4, encodeStepMetadata({ timestampSec: 1_778_000_000, usage: first })]],
      genRows: [first, second, anonymous, anonymous].map((usage, idx) => [
        idx,
        encodeGeneratorMetadata({ usage, timestampSec: 1_778_000_010 + idx, stepIndices: [4] }),
      ]),
    });

    const { events } = (await readAntigravityConversationDb(dbPath))!;
    expect(events.map((event) => event.sourceKeys)).toEqual([
      ['step:distinct-attempts:4', 'gen:distinct-attempts:0'],
      ['gen:distinct-attempts:1'],
      ['gen:distinct-attempts:2'],
      ['gen:distinct-attempts:3'],
    ]);
    expect(events[0]?.timestampMs).toBe(1_778_000_010_000);
    expect(events[0]?.identities).toEqual(['response:first']);
    expect(events[1]?.identities).toEqual(['response:second']);
  });

  it('matches a step usage without a native ID only to an unambiguous matching generation', async () => {
    const dbPath = path.join(tmpDir, 'weak-attempts.db');
    const usage = { inputTokens: 20, totalOutputTokens: 10 };
    createConversationDb(dbPath, {
      stepRows: [
        [4, encodeStepMetadata({ usage })],
        [6, encodeStepMetadata({ usage })],
      ],
      genRows: [
        [0, encodeGeneratorMetadata({ usage: { ...usage, responseId: 'unique' }, stepIndices: [4] })],
        [1, encodeGeneratorMetadata({ usage: { ...usage, inputTokens: 21 }, stepIndices: [4] })],
        [2, encodeGeneratorMetadata({ usage: { ...usage, responseId: 'ambiguous-1' }, stepIndices: [6] })],
        [3, encodeGeneratorMetadata({ usage: { ...usage, responseId: 'ambiguous-2' }, stepIndices: [6] })],
      ],
    });

    const { events } = (await readAntigravityConversationDb(dbPath))!;
    expect(events.find((event) => event.messageId === 'unique')?.sourceKeys).toEqual([
      'step:weak-attempts:4',
      'gen:weak-attempts:0',
    ]);
    expect(events).toHaveLength(5);
    expect(events.find((event) => event.key === 'step:weak-attempts:6')?.sourceKeys).toEqual([
      'step:weak-attempts:6',
    ]);
  });

  it.each([ClientType.Antigravity, ClientType.AntigravityCli])('keeps only local work on a persistent /fork or /branch in %s', async (agent) => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const file = path.join(tmpDir, 'state.json');
    const dbPath = path.join(dir, 'branch.db');
    const timestampSec = 1_778_000_000;
    const parent = { inputTokens: 7, responseId: 'inherited-parent' };
    const local = { inputTokens: 11, responseId: 'new-child' };
    const step = (usage: typeof parent) => encodeStepMetadata({ timestampSec, usage });
    createConversationDb(dbPath, {
      stepRows: [[1, step(parent)], [3, step(parent)]],
      genRows: [[0, encodeGeneratorMetadata({ usage: parent, retries: [parent], stepIndices: [3] })]],
    });
    const seen: AgentActivityEntry[] = [];
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      const add = createForkReferences(db, 4);
      add(0, 'grandparent', 1);
      add(1, 'parent', 3);
      // A new fork already contains the parent's DB before the first local transcript exists.
      const collect = async (historical: boolean) => {
        const store = new StateStore(file);
        await store.load();
        const input = new AntigravityInput({ stateStore: store, clientType: agent, dataRoot: tmpDir, collectHistorical: historical });
        const ids: unknown[] = [];
        input.on('entries', (entries: AgentActivityEntry[]) => {
          seen.push(...entries);
          ids.push(...entries.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id']));
        });
        await input.start();
        await input.stop();
        return ids;
      };
      expect(await collect(false)).toEqual([]);
      expect(await fs.readFile(file, 'utf8')).not.toContain('inherited-parent');
      db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (5, 15, ?)').run(step(local));
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(
        encodeGeneratorMetadata({ usage: local, stepIndices: [5] }),
      );
      // Rewinding inside a branch adds a self-reference, not another inherited turn.
      add(2, 'branch', 5);
      // Some exports may also carry the old transcript. Never replay the parent's prompt.
      const logs = path.join(tmpDir, 'brain', 'branch', '.system_generated', 'logs');
      await fs.mkdir(logs, { recursive: true });
      await fs.writeFile(path.join(logs, 'transcript.jsonl'), [
        { step_index: 0, type: 'USER_INPUT', content: 'parent prompt' },
        { step_index: 4, type: 'USER_INPUT', content: 'child prompt' },
        { step_index: 5, type: 'PLANNER_RESPONSE', content: 'child answer' },
      ].map(row => JSON.stringify({ ...row, status: 'DONE', created_at: '2026-05-06T00:08:19Z' }) + '\n').join(''));
      expect(await collect(true)).toEqual(['new-child']);
      expect(JSON.stringify(seen)).toContain('child prompt');
      expect(JSON.stringify(seen)).not.toContain('parent prompt');
      const beforeRestart = seen.length;
      expect(await collect(true)).toEqual([]);
      expect(seen).toHaveLength(beforeRestart);
      const state = await fs.readFile(file, 'utf8');
      expect(state).not.toContain('inherited-parent');
      expect(state).not.toContain('temporarySideQuestion');
      expect(state).toContain('new-child');
    } finally { db.close(); }
    await fs.unlink(dbPath);
    const store = new StateStore(file);
    await store.load();
    const input = new AntigravityInput({ stateStore: store, clientType: agent, dataRoot: tmpDir });
    await input.start();
    await input.stop();
    expect(await fs.readFile(file, 'utf8')).toContain('new-child');
  });

  it('keeps the external fork across 31, 32 and 33 rewinds, incremental reads and restart', async () => {
    const dbPath = path.join(tmpDir, 'branch.db');
    const row = (idx: number, responseId: string) => encodeGeneratorMetadata({
      usage: { inputTokens: 3, responseId }, stepIndices: [idx],
    });
    createConversationDb(dbPath, {
      stepRows: [1, 3, 5].map(i => [i, encodeStepMetadata({ timestampSec: 1_778_000_000 })]),
      genRows: [[0, row(1, 'parent')], [1, row(3, 'retained')], [2, row(5, 'child')]],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      const add = createForkReferences(db, 4);
      add(0, 'parent', 3);
      const cache = new AntigravityDbReadCache();
      const read = async (current = cache) => {
        const snapshot = (await readAntigravityConversationDb(dbPath, undefined, { cache: current }))!;
        return snapshot.events.map(e => e.messageId);
      };
      for (let i = 1; i <= 33; i++) {
        add(i, 'branch', 5);
        if (i >= 31) {
          expect(await read()).toEqual(['child']);
          expect(await read(new AntigravityDbReadCache())).toEqual(['child']);
        }
      }
      // The newest page shortens the inherited prefix. Do not reset it on older pages.
      add(34, 'branch', 1);
      expect(await read()).toEqual(['retained', 'child']);
      db.exec('DELETE FROM parent_references WHERE idx = 0');
      expect(await read()).toEqual(['parent', 'retained', 'child']);
    } finally { db.close(); }
  });

  it('resumes a long rewind scan without emitting a partial transcript or pinning the WAL', async () => {
    const dir = path.join(tmpDir, 'conversations');
    const logs = path.join(tmpDir, 'brain', 'branch', '.system_generated', 'logs');
    await fs.mkdir(dir);
    await fs.mkdir(logs, { recursive: true });
    const dbPath = path.join(dir, 'branch.db');
    const timestampSec = 1_778_000_000;
    const generation = (idx: number, responseId: string) => encodeGeneratorMetadata({
      timestampSec, usage: { inputTokens: 1, responseId }, stepIndices: [idx],
    });
    createConversationDb(dbPath, {
      stepRows: [[1, encodeStepMetadata({ timestampSec })], [3, encodeStepMetadata({ timestampSec })]],
      genRows: [[0, generation(1, 'parent')], [1, generation(3, 'child')]],
    });
    await fs.writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({
      step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'inherited prompt',
    }) + '\n');
    const db = new (loadDatabaseSync()!)(dbPath);
    const input = new AntigravityInput({
      stateStore, clientType: ClientType.AntigravityCli, dataRoot: tmpDir, collectHistorical: true,
      pollIntervalMs: 60_000,
    });
    const emitted: AgentActivityEntry[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => emitted.push(...batch));
    try {
      db.exec('PRAGMA journal_mode=WAL');
      const add = createForkReferences(db, 4);
      add(0, 'parent', 3);
      db.exec('BEGIN');
      for (let i = 1; i <= 260; i++) add(i, 'branch', i === 260 ? 1 : 3);
      db.exec('COMMIT');
      await input.start();
      expect(emitted).toEqual([]);
      expect(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all()[0]).toMatchObject({ busy: 0 });
      await vi.waitFor(() => expect(emitted.filter(e => e['event.name'] === 'llm.response')
        .map(e => e['gen_ai.response.id'])).toEqual(['child']));
      expect(JSON.stringify(emitted)).not.toContain('inherited prompt');
    } finally {
      await input.stop();
      db.close();
    }
  });

  it.each([4, 22])('keeps only the inherited model hint for type %i and prefers local evidence', async (type) => {
    const dir = path.join(tmpDir, 'conversations');
    const logs = path.join(tmpDir, 'brain', 'branch', '.system_generated', 'logs');
    await fs.mkdir(dir);
    await fs.mkdir(logs, { recursive: true });
    const dbPath = path.join(dir, 'branch.db');
    const timestampSec = 1_778_000_000;
    const inherited = { inputTokens: 700, responseId: 'parent' };
    const first = type === 4 ? 3 : 4;
    createConversationDb(dbPath, {
      stepRows: [
        [1, encodeStepMetadata({ timestampSec })],
        [first + 4, encodeStepMetadata({ timestampSec, model: 'GPT-4o' })],
      ],
      genRows: [[0, encodeGeneratorMetadata({
        model: 'Claude 3.7 Sonnet', usage: inherited, retries: [inherited], stepIndices: [1], timestampSec,
      })]],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      createForkReferences(db, type)(0, 'parent', 1);
      const cache = new AntigravityDbReadCache();
      const read = () => readAntigravityConversationDb(dbPath, undefined, { cache });
      expect((await read())?.events).toEqual([]);
      expect(cache.rowCount).toBe(1); // Only the local step, no inherited generations.
      expect(cache.pendingRowCount).toBe(0);
      const insert = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
      const lines: string[] = [];
      for (const [i, responseId] of ['child', 'transcript', 'step', 'switch'].entries()) {
        const step = first + i * 2;
        insert.run(i + 1, encodeGeneratorMetadata({
          timestampSec: timestampSec + i * 5, usage: { inputTokens: 33, responseId }, stepIndices: [step],
          model: i === 3 ? 'Gemini 2.5 Pro' : undefined,
        }));
        const created_at = new Date((timestampSec + i * 5) * 1000).toISOString();
        lines.push(
          JSON.stringify({ step_index: step - 1, type: 'USER_INPUT', content: 'question', status: 'DONE', created_at }),
          JSON.stringify({ step_index: step, type: 'PLANNER_RESPONSE', content: 'answer', status: 'DONE', created_at,
            model: i === 1 ? 'GPT-4o' : undefined }),
        );
      }
      const snapshot = (await read())!;
      expect(snapshot.events.map(e => e.messageId)).toEqual(['child', 'transcript', 'step', 'switch']);
      expect(snapshot.events[0]).toMatchObject({ model: 'claude-3-7-sonnet', provider: 'anthropic', freshInputTokens: 33 });
      expect(snapshot.events[2]?.model).toBe('gpt-4o');
      expect(snapshot.events[3]?.model).toBe('gemini-2.5-pro');
      await fs.writeFile(path.join(logs, 'transcript.jsonl'), lines.join('\n') + '\n');
    } finally { db.close(); }
    const input = new AntigravityInput({ stateStore, clientType: ClientType.AntigravityCli, dataRoot: tmpDir, collectHistorical: true });
    const emitted: AgentActivityEntry[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => emitted.push(...batch));
    await input.start();
    await input.stop();
    const responses = emitted.filter(e => e['event.name'] === 'llm.response');
    expect(responses.map(e => [e['gen_ai.response.id'], e['gen_ai.provider.name'], e['gen_ai.usage.input_tokens']])).toEqual([
      ['child', 'anthropic', 33], ['transcript', 'openai', 33], ['step', 'openai', 33], ['switch', 'gcp.gemini', 33],
    ]);
  });

  it.each([
    [4, 'GPT-4o'], [22, 'GPT-4o'], [4, 'Claude 3.7 Sonnet'], [22, 'Claude 3.7 Sonnet'],
  ] as const)('keeps the preceding model between inherited rows (type %i, next %s)', async (type, next) => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const dbPath = path.join(dir, 'branch.db');
    const timestampSec = 1_778_000_000;
    const inherited = (step: number, model: string) => encodeGeneratorMetadata({
      model, stepIndices: [step], timestampSec,
      usage: { responseId: 'parent-' + step, inputTokens: 700 },
      retries: [{ responseId: 'parent-retry-' + step, inputTokens: 500 }],
    });
    createConversationDb(dbPath, {
      stepRows: [1, 2].map(i => [i, encodeStepMetadata({ timestampSec })]),
      genRows: [[0, inherited(1, 'Claude 3.7 Sonnet')], [1, encodeGeneratorMetadata({
        timestampSec, usage: { responseId: 'retained', inputTokens: 33 },
      })]],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      createForkReferences(db, type, 2)(0, 'parent', 2);
      const cache = new AntigravityDbReadCache();
      const check = async (current?: AntigravityDbReadCache) => {
        const snapshot = await readAntigravityConversationDb(dbPath, undefined, current && { cache: current });
        expect(snapshot?.events).toMatchObject([{
          messageId: 'retained', model: 'claude-3-7-sonnet', provider: 'anthropic', freshInputTokens: 33,
        }]);
      };
      await check(cache);
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (2, ?)').run(inherited(2, next));
      await check(cache);
      await check();
      await check(new AntigravityDbReadCache());
      expect(cache.rowCount).toBe(1);
      expect(cache.pendingRowCount).toBe(0);
    } finally { db.close(); }

    const collect = async () => {
      const store = new StateStore(path.join(tmpDir, 'state.json'));
      await store.load();
      const input = new AntigravityInput({
        stateStore: store, clientType: ClientType.AntigravityCli, dataRoot: tmpDir, collectHistorical: true,
      });
      const responses: AgentActivityEntry[] = [];
      input.on('entries', (batch: AgentActivityEntry[]) =>
        responses.push(...batch.filter(e => e['event.name'] === 'llm.response')));
      try { await input.start(); } finally { await input.stop(); }
      return responses;
    };
    expect(await collect()).toMatchObject([{
      'gen_ai.response.id': 'retained', 'gen_ai.request.model': 'claude-3-7-sonnet',
      'gen_ai.provider.name': 'anthropic', 'gen_ai.usage.input_tokens': 33,
    }]);
    expect(await collect()).toEqual([]);
  });

  it('resolves pending rows in generation order across late parent and local switches', async () => {
    const dbPath = path.join(tmpDir, 'branch.db');
    const usage = (responseId: string) => ({ responseId, inputTokens: 7 });
    const parent = (model: string) => encodeGeneratorMetadata({ model, stepIndices: [1] });
    const continuation = (id: string) => encodeGeneratorMetadata({ usage: usage(id) });
    createConversationDb(dbPath, {
      stepRows: [[1, encodeStepMetadata({ timestampSec: 1_778_000_000 })]],
      genRows: [
        [0, continuation('before')], [1, parent('Claude 3.7 Sonnet')], [2, new Uint8Array()],
        [3, encodeGeneratorMetadata({ model: 'Gemini 2.5 Pro', usage: usage('local') })],
        [4, new Uint8Array()], [5, continuation('between')],
      ],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      createForkReferences(db, 4)(0, 'parent', 1);
      const cache = new AntigravityDbReadCache();
      const read = async (forceFull = false) => {
        const snapshot = await readAntigravityConversationDb(dbPath, undefined, { cache, forceFull });
        return Object.fromEntries(snapshot!.events.map(e => [e.messageId, e.model]));
      };
      expect((await read()).between).toBe('gemini-2.5-pro');
      const put = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)');
      // Appends are read before point updates. The model for gen5 comes from gen4, not gen3 or gen6.
      put.run(2, continuation('late'));
      put.run(4, parent('GPT-4o'));
      put.run(6, parent('Claude 3.7 Sonnet'));
      put.run(7, encodeGeneratorMetadata({
        usage: usage('after'), retries: [usage('retry')], stepIndices: [1, 3],
      }));
      const expected = {
        before: 'gemini-internal-model', late: 'claude-3-7-sonnet', local: 'gemini-2.5-pro',
        between: 'gpt-4o', after: 'claude-3-7-sonnet', retry: 'claude-3-7-sonnet',
      };
      expect(await read()).toEqual(expected);
      expect(await read(true)).toEqual(expected);
    } finally { db.close(); }
  });

  it('compacts paged parent models without losing a pending row or the append fallback', async () => {
    const dbPath = path.join(tmpDir, 'branch.db');
    const cache = new AntigravityDbReadCache();
    const parent = (modelId: number) => encodeGeneratorMetadata({
      stepIndices: [1], usage: { modelId, inputTokens: 700, responseId: 'parent' },
    });
    const first = parent(281);
    const second = parent(246);
    const genRows: Array<[number, Uint8Array]> = [];
    for (let i = 0; i < SQLITE_SYNC_PAGE * 2; i++) {
      // Sparse indices and an empty row on the page boundary.
      genRows.push([2 * i, i === SQLITE_SYNC_PAGE ? new Uint8Array() : i < SQLITE_SYNC_PAGE ? first : second]);
    }
    createConversationDb(dbPath, {
      stepRows: [[1, encodeStepMetadata({ timestampSec: 1_778_000_000 })]], genRows,
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      createForkReferences(db, 4)(0, 'parent', 1);
      const read = () => readAntigravityConversationDb(dbPath, undefined, { cache });
      expect((await read())?.events).toEqual([]);
      expect(cache.state?.inheritedModels).toHaveLength(2);
      expect(cache.pendingRowCount).toBe(1);
      const put = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)');
      put.run(2 * SQLITE_SYNC_PAGE, encodeGeneratorMetadata({ usage: { responseId: 'late', inputTokens: 3 } }));
      put.run(4 * SQLITE_SYNC_PAGE, encodeGeneratorMetadata({ usage: { responseId: 'new', inputTokens: 5 } }));
      expect((await read())?.events).toMatchObject([
        { messageId: 'late', model: 'claude-4-sonnet', provider: 'anthropic' },
        { messageId: 'new', model: 'gemini-2.5-pro', provider: 'gcp.gemini' },
      ]);
      expect(cache.rowCount).toBe(2);
      expect(cache.pendingRowCount).toBe(0);
    } finally { db.close(); }
  });

  it('requires a coherent parent and a matching native step, even with an incremental cache', async () => {
    const dbPath = path.join(tmpDir, 'branch.db');
    const timestampSec = 1_778_000_000;
    const usage = { inputTokens: 7, responseId: 'keep-unless-proven' };
    createConversationDb(dbPath, {
      stepRows: [[1, encodeStepMetadata({ timestampSec, usage })]],
      genRows: [[0, encodeGeneratorMetadata({ usage: { inputTokens: 3, responseId: 'mixed' }, stepIndices: [1, 3] })]],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      db.exec(`
        CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_type INTEGER);
        INSERT INTO trajectory_meta VALUES ('branch', 4);
        CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
        UPDATE steps SET step_type = 15;
      `);
      const ref = (parent: string, end: number, type: number) => concatBytes(
        protoStringField(1, 'prev'), protoVarintField(2, end), protoVarintField(3, 4),
        protoVarintField(4, type), protoVarintField(5, 2), protoStringField(6, parent),
      );
      const set = db.prepare('INSERT OR REPLACE INTO parent_references VALUES (0, ?)');
      const cache = new AntigravityDbReadCache();
      const read = async () => (await readAntigravityConversationDb(dbPath, undefined, { cache }))!;
      for (const data of [ref('branch', 1, 15), ref('other', 2, 15), ref('other', 1, 14), new Uint8Array([0xff])]) {
        set.run(data);
        expect((await read()).stepInfos.has(1)).toBe(true);
      }
      set.run(ref('other', 1, 15));
      const fork = await read();
      expect(fork.stepInfos.has(1)).toBe(false);
      expect(fork.events.map(e => e.messageId)).toEqual(['mixed']);
      db.exec("UPDATE trajectory_meta SET cascade_id = 'renamed'");
      expect((await read()).stepInfos.has(1)).toBe(true);
    } finally { db.close(); }
  });

  it.each([ClientType.Antigravity, ClientType.AntigravityCli])('collects only the new /btw turn in %s and retires only temporary CLI sessions', async (agent) => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const file = path.join(tmpDir, 'state.json');
    const collect = async () => {
      const store = new StateStore(file);
      await store.load();
      const input = new AntigravityInput({ stateStore: store, clientType: agent, dataRoot: tmpDir, collectHistorical: true });
      const ids: unknown[] = [];
      input.on('entries', (events: AgentActivityEntry[]) => {
        ids.push(...events.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id']));
      });
      await input.start();
      await input.stop();
      return ids;
    };
    const dbPath = path.join(dir, 'side.db');
    const inherited = { inputTokens: 5, responseId: 'original' };
    const child = { inputTokens: 8, responseId: 'new' };
    const timestampSec = 1_778_000_000;
    createConversationDb(dbPath, {
      stepRows: [[1, encodeStepMetadata({ usage: inherited, timestampSec })],
        [2, new Uint8Array()], [4, encodeStepMetadata({ usage: child, timestampSec })]],
      genRows: [[0, encodeGeneratorMetadata({ usage: inherited, retries: [inherited], stepIndices: [1] })],
        [1, encodeGeneratorMetadata({ usage: child, stepIndices: [4] })]],
    });
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      db.exec("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_type INTEGER); INSERT INTO trajectory_meta VALUES ('side',22); CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB)");
      db.prepare('INSERT INTO parent_references VALUES(0,?)').run(concatBytes(protoVarintField(2, 1), protoStringField(6, 'main')));
      // No confirmed fork boundary yet. Never cut an ordinary conversation on a type alone.
      expect((await readAntigravityConversationDb(dbPath))?.events).toHaveLength(2);
      db.exec('UPDATE steps SET step_type = 101 WHERE idx = 2');
      db.exec('ALTER TABLE parent_references RENAME COLUMN idx TO legacy_idx');
      expect((await readAntigravityConversationDb(dbPath))?.events).toHaveLength(2);
      db.exec('ALTER TABLE parent_references RENAME COLUMN legacy_idx TO idx');
    } finally { db.close(); }
    createConversationDb(path.join(dir, 'main.db'), { genRows: [] });
    expect(await collect()).toEqual(['new']);
    expect(await collect()).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).not.toContain('original');
    await fs.rename(dir, dir + '-offline');
    expect(await collect()).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toContain('"side"');
    await fs.rename(dir + '-offline', dir);
    await fs.unlink(dbPath);
    await fs.unlink(path.join(dir, 'main.db'));
    expect(await collect()).toEqual([]);
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    const retained = Object.keys(state[agent].extra.antigravityCheckpoint.sessions).sort();
    expect(retained).toEqual(agent === ClientType.AntigravityCli ? ['main'] : ['main', 'side']);
  });

  it('finds a completed side question even if the final WAL notification is delayed', async () => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const dbPath = path.join(dir, 'branch.db');
    createConversationDb(dbPath, { stepRows: [[2, new Uint8Array()]], genRows: [] });
    const db = new (loadDatabaseSync()!)(dbPath);
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    watchMockState.watch = (() => watcher) as unknown as typeof watchMockState.watch;
    const input = new AntigravityInput({
      stateStore, clientType: ClientType.AntigravityCli, dataRoot: tmpDir,
      collectHistorical: true, pollIntervalMs: 60_000,
    });
    const ids: unknown[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => {
      ids.push(...batch.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id']));
    });
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_type INTEGER);
        INSERT INTO trajectory_meta VALUES ('branch',22);
        CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
        UPDATE steps SET step_type = 101 WHERE idx = 2;
      `);
      db.prepare('INSERT INTO parent_references VALUES(0,?)').run(concatBytes(protoVarintField(2, 1), protoStringField(6, 'parent')));
      // Reproduce a first scan in the same millisecond as the WAL write.
      // File timestamps retain fractions of a millisecond that Date.now() truncates.
      const modified = await Promise.all([dbPath, dbPath + '-wal'].map(file => fs.stat(file)));
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Math.floor(Math.max(...modified.map(st => st.mtimeMs))));
      try { await input.start(); } finally { clock.mockRestore(); }
      // Allow a quiet check before the native answer lands. No watcher events.
      await new Promise(resolve => setTimeout(resolve, 170));
      const answer = encodeGeneratorMetadata({
        usage: { inputTokens: 7, responseId: 'branch-answer' }, stepIndices: [4], timestampSec: 1_778_000_000,
      });
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(answer);
      await vi.waitFor(() => expect(ids).toEqual(['branch-answer']), { timeout: 1200 });
    } finally {
      await input.stop();
      db.close();
    }
  });

  it('bounds the serialized size of many aliases for one response across seed, append and restart', async () => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const file = path.join(tmpDir, 'state.json');
    const dbPath = path.join(dir, 'aliases.db');
    const row = (i: number, responseId = 'shared') => encodeGeneratorMetadata({
      usage: { inputTokens: 3, responseId, messageId: 'message-' + i }, timestampSec: 1_778_000_000 + i,
    });
    const n = 256;
    createConversationDb(dbPath, { genRows: Array.from({ length: n }, (_, i) => [i, row(i)]) });
    const collect = async () => {
      const store = new StateStore(file);
      await store.load();
      const input = new AntigravityInput({ stateStore: store, clientType: ClientType.AntigravityCli, dataRoot: tmpDir });
      const ids: unknown[] = [];
      input.on('entries', (entries: AgentActivityEntry[]) =>
        ids.push(...entries.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id'])));
      await input.start();
      await input.stop();
      expect((await fs.stat(file)).size).toBeLessThan(n * 512);
      return ids;
    };
    expect(await collect()).toEqual([]);
    const db = new (loadDatabaseSync()!)(dbPath);
    try {
      db.prepare('INSERT INTO gen_metadata(idx,data) VALUES(?,?)').run(n, row(n));
      db.prepare('UPDATE gen_metadata SET data=? WHERE idx=1').run(row(1, 'replacement'));
    } finally { db.close(); }
    expect(await collect()).toEqual(['replacement']);
    expect(await collect()).toEqual([]);
  });

  it('skips empty SQLite files cleanly', async () => {
    const emptyPath = path.join(tmpDir, 'empty.db');
    await fs.writeFile(emptyPath, '');
    const snapshot = await readAntigravityConversationDb(emptyPath);
    expect(snapshot).toBeNull();
  });

  it('emits normalized events for App and new IDE under the same identity, with CLI separate', async () => {
    const variants: Array<{ clientType: AntigravityClientType; dir: string }> = [
      { clientType: ClientType.Antigravity, dir: 'antigravity' },
      { clientType: ClientType.Antigravity, dir: 'new-ide-fixture' },
      { clientType: ClientType.AntigravityCli, dir: 'antigravity-cli' },
    ];

    for (const { clientType, dir } of variants) {
      const root = path.join(tmpDir, dir);
      const convDir = path.join(root, 'conversations');
      const sid = `sess-${dir}`;
      const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
      await fs.mkdir(convDir, { recursive: true });
      await fs.mkdir(logsDir, { recursive: true });

      createConversationDb(path.join(convDir, `${sid}.db`), {
        genRows: [
          [
            0,
            encodeGeneratorMetadata({
              model: 'Gemini 4 Neon (Medium)',
              usage: {
                inputTokens: 1000,
                cacheReadTokens: 2000,
                cacheCreationTokens: 500,
                totalOutputTokens: 300,
                reasoningTokens: 100,
                visibleOutputTokens: 200,
                responseId: `resp-${dir}`,
              },
              timestampSec: 1_778_000_100,
              ttftSec: 0.5,
              streamSec: 1.5,
              stepIndices: [1],
            }),
          ],
        ],
      });

      const respSec = 1_778_000_100;
      const transcriptLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date((respSec - 3) * 1000).toISOString(),
          content: 'Check repo status',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date((respSec - 2) * 1000).toISOString(),
          model: 'gemini-4-neon-medium',
          thinking: 'Let me run git status.',
          tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date((respSec + 2) * 1000).toISOString(),
          content: 'On branch main',
        }),
      ];
      await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n');

      const input = new AntigravityInput({
        stateStore,
        clientType,
        dataRoot: root,
        collectHistorical: true,
      });

      const collected: AgentActivityEntry[] = [];
      input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
      await input.start();
      await input.stop();

      expect(collected.length).toBeGreaterThanOrEqual(5);
      expect(collected.every((e) => e['gen_ai.agent.type'] === clientType)).toBe(true);

      const userInput = collected.find((e) => e['event.name'] === 'other');
      expect(userInput?.['gen_ai.turn.start']).toBe(true);

      const llmReq = collected.find((e) => e['event.name'] === 'llm.request');
      expect(llmReq?.['gen_ai.request.model']).toBe('gemini-4-neon-medium');
      expect(llmReq?.['gen_ai.input.messages_delta']).toEqual([
        { role: 'user', parts: [{ type: 'text', content: 'Check repo status' }] },
      ]);
      expect(typeof llmReq?.['gen_ai.input.messages_hash']).toBe('string');

      const llmResp = collected.find((e) => e['event.name'] === 'llm.response');
      // gen_metadata timestamp is completion time; reqTsMs = respTsMs - (ttft + stream) = respSec - 2s
      expect(BigInt(llmResp!.time_unix_nano) - BigInt(llmReq!.time_unix_nano)).toBe(2_000_000_000n);
      expect(collected.map((e) => e['event.name'])).toEqual([
        'other',
        'llm.request',
        'llm.response',
        'tool.call',
        'tool.result',
      ]);
      // Pilot canonical schema: input_tokens includes cache_read + cache_creation
      expect(llmResp?.['gen_ai.usage.input_tokens']).toBe(3500);
      expect(llmResp?.['gen_ai.usage.cache_read.input_tokens']).toBe(2000);
      expect(llmResp?.['gen_ai.usage.cache_creation.input_tokens']).toBe(500);
      expect(llmResp?.['gen_ai.usage.output_tokens']).toBe(300);
      expect(llmResp?.['gen_ai.usage.total_tokens']).toBe(3800);
      expect(llmResp?.['gen_ai.usage.reasoning_output_tokens']).toBe(100);
      expect(llmResp?.['gen_ai.response.time_to_first_token']).toBe(500_000_000);
      expect(llmResp?.['gen_ai.response.finish_reasons']).toEqual(['tool_call']);
      expect(llmReq?.['gen_ai.response.id']).toBe(llmResp?.['gen_ai.response.id']);
      expect(llmReq?.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(llmReq?.span_id).toBe(llmResp?.span_id);
      expect(llmReq?.parent_span_id).toBe(llmResp?.parent_span_id);
      expect(userInput?.trace_id).toBe(llmReq?.trace_id);
      expect(userInput?.parent_span_id).toBeUndefined();

      const toolCall = collected.find((e) => e['event.name'] === 'tool.call');
      const toolResult = collected.find((e) => e['event.name'] === 'tool.result');
      expect(toolCall?.['gen_ai.tool.name']).toBe('run_command');
      expect(toolResult?.['gen_ai.tool.name']).toBe('run_command');
      expect(toolResult?.['gen_ai.tool.call.id']).toBe(toolCall?.['gen_ai.tool.call.id']);
      expect(toolResult?.span_id).toBe(toolCall?.span_id);
      expect(toolResult?.parent_span_id).toBe(llmReq?.parent_span_id);
      // tool.result must share the parent PLANNER_RESPONSE step.id for planTurnStream
      expect(toolResult?.['gen_ai.step.id']).toBe(toolCall?.['gen_ai.step.id']);
      expect(toolResult?.['gen_ai.step.id']).toBe(llmReq?.['gen_ai.step.id']);
      expect(toolResult?.['gen_ai.tool.call.duration']).toBe(2000);
    }
  });

  it('degrades gracefully without transcript.jsonl and avoids duplicates across restarts', async () => {
    const root = path.join(tmpDir, 'no-transcript');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    const dbPath = path.join(convDir, 'legacy-sess.db');
    createConversationDb(dbPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: {
              inputTokens: 200,
              totalOutputTokens: 50,
              visibleOutputTokens: 50,
              responseId: 'legacy-resp-1',
            },
            timestampSec: 1_778_000_200,
          }),
        ],
      ],
    });

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const batch1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => batch1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(batch1.map((e) => e['event.name'])).toEqual(['llm.request', 'llm.response']);

    // Restart with same persisted StateStore -> must not re-emit
    await stateStore.save();
    const stateStore2 = new StateStore(path.join(tmpDir, 'state.json'));
    await stateStore2.load();
    const input2 = new AntigravityInput({
      stateStore: stateStore2,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const batch2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => batch2.push(...entries));
    await input2.start();
    await input2.stop();
    expect(batch2).toHaveLength(0);
  });

  it('seeds historical DBs on fresh start when collectHistorical is false and collects only new rows', async () => {
    const root = path.join(tmpDir, 'fresh-seed');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, 'active.db');

    createConversationDb(dbPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'old-1' },
            timestampSec: 1_778_000_300,
          }),
        ],
      ],
    });

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: root,
      collectHistorical: false,
    });
    const batch1: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => batch1.push(...entries));
    await input.start();
    await input.stop();
    // Fresh start seeds existing rows without replaying history
    expect(batch1).toHaveLength(0);

    // Append a new generation row and bump mtime
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const blob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 150, totalOutputTokens: 40, visibleOutputTokens: 40, responseId: 'new-2' },
        timestampSec: 1_778_000_400,
      });
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, blob, blob.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const batch2: AgentActivityEntry[] = [];
    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: root,
      collectHistorical: false,
    });
    input2.on('entries', (entries: AgentActivityEntry[]) => batch2.push(...entries));
    await input2.start();
    await input2.stop();

    expect(batch2).toHaveLength(2);
    expect(batch2[1]?.['gen_ai.response.id']).toBe('new-2');
    expect(batch2[1]?.['gen_ai.agent.type']).toBe('antigravity-cli');
  });

  it('collects an in-place DB update beneath a newer transcript stamp', async () => {
    const root = path.join(tmpDir, 'independent-source-stamps');
    const convDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    const dbPath = path.join(convDir, 'session.db');
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const blob = (inputTokens?: number) => encodeGeneratorMetadata({
      usage: { inputTokens, responseId: 'late-usage' },
      timestampSec: 1_778_000_400,
    });
    createConversationDb(dbPath, { genRows: [[0, blob()]] });
    await fs.writeFile(transcriptPath, '');
    const oldDbDate = new Date(1_778_000_000_000);
    const newDbDate = new Date(1_778_000_001_000);
    const transcriptDate = new Date(1_778_000_002_000);
    await fs.utimes(dbPath, oldDbDate, oldDbDate);
    await fs.utimes(transcriptPath, transcriptDate, transcriptDate);
    const { size: initialSize } = await fs.stat(dbPath);

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();
    expect(collected).toHaveLength(0);

    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const updated = blob(50);
      db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 0').run(updated, updated.length);
    } finally {
      db.close();
    }
    await fs.utimes(dbPath, newDbDate, newDbDate);
    expect((await fs.stat(dbPath)).size).toBe(initialSize);

    await input.start();
    await input.stop();
    expect(collected.filter((e) => e['event.name'] === 'llm.response').map((e) => e['gen_ai.response.id']))
      .toEqual(['late-usage']);
  });

  it('retries an unchanged SQLite/transcript join after its grace period and a restart', async () => {
    const root = path.join(tmpDir, 'deferred-transcript-join');
    const convDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const timestampSec = 1_778_000_400;
    createConversationDb(path.join(convDir, 'session.db'), {
      genRows: [],
      stepRows: [[1, encodeStepMetadata({
        timestampSec,
        usage: { inputTokens: 12, totalOutputTokens: 3, responseId: 'deferred-success' },
      })]],
    });
    // SQLite recorded step 1, but the transcript stops at the prompt in step 0.
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), `${JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      content: 'question',
    })}\n`);

    const collectResponses = async (store: StateStore) => {
      const input = new AntigravityInput({
        stateStore: store,
        clientType: ClientType.Antigravity,
        dataRoot: root,
        collectHistorical: true,
      });
      const responseIds: Array<string | undefined> = [];
      input.on('entries', (entries: AgentActivityEntry[]) => {
        for (const entry of entries) {
          if (entry['event.name'] === 'llm.response') responseIds.push(entry['gen_ai.response.id']);
        }
      });
      await input.start();
      await input.stop();
      return responseIds;
    };

    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(timestampSec * 1000 + 1_000);
    try {
      expect(await collectResponses(stateStore)).toEqual([]);
      wallClock.mockReturnValue(timestampSec * 1000 + 31_001);
      const restarted = new StateStore(path.join(tmpDir, 'state.json'));
      await restarted.load();
      expect(await collectResponses(restarted)).toEqual(['deferred-success']);
      expect(await collectResponses(restarted)).toEqual([]);
    } finally {
      wallClock.mockRestore();
    }
  });

  it.each(['tools', 'tools-after-final', 'terminal', 'cancelled', 'cancelled-before-join'] as const)(
    'does not close a known turn on SQLite join timeout before its late %s planner',
    async (latePlanner) => {
      const finalBeforeTools = latePlanner === 'tools-after-final';
      const hasTools = latePlanner === 'tools' || finalBeforeTools;
      const root = path.join(tmpDir, 'late-planner-after-join');
      const sid = 'late-planner-session';
      const conversationsDir = path.join(root, 'conversations');
      const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
      await fs.mkdir(conversationsDir, { recursive: true });
      await fs.mkdir(logsDir, { recursive: true });

      const timestampSec = 1_778_000_500;
      const dbPath = path.join(conversationsDir, `${sid}.db`);
      const transcriptPath = path.join(logsDir, 'transcript.jsonl');
      const generation = (stepIndex: number, responseId: string, inputTokens: number) =>
        encodeGeneratorMetadata({
          model: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens, totalOutputTokens: 3, responseId },
          timestampSec: timestampSec + stepIndex,
          stepIndices: [stepIndex],
        });
      const line = (step_index: number, type: string, fields: Record<string, unknown>) =>
        JSON.stringify({
          step_index, type, status: 'DONE',
          created_at: new Date((timestampSec + step_index) * 1000).toISOString(), ...fields,
        }) + '\n';
      const inputMedia = { uri: 'oss://fixture/late-prompt.png', mime_type: 'image/png', modality: 'image' };
      const outputMedia = { ...inputMedia, uri: 'oss://fixture/late-output.png' };
      const lateOutput = {
        content: 'Late planner reply',
        thinking: 'Late planner reasoning',
        media: [{ uri: path.join(logsDir, 'late-output.png') }],
      };
      createConversationDb(dbPath, { genRows: [[0, generation(1, 'timed-out-response', 12)]] });
      await fs.writeFile(transcriptPath, line(0, 'USER_INPUT', {
        content: 'Run this task',
        media: [{ uri: path.join(logsDir, 'late-prompt.png') }],
      }));
      const poll = async () => {
        const input = new AntigravityInput({
          stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
          multimodal: {
            enabled: true,
            uploadMode: 'all',
            pathToUri: async mediaPath => ({
              ...(mediaPath.endsWith('late-prompt.png') ? inputMedia : outputMedia),
              modality: 'image',
              size: 1,
              sha256: 'fixture',
            }),
          },
        });
        const entries: AgentActivityEntry[] = [];
        input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
        try {
          await input.start();
        } finally {
          await input.stop();
        }
        return entries;
      };
      const idleTimeoutMs = 500;
      const { flusher, spans } = captureTraceSpans(idleTimeoutMs);
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(timestampSec * 1000 + 2_000);
      try {
        const first = await poll();
        expect(first.map(entry => entry['event.name'])).toEqual(['other']);
        const prompt = first[0]!;
        await flusher.sendBatch(first);

        // The same persisted deadline expires without any writer activity.
        wallClock.mockReturnValue(timestampSec * 1000 + 31_001);
        const fallback = await poll();
        expect(fallback.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
        const response = fallback[1]!;
        expect(response).toMatchObject({
          'gen_ai.response.id': 'timed-out-response',
          'gen_ai.usage.input_tokens': 12,
          'gen_ai.turn.id': prompt['gen_ai.turn.id'],
          trace_id: prompt.trace_id,
        });
        expect(response['gen_ai.response.finish_reasons'] ?? []).not.toContain('stop');
        expect(response['gen_ai.turn.end']).not.toBe(true);
        expect(await poll()).toEqual([]);
        await flusher.sendBatch(fallback);
        expect(spans).toHaveLength(0);

        const expectedOutputParts = [
          { type: 'reasoning', content: lateOutput.thinking },
          { type: 'text', content: lateOutput.content },
          { type: 'uri', ...outputMedia },
          ...(hasTools ? [{ type: 'tool_call', id: 'late-tool-call', name: 'run_command' }] : []),
        ];
        const assertJoin = (entries: AgentActivityEntry[]) => {
          const join = entries.find(entry => entry['agent.antigravity.planner_joined'] === true);
          expect(join).toMatchObject({
            'event.name': 'other',
            'gen_ai.response.id': response['gen_ai.response.id'],
            'gen_ai.turn.id': response['gen_ai.turn.id'],
            'gen_ai.session.id': response['gen_ai.session.id'],
            trace_id: response.trace_id,
            'gen_ai.input.messages_delta': [{
              role: 'user',
              parts: [{ type: 'text', content: 'Run this task' }, { type: 'uri', ...inputMedia }],
            }],
            'gen_ai.input.multimodal_metadata_delta': [inputMedia],
            'gen_ai.output.messages': [{ role: 'assistant', parts: expectedOutputParts }],
            'gen_ai.output.multimodal_metadata': [outputMedia],
          });
          expect(Object.entries(join!).filter(([key, value]) =>
            value !== undefined && key.startsWith('gen_ai.usage.'),
          )).toEqual([]);
          // The raw join is one non-token event and follows the
          // ordinary content capture policy before SLS or trace dispatch.
          expect(expandAgentInputEvents([join!])).toEqual([join]);
          const stripped = applyAgentContentPolicy(join!, { antigravity: { captureMessageContent: false } });
          for (const field of [
            'gen_ai.input.messages_delta', 'gen_ai.input.multimodal_metadata',
            'gen_ai.input.multimodal_metadata_delta', 'gen_ai.output.messages', 'gen_ai.output.multimodal_metadata',
          ]) {
            expect(stripped[field]).toBeUndefined();
          }
          expect(stripped['gen_ai.response.id']).toBe(response['gen_ai.response.id']);
        };

        // Advance the configured idle timeout with no writer mutation. The
        // already-published usage remains buffered until its planner arrives.
        wallClock.mockReturnValue(timestampSec * 1000 + 31_002 + idleTimeoutMs);
        const idle = flusher as unknown as {
          tickIdleTimeout(): void;
          inFlightExports: Set<Promise<void>>;
        };
        idle.tickIdleTimeout();
        await Promise.allSettled([...idle.inFlightExports]);
        expect(spans).toHaveLength(0);

        if (latePlanner === 'cancelled-before-join') {
          const db = new (loadDatabaseSync()!)(dbPath);
          try {
            const cancellation = generation(2, 'cancelled-response', 8);
            db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(1, cancellation, cancellation.length);
          } finally {
            db.close();
          }
          await fs.appendFile(transcriptPath, line(2, 'PLANNER_RESPONSE', {
            status: 'CANCELLED', content: 'Interrupted',
          }));
          const ending = await poll();
          expect(ending.filter(entry => entry['event.name'] === 'llm.response')).toMatchObject([{
            'gen_ai.response.id': 'cancelled-response',
            'gen_ai.response.finish_reasons': ['cancelled'],
            'gen_ai.turn.id': prompt['gen_ai.turn.id'],
            'gen_ai.turn.end': true,
          }]);
          await flusher.sendBatch(ending);
          const llms = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
          expect(llms.map(span => span.attributes['gen_ai.response.id']).sort())
            .toEqual(['cancelled-response', 'timed-out-response']);
          expect(llms.find(span => span.attributes['gen_ai.response.id'] === 'cancelled-response')?.status.code)
            .toBe(SpanStatusCode.ERROR);
          expect(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'ENTRY')).toHaveLength(1);
          await fs.appendFile(transcriptPath, line(1, 'PLANNER_RESPONSE', { content: 'Late after cancellation' }));
          expect(await poll()).toEqual([]);
          return;
        }

        if (hasTools) {
          const publishFinalPlanner = async () => {
            const DatabaseSync = loadDatabaseSync()!;
            const db = new DatabaseSync(dbPath);
            try {
              const finalUsage = generation(3, 'final-response', 22);
              db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(1, finalUsage, finalUsage.length);
            } finally {
              db.close();
            }
            await fs.appendFile(transcriptPath, line(3, 'PLANNER_RESPONSE', { content: 'Done' }));
            const ending = await poll();
            expect(ending.find(entry => entry['event.name'] === 'llm.response')).toMatchObject({
              'gen_ai.response.id': 'final-response', 'gen_ai.turn.end': !finalBeforeTools,
            });
            await flusher.sendBatch(ending);
          };
          if (finalBeforeTools) {
            await publishFinalPlanner();
            expect(spans).toHaveLength(0);
          }

          await fs.appendFile(transcriptPath, line(1, 'PLANNER_RESPONSE', {
            ...lateOutput,
            tool_calls: [{ id: 'late-tool-call', name: 'run_command' }],
          }));
          const calls = await poll();
          assertJoin(calls);
          expect(calls.filter(entry => entry['event.name'] === 'tool.call')).toMatchObject([
            { 'gen_ai.tool.call.id': 'late-tool-call' },
          ]);
          expect(calls.some(entry => entry['event.name'].startsWith('llm.'))).toBe(false);
          expect(calls.some(entry => entry['gen_ai.turn.end'] === true)).toBe(false);
          await flusher.sendBatch(calls);
          expect(spans).toHaveLength(0);

          await fs.appendFile(transcriptPath, line(2, 'GENERIC', { content: 'The tool finished' }));
          const results = await poll();
          expect(results.map(entry => entry['event.name'])).toEqual(['tool.result']);
          expect(results[0]?.['gen_ai.tool.call.id']).toBe('late-tool-call');
          if (finalBeforeTools) expect(results[0]?.['gen_ai.turn.end']).toBe(true);
          await flusher.sendBatch(results);
          if (!finalBeforeTools) {
            expect(spans).toHaveLength(0);
            await publishFinalPlanner();
          }
        } else {
          // A terminal planner can land without another SQLite generation.
          const cancelled = latePlanner === 'cancelled';
          await fs.appendFile(transcriptPath, line(1, 'PLANNER_RESPONSE', {
            ...lateOutput, status: cancelled ? 'CANCELLED' : 'DONE',
          }));
          const ending = await poll();
          assertJoin(ending);
          expect(ending).toMatchObject([{
            'event.name': 'other', 'gen_ai.turn.end': true,
            'gen_ai.turn.id': prompt['gen_ai.turn.id'], trace_id: prompt.trace_id,
            ...(cancelled ? {
              'gen_ai.response.finish_reasons': ['cancelled'],
              'error.type': 'antigravity.model_cancelled',
            } : {}),
          }]);
          await flusher.sendBatch(ending);
        }

        const llms = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
        const tools = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'TOOL');
        expect(llms.map(span => span.attributes['gen_ai.response.id']).sort()).toEqual(
          hasTools ? ['final-response', 'timed-out-response'] : ['timed-out-response'],
        );
        expect(tools.map(span => span.attributes['gen_ai.tool.call.id'])).toEqual(
          hasTools ? ['late-tool-call'] : [],
        );
        const lateResponseSpan = llms.find(span => span.attributes['gen_ai.response.id'] === 'timed-out-response');
        expect(JSON.parse(String(lateResponseSpan?.attributes['gen_ai.output.messages']))).toMatchObject([
          { role: 'assistant', parts: expectedOutputParts },
        ]);
        expect(JSON.parse(String(lateResponseSpan?.attributes['gen_ai.input.multimodal_metadata_delta'])))
          .toEqual([inputMedia]);
        expect(JSON.parse(String(lateResponseSpan?.attributes['gen_ai.output.multimodal_metadata'])))
          .toEqual([outputMedia]);
        expect(lateResponseSpan?.attributes['gen_ai.usage.input_tokens']).toBe(12);
        if (latePlanner === 'cancelled') {
          expect(llms[0]?.status.code).toBe(SpanStatusCode.ERROR);
          expect(llms[0]?.attributes['error.type']).toBe('antigravity.model_cancelled');
        }
        expect(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'ENTRY')).toHaveLength(1);
        expect(new Set(spans.map(span => span.spanContext().traceId))).toEqual(new Set([prompt.trace_id]));
        expect(await poll()).toEqual([]);
      } finally {
        wallClock.mockRestore();
        await flusher.shutdown();
      }
    },
  );

  it.each(['CANCELLED', 'CANCELED'])('exports a native %s planner as a cancelled LLM span', async (status) => {
    const root = path.join(tmpDir, 'cancelled-planner');
    const sid = 'cancelled-session';
    const conversationsDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(conversationsDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    const timestampSec = 1_778_000_600;
    createConversationDb(path.join(conversationsDir, `${sid}.db`), {
      genRows: [[0, encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 15, totalOutputTokens: 4, responseId: 'cancelled-response' },
        timestampSec: timestampSec + 1,
        stepIndices: [1],
      })]],
    });
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Start' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status, content: 'Partial response' },
    ].map((step) => JSON.stringify({
      ...step, created_at: new Date((timestampSec + step.step_index) * 1000).toISOString(),
    })).join('\n') + '\n');
    const input = new AntigravityInput({
      stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
    });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
    const { flusher, spans } = captureTraceSpans();
    try {
      await input.start();
      await input.stop();
      const responses = entries.filter(entry => entry['event.name'] === 'llm.response');
      expect(responses).toMatchObject([{
        'gen_ai.response.id': 'cancelled-response',
        'gen_ai.response.finish_reasons': ['cancelled'],
        'gen_ai.usage.input_tokens': 15,
        'gen_ai.turn.end': true,
        'error.type': 'antigravity.model_cancelled',
      }]);
      await flusher.sendBatch(entries);
      const llms = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
      expect(llms).toHaveLength(1);
      expect(llms[0]?.status.code).toBe(SpanStatusCode.ERROR);
      expect(llms[0]?.attributes['error.type']).toBe('antigravity.model_cancelled');
      expect(llms[0]?.spanContext().traceId).toBe(responses[0]?.trace_id);
    } finally {
      await input.stop();
      await flusher.shutdown();
    }
  });

  it.each([ClientType.Antigravity, ClientType.AntigravityCli])(
    'ignores self notifications, ctime and empty WAL churn beyond the cache limit for %s', async clientType => {
      const dir = path.join(tmpDir, 'conversations');
      await fs.mkdir(dir);
      const ids = Array.from({ length: 20 }, (_, i) => 'old-' + i);
      const dbPath = (id: string) => path.join(dir, id + '.db');
      const DatabaseSync = loadDatabaseSync()!;
      for (const id of ids) {
        createConversationDb(dbPath(id), { genRows: [] });
        const db = new DatabaseSync(dbPath(id));
        try { db.exec('PRAGMA journal_mode=WAL'); } finally { db.close(); }
      }
      let notify!: (event: string, name: string) => void;
      watchMockState.watch = vi.fn((_dir, _options, listener) => {
        notify = listener;
        return Object.assign(new EventEmitter(), { close() {} });
      }) as unknown as typeof watchMockState.watch;
      const reads = vi.spyOn(sqliteReader, 'readAntigravityConversationDb');
      const input = new TestAntigravityInput({ stateStore, clientType, dataRoot: tmpDir, pollIntervalMs: 60_000 });
      const entries: AgentActivityEntry[] = [];
      input.on('entries', batch => entries.push(...batch));
      let cycles = 0;
      input.on('input-runtime-delta', () => cycles++);
      try {
        await input.start();
        await vi.waitFor(() => expect(cycles).toBe(2));
        expect(reads).toHaveBeenCalledTimes(20);
        const initial = stateStore.get(input.id);
        for (const id of ids) {
          await fs.chmod(dbPath(id), 0o600);
          await fs.writeFile(dbPath(id) + '-wal', '');
          notify('rename', id + '.db');
          notify('rename', id + '.db-wal');
        }
        await vi.waitFor(() => expect(cycles).toBeGreaterThan(2));
        expect(reads).toHaveBeenCalledTimes(20);
        for (const id of ids) {
          await fs.unlink(dbPath(id) + '-wal');
          notify('rename', id + '.db-wal');
        }
        await vi.waitFor(() => expect(cycles).toBe(4));
        expect(reads).toHaveBeenCalledTimes(20);
        expect(stateStore.get(input.id)).toEqual(initial);
        const writer = new DatabaseSync(dbPath(ids[0]));
        try {
          const blob = encodeGeneratorMetadata({ usage: { inputTokens: 8, responseId: 'real-write' }, timestampSec: 1_778_000_900 });
          writer.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)').run(blob, blob.length);
          notify('change', ids[0] + '.db-wal');
          await vi.waitFor(() => expect(cycles).toBe(5));
          expect(reads).toHaveBeenCalledTimes(21);
          expect(entries.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id'])).toEqual(['real-write']);
        } finally { writer.close(); }
        input.poll();
        await vi.waitFor(() => expect(cycles).toBe(6));
        expect(reads).toHaveBeenCalledTimes(22);
        expect(entries.filter(e => e['event.name'] === 'llm.response')).toHaveLength(1);
      } finally {
        await input.stop();
        reads.mockRestore();
        watchMockState.watch = undefined;
      }
    },
  );

  it.each([ClientType.Antigravity, ClientType.AntigravityCli])(
    'leaves cold history untouched on idle polls after restart and isolates the next write for %s',
    async clientType => {
      const dir = path.join(tmpDir, 'conversations');
      await fs.mkdir(dir);
      const file = path.join(dir, 'active.db');
      createConversationDb(file, { genRows: [] });
      const stat = await fs.stat(file, { bigint: true });
      const signature = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':') + '||';
      const cold = { emittedUsageKeys: ['old'], pendingToolCalls: [] };
      const sessions = { cold, active: { sourceSignature: signature, emittedUsageKeys: [], pendingToolCalls: [] } };
      stateStore.set(clientType, { extra: { antigravityCheckpoint: { schema: 1, seeded: true, sessions } } });
      await stateStore.save();

      const restored = new StateStore(path.join(tmpDir, 'state.json'));
      await restored.load();
      const checkpoint = restored.get(clientType).extra!.antigravityCheckpoint as { sessions: typeof sessions };
      const history = vi.spyOn(checkpoint.sessions.cold.emittedUsageKeys, 'filter');
      const input = new TestAntigravityInput({ stateStore: restored, clientType, dataRoot: tmpDir, pollIntervalMs: 60_000 });
      const entries: AgentActivityEntry[] = [];
      input.on('entries', batch => entries.push(...batch));
      const poll = async () => {
        const done = new Promise<void>(resolve => input.once('input-runtime-delta', () => resolve()));
        input.poll();
        await done;
      };
      try {
        await input.start();
        await poll();
        await poll();
        expect(history).not.toHaveBeenCalled();
        history.mockRestore();
        expect(restored.get(clientType).extra!.antigravityCheckpoint).toBe(checkpoint);

        const db = new (loadDatabaseSync()!)(file);
        try {
          const data = encodeGeneratorMetadata({ usage: { inputTokens: 8, responseId: 'after-idle' }, timestampSec: 1_778_000_900 });
          db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)').run(data, data.length);
        } finally { db.close(); }
        await poll();
        await poll();
        expect(entries.filter(e => e['event.name'] === 'llm.response').map(e => e['gen_ai.response.id'])).toEqual(['after-idle']);
        expect(checkpoint.sessions).toEqual(sessions);
        const next = restored.get(clientType).extra!.antigravityCheckpoint as typeof checkpoint;
        expect(next.sessions.active.sourceSignature).not.toBe(signature);
        expect(next.sessions.cold.emittedUsageKeys).toEqual(['old']);
      } finally {
        history.mockRestore();
        await input.stop();
      }
    },
  );

  it('invalidates the temporary CLI session index on replacement and preserves the held revision', async () => {
    const id = ClientType.AntigravityCli;
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const cold = { emittedUsageKeys: [], pendingToolCalls: [] };
    const initial = { schema: 2, seeded: true, sessions: { cold } };
    stateStore.set(id, { extra: { antigravityCheckpoint: initial } });
    await stateStore.save();
    const input = new TestAntigravityInput({ stateStore, clientType: id, dataRoot: tmpDir, pollIntervalMs: 60_000 });
    try {
      await input.start();
      const side = { ...cold, temporarySideQuestion: true };
      const replaced = { ...initial, sessions: { cold, side } };
      stateStore.set(id, { extra: { antigravityCheckpoint: replaced } });
      await stateStore.save();
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      stateStore.holdSaveUntil(hold, id);
      const done = new Promise<void>(resolve => input.once('input-runtime-delta', () => resolve()));
      input.poll();
      await done;
      expect(replaced.sessions.side).toBe(side);
      expect(stateStore.getPersistedState(id)?.extra?.antigravityCheckpoint).toEqual(replaced);
      const current = stateStore.get(id).extra?.antigravityCheckpoint as typeof initial;
      expect(Object.keys(current.sessions)).toEqual(['cold']);
      release();
      await hold;
      await stateStore.save();
      const recovered = new StateStore(path.join(tmpDir, 'state.json'));
      await recovered.load();
      expect(recovered.get(id).extra?.antigravityCheckpoint).toMatchObject(initial);
      expect(recovered.get(id).extra?.antigravityCheckpoint).not.toHaveProperty('sessions.side');
    } finally {
      await input.stop();
    }
  });

  it('reuses persisted signatures after restart when the previous empty WAL is gone', async () => {
    const dir = path.join(tmpDir, 'conversations');
    await fs.mkdir(dir);
    const file = path.join(dir, 'closed.db');
    createConversationDb(file, { genRows: [] });
    const stat = await fs.stat(file, { bigint: true });
    const sourceSignature = [stat.dev, stat.ino, stat.mtimeNs, 123n, stat.size].join(':') + '|1:2:3:4:0|';
    const id = ClientType.AntigravityCli;
    stateStore.set(id, { lastTimestamp: 123, extra: { antigravityCheckpoint: {
      schema: 2, seeded: true, historyPages: {}, sessions: {
        closed: { sourceSignature, processedTranscriptSteps: [], emittedUsageKeys: [], pendingToolCalls: [] },
      },
    } } });
    await stateStore.save();
    const restored = new StateStore(path.join(tmpDir, 'state.json'));
    await restored.load();
    const input = new AntigravityInput({ stateStore: restored, clientType: id, dataRoot: tmpDir });
    const reads = vi.spyOn(sqliteReader, 'readAntigravityConversationDb');
    try {
      await input.start();
      expect(reads).not.toHaveBeenCalled();
      expect(restored.get(id)?.lastTimestamp).toBe(123);
    } finally {
      await input.stop();
      reads.mockRestore();
    }
  });

  it('coalesces WAL notifications for one session and inventories transcript-only updates after watch failure', async () => {
    const root = path.join(tmpDir, 'flat-watch');
    const convDir = path.join(root, 'conversations');
    const quietLogs = path.join(root, 'brain', 'quiet', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(quietLogs, { recursive: true });
    const activeDbPath = path.join(convDir, 'active.db');
    createConversationDb(activeDbPath, { genRows: [] });
    createConversationDb(path.join(convDir, 'quiet.db'), { genRows: [] });

    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    let notify!: (event: string, name: string | null) => void;
    const watch = vi.fn((_dir, _options, listener: typeof notify) => {
      notify = listener;
      return watcher;
    });
    watchMockState.watch = watch as unknown as typeof watchMockState.watch;

    const input = new TestAntigravityInput({
      stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
      pollIntervalMs: 60_000,
    });
    const emitted: AgentActivityEntry[] = [];
    let cycles = 0;
    input.on('entries', (batch: AgentActivityEntry[]) => emitted.push(...batch));
    input.on('input-runtime-delta', () => { cycles++; });
    const activeDb = new (loadDatabaseSync()!)(activeDbPath);
    try {
      activeDb.exec('PRAGMA journal_mode=WAL');
      await input.start();
      expect(watch).toHaveBeenCalledTimes(1);
      expect(watch.mock.calls[0]?.[0]).toBe(convDir);

      const response = encodeGeneratorMetadata({
        usage: { inputTokens: 8, responseId: 'watched-model' }, timestampSec: 1_778_000_900,
      });
      activeDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)').run(response, response.length);
      await fs.writeFile(path.join(quietLogs, 'transcript.jsonl'), JSON.stringify({
        step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'quiet prompt',
      }) + '\n');
      notify('rename', 'active.db-wal');
      notify('change', 'active.db');
      notify('change', 'active.db-wal');
      await vi.waitFor(() => expect(cycles).toBe(2));
      expect(emitted.map(entry => entry['gen_ai.session.id'])).toEqual(['active', 'active']);

      watch.mockImplementationOnce(() => { throw Object.assign(new Error('watch limit'), { code: 'EMFILE' }); });
      watcher.emit('error', new Error('watch invalidated'));
      input.poll();
      await vi.waitFor(() => expect(cycles).toBe(3));
      expect(emitted.map(entry => entry['gen_ai.session.id'])).toEqual(['active', 'active', 'quiet']);
      expect(watcher.close).toHaveBeenCalledTimes(1);
      expect(watch).toHaveBeenCalledTimes(2);
    } finally {
      await input.stop();
      activeDb.close();
      watchMockState.watch = undefined;
    }
  });

  it('persists the audit deadline and repairs an old completed row without another source write', async () => {
    const root = path.join(tmpDir, 'durable-audit');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, 'session.db');
    const baseTime = 1_778_000_900_000;
    const usage = (responseId: string, offset: number) => encodeGeneratorMetadata({
      usage: { inputTokens: 8, responseId }, timestampSec: baseTime / 1000 + offset,
    });
    createConversationDb(dbPath, { genRows: [[0, usage('original-low', 0)], [30, usage('original-high', 1)]] });
    const makeInput = (store: StateStore) => {
      const input = new TestAntigravityInput({
        stateStore: store, clientType: ClientType.AntigravityCli, dataRoot: root, collectHistorical: true,
        pollIntervalMs: 60_000,
      });
      const ids: string[] = [];
      input.on('entries', (batch: AgentActivityEntry[]) => {
        for (const entry of batch) {
          if (entry['event.name'] === 'llm.response' && entry['gen_ai.response.id']) ids.push(entry['gen_ai.response.id']);
        }
      });
      return { input, ids };
    };
    const first = makeInput(stateStore);
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(baseTime);
    try {
      await first.input.start();
      expect(first.ids).toEqual(['original-low', 'original-high']);
      wallClock.mockReturnValue(baseTime + 1_000);
      const db = new (loadDatabaseSync()!)(dbPath);
      try {
        const replacement = usage('late-low', 2);
        const append = usage('append', 3);
        db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 0').run(replacement, replacement.length);
        db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (31, ?, ?)').run(append, append.length);
      } finally {
        db.close();
      }
      first.input.poll();
      await vi.waitFor(() => expect(first.ids).toEqual(['original-low', 'original-high', 'append']));
      await first.input.stop();

      const restartedStore = new StateStore(path.join(tmpDir, 'state.json'));
      await restartedStore.load();
      wallClock.mockReturnValue(baseTime + 31_001);
      const restarted = makeInput(restartedStore);
      try {
        await restarted.input.start();
        expect(restarted.ids).toEqual(['late-low']);
      } finally {
        await restarted.input.stop();
      }
      await restarted.input.start();
      await restarted.input.stop();
      expect(restarted.ids).toEqual(['late-low']);
    } finally {
      await first.input.stop();
      wallClock.mockRestore();
    }
  });

  it('respects WorkspacePolicy exclusions in any workspace root (DB + transcript)', async () => {
    const root = path.join(tmpDir, 'excluded-root');
    const convDir = path.join(root, 'conversations');
    const excludedWs = path.join(tmpDir, 'secret-repo');
    const logsDir = path.join(root, 'brain', 'secret', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(excludedWs, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    createConversationDb(path.join(convDir, 'secret.db'), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'sec-1' },
            timestampSec: 1_778_000_500,
            stepIndices: [1],
          }),
        ],
      ],
      trajectoryBlob: concatBytes(
        protoStringField(7, pathToFileURL(path.join(tmpDir, 'public-repo')).href),
        protoStringField(7, pathToFileURL(excludedWs).href),
      ),
    });
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-05-06T00:08:19Z', content: 'secret prompt' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-05-06T00:08:20Z', content: 'secret reply' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const workspacePolicy = new WorkspacePolicy([excludedWs]);
    input.setWorkspacePolicy(workspacePolicy);

    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();
    expect(collected).toHaveLength(0);
    expect(workspacePolicy.allows({
      'gen_ai.agent.type': ClientType.Antigravity,
      'gen_ai.session.id': 'secret',
    })).toBe(false);
  });

  it.each([true, false])('holds a prompt until workspace metadata arrives when exclusions are active (allowed=%s)', async (allowed) => {
    const root = path.join(tmpDir, 'workspace-late');
    const convDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    const dbPath = path.join(convDir, 'session.db');
    createConversationDb(dbPath, {
      genRows: [],
      trajectoryBlob: protoStringField(3, pathToFileURL(path.join(tmpDir, 'unrelated-file')).href),
    });
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'held prompt',
    }) + '\n');
    const excluded = path.join(tmpDir, 'excluded');
    const input = new TestAntigravityInput({
      stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
    });
    input.setWorkspacePolicy(new WorkspacePolicy([excluded]));
    const emitted: AgentActivityEntry[] = [];
    let cycles = 0;
    input.on('entries', (batch: AgentActivityEntry[]) => emitted.push(...batch));
    input.on('input-runtime-delta', () => { cycles++; });
    try {
      await input.start();
      expect(emitted).toEqual([]);
      const db = new (loadDatabaseSync()!)(dbPath);
      try {
        const workspace = allowed ? path.join(tmpDir, 'included') : excluded;
        db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(
          protoStringField(7, pathToFileURL(workspace).href),
        );
      } finally {
        db.close();
      }
      input.poll();
      await vi.waitFor(() => expect(cycles).toBeGreaterThanOrEqual(2));
      expect(emitted.map(entry => entry['event.name'])).toEqual(allowed ? ['other'] : []);
    } finally {
      await input.stop();
    }
  });

  it('collects multimodal image and video attachments when enabled and respects uploadMode', async () => {
    expect(MULTIMODAL_SUPPORTED_AGENT_IDS).toContain('antigravity');
    expect(MULTIMODAL_SUPPORTED_AGENT_IDS).toContain('antigravity-cli');

    const root = path.join(tmpDir, 'mm-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'mm-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const imgPath = path.join(root, 'brain', sid, '.user_uploaded', 'photo.jpg');
    const vidPath = path.join(root, 'brain', sid, '.user_uploaded', 'clip.mp4');
    const outImgPath = path.join(root, 'brain', sid, 'generated.png');

    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 4 Neon (Medium)',
            usage: { inputTokens: 500, totalOutputTokens: 100, visibleOutputTokens: 100, responseId: 'mm-1' },
            timestampSec: 1_778_000_600,
            stepIndices: [1],
          }),
        ],
      ],
    });

    const transcriptLines = [
      // Image + video only USER_INPUT (no text content)
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-05-06T00:09:59Z',
        media: [
          { mime_type: 'image/jpeg', uri: imgPath },
          { mime_type: 'video/mp4', uri: vidPath },
        ],
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-05-06T00:10:00Z',
        content: 'Here is the result.',
        media: [{ mime_type: 'image/png', uri: outImgPath }],
      }),
    ];
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n');

    const fakePathToUri: PathToUriFn = async (filePath) => {
      if (filePath.endsWith('.jpg')) {
        return { uri: 'oss://bucket/20260506/img.jpg', mime_type: 'image/jpeg', modality: 'image', size: 123, sha256: 'a' };
      }
      if (filePath.endsWith('.mp4')) {
        return { uri: 'oss://bucket/20260506/clip.mp4', mime_type: 'video/mp4', modality: 'video', size: 456, sha256: 'b' };
      }
      if (filePath.endsWith('.png')) {
        return { uri: 'oss://bucket/20260506/out.png', mime_type: 'image/png', modality: 'image', size: 789, sha256: 'c' };
      }
      return null;
    };

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
      multimodal: {
        enabled: true,
        uploadMode: 'all',
        pathToUri: fakePathToUri,
      },
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    const userInput = collected.find((e) => e['event.name'] === 'other');
    expect(userInput).toBeDefined();
    expect(userInput?.['gen_ai.input.multimodal_metadata']).toEqual([
      { uri: 'oss://bucket/20260506/img.jpg', mime_type: 'image/jpeg', modality: 'image' },
      { uri: 'oss://bucket/20260506/clip.mp4', mime_type: 'video/mp4', modality: 'video' },
    ]);

    const llmResp = collected.find((e) => e['event.name'] === 'llm.response');
    expect(llmResp?.['gen_ai.output.multimodal_metadata']).toEqual([
      { uri: 'oss://bucket/20260506/out.png', mime_type: 'image/png', modality: 'image' },
    ]);

    const llmReq = collected.find((e) => e['event.name'] === 'llm.request');
    expect(llmReq?.['gen_ai.input.multimodal_metadata_delta']).toEqual([
      { uri: 'oss://bucket/20260506/img.jpg', mime_type: 'image/jpeg', modality: 'image' },
      { uri: 'oss://bucket/20260506/clip.mp4', mime_type: 'video/mp4', modality: 'video' },
    ]);

    // When uploadMode is 'none', no media metadata is attached and image-only USER_INPUT is omitted
    const storeNone = new StateStore(path.join(tmpDir, 'state-none.json'));
    await storeNone.load();
    const inputNone = new AntigravityInput({
      stateStore: storeNone,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
      multimodal: { enabled: false, uploadMode: 'none', pathToUri: fakePathToUri },
    });
    const collectedNone: AgentActivityEntry[] = [];
    inputNone.on('entries', (entries: AgentActivityEntry[]) => collectedNone.push(...entries));
    await inputNone.start();
    await inputNone.stop();
    expect(collectedNone.find((e) => e['event.name'] === 'other')).toBeUndefined();
    expect(collectedNone.find((e) => e['event.name'] === 'llm.response')?.['gen_ai.output.multimodal_metadata']).toBeUndefined();
  });

  it('populates gen_ai.input.messages_delta across multi-step tool-calling turns', async () => {
    const root = path.join(tmpDir, 'delta-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'delta-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 200, totalOutputTokens: 50, visibleOutputTokens: 50, responseId: 'd-1' },
            timestampSec: 1_778_000_700,
            stepIndices: [1, 2],
          }),
        ],
        [
          1,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 350, totalOutputTokens: 80, visibleOutputTokens: 80, responseId: 'd-2' },
            timestampSec: 1_778_000_705,
            stepIndices: [3],
          }),
        ],
      ],
    });

    const transcriptLines = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-05-06T00:11:39Z', content: 'List files' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-05-06T00:11:40Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-05-06T00:11:42Z', content: 'README.md' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-05-06T00:11:45Z', content: 'Found README.md.' }),
    ];
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n');

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    const reqs = collected.filter((e) => e['event.name'] === 'llm.request');
    expect(reqs).toHaveLength(2);
    expect(reqs[0]?.['gen_ai.input.messages_delta']).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'List files' }] },
    ]);
    expect(reqs[1]?.['gen_ai.input.messages_delta']).toEqual([
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool_call',
            id: `${sid}:step:1:tc:0`,
            name: 'run_command',
            arguments: { CommandLine: 'ls' },
          },
        ],
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: `${sid}:step:1:tc:0`,
            response: 'README.md',
          },
        ],
      },
    ]);
  });

  it('deduplicates repeated/out-of-order step_index lines so turn.id stays consistent', async () => {
    const root = path.join(tmpDir, 'dup-step-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'dup-turn-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Claude Opus 5.5',
            modelId: 1402,
            usage: { inputTokens: 100, totalOutputTokens: 40, visibleOutputTokens: 40, responseId: 'dt-1' },
            timestampSec: 1_778_000_800,
            stepIndices: [1],
          }),
        ],
      ],
    });

    // Simulate Antigravity appending duplicate step_index: 0 after step_index: 1 (exact same timestamp)
    const sameIso = new Date(1_778_000_800 * 1000).toISOString();
    const transcriptLines = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: sameIso, content: 'Hello' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: sameIso, content: 'Hi!' }),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: sameIso, content: 'Hello' }),
    ];
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n');

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    const others = collected.filter((e) => e['event.name'] === 'other');
    expect(others).toHaveLength(1);
    expect(others[0]?.['gen_ai.turn.id']).toBe(`${sid}:turn:1`);
    // Provider inferred from Claude turn model rather than hardcoded gcp.gemini
    expect(others[0]?.['gen_ai.provider.name']).toBe('anthropic');
    // Same-ms sort places other -> llm.request -> llm.response
    expect(collected.map((e) => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(collected.every((e) => e['gen_ai.turn.id'] === `${sid}:turn:1`)).toBe(true);
  });

  it('delivers tool.result across poll cycles when result step lands after PLANNER_RESPONSE', async () => {
    const root = path.join(tmpDir, 'cross-poll-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'cross-poll-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const dbPath = path.join(convDir, `${sid}.db`);
    createConversationDb(dbPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'cp-1' },
            timestampSec: 1_778_000_900,
            stepIndices: [1],
          }),
        ],
      ],
    });

    const cpSec = 1_778_000_900;
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((cpSec - 1) * 1000).toISOString(), content: 'Run slow cmd' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(cpSec * 1000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 15' } }] }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const cycle1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => cycle1.push(...entries));
    await input1.start();
    await input1.stop();

    const call1 = cycle1.find((e) => e['event.name'] === 'tool.call');
    expect(call1).toBeDefined();
    expect(cycle1.find((e) => e['event.name'] === 'tool.result')).toBeUndefined();

    // Cycle 2: tool result step lands later
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((cpSec + 15) * 1000).toISOString(), content: 'done' }) + '\n',
    );

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const cycle2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => cycle2.push(...entries));
    await input2.start();
    await input2.stop();

    const result2 = cycle2.find((e) => e['event.name'] === 'tool.result');
    expect(result2).toBeDefined();
    expect(result2?.['gen_ai.tool.call.id']).toBe(call1?.['gen_ai.tool.call.id']);
    expect(result2?.['gen_ai.step.id']).toBe(call1?.['gen_ai.step.id']);
    expect(result2?.['gen_ai.tool.call.duration']).toBe(15_000);
  });

  it('assigns parallel tool results once by native ID and keeps already-published call IDs', async () => {
    const root = path.join(tmpDir, 'parallel-tools-root');
    const sid = 'parallel-tools';
    const conversationsDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(conversationsDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    const dbPath = path.join(conversationsDir, `${sid}.db`);
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const baseSec = 1_778_000_900;
    const makeToolMetadata = (id: string) =>
      protoBytesField(4, concatBytes(protoStringField(1, id), protoStringField(2, 'run_command')));
    const makeUsage = (stepIndex: number, responseId: string) => encodeGeneratorMetadata({
      model: 'Gemini 3.8 Flash (High)',
      usage: { inputTokens: 100, totalOutputTokens: 30, responseId },
      timestampSec: baseSec + stepIndex,
      stepIndices: [stepIndex],
    });
    const line = (step_index: number, type: string, fields: Record<string, unknown>) =>
      JSON.stringify({ step_index, type, status: 'DONE',
        created_at: new Date((baseSec + step_index) * 1000).toISOString(), ...fields }) + '\n';
    const toolCalls = [
      { id: 'call-a', name: 'run_command' },
      { id: 'call-b', name: 'run_command' },
      { name: 'run_command' },
    ];
    createConversationDb(dbPath, {
      stepRows: [[2, makeToolMetadata('call-b')]],
      genRows: [[0, makeUsage(1, 'first-response')]],
    });
    await fs.writeFile(transcriptPath,
      line(0, 'USER_INPUT', { content: 'Run three tasks' }) +
      line(1, 'PLANNER_RESPONSE', { tool_calls: toolCalls }) +
      line(2, 'GENERIC', { content: 'result B' }) +
      line(4, 'GENERIC', { content: 'result C' }),
    );
    const collect = async () => {
      const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
      const entries: AgentActivityEntry[] = [];
      input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
      await input.start();
      await input.stop();
      return entries;
    };
    const results = (entries: AgentActivityEntry[]) => Object.fromEntries(entries
      .filter((entry) => entry['event.name'] === 'tool.result')
      .map((entry) => [entry['gen_ai.tool.call.id'], entry['gen_ai.tool.call.result']]));

    const first = await collect();
    expect(results(first)).toEqual({ 'call-b': 'result B' });
    const fallbackId = first.filter((entry) => entry['event.name'] === 'tool.call')[2]?.['gen_ai.tool.call.id'];
    expect(fallbackId).toBe(`${sid}:step:1:tc:2`);

    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const finalUsage = makeUsage(5, 'final-response');
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, makeToolMetadata('call-a'));
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(4, makeToolMetadata('call-c'));
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, finalUsage, finalUsage.length);
    } finally {
      db.close();
    }
    await fs.appendFile(transcriptPath,
      line(1, 'PLANNER_RESPONSE', { tool_calls: [...toolCalls.slice(0, 2), { id: 'call-c', name: 'run_command' }] }) +
      line(3, 'GENERIC', { content: 'result A' }) +
      line(5, 'PLANNER_RESPONSE', { content: 'Finished' }),
    );
    const second = await collect();
    expect(results(second)).toEqual({ 'call-a': 'result A', [fallbackId!]: 'result C' });
    expect(second.filter((entry) => entry['event.name'] === 'tool.call')).toEqual([]);
    const finalRequest = second.find((entry) => entry['event.name'] === 'llm.request');
    expect(finalRequest?.['gen_ai.input.messages_delta']).toContainEqual({
      role: 'tool',
      parts: [
        { type: 'tool_call_response', id: 'call-a', response: 'result A' },
        { type: 'tool_call_response', id: 'call-b', response: 'result B' },
        { type: 'tool_call_response', id: fallbackId, response: 'result C' },
      ],
    });
  });

  it.each([false, true])('keeps a known background tool in its exported turn after a later planner (next prompt=%s)', async (nextPrompt) => {
    const root = path.join(tmpDir, 'background-tool-root');
    const sid = 'background-tool';
    const conversationsDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(conversationsDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    const dbPath = path.join(conversationsDir, `${sid}.db`);
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const baseSec = 1_778_001_000;
    const firstTurn = 'ad1261f6-11dc-4101-ae6b-eb9986b0b8bc';
    const nextTurn = '69db8061-57d1-4fd7-83d5-efd4d51d24d8';
    const turnMeta = (turn: string) => protoStringField(12, turn);
    const line = (step_index: number, type: string, fields: Record<string, unknown>) =>
      JSON.stringify({ step_index, type, status: 'DONE',
        created_at: new Date((baseSec + step_index) * 1000).toISOString(), ...fields }) + '\n';
    createConversationDb(dbPath, { genRows: [[0, encodeGeneratorMetadata({
      model: 'Gemini 3.8 Flash (High)',
      usage: { inputTokens: 100, totalOutputTokens: 30, responseId: 'background-response' },
      timestampSec: baseSec + 1,
      stepIndices: [1],
    })]], stepRows: [[0, turnMeta(firstTurn)], [1, turnMeta(firstTurn)]] });
    await fs.writeFile(transcriptPath,
      line(0, 'USER_INPUT', { content: 'Run work in background' }) +
      line(1, 'PLANNER_RESPONSE', { tool_calls: [{ id: 'background', name: 'run_command' }] }),
    );
    const poll = async () => {
      const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
      const entries: AgentActivityEntry[] = [];
      input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
      await input.start();
      await input.stop();
      return entries;
    };
    const { flusher, spans } = captureTraceSpans();
    try {
      const first = await poll();
      expect(first.find(entry => entry['event.name'] === 'tool.call')?.['gen_ai.tool.call.id']).toBe('background');
      await flusher.sendBatch(first);

      const DatabaseSync = loadDatabaseSync()!;
      const db = new DatabaseSync(dbPath);
      try {
        const finalUsage = encodeGeneratorMetadata({
          model: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 140, totalOutputTokens: 35, responseId: 'background-final' },
          timestampSec: baseSec + 2,
          stepIndices: [2],
        });
        db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, finalUsage, finalUsage.length);
      } finally {
        db.close();
      }
      // The model stops while its earlier tool is still outstanding.
      await fs.appendFile(transcriptPath, line(2, 'PLANNER_RESPONSE', { content: 'Background work started' }));
      const second = await poll();
      const terminalResponse = second.find(entry => entry['event.name'] === 'llm.response');
      expect(terminalResponse?.['gen_ai.response.finish_reasons']).toEqual(['stop']);
      expect(terminalResponse?.['gen_ai.turn.end']).toBe(false);
      await flusher.sendBatch(second);
      expect(spans).toEqual([]);

      if (nextPrompt) {
        const nextDb = new DatabaseSync(dbPath);
        try {
          nextDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, turnMeta(nextTurn));
        } finally {
          nextDb.close();
        }
        await fs.appendFile(transcriptPath, line(3, 'USER_INPUT', { content: 'Independent new work' }));
        const next = await poll();
        expect(next).toMatchObject([{ 'event.name': 'other', 'gen_ai.turn.id': `${sid}:${nextTurn}` }]);
        await flusher.sendBatch(next);
        expect(spans).toEqual([]);
      }

      const resultIdx = nextPrompt ? 4 : 3;
      const updatedDb = new DatabaseSync(dbPath);
      try {
        const metadata = concatBytes(turnMeta(firstTurn), protoBytesField(4, concatBytes(
          protoStringField(1, 'background'), protoStringField(2, 'run_command'),
        )));
        updatedDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(resultIdx, metadata);
      } finally {
        updatedDb.close();
      }
      await fs.appendFile(transcriptPath, line(resultIdx, 'GENERIC', { content: 'background result' }));
      const third = await poll();
      const result = third.find(entry => entry['event.name'] === 'tool.result');
      expect(result).toMatchObject({
        'gen_ai.tool.call.id': 'background',
        'gen_ai.tool.call.result': 'background result',
        'gen_ai.turn.id': `${sid}:${firstTurn}`,
        'gen_ai.turn.end': true,
      });
      await flusher.sendBatch(third);
      expect(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'TOOL').map(span => ({
        id: span.attributes['gen_ai.tool.call.id'],
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
      }))).toEqual([{ id: 'background', traceId: result?.trace_id, spanId: result?.span_id }]);
    } finally {
      await flusher.shutdown();
    }
  });

  it('prevents infinite replay in long sessions (>512 events) via monotonic genIdx watermark', async () => {
    const root = path.join(tmpDir, 'long-sess-root');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, 'long.db');

    const genRows: Array<[number, Uint8Array]> = [];
    for (let i = 0; i < 530; i++) {
      genRows.push([
        i,
        encodeGeneratorMetadata({
          model: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 10, totalOutputTokens: 5, visibleOutputTokens: 5, responseId: `r-${i}` },
          timestampSec: 1_778_001_000 + i,
        }),
      ]);
    }
    createConversationDb(dbPath, { genRows });

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: root,
      collectHistorical: true,
    });
    const batch1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => batch1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(batch1.filter((e) => e['event.name'] === 'llm.response')).toHaveLength(530);

    // Append 1 new row (idx 530) -> must emit ONLY the 1 new row, NOT replay rows 0..17
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const blob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 10, totalOutputTokens: 5, visibleOutputTokens: 5, responseId: 'r-530' },
        timestampSec: 1_778_002_000,
      });
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(530, blob, blob.length);
    } finally {
      db.close();
    }

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: root,
      collectHistorical: true,
    });
    const batch2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => batch2.push(...entries));
    await input2.start();
    await input2.stop();
    const resps2 = batch2.filter((e) => e['event.name'] === 'llm.response');
    expect(resps2).toHaveLength(1);
    expect(resps2[0]?.['gen_ai.response.id']).toBe('r-530');
  });

  it('persists seeded=true on empty conversationsDir and checks availability / watchPaths', async () => {
    const root = path.join(tmpDir, 'empty-seed-root');
    expect(await AntigravityInput.checkAvailability(ClientType.Antigravity, root)).toBe(false);
    expect(AntigravityInput.getWatchPaths(ClientType.Antigravity, root)).toEqual([
      root,
      path.join(root, 'conversations'),
    ]);

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: false,
    });
    await input1.start();
    await input1.stop();

    // Now user creates their first conversation after Pilot started
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    expect(await AntigravityInput.checkAvailability(ClientType.Antigravity, root)).toBe(true);
    createConversationDb(path.join(convDir, 'first.db'), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 50, totalOutputTokens: 10, visibleOutputTokens: 10, responseId: 'first-1' },
            timestampSec: 1_778_003_000,
          }),
        ],
      ],
    });

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: false,
    });
    const batch2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => batch2.push(...entries));
    await input2.start();
    await input2.stop();
    expect(batch2.filter((e) => e['event.name'] === 'llm.response')).toHaveLength(1);
  });

  it('uses native SQLite turn UUID (f12), tool call ID (f4.1), exec/done timestamps (f32/f8), and step-0 SYSTEM_MESSAGE', async () => {
    const root = path.join(tmpDir, 'native-meta-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'subagent-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const nativeTurnUuid = '492c6b8f-0aff-4686-a5a2-d98e74089425';
    const baseSec = 1_778_005_000;

    // Encode steps.metadata with native f1 (created), f4 (tool call), f8 (completed), f12 (turnId), f32 (execStarted)
    const step0Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec, 100_000_000)),
      protoStringField(12, nativeTurnUuid),
    );
    const step1Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec, 200_000_000)),
      protoBytesField(8, protoTimestamp(baseSec + 3, 500_000_000)),
      protoStringField(12, nativeTurnUuid),
    );
    const step2Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec + 3, 400_000_000)),
      protoBytesField(4, concatBytes(protoStringField(1, 'call_5733556713250294416'), protoStringField(2, 'run_command'))),
      protoBytesField(8, protoTimestamp(baseSec + 5, 537_000_000)),
      protoStringField(12, nativeTurnUuid),
      protoBytesField(32, protoTimestamp(baseSec + 3, 500_000_000)),
    );

    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 4 Neon (Medium)',
            usage: { inputTokens: 300, totalOutputTokens: 120, reasoningTokens: 40, visibleOutputTokens: 80, responseId: 'sub-r1' },
            timestampSec: baseSec + 3,
            stepIndices: [1, 2],
          }),
        ],
      ],
      stepRows: [
        [0, step0Meta],
        [1, step1Meta],
        [2, step2Meta],
      ],
    });

    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), content: 'Subagent task prompt' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }] }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((baseSec + 3) * 1000).toISOString(), content: '/workspace' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    expect(collected.map((e) => e['event.name'])).toEqual([
      'other',
      'llm.request',
      'llm.response',
      'tool.call',
      'tool.result',
    ]);
    // All events share native turn UUID and deterministic trace_id
    expect(collected.every((e) => e['gen_ai.turn.id'] === `${sid}:${nativeTurnUuid}`)).toBe(true);
    const traceIds = new Set(collected.map((e) => e.trace_id));
    expect(traceIds.size).toBe(1);

    const llmReq = collected[1]!;
    expect(llmReq['gen_ai.input.messages_delta']).toEqual([
      { role: 'system', parts: [{ type: 'text', content: 'Subagent task prompt' }] },
    ]);

    const toolCall = collected[3]!;
    const toolResult = collected[4]!;
    expect(toolCall['gen_ai.tool.call.id']).toBe('call_5733556713250294416');
    expect(toolResult['gen_ai.tool.call.id']).toBe('call_5733556713250294416');
    // Real tool execution duration from steps.metadata f8 - f32 = 2037ms
    expect(toolResult['gen_ai.tool.call.duration']).toBe(2037);
  });

  it.each([
    { name: 'native tool execution before the planner metadata is finalized', start: 2, end: 3, resultIndex: 2, expectedStart: 2, expectedEnd: 3, measured: 1000 },
    { name: 'a tool result already consumed by the next planner', start: 5, end: 13, resultIndex: 2, expectedStart: 5, expectedEnd: 8 },
    { name: 'a tool with no completion timestamp and a consuming planner', start: 4, resultIndex: 2, expectedStart: 4, expectedEnd: 8 },
    { name: 'a tool result delivered across collection cycles', start: 5, end: 13, resultIndex: 2, expectedStart: 4, expectedEnd: 8, pending: true },
    { name: 'a background tool result after the next planner step', start: 5, end: 13, resultIndex: 4, expectedStart: 5, expectedEnd: 13, measured: 8000 },
  ])('preserves causal Antigravity tool timing for $name', async (testCase) => {
    const root = path.join(tmpDir, 'tool-timing');
    const convDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', 'timing', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_005_100;
    const callId = 'call-timing';
    const turn = protoStringField(12, '492c6b8f-0aff-4686-a5a2-d98e74089426');
    const ts = (offset: number) => new Date((baseSec + offset) * 1000).toISOString();
    const nativeTime = (field: number, offset: number) => protoBytesField(field, protoTimestamp(baseSec + offset));
    const usage = (index: number, end: number) => encodeGeneratorMetadata({
      model: 'Gemini 4 Neon',
      usage: { inputTokens: 10, totalOutputTokens: 5, responseId: `response-${index}` },
      timestampSec: baseSec + end,
      stepIndices: [index],
    });
    createConversationDb(path.join(convDir, 'timing.db'), {
      genRows: [[0, usage(1, 4)], [1, usage(3, 11)]],
      stepRows: [
        [0, concatBytes(turn, nativeTime(1, 0))],
        [1, concatBytes(turn, nativeTime(1, 1), nativeTime(8, 4))],
        [3, concatBytes(turn, nativeTime(1, 8), nativeTime(8, 11))],
        [testCase.resultIndex, concatBytes(
          turn, nativeTime(1, testCase.start), nativeTime(32, testCase.start),
          ...(testCase.end === undefined ? [] : [nativeTime(8, testCase.end)]),
          protoBytesField(4, concatBytes(protoStringField(1, callId), protoStringField(2, 'run_command'))),
        )],
      ],
    });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const first = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: ts(0), content: 'Check the workspace.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(1), tool_calls: [{ id: callId, name: 'run_command', args: { CommandLine: 'pwd' } }] },
    ];
    const followup = [
      { step_index: testCase.resultIndex, type: 'GENERIC', status: 'DONE', created_at: ts(testCase.start), content: 'Tool output' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(8), content: 'Done.' },
    ].sort((a, b) => a.step_index - b.step_index);
    const lines = (steps: object[]) => steps.map(step => JSON.stringify(step)).join('\n') + '\n';
    await fs.writeFile(transcriptPath, lines(testCase.pending ? first : [...first, ...followup]));

    const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const { flusher, spans } = captureTraceSpans();
    const entries: AgentActivityEntry[] = [];
    input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
    try {
      await input.start();
      await input.stop();
      await flusher.sendBatch(entries);
      if (testCase.pending) {
        expect(entries.some(entry => entry['event.name'] === 'tool.result')).toBe(false);
        const offset = entries.length;
        await fs.appendFile(transcriptPath, lines(followup));
        await input.start();
        await input.stop();
        await flusher.sendBatch(entries.slice(offset));
      }
      await flusher.flush();
    } finally {
      await input.stop();
      await flusher.shutdown();
    }

    const actual = entries.filter(entry => entry['gen_ai.tool.call.id'] === callId);
    expect(actual.map(entry => [entry['event.name'], entry.time_unix_nano])).toEqual([
      ['tool.call', `${BigInt(baseSec + testCase.expectedStart) * 1_000_000_000n}`],
      ['tool.result', `${BigInt(baseSec + testCase.expectedEnd) * 1_000_000_000n}`],
    ]);
    expect(actual[1]?.['gen_ai.tool.call.duration']).toBe(testCase.measured);
    const tool = spans.find(span => span.attributes['gen_ai.tool.call.id'] === callId);
    expect(tool?.startTime).toEqual([baseSec + testCase.expectedStart, 0]);
    expect(tool?.endTime).toEqual([baseSec + testCase.expectedEnd, 0]);
    const model = spans.find(span => span.attributes['gen_ai.response.id'] === 'response-3');
    expect(model?.startTime).toEqual([baseSec + 8, 0]);
    const steps = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'STEP');
    expect(steps.map(span => span.endTime).sort((a, b) => a[0] - b[0])).toEqual(
      [Math.max(4, testCase.expectedEnd), 11].sort((a, b) => a - b).map(second => [baseSec + second, 0]),
    );
  });

  it('rejects bare file://, root /, Windows drive roots, and remote UNC URIs and prioritizes native workspace fields', () => {
    const bareFile = protoStringField(1, 'file://');
    const rootFile = protoStringField(1, 'file:///');
    const winDriveRoot = protoStringField(7, 'file:///C:/');
    const uncRemote = protoStringField(7, 'file://evil-server/share/repo');
    // Earlier unrelated file:// URI in field 3 must lose to native workspace field 1.1
    const nativePrioritized = concatBytes(
      protoStringField(3, 'file:///tmp/unrelated.txt'),
      protoBytesField(1, protoStringField(1, 'file:///Users/demo/real-workspace')),
    );
    const mixed = concatBytes(
      protoStringField(7, 'file:///'),
      protoStringField(7, 'file://evil-server/share'),
      protoStringField(7, 'file:///Users/demo/project'),
    );
    expect(extractWorkspacePathFromBlob(bareFile)).toBeUndefined();
    expect(extractWorkspacePathFromBlob(rootFile)).toBeUndefined();
    expect(extractWorkspacePathFromBlob(winDriveRoot)).toBeUndefined();
    expect(extractWorkspacePathFromBlob(uncRemote)).toBeUndefined();
    expect(extractWorkspacePathFromBlob(nativePrioritized)).toBe('/Users/demo/real-workspace');
    expect(extractWorkspacePathFromBlob(mixed)).toBe('/Users/demo/project');
  });

  it('handles an absent transcript and cancels an in-flight read without returning a partial snapshot', async () => {
    const sessionId = 'transcript-cancellation';
    const logsDir = path.join(tmpDir, 'brain', sessionId, '.system_generated', 'logs');
    expect(await readAntigravityTranscript(tmpDir, sessionId)).toBeNull();

    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'USER_INPUT', content: 'Hello',
    }) + '\n');
    let runningChecks = 0;
    expect(await readAntigravityTranscript(tmpDir, sessionId, () => ++runningChecks < 3)).toBeNull();
    expect(await readAntigravityTranscript(tmpDir, sessionId)).toMatchObject({
      steps: [{ stepIndex: 1, content: 'Hello' }],
    });
  });

  it.runIf(process.platform !== 'win32')('propagates transcript I/O failures for the collector to retry', async () => {
    const sessionId = 'transcript-io-error';
    const logsDir = path.join(tmpDir, 'brain', sessionId, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.symlink('transcript.jsonl', path.join(logsDir, 'transcript.jsonl'));
    await expect(readAntigravityTranscript(tmpDir, sessionId)).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('reads >8 MiB multi-chunk transcripts with a multi-byte UTF-8 character straddling byte 524,288 and skips >4 MiB lines', async () => {
    const root = path.join(tmpDir, 'utf8-chunk-root');
    const sid = 'chunk-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });

    // Compute exact byte offset so a 3-byte UTF-8 character ('中', 0xe4 0xb8 0xad)
    // literally straddles the 512 KiB (524,288) read chunk boundary (byte 524,287..524,289).
    const chunkBoundary = 512 * 1024;
    const straddleText = '中文测试边界🚀🎉✨你好世界';
    const straddlePrefix = '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"';
    const line0Template = (padLen: number) =>
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: 'a'.repeat(padLen),
      });
    const baseLen = Buffer.byteLength(`${line0Template(0)}\n${straddlePrefix}`, 'utf-8');
    // Put byte 0 of '中' at offset chunkBoundary - 1 so bytes 1 & 2 fall into chunk 2
    const padLen = chunkBoundary - 1 - baseLen;
    const line0 = line0Template(padLen);
    const line1 = `${straddlePrefix}${straddleText}"}`;
    expect(Buffer.byteLength(`${line0}\n${straddlePrefix}`, 'utf-8')).toBe(chunkBoundary - 1);

    // Oversized (>4 MiB) single line that must be skipped without aborting subsequent lines
    const oversizedLine = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: 'z'.repeat(4 * 1024 * 1024 + 128),
    });
    // Add a valid 3.8 MiB line so total file size exceeds 8 MiB
    const largeValidLine = JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'b'.repeat(3_800_000),
    });
    const finalLine = JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'recovered past 8 MiB',
    });

    const fullPayload = `${line0}\n${line1}\n${oversizedLine}\n${largeValidLine}\n${finalLine}\n`;
    expect(Buffer.byteLength(fullPayload, 'utf-8')).toBeGreaterThan(8 * 1024 * 1024);
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), fullPayload);

    const transcript = await readAntigravityTranscript(root, sid);
    expect(transcript).not.toBeNull();
    expect(transcript!.steps.map((s) => s.stepIndex)).toEqual([0, 1, 3, 4]);
    expect(transcript!.byStepIndex.get(1)?.content).toBe(straddleText);
    expect(transcript!.byStepIndex.get(1)?.content).not.toContain('\uFFFD');
    expect(transcript!.byStepIndex.get(4)?.content).toBe('recovered past 8 MiB');
  });

  it('does not advance watermarks on 0-token rows and deduplicates cross-cycle steps -> gen_metadata responseId arrival', async () => {
    const root = path.join(tmpDir, 'zero-token-dedup-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'dedup-sess';
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, `${sid}.db`);

    // Cycle 1:
    // - step 1 has token-bearing usage WITHOUT responseId (fallback key step:<sid>:1)
    // - gen_metadata idx=5 has a 0-token placeholder row (must NOT advance maxEmittedGenIdx to 5)
    const step1Usage = encodeModelUsage({
      inputTokens: 120,
      totalOutputTokens: 30,
      visibleOutputTokens: 30,
    });
    const step1Meta = concatBytes(
      protoBytesField(1, protoTimestamp(1_778_006_000)),
      protoBytesField(9, step1Usage),
    );
    const zeroGenBlob = encodeGeneratorMetadata({
      model: 'Gemini 3.8 Flash (High)',
      usage: { inputTokens: 0, totalOutputTokens: 0, visibleOutputTokens: 0 },
      timestampSec: 1_778_006_010,
      stepIndices: [3],
    });
    createConversationDb(dbPath, {
      stepRows: [[1, step1Meta]],
      genRows: [[5, zeroGenBlob]],
    });

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const cycle1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => cycle1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(cycle1.filter((e) => e['event.name'] === 'llm.response')).toHaveLength(1);

    // Cycle 2:
    // - gen_metadata idx=1 lands WITH responseId='late-r1' for step 1 (must dedup against step:<sid>:1!)
    // - gen_metadata idx=5 is updated to now carry tokens with responseId='r-5' (must NOT be skipped!)
    // - gen_metadata idx=6 lands with a distinct responseId='r-6' also referencing step 3 (must NOT merge into r-5!)
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const lateR1 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 120, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'late-r1' },
        timestampSec: 1_778_006_001,
        stepIndices: [1],
      });
      const filled5 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 200, totalOutputTokens: 50, visibleOutputTokens: 50, responseId: 'r-5' },
        timestampSec: 1_778_006_015,
        stepIndices: [3],
      });
      const distinct6 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 210, totalOutputTokens: 60, visibleOutputTokens: 60, responseId: 'r-6' },
        timestampSec: 1_778_006_020,
        stepIndices: [3],
      });
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, lateR1, lateR1.length);
      db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 5').run(filled5, filled5.length);
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(6, distinct6, distinct6.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const cycle2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => cycle2.push(...entries));
    await input2.start();
    await input2.stop();

    const resps2 = cycle2.filter((e) => e['event.name'] === 'llm.response');
    expect(resps2.map((e) => e['gen_ai.response.id'])).toEqual(['r-5', 'r-6']);
  });

  it('defers seeding a transiently unreadable DB during fresh seed without replaying its history on recovery', async () => {
    const root = path.join(tmpDir, 'deferred-seed-root');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    const goodPath = path.join(convDir, 'good.db');
    const busyPath = path.join(convDir, 'busy.db');
    createConversationDb(goodPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'good-old' },
            timestampSec: 1_778_007_000,
          }),
        ],
      ],
    });
    // Simulate a transiently unreadable DB (invalid SQLite header) during initial fresh seed
    await fs.writeFile(busyPath, 'not-a-valid-sqlite-file-yet');

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: false,
    });
    const batch1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => batch1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(batch1).toHaveLength(0);

    // Now busy.db becomes readable with pre-existing historical rows, AND a brand-new DB is created
    await fs.unlink(busyPath);
    createConversationDb(busyPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 999, totalOutputTokens: 88, visibleOutputTokens: 88, responseId: 'busy-historical' },
            timestampSec: 1_778_007_001,
          }),
        ],
      ],
    });
    createConversationDb(path.join(convDir, 'brand-new.db'), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 50, totalOutputTokens: 10, visibleOutputTokens: 10, responseId: 'brand-new-1' },
            timestampSec: 1_778_007_010,
          }),
        ],
      ],
    });

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: false,
    });
    const batch2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => batch2.push(...entries));
    await input2.start();
    await input2.stop();

    // busy.db's historical event is seeded (NOT replayed), while brand-new.db IS collected
    const resps2 = batch2.filter((e) => e['event.name'] === 'llm.response');
    expect(resps2.map((e) => e['gen_ai.response.id'])).toEqual(['brand-new-1']);

    // Subsequent new row on busy.db IS collected
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(busyPath);
    try {
      const blob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 70, totalOutputTokens: 15, visibleOutputTokens: 15, responseId: 'busy-after-seed' },
        timestampSec: 1_778_007_020,
      });
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, blob, blob.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(busyPath, future, future);

    const input3 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: false,
    });
    const batch3: AgentActivityEntry[] = [];
    input3.on('entries', (entries: AgentActivityEntry[]) => batch3.push(...entries));
    await input3.start();
    await input3.stop();
    expect(batch3.filter((e) => e['event.name'] === 'llm.response').map((e) => e['gen_ai.response.id'])).toEqual([
      'busy-after-seed',
    ]);
  });

  it('waits on RUNNING tool steps and retires cancelled pending tool calls when conversation advances', async () => {
    const root = path.join(tmpDir, 'pending-status-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'pending-status-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_008_000;
    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'ps-1' },
            timestampSec: baseSec,
            stepIndices: [1],
          }),
        ],
      ],
    });

    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Run two tools' }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseSec * 1000).toISOString(),
          tool_calls: [
            { id: 'tc-running', name: 'run_command', args: { CommandLine: 'echo hi' } },
            { id: 'tc-cancelled', name: 'write_file', args: { Path: '/tmp/x' } },
          ],
        }),
        // step 2 is still RUNNING -> must NOT emit tool.result yet!
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: new Date((baseSec + 1) * 1000).toISOString(), content: 'partial...' }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();

    expect(c1.filter((e) => e['event.name'] === 'tool.call')).toHaveLength(2);
    expect(c1.filter((e) => e['event.name'] === 'tool.result')).toHaveLength(0);

    // Cycle 2: step 2 finishes (DONE); step 3 (tc-cancelled) was never written and user sends new USER_INPUT at step 4
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((baseSec + 4) * 1000).toISOString(), content: 'final output' }),
        JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec + 5) * 1000).toISOString(), content: 'Next turn' }),
      ].join('\n') + '\n',
    );

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    const results2 = c2.filter((e) => e['event.name'] === 'tool.result');
    expect(results2).toHaveLength(1);
    expect(results2[0]?.['gen_ai.tool.call.id']).toBe('tc-running');
    expect(results2[0]?.['gen_ai.tool.call.result']).toBe('final output');

    // Cancelled tool call must have been retired from checkpoint pendingToolCalls
    const cp = stateStore.get(ClientType.Antigravity)?.extra?.antigravityCheckpoint as {
      sessions: Record<string, { pendingToolCalls: unknown[] }>;
    };
    expect(cp.sessions[sid]?.pendingToolCalls).toEqual([]);
  });

  it('preserves turn grouping when two turns share the exact same millisecond timestamp', async () => {
    const root = path.join(tmpDir, 'same-ms-turns-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'same-ms-turns';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const tsSec = 1_778_009_000;
    const iso = new Date(tsSec * 1000).toISOString();
    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 't1-r' },
            timestampSec: tsSec,
            stepIndices: [1],
          }),
        ],
        [
          1,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 120, totalOutputTokens: 25, visibleOutputTokens: 25, responseId: 't2-r' },
            timestampSec: tsSec,
            stepIndices: [3],
          }),
        ],
      ],
    });
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso, content: 'Turn 1' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso, content: 'Reply 1' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso, content: 'Turn 2' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso, content: 'Reply 2' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    expect(collected.map((e) => `${e['gen_ai.turn.id']}:${e['event.name']}`)).toEqual([
      `${sid}:turn:1:other`,
      `${sid}:turn:1:llm.request`,
      `${sid}:turn:1:llm.response`,
      `${sid}:turn:2:other`,
      `${sid}:turn:2:llm.request`,
      `${sid}:turn:2:llm.response`,
    ]);
  });

  it('drains >16 DB backlog cleanly via delayed backlogTimer and does not spin when all DBs fail', async () => {
    const root = path.join(tmpDir, 'backlog-root');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    for (let i = 0; i < 20; i++) {
      createConversationDb(path.join(convDir, `sess-${String(i).padStart(2, '0')}.db`), {
        genRows: [
          [
            0,
            encodeGeneratorMetadata({
              model: 'Gemini 3.8 Flash (High)',
              usage: { inputTokens: 10, totalOutputTokens: 5, visibleOutputTokens: 5, responseId: `b-${i}` },
              timestampSec: 1_778_010_000 + i,
            }),
          ],
        ],
      });
    }

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
      pollIntervalMs: 60_000, // Long poll interval proves backlogTimer drained the remaining 4 DBs
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await new Promise((r) => setTimeout(r, 250));
    await input.stop();

    const resps = collected.filter((e) => e['event.name'] === 'llm.response');
    expect(resps).toHaveLength(20);

    // Now verify Top-16 persistently failing DBs enter backoff and do NOT starve healthy #17..20 DBs or spin
    const failRoot = path.join(tmpDir, 'backlog-fail-root');
    const failConvDir = path.join(failRoot, 'conversations');
    await fs.mkdir(failConvDir, { recursive: true });
    // Create 4 older healthy DBs FIRST (lower mtime -> behind Top-16)
    const olderDate = new Date(Date.now() - 10_000);
    for (let i = 0; i < 4; i++) {
      const p = path.join(failConvDir, `healthy-${i}.db`);
      createConversationDb(p, {
        genRows: [
          [
            0,
            encodeGeneratorMetadata({
              model: 'Gemini 3.8 Flash (High)',
              usage: { inputTokens: 10, totalOutputTokens: 5, visibleOutputTokens: 5, responseId: `h-${i}` },
              timestampSec: 1_778_010_500 + i,
            }),
          ],
        ],
      });
      await fs.utimes(p, olderDate, olderDate);
    }
    // Create 16 newer corrupt DBs (higher mtime -> occupy Top-16 in Cycle 1)
    for (let i = 0; i < 16; i++) {
      await fs.writeFile(path.join(failConvDir, `bad-${String(i).padStart(2, '0')}.db`), 'corrupt-sqlite');
    }
    const failStore = new StateStore(path.join(tmpDir, 'fail-state.json'));
    await failStore.load();
    const failInput = new AntigravityInput({
      stateStore: failStore,
      clientType: ClientType.AntigravityCli,
      dataRoot: failRoot,
      collectHistorical: true,
      pollIntervalMs: 60_000,
    });
    const healthyCollected: AgentActivityEntry[] = [];
    let runtimeDeltas = 0;
    failInput.on('entries', (entries: AgentActivityEntry[]) => healthyCollected.push(...entries));
    failInput.on('input-runtime-delta', () => { runtimeDeltas++; });
    await failInput.start();
    await new Promise((r) => setTimeout(r, 250));
    await failInput.stop();
    // Cycle 1 backs off the 16 bad DBs; Cycle 2 drains all 4 healthy #17..20 DBs and STOPS (no spin!)
    expect(healthyCollected.filter((e) => e['event.name'] === 'llm.response')).toHaveLength(4);
    expect(runtimeDeltas).toBe(2);
  });

  it('resumes the oldest of more than 512 collected conversations and picks up a newly imported older DB', async () => {
    const root = path.join(tmpDir, 'many-conversations');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    const blob = (responseId: string) => encodeGeneratorMetadata({
      usage: { inputTokens: 10, totalOutputTokens: 5, responseId },
      timestampSec: 1_778_011_000,
    });
    const oldestDb = path.join(convDir, 'oldest.db');
    createConversationDb(oldestDb, { genRows: [[0, blob('seeded')]] });
    await Promise.all(Array.from({ length: 512 }, (_, i) =>
      fs.copyFile(oldestDb, path.join(convDir, `session-${i}.db`)),
    ));
    const oldDate = new Date(1_778_000_000_000);
    await fs.utimes(oldestDb, oldDate, oldDate);

    const initialInput = new AntigravityInput({
      clientType: ClientType.Antigravity,
      dataRoot: root,
      stateStore,
      collectHistorical: true,
    });
    const seenSessions = new Set<string>();
    initialInput.on('entries', (entries: AgentActivityEntry[]) => {
      for (const entry of entries) {
        if (entry['event.name'] === 'llm.response') seenSessions.add(entry['gen_ai.session.id']!);
      }
    });
    try {
      await initialInput.start();
      await vi.waitFor(() => expect(seenSessions.size).toBe(513), { timeout: 10_000 });
    } finally {
      await initialInput.stop();
    }

    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(oldestDb);
    try {
      const next = blob('new-in-resumed');
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, next, next.length);
    } finally {
      db.close();
    }
    const refreshedDate = new Date(1_778_002_000_000);
    await fs.utimes(oldestDb, refreshedDate, refreshedDate);
    const importedDb = path.join(convDir, 'imported.db');
    createConversationDb(importedDb, { genRows: [[0, blob('imported')]] });
    const importedDate = new Date(oldDate.getTime() - 60_000);
    await fs.utimes(importedDb, importedDate, importedDate);

    const restartedStore = new StateStore(path.join(tmpDir, 'state.json'));
    await restartedStore.load();
    const restarted = new AntigravityInput({
      clientType: ClientType.Antigravity,
      dataRoot: root,
      stateStore: restartedStore,
    });
    const responseIds: Array<string | undefined> = [];
    restarted.on('entries', (entries: AgentActivityEntry[]) => {
      for (const entry of entries) {
        if (entry['event.name'] === 'llm.response') responseIds.push(entry['gen_ai.response.id']);
      }
    });
    await restarted.start();
    await restarted.stop();
    expect(responseIds.sort()).toEqual(['imported', 'new-in-resumed']);
  });

  it('converts image and video media via real MultimodalProcessor with symlinked dataRoot and rejects paths outside allowedRootPaths', async () => {
    const realRoot = path.join(tmpDir, 'real-mm-root');
    const symlinkRoot = path.join(tmpDir, 'symlink-mm-root');
    const outsideDir = path.join(tmpDir, 'outside-secret');
    const convDir = path.join(realRoot, 'conversations');
    const sid = 'real-mm-sess';
    const brainSessionDir = path.join(realRoot, 'brain', sid);
    const logsDir = path.join(brainSessionDir, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(realRoot, symlinkRoot);

    // Minimal valid PNG header + minimal valid MP4 ftyp header
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size + "ftyp"
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // "isom"
      0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    const inImg = path.join(brainSessionDir, 'input.png');
    const symlinkMediaImg = path.join(brainSessionDir, 'symlinked-media.png');
    const toolVid = path.join(brainSessionDir, 'tool-clip.mp4');
    const outImg = path.join(brainSessionDir, 'output.png');
    const outsideImg = path.join(outsideDir, 'blocked.png');
    await fs.writeFile(inImg, pngBytes);
    await fs.writeFile(toolVid, mp4Bytes);
    await fs.writeFile(outImg, pngBytes);
    await fs.writeFile(outsideImg, pngBytes);
    await fs.symlink(inImg, symlinkMediaImg);

    const tsSec = 1_778_012_000;
    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 4 Neon (Medium)',
            usage: { inputTokens: 100, totalOutputTokens: 40, visibleOutputTokens: 40, responseId: 'rmm-1' },
            timestampSec: tsSec,
            stepIndices: [1, 2],
          }),
        ],
      ],
    });

    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date((tsSec - 1) * 1000).toISOString(),
          content: 'Check these',
          media: [
            { mime_type: 'image/png', uri: inImg },
            { mime_type: 'image/png', uri: symlinkMediaImg },
            { mime_type: 'image/png', uri: outsideImg },
          ],
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(tsSec * 1000).toISOString(),
          content: 'Rendered',
          media: [{ mime_type: 'image/png', uri: outImg }],
          tool_calls: [{ id: 'tc-vid', name: 'browser', args: {} }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date((tsSec + 2) * 1000).toISOString(),
          content: 'Captured video',
          media: [{ mime_type: 'video/mp4', uri: toolVid }],
        }),
      ].join('\n') + '\n',
    );

    const uploaded: string[] = [];
    const processor = new MultimodalProcessor('oss://test-bucket/mm', {
      upload: async (item) => {
        uploaded.push(`${item.contentType}:${item.targetPath}`);
        return true;
      },
      shutdown: async () => {},
    });

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: symlinkRoot,
      collectHistorical: true,
      multimodal: {
        enabled: true,
        uploadMode: 'all',
        processor,
      },
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();
    await processor.shutdown();

    const userEv = collected.find((e) => e['event.name'] === 'other');
    expect(userEv?.['gen_ai.input.multimodal_metadata']).toHaveLength(1);
    expect(userEv?.['gen_ai.input.multimodal_metadata']?.[0]).toMatchObject({
      mime_type: 'image/png',
      modality: 'image',
    });

    const respEv = collected.find((e) => e['event.name'] === 'llm.response');
    expect(respEv?.['gen_ai.output.multimodal_metadata']).toHaveLength(1);
    expect(respEv?.['gen_ai.output.multimodal_metadata']?.[0]).toMatchObject({
      mime_type: 'image/png',
      modality: 'image',
    });

    const toolResEv = collected.find((e) => e['event.name'] === 'tool.result');
    expect(toolResEv?.['gen_ai.input.multimodal_metadata']).toHaveLength(1);
    expect(toolResEv?.['gen_ai.input.multimodal_metadata']?.[0]).toMatchObject({
      mime_type: 'video/mp4',
      modality: 'video',
    });
    expect(uploaded.some((u) => u.startsWith('image/png:'))).toBe(true);
    expect(uploaded.some((u) => u.startsWith('video/mp4:'))).toBe(true);
  });

  it('gracefully no-ops and warns only once across cycles when node:sqlite is unavailable', async () => {
    const root = path.join(tmpDir, 'no-sqlite-root');
    await fs.mkdir(path.join(root, 'conversations'), { recursive: true });
    sqliteMockState.unavailable = true;
    try {
      const input = new AntigravityInput({
        stateStore,
        clientType: ClientType.Antigravity,
        dataRoot: root,
        collectHistorical: true,
        pollIntervalMs: 30,
      });
      const warnSpy = vi.spyOn(
        (input as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
        'warn',
      );
      const collected: AgentActivityEntry[] = [];
      let cycles = 0;
      input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
      input.on('input-runtime-delta', () => { cycles++; });
      await input.start();
      await new Promise((r) => setTimeout(r, 90));
      await input.stop();
      expect(collected).toHaveLength(0);
      expect(cycles).toBeGreaterThanOrEqual(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      sqliteMockState.unavailable = false;
    }
  });

  it('disambiguates retry/multi-usage llmSpanId, responseId, and event.id and guarantees strictly non-zero LLM span duration', async () => {
    const root = path.join(tmpDir, 'retry-span-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'retry-span-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_013_000;
    // Simulate:
    // 1) step 1 has stale steps.metadata completedAtMs === createdAtMs (reproducing live af6f2338 step 515!)
    //    while gen_metadata has real completion timestamp +10s AND a retry usage without messageId!
    const step1Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec)),
      protoBytesField(8, protoTimestamp(baseSec)), // stale completedAtMs === createdAtMs
    );
    const retryUsage = encodeModelUsage({ inputTokens: 80, totalOutputTokens: 15, visibleOutputTokens: 15 });
    const mainUsage = encodeModelUsage({ inputTokens: 100, totalOutputTokens: 40, visibleOutputTokens: 40 });
    const gen0Blob = concatBytes(
      protoBytesField(
        1,
        concatBytes(
          protoBytesField(4, mainUsage),
          protoBytesField(9, protoBytesField(4, protoTimestamp(baseSec + 10))),
          protoBytesField(11, protoDuration(5, 0)),
          protoBytesField(12, protoDuration(5, 0)),
          protoBytesField(17, protoBytesField(2, retryUsage)),
          protoStringField(19, 'Gemini 4 Neon (Medium)'),
        ),
      ),
      protoVarintField(2, 1),
    );
    createConversationDb(path.join(convDir, `${sid}.db`), {
      stepRows: [[1, step1Meta]],
      genRows: [[0, gen0Blob]],
    });
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Hello' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), content: 'World' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    const reqs = collected.filter((e) => e['event.name'] === 'llm.request');
    const resps = collected.filter((e) => e['event.name'] === 'llm.response');
    expect(reqs).toHaveLength(2);
    expect(resps).toHaveLength(2);

    // Every event.id across all entries must be unique
    const eventIds = collected.map((e) => e['event.id']);
    expect(new Set(eventIds).size).toBe(eventIds.length);
    // The 2 LLM calls on step 1 must have distinct span_id and response.id
    expect(new Set(resps.map((e) => e.span_id)).size).toBe(2);
    expect(new Set(resps.map((e) => e['gen_ai.response.id'])).size).toBe(2);
    // Every (llm.request, llm.response) pair must have strictly positive duration (resp > req)
    for (const resp of resps) {
      const req = reqs.find((r) => r['gen_ai.response.id'] === resp['gen_ai.response.id'])!;
      expect(BigInt(resp.time_unix_nano) > BigInt(req.time_unix_nano)).toBe(true);
    }
    // Primary usage recovered real 10s completion time from gen_metadata despite stale steps.completedAtMs
    const primaryResp = resps.find((r) => r['gen_ai.usage.output_tokens'] === 40)!;
    const primaryReq = reqs.find((r) => r['gen_ai.response.id'] === primaryResp['gen_ai.response.id'])!;
    expect(BigInt(primaryResp.time_unix_nano) - BigInt(primaryReq.time_unix_nano)).toBe(10_000_000_000n);
  });

  it('unifies Loop 2/3 turnId, latches turnId across delayed native UUIDs, emits single turn.start, and handles mid-session SYSTEM_MESSAGE turns', async () => {
    const root = path.join(tmpDir, 'turn-latch-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'turn-latch-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_014_000;
    const dbPath = path.join(convDir, `${sid}.db`);
    const turn1Uuid = '11111111-1111-1111-1111-111111111111';
    const turn2Uuid = '22222222-2222-2222-2222-222222222222';

    // Cycle 1: step 0 SYSTEM_MESSAGE + step 1 USER_INPUT + step 2 PLANNER_RESPONSE (no native turnId on step 2, ONLY on step 3 tool result!)
    createConversationDb(dbPath, {
      stepRows: [
        [3, concatBytes(protoBytesField(1, protoTimestamp(baseSec + 2)), protoStringField(12, turn1Uuid))],
      ],
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'tl-1' },
            timestampSec: baseSec + 1,
            stepIndices: [2, 3],
          }),
        ],
      ],
    });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date((baseSec - 2) * 1000).toISOString(), content: 'System boot' }),
        JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'User ask' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), tool_calls: [{ id: 'c1', name: 'read_file', args: {} }] }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((baseSec + 2) * 1000).toISOString(), content: 'file ok' }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();

    // All Turn 1 events (other, llm.request, llm.response, tool.call, tool.result) share turn1Uuid!
    expect(c1.every((e) => e['gen_ai.turn.id'] === `${sid}:${turn1Uuid}`)).toBe(true);
    // Single gen_ai.turn.start=true even though step 0 SYSTEM_MESSAGE and step 1 USER_INPUT both emitted
    const starts1 = c1.filter((e) => e['gen_ai.turn.start'] === true);
    expect(starts1).toHaveLength(1);

    // Cycle 2: mid-session SYSTEM_MESSAGE (step 4) with a NEW native turn UUID (turn2Uuid) wakes up the agent
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const s4Meta = concatBytes(protoBytesField(1, protoTimestamp(baseSec + 10)), protoStringField(12, turn2Uuid));
      const s5Meta = concatBytes(protoBytesField(1, protoTimestamp(baseSec + 11)), protoBytesField(8, protoTimestamp(baseSec + 13)), protoStringField(12, turn2Uuid));
      const g1Blob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 150, totalOutputTokens: 40, visibleOutputTokens: 40, responseId: 'tl-2' },
        timestampSec: baseSec + 13,
        stepIndices: [5],
      });
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(4, s4Meta);
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(5, s5Meta);
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, g1Blob, g1Blob.length);
    } finally {
      db.close();
    }
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date((baseSec + 10) * 1000).toISOString(), content: 'Background task finished' }),
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date((baseSec + 11) * 1000).toISOString(), content: 'Acknowledged' }),
      ].join('\n') + '\n',
    );
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input2 = new AntigravityInput({
      stateStore,
      clientType: ClientType.Antigravity,
      dataRoot: root,
      collectHistorical: true,
    });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    expect(c2.map((e) => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(c2.every((e) => e['gen_ai.turn.id'] === `${sid}:${turn2Uuid}`)).toBe(true);
    expect(c2[0]?.['gen_ai.turn.start']).toBe(true);
    expect(c2[1]?.['gen_ai.input.messages_delta']).toContainEqual({
      role: 'system',
      parts: [{ type: 'text', content: 'Background task finished' }],
    });
  });

  it('does not drop an out-of-order lower genIdx row that gains tokens after a higher genIdx already emitted', async () => {
    const root = path.join(tmpDir, 'ooo-zero-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'ooo-sess';
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, `${sid}.db`);

    // Cycle 1: genIdx=1 is 0-token placeholder, genIdx=2 already has tokens!
    createConversationDb(dbPath, {
      genRows: [
        [1, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 0, totalOutputTokens: 0 }, timestampSec: 1_778_015_001 })],
        [2, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 200, totalOutputTokens: 50, visibleOutputTokens: 50, responseId: 'ooo-2' }, timestampSec: 1_778_015_002 })],
      ],
    });

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(c1.filter((e) => e['event.name'] === 'llm.response').map((e) => e['gen_ai.response.id'])).toEqual(['ooo-2']);

    // Cycle 2: genIdx=1 now receives tokens -> must NOT be dropped!
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const filled1 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 150, totalOutputTokens: 40, visibleOutputTokens: 40, responseId: 'ooo-1-late' },
        timestampSec: 1_778_015_003,
      });
      db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 1').run(filled1, filled1.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();
    expect(c2.filter((e) => e['event.name'] === 'llm.response').map((e) => e['gen_ai.response.id'])).toEqual(['ooo-1-late']);
  });

  it('defers Loop 3 on streaming PLANNER_RESPONSE, emits completed background RUNNING tools, sets error.type, and latches toolCallId across cycles', async () => {
    const root = path.join(tmpDir, 'stream-gate-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'stream-gate-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_016_000;
    const dbPath = path.join(convDir, `${sid}.db`);
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    // Cycle 1: step 1 PLANNER_RESPONSE is still RUNNING without tool_calls -> Loop 3 must NOT prematurely emit ['stop']!
    createConversationDb(dbPath, {
      genRows: [
        [
          0,
          encodeGeneratorMetadata({
            model: 'Gemini 3.8 Flash (High)',
            usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'sg-1' },
            timestampSec: baseSec + 1,
            stepIndices: [1],
          }),
        ],
      ],
    });
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Run cmd' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: new Date(baseSec * 1000).toISOString() }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(c1.map((e) => e['event.name'])).toEqual(['other']);

    // Cycle 2: step 1 finishes (DONE) with 2 tool_calls (no tc.id yet, no steps.metadata row yet -> fallback callIds latched).
    // Step 2 is ERROR (must attach error.type), step 3 is not written yet (pending).
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseSec * 1000).toISOString(),
          tool_calls: [
            { name: 'read_file', args: { Path: '/missing' } },
            { name: 'run_command', args: { CommandLine: 'bg-task' } },
          ],
        }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', created_at: new Date((baseSec + 2) * 1000).toISOString(), content: 'ENOENT' }),
      ].join('\n') + '\n',
    );

    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    const resp2 = c2.find((e) => e['event.name'] === 'llm.response')!;
    expect(resp2['gen_ai.response.finish_reasons']).toEqual(['tool_call']);
    const errToolResult = c2.find((e) => e['event.name'] === 'tool.result')!;
    // buildAgentActivityEntry normalizes 'error' -> 'failure' and keeps error.type
    expect(errToolResult['tool.result.status']).toBe('failure');
    expect(errToolResult['error.type']).toBe('antigravity.tool_failed');
    const pendingCallId = c2.filter((e) => e['event.name'] === 'tool.call')[1]!['gen_ai.tool.call.id'];
    expect(pendingCallId).toBe(`${sid}:step:1:tc:1`);

    // Cycle 3: step 3 lands with transcript status='RUNNING' (backgrounded run_command!) BUT SQLite has
    // completedAtMs AND a late native toolCallId; step 4 is a CHECKPOINT compaction call (must be skipped
    // from ordinary llm.request/llm.response); step 5 is the next PLANNER_RESPONSE!
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const s3Meta = concatBytes(
        protoBytesField(1, protoTimestamp(baseSec + 2)),
        protoBytesField(4, concatBytes(protoStringField(1, 'call_late_native_id'), protoStringField(2, 'run_command'))),
        protoBytesField(8, protoTimestamp(baseSec + 12)),
        protoBytesField(32, protoTimestamp(baseSec + 2)),
      );
      const s4Usage = encodeModelUsage({ inputTokens: 500, totalOutputTokens: 120, visibleOutputTokens: 120, responseId: 'ckpt-1' });
      const s4Meta = concatBytes(
        protoBytesField(1, protoTimestamp(baseSec + 13)),
        protoBytesField(8, protoTimestamp(baseSec + 15)),
        protoBytesField(9, s4Usage),
      );
      const g1Blob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 200, totalOutputTokens: 50, visibleOutputTokens: 50, responseId: 'sg-2' },
        timestampSec: baseSec + 18,
        stepIndices: [5],
      });
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, s3Meta);
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(4, s4Meta);
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, g1Blob, g1Blob.length);
    } finally {
      db.close();
    }
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: new Date((baseSec + 2) * 1000).toISOString(), content: 'background output' }),
        JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: new Date((baseSec + 13) * 1000).toISOString(), content: 'Compacted summary text' }),
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date((baseSec + 16) * 1000).toISOString(), content: 'All done' }),
      ].join('\n') + '\n',
    );
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input3 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c3: AgentActivityEntry[] = [];
    input3.on('entries', (entries: AgentActivityEntry[]) => c3.push(...entries));
    await input3.start();
    await input3.stop();

    // Background RUNNING tool with SQLite completedAtMs IS emitted with latched callId (no drift!)
    const bgToolResult = c3.find((e) => e['event.name'] === 'tool.result')!;
    expect(bgToolResult).toBeDefined();
    expect(bgToolResult['gen_ai.tool.call.id']).toBe(pendingCallId);
    expect(bgToolResult['gen_ai.tool.call.duration']).toBeGreaterThan(0);

    // CHECKPOINT compaction step (ckpt-1) is skipped from llm.request/llm.response;
    // only step 5 PLANNER_RESPONSE (sg-2) is emitted and preserves latched callId in messages_delta!
    const llmReqs3 = c3.filter((e) => e['event.name'] === 'llm.request');
    const llmResps3 = c3.filter((e) => e['event.name'] === 'llm.response');
    expect(llmReqs3.map((e) => e['gen_ai.response.id'])).toEqual(['sg-2']);
    expect(llmResps3.map((e) => e['gen_ai.response.id'])).toEqual(['sg-2']);
    const deltaJson = JSON.stringify(llmReqs3[0]!['gen_ai.input.messages_delta']);
    expect(deltaJson).toContain(pendingCallId);
    expect(deltaJson).not.toContain('call_late_native_id');
  });

  it('orders same-millisecond multi-step events within one turn by step index without interleaving', async () => {
    const root = path.join(tmpDir, 'same-ms-steps-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'same-ms-steps';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const tsSec = 1_778_017_000;
    const iso = new Date(tsSec * 1000).toISOString();
    createConversationDb(path.join(convDir, `${sid}.db`), {
      genRows: [
        [0, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 's1' }, timestampSec: tsSec, stepIndices: [1] })],
        [1, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 120, totalOutputTokens: 25, visibleOutputTokens: 25, responseId: 's2' }, timestampSec: tsSec, stepIndices: [3] })],
      ],
    });
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso, content: 'One turn, two steps' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso, tool_calls: [{ id: 'tc1', name: 'read_file', args: {} }] }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso, content: 'ok' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso, content: 'Final' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    expect(collected.map((e) => `${e['gen_ai.step.id']?.split(':').slice(-2).join(':')}:${e['event.name']}`)).toEqual([
      'step:0:other',
      'step:1:llm.request',
      'step:1:llm.response',
      'step:1:tool.call',
      'step:1:tool.result',
      'step:3:llm.request',
      'step:3:llm.response',
    ]);
    // Every LLM span must have >= 1ms duration so readNanoMs (div 1_000_000n) never truncates to 0ms
    const reqs = collected.filter((e) => e['event.name'] === 'llm.request');
    const resps = collected.filter((e) => e['event.name'] === 'llm.response');
    for (const resp of resps) {
      const req = reqs.find((r) => r['gen_ai.response.id'] === resp['gen_ai.response.id'])!;
      expect(BigInt(resp.time_unix_nano) - BigInt(req.time_unix_nano)).toBeGreaterThanOrEqual(1_000_000n);
    }
  });

  it('keeps Loop 2 and Loop 3 symmetric when SQLite completedAtMs lands before RUNNING PLANNER_RESPONSE flushes tool_calls', async () => {
    const root = path.join(tmpDir, 'sym-gate-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'sym-gate-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_018_000;
    const dbPath = path.join(convDir, `${sid}.db`);
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    // Cycle 1: SQLite ALREADY has completedAtMs on step 1, while transcript still shows
    // RUNNING with partial text content and NO tool_calls yet -> BOTH Loop 2 and Loop 3 must defer!
    const step1Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec)),
      protoBytesField(8, protoTimestamp(baseSec + 2)),
    );
    createConversationDb(dbPath, {
      stepRows: [[1, step1Meta]],
      genRows: [
        [0, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 100, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'sym-1' }, timestampSec: baseSec + 2, stepIndices: [1] })],
      ],
    });
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Inspect repo' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: new Date(baseSec * 1000).toISOString(), content: 'Let me check...' }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(c1.map((e) => e['event.name'])).toEqual(['other']);

    // Cycle 2: step 1 finishes DONE with tool_calls -> BOTH tool.call and llm.response ['tool_call'] emit!
    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseSec * 1000).toISOString(),
          content: 'Let me check...',
          tool_calls: [{ id: 'tc-sym', name: 'read_file', args: { Path: 'a.ts' } }],
        }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((baseSec + 3) * 1000).toISOString(), content: 'ok' }),
      ].join('\n') + '\n',
    );

    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    expect(c2.map((e) => e['event.name'])).toEqual(['llm.request', 'llm.response', 'tool.call', 'tool.result']);
    expect(c2[1]?.['gen_ai.response.finish_reasons']).toEqual(['tool_call']);
    expect(c2[2]?.['gen_ai.tool.call.id']).toBe('tc-sym');
  });

  it('preserves early Turn 2 native UUID when Turn 2 SQLite usage arrives before transcript USER_INPUT', async () => {
    const root = path.join(tmpDir, 'early-turn2-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'early-t2-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_019_000;
    const t1Uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const t2Uuid = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    createConversationDb(path.join(convDir, `${sid}.db`), {
      stepRows: [
        [0, concatBytes(protoBytesField(1, protoTimestamp(baseSec)), protoStringField(12, t1Uuid))],
        [1, concatBytes(protoBytesField(1, protoTimestamp(baseSec + 1)), protoBytesField(8, protoTimestamp(baseSec + 2)), protoStringField(12, t1Uuid))],
        [3, concatBytes(protoBytesField(1, protoTimestamp(baseSec + 10)), protoBytesField(8, protoTimestamp(baseSec + 12)), protoStringField(12, t2Uuid))],
      ],
      genRows: [
        [0, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'et-1' }, timestampSec: baseSec + 2, stepIndices: [1] })],
        [1, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 120, totalOutputTokens: 25, visibleOutputTokens: 25, responseId: 'et-2' }, timestampSec: baseSec + 12, stepIndices: [3] })],
      ],
    });
    // Transcript only has Turn 1 so far; Turn 2 USER_INPUT (step 2) hasn't flushed yet
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), content: 'Turn 1' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date((baseSec + 1) * 1000).toISOString(), content: 'Reply 1' }),
      ].join('\n') + '\n',
    );

    const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const collected: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => collected.push(...entries));
    await input.start();
    await input.stop();

    const resp1 = collected.find((e) => e['gen_ai.response.id'] === 'et-1' && e['event.name'] === 'llm.response')!;
    const resp2 = collected.find((e) => e['gen_ai.response.id'] === 'et-2' && e['event.name'] === 'llm.response')!;
    expect(resp1['gen_ai.turn.id']).toBe(`${sid}:${t1Uuid}`);
    // Turn 2 usage must keep its own native Turn UUID (NOT folded into Turn 1!)
    expect(resp2['gen_ai.turn.id']).toBe(`${sid}:${t2Uuid}`);
  });

  it('keeps PendingToolCall alive when intermediate CHECKPOINT lands before tool result, and skips compaction in turnProviderMap', async () => {
    const root = path.join(tmpDir, 'pending-ckpt-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'pending-ckpt-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_020_000;
    const dbPath = path.join(convDir, `${sid}.db`);
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    // Cycle 1: PLANNER_RESPONSE emits tool.call; result not written yet -> pending
    createConversationDb(dbPath, {
      genRows: [
        [0, encodeGeneratorMetadata({ model: 'Claude Opus 5.5', modelId: 1402, usage: { inputTokens: 100, totalOutputTokens: 30, visibleOutputTokens: 30, responseId: 'pc-1' }, timestampSec: baseSec + 1, stepIndices: [1] })],
      ],
    });
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Do work' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), tool_calls: [{ id: 'tc-pc', name: 'run_command', args: { CommandLine: 'ls' } }] }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(c1.find((e) => e['event.name'] === 'tool.call')).toBeDefined();
    expect(c1.find((e) => e['event.name'] === 'tool.result')).toBeUndefined();

    // Cycle 2: Antigravity inserts a CHECKPOINT into step 2 before the tool result lands -> pending must NOT be retired!
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: new Date((baseSec + 2) * 1000).toISOString(), content: 'Checkpoint' }) + '\n',
    );
    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();
    expect(c2).toHaveLength(0);

    // Cycle 3: Real tool result lands at step 3 -> drained cleanly!
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: new Date((baseSec + 5) * 1000).toISOString(), content: 'tool done' }) + '\n',
    );
    const input3 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c3: AgentActivityEntry[] = [];
    input3.on('entries', (entries: AgentActivityEntry[]) => c3.push(...entries));
    await input3.start();
    await input3.stop();

    const tr = c3.find((e) => e['event.name'] === 'tool.result');
    expect(tr).toBeDefined();
    expect(tr?.['gen_ai.tool.call.id']).toBe('tc-pc');
    expect(tr?.['gen_ai.tool.call.result']).toBe('tool done');
  });

  it('survives >512-key eviction for deferred 0-token rows and prevents cross-table steps->gen_metadata replay after eviction', async () => {
    const root = path.join(tmpDir, 'evict-cross-table-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'evict-ct-sess';
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, `${sid}.db`);

    // Cycle 1:
    // - step 5 has steps-only usage (emitted first -> evicted when 520 genRows follow!)
    // - genIdx 1 is a 0-token placeholder row (tracked in deferredGenIdxs!)
    // - genIdx 2..521 are 520 token-bearing rows (causing 512-key eviction so maxEmittedGenIdx >= 8 and maxEmittedStepIdx = 5)
    const step5Usage = encodeModelUsage({ inputTokens: 50, totalOutputTokens: 10, visibleOutputTokens: 10 });
    const step5Meta = concatBytes(protoBytesField(1, protoTimestamp(1_778_021_000)), protoBytesField(9, step5Usage));
    const genRows: Array<[number, Uint8Array]> = [
      [1, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 0, totalOutputTokens: 0 }, timestampSec: 1_778_021_001 })],
    ];
    for (let i = 2; i <= 521; i++) {
      genRows.push([
        i,
        encodeGeneratorMetadata({
          model: 'Gemini 3.8 Flash (High)',
          usage: { inputTokens: 10, totalOutputTokens: 5, visibleOutputTokens: 5, responseId: `ev-${i}` },
          timestampSec: 1_778_021_000 + i,
        }),
      ]);
    }
    createConversationDb(dbPath, { stepRows: [[5, step5Meta]], genRows });

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.AntigravityCli, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    expect(c1.filter((e) => e['event.name'] === 'llm.response')).toHaveLength(521);

    // Cycle 2:
    // - genIdx 1 finally receives tokens -> MUST be emitted despite maxEmittedGenIdx > 1!
    // - genIdx 600 references already-evicted step 5 -> MUST NOT replay step 5 (maxEmittedStepIdx = 5)!
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const filled1 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 77, totalOutputTokens: 22, visibleOutputTokens: 22, responseId: 'late-zero-1' },
        timestampSec: 1_778_022_000,
      });
      const lateGenForStep5 = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 50, totalOutputTokens: 10, visibleOutputTokens: 10, responseId: 'late-step5-dup' },
        timestampSec: 1_778_022_001,
        stepIndices: [5],
      });
      db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 1').run(filled1, filled1.length);
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(600, lateGenForStep5, lateGenForStep5.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.AntigravityCli, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    const resps2 = c2.filter((e) => e['event.name'] === 'llm.response');
    expect(resps2.map((e) => e['gen_ai.response.id'])).toEqual(['late-zero-1']);
  });

  it.each(['running planner', 'SQLite ahead of transcript', 'fresh stop', 'late stop join'] as const)(
    'keeps a model stop and the continuing native turn on one trace (%s)',
    async (source) => {
      const root = path.join(tmpDir, 'continuing-native-turn');
      const sid = 'continuing-session';
      const turn = protoStringField(12, '733b0dd9-c84c-41b9-bc97-69d50423f62a');
      const dbPath = path.join(root, 'conversations', sid + '.db');
      const transcriptPath = path.join(root, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
      const base = 1_778_024_000;
      const timestamp = (offset: number) => new Date((base + offset) * 1000).toISOString();
      const meta = (start: number, end?: number) => concatBytes(
        turn, protoBytesField(1, protoTimestamp(base + start)),
        ...(end === undefined ? [] : [protoBytesField(8, protoTimestamp(base + end))]),
      );
      const usage = (step: number, id: string, end: number) => encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 10, totalOutputTokens: 2, responseId: id },
        timestampSec: base + end, stepIndices: [step],
      });
      const writeSteps = (...steps: Record<string, unknown>[]) =>
        fs.appendFile(transcriptPath, steps.map(step => JSON.stringify(step)).join('\n') + '\n');
      const planner = (step_index: number, start: number, fields: Record<string, unknown>) => ({
        step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: timestamp(start), ...fields,
      });
      const intermediate = planner(1, 1, { content: 'Intermediate model output.' });
      const finalStart = source === 'fresh stop' ? 4 : 42;
      createConversationDb(dbPath, {
        stepRows: [[0, meta(0)], [1, meta(1, 3)], ...(source === 'SQLite ahead of transcript'
          ? [[2, meta(4)] as [number, Uint8Array]] : [])],
        genRows: [[0, usage(1, 'mid-stop', 3)], ...(source === 'SQLite ahead of transcript'
          ? [[1, usage(2, 'next-tool-call', 40)] as [number, Uint8Array]] : [])],
      });
      await writeSteps({
        step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
        created_at: timestamp(0), content: 'Original user prompt.',
      });
      if (source !== 'late stop join') await writeSteps(intermediate);
      if (source === 'running planner') {
        await writeSteps(planner(2, 4, { status: 'RUNNING', content: 'Still planning' }));
      }

      const clock = vi.spyOn(Date, 'now').mockReturnValue((base + (source === 'fresh stop' ? 4 : 39)) * 1000);
      const { flusher, spans } = captureTraceSpans();
      const poll = async () => {
        const input = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
        const entries: AgentActivityEntry[] = [];
        input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
        await input.start();
        await input.stop();
        await flusher.sendBatch(entries);
        return entries;
      };
      try {
        const first = await poll();
        expect(first.some(entry => entry['gen_ai.turn.end'] === true)).toBe(false);
        expect(spans).toHaveLength(0);
        if (source === 'late stop join') {
          await writeSteps(intermediate, planner(2, 4, { status: 'RUNNING' }));
          const continuation = await poll();
          expect(continuation.find(entry => entry['agent.antigravity.planner_joined'] === true)).toMatchObject({
            'gen_ai.turn.end': false, 'gen_ai.response.finish_reasons': ['stop'],
          });
          expect(spans).toHaveLength(0);
        }

        const db = new (loadDatabaseSync()!)(dbPath);
        try {
          const add = db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?, ?)');
          const continuing = usage(2, 'next-tool-call', finalStart + 1);
          const last = usage(4, 'final-stop', finalStart + 5);
          add.run(1, continuing, continuing.length);
          add.run(2, last, last.length);
          const step = db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (?, ?)');
          step.run(2, meta(4, finalStart + 1));
          step.run(3, concatBytes(meta(finalStart + 2, finalStart + 3),
            protoBytesField(4, protoStringField(1, 'local-tool-call'))));
          step.run(4, meta(finalStart + 4, finalStart + 5));
        } finally { db.close(); }
        await writeSteps(
          planner(2, 4, { tool_calls: [{ id: 'local-tool-call', name: 'read_file' }] }),
          { step_index: 3, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: timestamp(finalStart + 2), content: 'Local result.' },
          planner(4, finalStart + 4, { content: 'Final model output.' }),
        );
        clock.mockReturnValue((base + finalStart + 6) * 1000);
        const beforeQuiet = await poll();
        expect(beforeQuiet.some(entry => entry['gen_ai.turn.end'] === true)).toBe(false);
        expect(spans).toHaveLength(0);
        clock.mockReturnValue((base + finalStart + 8) * 1000);
        const afterQuiet = await poll(); // No source write is needed to release the final stop.
        expect(afterQuiet.filter(entry => entry['gen_ai.turn.end'] === true)).toHaveLength(1);
        await flusher.flush();

        expect(new Set(spans.map(span => span.spanContext().traceId)).size).toBe(1);
        const kind = (span: ReadableSpan) => span.attributes['gen_ai.span.kind'];
        const llms = spans.filter(span => kind(span) === 'LLM');
        expect(llms.map(span => span.attributes['gen_ai.response.id']).sort())
          .toEqual(['final-stop', 'mid-stop', 'next-tool-call']);
        expect(spans.filter(span => kind(span) === 'TOOL')).toHaveLength(1);
        expect(spans.filter(span => kind(span) === 'ENTRY')).toHaveLength(1);
        for (const span of [...llms, ...spans.filter(span => kind(span) === 'ENTRY' || kind(span) === 'AGENT')]) {
          const messages = JSON.parse(String(span.attributes['gen_ai.input.messages']));
          expect(messages.filter((message: { role: string }) => message.role === 'user'))
            .toEqual([{ role: 'user', parts: [{ type: 'text', content: 'Original user prompt.' }] }]);
        }
        expect(spans.find(span => kind(span) === 'AGENT')?.attributes['gen_ai.usage.total_tokens']).toBe(36);
        expect(await poll()).toEqual([]);
      } finally {
        clock.mockRestore();
        await flusher.shutdown();
      }
    },
  );

  it('exports two SQLite-only updates through the same OTLP flusher without a phantom parent', async () => {
    const root = path.join(tmpDir, 'sqlite-only-otlp');
    const conversationsDir = path.join(root, 'conversations');
    await fs.mkdir(conversationsDir, { recursive: true });
    const dbPath = path.join(conversationsDir, 'sqlite-only.db');
    const makeUsage = (stepIndex: number, responseId: string, inputTokens: number) =>
      encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens, totalOutputTokens: 3, responseId },
        timestampSec: 1_778_023_000 + stepIndex,
        stepIndices: [stepIndex],
      });
    createConversationDb(dbPath, { genRows: [[0, makeUsage(1, 'sqlite-response-1', 10)]] });

    const { flusher, spans } = captureTraceSpans();
    const poll = async (clientType: AntigravityClientType = ClientType.Antigravity) => {
      const input = new AntigravityInput({ stateStore, clientType, dataRoot: root, collectHistorical: true });
      const entries: AgentActivityEntry[] = [];
      input.on('entries', (batch: AgentActivityEntry[]) => entries.push(...batch));
      await input.start();
      await input.stop();
      await flusher.sendBatch(entries);
      return entries.find(entry => entry['event.name'] === 'llm.response')!;
    };

    try {
      const first = await poll();
      const otherVariant = await poll(ClientType.AntigravityCli);
      expect(otherVariant['gen_ai.turn.id']).toBe(first['gen_ai.turn.id']);
      expect(otherVariant.trace_id).not.toBe(first.trace_id);
      const DatabaseSync = loadDatabaseSync()!;
      const db = new DatabaseSync(dbPath);
      try {
        const next = makeUsage(3, 'sqlite-response-2', 20);
        db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, next, next.length);
      } finally {
        db.close();
      }
      const second = await poll();
      await flusher.flush();

      const llms = spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
      expect(llms).toHaveLength(3);
      for (const response of [first, second, otherVariant]) {
        const llm = llms.find(span => span.spanContext().traceId === response.trace_id);
        expect(llm?.attributes['gen_ai.response.id']).toBe(response['gen_ai.response.id']);
        expect(llm?.attributes['gen_ai.usage.input_tokens']).toBe(response['gen_ai.usage.input_tokens']);
        expect(llm?.spanContext().traceId).toBe(response.trace_id);
        expect(llm?.spanContext().spanId).toBe(response.span_id);
        const entry = spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY'
          && span.spanContext().traceId === response.trace_id);
        expect(entry).toBeDefined();
        expect(entry?.parentSpanId).toBeUndefined();
      }
    } finally {
      await flusher.shutdown();
    }
  });

  it('tracks cross-cycle retries via persisted emittedPrimaryStepIdxs without reusing parent step bounds', async () => {
    const root = path.join(tmpDir, 'cross-cycle-retry-root');
    const convDir = path.join(root, 'conversations');
    const sid = 'cc-retry-sess';
    const logsDir = path.join(root, 'brain', sid, '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    const baseSec = 1_778_023_000;
    const dbPath = path.join(convDir, `${sid}.db`);
    const step1Meta = concatBytes(
      protoBytesField(1, protoTimestamp(baseSec)),
      protoBytesField(8, protoTimestamp(baseSec + 5)),
    );
    createConversationDb(dbPath, {
      stepRows: [[1, step1Meta]],
      genRows: [
        [0, encodeGeneratorMetadata({ model: 'Gemini 3.8 Flash (High)', usage: { inputTokens: 100, totalOutputTokens: 20, visibleOutputTokens: 20, responseId: 'cc-main' }, timestampSec: baseSec + 5, stepIndices: [1] })],
      ],
    });
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((baseSec - 1) * 1000).toISOString(), content: 'Hi' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(baseSec * 1000).toISOString(), content: 'Hello' }),
      ].join('\n') + '\n',
    );

    const input1 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c1: AgentActivityEntry[] = [];
    input1.on('entries', (entries: AgentActivityEntry[]) => c1.push(...entries));
    await input1.start();
    await input1.stop();
    const mainResp = c1.find((e) => e['event.name'] === 'llm.response')!;

    // Cycle 2: A retry row with a strong responseId arrives on the same step 1 at baseSec + 12 (duration 2s)
    const DatabaseSync = loadDatabaseSync()!;
    const db = new DatabaseSync(dbPath);
    try {
      const retryBlob = encodeGeneratorMetadata({
        model: 'Gemini 3.8 Flash (High)',
        usage: { inputTokens: 100, totalOutputTokens: 25, visibleOutputTokens: 25, responseId: 'cc-retry' },
        timestampSec: baseSec + 12,
        ttftSec: 1,
        streamSec: 1,
        stepIndices: [1],
      });
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, retryBlob, retryBlob.length);
    } finally {
      db.close();
    }
    const future = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, future, future);

    const input2 = new AntigravityInput({ stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true });
    const c2: AgentActivityEntry[] = [];
    input2.on('entries', (entries: AgentActivityEntry[]) => c2.push(...entries));
    await input2.start();
    await input2.stop();

    const retryReq = c2.find((e) => e['event.name'] === 'llm.request')!;
    const retryResp = c2.find((e) => e['event.name'] === 'llm.response')!;
    expect(retryResp.span_id).not.toBe(mainResp.span_id);
    // Retry uses its own 2s window (baseSec+10..baseSec+12), NOT parent step's baseSec..baseSec+5!
    expect(BigInt(retryReq.time_unix_nano)).toBe(BigInt((baseSec + 10) * 1000) * 1_000_000n);
    expect(BigInt(retryResp.time_unix_nano)).toBe(BigInt((baseSec + 12) * 1000) * 1_000_000n);
    expect(retryReq['gen_ai.input.messages_delta']).toBeUndefined();
    expect(retryResp['gen_ai.output.messages']).toBeUndefined();
    expect(retryResp['gen_ai.turn.id']).not.toBe(mainResp['gen_ai.turn.id']);

    const { flusher, spans } = captureTraceSpans();
    try {
      await flusher.sendBatch(c1);
      await flusher.sendBatch(c2);
      await flusher.flush();
      const usageByResponse = Object.fromEntries(spans
        .filter(span => span.attributes['gen_ai.span.kind'] === 'LLM')
        .map(span => [span.attributes['gen_ai.response.id'], span.attributes['gen_ai.usage.output_tokens']]));
      expect(usageByResponse).toEqual({ 'cc-main': 20, 'cc-retry': 25 });
    } finally {
      await flusher.shutdown();
    }
  });

  it.each([
    ['responseId', { providerAssignedMessageId: 'shared-provider', messageId: 'shared-message' }],
    ['providerAssignedMessageId', {}],
    ['messageId', {}],
  ] as const)('preserves %s attempts when a generation slot is reused across restarts', async (identity, aliases) => {
    const root = path.join(tmpDir, 'reused-gen-slot');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, 'reuse.db');
    const first = { inputTokens: 4, totalOutputTokens: 2, ...aliases, [identity]: 'original' };
    createConversationDb(dbPath, {
      genRows: [[0, encodeGeneratorMetadata({ usage: first, timestampSec: 1_778_023_000 })]],
    });

    const collectOnRestart = async () => {
      const store = new StateStore(path.join(tmpDir, 'state.json'));
      await store.load();
      const input = new AntigravityInput({
        stateStore: store, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
      });
      const responses: AgentActivityEntry[] = [];
      input.on('entries', (entries: AgentActivityEntry[]) => {
        responses.push(...entries.filter(entry => entry['event.name'] === 'llm.response'));
      });
      await input.start();
      await input.stop();
      return responses;
    };

    const replacePrimary = (id: string, timestampSec: number) => {
      const replacement = encodeGeneratorMetadata({
        usage: { inputTokens: 8, totalOutputTokens: 5, ...aliases, [identity]: id },
        retries: [first],
        timestampSec,
      });
      const DatabaseSync = loadDatabaseSync()!;
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = 0').run(replacement, replacement.length);
      } finally {
        db.close();
      }
    };
    const original = await collectOnRestart();
    expect(original.map(entry => entry['gen_ai.response.id'])).toEqual(['original']);
    if (identity === 'responseId') {
      // Simulate a restart with the persisted response-only ledger from the previous version.
      const store = new StateStore(path.join(tmpDir, 'state.json'));
      await store.load();
      const state = store.get(ClientType.Antigravity);
      const checkpoint = state.extra?.antigravityCheckpoint as {
        sessions: { reuse: {
          usageIdentitiesBySource?: Record<string, string[]>;
          usageResponseKeysBySource?: Record<string, string>;
        } };
      };
      delete checkpoint.sessions.reuse.usageIdentitiesBySource;
      checkpoint.sessions.reuse.usageResponseKeysBySource = { 'gen:reuse:0': 'response:original' };
      store.set(ClientType.Antigravity, state);
      await store.save();
    }
    replacePrimary('replacement', 1_778_023_003);
    const replacement = await collectOnRestart();
    expect(replacement.map(entry => entry['gen_ai.response.id'])).toEqual(['replacement']);
    replacePrimary('next', 1_778_023_006);
    const next = await collectOnRestart();
    expect(next.map(entry => entry['gen_ai.response.id'])).toEqual(['next']);
    expect(new Set([...original, ...replacement, ...next].map(entry => entry['gen_ai.turn.id'])).size).toBe(3);
  });

  it('seeds previously evicted files on upgrade and accepts older-mtime imports after that inventory', async () => {
    const root = path.join(tmpDir, 'legacy-eviction');
    const convDir = path.join(root, 'conversations');
    await fs.mkdir(convDir, { recursive: true });
    const input = new AntigravityInput({
      stateStore, clientType: ClientType.Antigravity, dataRoot: root,
    });
    const cutoff = new Date('2026-06-01T00:00:00Z');
    const old = new Date('2026-05-01T00:00:00Z');
    stateStore.set(input.id, {
      lastTimestamp: cutoff.getTime(),
      extra: {
        antigravityCheckpoint: {
          schema: 1, seeded: true, sessions: {}, evictedWatermarkMtimeMs: cutoff.getTime(),
        },
      },
    });
    const writeDb = async (name: string) => {
      const dbPath = path.join(convDir, `${name}.db`);
      createConversationDb(dbPath, {
        genRows: [[0, encodeGeneratorMetadata({
          usage: { inputTokens: 4, totalOutputTokens: 2, responseId: name },
          timestampSec: old.getTime() / 1000,
        })]],
      });
      await fs.utimes(dbPath, old, old);
    };
    const responseIds: Array<string | undefined> = [];
    input.on('entries', (entries: AgentActivityEntry[]) => {
      for (const entry of entries) {
        if (entry['event.name'] === 'llm.response') responseIds.push(entry['gen_ai.response.id']);
      }
    });
    await writeDb('previously-evicted');
    await input.start();
    await input.stop();
    expect(responseIds).toEqual([]);

    await writeDb('new-import');
    await input.start();
    await input.stop();
    expect(responseIds).toEqual(['new-import']);
  });

  it('collects a previously absent lower transcript step without replaying higher steps', async () => {
    const root = path.join(tmpDir, 'late-lower-transcript');
    const convDir = path.join(root, 'conversations');
    const logsDir = path.join(root, 'brain', 'late', '.system_generated', 'logs');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    createConversationDb(path.join(convDir, 'late.db'), { genRows: [] });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const prompt = (step_index: number, content: string) => JSON.stringify({
      step_index, type: 'USER_INPUT', status: 'DONE', content,
    }) + '\n';
    await fs.writeFile(transcriptPath, prompt(2, 'higher prompt'));

    const input = new AntigravityInput({
      stateStore, clientType: ClientType.Antigravity, dataRoot: root, collectHistorical: true,
    });
    const prompts: AgentActivityEntry[] = [];
    input.on('entries', (entries: AgentActivityEntry[]) => {
      prompts.push(...entries.filter((entry) => entry['event.name'] === 'other'));
    });
    await input.start();
    await input.stop();
    await fs.appendFile(transcriptPath, prompt(0, 'lower prompt'));
    await input.start();
    await input.stop();

    expect(prompts.map((entry) => entry['gen_ai.step.id'])).toEqual(['late:step:2', 'late:step:0']);
    expect(new Set(prompts.map((entry) => entry['gen_ai.turn.id'])).size).toBe(2);
  });
});
