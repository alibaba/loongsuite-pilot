// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import crypto from 'node:crypto';
import { activeFile, watchPrompt } from './state.mjs';
import { logHookError } from '../shared/error-logger.mjs';

const MAX_LINKS = 128;
const MAX_DEPTH = 16;
const digest = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

// Read only the sidecar at the native, validated agent path. Description,
// timestamps and order of concurrent launches cannot identify a delegation.
export function childMetadata(transcriptPath) {
  try {
    const file = transcriptPath.replace(/\.jsonl$/, '.meta.json');
    const info = fs.lstatSync(file);
    if (info.isFile() && info.size <= 65536) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* Not published yet, or an older CLI. */ }
}

export function incomingFields(child) {
  if (!child) return {};
  return {
    'gen_ai.agent.scope': 'subagent',
    'gen_ai.agent.depth': child.depth,
    'gen_ai.agent.id': child.agentId,
    'gen_ai.agent.name': child.agentName,
    'gen_ai.agent.parent.id': child.parentId,
    'gen_ai.agent.parent.invocation.id': child.invocationId,
    'gen_ai.subagent.parent_tool_call.id': child.callId,
    'agent.pilot.parent.turn.id': child.parentTurn,
    'agent.claude-code.parent_tool_span': child.parentSpan,
  };
}

function audit(source, work, name, body, key = '') {
  const event = { ...source, 'event.name': name, 'event.id': digest(work.invocationId, name, key),
    'gen_ai.agent.invocation.id': work.invocationId, 'gen_ai.agent.peer.id': work.agentId,
    'gen_ai.tool.call.id': work.callId, 'gen_ai.tool.name': work.toolName };
  for (const field of ['span_id', 'parent_span_id', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result',
    'tool.result.status', 'gen_ai.input.messages_delta', 'gen_ai.turn.start', 'gen_ai.turn.end',
    'agent.claude-code.step_complete']) delete event[field];
  const invoke = name === 'gen_ai.agent.invoke';
  if (typeof body === 'string' && body) {
    event[invoke ? 'gen_ai.input.messages' : 'gen_ai.output.messages'] = [
      { role: invoke ? 'user' : 'assistant', parts: [{ type: 'text', content: body }] },
    ];
  }
  return event;
}

function childFromStart(state, parent, callId, resolvePath) {
  const matches = new Set();
  for (const event of state.events ?? []) {
    if (event.type !== 'subagent_start' || !event.agent_id || event.prompt_id !== parent.promptId) continue;
    const file = resolvePath(parent.rootPath, event.agent_id);
    if (file && childMetadata(file)?.toolUseId === callId) matches.add(event.agent_id);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

// One bounded work index per native session. All updates run under its lock.
// A new tool submission to an existing agent is a new work item.
export function recordDelegations(state, parent, turn, records, fresh, resolvePath) {
  const audits = [];
  const sessionId = state.session_id;
  for (const call of turn.llmCalls) {
    for (const block of call.output_content) {
      if (block.type !== 'tool_use' || !['Agent', 'agent', 'Task'].includes(block.name)) continue;
      const id = block.id;
      const detail = call.toolDetails.get(id);
      const source = records.find(r => r['event.name'] === 'tool.call' && r['gen_ai.tool.call.id'] === id);
      if (!source || !detail || typeof id !== 'string' || id.length > 256) continue;
      const invocationId = digest(sessionId, parent.turnId, id);
      const links = state.delegations ??= [];
      let work = links.find(item => item.invocationId === invocationId);
      const agentId = detail.agentId || work?.agentId || childFromStart(state, parent, id, resolvePath);
      if (typeof agentId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(agentId)) continue;
      const transcriptPath = resolvePath(parent.rootPath, agentId);
      if (!transcriptPath || (work && work.agentId !== agentId)) continue;
      if (!work) {
        work = { invocationId, agentId, callId: id, toolName: block.name, parentSpan: source.span_id, parentTurn: parent.turnId,
          parentId: parent.child?.agentId ?? sessionId, depth: (parent.child?.depth ?? 0) + 1,
          agentName: String(detail.agentType || block.input?.subagent_type || 'Subagent').slice(0, 128),
          promptId: parent.promptId };
        if (work.depth > MAX_DEPTH) continue;
        links.push(work);
        if (links.length > MAX_LINKS) links.shift();
        audits.push(audit(source, work, 'gen_ai.agent.invoke', block.input?.prompt));
        try {
          watchPrompt({ sessionId, promptId: parent.promptId, observedAt: Date.now(), transcriptPath,
            context: parent.context, traceId: parent.traceId, cwd: parent.cwd, rootPath: parent.rootPath, child: work });
        } catch (error) {
          // An exhausted child watch budget must never strand the parent Stop.
          logHookError({ agentId: 'claude-code', stage: 'watch_child', errorType: 'registration_failed',
            errorMessage: error?.code || error?.message || 'Cannot register Claude child' });
        }
      }
      for (const entry of fresh) {
        if (entry['gen_ai.tool.call.id'] === id) entry['gen_ai.agent.invocation.id'] = invocationId;
      }
      const result = fresh.find(r => r['event.name'] === 'tool.result' && r['gen_ai.tool.call.id'] === id);
      const accepted = detail.isAsync || detail.status === 'async_launched' || block.input?.run_in_background === true;
      if (result && !work.delivered && (!accepted || detail.isError)) {
        const body = Array.isArray(detail.resultContent)
          ? detail.resultContent.map(part => part?.text).filter(Boolean).join('\n') : detail.resultContent;
        audits.push(audit(result, work, 'gen_ai.agent.result', body));
        work.delivered = true;
        wakePrompt(sessionId, work.invocationId);
      }
    }
  }
  // An asynchronous acceptance is not a delivery. Require an actual native
  // system notification and both IDs in the receiving turn (not user XML).
  const receiver = fresh.find(r => r['event.name'] === 'other');
  if (receiver) for (const notification of turn.notifications ?? []) {
    const matches = state.delegations?.filter(w => w.callId === notification.callId && w.agentId === notification.agentId);
    if (matches?.length !== 1 || matches[0].delivered) continue;
    const work = matches[0];
    const result = audit(receiver, work, 'gen_ai.agent.result', notification.body, notification.uuid);
    result.time_unix_nano = notification.time;
    if (notification.status !== 'completed') result['error.type'] = notification.status;
    audits.push(result);
    work.delivered = true;
    wakePrompt(sessionId, work.invocationId);
  }
  return audits;
}

export function signalChildStop(state, event, replyHash) {
  if (!event.prompt_id || !event.agent_id) return;
  const stop = { promptId: event.prompt_id, agentId: event.agent_id, replyHash };
  state.childStops = [...(state.childStops ?? []), stop].slice(-MAX_LINKS);
  for (const work of state.delegations ?? []) {
    if (work.agentId !== stop.agentId || work.promptId !== stop.promptId) continue;
    wakePrompt(state.session_id, work.invocationId);
  }
}

// Wake the worker when a lifecycle event adds evidence without changing the
// watched transcript. Keep this a metadata-only update under the session lock.
export function wakePrompt(sessionId, key) {
  if (!key) return;
  const file = activeFile(sessionId, key);
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 65536) return;
    const prompt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (prompt.sessionId === sessionId && (prompt.child?.invocationId ?? prompt.promptId) === key) {
      watchPrompt({ ...prompt, stamp: 'changed' });
    }
  } catch { /* Already closed or no transcript yet. */ }
}
