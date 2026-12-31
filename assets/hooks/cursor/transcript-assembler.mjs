// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * transcript-assembler.mjs — Cursor Windows transcript-driven output assembly.
 *
 * Called on stop event (Windows only). Parses Cursor's agent-transcript JSONL
 * which is always valid UTF-8, then aligns with journal hook events to produce
 * correctly structured output records without any GB18030 garbling.
 *
 * Key design decisions:
 * - Only processes the CURRENT turn (after the second-to-last turn_ended marker)
 * - Tool callbacks are aligned by unambiguous tool inputs and result IDs
 * - Journal provides: tool IDs, token counts, timestamps, model info
 * - Transcript provides: correct UTF-8 text content
 *
 * Known limitation: subagent/child sessions are not handled here. When a turn
 * contains Subagent/Task tool calls, their child session records are not
 * included. The fallback assembleTurn path handles subagents via scanSubagentDir.
 * TODO: Add subagent support in a future iteration.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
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

  const turn = parseCursorTranscript(transcriptPath);
  if (!turn) return null;

  const runtimeConfig = options.runtimeConfig || {};
  const stopConversationId = options.stopConversationId;
  const variant = options.variant || 'cursor';

  const promptEvent = stopConversationId
    ? journalEvents.find(e => e.hook_event === 'beforeSubmitPrompt' && e.conversation_id === stopConversationId)
    : journalEvents.find(e => e.hook_event === 'beforeSubmitPrompt');
  if (!promptEvent) return null;

  const parentConvId = promptEvent.conversation_id;
  const turnId = promptEvent.generation_id || parentConvId;
  const traceId = deriveTraceId(turnId);
  const userId = resolveUserId({}, runtimeConfig);

  const parentEvents = journalEvents
    .filter(e => e.conversation_id === parentConvId)
    .filter(e => e.hook_event !== 'sessionStart')
    .sort((a, b) => tsMs(a) - tsMs(b));
  const workspacePath = resolveWorkspacePath(parentEvents);

  // T5: Resolve model from journal events (afterAgentThought/Response carry real model)
  const model = parentEvents.find(e =>
    e.model && e.model !== 'unknown' && e.model !== ''
  )?.model || promptEvent?.model || 'unknown';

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
  const userText = turn.userText || promptEvent.prompt;

  // Entry event (other): user prompt, no step_id
  if (userText) {
    records.push(applyPolicy({
      time_unix_nano: eventTs(promptEvent),
      observed_time_unix_nano: eventTs(promptEvent),
      'event.id': crypto.randomUUID(),
      'event.name': 'other',
      ...baseFields,
      'gen_ai.provider.name': inferProvider(model),
      'gen_ai.input.messages_delta': [
        { role: 'user', parts: [{ type: 'text', content: userText }] },
      ],
      'agent.cursor.hook_event_name': 'beforeSubmitPrompt',
      'agent.cursor.composer_mode': promptEvent.composer_mode,
    }, runtimeConfig));
  }

  // Build per-step records
  const steps = alignSteps(turn.assistantEntries, parentEvents, turnId);
  const stopEvent = parentEvents.find(e => e.hook_event === 'stop');
  const cumulativeInputMessages = userText
    ? [{ role: 'user', parts: [{ type: 'text', content: userText }] }]
    : [];
  let previousAssistantToolMessage = null;
  let prevToolResults = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepId = `${turnId}:s${i + 1}`;
    const isLast = i === steps.length - 1;

    // T2: shared responseId between llm.request and llm.response
    const responseId = crypto.randomUUID();

    // T4: Precise request timestamp
    // s1: prefer thought event duration backtrack (actual LLM start); fallback to prompt time
    // s2+: use end time of previous step's last tool result
    let reqTs;
    if (i === 0) {
      // Use thought event duration to backtrack to LLM start time if available
      // This gives a different (later) timestamp than the 'other' entry event
      reqTs = step.thoughtEvent?.duration_ms != null
        ? timestampToUnixNanos(durationStartMs(step.thoughtEvent))
        : eventTs(promptEvent);
    } else {
      const prevStepLastResult = steps[i - 1].toolResults[steps[i - 1].toolResults.length - 1];
      reqTs = prevStepLastResult
        ? eventTs(prevStepLastResult)
        : (step.thoughtEvent?.duration_ms != null
          ? timestampToUnixNanos(durationStartMs(step.thoughtEvent))
          : eventTs(step.thoughtEvent || promptEvent));
    }

    // llm.request.model from step events
    const stepModel = step.thoughtEvent?.model || step.responseEvent?.model || model;

    const inputMessageDelta = [];
    if (i === 0 && userText) {
      inputMessageDelta.push({
        role: 'user',
        parts: [{ type: 'text', content: userText }],
      });
    }
    if (i > 0 && prevToolResults.length > 0) {
      const exchangeMessages = toolExchangeMessages(
        previousAssistantToolMessage,
        prevToolResults,
        variant,
      );
      const deltaExchangeMessages = exchangeMessages.map(message => {
        if (message.role !== 'assistant') return cloneMessage(message);
        return {
          ...cloneMessage(message),
          parts: message.parts.filter(part => part.type === 'tool_call').map(cloneMessage),
        };
      });
      inputMessageDelta.push(...deltaExchangeMessages);
      cumulativeInputMessages.push(...exchangeMessages.map(cloneMessage));
    }
    const inputMessages = cumulativeInputMessages.map(cloneMessage);

    // ── llm.request ──
    const reqSource = step.thoughtEvent || step.responseEvent || promptEvent;
    records.push(applyPolicy({
      time_unix_nano: reqTs,
      observed_time_unix_nano: reqTs,
      'event.id': crypto.randomUUID(),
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
      'agent.cursor.hook_event_name': reqSource.hook_event,
      'agent.cursor.llm_request_time_source': i === 0
        ? 'prompt_submit'
        : (steps[i - 1].toolResults.length > 0 ? 'previous_step_end' : undefined),
    }, runtimeConfig));

    // ── tool.call records ──
    for (const tc of step.toolCalls) {
      // Synthetic entries have no real timestamp — use step request time
      const tcTs = tc._synthetic ? reqTs : eventTs(tc);
      records.push(applyPolicy({
        time_unix_nano: tcTs,
        observed_time_unix_nano: tcTs,
        'event.id': crypto.randomUUID(),
        'event.name': 'tool.call',
        ...baseFields,
        'gen_ai.step.id': stepId,
        'gen_ai.tool.name': tc.tool_name,
        'gen_ai.tool.call.id': tc.tool_use_id,
        'gen_ai.tool.call.arguments': toJsonValue(parseMaybeJson(tc.tool_input)),
        'agent.cursor.hook_event_name': tc.hook_event,
      }, runtimeConfig));
    }

    // ── tool.result records (journal only — transcript has no tool results) ──
    for (const tr of step.toolResults) {
      const isFailure = tr.hook_event === 'postToolUseFailure';
      records.push(applyPolicy({
        time_unix_nano: eventTs(tr),
        observed_time_unix_nano: eventTs(tr),
        'event.id': crypto.randomUUID(),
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
    const finishReason = step.toolCalls.length > 0 ? 'tool_calls' : 'stop';

    // T4: Response timestamp from thoughtEvent or responseEvent
    const respSource = isLast
      ? (step.responseEvent || stopEvent)
      : (step.thoughtEvent || null);
    const respTs = respSource ? eventTs(respSource) : reqTs;

    // T1: Build output.messages parts: text + tool_call parts for each tool
    // Non-final steps use 'reasoning' type (matches react-assembler afterAgentThought behavior)
    const textPartType = isLast ? 'text' : 'reasoning';
    const outputParts = [];
    if (step.text) outputParts.push({ type: textPartType, content: step.text });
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
      'event.id': crypto.randomUUID(),
      'event.name': 'llm.response',
      ...baseFields,
      'gen_ai.step.id': stepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': inferProvider(respSource?.model || stepModel),
      'gen_ai.request.model': respSource?.model || stepModel,
      'gen_ai.response.model': respSource?.model || stepModel,
      'gen_ai.output.messages': [{
        role: 'assistant',
        parts: outputParts,
        finish_reason: finishReason,
      }],
      'gen_ai.response.finish_reasons': [finishReason],
      'agent.cursor.hook_event_name': respSource?.hook_event
        || (isLast ? 'afterAgentResponse' : 'afterAgentThought'),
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
    } else {
      respRecord['gen_ai.usage.input_tokens'] = 0;
      respRecord['gen_ai.usage.output_tokens'] = 0;
      respRecord['gen_ai.usage.cache_read.input_tokens'] = 0;
      respRecord['gen_ai.usage.cache_creation.input_tokens'] = 0;
      respRecord['gen_ai.usage.total_tokens'] = 0;
    }

    records.push(respRecord);
    const assistantToolParts = outputParts.filter(part => part.type === 'tool_call');
    previousAssistantToolMessage = assistantToolParts.length > 0
      ? { role: 'assistant', parts: outputParts.map(part => cloneMessage(part)) }
      : null;
    prevToolResults = step.toolResults;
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

/**
 * Parse Cursor transcript, returning ONLY the current turn's content.
 *
 * Cursor appends multiple turns to the same file, separated by turn_ended markers.
 * We must filter to the CURRENT turn only (between the last two turn_ended markers).
 */
function parseCursorTranscript(transcriptPath) {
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

    let userText = null;
    const assistantEntries = [];

    for (let i = currentTurnStart; i < currentTurnEnd; i++) {
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }

      if (entry.role === 'user' && entry.message?.content) {
        const parts = entry.message.content.filter(p => p.type === 'text' && p.text);
        const text = parts
          .map(p => p.text.replace(/<\/?user_query>\n?/g, '').trim())
          .filter(Boolean)
          .join('');
        if (text) userText = text;
      }

      if (entry.role === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content.filter(p => p.type === 'text' && p.text);
        const toolUseParts = entry.message.content.filter(p => p.type === 'tool_use');
        const rawText = textParts.map(p => p.text).join('');
        const text = isUsableText(rawText) ? rawText : null;
        // Extract tool_use details: name and input (transcript has no tool IDs)
        const toolUses = toolUseParts.map(p => ({
          name: p.name || '',
          input: p.input || {},
        }));
        assistantEntries.push({ text, toolUses });
      }
    }

    if (!userText && assistantEntries.length === 0) return null;
    return { userText, assistantEntries };
  } catch {
    return null;
  }
}

/** Text is usable if non-empty after stripping [REDACTED] markers */
function isUsableText(text) {
  if (!text || !text.trim()) return false;
  return text.replace(/\[REDACTED\]/g, '').trim().length > 0;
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
    const dir = input?.target_directory ?? file;
    const glob = input?.glob_pattern ?? input?.glob;
    if (typeof dir === 'string' && dir && typeof glob === 'string' && glob) {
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
function matchTools(tools, calls, results) {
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
    if (!match && single && single.call.tool_name === tool.name && compatibleInput(key, single.key)) {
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
      thoughtEvent: !isFinal ? (thoughtEvents[i] || null) : null,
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
  const provider = inferProviderName({ 'gen_ai.request.model': model, 'gen_ai.agent.type': 'cursor' });
  if (provider === 'unknown' && /composer/i.test(model)) return 'openai';
  return provider;
}

function applyPolicy(record, runtimeConfig) {
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}
