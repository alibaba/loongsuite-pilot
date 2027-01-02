// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * transcript-assembler.mjs — Cursor transcript-driven output assembly.
 *
 * Use Cursor's UTF-8 transcript to avoid GB18030 garbling on Windows
 * and recover completed CLI turns when no hooks were observed.
 *
 * Key design decisions:
 * - Only processes the CURRENT turn (after the second-to-last turn_ended marker)
 * - Tool calls are assigned positionally (transcript has no tool IDs)
 * - Journal provides: tool IDs, token counts, timestamps, model info
 * - Transcript provides: correct UTF-8 text content
 *
 * Known limitation: subagent/child sessions are not handled here. When a turn
 * contains Subagent/Task tool calls, their child session records are not
 * included. The fallback assembleTurn path handles subagents via scanSubagentDir.
 * TODO: Add subagent support in a future iteration.
 */

import crypto from 'node:crypto';
import fs, { constants } from 'node:fs';
import path from 'node:path';
import {
  resolveUserId,
  timestampToUnixNanos,
  applyHookContentPolicy,
  sanitizeObject,
  toJsonValue,
  parseMaybeJson,
  inferProviderName,
} from '../agent-event-normalizer.mjs';
import { cursorWorkspaceFields, resolveWorkspacePath } from './workspace-context.mjs';

// ─── Public API ───

/**
 * Build output records from transcript + journal hook events.
 *
 * @param {string}   transcriptPath - Cursor agent-transcript JSONL path
 * @param {object[]} journalEvents  - All journal events for this turn
 * @param {object}   options        - { runtimeConfig, stopConversationId }
 * @returns {object[]|null}  records, or null to trigger assembleTurn fallback
 */
export function buildCursorRecordsFromTranscript(transcriptPath, journalEvents, options = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;

  const variant = options.variant || 'cursor';
  const isCli = variant === 'cursor-cli';
  const turn = parseCursorTranscript(transcriptPath, isCli);
  if (!turn) return null;

  const stopConversationId = options.stopConversationId;
  const promptEvent = stopConversationId
    ? journalEvents.find(e => e.hook_event === 'beforeSubmitPrompt' && e.conversation_id === stopConversationId)
    : journalEvents.find(e => e.hook_event === 'beforeSubmitPrompt');
  if (!promptEvent) return null;

  return buildTranscriptRecords(turn, journalEvents, promptEvent, options);
}

// A queued hook can arrive after --resume has already appended another prompt.
export function cursorCliPromptMatches(row, messages) {
  const prompt = messages?.[0]?.parts?.[0]?.content;
  return typeof prompt !== 'string' || parseTranscriptEntries([row], true)?.userText === prompt;
}

const MAX_TAIL = 1024 * 1024;
export const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function cliTranscriptDir(cursorDir, workspaceRoot) {
  const slug = workspaceRoot.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return path.join(cursorDir, 'projects', slug, 'agent-transcripts');
}

// Both sessionEnd and polling must identify the same turn, including after --resume.
export async function readCliTurn(file, id, stat, allowOpen = false) {
  if (!stat.isFile() || stat.nlink !== 1 || (process.geteuid && stat.uid !== process.geteuid())) return;
  if (await fs.promises.realpath(file) !== file) return;
  const fd = await fs.promises.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  const start = Math.max(0, stat.size - MAX_TAIL);
  const tail = Buffer.alloc(stat.size - start);
  try {
    const { bytesRead } = await fd.read(tail, 0, tail.length, start);
    const current = await fd.stat();
    if (bytesRead !== tail.length || current.ino !== stat.ino || current.dev !== stat.dev
      || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) return;
  } finally {
    await fd.close();
  }
  const turn = latestTurn(tail, start, allowOpen);
  if (!turn) return;
  const hash = crypto.createHash('sha256').update(file + '\0' + turn.offset).digest('hex').slice(0, 24);
  return { ...turn, turnId: id + ':transcript:' + hash };
}

// A hook can precede turn_ended. Recovery requires a successful terminal row.
function latestTurn(tail, start, allowOpen) {
  const rows = [];
  let end = tail.lastIndexOf(10);
  if (!allowOpen && end !== tail.length - 1) return;
  for (let index = 0; index <= 64 && end > 0; index++) {
    const offset = tail.lastIndexOf(10, end - 1) + 1;
    if (offset === 0 && start !== 0) return;
    const row = JSON.parse(tail.toString('utf8', offset, end));
    if (index === 0 && row?.type === 'turn_ended') {
      if (row.status !== 'success') return;
    } else if (index === 0 && !allowOpen) {
      return;
    } else if (row?.role === 'assistant') {
      rows.push(row);
    } else if (row?.role === 'user' && (allowOpen || rows.length)) {
      return { rows: [row, ...rows.reverse()], offset: start + offset };
    } else {
      return;
    }
    end = offset - 1;
  }
}

// CLI thought IDs are <generation>-<step>-<nonce>. A gap, duplicate or
// mixed generation makes positional attribution unsafe.
export function cliThoughtTurn(events, sessionId) {
  const thoughts = events.filter(e => e.hook_event === 'afterAgentThought');
  let id;
  for (const [i, event] of thoughts.entries()) {
    if (typeof event.generation_id !== 'string') return;
    const match = /^(.+)-(\d+)-[a-z0-9]{4,}$/i.exec(event.generation_id);
    if (!match || Number(match[2]) !== i) return;
    id ??= match[1];
    if (match[1] !== id) return;
  }
  if (SESSION.test(id) && id !== sessionId) return { id, thoughts };
}

export function buildCursorCliTranscriptRecords(entries, sessionId, turnId, cwd, timeMs, runtimeConfig, events = []) {
  const turn = parseTranscriptEntries(entries, true);
  if (!turn?.userText?.trim() || !turn.assistantEntries.some(entry => entry.text || entry.toolUseCount)) return [];
  return buildTranscriptRecords(turn, events, undefined, {
    variant: 'cursor-cli', sessionId, turnId, cwd, timeMs, runtimeConfig,
  });
}

function buildTranscriptRecords(turn, journalEvents, promptEvent, options) {
  const runtimeConfig = options.runtimeConfig || {};
  const variant = options.variant || 'cursor';
  const isCli = variant === 'cursor-cli';
  const transcriptOnly = journalEvents.length === 0;
  const parentConvId = promptEvent?.conversation_id ?? options.sessionId;
  const turnId = promptEvent?.generation_id || options.turnId || parentConvId;
  const startTs = promptEvent ? eventTs(promptEvent) : timestampToUnixNanos(options.timeMs);
  const traceId = deriveTraceId(turnId);
  const userId = resolveUserId({}, runtimeConfig);

  const parentEvents = journalEvents
    .filter(e => e.conversation_id === parentConvId)
    .filter(e => e.hook_event !== 'sessionStart')
    .sort((a, b) => tsMs(a) - tsMs(b));
  const workspacePath = options.cwd ?? resolveWorkspacePath(parentEvents);

  // T5: Resolve model from journal events (afterAgentThought/Response carry real model)
  const model = parentEvents.find(e =>
    e.model && e.model !== 'unknown' && e.model !== ''
  )?.model || promptEvent?.model || (transcriptOnly ? undefined : 'unknown');

  // T2: baseFields includes gen_ai.agent.id
  const baseFields = {
    trace_id: traceId,
    'gen_ai.session.id': parentConvId,
    'gen_ai.turn.id': turnId,
    'gen_ai.agent.type': variant,
    'gen_ai.agent.id': parentConvId,
    'user.id': userId,
    ...cursorWorkspaceFields(variant, workspacePath),
  };

  const records = [];
  const nextEventId = () => !promptEvent ? deriveTraceId(`${turnId}:event:${records.length}`) : crypto.randomUUID();
  const userText = turn.userText || promptEvent?.prompt;

  // Entry event (other): user prompt, no step_id
  if (userText) {
    records.push(applyPolicy({
      time_unix_nano: startTs,
      observed_time_unix_nano: startTs,
      'event.id': nextEventId(),
      'event.name': 'other',
      ...baseFields,
      'gen_ai.provider.name': inferProvider(model),
      'gen_ai.input.messages_delta': [
        { role: 'user', parts: [{ type: 'text', content: userText }] },
      ],
      'gen_ai.turn.start': !promptEvent || undefined,
      'agent.cursor.hook_event_name': promptEvent?.hook_event,
      'agent.cursor.composer_mode': promptEvent?.composer_mode,
    }, runtimeConfig));
  }

  // Build per-step records
  const steps = alignSteps(turn.assistantEntries, parentEvents, turnId);
  // Windows hooks can corrupt non-ASCII text. Only use indexed CLI thoughts
  // for sessionEnd recovery, never to reconstruct the next request.
  const thoughts = isCli && !promptEvent && process.platform !== 'win32'
    ? cliThoughtTurn(parentEvents, parentConvId)?.thoughts : undefined;
  const stopEvent = parentEvents.find(e => e.hook_event === (promptEvent ? 'stop' : 'sessionEnd'));
  const cumulativeInputMessages = [];
  let newMessages = userText
    ? [{ role: 'user', parts: [{ type: 'text', content: userText }] }]
    : [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepId = `${turnId}:s${i + 1}`;
    const isLast = i === steps.length - 1;

    // T2: shared responseId between llm.request and llm.response
    const responseId = !promptEvent ? deriveTraceId(`${stepId}:response`) : crypto.randomUUID();

    // The previous result or thought duration can narrow the request start.
    const previousResult = steps[i - 1]?.toolResults.at(-1);
    let reqTs = startTs;
    if (previousResult) reqTs = eventTs(previousResult);
    else if (step.thoughtEvent?.duration_ms != null) reqTs = timestampToUnixNanos(durationStartMs(step.thoughtEvent));
    else if (i > 0 && step.thoughtEvent) reqTs = eventTs(step.thoughtEvent);

    // llm.request.model from step events
    const stepModel = step.thoughtEvent?.model || step.responseEvent?.model || model;

    cumulativeInputMessages.push(...newMessages);
    const inputMessageDelta = newMessages.map(message => {
      if (isCli || message.role !== 'assistant') return message;
      return { ...message, parts: message.parts.filter(part => part.type === 'tool_call') };
    });
    const inputMessages = transcriptOnly ? [] : cumulativeInputMessages.map(cloneMessage);

    // ── llm.request ──
    const reqSource = step.thoughtEvent || step.responseEvent || promptEvent;
    records.push(applyPolicy({
      time_unix_nano: reqTs,
      observed_time_unix_nano: reqTs,
      'event.id': nextEventId(),
      'event.name': 'llm.request',
      ...baseFields,
      'gen_ai.step.id': stepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': inferProvider(stepModel),
      'gen_ai.request.model': stepModel,
      'gen_ai.input.messages_delta': inputMessageDelta.length > 0
        ? inputMessageDelta.map(cloneMessage)
        : undefined,
      'gen_ai.input.messages': inputMessages.length > 0 ? inputMessages : undefined,
      'agent.cursor.hook_event_name': reqSource?.hook_event,
      'agent.cursor.llm_request_time_source': previousResult ? 'previous_step_end'
        : i === 0 && promptEvent ? 'prompt_submit' : undefined,
    }, runtimeConfig));

    // ── tool.call records ──
    for (const tc of step.toolCalls) {
      // Synthetic entries have no real timestamp — use step request time
      const tcTs = tc._synthetic ? reqTs : eventTs(tc);
      records.push(applyPolicy({
        time_unix_nano: tcTs,
        observed_time_unix_nano: tcTs,
        'event.id': nextEventId(),
        'event.name': 'tool.call',
        ...baseFields,
        'gen_ai.step.id': stepId,
        'gen_ai.tool.name': tc.tool_name,
        'gen_ai.tool.call.id': tc.tool_use_id,
        'gen_ai.tool.call.arguments': toJsonValue(parseMaybeJson(tc.tool_input)),
        'agent.cursor.hook_event_name': transcriptOnly ? undefined : tc.hook_event,
      }, runtimeConfig));
    }

    // ── tool.result records (journal only — transcript has no tool results) ──
    for (const tr of step.toolResults) {
      const isFailure = tr.hook_event === 'postToolUseFailure';
      records.push(applyPolicy({
        time_unix_nano: eventTs(tr),
        observed_time_unix_nano: eventTs(tr),
        'event.id': nextEventId(),
        'event.name': 'tool.result',
        ...baseFields,
        'gen_ai.step.id': stepId,
        'gen_ai.tool.name': tr.tool_name,
        'gen_ai.tool.call.id': tr.tool_use_id,
        'gen_ai.tool.call.result': isFailure ? undefined : toJsonValue(parseMaybeJson(tr.tool_output)),
        'gen_ai.tool.call.duration': tr.duration_ms,
        'tool.result.status': isFailure ? 'failure' : undefined,
        'error.type': isFailure ? (tr.failure_type || 'tool_use_failure') : undefined,
        'error.message': isFailure ? tr.error_message : undefined,
        'agent.cursor.hook_event_name': tr.hook_event,
      }, runtimeConfig));
    }

    // ── llm.response ──
    // T1: finish_reason is 'tool_calls' when this step has tool calls
    const finishReason = step.toolCalls.length > 0 ? 'tool_calls' : (isLast || !transcriptOnly ? 'stop' : undefined);

    // T4: Response timestamp from thoughtEvent or responseEvent
    const respSource = isLast
      ? (step.responseEvent || stopEvent)
      : (step.thoughtEvent || null);
    const respTs = respSource ? eventTs(respSource) : reqTs;

    // CLI transcript text is visible, even when the same step calls a tool.
    const reasoning = thoughts?.length === steps.length ? thoughts[i].text : undefined;
    const normalized = comparableText(reasoning);
    const outputParts = [];
    if (step.text) outputParts.push({ type: isCli || isLast ? 'text' : 'reasoning', content: step.text });
    for (const tc of step.toolCalls) {
      outputParts.push({
        type: 'tool_call',
        id: tc.tool_use_id || null,
        name: tc.tool_name,
        arguments: parseMaybeJson(tc.tool_input),
      });
    }

    const respRecord = applyPolicy({
      time_unix_nano: respTs,
      observed_time_unix_nano: respTs,
      'event.id': nextEventId(),
      'event.name': 'llm.response',
      ...baseFields,
      'gen_ai.step.id': stepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': inferProvider(respSource?.model || stepModel),
      'gen_ai.request.model': respSource?.model || stepModel,
      'gen_ai.response.model': respSource?.model || stepModel,
      'gen_ai.output.messages': [{
        role: 'assistant',
        parts: normalized && normalized !== comparableText(step.text)
          ? [{ type: 'reasoning', content: reasoning }, ...outputParts] : outputParts,
        finish_reason: finishReason,
      }],
      'gen_ai.response.finish_reasons': finishReason ? [finishReason] : undefined,
      'gen_ai.turn.end': !promptEvent && isLast ? true : undefined,
      'agent.cursor.hook_event_name': respSource?.hook_event
        || (!promptEvent ? undefined : isLast ? 'afterAgentResponse' : 'afterAgentThought'),
      'agent.cursor.llm_response_time_source': respSource?.hook_event === 'afterAgentThought'
        ? 'after_agent_thought'
        : respSource?.hook_event === 'afterAgentResponse'
        ? 'after_agent_response'
        : undefined,
    }, runtimeConfig);

    // T3: Only the last step carries real tokens; intermediate steps are set to 0
    // This prevents AGENT span double-counting (EVENT_LOG_TO_TRACE_SPEC §3.4)
    if (isLast) {
      mergeTokens(respRecord, step.responseEvent || stopEvent);
    } else if (promptEvent) {
      respRecord['gen_ai.usage.input_tokens'] = 0;
      respRecord['gen_ai.usage.output_tokens'] = 0;
      respRecord['gen_ai.usage.cache_read.input_tokens'] = 0;
      respRecord['gen_ai.usage.cache_creation.input_tokens'] = 0;
      respRecord['gen_ai.usage.total_tokens'] = 0;
    }

    records.push(respRecord);
    newMessages = !isLast && (step.toolResults.length > 0 || (isCli && outputParts.length > 0))
      ? toolExchangeMessages({ role: 'assistant', parts: outputParts }, step.toolResults, variant)
      : [];
  }

  return records.length > 0 ? records : null;
}

function cloneMessage(message) {
  return JSON.parse(JSON.stringify(message));
}

/** Preserve one complete assistant output, followed by one message per tool result. */
function toolExchangeMessages(assistantToolMessage, toolResults, variant) {
  const calls = Array.isArray(assistantToolMessage?.parts)
    ? assistantToolMessage.parts.filter(part => part?.type === 'tool_call')
    : [];
  const usedResultIndexes = new Set();
  const messages = assistantToolMessage
    ? [cloneMessage(assistantToolMessage)]
    : [];

  for (const call of calls) {
    const resultIndex = toolResults.findIndex((result, index) =>
      !usedResultIndexes.has(index) &&
      typeof call.id === 'string' && call.id.length > 0 &&
      typeof result.tool_use_id === 'string' && result.tool_use_id.length > 0 &&
      result.tool_use_id === call.id
    );
    if (resultIndex >= 0) {
      usedResultIndexes.add(resultIndex);
      const result = toolResults[resultIndex];
      // Only use matched CLI results. Desktop journal text can be lossy on Windows.
      const includeOutput = variant === 'cursor-cli' && result.hook_event === 'postToolUse'
        && call.name === 'Glob';
      messages.push({
        role: 'tool',
        parts: [{
          type: 'tool_call_response',
          id: call.id,
          response: includeOutput ? toJsonValue(parseMaybeJson(result.tool_output)) ?? '' : '',
        }],
      });
    }
  }

  for (let index = 0; index < toolResults.length; index++) {
    if (usedResultIndexes.has(index)) continue;
    messages.push({
      role: 'tool',
      parts: [{
        type: 'tool_call_response',
        id: toolResults[index].tool_use_id || null,
        response: '',
      }],
    });
  }
  return messages;
}

// ─── Transcript Parser ───

// Match the entire CLI envelope once. Tags inside the query are user content.
function cursorCliUserText(text) {
  const query = /^(?:<timestamp>[^<>\r\n]+<\/timestamp>\r?\n)?<user_query>(.*)<\/user_query>\s*$/s.exec(text);
  return query ? query[1].replace(/^\r?\n|\r?\n$/g, '') : text;
}

function parseCursorTranscript(transcriptPath, isCli) {
  try {
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);

    // Collect all turn_ended positions to determine current turn boundaries
    const turnEndedPositions = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry.type === 'turn_ended') turnEndedPositions.push(i);
      } catch {}
    }

    // Determine whether the last line is a turn_ended
    let lastEntry = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try { lastEntry = JSON.parse(lines[i]); break; } catch {}
    }
    const endsWithTurnEnded = lastEntry?.type === 'turn_ended';

    let currentTurnStart, currentTurnEnd;

    if (endsWithTurnEnded && turnEndedPositions.length >= 1) {
      // Current (most recent) turn: from after the previous turn_ended to before last turn_ended
      const lastPos = turnEndedPositions[turnEndedPositions.length - 1];
      const prevPos = turnEndedPositions.length >= 2
        ? turnEndedPositions[turnEndedPositions.length - 2]
        : -1;
      currentTurnStart = prevPos + 1;
      currentTurnEnd = lastPos; // exclusive
    } else {
      // Turn still in progress: from after last turn_ended to EOF
      const lastPos = turnEndedPositions.length > 0
        ? turnEndedPositions[turnEndedPositions.length - 1]
        : -1;
      currentTurnStart = lastPos + 1;
      currentTurnEnd = lines.length;
    }

    const entries = [];
    for (let i = currentTurnStart; i < currentTurnEnd; i++) {
      try { entries.push(JSON.parse(lines[i])); } catch {}
    }
    // CLI --resume can replace the previous turn_ended instead of appending after it.
    const start = isCli ? entries.findLastIndex(row => row?.role === 'user') : -1;
    return parseTranscriptEntries(start > 0 ? entries.slice(start) : entries, isCli);
  } catch {
    return null;
  }
}

function parseTranscriptEntries(entries, isCli) {
  let userText = null;
  const assistantEntries = [];
  for (const entry of entries) {
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    const parts = content.filter(p => p?.type === 'text' && typeof p.text === 'string');
    if (entry.role === 'user') {
      const text = parts
        .map(p => isCli ? cursorCliUserText(p.text) : p.text.replace(/<\/?user_query>\n?/g, '').trim())
        .join('');
      if (text) userText = text;
    } else if (entry.role === 'assistant') {
      const rawText = parts.map(p => p.text).join('');
      const text = comparableText(rawText) ? rawText : null;
      const toolUses = content.filter(p => p?.type === 'tool_use').map(p => ({
        name: typeof p.name === 'string' ? p.name : '',
        input: p.input || {},
      }));
      assistantEntries.push({ text, toolUseCount: toolUses.length, toolUses });
    }
  }
  return userText || assistantEntries.length ? { userText, assistantEntries } : null;
}

function comparableText(text) {
  return typeof text === 'string' ? text.replace(/\[REDACTED\]/g, '').trim() : '';
}

// ─── Step Alignment ───

// Cursor may expose Glob as a Grep hook with an empty pattern and expand
// a bare glob. Never treat a real search as a directory listing.
function toolIdentity(name, input) {
  const file = input?.path ?? input?.file_path;
  let value;
  if (name === 'Read') value = file;
  else if (name === 'Shell') value = input?.command;
  else if (name === 'Glob' || (name === 'Grep' && input?.pattern === '' && input.glob)) {
    const dir = input?.target_directory ?? file ?? '';
    const glob = input?.glob_pattern ?? input?.glob;
    if (typeof dir === 'string' && typeof glob === 'string' && glob) {
      return { name: 'Glob', key: JSON.stringify(['Glob', dir, glob.includes('/') ? glob : '**/' + glob]) };
    }
  } else if (input && typeof input === 'object' && Object.keys(input).length) {
    return { name, key: JSON.stringify([name, input]) };
  }
  return { name, key: typeof value === 'string' && value ? JSON.stringify([name, value]) : undefined };
}

// A Windows hook may omit the input or replace non-ASCII characters. Never
// accept conflicting paths or commands solely because the names match.
function compatibleInput(key, hookKey) {
  if (!key || !hookKey) return true;
  return /[^\x00-\x7f]/.test(key) && /[?\ufffd]/.test(hookKey)
    && key.replace(/[^\x00-\x7f]+/g, '?') === hookKey.replace(/[?\ufffd]+/g, '?');
}

function uniqueIndex(items, key) {
  const index = new Map();
  for (const item of items) {
    const id = key(item);
    if (id) index.set(id, index.has(id) ? null : item);
  }
  return index;
}

// Hook processes can finish out of order or never report. A missing callback
// must not shift the IDs or results of later calls, even across steps.
function matchTools(tools, calls, results, exact = false) {
  const matches = new Map();
  if (!tools.length || !calls.length) return matches;
  const native = tools.map(tool => ({ tool, ...toolIdentity(tool.name, tool.input) }));
  const hooks = calls.map(call => ({ call, ...toolIdentity(call.tool_name, parseMaybeJson(call.tool_input)) }));
  const nativeKeys = uniqueIndex(native, item => item.key);
  const hookKeys = uniqueIndex(hooks, item => item.key);
  const nativeNames = uniqueIndex(native, item => item.name);
  const hookNames = uniqueIndex(hooks, item => item.name);
  const callIds = uniqueIndex(calls, call => call.tool_use_id);
  const resultIds = uniqueIndex(results, result => result.tool_use_id);
  const resultNames = uniqueIndex(results, result => result.tool_name);
  for (const { tool, key, name } of native) {
    const single = nativeNames.get(name) && hookNames.get(name);
    let match = nativeKeys.get(key) && hookKeys.get(key);
    if (!match && !exact && single && single.call.tool_name === tool.name && compatibleInput(key, single.key)) {
      match = single;
    }
    const call = match?.call;
    if (!call || (call.tool_use_id && callIds.get(call.tool_use_id) !== call)) continue;
    let result = resultIds.get(call.tool_use_id);
    // Anonymous results remain anonymous, restricted to a unique tool name.
    const only = single && resultNames.get(call.tool_name);
    if (!result && only && !only.tool_use_id) result = only;
    matches.set(tool, { call, result: result?.tool_name === call.tool_name ? result : undefined });
  }
  return matches;
}

// Enrich hook steps without replacing their timing, reasoning, tool IDs or results.
export function cliProgress(rows, events, prompt) {
  const turn = parseTranscriptEntries(rows, true);
  if (!turn || turn.userText !== prompt) return;
  const entries = turn.assistantEntries;
  const answer = events.find(e => e.hook_event === 'afterAgentResponse')?.text;
  if (!answer || entries.at(-1)?.text !== answer || entries.at(-1).toolUseCount) return;
  const calls = events.filter(e => e.hook_event === 'preToolUse');
  const matches = matchTools(entries.flatMap(entry => entry.toolUses), calls, [], true);
  const progress = new Map();
  for (const { text, toolUses } of entries) {
    if (!text || !toolUses.length) continue;
    const ids = toolUses.map(tool => matches.get(tool)?.call.tool_use_id);
    if (ids.every(Boolean)) progress.set(JSON.stringify(ids.sort()), text);
  }
  return calls => progress.get(JSON.stringify(calls.map(call => call.toolUseId).sort()));
}

function alignSteps(assistantEntries, parentEvents, turnId) {
  const calls = parentEvents.filter(e => e.hook_event === 'preToolUse');
  const results = parentEvents.filter(e => e.hook_event === 'postToolUse' || e.hook_event === 'postToolUseFailure');
  const thoughtEvents = parentEvents
    .filter(e => e.hook_event === 'afterAgentThought')
    .sort((a, b) => tsMs(a) - tsMs(b));
  const responseEvents = parentEvents
    .filter(e => e.hook_event === 'afterAgentResponse')
    .sort((a, b) => tsMs(a) - tsMs(b));

  if (!assistantEntries || assistantEntries.length === 0) {
    return [{
      text: null,
      toolCalls: calls,
      toolResults: results,
      thoughtEvent: thoughtEvents[0] || null,
      responseEvent: responseEvents[0] || null,
    }];
  }

  const matches = matchTools(assistantEntries.flatMap(entry => entry.toolUses), calls, results);
  const steps = [];

  for (let i = 0; i < assistantEntries.length; i++) {
    const entry = assistantEntries[i];
    const isFinal = i === assistantEntries.length - 1;
    const stepToolResults = [];
    const stepToolCalls = entry.toolUses.map((tool, j) => {
      const { call, result } = matches.get(tool) ?? {};
      if (result) stepToolResults.push({ ...result, tool_name: tool.name });
      return {
        ...(call ?? { hook_event: 'preToolUse', tool_use_id: `${turnId}:s${i + 1}:t${j + 1}`, _synthetic: true }),
        tool_name: tool.name,
        tool_input: JSON.stringify(tool.input),
      };
    });
    // The next request starts after the last completion, not the last call.
    stepToolResults.sort((a, b) => tsMs(a) - tsMs(b));

    steps.push({
      text: entry.text,
      toolCalls: stepToolCalls,
      toolResults: stepToolResults,
      // Use hook events only for timing and model. Their text may be duplicated or misencoded.
      thoughtEvent: (!isFinal ? (thoughtEvents[i] || null) : null),
      responseEvent: isFinal ? (responseEvents[0] || null) : null,
    });
  }

  return steps;
}

// ─── Helpers ───

function mergeTokens(rec, ev) {
  if (!ev) return;
  if (ev.input_tokens != null) rec['gen_ai.usage.input_tokens'] = ev.input_tokens;
  if (ev.output_tokens != null) rec['gen_ai.usage.output_tokens'] = ev.output_tokens;
  if (ev.cache_read_tokens != null) rec['gen_ai.usage.cache_read.input_tokens'] = ev.cache_read_tokens;
  if (ev.cache_write_tokens != null) rec['gen_ai.usage.cache_creation.input_tokens'] = ev.cache_write_tokens;
  if (ev.input_tokens != null && ev.output_tokens != null) {
    rec['gen_ai.usage.total_tokens'] = ev.input_tokens + ev.output_tokens;
  }
}

function deriveTraceId(turnId) {
  if (!turnId) return crypto.randomUUID().replace(/-/g, '');
  return crypto.createHash('sha256').update(`cursor:${turnId}`).digest('hex').slice(0, 32);
}

function eventTs(ev) {
  if (ev?._journal_ts) return timestampToUnixNanos(ev._journal_ts);
  return timestampToUnixNanos(new Date());
}

function tsMs(ev) {
  if (ev?._journal_ts) return new Date(ev._journal_ts).getTime();
  return Date.now();
}

function durationStartMs(ev) {
  const endMs = tsMs(ev);
  const durationMs = Number(ev?.duration_ms);
  if (!Number.isFinite(durationMs) || durationMs < 0) return endMs;
  return endMs - durationMs;
}


function inferProvider(model) {
  if (!model) return undefined;
  const provider = inferProviderName({ 'gen_ai.request.model': model, 'gen_ai.agent.type': 'cursor' });
  if (provider === 'unknown' && /composer/i.test(model)) return 'openai';
  return provider;
}

function applyPolicy(record, runtimeConfig) {
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}
