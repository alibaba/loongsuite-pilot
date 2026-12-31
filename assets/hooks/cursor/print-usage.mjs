// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { sanitizeToolCallId } from './source-event.mjs';

const LIMIT = 1024;
const identifier = value => typeof value === 'string' && /^[\w.:-]{1,512}$/.test(value);
// Cursor serializes epoch milliseconds as protobuf int64 strings.
const millis = value => typeof value === 'string' && /^\d{13}$/.test(value) ? Number(value) : value;
const count = value => Number.isSafeInteger(value) && value >= 0;

function tokens(raw) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = raw ?? {};
  if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(count)) return;
  if (reasoningTokens !== undefined && (!count(reasoningTokens) || reasoningTokens > outputTokens)) return;
  // Cursor print mode subtracts both cache counters from inputTokens.
  const input = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (!Number.isSafeInteger(input + outputTokens)) return;
  return {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': outputTokens,
    'gen_ai.usage.cache_read.input_tokens': cacheReadTokens,
    'gen_ai.usage.cache_creation.input_tokens': cacheWriteTokens,
    'gen_ai.usage.total_tokens': input + outputTokens,
    ...(reasoningTokens !== undefined ? { 'gen_ai.usage.reasoning.output_tokens': reasoningTokens } : {}),
  };
}

// The live invocation can fill gaps in hooks. Never serialize these fields
// with usage: a retry may run under a different capture policy.
function visibleText(event) {
  const parts = event.message?.content;
  return Array.isArray(parts)
    ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('')
    : '';
}

export function createPrintUsage() {
  const content = { answers: new Map(), discoveries: new Map() };
  let remaining = 1024 * 1024;
  const calls = new Map();
  const tools = new Set();
  const pending = new Set();
  const totals = {};
  let init, current, requestId;
  let user = false;
  let valid = true;

  function accept(event) {
    if (!event || requestId) return false;
    const { type, subtype, session_id: sessionId, model_call_id: id } = event;
    if (!init) {
      const { cwd, model } = event;
      if (type !== 'system' || subtype !== 'init' || !identifier(sessionId)
        || typeof cwd !== 'string' || cwd.length > 4096 || !cwd.trim()
        || (model !== undefined && (typeof model !== 'string' || model.length > 512))) return false;
      init = { sessionId, cwd, model };
      return true;
    }
    if (sessionId !== init.sessionId) return false;
    if (!user) {
      user = type === 'user';
      if (user) {
        const prompt = visibleText(event);
        if ((remaining -= Buffer.byteLength(prompt)) >= 0) content.prompt = prompt;
      }
      return user;
    }
    if (type === 'interaction_query' || type === 'retry' || type === 'connection') return true;
    if (type === 'result') {
      const summary = tokens(event.usage);
      if (subtype !== 'success' || event.is_error || !identifier(event.request_id)
        || current || !calls.size || !summary) return false;
      for (const key of Object.keys({ ...totals, ...summary })) {
        if ((totals[key] ?? 0) !== (summary[key] ?? 0)) return false;
      }
      requestId = event.request_id;
      return true;
    }
    current ??= { toolIds: [] };
    if (type === 'thinking') return subtype === 'delta' || subtype === 'completed';
    if (!identifier(id) || calls.has(id) || (current.id && current.id !== id) || calls.size >= LIMIT) return false;
    if (type === 'usage') {
      const usage = tokens(event.usage);
      if (!current.id || pending.size || subtype !== 'model_call' || !usage) return false;
      for (const [key, value] of Object.entries(usage)) totals[key] = (totals[key] ?? 0) + value;
      calls.set(id, { ...current, usage });
      current = undefined;
      return true;
    }
    current.id = id;
    if (type === 'assistant') {
      const text = visibleText(event);
      if ((remaining -= Buffer.byteLength(text)) >= 0) content.answers.set(id, (content.answers.get(id) ?? '') + text);
      else content.answers.delete(id);
      return true;
    }
    if (type !== 'tool_call' || event.call_id?.length > 512) return false;
    const toolId = sanitizeToolCallId(event.call_id);
    if (!identifier(toolId)) return false;
    if (subtype === 'completed') {
      if (!pending.delete(toolId)) return false;
      const result = event.tool_call?.getMcpToolsToolCall?.result;
      if (!event.is_error && typeof result?.success?.content === 'string'
        && Object.keys(result).length === 1
        && !Object.keys(event.tool_call).some(k => k !== 'getMcpToolsToolCall' && k.endsWith('ToolCall'))) {
        const startedAtMs = millis(event.tool_call.startedAtMs);
        const completedAtMs = millis(event.tool_call.completedAtMs);
        const body = result.success.content;
        const bytes = Buffer.byteLength(body);
        if (event.tool_call.getMcpToolsToolCall.args?.server === 'cursor' && bytes <= 65536
          && count(startedAtMs) && count(completedAtMs) && startedAtMs <= completedAtMs && completedAtMs < 1e13
          && (remaining -= bytes) >= 0) {
          content.discoveries.set(toolId, { body, startedAtMs, completedAtMs });
        }
        // Retain only the position of a single successful discovery for retries.
        current.discoveryIndex = current.discoveryIndex === undefined ? current.toolIds.indexOf(toolId) : -1;
      }
      return true;
    }
    if (subtype !== 'started' || tools.has(toolId) || tools.size >= LIMIT) return false;
    tools.add(toolId);
    pending.add(toolId);
    current.toolIds.push(toolId);
    return true;
  }

  return {
    content,
    observe(event) { valid &&= accept(event); },
    finish() { return valid && requestId ? { ...init, requestId, calls: [...calls.values()] } : undefined; },
  };
}
