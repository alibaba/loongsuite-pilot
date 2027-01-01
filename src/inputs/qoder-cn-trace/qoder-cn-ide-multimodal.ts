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
import { readIdeToolOwners } from '../qoder-trace/ide-tool-owners.js';
import { applyUriPartsToMessagesDelta } from '../qoder-trace/qoder-ide-multimodal.js';
import {
  readCnAssistantOwners, readCnAttachedImagePathsForRequestIds, readCnIdeRequestClocks, readCnImagePromptClock,
} from './sqlite-token-reader.js';

const CLOCK_TOLERANCE_MS = 5;
const ATTACHMENT_RETRY_MS = 25;

// A short approval can put the first tool outside the image clock window
// without triggering the shared token matcher's long-wait lookup.
async function openingToolOwner(
  sessionId: string, requestId: string, submitted: number, first: number, tools: string[],
  runtime?: InputRuntimeAccumulator | null,
) {
  if (!tools.length || new Set(tools).size !== tools.length) return;
  const owners = await readIdeToolOwners('qoder-cn', sessionId, requestId, first, submitted, runtime);
  if (!owners) return;
  const owner = owners.get(tools[0]);
  // Distinguish a readable snapshot without a matching tool from a failed read.
  if (!owner || !tools.every(id => owners.get(id) === owner)) return null;
  const message = (await readCnAssistantOwners(sessionId, [owner.id], runtime)).get(owner.id);
  if (message?.requestId === requestId) return message;
}

export async function resolveCnImagePrompt(
  sessionId: string, requestId: string, submitted: number, first: number, tools: string[],
  runtime?: InputRuntimeAccumulator | null,
): Promise<number | 'conflict' | undefined> {
  const row = await readCnImagePromptClock(sessionId, requestId, runtime);
  if (!row || row.firstAssistantMs === null) return;
  if (!Number.isSafeInteger(row.startMs) || !Number.isSafeInteger(row.firstAssistantMs)
    || row.startMs > row.firstAssistantMs || Math.abs(row.startMs - submitted) > CLOCK_TOLERANCE_MS) return 'conflict';
  if (Math.abs(row.firstAssistantMs - first) <= CLOCK_TOLERANCE_MS) return row.startMs;
  if (first < row.firstAssistantMs || !tools.length) return 'conflict';
  const tool = await openingToolOwner(sessionId, requestId, submitted, first, tools, runtime);
  if (tool?.at === row.firstAssistantMs) return row.startMs;
  // readIdeToolOwners pairs results with the preceding assistant in insertion
  // order. After a second assistant, a new result cannot belong to the first.
  if (tool || (tool === null && row.assistantCount > 1)) return 'conflict';
}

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
  // Later tool steps can share a request ID. Only use the opening step.
  const responses = turn.filter(e => e['event.name'] === 'llm.response' && e['gen_ai.step.id'] === step);
  if (responses.length !== 1 || responses[0]['agent.qoder.ide_turn'] !== true) return;
  const ids = new Set([request, responses[0]]
    .flatMap(e => [e['gen_ai.request.id'], e['agent.request_id']])
    .filter((id): id is string => typeof id === 'string' && !!id.trim()));
  if (ids.size > 1) return;
  const [nativeId] = ids;
  const correlation = request[PROMPT_CORRELATION_FIELD] as { cnImageRequestId?: string } | undefined;
  const prompt = correlation === undefined ? undefined : promptLookupFromEntry(request);
  if (prompt === null) return;
  const submitted = prompt?.at ?? timeUnixNanoToMillis(request.time_unix_nano, NaN);
  const first = responses[0]['agent.qoder.match_ts'];
  if (!Number.isSafeInteger(submitted) || (first !== undefined &&
    (typeof first !== 'number' || !Number.isSafeInteger(first) || first < submitted))) return;
  if (!nativeId && !prompt?.requestId && first === undefined) return;
  const other = turn.find(e => e['event.name'] === 'other' && userInput(e));
  if (other && other['gen_ai.step.id'] && other['gen_ai.step.id'] !== step) return;
  const responseId = responses[0]['gen_ai.response.id'];
  const toolOwner = responses[0]['agent.qoder.ide_tool_owner'];
  const tools = turn.filter(e => e['event.name'] === 'tool.call' && e['gen_ai.step.id'] === step)
    .map(e => e['gen_ai.tool.call.id']);
  return { nativeId, digest: prompt?.requestId, submitted, first, request, other, turn,
    hookDigest: correlation?.cnImageRequestId,
    tools: tools.every((id): id is string => typeof id === 'string' && !!id) ? tools : [],
    responseId: typeof responseId === 'string' && responseId ? responseId : undefined,
    toolOwner: typeof toolOwner === 'string' && toolOwner ? toolOwner : undefined };
}

type ImageInput = NonNullable<ReturnType<typeof inputForTurn>>;
type OwnedInput = ImageInput & { toolAssistantMs?: number; confirmedId?: string };

function clocksMatch(input: OwnedInput, startMs: number, assistantMs?: number | null): boolean {
  const { submitted, first, digest, toolAssistantMs } = input;
  const userMatches = Math.abs(submitted - startMs) <= CLOCK_TOLERANCE_MS;
  if (first === undefined) return userMatches;
  if (assistantMs == null) return !!digest && userMatches;
  // A nearby assistant alone cannot distinguish a delayed user row from a
  // text follow-up whose own SQLite messages have not arrived yet.
  if (!userMatches && (submitted < startMs || !(digest || input.nativeId || input.hookDigest || input.confirmedId))) return false;
  // Approval can delay the first tool block. A late user row still has to
  // precede the SQLite assistant verified by the opening tool calls.
  if (toolAssistantMs === assistantMs && startMs <= assistantMs && first >= assistantMs
    && (userMatches || ((digest || input.hookDigest) && submitted <= assistantMs))) return true;
  return Number.isSafeInteger(assistantMs) && Math.abs(first - assistantMs) <= CLOCK_TOLERANCE_MS && submitted <= assistantMs;
}

async function findOwners(sessionId: string, inputs: ImageInput[], runtime?: InputRuntimeAccumulator | null) {
  const owners = new Map<string, OwnedInput | undefined>();
  if (!inputs.length) return owners;
  const earliest = inputs.reduce((ms, input) => Math.min(ms, input.submitted), Infinity);
  const latest = inputs.reduce((ms, input) => Math.max(ms, input.first ?? input.submitted), 0);
  const clocks = await readCnIdeRequestClocks(sessionId, earliest - CLOCK_TOLERANCE_MS, latest + CLOCK_TOLERANCE_MS, runtime);
  const assistants = await readCnAssistantOwners(sessionId,
    inputs.flatMap(input => [input.responseId, input.toolOwner]).filter(id => id !== undefined), runtime);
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
    const response = input.responseId ? assistants.get(input.responseId) : undefined;
    let tool = input.toolOwner ? assistants.get(input.toolOwner) : undefined;
    if (response === null || tool === null) continue;
    const submitted = nearby(input.submitted);
    const userClocks = [...new Set(submitted.filter(row => Math.abs(row.startMs - input.submitted) <= CLOCK_TOLERANCE_MS))];
    const candidates = [...submitted, ...nearby(input.first)];
    if (input.tools.length && input.first !== undefined) {
      // Both transcript clocks can be late. Only look up tools for a unique
      // request named by the prompt or paired submit/Stop hooks in this batch.
      const digest = input.digest ?? input.hookDigest;
      const possible = !userClocks.length && digest ? clocks.filter(row =>
        row.startMs < input.submitted && row.firstAssistantMs !== null && input.submitted <= row.firstAssistantMs
        && promptRequestId(row.id) === digest) : userClocks;
      const row = possible.length === 1 ? possible[0] : undefined;
      if (row?.firstAssistantMs != null && input.first > row.firstAssistantMs + CLOCK_TOLERANCE_MS) {
        tool ??= await openingToolOwner(sessionId, row.id, input.submitted, input.first, input.tools, runtime);
        if (!userClocks.length && tool?.requestId === row.id && tool.at === row.firstAssistantMs) candidates.push(row);
      }
    }
    const owned = { ...input, confirmedId: response?.requestId, toolAssistantMs: tool?.at };
    const matches = new Set(candidates
      .filter(row => (!input.digest || promptRequestId(row.id) === input.digest)
        && clocksMatch(tool && tool.requestId !== row.id ? input : owned, row.startMs, row.firstAssistantMs))
      .map(row => row.id));
    // A native ID can disprove ownership, but cannot break a clock tie.
    if (matches.size !== 1) continue;
    const [id] = matches;
    if ([input.nativeId, response?.requestId, tool?.requestId].some(owner => owner && owner !== id)) continue;
    if (input.hookDigest && input.hookDigest !== promptRequestId(id)) continue;
    // When the user clock points exclusively to a different prompt, a nearby
    // assistant alone cannot claim a previous turn's image.
    if (!input.digest && userClocks.length && !userClocks.some(row => row.id === id)) continue;
    owners.set(id, owners.has(id) ? undefined : owned);
  }
  return owners;
}

/** Snapshot native IDs and clocks before the usage join can overwrite them. */
export function captureCnIdeImageInputs(sessionId: string, entries: readonly AgentActivityEntry[]) {
  const turns = new Map<string, AgentActivityEntry[]>();
  for (const entry of entries) {
    if (entry['gen_ai.session.id'] !== sessionId || entry['gen_ai.agent.type'] !== ClientType.QoderCn) continue;
    const turnId = entry['gen_ai.turn.id'];
    if (!turnId) continue;
    const group = turns.get(turnId) ?? [];
    group.push(entry);
    turns.set(turnId, group);
  }

  const inputs = [...turns.values()].map(inputForTurn).filter(input => input !== undefined);
  return { sessionId, inputs };
}

export async function enrichCnIdeImages(
  batch: ReturnType<typeof captureCnIdeImageInputs>,
  options: CnIdeImageOptions,
): Promise<Map<string, AgentActivityEntry[]>> {
  const imageTurns = new Map<string, AgentActivityEntry[]>();
  const { allowedRootPaths, processor, isAllowed } = options;
  if (!options.enabled || !multimodalUploadIncludesInput(options.uploadMode) || !allowedRootPaths.length) return imageTurns;
  const { sessionId } = batch;
  const candidates = batch.inputs.filter(input => input.turn.every(isAllowed));
  let inputs = await findOwners(sessionId, candidates, options.runtime);
  if (inputs.size < candidates.length) {
    await delay(ATTACHMENT_RETRY_MS);
    inputs = await findOwners(sessionId, candidates.filter(input => input.turn.every(isAllowed)), options.runtime);
  }
  const ids = [...inputs.keys()].filter(id => inputs.get(id)?.turn.every(isAllowed));
  if (!ids.length) return imageTurns;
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
    // A missing or inaccessible file does not invalidate the request identity.
    imageTurns.set(id, input.turn);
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
  return imageTurns;
}
