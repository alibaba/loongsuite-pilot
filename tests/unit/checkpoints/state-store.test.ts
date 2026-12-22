import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { writeJsonFile } from '../../../src/utils/fs-utils.js';

vi.mock('../../../src/utils/fs-utils.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/utils/fs-utils.js')>();
  return {
    ...actual,
    writeJsonFile: vi.fn(actual.writeJsonFile),
  };
});

describe('StateStore', () => {
  let tmpDir: string;
  let filePath: string;
  let store: StateStore;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../../src/utils/fs-utils.js')>(
      '../../../src/utils/fs-utils.js',
    );
    vi.mocked(writeJsonFile).mockReset().mockImplementation(actual.writeJsonFile);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ss-test-'));
    filePath = path.join(tmpDir, 'state.json');
    store = new StateStore(filePath);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.each([false, true])('commits dependent cursors with shared facts on ACK (incremental=%s)', async incremental => {
    const state = new StateStore(filePath, { incremental });
    const root = 'codex-transcript';
    const a = root + ':a', b = root + ':b', other = root + ':other';
    let ack!: () => void;
    state.holdSaveUntil(new Promise<void>(resolve => { ack = resolve; }), { root, file: a });
    for (const file of [a, b]) {
      state.update(root, { extra: { lastWriter: file } });
      state.linkSharedChange(root, file);
      state.setOffset(file, 50);
    }
    state.setOffset(other, 70);
    const reload = async () => {
      await state.save();
      const disk = new StateStore(filePath, { incremental });
      await disk.load();
      return [disk.get(root).extra?.lastWriter, disk.getOffset(a), disk.getOffset(b), disk.getOffset(other)];
    };
    expect(await reload()).toEqual([undefined, 0, 0, 70]);
    expect(state.isOutputBlocked(a)).toBe(true);
    expect(state.isOutputBlocked(b)).toBe(false);
    expect(state.isPersisted(b)).toBe(false);
    ack();
    await Promise.resolve();
    expect(await reload()).toEqual([b, 50, 50, 70]);

    // An ordinary later wait on A no longer owns the shared revision.
    state.holdSaveUntil(new Promise<void>(() => {}), { root, file: a });
    state.setOffset(a, 80);
    state.update(root, { extra: { lastWriter: 'new' } });
    state.linkSharedChange(root, b);
    state.setOffset(b, 100);
    expect(await reload()).toEqual(['new', 50, 100, 70]);
  });

  it('isolates an output hold and failure to its input family while saving other inputs', async () => {
    store.setOffset('codex:file', 1);
    store.setOffset('other', 1);
    await store.save();
    let reject!: (error: Error) => void;
    const output = new Promise<void>((_, fail) => { reject = fail; });
    store.holdSaveUntil(output, 'codex');
    store.setOffset('codex:file', 2);
    store.setOffset('codex:new-file', 3);
    store.setOffset('other', 4);
    await store.save();
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({
      'codex:file': { lastOffset: 1 }, other: { lastOffset: 4 },
    });
    expect(store.isPersisted('codex:file')).toBe(false);
    expect(store.isOutputBlocked('codex:file')).toBe(true);
    expect(store.isPersisted('other')).toBe(true);
    reject(new Error('durability failure'));
    await output.catch(() => undefined);
    store.setOffset('other', 5);
    await store.save();
    expect(store.hasSaveFailure('codex')).toBe(true);
    expect(store.isOutputBlocked('codex:file')).toBe(true);
    expect(store.hasSaveFailure('other')).toBe(false);
    expect(store.saveFailed).toBe(false);
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({
      'codex:file': { lastOffset: 1 }, other: { lastOffset: 5 },
    });
  });

  it('publishes previously held changes after ACK even when another input already saved', async () => {
    store.setOffset('codex:file', 1);
    await store.save();
    let accept!: () => void;
    const output = new Promise<void>(resolve => { accept = resolve; });
    store.holdSaveUntil(output, 'codex');
    store.setOffset('codex:file', 2);
    await store.save();
    accept(); await output;
    expect(store.isPersisted('codex:file')).toBe(false);
    await store.save();
    expect(store.isPersisted('codex:file')).toBe(true);
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))['codex:file'].lastOffset).toBe(2);
  });

  describe('load/save lifecycle', () => {
    it('should start with empty state', async () => {
      await store.load();
      expect(store.get('unknown')).toEqual({});
    });

    it('should persist state across save/load', async () => {
      await store.load();
      store.set('input-a', { lastOffset: 100, lastRowId: 5 });
      await store.save();

      const store2 = new StateStore(filePath);
      await store2.load();
      expect(store2.get('input-a')).toEqual({ lastOffset: 100, lastRowId: 5 });
    });

    it('should handle missing file gracefully', async () => {
      const missingPath = path.join(tmpDir, 'nonexistent.json');
      const s = new StateStore(missingPath);
      await s.load();
      expect(s.get('any')).toEqual({});
    });

    it('should handle corrupt JSON gracefully', async () => {
      await fs.writeFile(filePath, 'not json!!', 'utf-8');
      await store.load();
      expect(store.get('any')).toEqual({});
    });
  });

  describe('get/set/update', () => {
    beforeEach(async () => {
      await store.load();
    });

    it('should get empty state for unknown id', () => {
      expect(store.get('nonexistent')).toEqual({});
    });

    it('should set and retrieve state', () => {
      store.set('x', { lastOffset: 42 });
      expect(store.get('x').lastOffset).toBe(42);
    });

    it('should update partial state without losing existing fields', () => {
      store.set('x', { lastOffset: 10, lastRowId: 20 });
      store.update('x', { lastOffset: 30 });
      const state = store.get('x');
      expect(state.lastOffset).toBe(30);
      expect(state.lastRowId).toBe(20);
    });

    it('should set state immutably (no reference leaks)', () => {
      const original = { lastOffset: 10, extra: { foo: 'bar' } };
      store.set('x', original);
      original.lastOffset = 999;
      expect(store.get('x').lastOffset).toBe(10);
    });
  });

  describe('getOffset/setOffset', () => {
    beforeEach(async () => {
      await store.load();
    });

    it('should return 0 for unknown input', () => {
      expect(store.getOffset('unknown')).toBe(0);
    });

    it('should set and get offset', () => {
      store.setOffset('input-a', 256);
      expect(store.getOffset('input-a')).toBe(256);
    });
  });

  describe('getRowId/setRowId', () => {
    beforeEach(async () => {
      await store.load();
    });

    it('should return 0 for unknown input', () => {
      expect(store.getRowId('unknown')).toBe(0);
    });

    it('should set and get rowId', () => {
      store.setRowId('input-b', 42);
      expect(store.getRowId('input-b')).toBe(42);
    });
  });

  it('reports only successfully written per-input revisions without unrelated-input interference', async () => {
    store.setOffset('qoder-trace', 1);
    expect(store.isPersisted('qoder-trace')).toBe(false);
    await store.save();
    expect(store.isPersisted('qoder-trace')).toBe(true);
    store.setOffset('other-input', 2);
    expect(store.isPersisted('qoder-trace')).toBe(true);
    expect(store.isPersisted('other-input')).toBe(false);
    vi.mocked(writeJsonFile).mockRejectedValueOnce(new Error('synthetic disk failure'));
    store.setOffset('qoder-trace', 3);
    await expect(store.save()).rejects.toThrow('synthetic disk failure');
    expect(store.isPersisted('qoder-trace')).toBe(false);
    expect(store.saveFailed).toBe(false);
    await store.save();
    expect(store.isPersisted('qoder-trace')).toBe(true);
    expect(store.isPersisted('other-input')).toBe(true);
  });

  it('distinguishes a durable native cursor from unrelated metadata and pending writes', async () => {
    const native = { source: { offset: 10 } };
    store.set('qoder-trace', { extra: { qoderTranscripts: native, other: 1 } });
    await store.save();
    store.update('qoder-trace', { extra: { other: 2 } });
    expect(store.isPersisted('qoder-trace')).toBe(false);
    expect(store.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(true);
    store.update('qoder-trace', { extra: { qoderTranscripts: { source: { offset: 20 } } } });
    expect(store.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(false);
    await store.save();
    expect(store.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(true);
    const loaded = new StateStore(filePath);
    await loaded.load();
    expect(loaded.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(true);
    loaded.delete('qoder-trace');
    expect(loaded.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(false);
    await loaded.save();
    expect(loaded.isPersisted('qoder-trace', 'qoderTranscripts')).toBe(true);
  });

  describe('revision optimization', () => {
    it('does not rewrite an identical snapshot after repeated updates and replacements', async () => {
      store.set('idle', { lastOffset: 1, extra: { cursor: { offset: 1, identity: 'source' } } });
      await store.save();
      for (let cycle = 0; cycle < 3; cycle++) {
        store.update('idle', { extra: { cursor: { identity: 'source', offset: 1 } } });
        store.setOffset('idle', 1);
        await store.save();
        expect(store.isPersisted('idle')).toBe(true);
        expect(store.isPersisted('idle', 'cursor')).toBe(true);
      }
      store.set('idle', { extra: { cursor: { offset: 1, identity: 'source' } }, lastOffset: 1 });
      await store.save();
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('does not rewrite an unchanged checkpoint after loading it', async () => {
      store.setOffset('idle', 1);
      await store.save();
      const loaded = new StateStore(filePath);
      await loaded.load();
      loaded.setOffset('idle', 1);
      await loaded.save();
      expect(loaded.isPersisted('idle')).toBe(true);
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('persists nested changes even when callers reuse a mutable object', async () => {
      const cursor = { offset: 1 };
      store.set('input', { extra: { cursor } });
      await store.save();
      cursor.offset = 2;
      store.update('input', { extra: { cursor } });
      await store.save();
      expect(JSON.parse(await fs.readFile(filePath, 'utf8')).input.extra.cursor.offset).toBe(2);
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });

    it('advances durability without writing when changes revert to the durable snapshot', async () => {
      store.setOffset('input', 1);
      await store.save();
      store.setOffset('input', 2);
      store.setOffset('input', 1);
      expect(store.isPersisted('input')).toBe(false);
      await store.save();
      expect(store.isPersisted('input')).toBe(true);
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
      store.delete('input');
      await store.save();
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({});
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });

    it('skips held snapshots but still persists their progress after output acknowledgement', async () => {
      store.setOffset('codex:file', 1);
      await store.save();
      let accept!: () => void;
      const output = new Promise<void>(resolve => { accept = resolve; });
      store.holdSaveUntil(output, 'codex');
      store.setOffset('codex:file', 2);
      await store.save();
      expect(store.isPersisted('codex:file')).toBe(false);
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
      accept();
      await output;
      await store.save();
      expect(store.isPersisted('codex:file')).toBe(true);
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))['codex:file'].lastOffset).toBe(2);
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });

    it('does not rewrite an unchanged revision queued during an active save', async () => {
      const actual = await vi.importActual<typeof import('../../../src/utils/fs-utils.js')>(
        '../../../src/utils/fs-utils.js',
      );
      let releaseWrite!: () => void;
      let startedWrite!: () => void;
      const writing = new Promise<void>(resolve => { startedWrite = resolve; });
      const release = new Promise<void>(resolve => { releaseWrite = resolve; });
      vi.mocked(writeJsonFile).mockImplementationOnce(async (...args) => {
        startedWrite();
        await release;
        await actual.writeJsonFile(...args);
      });
      store.setOffset('input', 1);
      const saving = store.save();
      await writing;
      store.setOffset('input', 1);
      releaseWrite();
      await saving;
      expect(store.isPersisted('input')).toBe(true);
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('should not write without a new revision', async () => {
      await store.load();
      await store.save();

      // File shouldn't exist since we never wrote
      const exists = await fs.stat(filePath).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    });

    it('should write when the revision changes', async () => {
      await store.load();
      store.set('x', { lastOffset: 1 });
      await store.save();

      const exists = await fs.stat(filePath).then(() => true).catch(() => false);
      expect(exists).toBe(true);
    });

    it('should not rewrite an already persisted revision', async () => {
      await store.load();
      store.set('x', { lastOffset: 1 });
      await store.save();
      // Second save should be a no-op because the revision is persisted.
      await store.save();
    });
  });

  describe('durable output holds', () => {
    it('blocks shared checkpoint saves until every output hold is accepted', async () => {
      let acceptCodex!: () => void;
      let acceptLater!: () => void;
      store.holdSaveUntil(new Promise<void>(resolve => { acceptCodex = resolve; }));
      store.setOffset('codex', 10);
      store.setOffset('other-input', 20);
      const saving = store.save();
      await Promise.resolve();
      expect(writeJsonFile).not.toHaveBeenCalled();
      store.holdSaveUntil(new Promise<void>(resolve => { acceptLater = resolve; }));
      store.setOffset('codex', 30);
      acceptCodex();
      await Promise.resolve();
      await Promise.resolve();
      expect(writeJsonFile).not.toHaveBeenCalled();
      acceptLater();
      await saving;
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({
        codex: { lastOffset: 30 }, 'other-input': { lastOffset: 20 },
      });
      await store.save();
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('latches a rejected hold so subsequent shared saves keep the last durable cursor', async () => {
      store.setOffset('codex', 1);
      await store.save();
      const failure = Object.assign(new Error('journal unavailable'), { name: 'CodexTurnJournalError' });
      store.holdSaveUntil(Promise.reject(failure));
      store.setOffset('codex', 2);
      store.setOffset('other-input', 3);
      await expect(store.save()).rejects.toBe(failure);
      await expect(store.save()).rejects.toBe(failure);
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({ codex: { lastOffset: 1 } });
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
    });

    it('releases settled holds during sustained output failure without unfreezing saves', async () => {
      store.setOffset('codex', 1);
      await store.save();
      const firstFailure = new Error('first journal failure');
      for (let attempt = 0; attempt < 100; attempt++) {
        store.holdSaveUntil(Promise.reject(attempt === 0 ? firstFailure : new Error('still unavailable')));
        store.setOffset('codex', attempt + 2);
        await expect(store.save()).rejects.toBe(firstFailure);
      }
      expect((store as unknown as { saveHolds: Set<Promise<void>> }).saveHolds.size).toBe(0);
      store.holdSaveUntil(Promise.resolve());
      await Promise.resolve();
      await expect(store.save()).rejects.toBe(firstFailure);
      expect(writeJsonFile).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({ codex: { lastOffset: 1 } });

      const restarted = new StateStore(filePath);
      await restarted.load();
      restarted.holdSaveUntil(Promise.resolve());
      restarted.setOffset('codex', 2);
      await restarted.save();
      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({ codex: { lastOffset: 2 } });
    });

    it('rejects a no-op save after a settled failed hold even without a new revision', async () => {
      const failure = new Error('journal failure without state mutation');
      store.holdSaveUntil(Promise.reject(failure));
      await Promise.resolve();
      await expect(store.save()).rejects.toBe(failure);
      expect(writeJsonFile).not.toHaveBeenCalled();
    });

    it('honors a new hold before the next revision of an active write', async () => {
      const actual = await vi.importActual<typeof import('../../../src/utils/fs-utils.js')>('../../../src/utils/fs-utils.js');
      let releaseWrite!: () => void;
      let startedWrite!: () => void;
      const writing = new Promise<void>(resolve => { startedWrite = resolve; });
      const release = new Promise<void>(resolve => { releaseWrite = resolve; });
      vi.mocked(writeJsonFile).mockImplementationOnce(async (...args) => {
        startedWrite();
        await release;
        await actual.writeJsonFile(...args);
      });
      store.setOffset('codex', 1);
      const saving = store.save();
      await writing;
      let accept!: () => void;
      store.holdSaveUntil(new Promise<void>(resolve => { accept = resolve; }));
      store.setOffset('codex', 2);
      releaseWrite();
      await vi.waitFor(() => expect(writeJsonFile).toHaveBeenCalledTimes(1));
      expect((vi.mocked(writeJsonFile).mock.calls[0]![1] as any).codex.lastOffset).toBe(1);
      accept();
      await saving;
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await fs.readFile(filePath, 'utf8')).codex.lastOffset).toBe(2);
    });
  });

  describe('concurrent saves', () => {
    it('persists a real update immediately after a no-op save', async () => {
      store.setOffset('input', 1);
      await store.save();

      store.setOffset('input', 1);
      const unchanged = store.save();
      store.setOffset('input', 2);
      const changed = store.save();
      await Promise.all([unchanged, changed]);

      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({ input: { lastOffset: 2 } });
      expect(store.isPersisted('input')).toBe(true);
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });

    it('persists a new save when an output hold releases an unchanged checkpoint', async () => {
      store.setOffset('input', 1);
      await store.save();

      let acceptOutput!: () => void;
      const output = new Promise<void>(resolve => { acceptOutput = resolve; });
      store.holdSaveUntil(output);
      store.setOffset('input', 1);
      const held = store.save();
      await Promise.resolve();
      const changed = output.then(async () => {
        await Promise.resolve();
        store.setOffset('input', 2);
        return store.save();
      });
      acceptOutput();
      await Promise.all([held, changed]);

      expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual({ input: { lastOffset: 2 } });
      expect(store.isPersisted('input')).toBe(true);
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });

    it('serializes saves and persists mutations made during an active write', async () => {
      await store.load();
      store.set('input-a', { lastOffset: 1 });

      let releaseFirstWrite!: () => void;
      const firstWriteReleased = new Promise<void>(resolve => {
        releaseFirstWrite = resolve;
      });
      let notifyFirstWriteStarted!: () => void;
      const firstWriteStarted = new Promise<void>(resolve => {
        notifyFirstWriteStarted = resolve;
      });
      const actual = await vi.importActual<typeof import('../../../src/utils/fs-utils.js')>(
        '../../../src/utils/fs-utils.js',
      );
      let activeWrites = 0;
      let maxActiveWrites = 0;
      let writeCount = 0;
      vi.mocked(writeJsonFile).mockImplementation(async (...args) => {
        activeWrites++;
        maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
        writeCount++;
        try {
          if (writeCount === 1) {
            notifyFirstWriteStarted();
            await firstWriteReleased;
          }
          await actual.writeJsonFile(...args);
        } finally {
          activeWrites--;
        }
      });

      const firstSave = store.save();
      await firstWriteStarted;
      store.update('input-a', { lastOffset: 2 });
      store.set('input-b', { lastRowId: 3 });
      const concurrentSave = store.save();
      releaseFirstWrite();
      await Promise.all([firstSave, concurrentSave]);

      expect(writeCount).toBe(2);
      expect(maxActiveWrites).toBe(1);
      const persisted = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
      expect(persisted).toEqual({
        'input-a': { lastOffset: 2 },
        'input-b': { lastRowId: 3 },
      });
    });

    it('retains an unpersisted revision after a failed write', async () => {
      await store.load();
      store.set('input-a', { lastOffset: 10 });

      const actual = await vi.importActual<typeof import('../../../src/utils/fs-utils.js')>(
        '../../../src/utils/fs-utils.js',
      );
      vi.mocked(writeJsonFile)
        .mockRejectedValueOnce(new Error('synthetic write failure'))
        .mockImplementation(actual.writeJsonFile);

      await expect(store.save()).rejects.toThrow('synthetic write failure');
      await store.save();

      const persisted = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
      expect(persisted).toEqual({ 'input-a': { lastOffset: 10 } });
      expect(writeJsonFile).toHaveBeenCalledTimes(2);
    });
  });
});
