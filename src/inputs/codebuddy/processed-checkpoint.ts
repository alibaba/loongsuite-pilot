/**
 * Shared checkpoint bookkeeping for the CodeBuddy history and rollout inputs.
 *
 * Both inputs mark consumed requests in a per-conversation checkpoint whose
 * retained id set is capped (MAX_PROCESSED_PER_CONVERSATION). The cap alone
 * is not safe: when a conversation outgrows it, the oldest ids are evicted
 * and — unless those rows are covered by another structure — the next poll
 * treats them as new and re-emits them (replay). Three cooperating layers
 * close that hole:
 *
 *  1. `advanceWatermark` — a consumed-prefix watermark. Everything strictly
 *     below it is emitted even when its id was evicted from the set. The
 *     prefix stops at the first request that is not recorded as processed,
 *     typically a still-pending newest request or a deferred one.
 *  2. The capped retained id set — covers rows at and above the watermark,
 *     bounded memory for normal conversations.
 *  3. `EvictedCoverage` — an exact complement representation of the evicted
 *     processed rows: the highest processed row (`horizon`) plus the sorted,
 *     disjoint row ranges inside `[0, horizon]` that are *not* processed
 *     (`gapRanges` — pending, deferred or otherwise unsettled requests). A
 *     row is covered exactly when it is at or below the horizon and inside
 *     no gap range. Because coverage is defined by what is *not* done, it
 *     can never grow across an unsettled request (ralf0131, PR #734 review
 *     2026-12-25: capped nearest-neighbour range merging folded `[1,1]` and
 *     `[3,3]` into `[1,3]`, silently swallowing pending row 2 after a
 *     checkpoint reload). Storing the complement as *ranges* rather than
 *     one entry per row keeps the representation compact when a long run of
 *     pending requests precedes the processed suffix (same reviewer, same
 *     PR: 4,097 pending rows followed by 4,097 completed ones collapsed the
 *     per-row gap list past its cap and the resulting horizon cut re-emitted
 *     completed rows — one range `[0, 4096]` represents that whole prefix).
 *
 * Coverage union: rows below the watermark, rows in the retained set and
 * rows covered by the complement are all considered processed; nothing else
 * is. A gap range can only shrink when the rows inside it are actually
 * processed, so coverage stays exact across checkpoint saves and reloads.
 *
 * Bound: each maximal run of unsettled rows contributes one range, so
 * `gapRanges` holds one entry per *cluster* of unsettled requests — a long
 * dense pending prefix collapses into a single range. Even the reviewers'
 * pathological sparse patterns stay small in bytes (ralf0131, PR #734 review
 * 2026-12-28: 4,097 alternating pending/completed pairs ≈ 4,097 ranges;
 * sipercai, same review: 8,193 pairs ≈ 8,193 ranges — each `[n, n]` pair
 * serializes to ~15 bytes, so ≈130 KB worst case in the checkpoint). The
 * complement is therefore stored **uncapped**: trimming was what reintroduced
 * replay — with a cap, sparse patterns cut coverage for processed rows and
 * an unchanged poll re-emitted them, in sipercai's worst case one request
 * per poll forever (a self-sustaining loop that does not even need a
 * checkpoint reload). The only bound left is a sanity check when *reading*
 * persisted state (MAX_PERSISTED_GAP_RANGES_PER_CONVERSATION): an entry
 * whose range count exceeds it is treated as corrupt and dropped whole —
 * losing coverage can only re-emit already-emitted rows once (they are
 * re-recorded on emit), it can never mark an unsettled row as done.
 */

/** Retained processed ids per conversation (same cap both inputs use). */
export const MAX_PROCESSED_PER_CONVERSATION = 4_096;

/**
 * Sanity bound on gap ranges when *reading* persisted coverage. The write
 * path stores the complement uncapped (exactness beats compactness: trimming
 * reintroduced replay), so this only guards against a corrupted or hostile
 * checkpoint entry. An entry over the bound is dropped whole: coverage loss
 * means evicted rows can be re-emitted once (their ids are re-recorded on
 * emit), never that an unsettled row is marked done.
 */
export const MAX_PERSISTED_GAP_RANGES_PER_CONVERSATION = 65_536;

/** Coverage meaning "no evicted-row knowledge yet" (nothing processed). */
export const EMPTY_COVERAGE: EvictedCoverage = { horizon: -1, gapRanges: [] };

export interface EvictedCoverage {
  /** Highest request row that has been recorded as processed (−1 when none). */
  horizon: number;
  /** Unprocessed row ranges inside `[0, horizon]`: ascending, disjoint,
   *  inclusive ends, each `start <= end <= horizon`. */
  gapRanges: Array<[number, number]>;
}

/**
 * Capped processed-id list in insertion order (`existing` first, then
 * `added`), deduplicated.
 */
export function appendProcessed(existing: string[], added: string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const id of [...existing, ...added]) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged.length > MAX_PROCESSED_PER_CONVERSATION
    ? merged.slice(merged.length - MAX_PROCESSED_PER_CONVERSATION)
    : merged;
}

/**
 * Advances the consumed-prefix watermark: the first request whose id is not
 * recorded as processed stops the scan. Requests below this point are
 * considered emitted even when their ids were evicted from the capped set.
 */
export function advanceWatermark(
  requests: Array<{ id?: unknown }>,
  processed: Set<string>,
  from: number,
): number {
  let index = Math.max(0, from);
  while (index < requests.length) {
    const id = requests[index]?.id;
    if (typeof id !== 'string' || !processed.has(id)) break;
    index++;
  }
  return index;
}

/**
 * Recomputes the complement coverage from the current request rows.
 *
 * A row counts as processed when it sits below `watermark`, when its id is
 * still in the retained set, or when the previous coverage already covered
 * it (evicted rows). The result records the highest processed row and every
 * unprocessed row up to it collapsed into maximal runs, so a later poll that
 * sees only the persisted coverage can decide exact processed-ness without
 * the id set.
 */
export function rebuildEvictedCoverage(
  requests: Array<{ id?: unknown }>,
  watermark: number,
  processed: Set<string>,
  previous: EvictedCoverage,
): EvictedCoverage {
  let horizon = -1;
  let runStart = -1;
  const runs: Array<[number, number]> = [];
  const closeRun = (end: number): void => {
    if (runStart >= 0) {
      runs.push([runStart, end]);
      runStart = -1;
    }
  };
  for (let index = 0; index < requests.length; index++) {
    const id = requests[index]?.id;
    const done = index < watermark
      || (typeof id === 'string' && processed.has(id))
      || coverageCovers(previous, index);
    if (done) {
      horizon = index;
      closeRun(index - 1);
    } else if (runStart < 0) {
      runStart = index;
    }
  }
  // Rows after the last processed row are outside coverage: drop any run
  // that starts beyond the horizon (a trailing unsettled suffix).
  // No cap here: the complement is exact by construction and trimming it
  // would cut coverage of processed rows, re-emitting them on unchanged
  // polls (ralf0131 + sipercai, PR #734 review 2026-12-28).
  return { horizon, gapRanges: runs.filter(([start]) => start <= horizon) };
}

/** Whether `index` is covered by the complement (processed, in no gap range). */
export function coverageCovers(coverage: EvictedCoverage, index: number): boolean {
  if (index < 0 || index > coverage.horizon) return false;
  const ranges = coverage.gapRanges;
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [start, end] = ranges[mid];
    if (index < start) {
      high = mid - 1;
    } else if (index > end) {
      low = mid + 1;
    } else {
      return false; // inside a gap range → not processed
    }
  }
  return true;
}

export function normalizeWatermarkMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = Math.trunc(value);
    }
  }
  return out;
}

/**
 * Validates a persisted coverage map. Accepts the current `gapRanges` shape
 * (sorted, disjoint, inclusive ends) and the short-lived per-row `gaps`
 * shape from the first complement build; ranges are coalesced because
 * merging *gaps* is lossless (coverage is the complement of their union).
 */
export function normalizeEvictedCoverageMap(raw: unknown): Record<string, EvictedCoverage> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, EvictedCoverage> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as { horizon?: unknown; gapRanges?: unknown; gaps?: unknown };
    const horizon = record.horizon;
    if (typeof horizon !== 'number' || !Number.isInteger(horizon) || horizon < -1) continue;
    const hasRanges = Array.isArray(record.gapRanges);
    const hasLegacyGaps = !hasRanges && Array.isArray(record.gaps);
    if (!hasRanges && !hasLegacyGaps) continue;
    const rawRanges = hasRanges ? record.gapRanges as unknown[] : (record.gaps as unknown[]).map(gap => [gap, gap]);
    const valid: Array<[number, number]> = [];
    for (const range of rawRanges) {
      if (!Array.isArray(range) || range.length !== 2) continue;
      const [start, end] = range as [unknown, unknown];
      if (typeof start !== 'number' || typeof end !== 'number') continue;
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      const s = Math.trunc(start);
      const e = Math.trunc(end);
      if (s < 0 || e < s) continue;
      valid.push([s, e]);
    }
    valid.sort((a, b) => a[0] - b[0]);
    const coalesced: Array<[number, number]> = [];
    for (const [start, end] of valid) {
      const last = coalesced[coalesced.length - 1];
      if (last && start <= last[1] + 1) {
        last[1] = Math.max(last[1], end);
      } else {
        coalesced.push([start, end]);
      }
    }
    // Corrupt-state guard: a legitimate entry stays far below this bound
    // (the write path never trims), so an oversized entry is not trusted —
    // drop it whole (no coverage) rather than partially (shifted horizon).
    if (coalesced.length > MAX_PERSISTED_GAP_RANGES_PER_CONVERSATION) continue;
    out[key] = { horizon: Math.trunc(horizon), gapRanges: coalesced };
  }
  return out;
}
