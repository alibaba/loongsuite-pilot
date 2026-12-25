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
 *     processed rows: the highest processed row (`horizon`) plus the sorted
 *     rows inside `[0, horizon]` that are *not* processed (`gaps` — pending,
 *     deferred or otherwise unsettled requests). A row is covered exactly
 *     when `row <= horizon && !gaps.includes(row)`; because coverage is
 *     defined by what is *not* done rather than by merged ranges, it can
 *     never grow across an unsettled request (ralf0131, PR #734 review
 *     2026-12-25: capped nearest-neighbour range merging folded `[1,1]` and
 *     `[3,3]` into `[1,3]`, silently swallowing pending row 2 after a
 *     checkpoint reload).
 *
 * Coverage union: rows below the watermark, rows in the retained set and
 * rows covered by the complement are all considered processed; nothing else
 * is. A gap can only leave the set by the row actually being processed, so
 * coverage stays exact across checkpoints saves and reloads.
 *
 * Bound: `gaps` holds one entry per request inside `[0, horizon]` that has
 * not settled — realistically a handful (the newest pending request, maybe a
 * deferred turn). MAX_COVERAGE_GAPS_PER_CONVERSATION bounds pathological
 * files with thousands of permanently unsettled rows: once exceeded, only
 * the oldest gaps are kept and the horizon shrinks to just below the first
 * dropped gap. Shrinking only ever *removes* coverage, so the fallback can
 * re-emit evicted rows above the cut (replay) but can never mark an
 * unsettled row as done (no data loss).
 */

/** Retained processed ids per conversation (same cap both inputs use). */
export const MAX_PROCESSED_PER_CONVERSATION = 4_096;

/** Upper bound on the complement's gap count per conversation. */
export const MAX_COVERAGE_GAPS_PER_CONVERSATION = 4_096;

/** Coverage meaning "no evicted-row knowledge yet" (nothing processed). */
export const EMPTY_COVERAGE: EvictedCoverage = { horizon: -1, gaps: [] };

export interface EvictedCoverage {
  /** Highest request row that has been recorded as processed (−1 when none). */
  horizon: number;
  /** Rows inside `[0, horizon]` not recorded processed, ascending. */
  gaps: number[];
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
 * unprocessed row up to it, so a later poll that sees only the persisted
 * coverage can decide exact processed-ness without the id set.
 */
export function rebuildEvictedCoverage(
  requests: Array<{ id?: unknown }>,
  watermark: number,
  processed: Set<string>,
  previous: EvictedCoverage,
): EvictedCoverage {
  const previousGaps = new Set(previous.gaps);
  let horizon = -1;
  const unprocessed: number[] = [];
  for (let index = 0; index < requests.length; index++) {
    const id = requests[index]?.id;
    const done = index < watermark
      || (typeof id === 'string' && processed.has(id))
      || (index <= previous.horizon && !previousGaps.has(index));
    if (done) horizon = index;
    else unprocessed.push(index);
  }
  // Rows after the last processed row are outside coverage: no entries.
  let gaps = unprocessed.filter(index => index <= horizon);
  if (gaps.length > MAX_COVERAGE_GAPS_PER_CONVERSATION) {
    // Keep the oldest gaps exactly; coverage stops below the first dropped
    // one, so the cut can only lose coverage (replay) of rows that were
    // processed — never grant coverage to a row that was not.
    const cut = gaps[MAX_COVERAGE_GAPS_PER_CONVERSATION];
    gaps = gaps.slice(0, MAX_COVERAGE_GAPS_PER_CONVERSATION);
    horizon = Math.min(horizon, cut - 1);
  }
  return { horizon, gaps };
}

/** Whether `index` is covered by the complement (processed, not in a gap). */
export function coverageCovers(coverage: EvictedCoverage, index: number): boolean {
  return index <= coverage.horizon && !coverage.gaps.includes(index);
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

export function normalizeEvictedCoverageMap(raw: unknown): Record<string, EvictedCoverage> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, EvictedCoverage> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const horizon = (value as { horizon?: unknown }).horizon;
    if (typeof horizon !== 'number' || !Number.isInteger(horizon) || horizon < -1) continue;
    const rawGaps = (value as { gaps?: unknown }).gaps;
    const gaps = Array.isArray(rawGaps)
      ? rawGaps
        .filter((gap): gap is number => typeof gap === 'number' && Number.isInteger(gap) && gap >= 0)
        .sort((a, b) => a - b)
      : [];
    out[key] = { horizon: Math.trunc(horizon), gaps };
  }
  return out;
}
