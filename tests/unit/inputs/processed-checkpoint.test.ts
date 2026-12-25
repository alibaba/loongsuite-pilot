import { describe, expect, it } from 'vitest';
import {
  advanceWatermark,
  appendProcessed,
  rebuildEvictedCoverage,
  coverageCovers,
  EMPTY_COVERAGE,
  MAX_COVERAGE_GAPS_PER_CONVERSATION,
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

  it('rebuildEvictedCoverage keeps pending rows as gaps after eviction', () => {
    // Rows: 0 pending, 1..4 processed-and-evicted, 5 processed (retained).
    const requests = rows(6, i => (i === 0 ? 'pending' : `done${i}`));
    const processed = new Set(['done5']);
    const previous = { horizon: 4, gaps: [0] };
    const coverage = rebuildEvictedCoverage(requests, 0, processed, previous);
    expect(coverage).toEqual({ horizon: 5, gaps: [0] });
    expect(coverageCovers(coverage, 1)).toBe(true);
    expect(coverageCovers(coverage, 4)).toBe(true);
    expect(coverageCovers(coverage, 0)).toBe(false);
    expect(coverageCovers(coverage, 5)).toBe(true); // complement covers it; id set agrees
  });

  it('rebuildEvictedCoverage shrinks coverage below the first dropped gap, never across one', () => {
    // More permanently pending rows than the gap cap: the cut keeps the
    // oldest gaps exact and stops coverage just below the first dropped one,
    // so the cut row itself must not be covered.
    const count = 2 * MAX_COVERAGE_GAPS_PER_CONVERSATION + 88;
    const requests = rows(count, i => (i % 2 === 0 ? `pending${i}` : `done${i}`));
    const processed = new Set(requests.filter((_, i) => i % 2 === 1).map(row => row.id));
    const coverage = rebuildEvictedCoverage(requests, 0, processed, EMPTY_COVERAGE);
    expect(coverage.gaps).toHaveLength(MAX_COVERAGE_GAPS_PER_CONVERSATION);
    // horizon stops just below the first dropped gap (even row 2*cap).
    const cut = 2 * MAX_COVERAGE_GAPS_PER_CONVERSATION;
    expect(coverage.horizon).toBe(cut - 1);
    expect(coverageCovers(coverage, cut)).toBe(false);
    expect(coverageCovers(coverage, cut - 1)).toBe(true); // processed odd row below the cut
    expect(coverageCovers(coverage, 1)).toBe(true);
  });

  it('normalizeEvictedCoverageMap validates and sorts entries', () => {
    const normalized = normalizeEvictedCoverageMap({
      ok: { horizon: 5, gaps: [3, 1, 2] },
      badHorizon: { horizon: -2, gaps: [] },
      junk: 'nope',
    });
    expect(normalized.ok).toEqual({ horizon: 5, gaps: [1, 2, 3] });
    expect(normalized.badHorizon).toBeUndefined();
    expect(normalized.junk).toBeUndefined();
  });

  it('normalizeWatermarkMap keeps finite non-negative numbers only', () => {
    expect(normalizeWatermarkMap({ a: 3, b: -1, c: 1.5, d: 'x' })).toEqual({ a: 3, c: 1 });
  });
});
