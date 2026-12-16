// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import { compressionFields, compressionSummaryFields } from '../../plugins/shared/context-compression.mjs';
import { __internal as legacy } from './transcript-parser.mjs';

const ns = value => Array.isArray(value) && value.length === 2
  ? String(BigInt(value[0]) * 1000000000n + BigInt(value[1])) : '';
const iso = value => value ? new Date(Number(BigInt(value) / 1000000n)).toISOString() : '';
const id = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const scopedId = (event, value) => JSON.stringify([event.agentId ?? null, value]);

// Background completion notifications insert a read into the model's context.
// A model can also explicitly request these tools. Require the linked notification
// and matching target, never infer a synthetic call from a missing model alone.
function notificationRead(message, notifications) {
  const d = message.data;
  if (message.agentId || !d || d.model || d.apiCallId || d.turnId != null ||
      d.content || d.reasoningText || d.toolRequests?.length !== 1) return;
  const read = d.toolRequests[0];
  const kind = notifications.get(message.parentId);
  if (!kind || !read?.toolCallId) return;
  if (kind.type === 'shell_completed' && kind.shellId && kind.shellId === read.arguments?.shellId &&
      (read.name === 'read_bash' || read.name === 'read_powershell')) return read;
  if (kind.type === 'agent_idle' && kind.agentId && kind.agentId === read.arguments?.agent_id &&
      read.name === 'read_agent') return read;
}

// The completion's pre/post estimates are on the same basis. currentTokens at
// start, tokenLimit (a prompt budget), and the summarizer's usage are distinct.
function indexCompactions(history, sessionId, turn) {
  const starts = new Map();
  const records = [];
  const installed = new Map();
  let checkpoint;
  for (const event of history) {
    if (event.agentId) continue;
    if (event.type === 'assistant.message' && checkpoint) installed.set(event, checkpoint);
    const d = event.data;
    const attempt = d?.compactionAttemptId;
    if (typeof attempt !== 'string' || !attempt || typeof event.timestamp !== 'string') continue;
    const time = Date.parse(event.timestamp);
    if (!Number.isSafeInteger(time) || time < 0) continue;
    if (event.type === 'session.compaction_start') {
      starts.set(attempt, starts.has(attempt) ? null : time);
      continue;
    }
    if (event.type !== 'session.compaction_complete') continue;
    const startedAt = starts.get(attempt);
    starts.delete(attempt);
    if (startedAt == null || time <= startedAt || typeof d.success !== 'boolean') continue;
    const applied = d.success && (d.outcome === 'applied' || d.outcome == null);
    const status = applied ? 'success' : d.success ? 'skipped' : 'error';
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    const usage = d.compactionTokensUsed;
    const record = {
      'event.id': id(`${turn}:compaction:${attempt}`), 'user.id': '',
      'gen_ai.session.id': sessionId, 'gen_ai.agent.type': 'copilot',
      time_unix_nano: legacy.isoToUnixNanos(event.timestamp),
      ...compressionFields({ id: attempt, startedAt, endedAt: time, status,
        tokensBefore: count(d.preCompactionTokens), tokensAfter: applied ? count(d.postCompactionTokens) : undefined,
        countingScope: 'active_context', comparable: applied,
        countingMethod: d.tokenAccountingBasis === 'local_full_context_estimate' ? 'native_estimate' : 'copilot_native',
        trigger: typeof d.trigger === 'string' ? d.trigger : undefined }),
      ...(applied ? compressionSummaryFields(d.summaryContent) : {}),
    };
    if (count(usage?.inputTokens) !== undefined) record['agent.copilot.compaction.input_tokens'] = usage.inputTokens;
    if (count(usage?.outputTokens) !== undefined) record['agent.copilot.compaction.output_tokens'] = usage.outputTokens;
    if (applied) {
      record['gen_ai.context.version'] = `${sessionId}:compaction:${attempt}`;
      record['gen_ai.context.replacement.boundary'] = 'replace';
      checkpoint = { attempt, summary: record['gen_ai.context.summary'], version: record['gen_ai.context.version'], end: record.time_unix_nano,
        blocking: d.execution === 'turn_blocking' };
    }
    records.push(record);
  }
  return { records, installed };
}

// Events are in transcript order (stamp, rowid). Bind each record as it arrives:
// both a nested agent and a later run of the same agent can restart at turn 0.
function indexSteps(history) {
  const starts = new Map();
  const owners = new Map();
  const notifications = new Map();
  const reads = new Map();
  const messages = [];
  for (const event of history) {
    const {type, data, agentId} = event;
    if (type === 'system.notification' && event.id && !agentId) {
      notifications.set(event.id, data?.kind);
    }
    if (data?.turnId != null) {
      const turnId = String(data.turnId);
      const key = scopedId(event, turnId);
      if (type === 'assistant.turn_start') {
        const step = !agentId && !starts.has(key) ? turnId : id(`${key}:${event.id}`);
        starts.set(key, { step, start: event });
      }
      owners.set(event, starts.get(key) ?? { step: agentId ? id(key) : turnId });
    }
    if (type !== 'assistant.message') continue;
    const read = notificationRead(event, notifications);
    if (read) reads.set(read.toolCallId, event);
    else messages.push(event);
  }
  return { owners, reads, messages };
}

/** Return complete, independently checkpointable interactions. No observation-time closure. */
export function parseInteractions(events, spans = [], { requireOtel = false } = {}) {
  const session = events.find(e => e.type === 'session.start');
  const sessionId = session?.data?.sessionId;
  if (!sessionId) return [];
  spans = spans.filter(s => s.type === 'span' && s.attributes?.['gen_ai.conversation.id'] === sessionId);
  const groups = new Map();
  let active;
  for (const e of events) {
    if (e.type === 'session.shutdown') continue;
    const explicit = e.data?.interactionId;
    if (explicit) active = explicit;
    // Old transcripts may lack interactionId. User event identity is the boundary,
    // never the round-trip turnId, which resets on every user interaction.
    if (!explicit && e.type === 'user.message' && !e.agentId) active = e.id;
    if (!active) continue;
    if (!groups.has(active)) groups.set(active, []);
    groups.get(active).push(e);
  }
  const batches = [];
  for (const [interaction, history] of groups) {
    const { owners, reads, messages } = indexSteps(history);
    const chats = spans.filter(s => s.attributes?.['gen_ai.operation.name'] === 'chat'
      && s.attributes['github.copilot.interaction_id'] === interaction);
    const traceIds = new Set(chats.map(s => s.traceId));
    const root = spans.find(s => s.attributes?.['gen_ai.operation.name'] === 'invoke_agent'
      && traceIds.has(s.traceId) && !s.parentSpanId);
    const abort = history.find(e => e.type === 'abort' && !e.agentId);
    const finalMessage = messages.findLast(e => !e.agentId);
    const lastEnd = history.findLast(e => e.type === 'assistant.turn_end' && !e.agentId);
    const transcriptClosed = Boolean(abort || (finalMessage && !finalMessage.data?.toolRequests?.length
      && lastEnd && history.indexOf(lastEnd) > history.indexOf(finalMessage)
      && lastEnd.timestamp >= finalMessage.timestamp));
    if (requireOtel && !root) continue;
    if (!transcriptClosed && root?.status?.code !== 2) continue;
    // Root may reach disk before transcript messages. Wait rather than checkpoint
    // a half-correlated interaction. Failed calls legitimately have no message.
    if (requireOtel && chats.some(c => c.status?.code !== 2 && !messages.some(m => m.data?.apiCallId === c.attributes['gen_ai.response.id']))) continue;
    if (requireOtel && messages.some(m => !chats.some(c => c.attributes['gen_ai.response.id'] === m.data?.apiCallId))) continue;
    const trace = id(`copilot:${sessionId}:${interaction}`);
    const turn = `copilot:${sessionId}:${interaction}`;
    const entries = history.filter(e => e.type === 'user.message' && !e.agentId && typeof e.data?.content === 'string').map(e => ({
      'event.name': 'other', 'event.id': id(`${turn}:input:${e.id}`), 'user.id': '',
      'gen_ai.session.id': sessionId, 'gen_ai.agent.type': 'copilot',
      time_unix_nano: legacy.isoToUnixNanos(e.timestamp),
      'gen_ai.input.messages': JSON.stringify([{role:'user',parts:[{type:'text',content:e.data.content}]}]),
    }));
    const compactions = indexCompactions(history, sessionId, turn);
    entries.push(...compactions.records);
    const scoped = records => records.map(r => {
      const result = { ...r, trace_id: trace, 'gen_ai.turn.id': turn,
        'gen_ai.copilot.interaction.id': interaction, 'gen_ai.copilot.source': 'hybrid-v2' };
      delete result['gen_ai.turn.start']; delete result['gen_ai.turn.end'];
      return result;
    });
    const apiMessages = new Map();
    for (const m of messages) {
      const key = m.data?.apiCallId || m.data?.messageId || m.id;
      if (!apiMessages.has(key)) apiMessages.set(key, []);
      apiMessages.get(key).push(m);
    }
    // Failed provider calls can exist only in OTel. Preserve them without inventing output.
    for (const c of chats) if (!apiMessages.has(c.attributes['gen_ai.response.id']) && c.status?.code === 2)
      apiMessages.set(c.attributes['gen_ai.response.id'] || c.spanId, []);
    const calls = [...apiMessages].map(([apiId, ms]) => {
      const c = chats.find(s => s.attributes['gen_ai.response.id'] === apiId || s.spanId === apiId);
      const a = c?.attributes || {};
      const owner = owners.get(ms[0]);
      const step = owner?.step ?? String(a['github.copilot.turn_id'] ?? apiId);
      const start = owner?.start;
      const model = a['gen_ai.response.model'] || ms[0]?.data?.model || a['gen_ai.request.model'] || '';
      let startNs = ns(c?.startTime) || legacy.isoToUnixNanos(start?.timestamp || ms[0]?.timestamp);
      const endNs = ns(c?.endTime) || legacy.isoToUnixNanos(ms.at(-1)?.timestamp);
      const checkpoint = compactions.installed.get(ms[0]);
      // A blocking rewrite can run inside turn_start before the actual chat.
      // Only refine inferred timing. Preserve a native provider span verbatim.
      if (checkpoint?.blocking && !c && startNs && endNs && BigInt(startNs) < BigInt(checkpoint.end)
        && BigInt(checkpoint.end) < BigInt(endNs)) startNs = checkpoint.end;
      // Native clocks describe span timing; transcript clocks order message evidence.
      const transcriptStartNs = legacy.isoToUnixNanos(start?.timestamp || ms[0]?.timestamp);
      const inputCutoff = transcriptStartNs && (!startNs || BigInt(transcriptStartNs) > BigInt(startNs))
        ? transcriptStartNs : startNs;
      return { apiId, ms, c, a, step, start, model, startNs, endNs, inputCutoff };
    }).filter(call => call.startNs && call.endNs)
      .sort((a, b) => BigInt(a.inputCutoff) < BigInt(b.inputCutoff) ? -1 : BigInt(a.inputCutoff) > BigInt(b.inputCutoff) ? 1 : 0);
    const consumedInputs = new Set();
    const toolSteps = new Map();
    for (const { apiId, ms, c, a, step, start, model, startNs, endNs, inputCutoff } of calls) {
      for (const message of ms) {
        if (!Array.isArray(message.data?.toolRequests)) continue;
        for (const request of message.data.toolRequests) {
          if (request?.toolCallId) toolSteps.set(scopedId(message, request.toolCallId), { step, model });
        }
      }
      const input = [];
      const checkpoint = compactions.installed.get(ms[0]);
      const afterRewrite = checkpoint && BigInt(startNs) >= BigInt(checkpoint.end);
      // Transcript messages are incremental evidence, not a snapshot of the
      // model's full (possibly compacted) context. Emit each fragment once per
      // interaction; the converter accumulates request deltas across its steps.
      let beforeStart = Boolean(start);
      for (const e of history) {
        if (e === ms[0]) break;
        if (e === start) beforeStart = false;
        if (consumedInputs.has(e) || e.agentId !== ms[0]?.agentId) continue;
        const when = legacy.isoToUnixNanos(e.timestamp);
        // Copilot inserts background results just AFTER turn_start, before
        // the actual model response. Keep both halves, even at equal timestamps.
        // Without a transcript response to stop the scan, respect the native cutoff.
        const injected = ms.length > 0 && !e.agentId && (e.type === 'assistant.message'
          ? reads.get(e.data?.toolRequests?.[0]?.toolCallId) === e
          : e.type === 'tool.execution_complete' && reads.has(e.data?.toolCallId));
        if (!when || (!injected && !beforeStart && BigInt(when) >= BigInt(inputCutoff))) continue;
        if (afterRewrite && BigInt(when) <= BigInt(checkpoint.end)) {
          consumedInputs.add(e);
          continue;
        }
        if (e.type === 'system.message' || e.type === 'user.message') {
          if (typeof e.data?.content === 'string') input.push({role:e.type === 'system.message' ? 'system' : 'user',parts:[{type:'text',content:e.data.content}]});
        } else if (e.type === 'assistant.message') {
          input.push({role:'assistant',parts:legacy.buildAssistantOutputParts(e.data).parts});
        } else if (e.type === 'tool.execution_complete' && e.data?.toolCallId) {
          input.push({role:'tool',parts:[{type:'tool_call_response',id:e.data.toolCallId,response:e.data.result ?? null}]});
        }
        consumedInputs.add(e);
      }
      const llm = ms.length ? legacy.buildMergedLlmSpan(sessionId, trace, step, ms, start, null, model, null, null, null) : {
        'event.name': 'llm.response', 'user.id': '', 'gen_ai.session.id': sessionId,
        'gen_ai.agent.type': 'copilot', 'gen_ai.step.id': step,
        'gen_ai.request.model': model, 'gen_ai.response.model': model,
      };
      llm['event.id'] = id(`${turn}:llm:${apiId}`);
      llm['gen_ai.response.id'] = apiId;
      llm['gen_ai.request.id'] = apiId;
      llm['gen_ai.provider.name'] = a['gen_ai.provider.name'] || legacy.inferProviderName(model);
      llm.time_unix_nano = startNs; llm._merged_end_time_unix_nano = endNs;
      if (c) {
        for (const key of ['input_tokens', 'output_tokens', 'cache_read.input_tokens', 'cache_creation.input_tokens', 'reasoning.output_tokens']) {
          const value = a[`gen_ai.usage.${key}`];
          if (number(value)) llm[`gen_ai.usage.${key}`] = value;
        }
        if (number(llm['gen_ai.usage.input_tokens']) && number(llm['gen_ai.usage.output_tokens']))
          llm['gen_ai.usage.total_tokens'] = llm['gen_ai.usage.input_tokens'] + llm['gen_ai.usage.output_tokens'];
        if (Array.isArray(a['gen_ai.response.finish_reasons'])) llm['gen_ai.response.finish_reasons'] = a['gen_ai.response.finish_reasons'];
        if (c.status?.code === 2) llm['error.type'] = a['error.type'] || 'provider_error';
      }
      const request = {
        'event.name': 'llm.request', 'event.id': id(`${turn}:request:${apiId}`),
        'user.id': '', 'gen_ai.session.id': sessionId, 'gen_ai.agent.type': 'copilot',
        'gen_ai.step.id': step, 'gen_ai.request.id': apiId, 'gen_ai.response.id': apiId,
        'gen_ai.request.model': a['gen_ai.request.model'] || model,
        'gen_ai.provider.name': llm['gen_ai.provider.name'], time_unix_nano: startNs,
        ...(input.length ? { 'gen_ai.input.messages_delta': input } : {}),
      };
      if (afterRewrite) {
        // No post-rewrite input snapshot in events.jsonl. The old conversation
        // must not be accumulated into the new version by the converter.
        request['gen_ai.conversation.compacted'] = true;
        request['gen_ai.context.version'] = checkpoint.version;
        request['gen_ai.context.compress.id'] = checkpoint.attempt;
        request['gen_ai.context.content.availability'] = checkpoint.summary ? 'partial' : 'unavailable';
        if (!checkpoint.sent) {
          checkpoint.sent = true;
          request['gen_ai.context.replacement.boundary'] = 'replace';
          if (checkpoint.summary) {
            input.unshift({ role: 'user', parts: [{ type: 'compaction', id: checkpoint.attempt, content: checkpoint.summary }] });
            request['gen_ai.input.messages_delta'] = input;
          }
        }
      }
      llm.time_unix_nano = endNs;
      entries.push(request, llm);
    }
    for (const start of history.filter(e => e.type === 'tool.execution_start')) {
      const callId = start.data?.toolCallId;
      const complete = history.find(e => e.type === 'tool.execution_complete' &&
        e.agentId === start.agentId && e.data?.toolCallId === callId);
      const tool = spans.find(s => s.attributes?.['gen_ai.operation.name'] === 'execute_tool'
        && s.attributes['gen_ai.tool.call.id'] === callId && traceIds.has(s.traceId));
      // A notification replay is context, not another tool execution. Keep
      // independently observed native spans, errors and ordinary model reads.
      const owner = toolSteps.get(scopedId(start, callId)) ?? owners.get(start);
      if (!owner && !start.agentId && reads.has(callId) && !tool &&
          complete?.data?.success === true && consumedInputs.has(complete)) continue;
      if (!complete && !tool) continue; // no synthetic success for an unfinished tool
      const step = owner?.step ?? callId;
      const model = owner?.model || start.data?.model || '';
      const call = legacy.buildToolCallSpan(sessionId, trace, step, start, complete, model);
      const result = legacy.buildToolResultSpan(sessionId, trace, step, start, complete,
        history.find(e => e.type === 'permission.completed' && e.agentId === start.agentId && e.data?.toolCallId === callId), model);
      if (tool) {
        call.time_unix_nano = ns(tool.startTime); result.time_unix_nano = ns(tool.endTime);
        if (tool.status?.code === 2) { result['gen_ai.tool.success'] = false; result['error.type'] = tool.attributes['error.type'] || 'tool_error'; }
      }
      if (result['gen_ai.tool.success'] === false) result['error.type'] ||= result['error.code'] || 'tool_error';
      entries.push(call, result);
    }
    // One step endpoint per round-trip keeps all child end timestamps visible to
    // the converter; it must not act as an independent interaction boundary.
    for (const step of new Set(entries.map(e => e['gen_ai.step.id']).filter(s => s != null))) {
      const children = entries.filter(e => e['gen_ai.step.id'] === step);
      const end = children.map(e => e._merged_end_time_unix_nano || e.time_unix_nano).reduce((a,b) => BigInt(a)>BigInt(b)?a:b);
      const first = children.reduce((a,b) => BigInt(a.time_unix_nano)<BigInt(b.time_unix_nano)?a:b);
      entries.push(legacy.buildStepSpan(sessionId,trace,step,{id:id(`${turn}:step:${step}`),timestamp:iso(first.time_unix_nano)},null,first['gen_ai.request.model']||'',end));
    }
    const records = scoped(entries);
    if (!records.length) continue;
    records.at(-1)['gen_ai.turn.end'] = true;
    if (root?.status?.code === 2 || abort) records.at(-1)['gen_ai.copilot.interaction.error'] = root?.attributes?.['error.type'] || 'cancelled';
    batches.push({ key: turn, records });
  }
  // A session summary is a log event, not another interaction/LLM. Preserve all
  // models and emit it independently even if every interaction was already sent.
  for (const shutdown of events.filter(e => e.type === 'session.shutdown')) {
    const key = `copilot:${sessionId}:summary:${shutdown.id}`;
    batches.push({ key, records: [{
      'event.name': 'other', 'event.id': id(key), 'user.id': '',
      'gen_ai.agent.type': 'copilot', 'gen_ai.provider.name': '', 'gen_ai.session.id': sessionId,
      'gen_ai.copilot.session_summary': true,
      'gen_ai.session.model_metrics': shutdown.data?.modelMetrics || {},
      'gen_ai.session.total_api_duration_ms': shutdown.data?.totalApiDurationMs,
      time_unix_nano: legacy.isoToUnixNanos(shutdown.timestamp),
    }] });
  }
  return batches;
}
