// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import type {
  CodexActiveTranscriptTurn, CodexPartialTurnExtraction, CodexToolOffsets as Offsets, CodexTranscriptSourceRecord,
} from './codex-transcript-types.js';
import { MAX_REQUESTS, mergeTools, requestCatalogs, indexTools, type CodexToolCatalogOptions } from './request-tools.js';

type Row = Record<string, unknown>;
const MAX_DECLARATIONS = 16;

export function parseToolOffsets(value: unknown, end: number): Offsets | undefined {
  if (!value || typeof value !== 'object') return;
  const { dynamic, additions } = value as Offsets;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < end;
  if (dynamic !== undefined && !valid(dynamic)) return;
  if (additions !== undefined && (!Array.isArray(additions) || additions.length > MAX_DECLARATIONS || !additions.every(valid))) return;
  return { dynamic, additions };
}

function dynamicUpdate(record?: Row) {
  const payload = record?.payload as Row | undefined;
  if (record?.type === 'dynamic_tools_updated') return payload;
  if (record?.type === 'compacted') return (payload?.resume_metadata as Row)?.dynamic_tools as Row | undefined;
}

// Checkpoints retain only offsets. The file cursor and the last emitted step
// can advance independently, so never mutate a previous cursor's snapshot.
export function trackTools(
  prior: Offsets | undefined, record: Row, offset: number, thread?: string,
): Offsets | undefined {
  const payload = record.payload as Row | undefined;
  if (!thread || !payload || (payload.thread_id != null && payload.thread_id !== thread)) return prior;
  const compacted = record.type === 'compacted';
  const update = dynamicUpdate(record);
  if (compacted || update?.thread_id === thread) {
    const dynamic = update?.thread_id === thread ? offset : prior?.dynamic;
    return { dynamic, additions: compacted ? [offset] : prior?.additions };
  }
  if (record.type === 'event_msg' && payload.type === 'thread_rolled_back') return;
  if (record.type !== 'response_item' || payload.type !== 'additional_tools') return prior;
  const additions = [...(prior?.additions ?? []), offset];
  return { dynamic: prior?.dynamic, additions: additions.slice(-MAX_DECLARATIONS) };
}

function verifiedRequests(
  { turn, committedStepCount }: CodexPartialTurnExtraction,
  active: CodexActiveTranscriptTurn,
  requests: NonNullable<CodexToolCatalogOptions['requests']>,
) {
  if ((active.emittedStepCount ?? 0) + turn.steps.length > MAX_REQUESTS) return;
  const seen = new Set(active.toolResponseIds);
  const duplicates = new Set<string>();
  for (const step of turn.steps) {
    if (!step.responseId) continue;
    if (seen.has(step.responseId)) duplicates.add(step.responseId);
    seen.add(step.responseId);
  }
  const steps = turn.steps.slice(0, committedStepCount);
  const ids = steps.flatMap(step => step.responseId && step.responseId.length <= 512 ? [step.responseId] : []);
  active.toolResponseIds = [...(active.toolResponseIds ?? []), ...ids];
  if (!steps.some(s => s.verifiedResponse && s.responseId && !duplicates.has(s.responseId))) return;
  const { sessionId: thread, transcriptTurnId: turnId } = turn;
  try {
    return requestCatalogs(thread, turnId, requests(thread, turnId), duplicates);
  } catch { /* Optional metadata must never block native collection. */ }
}

/** A rollout can establish declarations but may omit hosted tools. */
export async function applyToolCatalogs(
  extraction: CodexPartialTurnExtraction,
  active: CodexActiveTranscriptTurn,
  records: CodexTranscriptSourceRecord[],
  read: (offset: number) => Promise<Row | null>,
  policy?: CodexToolCatalogOptions,
): Promise<void> {
  const { turn, committedStepRanges: ranges, consumedEndOffset } = extraction;
  // Rollout names identify the tool even when its description and schema are private.
  const capture = policy?.captureMessageContent !== false && policy?.captureToolDefinitions !== false;
  const exact = capture && policy?.requests ? verifiedRequests(extraction, active, policy.requests) : undefined;
  let offsets = active.toolOffsets;
  const declarations = new Map<number, Row>();
  for (const offset of new Set([offsets?.dynamic, ...(offsets?.additions ?? [])])) {
    if (offset === undefined) continue;
    const row = await read(offset).catch(() => null);
    if (row) declarations.set(offset, row);
  }

  const session = turn.toolDefinitions;
  function snapshot() {
    const row = offsets?.dynamic === undefined ? undefined : declarations.get(offsets.dynamic);
    const update = dynamicUpdate(row);
    const dynamic = update?.thread_id === turn.sessionId ? mergeTools(update.tools) : undefined;
    const groups: unknown[] = [];
    for (const offset of offsets?.additions ?? []) {
      const item = declarations.get(offset);
      const data = item?.payload as Row | undefined;
      const history = item?.type === 'compacted' ? data?.replacement_history : [data];
      if (!Array.isArray(history)) continue;
      for (const entry of history) {
        if (entry?.type === 'additional_tools') groups.push(entry.tools);
        if (groups.length > MAX_DECLARATIONS) return;
      }
    }
    if (!groups.length) return dynamic;
    return mergeTools(dynamic ?? session ?? [], ...groups);
  }

  let cursor = 0;
  let tools = snapshot();
  let fallback: typeof tools;
  let indexed: ReturnType<typeof indexTools> | undefined;
  function advance(end: number) {
    const previous = offsets;
    while (cursor < records.length && records[cursor].startOffset < end) {
      const { record, startOffset } = records[cursor++];
      const next = trackTools(offsets, record, startOffset, turn.sessionId);
      if (next !== offsets) declarations.set(startOffset, record);
      offsets = next;
    }
    if (previous !== offsets) tools = snapshot();
  }
  for (const [index, range] of ranges.entries()) {
    advance(range.startOffset);
    const step = turn.steps[index];
    const request = step.verifiedResponse && step.responseId ? exact?.get(step.responseId) : undefined;
    const catalog = request ?? tools ?? (fallback ??= mergeTools(session) ?? []);
    if (catalog !== indexed?.tools) indexed = indexTools(catalog, capture);
    step.tools.forEach(indexed.resolve);
    if (!capture) continue;
    if (request || tools) step.toolCatalog = { source: request ? 'request' : 'rollout', tools: indexed.definitions };
    else if (indexed.definitions !== catalog) turn.toolDefinitions = indexed.definitions;
  }
  advance(consumedEndOffset);
  active.toolOffsets = offsets;
}
