import { describe, expect, it } from 'vitest';
import {
  advanceWatermark,
  appendProcessed,
  rebuildEvictedCoverage,
  coverageCovers,
  EMPTY_COVERAGE,
  MAX_PERSISTED_GAP_RANGES_PER_CONVERSATION,
  normalizeEvictedCoverageMap,
  normalizeWatermarkMap,
  MAX_PROCESSED_PER_CONVERSATION,
} from '../../../src/inputs/codebuddy/processed-checkpoint.js';

function rows(count: number, ids?: (index: number) => string): Array<{ id: string }> {
  return Array.from({ length: count }, (_, index) => ({ id: ids?.(index) ?? `r${index}` }));
}

describe('processed-checkpoint', () => {
  it('appendProcessed caps the retained list, dropping the oldest ids', () => {
    const existing = Array.from({ length: MAX_PROCESSED_PER_CONVERSATION }, (_, i) => `old${i}`);
    const merged = appendProcessed(existing, ['new-a', 'old0']);
    expect(merged).toHaveLength(MAX_PROCESSED_PER_CONVERSATION);
    expect(merged[0]).toBe('old1');
    expect(merged[merged.length - 1]).toBe('new-a');
  });

  it('advanceWatermark stops at the first request not recorded processed', () => {
    const requests = rows(5);
    const processed = new Set(['r0', 'r1', 'r3']);
    expect(advanceWatermark(requests, processed, 0)).toBe(2);
    expect(advanceWatermark(requests, processed, 4)).toBe(4);
  });

  it('rebuildEvictedCoverage keeps pending rows as gap ranges after eviction', () => {
    // Rows: 0 pending, 1..4 processed-and-evicted, 5 processed (retained).
    const requests = rows(6, i => (i === 0 ? 'pending' : `done${i}`));
    const processed = new Set(['done5']);
    const previous = { horizon: 4, gapRanges: [[0, 0]] as Array<[number, number]> };
    const coverage = rebuildEvictedCoverage(requests, 0, processed, previous);
    expect(coverage).toEqual({ horizon: 5, gapRanges: [[0, 0]] });
    expect(coverageCovers(coverage, 1)).toBe(true);
    expect(coverageCovers(coverage, 4)).toBe(true);
    expect(coverageCovers(coverage, 0)).toBe(false);
    expect(coverageCovers(coverage, 5)).toBe(true); // complement covers it; id set agrees
  });

  it('rebuildEvictedCoverage collapses a long pending prefix into one range', () => {
    // ralf0131, PR #734 review 2026-12-28: 4,097 pending requests followed by
    // 4,097 completed ones. The per-row complement overflowed its cap and the
    // horizon cut dropped coverage for the completed suffix, re-emitting
    // historical events after a checkpoint reload. As ranges the whole
    // pending prefix is a single `[0, 4096]` entry.
    const pendingCount = 4_097;
    const completedCount = 4_097;
    const requests = [
      ...Array.from({ length: pendingCount }, (_, i) => ({ id: `pend-${i}` })),
      ...Array.from({ length: completedCount }, (_, i) => ({ id: `comp-${i}` })),
    ];
    const processed = new Set(requests.slice(pendingCount).map(row => row.id));
    const coverage = rebuildEvictedCoverage(requests, 0, processed, EMPTY_COVERAGE);
    expect(coverage).toEqual({
      horizon: pendingCount + completedCount - 1,
      gapRanges: [[0, pendingCount - 1]],
    });
    expect(coverageCovers(coverage, 0)).toBe(false);
    expect(coverageCovers(coverage, pendingCount - 1)).toBe(false);
    expect(coverageCovers(coverage, pendingCount)).toBe(true);
    expect(coverageCovers(coverage, pendingCount + completedCount - 1)).toBe(true);
    expect(coverageCovers(coverage, pendingCount + completedCount)).toBe(false);
  });

  it('rebuildEvictedCoverage stays exact for sparse alternating patterns (no trim)', () => {
    // ralf0131, PR #734 review 2026-12-28 (5th round): 4,097 alternating
    // pending/completed pairs followed by 4,096 completed rows. Each pending
    // row is its own cluster, so the complement holds 4,097 ranges — far more
    // than the previously capped 4,096 — and the old cut dropped coverage for
    // completed rows, re-emitting them after a reload. The complement is
    // stored uncapped now: every processed row stays covered exactly.
    const pendingCount = 4_097;
    const completedCount = 4_096;
    const requests: Array<{ id: string }> = [];
    for (let i = 0; i < pendingCount; i++) {
      requests.push({ id: `pend-${String(i).padStart(5, '0')}` }, { id: `comp-${String(i).padStart(5, '0')}` });
    }
    const tail = Array.from({ length: completedCount }, (_, i) => ({ id: `tail-${i}` }));
    requests.push(...tail);
    const processed = new Set([...requests.filter((_, i) => i % 2 === 1), ...tail].map(row => row.id));
    const coverage = rebuildEvictedCoverage(requests, 0, processed, EMPTY_COVERAGE);
    // Exact: horizon reaches the last tail row, one gap range per pending row.
    expect(coverage.horizon).toBe(requests.length - 1);
    expect(coverage.gapRanges).toHaveLength(pendingCount);
    expect(coverage.gapRanges[0]).toEqual([0, 0]);
    expect(coverage.gapRanges[1]).toEqual([2, 2]);
    expect(coverage.gapRanges[pendingCount - 1]).toEqual([2 * (pendingCount - 1), 2 * (pendingCount - 1)]);
    for (const index of [1, 2 * (pendingCount - 1) + 1, requests.length - 1]) {
      expect(coverageCovers(coverage, index)).toBe(true);
    }
    for (const index of [0, 2, 2 * (pendingCount - 1)]) {
      expect(coverageCovers(coverage, index)).toBe(false);
    }
  });

  it('normalizeEvictedCoverageMap drops a whole entry whose range count exceeds the sanity bound', () => {
    // The write path never trims, so an oversized persisted entry is treated
    // as corrupt: it is dropped whole (no coverage → worst case one replay of
    // evicted rows) rather than partially trusting a shifted horizon.
    const oversized = Array.from(
      { length: MAX_PERSISTED_GAP_RANGES_PER_CONVERSATION + 1 },
      (_, i) => [2 * i, 2 * i] as [number, number],
    );
    const normalized = normalizeEvictedCoverageMap({
      huge: { horizon: 2 * oversized.length, gapRanges: oversized },
      fine: { horizon: 5, gapRanges: [[1, 1]] },
    });
    expect(normalized.huge).toBeUndefined();
    expect(normalized.fine).toEqual({ horizon: 5, gapRanges: [[1, 1]] });
  });

  it('normalizeEvictedCoverageMap validates, sorts and coalesces gap ranges', () => {
    const normalized = normalizeEvictedCoverageMap({
      ok: { horizon: 5, gapRanges: [[3, 3], [1, 2], [4, 2]] },
      // Legacy per-row shape from the first complement build.
      legacy: { horizon: 4, gaps: [4, 2] },
      noRanges: { horizon: 5 },
      badHorizon: { horizon: -2, gapRanges: [] },
      junk: 'nope',
    });
    // The invalid range [4,2] is dropped; the valid ones coalesce.
    expect(normalized.ok).toEqual({ horizon: 5, gapRanges: [[1, 3]] });
    expect(normalized.legacy).toEqual({ horizon: 4, gapRanges: [[2, 2], [4, 4]] });
    expect(normalized.noRanges).toBeUndefined();
    expect(normalized.badHorizon).toBeUndefined();
    expect(normalized.junk).toBeUndefined();
  });

  it('coverageCovers uses range containment, including range edges', () => {
    const coverage = { horizon: 10, gapRanges: [[2, 4], [7, 7]] as Array<[number, number]> };
    expect(coverageCovers(coverage, 0)).toBe(true);
    expect(coverageCovers(coverage, 2)).toBe(false);
    expect(coverageCovers(coverage, 4)).toBe(false);
    expect(coverageCovers(coverage, 5)).toBe(true);
    expect(coverageCovers(coverage, 7)).toBe(false);
    expect(coverageCovers(coverage, 8)).toBe(true);
    expect(coverageCovers(coverage, 10)).toBe(true);
    expect(coverageCovers(coverage, 11)).toBe(false);
  });

  it('normalizeWatermarkMap keeps finite non-negative numbers only', () => {
    expect(normalizeWatermarkMap({ a: 3, b: -1, c: 1.5, d: 'x' })).toEqual({ a: 3, c: 1 });
  });
});
