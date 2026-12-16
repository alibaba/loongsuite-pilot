import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import {
  migrateAntigravityHistory, packHistory, referencedPages, unpackHistory,
} from '../../../../src/inputs/antigravity/checkpoint-history.js';

const main = '11111111-1111-4111-8111-111111111111';
const fork = '22222222-2222-4222-8222-222222222222';
function legacy(id: string, n: number) {
  const keys = Array.from({ length: n }, (_, i) => `step:${id}:${i}`);
  return {
    emittedUsageKeys: keys,
    usageIdentitiesBySource: Object.fromEntries(keys.map((key, i) => [key, [`response:${i}`, `message:${i}`]])),
    pendingPlanners: [{ responseId: 'response-0', turnId: id + ':turn:1', stepIndices: [0], provider: 'test', isRetry: false }],
    processedTranscriptSteps: [n - 1], lastTranscriptStepIndex: -1, pendingToolCalls: [],
  };
}

describe('Antigravity history', () => {
  it('splits large legacy records and preserves literal escapes and repeated IDs', () => {
    const pages = {};
    const cursor = legacy(main, 128);
    const large = '\u0000' + main + main + 'a'.repeat(65536);
    for (const values of Object.values(cursor.usageIdentitiesBySource)) values.push(large);
    const packed = packHistory(main, cursor, pages);
    expect(packed.historyRefs?.usageIdentitiesBySource).toHaveLength(2);
    expect(unpackHistory(main, packed, pages)).toEqual(cursor);
  });

  it('shares only the identical prefix, isolates appends and reclaims pages without losing the main cursor', () => {
    const pages = {};
    const a = packHistory(main, legacy(main, 270), pages);
    const b = packHistory(fork, legacy(fork, 281), pages);
    expect(a.historyRefs?.usageIdentitiesBySource?.[0]).toBe(b.historyRefs?.usageIdentitiesBySource?.[0]);
    expect(a.historyRefs?.usageIdentitiesBySource?.[1]).not.toBe(b.historyRefs?.usageIdentitiesBySource?.[1]);
    expect(unpackHistory(main, a, pages)).toEqual(legacy(main, 270));
    expect(unpackHistory(fork, b, pages)).toEqual(legacy(fork, 281));
    const remaining = referencedPages({ [main]: a }, pages);
    expect(Object.keys(remaining).length).toBeLessThan(Object.keys(pages).length);
    expect(unpackHistory(main, a, remaining)).toEqual(legacy(main, 270));
    expect(() => unpackHistory(fork, b, remaining)).toThrow(/Missing/);
  });

  it('compacts a cold desktop checkpoint on the next save, including when no database changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agy-history-'));
    const file = join(root, 'input-state.json');
    try {
      const sessions = { [main]: legacy(main, 512), [fork]: legacy(fork, 530) };
      const original = JSON.stringify({
        antigravity: { extra: { antigravityCheckpoint: { schema: 1, seeded: true, sessions } } },
        other: { lastOffset: 197 },
      }, null, 2);
      await writeFile(file, original);
      const store = new StateStore(file);
      await store.load(migrateAntigravityHistory);
      expect(await readFile(file, 'utf8')).toBe(original);
      await store.save();
      const compact = await readFile(file, 'utf8');
      expect(compact.length).toBeLessThan(original.length / 4);
      const checkpoint = JSON.parse(compact).antigravity.extra.antigravityCheckpoint;
      for (const [id, cursor] of Object.entries(sessions)) {
        expect(unpackHistory(id, checkpoint.sessions[id], checkpoint.historyPages)).toEqual(cursor);
      }
      const restarted = new StateStore(file);
      await restarted.load(migrateAntigravityHistory);
      expect(restarted.get('other')).toEqual({ lastOffset: 197 });
      await restarted.save();
      expect(await readFile(file, 'utf8')).toBe(compact);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
