import { describe, expect, it } from 'vitest';
import {
  advanceWatermark,
  appendProcessed,
  rebuildEvictedCoverage,
  coverageCovers,
  EMPTY_COVERAGE,
  MAX_COVERAGE_GAP_RANGES_PER_CONVERSATION,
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

  it('rebuildEvictedCoverage shrinks coverage below the first dropped gap range, never across one', () => {
    // More scattered unsettled clusters than the range cap: the cut keeps the
    // oldest ranges exact and stops coverage just below the first dropped
    // one, so no dropped pending row can ever be considered processed.
    const clusters = 2 * MAX_COVERAGE_GAP_RANGES_PER_CONVERSATION + 88;
    // Each cluster: one pending row followed by one processed row.
    const requests = Array.from({ length: 2 * clusters }, (_, i) => ({
      id: i % 2 === 0 ? `pending${i / 2}` : `done${Math.floor(i / 2)}`,
    }));
    const processed = new Set(requests.filter((_, i) => i % 2 === 1).map(row => row.id));
    const coverage = rebuildEvictedCoverage(requests, 0, processed, EMPTY_COVERAGE);
    expect(coverage.gapRanges).toHaveLength(MAX_COVERAGE_GAP_RANGES_PER_CONVERSATION);
    // horizon stops just below the first dropped range (pending row 2*cap).
    const cut = 2 * MAX_COVERAGE_GAP_RANGES_PER_CONVERSATION;
    expect(coverage.horizon).toBe(cut - 1);
    expect(coverageCovers(coverage, cut)).toBe(false);
    expect(coverageCovers(coverage, cut - 1)).toBe(true); // processed row below the cut
    expect(coverageCovers(coverage, 0)).toBe(false);
    expect(coverageCovers(coverage, 1)).toBe(true);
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
