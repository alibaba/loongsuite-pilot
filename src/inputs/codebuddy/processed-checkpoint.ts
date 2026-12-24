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
 *  3. Evicted-row ranges (`appendProcessedWithEvicted` +
 *     `mergeProcessedRanges`) — when the cap evicts ids, the rows they
 *     occupied are recorded as compact inclusive index ranges. Rows beyond a
 *     watermark-blocking gap stay covered without forcing the gap itself
 *     processed, so a pending request that later settles is still collected.
 *
 * Coverage union: rows below the watermark, rows in the retained set and
 * rows inside the evicted ranges are all considered processed; nothing else
 * is. The ranges only ever contain rows that were actually processed at
 * eviction time, so they can never mark an unprocessed row as done.
 */

/** Retained processed ids per conversation (same cap both inputs use). */
export const MAX_PROCESSED_PER_CONVERSATION = 4_096;

/**
 * Evicted-row ranges kept per conversation. Each range needs a permanent
 * watermark-blocking gap (a request that never settles while thousands of
 * later requests are processed and evicted) to stay unmerged, so realistic
 * conversations hold only a handful. The cap bounds pathological files;
 * once exceeded, the closest neighbouring ranges are merged, which trades
 * exact coverage of the rows between them (at least ~256 gaps × 4,096
 * evictions ≈ 1M requests spread over 256 never-settling gaps) for bounded
 * state. A merged-over gap can only lose a still-pending request in that
 * absurd shape — strictly better than the pre-fix behavior, which replayed
 * evicted history on every poll.
 */
export const MAX_PROCESSED_RANGES_PER_CONVERSATION = 256;

export interface ProcessedAppendResult {
  /** The capped list to persist, oldest-evicted-first removed. */
  list: string[];
  /** Ids dropped by the cap; callers must record their rows as covered. */
  evicted: string[];
}

/**
 * Merges `added` into the retained set and applies the size cap, reporting
 * which ids the cap evicted. Order semantics match `appendProcessed`:
 * insertion order of `existing` then `added`, deduplicated.
 */
export function appendProcessedWithEvicted(
  existing: string[],
  added: string[],
): ProcessedAppendResult {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const id of [...existing, ...added]) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  if (merged.length <= MAX_PROCESSED_PER_CONVERSATION) {
    return { list: merged, evicted: [] };
  }
  const evicted = merged.slice(0, merged.length - MAX_PROCESSED_PER_CONVERSATION);
  return { list: merged.slice(merged.length - MAX_PROCESSED_PER_CONVERSATION), evicted };
}

/** Capped processed-id list without eviction reporting (compatibility shape). */
export function appendProcessed(existing: string[], added: string[]): string[] {
  return appendProcessedWithEvicted(existing, added).list;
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
 * Merges inclusive index ranges, joining overlapping **and adjacent** ones
 * (adjacency matters: ranges built from evicted rows must only grow across
 * rows that were actually processed, never across an unprocessed gap).
 */
export function mergeProcessedRanges(ranges: number[][]): number[][] {
  const sorted = ranges
    .filter(range => Array.isArray(range)
      && range.length === 2
      && Number.isInteger(range[0]) && Number.isInteger(range[1])
      && range[0] >= 0 && range[1] >= range[0])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: number[][] = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** Bounds the range count, merging the closest neighbouring ranges first. */
export function capProcessedRanges(ranges: number[][]): number[][] {
  let current = mergeProcessedRanges(ranges);
  while (current.length > MAX_PROCESSED_RANGES_PER_CONVERSATION) {
    let bestIndex = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let index = 0; index + 1 < current.length; index++) {
      const gap = current[index + 1][0] - current[index][1];
      if (gap < bestGap) {
        bestGap = gap;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    const mergedPair = [current[bestIndex][0], current[bestIndex + 1][1]];
    current = [...current.slice(0, bestIndex), mergedPair, ...current.slice(bestIndex + 2)];
  }
  return current;
}

/** Whether `index` falls inside one of the evicted-row ranges. */
export function rangeCovers(ranges: number[][], index: number): boolean {
  for (const [start, end] of ranges) {
    if (index >= start && index <= end) return true;
  }
  return false;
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

export function normalizeProcessedRangesMap(raw: unknown): Record<string, number[][]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number[][]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const ranges = value
      .filter((range): range is number[] => Array.isArray(range)
        && range.length === 2
        && Number.isInteger(range[0]) && Number.isInteger(range[1])
        && range[0] >= 0 && range[1] >= range[0])
      .map(range => [range[0], range[1]]);
    if (ranges.length > 0) out[key] = ranges;
  }
  return out;
}
