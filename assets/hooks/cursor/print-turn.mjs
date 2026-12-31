// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import { assembleTurn } from './react-assembler.mjs';
import { cursorVariantFromVersion } from './source-event.mjs';
import { resolveWorkspacePath } from './workspace-context.mjs';

function matchesTools(step, call, verified, nativeIds) {
  const tools = step.filter(r => r['event.name'] === 'tool.call');
  const results = step.filter(r => r['event.name'] === 'tool.result');
  const ids = new Set(tools.map(r => r['gen_ai.tool.call.id']));
  if (ids.size !== tools.length || [...ids].some(id => !id)) return false;
  for (const result of results) if (!ids.delete(result['gen_ai.tool.call.id'])) return false;
  if (ids.size) return false;

  // GetDynamicTools can complete without hooks. Every other tool in the
  // same model call must match both hooks without local-ID substitution.
  if (tools.length !== call.toolIds.length) {
    const discovery = call.toolIds[call.discoveryIndex];
    if (!discovery || !tools.length || tools.length + 1 !== call.toolIds.length) return false;
    const expected = new Set(call.toolIds);
    expected.delete(discovery);
    return tools.every(r => expected.delete(r['gen_ai.tool.call.id'])) && !expected.size;
  }

  const unmatched = tools.filter(r => !call.toolIds.includes(r['gen_ai.tool.call.id']));
  if (!unmatched.length) return true;
  // Shell and MCP hooks can assign a local ID. Only one unmatched pair
  // within an independently identified model call can be resolved.
  const [local] = unmatched;
  return verified && unmatched.length === 1 && !nativeIds.has(local['gen_ai.tool.call.id'])
    && /^(shell$|mcp[._-])/i.test(local['gen_ai.tool.name']);
}

// Require an exact generation match for standalone calls. Parallel discovery
// can also be anchored by a sibling with a native hook ID.
function missingToolEvents(events, calls, tools, boundary, thoughts, captureDefinitions) {
  const extra = [];
  const hooked = new Set(events.map(e => e.tool_use_id));
  for (const call of calls) {
    for (const id of call.toolIds) {
      const source = tools.get(id);
      if (!source || hooked.has(id)) continue;
      if (source.tool_name === 'GetDynamicTools') {
        if (!captureDefinitions || id !== call.toolIds[call.discoveryIndex]) continue;
        if (call.toolIds.length > 1 && !call.toolIds.every(t => t === id || hooked.has(t))) continue;
      }
      if (!thoughts.length && (call.toolIds.length === 1 || source.tool_name !== 'GetDynamicTools')) continue;
      const { startedAtMs, completedAtMs, tool_name, tool_input, tool_output, error_message } = source;
      const tool = { ...boundary, tool_name, tool_use_id: id };
      extra.push(
        { ...tool, hook_event: 'preToolUse', tool_input, _journal_ts: new Date(startedAtMs).toISOString() },
        { ...tool, hook_event: error_message ? 'postToolUseFailure' : 'postToolUse', tool_output, error_message,
          _journal_ts: new Date(completedAtMs).toISOString(), duration_ms: completedAtMs - startedAtMs },
      );
    }
  }
  return extra;
}

/** Match one invocation only. Never seek a similar prompt in session history. */
export function assemblePrintTurn(events, stream, runtimeConfig, content) {
  const { sessionId, requestId, cwd, model, calls } = stream;
  if (!path.isAbsolute(cwd) || !resolveWorkspacePath(events)) return;
  for (const event of events) {
    const workspace = resolveWorkspacePath([event]);
    if (cursorVariantFromVersion(event.cursor_version) !== 'cursor-cli'
      || event.conversation_id !== sessionId || (event.session_id && event.session_id !== sessionId)
      || (workspace && path.resolve(workspace) !== path.resolve(cwd))) return;
  }
  const prompts = events.filter(e => e.hook_event === 'beforeSubmitPrompt');
  const responses = events.filter(e => e.hook_event === 'afterAgentResponse');
  const sessionEnd = events.find(e => e.hook_event === 'sessionEnd');
  const thoughts = events.filter(e => e.hook_event === 'afterAgentThought');
  if (!responses.length && !sessionEnd) return;
  if (prompts.length > 1 || responses.length > 1 || events.filter(e => e.hook_event === 'stop').length > 1) return;
  if (thoughts.length && (thoughts.length !== calls.length
    || thoughts.some((e, i) => e.generation_id !== calls[i].id))) return;

  const boundary = { conversation_id: sessionId, cwd, model };
  const start = { ...boundary, hook_event: 'beforeSubmitPrompt', _journal_ts: events[0]._journal_ts,
    prompt: content?.prompt, ...prompts[0], generation_id: requestId };
  const end = responses[0] ?? { ...boundary, hook_event: 'afterAgentResponse', _journal_ts: sessionEnd._journal_ts };
  const middle = events.filter(e => e !== prompts[0] && e !== responses[0]);
  const policy = runtimeConfig?.agents?.['cursor-cli'] ?? runtimeConfig?.agents?.cursor;
  const options = {
    variant: 'cursor-cli', stopConversationId: sessionId, runtimeConfig,
    printAnswers: content && calls.map(c => content.answers.get(c.id)),
  };
  if (content?.tools.size) {
    const extra = missingToolEvents(middle, calls, content.tools, boundary, thoughts,
      policy?.captureToolDefinitions !== false);
    if (extra.length) {
      const records = matchedRecords([start, ...middle, ...extra, end], options, calls, thoughts, responses.length);
      if (records) {
        const recovered = new Set(extra.map(e => e.tool_use_id));
        for (const row of records) {
          if (recovered.has(row['gen_ai.tool.call.id'])) delete row['agent.cursor.hook_event_name'];
        }
        return records;
      }
    }
  }
  // A clock mismatch in optional tool recovery must not discard verified hook usage.
  return matchedRecords([start, ...middle, end], options, calls, thoughts, responses.length);
}

function matchedRecords(events, options, calls, thoughts, responseCount) {
  // A tool can finish before its thought hook arrives. Order by the verified
  // generation in that case, preserving the native call and result times.
  const nativeIds = new Map();
  for (const [i, call] of calls.entries()) {
    const anchor = thoughts[i] && Date.parse(thoughts[i]._journal_ts);
    for (const id of call.toolIds) nativeIds.set(id, anchor);
  }
  // Cursor reports Glob as Grep in some hooks, even without argument capture.
  const globs = new Set(calls.flatMap(call => call.globIds ?? []));
  const ordered = events.map(e => {
    if (!e.tool_use_id) return e;
    const tool = { ...e };
    if (tool.tool_name === 'Grep' && globs.has(e.tool_use_id)) tool.tool_name = 'Glob';
    const anchor = nativeIds.get(e.tool_use_id);
    // Hook timestamps use whole milliseconds. Break ties only in the sort key.
    if (Date.parse(e._journal_ts) < anchor) tool._printOrder = anchor + 0.5;
    return tool;
  });
  const { records } = assembleTurn(ordered, options);
  const steps = new Map();
  for (const record of records) {
    const id = record['gen_ai.step.id'];
    if (!id) continue;
    if (!steps.has(id)) steps.set(id, []);
    steps.get(id).push(record);
  }
  if (steps.size !== calls.length) return;
  for (const [index, step] of [...steps.values()].entries()) {
    const call = calls[index];
    const response = step.find(r => r['event.name'] === 'llm.response');
    if (!response || !matchesTools(step, call, thoughts.length > 0, nativeIds)) return;
    if (!responseCount && response['agent.cursor.hook_event_name'] === 'afterAgentResponse') {
      response['agent.cursor.hook_event_name'] = 'sessionEnd';
      response['agent.cursor.llm_response_time_source'] = 'session_end';
    }
    // Replace any hook totals on the terminal response, never add them.
    Object.assign(response, call.usage, { 'gen_ai.response.id': call.id });
  }
  return records;
}
