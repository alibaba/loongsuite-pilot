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

// Only fill the hook gap already accepted by matchesTools. Native times
// keep the discovery in its original step, including on resumed sessions.
function discoveryEvents(events, calls, discoveries, boundary) {
  const extra = [];
  const hooked = new Set(events.map(e => e.tool_use_id));
  for (const call of calls) {
    const id = call.toolIds[call.discoveryIndex];
    const source = discoveries.get(id);
    if (!source || hooked.has(id) || call.toolIds.length < 2 || !call.toolIds.every(t => t === id || hooked.has(t))) continue;
    let result;
    try { result = JSON.parse(source.body); } catch { continue; }
    if (result?.mode !== 'namespace' || result.namespace !== 'cursor' || !Array.isArray(result.tools)) continue;
    const tool = { ...boundary, tool_name: 'GetDynamicTools', tool_use_id: id };
    extra.push(
      { ...tool, hook_event: 'preToolUse', tool_input: { namespace: 'cursor' }, _journal_ts: new Date(source.startedAtMs).toISOString() },
      { ...tool, hook_event: 'postToolUse', tool_output: result, _journal_ts: new Date(source.completedAtMs).toISOString(),
        duration_ms: source.completedAtMs - source.startedAtMs },
    );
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
  if (content?.discoveries.size && policy?.captureToolDefinitions !== false) {
    const extra = discoveryEvents(middle, calls, content.discoveries, boundary);
    if (extra.length) {
      const records = matchedRecords([start, ...middle, ...extra, end], options, calls, thoughts.length, responses.length);
      if (records) {
        const recovered = new Set(extra.map(e => e.tool_use_id));
        for (const row of records) {
          if (recovered.has(row['gen_ai.tool.call.id'])) delete row['agent.cursor.hook_event_name'];
        }
        return records;
      }
    }
  }
  // A clock mismatch in optional discovery must not discard verified hook usage.
  return matchedRecords([start, ...middle, end], options, calls, thoughts.length, responses.length);
}

function matchedRecords(events, options, calls, thoughtCount, responseCount) {
  const { records } = assembleTurn(events, options);
  const steps = new Map();
  for (const record of records) {
    const id = record['gen_ai.step.id'];
    if (!id) continue;
    if (!steps.has(id)) steps.set(id, []);
    steps.get(id).push(record);
  }
  if (steps.size !== calls.length) return;
  const nativeIds = new Set(calls.flatMap(call => call.toolIds));
  for (const [index, step] of [...steps.values()].entries()) {
    const call = calls[index];
    const response = step.find(r => r['event.name'] === 'llm.response');
    if (!response || !matchesTools(step, call, thoughtCount > 0, nativeIds)) return;
    if (!responseCount && response['agent.cursor.hook_event_name'] === 'afterAgentResponse') {
      response['agent.cursor.hook_event_name'] = 'sessionEnd';
      response['agent.cursor.llm_response_time_source'] = 'session_end';
    }
    // Replace any hook totals on the terminal response, never add them.
    Object.assign(response, call.usage, { 'gen_ai.response.id': call.id });
  }
  return records;
}
