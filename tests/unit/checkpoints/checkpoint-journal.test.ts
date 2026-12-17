import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { changes, replay } from '../../../src/checkpoints/checkpoint-delta.js';
import { migrateAntigravityHistory, unpackHistory } from '../../../src/inputs/antigravity/checkpoint-history.js';

let root: string;
let file: string;
let journal: string;
const cold = 'x'.repeat(256 * 1024);
const codex = 'codex-transcript:/projects/a.b/session.jsonl';
const read = () => fs.readFile(file, 'utf8').then(JSON.parse);

async function open() {
  const store = new StateStore(file, { incremental: true });
  await store.load();
  return store;
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'checkpoint-'));
  file = join(root, 'input-state.json');
  journal = file + '.changes';
  const legacy = new StateStore(file);
  legacy.set('cold', { extra: { data: cold } });
  legacy.setOffset(codex, 1);
  await legacy.save();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('shared incremental checkpoint', () => {
  it('copies only revised input snapshots and keeps mutable cursors isolated until updated', async () => {
    const store = await open();
    const cursor = { offset: 1 };
    store.set('antigravity', { extra: { cursor } });
    await store.save();
    cursor.offset = 2;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    store.setOffset(codex, 2);
    await store.save();
    expect(clone.mock.calls.map(([state]) => state)).toEqual([{ lastOffset: 2 }]);
    expect(store.getPersistedState('antigravity')?.extra?.cursor).toEqual({ offset: 1 });
    store.update('antigravity', { extra: { cursor } });
    await store.save();
    const recovered = await open();
    expect(recovered.get('antigravity').extra?.cursor).toEqual({ offset: 2 });
    expect(recovered.get('cold').extra?.data).toBe(cold);
    expect(recovered.getOffset(codex)).toBe(2);
  });

  it('publishes a held deletion only after ACK even across unrelated saves', async () => {
    const store = await open();
    store.update(codex, { extra: { cursor: 1 } });
    await store.save();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    store.holdSaveUntil(held, 'codex-transcript');
    store.delete(codex);
    store.setOffset('other', 2);
    await store.save();
    expect((await open()).getOffset(codex)).toBe(1);
    release();
    await held;
    expect(store.isPersisted(codex, 'cursor')).toBe(false);
    await store.save();
    expect(store.isPersisted(codex, 'cursor')).toBe(true);
    const recovered = await open();
    expect(recovered.keys()).not.toContain(codex);
    expect(recovered.getOffset('other')).toBe(2);
  });

  it('omits absent JSON fields from repeated audit edits but deletes previously defined fields', () => {
    const before = { session: { retryAtMs: undefined, transcriptAudit: undefined, dbAudit: { atMs: 1 }, stale: null } };
    const after = { session: { retryAtMs: undefined, dbAudit: { atMs: 2 }, stale: undefined } };
    const edits = changes(before, after)!;
    expect(edits).toEqual([
      ['delete', ['session', 'stale']],
      ['set', ['session', 'dbAudit', 'atMs'], 2],
    ]);
    const saved = JSON.parse(JSON.stringify(before));
    replay(saved, edits);
    expect(saved).toStrictEqual(JSON.parse(JSON.stringify(after)));
  });

  it('keeps a legacy snapshot, appends only changed fields, and exports a legacy-readable file', async () => {
    const before = await fs.readFile(file);
    const store = await open();
    const messages: string[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push('m'.repeat(4096));
      store.update(codex, { lastOffset: i + 2, extra: { activeTurn: { messages } } });
      await store.save();
    }
    expect(await fs.readFile(file)).toEqual(before);
    const bytes = (await fs.stat(journal)).size;
    expect(bytes).toBeLessThan(200 * 1024);
    store.setOffset(codex, 41);
    await store.save();
    expect((await fs.stat(journal)).size).toBe(bytes);
    const next = await open();
    expect(next.get(codex)).toEqual(store.get(codex));
    expect(next.get('cold').extra?.data).toBe(cold);
    await next.compact();
    await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    const legacy = new StateStore(file);
    await legacy.load();
    expect(legacy.get(codex)).toEqual(next.get(codex));
    legacy.setOffset(codex, 52);
    await legacy.save();
    expect((await open()).getOffset(codex)).toBe(52);
  });

  it('restores deletions, nulls, unset fields, array truncation and new inputs in one commit', async () => {
    const s = await open();
    s.set('qoder', { extra: { path: 'old', cursor: [1, 2, 3], optional: true } });
    await s.save();
    s.update('qoder', { extra: { path: null, cursor: [1, 4], optional: undefined } });
    s.delete(codex);
    s.setOffset('new', 13);
    await s.save();
    const recovered = await open();
    expect(recovered.get('qoder')).toStrictEqual({ extra: { path: null, cursor: [1, 4] } });
    expect(recovered.keys()).not.toContain(codex);
    expect(recovered.getOffset('new')).toBe(13);
  });

  it('preserves scoped ACK boundaries across restart, failure and rollback export', async () => {
    const s = await open();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    s.holdSaveUntil(held, 'codex-transcript');
    s.setOffset(codex, 12);
    s.setOffset('qoder', 88);
    await s.save();
    await s.compact();
    expect((await read())[codex].lastOffset).toBe(1);
    expect((await open()).getOffset('qoder')).toBe(88);
    release();
    await held;
    await s.save();
    expect((await open()).getOffset(codex)).toBe(12);
    const failed = Promise.reject(new Error('output rejected'));
    s.holdSaveUntil(failed, 'codex-transcript');
    await failed.catch(() => {});
    s.setOffset(codex, 13);
    s.setOffset('qoder', 89);
    await s.save();
    await s.compact();
    expect((await read())[codex].lastOffset).toBe(12);
    expect((await read()).qoder.lastOffset).toBe(89);
  });

  it('recovers a torn last record and accepts later commits', async () => {
    const s = await open();
    s.setOffset(codex, 2); await s.save();
    s.setOffset(codex, 3); await s.save();
    await fs.truncate(journal, (await fs.stat(journal)).size - 8);
    const next = await open();
    expect(next.getOffset(codex)).toBe(2);
    next.setOffset(codex, 4); await next.save();
    expect((await open()).getOffset(codex)).toBe(4);
  });

  it.each(['edit', 'gap', 'base', 'missing'])('fails closed on %s corruption', async kind => {
    const s = await open();
    s.setOffset(codex, 2); await s.save();
    s.setOffset(codex, 3); await s.save();
    if (kind === 'base') await fs.writeFile(file, '{}');
    if (kind === 'missing') await fs.unlink(file);
    const bytes = await fs.readFile(journal);
    if (kind === 'edit') { bytes[90] ^= 1; await fs.writeFile(journal, bytes); }
    if (kind === 'gap') await fs.writeFile(journal, bytes.subarray(bytes.indexOf(10) + 1));
    await expect(open()).rejects.toThrow(/checkpoint/i);
  });

  it('does not advance durability on a failed append and retries the same revision', async () => {
    const s = await open();
    s.setOffset(codex, 2); await s.save();
    s.setOffset(codex, 3);
    const openFile = vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(s.save()).rejects.toThrow('full');
    openFile.mockRestore();
    expect(s.isPersisted(codex)).toBe(false);
    expect(s.getPersistedState(codex)?.lastOffset).toBe(2);
    await s.save();
    expect((await open()).getOffset(codex)).toBe(3);
  });

  it.each(['before', 'after'])('recovers interruption %s replacing a sealed snapshot', async point => {
    const s = await open();
    s.setOffset(codex, 2);
    await s.save();
    const op = vi.spyOn(fs, point === 'before' ? 'rename' : 'unlink').mockRejectedValueOnce(new Error('interrupted'));
    await expect(s.compact()).rejects.toThrow('interrupted');
    op.mockRestore();
    const r = await open();
    expect(r.getOffset(codex)).toBe(2);
    r.setOffset(codex, 3); await r.save();
    expect((await open()).getOffset(codex)).toBe(3);
  });

  it('treats rename as committed and retries failed cleanup before the next append', async () => {
    const s = await open();
    s.setOffset(codex, 2);
    await s.save();
    const unlink = vi.spyOn(fs, 'unlink').mockRejectedValue(new Error('busy'));
    s.set('large', { extra: { replacement: cold.repeat(2) } });
    s.setOffset(codex, 3);
    await s.save();
    expect(s.getPersistedState(codex)?.lastOffset).toBe(3);
    expect((await read())[codex].lastOffset).toBe(3);
    await expect(s.compact()).rejects.toThrow('busy');
    s.setOffset(codex, 4);
    await expect(s.save()).rejects.toThrow('busy');
    expect(s.getPersistedState(codex)?.lastOffset).toBe(3);
    unlink.mockRestore();
    await s.save();
    expect((await open()).getOffset(codex)).toBe(4);
  });

  it('binds the journal to the original bytes after a no-op reorders keys', async () => {
    await fs.writeFile(file, '\uFEFF' + JSON.stringify(await read(), null, 4));
    const s = await open();
    const original = s.get('cold');
    s.delete('cold');
    s.set('cold', original);
    await s.save();
    s.setOffset(codex, 7);
    await s.save();
    expect((await open()).getOffset(codex)).toBe(7);
  });

  it('serializes updates arriving during an append and compacts the final revision', async () => {
    const s = await open();
    const realOpen = fs.open.bind(fs);
    const hook = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      s.setOffset(codex, 3);
      s.setOffset('qoder', 27);
      void s.save();
      return realOpen(...args);
    });
    s.setOffset(codex, 2);
    const save = s.save();
    await s.compact();
    await save;
    expect(hook).toHaveBeenCalledTimes(3); // two revisions and the seal
    expect((await read())[codex].lastOffset).toBe(3);
    expect((await read()).qoder.lastOffset).toBe(27);
  });

  it('bounds the journal by bytes even before the count limit', async () => {
    const s = await open();
    for (let i = 0; i < 12; i++) {
      s.set('active', { extra: { text: String(i).padEnd(100_000, 'x') } });
      await s.save();
    }
    expect((await read()).active.extra.text.startsWith('10')).toBe(true);
    expect((await open()).get('active')).toEqual(s.get('active'));
  });

  it('bounds replay after many small commits', async () => {
    const s = await open();
    for (let n = 2; n <= 520; n++) { s.setOffset(codex, n); await s.save(); }
    expect((await read())[codex].lastOffset).toBeGreaterThan(500);
    expect((await open()).getOffset(codex)).toBe(520);
  });

  it('migrates the recovered state before saving the next revision', async () => {
    const s = await open();
    const row = { emittedUsageKeys: Array.from({ length: 600 }, (_, i) => 'response:' + i) };
    s.set('antigravity', { extra: { antigravityCheckpoint: { schema: 1, sessions: { active: row } } } });
    await s.save();
    const r = new StateStore(file, { incremental: true });
    await r.load(migrateAntigravityHistory);
    await r.save();
    const checkpoint = (await read()).antigravity.extra.antigravityCheckpoint;
    expect(checkpoint.schema).toBe(2);
    expect(unpackHistory('active', checkpoint.sessions.active, checkpoint.historyPages)).toEqual(row);
  });

  it('keeps small stores as single JSON snapshots', async () => {
    await fs.unlink(file);
    const s = await open();
    s.setOffset('small', 1); await s.save();
    s.setOffset('small', 2); await s.save();
    expect((await read()).small.lastOffset).toBe(2);
    await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats prototype and dotted field names as data, and rejects inherited paths', () => {
    const target = {};
    const changed = JSON.parse('{"__proto__":{"a.b":2},"constructor":{"prototype":3}}');
    replay(target, changes(target, changed)!);
    expect(target).toStrictEqual(changed);
    expect(() => replay({}, [['set', ['__proto__', 'bad'], true]])).toThrow();
    expect(Object.hasOwn(Object.prototype, 'bad')).toBe(false);
  });
});
