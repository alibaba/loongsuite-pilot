// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { setTimeout as delay } from 'node:timers/promises';
import { promptLookupFromEntry, promptRequestId, PROMPT_CORRELATION_FIELD } from '../../interceptor/prompt-verdict.js';
import { attachMultimodalMetadataForEntry, convertPathsToUriParts, timeUnixNanoToMillis } from '../../multimodal/index.js';
import { type MultimodalProcessor, withDeadline } from '../../multimodal/processor.js';
import { isRealPathInsideRoots } from '../../multimodal/resolve.js';
import { PATH_TO_URI_DEADLINE_MS } from '../../multimodal/types.js';
import {
  type AgentActivityEntry, ClientType, type MultimodalUploadMode, multimodalUploadIncludesInput,
} from '../../types/index.js';
import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { applyUriPartsToMessagesDelta } from '../qoder-trace/qoder-ide-multimodal.js';
import { readCnAttachedImagePathsForRequestIds, readCnIdeRequestClocks } from './sqlite-token-reader.js';

const CLOCK_TOLERANCE_MS = 5;
const ATTACHMENT_RETRY_MS = 25;

interface CnIdeImageOptions {
  enabled: boolean;
  uploadMode: MultimodalUploadMode;
  processor: Pick<MultimodalProcessor, 'pathToUri'>;
  /** Canonical, explicitly configured roots only. The CLI session cache is not an IDE root. */
  allowedRootPaths: string[];
  isAllowed: (entry: AgentActivityEntry) => boolean;
  runtime?: InputRuntimeAccumulator | null;
}

function userInput(entry: AgentActivityEntry): boolean {
  const messages = entry['gen_ai.input.messages_delta'];
  const first = Array.isArray(messages) ? messages[0] : undefined;
  return !!first && typeof first === 'object' && !Array.isArray(first) && first.role === 'user';
}

function inputForTurn(turn: AgentActivityEntry[]) {
  if (turn.some(e => e['agent.client_request_id'] || e['agent.qoder.subagent_id'] || e['agent.qoder.attachments'])) return;
  const request = turn.find(e => e['event.name'] === 'llm.request');
  if (!request || !userInput(request) || request['gen_ai.input.multimodal_metadata_delta']) return;
  const step = request['gen_ai.step.id'];
  if (!step) return;
  // Later tool steps can share a request ID. In batched IDE replays the first
  // response may be the only event in its step carrying that ID.
  const responses = turn.filter(e => e['event.name'] === 'llm.response' && e['gen_ai.step.id'] === step);
  if (responses.length !== 1 || responses[0]['agent.qoder.ide_turn'] !== true) return;
  const ids = new Set([request, responses[0]]
    .flatMap(e => [e['gen_ai.request.id'], e['agent.request_id']])
    .filter((id): id is string => typeof id === 'string' && !!id.trim()));
  if (ids.size > 1) return;
  const id = ids.values().next().value;
  const prompt = request[PROMPT_CORRELATION_FIELD] === undefined ? undefined : promptLookupFromEntry(request);
  if (prompt === null) return;
  const submitted = prompt?.at ?? timeUnixNanoToMillis(request.time_unix_nano, NaN);
  const first = responses[0]['agent.qoder.match_ts'];
  if (!Number.isSafeInteger(submitted) || (first !== undefined &&
    (typeof first !== 'number' || !Number.isSafeInteger(first) || first < submitted))) return;
  if (!id && !prompt?.requestId && first === undefined) return;
  const other = turn.find(e => e['event.name'] === 'other' && userInput(e));
  if (other && other['gen_ai.step.id'] && other['gen_ai.step.id'] !== step) return;
  return { id, digest: prompt?.requestId, submitted, first, request, other, turn };
}

type ImageInput = NonNullable<ReturnType<typeof inputForTurn>>;

function clocksMatch({ submitted, first, digest }: ImageInput, startMs: number, assistantMs?: number | null): boolean {
  const userMatches = Math.abs(submitted - startMs) <= CLOCK_TOLERANCE_MS;
  if (first === undefined) return userMatches;
  if (assistantMs == null) return !!digest && userMatches;
  // Even near-identical user clocks cannot override contradictory assistant
  // evidence. A late user row can still precede the same first assistant.
  return Number.isSafeInteger(assistantMs) && Math.abs(first - assistantMs) <= CLOCK_TOLERANCE_MS
    && submitted <= assistantMs && (userMatches || submitted >= startMs);
}

async function findOwners(sessionId: string, inputs: ImageInput[], runtime?: InputRuntimeAccumulator | null) {
  const owners = new Map<string, ImageInput | undefined>();
  if (!inputs.length) return owners;
  const earliest = inputs.reduce((ms, input) => Math.min(ms, input.submitted), Infinity);
  const latest = inputs.reduce((ms, input) => Math.max(ms, input.first ?? input.submitted), 0);
  const clocks = await readCnIdeRequestClocks(sessionId, earliest - CLOCK_TOLERANCE_MS, latest + CLOCK_TOLERANCE_MS, runtime);
  const byTime = new Map<number, typeof clocks>();
  for (const clock of clocks) {
    for (const time of [clock.startMs, clock.firstAssistantMs]) {
      if (time === null) continue;
      const bucket = byTime.get(time) ?? [];
      bucket.push(clock);
      byTime.set(time, bucket);
    }
  }
  function nearby(time?: number) {
    const rows: typeof clocks = [];
    if (time === undefined) return rows;
    for (let offset = -CLOCK_TOLERANCE_MS; offset <= CLOCK_TOLERANCE_MS; offset++) {
      for (const row of byTime.get(time + offset) ?? []) rows.push(row);
    }
    return rows;
  }
  for (const input of inputs) {
    const matches = new Set([...nearby(input.submitted), ...nearby(input.first)]
      .filter(row => (!input.digest || promptRequestId(row.id) === input.digest)
        && clocksMatch(input, row.startMs, row.firstAssistantMs))
      .map(row => row.id));
    // Usage IDs may veto a conflict, but must never break a tie or claim a neighbour's image.
    if (matches.size !== 1) continue;
    const [id] = matches;
    if (input.id && input.id !== id) continue;
    owners.set(id, owners.has(id) ? undefined : input);
  }
  return owners;
}

/** Process one native CN session after IDE token enrichment and workspace filtering. */
export async function enrichCnIdeImages(
  sessionId: string,
  entries: readonly AgentActivityEntry[],
  options: CnIdeImageOptions,
): Promise<void> {
  const { allowedRootPaths, processor, isAllowed } = options;
  if (!options.enabled || !multimodalUploadIncludesInput(options.uploadMode) || !allowedRootPaths.length) return;

  const turns = new Map<string, AgentActivityEntry[]>();
  for (const entry of entries) {
    if (entry['gen_ai.session.id'] !== sessionId || entry['gen_ai.agent.type'] !== ClientType.QoderCn) continue;
    const turnId = entry['gen_ai.turn.id'];
    if (!turnId) continue;
    const group = turns.get(turnId) ?? [];
    group.push(entry);
    turns.set(turnId, group);
  }

  const candidates = [...turns.values()].map(inputForTurn)
    .filter(input => input !== undefined).filter(input => input.turn.every(isAllowed));
  let inputs = await findOwners(sessionId, candidates, options.runtime);
  if (inputs.size < candidates.length) {
    await delay(ATTACHMENT_RETRY_MS);
    inputs = await findOwners(sessionId, candidates.filter(input => input.turn.every(isAllowed)), options.runtime);
  }
  const ids = [...inputs.keys()].filter(id => inputs.get(id)?.turn.every(isAllowed));
  if (!ids.length) return;
  const rows = await readCnAttachedImagePathsForRequestIds(sessionId, ids, options.runtime);
  // Allow one late SQLite write per batch. A confirmed empty attachment list is final.
  const pending = ids.filter(id => {
    const row = rows.get(id);
    return !row || (row.paths.length > 0 && row.startMs === undefined);
  });
  if (pending.length) {
    await delay(ATTACHMENT_RETRY_MS);
    const retry = pending.filter(id => inputs.get(id)?.turn.every(isAllowed));
    for (const [id, row] of await readCnAttachedImagePathsForRequestIds(sessionId, retry, options.runtime)) {
      rows.set(id, row);
    }
  }

  for (const [id, input] of inputs) {
    const row = rows.get(id);
    if (!input || !row?.paths.length || row.startMs === undefined) continue;
    if (!clocksMatch(input, row.startMs, row.firstAssistantMs)) continue;
    const parts = await convertPathsToUriParts(row.paths, async (file, time) => {
      if (!input.turn.every(isAllowed)) return null;
      const allowed = await withDeadline(isRealPathInsideRoots(file, allowedRootPaths), PATH_TO_URI_DEADLINE_MS, () => false);
      if (!allowed || !input.turn.every(isAllowed)) return null;
      return processor.pathToUri(file, time, { allowedRootPaths });
    }, input.submitted, { skipped: 0 });

    for (const entry of [input.request, input.other]) {
      if (entry && applyUriPartsToMessagesDelta(entry, parts)) attachMultimodalMetadataForEntry(entry);
    }
  }
}
