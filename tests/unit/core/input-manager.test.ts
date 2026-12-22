import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkspacePolicy } from '../../../src/core/workspace-policy.js';
import { InputManager } from '../../../src/core/input-manager.js';
import { QoderModelCatalog } from '../../../src/inputs/qoder-trace/model-catalog.js';
import { MockFlusher } from '../../helpers/mock-flusher.js';
import {
  buildTestEntry,
  cleanupTempDir,
  createTempDir,
  writeJsonlFile,
} from '../../helpers/fixture-builder.js';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { ClientType, CollectionMethod } from '../../../src/types/index.js';
import type { AgentActivityEntry, InputState } from '../../../src/types/index.js';
import { MultiFlusher } from '../../../src/flushers/multi-flusher.js';
import { CodexTurnJournal } from '../../../src/flushers/codex-turn-journal.js';
import { readJournal } from '../../helpers/codex-journal.js';
import { CodexOutputDurabilityError } from '../../../src/flushers/base-flusher.js';
import { TurnBoundaryProcessor } from '../../../src/normalization/turn-boundary-processor.js';
import { CorrelationStore } from '../../../src/core/upstream-link/correlation-store.js';
import { TraceLinker } from '../../../src/core/upstream-link/trace-linker.js';
import { InterceptResultLinker } from '../../../src/core/intercept-result-linker.js';
import { ToolVerdictStore } from '../../../src/interceptor/tool-verdict-store.js';
import {
  INVOCATION_SESSION_ID_FIELD,
  INVOCATION_USER_ID_FIELD,
} from '../../../src/normalization/invocation-identity.js';
import { deriveAgentInputEventId } from '../../../src/normalization/agent-input-dual-write.js';
import { buildBlockedQoderPromptEntry } from '../../../src/interceptor/blocked-prompt.js';
import { parseHookRequest } from '../../../src/interceptor/adapters/qoder.js';
import * as gitEnrichment from '../../../src/normalization/enrich-git-context.js';

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(),
  }),
}));

class StubInput extends EventEmitter {
  setWorkspacePolicy() {}
  readonly id: string;
  readonly agentType = ClientType.Qoder;
  readonly collectionMethod = CollectionMethod.IdeSnapshotPolling;
  private _running = false;
  startCalls = 0;
  stopCalls = 0;

  constructor(id: string) {
    super();
    this.id = id;
  }

  get running() { return this._running; }

  async start() {
    this._running = true;
    this.startCalls++;
  }

  async stop() {
    this._running = false;
    this.stopCalls++;
  }
}

describe('InputManager', () => {
  let manager: InputManager;
  let flusher: MockFlusher;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new InputManager();
    flusher = new MockFlusher();
    manager.setFlusher(flusher);
  });

  it('resolves Qoder model aliases before dispatch without adding display fields', async () => {
    const read = vi.spyOn(QoderModelCatalog.prototype, 'read').mockResolvedValue(new Map([['cmodel', 'Cantus']]));
    try {
      const input = new StubInput('qoder-trace');
      manager.registerInput(input as any);
      input.emit('entries', [buildTestEntry({
        'gen_ai.agent.type': ClientType.Qoder, 'gen_ai.request.model': 'cmodel', 'gen_ai.response.model': 'unmapped',
      })]);
      await manager.stopAll();
      expect(read).toHaveBeenCalledWith('global');
      expect(flusher.batchCalls.flat()[0]).toMatchObject({
        'gen_ai.request.model': 'Cantus', 'gen_ai.response.model': 'unmapped',
      });
      expect(JSON.stringify(flusher.batchCalls)).not.toContain('agent.qoder.');
    } finally {
      read.mockRestore();
    }
  });

  it('filters excluded sessions before identity rewriting and every output destination', async () => {
    const recordUsage = vi.fn();
    manager.setLocalUsageRecorder(recordUsage);
    manager.setWorkspacePolicy(new WorkspacePolicy(['/private-project']));
    const input = new StubInput('privacy');
    manager.registerInput(input as any);
    const denied = buildTestEntry({ 'gen_ai.session.id': 'denied', 'workspace.path': '/private-project/app' });
    const allowed = buildTestEntry({ 'gen_ai.session.id': 'allowed' });
    input.emit('entries', [denied, allowed]);
    await manager.stopAll();
    expect(flusher.batchCalls.flat().some(entry => entry['gen_ai.session.id'] === 'denied')).toBe(false);
    expect(flusher.batchCalls.flat().some(entry => entry['gen_ai.session.id'] === 'allowed')).toBe(true);
    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage).toHaveBeenCalledWith(flusher.batchCalls[0]);
  });

  it('continues dispatching when the local usage recorder fails', async () => {
    const recorder = vi.fn(() => { throw new Error('statistics failed'); });
    manager.setLocalUsageRecorder(recorder);
    const entry = buildTestEntry();
    await manager.flushPreparedEntries([entry]);
    await manager.flushPreparedEntries([entry]);
    expect(recorder).toHaveBeenCalledOnce();
    expect(flusher.batchCalls).toHaveLength(2);
  });

  it.each([undefined, 'CodexTurnJournalError', 'CodexOutputDurabilityError'])(
    'keeps the shared Codex checkpoint behind durable output acceptance (failure=%s)', async failureName => {
    const root = await createTempDir('codex-checkpoint-output-');
    const file = path.join(root, 'state.json');
    const store = new StateStore(file);
    store.setOffset('codex', 1);
    await store.save();
    const input = new StubInput('codex-checkpoint');
    Object.defineProperty(input, 'agentType', { value: ClientType.CodexCliHook });
    Object.assign(input, { holdCheckpointUntil: (handling: Promise<void>) => store.holdSaveUntil(handling) });
    manager.registerInput(input as any);
    let accept!: () => void;
    let fail!: (failure: Error) => void;
    let started!: () => void;
    const startedOutput = new Promise<void>(resolve => { started = resolve; });
    const durability = new Promise<void>((resolve, rejectPromise) => { accept = resolve; fail = rejectPromise; });
    vi.spyOn(flusher, 'sendBatch').mockImplementation(async () => { started(); await durability; });
    const healthyOutput = new MockFlusher('healthy-output');
    manager.setFlusher(new MultiFlusher([flusher, healthyOutput]));
    store.setOffset('codex', 2);
    store.setOffset('other-input', 3);
    input.emit('entries', [buildTestEntry({ 'gen_ai.agent.type': 'codex', 'gen_ai.session.id': 'native-codex' })]);
    const saving = store.save();
    await startedOutput;
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ codex: { lastOffset: 1 } });
    try {
      if (failureName) {
        const failure = failureName === 'CodexOutputDurabilityError' ? new CodexOutputDurabilityError('SLS')
          : Object.assign(new Error('journal failed'), { name: failureName });
        const rejectedSave = expect(saving).rejects.toBe(failure);
        fail(failure);
        await rejectedSave;
        await expect(store.save()).rejects.toBe(failure);
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ codex: { lastOffset: 1 } });
      } else {
        accept();
        await saving;
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ codex: { lastOffset: 2 }, 'other-input': { lastOffset: 3 } });
      }
      // Entry handling never calls StateStore.save, so stopping drains the
      // queue after durable acceptance without recursively awaiting itself.
      await manager.stopAll();
      expect(healthyOutput.batchCalls).toHaveLength(1);
    } finally { accept(); await cleanupTempDir(root); }
  });

  it('parks a full shared journal without re-serializing the blocked batch and wakes on ACK', async () => {
    const root = await createTempDir('shared-journal-retry-');
    const journal = new CodexTurnJournal(root, 100, ['codex', 'antigravity'], 8192);
    const prefix = buildTestEntry({
      'gen_ai.agent.type': 'antigravity', 'gen_ai.turn.id': 'prefix', 'event.name': 'llm.request',
      'gen_ai.input.messages': 'a'.repeat(6000),
    });
    const next = buildTestEntry({
      'gen_ai.agent.type': 'codex', 'gen_ai.turn.id': 'next', 'event.name': 'llm.request',
      'gen_ai.input.messages': 'b'.repeat(4000),
    });
    const input = new StubInput('codex-journal');
    Object.defineProperty(input, 'agentType', { value: ClientType.CodexCliHook });
    let held!: Promise<void>;
    Object.assign(input, { holdCheckpointUntil: (handling: Promise<void>) => { held = handling; } });
    const sibling = new MockFlusher('accepted');
    manager.setFlusher(new MultiFlusher([sibling, flusher]));
    manager.registerInput(input as any);
    const send = vi.spyOn(flusher, 'sendBatch').mockImplementation(async batch => {
      try { await journal.append(batch); }
      catch (cause) { throw Object.assign(new Error('blocked', { cause }), { name: 'CodexTurnJournalError' }); }
    });
    try {
      await journal.append([prefix]);
      input.emit('entries', [next]);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      await new Promise(resolve => setTimeout(resolve, 1200));
      expect(send).toHaveBeenCalledTimes(1);
      expect((await readJournal(journal)).flat()).toEqual([prefix]);
      await journal.acknowledge([prefix]);
      await held;
      expect(send).toHaveBeenCalledTimes(2);
      expect(sibling.batchCalls).toHaveLength(1);
      expect((await readJournal(journal)).flat().map(e => e['event.id'])).toEqual([next['event.id']]);
    } finally {
      await manager.stopAll();
      await cleanupTempDir(root);
    }
  });

  it('retries Codex journal quota without freezing other input checkpoints and resumes after capacity returns', async () => {
    const root = await createTempDir('codex-quota-isolation-');
    const file = path.join(root, 'state.json');
    const store = new StateStore(file);
    const input = new StubInput('codex-quota');
    Object.defineProperty(input, 'agentType', { value: ClientType.CodexCliHook });
    Object.assign(input, { holdCheckpointUntil: (handling: Promise<void>) => store.holdSaveUntil(handling, input.id) });
    manager.registerInput(input as any);
    store.setOffset(input.id + ':file', 1);
    await store.save();
    store.setOffset(input.id + ':file', 2);
    let attempted!: () => void;
    const first = new Promise<void>(resolve => { attempted = resolve; });
    const quota = Object.assign(new Error('full'), { name: 'CodexTurnJournalCapacityError' });
    const wrapped = Object.assign(new Error('journal', { cause: quota }), { name: 'CodexTurnJournalError' });
    const send = vi.spyOn(flusher, 'sendBatch')
      .mockImplementationOnce(async () => { attempted(); throw wrapped; })
      .mockResolvedValue(undefined);
    input.emit('entries', [buildTestEntry({ 'gen_ai.agent.type': 'codex' })]);
    try {
      await first;
      store.setOffset('healthy', 10);
      await store.save();
      expect(store.saveFailed).toBe(false);
      expect(store.isPersisted('healthy')).toBe(true);
      expect(store.isPersisted(input.id + ':file')).toBe(false);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[input.id + ':file'].lastOffset).toBe(1);
      await vi.waitFor(() => expect(manager.getInputCounters().get(input.id)?.outEvents).toBe(1), { timeout: 2500 });
      await store.save();
      expect(store.isPersisted(input.id + ':file')).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await manager.stopAll(); await cleanupTempDir(root); }
  });

  it('holds the Hermes source checkpoint until its journal accepts the batch', async () => {
    const root = await createTempDir('hermes-checkpoint-output-');
    const file = path.join(root, 'state.json');
    const store = new StateStore(file);
    const input = new StubInput('hermes-checkpoint');
    Object.defineProperty(input, 'agentType', { value: ClientType.Hermes });
    Object.assign(input, { holdCheckpointUntil: (handling: Promise<void>) => store.holdSaveUntil(handling, input.id) });
    manager.registerInput(input as any);
    const key = `${input.id}:file`;
    store.setOffset(key, 1);
    await store.save();
    store.setOffset(key, 2);
    let accept!: () => void;
    let started!: () => void;
    const startedOutput = new Promise<void>(resolve => { started = resolve; });
    const pending = new Promise<void>(resolve => { accept = resolve; });
    vi.spyOn(flusher, 'sendBatch').mockImplementation(async () => { started(); await pending; });
    input.emit('entries', [buildTestEntry({ 'gen_ai.agent.type': 'hermes' })]);
    try {
      await startedOutput;
      await store.save();
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[key].lastOffset).toBe(1);
      accept();
      await manager.stopAll();
      await store.save();
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[key].lastOffset).toBe(2);
    } finally { accept(); await cleanupTempDir(root); }
  });

  it('aborts a Hermes journal quota retry on shutdown without advancing the source checkpoint', async () => {
    const root = await createTempDir('hermes-quota-stop-');
    const file = path.join(root, 'state.json');
    const store = new StateStore(file);
    const input = new StubInput('hermes-quota');
    Object.defineProperty(input, 'agentType', { value: ClientType.Hermes });
    Object.assign(input, { holdCheckpointUntil: (handling: Promise<void>) => store.holdSaveUntil(handling, input.id) });
    manager.registerInput(input as any);
    const key = `${input.id}:file`;
    store.setOffset(key, 1);
    await store.save();
    store.setOffset(key, 2);
    let attempted!: () => void;
    const first = new Promise<void>(resolve => { attempted = resolve; });
    const quota = Object.assign(new Error('full'), {
      name: 'CodexTurnJournalCapacityError', capacityChanged: new AbortController().signal,
    });
    const wrapped = Object.assign(new Error('journal', { cause: quota }), { name: 'CodexTurnJournalError' });
    vi.spyOn(flusher, 'sendBatch').mockImplementation(async () => { attempted(); throw wrapped; });
    input.emit('entries', [buildTestEntry({ 'gen_ai.agent.type': 'hermes' })]);
    try {
      await first;
      await manager.stopAll();
      expect(store.hasSaveFailure(key)).toBe(true);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[key].lastOffset).toBe(1);
    } finally { await cleanupTempDir(root); }
  });

  describe('registerInput and event dispatch (T030)', () => {
    it('counts raw input independently from normalized entry emission', () => {
      const input = new StubInput('raw-input');
      manager.registerInput(input as any);

      input.emit('input-runtime-delta', {
        sourceKind: 'primary',
        rawReadCalls: 2,
        rawReadBytes: 180,
        rawInRecords: 3,
        rawInBytes: 120,
        rawInMaxBatchBytes: 80,
        rawInMaxRecordBytes: 50,
        rawBacklogBytesMax: 120,
        parseSuccessRecords: 2,
        parseFailedRecords: 1,
        readDurationMs: 1.5,
        processDurationMs: 2.5,
      });
      input.emit('input-runtime-delta', {
        sourceKind: 'primary',
        rawReadCalls: 1,
        rawReadBytes: 40,
        rawInRecords: 2,
        rawInBytes: 40,
        rawInMaxBatchBytes: 40,
        rawInMaxRecordBytes: 20,
        rawBacklogBytesMax: 40,
        parseSuccessRecords: 2,
        parseFailedRecords: 0,
        readDurationMs: 0.5,
        processDurationMs: 1.5,
      });

      expect(manager.getInputCounters().get(input.id)).toMatchObject({
        rawReadCalls: 3,
        rawReadBytes: 220,
        rawInRecords: 5,
        rawInBytes: 160,
        rawInMaxBatchBytes: 80,
        rawInMaxRecordBytes: 50,
        rawBacklogBytesMax: 120,
        parseSuccessRecords: 4,
        parseFailedRecords: 1,
        readDurationMs: 2,
        processDurationMs: 4,
        inEvents: 0,
        inBytes: 0,
      });

      const secondary = { sourceKind: 'enrichment', rawReadCalls: 1, rawReadBytes: 8,
        rawInBytes: 4, rawInRecords: 1, rawInMaxBatchBytes: 8, rawInMaxRecordBytes: 4,
        rawBacklogBytesMax: 12, parseSuccessRecords: 1, parseFailedRecords: 0,
        readDurationMs: 2, processDurationMs: 0 };
      input.emit('input-runtime-delta', secondary);
      input.emit('input-runtime-delta', secondary);
      const firstWindow = manager.takeInputCounterSnapshot().get(input.id)!;
      expect(firstWindow.enrichment).toMatchObject({ rawReadCalls: 2, rawInBytes: 8, rawBacklogBytesMax: 12 });
      expect(firstWindow.rawInMaxBatchBytes).toBe(80);
      expect(firstWindow.rawBacklogBytesMax).toBe(120);
      const nextWindow = manager.takeInputCounterSnapshot().get(input.id)!;
      expect(nextWindow.rawInMaxBatchBytes).toBe(0);
      expect(nextWindow.rawInMaxRecordBytes).toBe(0);
      expect(nextWindow.rawBacklogBytesMax).toBe(0);
      expect(nextWindow.rawInBytes).toBe(160);
      expect(nextWindow.enrichment).toMatchObject({ rawReadCalls: 2, rawInBytes: 8, rawBacklogBytesMax: 0 });
      expect(firstWindow.enrichment!.rawBacklogBytesMax).toBe(12);
    });

    it('subscribes to entries events and calls flusher.sendBatch', async () => {
      const input = new StubInput('test-input');
      manager.registerInput(input as any);

      const entries = [buildTestEntry()];
      input.emit('entries', entries);

      await new Promise(r => setTimeout(r, 50));

      expect(flusher.batchCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('passes the existing serialized sizes aligned with final dispatched events', async () => {
      const input = new StubInput('test-input');
      manager.registerInput(input as any);
      const send = vi.spyOn(flusher, 'sendBatch');
      input.emit('entries', [buildTestEntry(), buildTestEntry()]);
      await manager.stopAll();
      const [entries, sizes] = send.mock.calls[0] as unknown as [AgentActivityEntry[], number[]];
      expect(sizes).toEqual(entries.map(entry => Buffer.byteLength(JSON.stringify(entry))));
    });

    it('last-mile enriches every Codex transcript path before dispatch', async () => {
      const input = new StubInput('codex-transcript');
      manager.registerInput(input as any);
      manager.setAgentsConfig({
        [ClientType.CodexCliHook]: { captureMessageContent: false },
      });
      const cwd = '/tmp/codex-workspace-context-test';
      const entries = [
        buildTestEntry({
          'event.id': 'codex-completed',
          'gen_ai.agent.type': ClientType.CodexCliHook,
          'agent.codex.cwd': cwd,
        }),
        buildTestEntry({
          'event.id': 'codex-interrupted',
          'gen_ai.agent.type': ClientType.CodexCliHook,
          'agent.codex.cwd': cwd,
          'agent.codex.turn_status': 'interrupted',
        }),
        buildTestEntry({
          'event.id': 'codex-subagent',
          'gen_ai.agent.type': ClientType.CodexCliHook,
          'gen_ai.agent.scope': 'subagent',
          'agent.codex.cwd': cwd,
        }),
      ];

      const fits = vi.fn(() => true);
      await manager['admissionProbe'](fits)(structuredClone(entries));
      input.emit('entries', entries);
      await manager.stopAll();

      expect(flusher.batchCalls).toHaveLength(1);
      expect(flusher.batchCalls[0]).toHaveLength(3);
      expect(flusher.batchCalls[0].every(entry => entry['workspace.path'] === cwd)).toBe(true);
      expect(fits).toHaveBeenCalledWith(flusher.batchCalls[0]);
    });

    it('dispatches the batch when last-mile git enrichment fails unexpectedly', async () => {
      const input = new StubInput('fail-open-input');
      manager.registerInput(input as any);

      const entries = [buildTestEntry({ 'event.id': 'fail-open' })];
      const originalIterator = entries[Symbol.iterator].bind(entries);
      let iteratorCalls = 0;
      Object.defineProperty(entries, Symbol.iterator, {
        value: () => {
          iteratorCalls++;
          if (iteratorCalls === 1) throw new Error('enrichment iterator failed');
          return originalIterator();
        },
      });

      input.emit('entries', entries);
      await manager.stopAll();

      expect(flusher.batchCalls).toHaveLength(1);
      expect(flusher.batchCalls[0]).toHaveLength(1);
      expect(flusher.batchCalls[0][0]['event.id']).toBe('fail-open');
    });

    it('serializes multiple entry batches from the same input', async () => {
      const input = new StubInput('test-input');
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>(resolve => {
        releaseFirst = resolve;
      });
      flusher.sendBatch = vi.fn(async (entries: AgentActivityEntry[]) => {
        const id = String(entries[0]['event.id']);
        order.push(`start:${id}`);
        if (id === 'first') await firstBlocked;
        order.push(`finish:${id}`);
      });
      manager.registerInput(input as any);

      input.emit('entries', [buildTestEntry({ 'event.id': 'first' })]);
      input.emit('entries', [buildTestEntry({ 'event.id': 'second' })]);
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(order).toEqual(['start:first']);
      releaseFirst();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(order).toEqual(['start:first', 'finish:first', 'start:second', 'finish:second']);
    });
  });

  describe('userId injection (T031)', () => {
    it('fills userId for entries missing it', async () => {
      const input = new StubInput('input-1');
      manager.registerInput(input as any);
      manager.setUserId('injected-user');

      const entry = buildTestEntry({ userId: '' });
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      expect(flusher.batchCalls.length).toBeGreaterThanOrEqual(1);
      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['user.id']).toBe('injected-user');
    });

    it('does not overwrite existing userId', async () => {
      const input = new StubInput('input-1');
      manager.registerInput(input as any);
      manager.setUserId('injected-user');

      const entry = buildTestEntry({ userId: 'already-set' });
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['user.id']).toBe('already-set');
    });

    it('uses configured user.id before userId fallback', async () => {
      const input = new StubInput('input-1');
      manager.registerInput(input as any);
      manager.setUserId('fallback-user');
      manager.setConfiguredUserId('installer-user');

      const entry = buildTestEntry({ userId: '' });
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['user.id']).toBe('installer-user');
      expect(dispatched.attributes?.identity).toBeUndefined();
    });

    it('configured user.id overwrites an existing user.id', async () => {
      const input = new StubInput('input-1');
      manager.registerInput(input as any);
      manager.setConfiguredUserId('installer-user');

      const entry = buildTestEntry({ userId: 'raw-user' });
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['user.id']).toBe('installer-user');
    });

    it('invocation env identity overrides configured/native identity and is consumed', async () => {
      const input = new StubInput('input-1');
      manager.registerInput(input as any);
      manager.setUserId('fallback-user');
      manager.setConfiguredUserId('installer-user');

      const entry = buildTestEntry({ userId: 'native-user', sessionId: 'native-session' });
      entry[INVOCATION_SESSION_ID_FIELD] = 'customer-session';
      entry[INVOCATION_USER_ID_FIELD] = 'customer-user';
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['gen_ai.session.id']).toBe('customer-session');
      expect(dispatched['user.id']).toBe('customer-user');
      expect(dispatched).not.toHaveProperty(INVOCATION_SESSION_ID_FIELD);
      expect(dispatched).not.toHaveProperty(INVOCATION_USER_ID_FIELD);
    });

    it.each([false, true])('links native-session input before applying invocation identity (input=%s)', async withInput => {
      const nativeSessionId = 'opencode-native-session';
      const customerSessionId = 'customer-session';
      const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const upstreamSpanId = '00f067aa0ba902b7';
      const localTraceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const dataDir = await createTempDir('input-manager-upstream-identity-');

      try {
        const correlateDir = path.join(dataDir, 'acp-correlate');
        await writeJsonlFile(path.join(correlateDir, `${nativeSessionId}.jsonl`), [{
          type: 'session',
          sessionId: nativeSessionId,
          traceparent: `00-${upstreamTraceId}-${upstreamSpanId}-01`,
        }]);
        manager.setTraceLinker(new TraceLinker(
          new CorrelationStore(correlateDir),
          { retries: 0 },
        ));

        const input = new StubInput('opencode-log');
        manager.registerInput(input as any);
        const entry = buildTestEntry({
          agentType: ClientType.OpenCode,
          sessionId: nativeSessionId,
          trace_id: localTraceId,
          'gen_ai.turn.id': `${nativeSessionId}:t1`,
          ...(withInput ? { 'gen_ai.input.messages_delta': [
            { role: 'user', parts: [{ type: 'text', content: 'actual input' }] },
          ] } : {}),
        });
        entry[INVOCATION_SESSION_ID_FIELD] = customerSessionId;

        input.emit('entries', [entry]);
        await manager.stopAll();

        expect(flusher.batchCalls).toHaveLength(1);
        const dispatched = flusher.batchCalls[0][0];
        expect(dispatched['gen_ai.session.id']).toBe(customerSessionId);
        expect(dispatched.trace_id).toBe(withInput ? upstreamTraceId : localTraceId);
        expect(dispatched.parent_span_id).toBe(withInput ? upstreamSpanId : undefined);
        if (!withInput) {
          // Invocation identity still applies, but metadata cannot consume the native session context.
          expect(new CorrelationStore(correlateDir).resolveSessionFirst(nativeSessionId))
            .toBe(`00-${upstreamTraceId}-${upstreamSpanId}-01`);
        }
        expect(dispatched).not.toHaveProperty(INVOCATION_SESSION_ID_FIELD);
      } finally {
        await cleanupTempDir(dataDir);
      }
    });
  });

  describe('agent content policy', () => {
    it('deletes sensitive fields before dispatch when message content capture is disabled', async () => {
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);
      manager.setAgentsConfig({
        [ClientType.Cursor]: { captureMessageContent: false },
      });

      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
        content: 'legacy secret',
        inlineDiffMessage: 'legacy diff',
      });
      entry['input.messages'] = [{ role: 'user', content: 'secret prompt' }];
      entry['tool.result.payload'] = { output: 'secret output' };
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched).not.toHaveProperty('input.messages');
      expect(dispatched).not.toHaveProperty('tool.result.payload');
      expect(dispatched).not.toHaveProperty('content');
      expect(dispatched).not.toHaveProperty('inlineDiffMessage');
      expect(dispatched).not.toHaveProperty('agent.content');
      expect(dispatched).not.toHaveProperty('agent.inline_diff_message');
      expect(dispatched['gen_ai.agent.type']).toBe(ClientType.Cursor);
      expect(dispatched['event.name']).toBe('other');
    });

    it('preserves sensitive fields when message content capture is enabled by default', async () => {
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);

      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
      });
      entry['input.messages'] = [{ role: 'user', content: 'visible prompt' }];
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['input.messages']).toEqual([{ role: 'user', content: 'visible prompt' }]);
    });

    it('applies policy by agent.type rather than input id', async () => {
      const hookInput = new StubInput('cursor-hook');
      const sqliteInput = new StubInput('cursor-sqlite');
      manager.registerInput(hookInput as any);
      manager.registerInput(sqliteInput as any);
      manager.setAgentsConfig({
        [ClientType.Cursor]: { captureMessageContent: false },
      });

      const hookEntry = buildTestEntry({
        agentType: ClientType.Cursor,
      });
      hookEntry['input.messages'] = [{ role: 'user', content: 'hook secret' }];
      const sqliteEntry = buildTestEntry({
        agentType: ClientType.Cursor,
      });
      sqliteEntry['input.messages'] = [{ role: 'user', content: 'sqlite secret' }];
      hookInput.emit('entries', [hookEntry]);
      sqliteInput.emit('entries', [sqliteEntry]);
      await new Promise(r => setTimeout(r, 50));

      expect(flusher.batchCalls).toHaveLength(2);
      expect(flusher.batchCalls[0][0]).not.toHaveProperty('input.messages');
      expect(flusher.batchCalls[1][0]).not.toHaveProperty('input.messages');
    });

    it('dispatches the same policy-applied entries to all child flushers', async () => {
      const jsonl = new MockFlusher('jsonl');
      const sls = new MockFlusher('sls');
      const http = new MockFlusher('http');
      const multi = new MultiFlusher([jsonl, sls, http]);
      manager.setFlusher(multi);
      manager.setAgentsConfig({
        [ClientType.Cursor]: { captureMessageContent: false },
      });
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);

      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
      });
      entry['output.messages'] = [{ type: 'text', content: 'secret response' }];
      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      for (const child of [jsonl, sls, http]) {
        expect(child.batchCalls).toHaveLength(1);
        expect(child.batchCalls[0][0]).not.toHaveProperty('output.messages');
        expect(child.batchCalls[0][0]['gen_ai.agent.type']).toBe(ClientType.Cursor);
      }
    });
  });

  describe('turn boundary enrichment', () => {
    it('fills boundaries once before dispatching the same records to every flusher', async () => {
      const jsonl = new MockFlusher('jsonl');
      const sls = new MockFlusher('sls');
      const http = new MockFlusher('http');
      manager.setFlusher(new MultiFlusher([jsonl, sls, http]));
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);
      const entries = [
        buildTestEntry({
          'event.id': 'request',
          'event.name': 'llm.request',
          'gen_ai.turn.id': 'turn-1',
        }),
        buildTestEntry({
          'event.id': 'response',
          'event.name': 'llm.response',
          'gen_ai.turn.id': 'turn-1',
          'gen_ai.response.finish_reasons': ['stop'],
        }),
      ];

      input.emit('entries', entries);
      await new Promise(resolve => setTimeout(resolve, 50));

      for (const child of [jsonl, sls, http]) {
        expect(child.batchCalls).toHaveLength(1);
        expect(child.batchCalls[0]).toHaveLength(2);
        expect(child.batchCalls[0][0]).toMatchObject({
          'event.id': 'request',
          'gen_ai.turn.start': true,
        });
        expect(child.batchCalls[0][1]).toMatchObject({
          'event.id': 'response',
          'gen_ai.turn.end': true,
        });
      }
    });

    it('fails open and dispatches original entries when enrichment throws', async () => {
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);
      const enrich = vi.spyOn(TurnBoundaryProcessor.prototype, 'enrich')
        .mockImplementationOnce(() => {
          throw new Error('synthetic enrichment failure');
        });
      const original = buildTestEntry({
        'event.id': 'original',
        'gen_ai.turn.id': 'turn-fail-open',
      });

      input.emit('entries', [original]);
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(flusher.batchCalls).toHaveLength(1);
      expect(flusher.batchCalls[0][0]).toMatchObject({
        'event.id': 'original',
        'gen_ai.turn.id': 'turn-fail-open',
      });
      expect(flusher.batchCalls[0][0]['gen_ai.turn.start']).toBeUndefined();
      enrich.mockRestore();
    });
  });

  describe('blocked prompt flush', () => {
    it.each([
      { surface: 'qoder' as const, kind: 'blocked-prompt' },
      { surface: 'qodercli' as const, kind: 'blocked-prompt' },
    ])('inherits native App exclusions for $surface $kind events without cwd', async ({ surface }) => {
      manager.setWorkspacePolicy(new WorkspacePolicy(['/private-project']));
      const input = new StubInput('qoder-app-native');
      manager.registerInput(input as any);
      input.emit('entries', [buildTestEntry({
        'gen_ai.agent.type': 'qoder-app', 'gen_ai.session.id': 'app-session',
        'workspace.path': '/private-project/app',
      })]);
      await manager.stopAll();
      expect(flusher.batchCalls).toHaveLength(0);

      const request = parseHookRequest({
        hook_event_name: 'UserPromptSubmit', session_id: 'app-session',
        parent_business_info: { product: 'app' }, prompt: 'private prompt',
      }, surface)!;
      expect(request.cwd).toBeUndefined();
      const entry = buildBlockedQoderPromptEntry(request);
      entry[INVOCATION_SESSION_ID_FIELD] = 'public-session';
      await manager.flushPreparedEntries([entry]);
      expect(flusher.batchCalls).toHaveLength(0);
      expect(entry['gen_ai.session.id']).toBe('app-session');
    });

    it('does not borrow App identity for a CLI blocked prompt sharing an excluded App session id', async () => {
      manager.setWorkspacePolicy(new WorkspacePolicy(['/private-project']));
      const input = new StubInput('qoder-app-native');
      manager.registerInput(input as any);
      input.emit('entries', [buildTestEntry({ 'gen_ai.agent.type': 'qoder-app',
        'gen_ai.session.id': 'shared-session', 'workspace.path': '/private-project/app' })]);
      await manager.stopAll();
      const request = parseHookRequest({ hook_event_name: 'UserPromptSubmit', session_id: 'shared-session',
        parent_business_info: { product: 'cli' } }, 'qodercli')!;
      const entry = buildBlockedQoderPromptEntry(request);
      await manager.flushPreparedEntries([entry]);
      expect(flusher.batchCalls.flat()).toHaveLength(1);
      expect(flusher.batchCalls[0][0]['gen_ai.agent.type']).toBe('qoder-cli');
    });

    it('filters excluded prepared events before identity rewriting or any output', async () => {
      manager.setWorkspacePolicy(new WorkspacePolicy(['/private-project']));
      manager.setConfiguredUserId('configured-user');
      const entry = buildBlockedQoderPromptEntry({ agent: 'qoder', event: 'UserPromptSubmit',
        sessionId: 'native-session', cwd: '/private-project/app', prompt: 'private content', raw: {} });
      await manager.flushPreparedEntries([entry]);
      expect(flusher.batchCalls).toHaveLength(0);
      expect(entry['user.id']).toBe('');
      expect(entry['gen_ai.session.id']).toBe('native-session');
    });

    it('honors sticky exclusions for blocked prompts without cwd using native session/agent keys', async () => {
      const policy = new WorkspacePolicy(['/private-project']);
      manager.setWorkspacePolicy(policy);
      const blocked = buildTestEntry({ 'gen_ai.agent.type': 'qoder-cli', 'gen_ai.session.id': 'native-session',
        'workspace.path': '/private-project/app' });
      expect(policy.allows(blocked)).toBe(false);
      const entry = buildBlockedQoderPromptEntry({ agent: 'qodercli', event: 'UserPromptSubmit',
        sessionId: 'native-session', raw: {} });
      entry[INVOCATION_SESSION_ID_FIELD] = 'public-session';
      await manager.flushPreparedEntries([entry]);
      expect(flusher.batchCalls).toHaveLength(0);
      expect(entry['gen_ai.session.id']).toBe('native-session');
    });

    it('does not send late prepared output after its sink aborts during git enrichment', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const enrich = vi.spyOn(gitEnrichment, 'enrichCanonicalEntriesWithGit').mockImplementationOnce(() => gate);
      const abort = new AbortController();
      const entry = buildBlockedQoderPromptEntry({ agent: 'qoder', event: 'UserPromptSubmit', sessionId: 's', raw: {} });
      try {
        const pending = manager.flushPreparedEntries([entry], abort.signal);
        expect(enrich).toHaveBeenCalledOnce();
        abort.abort();
        release();
        await expect(pending).rejects.toThrow();
        expect(flusher.batchCalls).toHaveLength(0);
      } finally { enrich.mockRestore(); }
    });

    it('applies user id, content policy, and mask before the shared flusher', async () => {
      manager.setConfiguredUserId('configured-user');
      manager.setMaskConfig({ mode: 'all', types: [] });
      const apiKey = 'sk-1234567890abcdefghijklmnop';
      const entry = buildBlockedQoderPromptEntry({
        agent: 'qoder',
        event: 'UserPromptSubmit',
        prompt: `token ${apiKey}`,
        sessionId: 's1',
        cwd: '/tmp/not-a-repo-for-pilot-blocked-prompt',
        raw: {},
      }, Date.now(), {
        action: 'block',
        reason: `hit ${apiKey}`,
        ruleId: 'flow-probe',
        ruleVersion: '3',
        severity: 'CRITICAL',
        title: `label ${apiKey}`,
        message: `不要粘贴 ${apiKey}`,
        evaluatedRules: ['flow-probe'],
      });

      await manager.flushPreparedEntries([entry]);

      expect(flusher.batchCalls).toHaveLength(1);
      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['user.id']).toBe('configured-user');
      expect(dispatched['gen_ai.input.messages']).toEqual([
        { role: 'user', parts: [{ type: 'text', content: 'token [APIKEY_MASKED]{sk-1*********************mnop}' }] },
      ]);
      expect(dispatched['gen_ai.guardrail.action']).toBe('block');
      expect(dispatched['gen_ai.guardrail.rule_id']).toBe('flow-probe');
      expect(dispatched['gen_ai.guardrail.rule_version']).toBe('3');
      expect(dispatched).not.toHaveProperty('gen_ai.guardrail.reason');
      expect(dispatched).not.toHaveProperty('gen_ai.guardrail.severity');
      expect(dispatched).not.toHaveProperty('gen_ai.guardrail.title');
      expect(dispatched).not.toHaveProperty('gen_ai.guardrail.message');
      expect(dispatched.trace_id).toBeUndefined();
      expect(dispatched['gen_ai.turn.start']).toBeUndefined();
    });

    it('drops message content when the qoder capture policy is off', async () => {
      manager.setAgentsConfig({
        [ClientType.Qoder]: { captureMessageContent: false },
      });
      const entry = buildBlockedQoderPromptEntry({
        agent: 'qodercli',
        event: 'UserPromptSubmit',
        prompt: 'sk-1234567890abcdefghijklmnop',
        raw: {},
      });

      await manager.flushPreparedEntries([entry]);

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched).not.toHaveProperty('gen_ai.input.messages');
      expect(dispatched).not.toHaveProperty('gen_ai.input.messages_delta');
      expect(JSON.stringify(dispatched)).not.toContain('sk-1234567890abcdefghijklmnop');
    });
  });

  describe('collector mask', () => {
    it('masks whitelisted content fields before dispatching to the flusher', async () => {
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);
      manager.setMaskConfig({ mode: 'all', types: [] });

      const accessKey = 'AKIAIOSFODNN7EXAMPLE';
      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
        'gen_ai.input.messages': [{ role: 'user', content: `use ${accessKey}` }],
        'workspace.current_root': `/tmp/${accessKey}`,
      });

      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched['gen_ai.input.messages']).toEqual([
        { role: 'user', content: 'use [ACCESSKEY_MASKED]{AKIA************MPLE}' },
      ]);
      expect(dispatched['workspace.current_root']).toBe(`/tmp/${accessKey}`);
    });

    it('applies content policy before mask when message content capture is disabled', async () => {
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);
      manager.setAgentsConfig({
        [ClientType.Cursor]: { captureMessageContent: false },
      });
      manager.setMaskConfig({ mode: 'all', types: [] });

      const apiKey = 'sk-1234567890abcdefghijklmnop';
      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
      });
      entry['input.messages'] = [{ role: 'user', content: apiKey }];

      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      const dispatched = flusher.batchCalls[0][0];
      expect(dispatched).not.toHaveProperty('input.messages');
      expect(JSON.stringify(dispatched)).not.toContain('[APIKEY_MASKED]');
      expect(JSON.stringify(dispatched)).not.toContain(apiKey);
    });

    it('dispatches masked entries consistently to all child flushers', async () => {
      const jsonl = new MockFlusher('jsonl');
      const sls = new MockFlusher('sls');
      const http = new MockFlusher('http');
      const multi = new MultiFlusher([jsonl, sls, http]);
      manager.setFlusher(multi);
      manager.setMaskConfig({ mode: 'all', types: [] });
      const input = new StubInput('cursor-hook');
      manager.registerInput(input as any);

      const apiKey = 'sk-1234567890abcdefghijklmnop';
      const phone = '13800138000';
      const entry = buildTestEntry({
        agentType: ClientType.Cursor,
        'gen_ai.output.messages': [
          { role: 'assistant', content: `apiKey=${apiKey} phone=${phone}` },
        ],
      });

      input.emit('entries', [entry]);
      await new Promise(r => setTimeout(r, 50));

      for (const child of [jsonl, sls, http]) {
        expect(child.batchCalls).toHaveLength(1);
        expect(JSON.stringify(child.batchCalls[0][0])).toContain('[APIKEY_MASKED]');
        expect(JSON.stringify(child.batchCalls[0][0])).toContain('[PHONE_MASKED]');
        expect(JSON.stringify(child.batchCalls[0][0])).not.toContain(apiKey);
        expect(JSON.stringify(child.batchCalls[0][0])).not.toContain(phone);
      }
    });
  });

  describe('agent.input compatibility dual-write', () => {
    it('dual-writes masked input other after shared enrichment', async () => {
      const input = new StubInput('dual-write-mask');
      manager.registerInput(input as any);
      manager.setMaskConfig({ mode: 'all', types: [] });

      const accessKey = 'AKIAIOSFODNN7EXAMPLE';
      const source = buildTestEntry({
        'event.id': 'input-other',
        'gen_ai.turn.id': 'turn-dual-write',
        'gen_ai.input.messages_delta': [
          { role: 'user', content: `use ${accessKey}` },
        ],
      });

      input.emit('entries', [source]);
      await manager.stopAll();

      expect(flusher.batchCalls).toHaveLength(1);
      const [other, agentInput] = flusher.batchCalls[0];
      expect(flusher.batchCalls[0]).toHaveLength(2);
      expect(other['event.name']).toBe('other');
      expect(other['event.id']).toBe('input-other');
      expect(agentInput['event.name']).toBe('agent.input');
      expect(agentInput['event.id']).toBe(deriveAgentInputEventId('input-other'));
      expect(other['gen_ai.turn.start']).toBe(true);
      expect(agentInput['gen_ai.turn.start']).toBeUndefined();
      expect(agentInput['gen_ai.turn.end']).toBeUndefined();
      expect(JSON.stringify(other)).toContain('[ACCESSKEY_MASKED]');
      expect(JSON.stringify(agentInput)).toContain('[ACCESSKEY_MASKED]');
      expect(JSON.stringify(other)).not.toContain(accessKey);
      expect(JSON.stringify(agentInput)).not.toContain(accessKey);

      const stripDerivedFields = (entry: AgentActivityEntry) => {
        const comparable = { ...entry };
        delete comparable['event.id'];
        delete comparable['event.name'];
        delete comparable['gen_ai.turn.start'];
        delete comparable['gen_ai.turn.end'];
        return comparable;
      };
      expect(stripDerivedFields(agentInput)).toEqual(stripDerivedFields(other));
      expect(source['event.name']).toBe('other');
      expect(source['event.id']).toBe('input-other');
    });

    it('does not generate agent.input after content policy removes input fields', async () => {
      const input = new StubInput('dual-write-content-policy');
      manager.registerInput(input as any);
      manager.setAgentsConfig({
        [ClientType.Cursor]: { captureMessageContent: false },
      });
      const source = buildTestEntry({
        agentType: ClientType.Cursor,
        'event.id': 'content-policy-input',
        'gen_ai.input.messages_delta': [{ role: 'user', content: 'secret prompt' }],
      });

      input.emit('entries', [source]);
      await manager.stopAll();

      expect(flusher.batchCalls).toHaveLength(1);
      expect(flusher.batchCalls[0]).toHaveLength(1);
      expect(flusher.batchCalls[0][0]['event.name']).toBe('other');
      expect(flusher.batchCalls[0][0]).not.toHaveProperty('gen_ai.input.messages_delta');
    });

    it('does not copy a non-input other event', async () => {
      const input = new StubInput('non-input-other');
      manager.registerInput(input as any);
      const source = buildTestEntry({ 'event.id': 'metadata-other' });

      input.emit('entries', [source]);
      await manager.stopAll();

      expect(flusher.batchCalls).toHaveLength(1);
      expect(flusher.batchCalls[0]).toHaveLength(1);
      expect(flusher.batchCalls[0][0]['event.id']).toBe('metadata-other');
    });

    it('dispatches the same expanded pair to every child flusher', async () => {
      const jsonl = new MockFlusher('jsonl');
      const sls = new MockFlusher('sls');
      const http = new MockFlusher('http');
      manager.setFlusher(new MultiFlusher([jsonl, sls, http]));
      const input = new StubInput('dual-write-multi');
      manager.registerInput(input as any);
      const source = buildTestEntry({
        'event.id': 'multi-input',
        'gen_ai.input.messages': [{ role: 'user', content: 'hello' }],
      });

      input.emit('entries', [source]);
      await manager.stopAll();

      const expectedIds = ['multi-input', deriveAgentInputEventId('multi-input')];
      for (const child of [jsonl, sls, http]) {
        expect(child.batchCalls).toHaveLength(1);
        expect(child.batchCalls[0].map(entry => entry['event.id'])).toEqual(expectedIds);
      }
    });

    it('counts ingress before expansion and successful egress after expansion', async () => {
      const input = new StubInput('dual-write-metrics');
      manager.registerInput(input as any);
      const source = buildTestEntry({
        'event.id': 'metrics-input',
        'gen_ai.input.messages_delta': [{ role: 'user', content: 'hello' }],
      });
      let flushed: { count: number; bytes: number } | undefined;
      manager.on('flushed', payload => {
        flushed = payload as { count: number; bytes: number };
      });

      input.emit('entries', [source]);
      await manager.stopAll();

      const counter = manager.getInputCounters().get(input.id)!;
      const dispatched = flusher.batchCalls[0];
      const expectedBytes = dispatched.reduce(
        (total, entry) => total + Buffer.byteLength(JSON.stringify(entry)),
        0,
      );
      expect(counter.inEvents).toBe(1);
      expect(counter.outEvents).toBe(2);
      expect(counter.outFailed).toBe(0);
      expect(flushed).toEqual({ count: 2, bytes: expectedBytes });
    });

    it('counts the full expanded batch when dispatch fails', async () => {
      const input = new StubInput('dual-write-failure');
      manager.registerInput(input as any);
      flusher.shouldFail = true;
      const source = buildTestEntry({
        'event.id': 'failed-input',
        'gen_ai.input.messages_delta': [{ role: 'user', content: 'hello' }],
      });

      input.emit('entries', [source]);
      await manager.stopAll();

      const counter = manager.getInputCounters().get(input.id)!;
      expect(counter.inEvents).toBe(1);
      expect(counter.outEvents).toBe(0);
      expect(counter.outFailed).toBe(2);
    });
  });

  describe('counter identity', () => {
    it('records the collection method and the owning agent separately', () => {
      // Reporting rolls ingress up by agent, so the counter has to carry the agent
      // the input collects for. Without it the only label left is the collection
      // method, and every unmapped input of one method collapses into one row.
      manager.registerInput(new StubInput('qoder-ide') as any);

      const counter = manager.getInputCounters().get('qoder-ide')!;
      expect(counter.type).toBe(CollectionMethod.IdeSnapshotPolling);
      expect(counter.agentType).toBe(ClientType.Qoder);
    });
  });

  describe('registerInput deduplication (T032)', () => {
    it('ignores duplicate registration for same id', () => {
      const input1 = new StubInput('dup-id');
      const input2 = new StubInput('dup-id');
      manager.registerInput(input1 as any);
      manager.registerInput(input2 as any);

      expect(manager.getInput('dup-id')).toBe(input1);
    });
  });

  describe('startInput / stopInput (T033)', () => {
    it('proxies start to the registered input', async () => {
      const input = new StubInput('s1');
      manager.registerInput(input as any);
      await manager.startInput('s1');
      expect(input.startCalls).toBe(1);
    });

    it('proxies stop to the registered input', async () => {
      const input = new StubInput('s1');
      manager.registerInput(input as any);
      await input.start();
      await manager.stopInput('s1');
      expect(input.stopCalls).toBe(1);
    });

    it('startInput is a no-op for unknown id', async () => {
      await expect(manager.startInput('unknown')).resolves.toBeUndefined();
    });

    it('stopInput is a no-op for unknown id', async () => {
      await expect(manager.stopInput('unknown')).resolves.toBeUndefined();
    });
  });

  describe('stopAll', () => {
    it('stops all running inputs', async () => {
      const i1 = new StubInput('i1');
      const i2 = new StubInput('i2');
      manager.registerInput(i1 as any);
      manager.registerInput(i2 as any);
      await i1.start();
      await i2.start();

      await manager.stopAll();
      expect(i1.stopCalls).toBe(1);
      expect(i2.stopCalls).toBe(1);
    });

    it('waits for queued entries before completing shutdown', async () => {
      const input = new StubInput('queued-input');
      let releaseBatch!: () => void;
      let batchStarted!: () => void;
      const started = new Promise<void>(resolve => {
        batchStarted = resolve;
      });
      const blocked = new Promise<void>(resolve => {
        releaseBatch = resolve;
      });
      flusher.sendBatch = vi.fn(async () => {
        batchStarted();
        await blocked;
      });
      manager.registerInput(input as any);
      await input.start();
      input.emit('entries', [buildTestEntry({ 'event.id': 'queued' })]);
      await started;

      let stopped = false;
      const stopping = manager.stopAll().then(() => {
        stopped = true;
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(stopped).toBe(false);

      releaseBatch();
      await stopping;
      expect(stopped).toBe(true);
      expect(flusher.sendBatch).toHaveBeenCalledTimes(1);
    });

    it('shuts down multimodal processor after draining queues', async () => {
      const shutdown = vi.fn(async () => undefined);
      manager.setMultimodalProcessor({ shutdown } as any);
      await manager.stopAll();
      expect(shutdown).toHaveBeenCalledTimes(1);
    });

    it('continues stopAll when multimodal processor shutdown fails', async () => {
      const shutdown = vi.fn(async () => {
        throw new Error('shutdown boom');
      });
      manager.setMultimodalProcessor({ shutdown } as any);
      await expect(manager.stopAll()).resolves.toBeUndefined();
      expect(shutdown).toHaveBeenCalledTimes(1);
    });

    it('rejects replacing an active multimodal processor with a different instance', async () => {
      const first = { shutdown: vi.fn(async () => undefined) };
      const second = { shutdown: vi.fn(async () => undefined) };
      manager.setMultimodalProcessor(first as any);
      manager.setMultimodalProcessor(second as any);
      await manager.stopAll();
      expect(first.shutdown).toHaveBeenCalledTimes(1);
      expect(second.shutdown).not.toHaveBeenCalled();
    });

    it('allows reinstalling multimodal processor after stopAll clears it', async () => {
      const first = { shutdown: vi.fn(async () => undefined) };
      const second = { shutdown: vi.fn(async () => undefined) };
      manager.setMultimodalProcessor(first as any);
      await manager.stopAll();
      manager.setMultimodalProcessor(second as any);
      await manager.stopAll();
      expect(first.shutdown).toHaveBeenCalledTimes(1);
      expect(second.shutdown).toHaveBeenCalledTimes(1);
    });
  });


  describe('interceptor result linking', () => {
    it('joins tool.call and tool.result before invocation identity rewrite', async () => {
      const store = new ToolVerdictStore('/tmp/unused-tool-verdicts.json');
      store.put({ sessionId: 'native-session', toolUseId: 'call-1', phase: 'PreToolUse' }, 'allow');
      store.put({ sessionId: 'native-session', toolUseId: 'call-1', phase: 'PostToolUse' }, 'block');
      manager.setInterceptResultLinker(new InterceptResultLinker(store, true));
      manager.setConfiguredUserId('installer-user');
      const input = new StubInput('qoder-tools');
      manager.registerInput(input as any);

      input.emit('entries', [
        buildTestEntry({
          'event.name': 'tool.call',
          'event.id': 'call',
          'gen_ai.session.id': 'native-session',
          'gen_ai.tool.call.id': 'call-1',
        }),
        buildTestEntry({
          'event.name': 'tool.result',
          'event.id': 'result',
          'gen_ai.session.id': 'native-session',
          'gen_ai.tool.call.id': 'call-1',
        }),
        buildTestEntry({
          'event.name': 'tool.call',
          'event.id': 'missing',
          'gen_ai.session.id': 'native-session',
        }),
      ]);
      await manager.stopAll();

      const dispatched = flusher.batchCalls[0];
      expect(dispatched[0]['gen_ai.guardrail.action']).toBe('allow');
      expect(dispatched[0]['gen_ai.guardrail.triggered']).toBe(true);
      expect(dispatched[1]['gen_ai.guardrail.action']).toBe('block');
      expect(dispatched[2]['gen_ai.guardrail.action']).toBeUndefined();
      expect(dispatched[2]['gen_ai.guardrail.triggered']).toBeUndefined();
    });
  });

  describe('no flusher warning', () => {
    it('drops entries when no flusher is set', async () => {
      const mgr = new InputManager();
      const input = new StubInput('orphan');
      mgr.registerInput(input as any);

      input.emit('entries', [buildTestEntry()]);
      await new Promise(r => setTimeout(r, 50));
      // No crash, entries silently dropped
    });
  });
});
