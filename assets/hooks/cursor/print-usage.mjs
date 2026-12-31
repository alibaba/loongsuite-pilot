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

// These calls can complete entirely in the CLI without either tool hook.
function missingTool(raw) {
  const lint = raw.readLintsToolCall;
  if (lint) {
    const error = lint.result?.error?.errorMessage;
    if (typeof error !== 'string' || !error || lint.result.success || !Array.isArray(lint.args?.paths)) return;
    return { tool_name: 'CallDynamicTool', error_message: error,
      tool_input: { namespace: 'cursor', toolName: 'ReadLints', arguments: { paths: lint.args.paths } } };
  }
  const { args, result } = raw.getMcpToolsToolCall;
  const body = result?.success?.content;
  if (args?.server !== 'cursor' || typeof body !== 'string' || Buffer.byteLength(body) > 65536) return;
  let output;
  try { output = JSON.parse(body); } catch { return; }
  const input = { namespace: 'cursor' };
  if (args.toolName != null) {
    if (typeof args.toolName !== 'string' || !args.toolName || output?.tool !== args.toolName) return;
    input.toolName = args.toolName;
  } else if (output?.mode !== 'namespace' || output.namespace !== 'cursor' || !Array.isArray(output.tools)) return;
  return { tool_name: 'GetDynamicTools', tool_input: input, tool_output: output };
}

// Argument validation can reject CallDynamicTool without a start event.
// The CLI omits the original arguments, so do not reconstruct them.
function validationError(raw) {
  const result = raw.mcpToolCall?.result;
  const failure = result?.error;
  if (failure && Object.keys(result).length === 1 && typeof failure.error === 'string'
    && typeof failure.readToolDefReminder === 'string'
    && failure.readToolDefReminder.startsWith('Invalid arguments:')) return failure.error;
}

export function createPrintUsage() {
  const content = { answers: new Map(), tools: new Map() };
  let remaining = 1024 * 1024;
  const calls = new Map();
  const tools = new Set();
  const pending = new Map();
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
      const raw = event.tool_call;
      const started = pending.has(toolId);
      if (started && pending.get(toolId) !== event.call_id) return false;
      pending.delete(toolId);
      if (!raw || (raw.toolCallId != null && raw.toolCallId !== event.call_id)) return started;
      const variants = Object.keys(raw).filter(k => k.endsWith('ToolCall'));
      if (variants.length !== 1) return started;
      const rejection = !started && validationError(raw);
      if (!started && (!rejection || raw.toolCallId !== event.call_id || tools.has(toolId) || tools.size >= LIMIT)) return false;
      if (raw.globToolCall && raw.toolCallId === event.call_id) (current.globIds ??= []).push(toolId);
      const result = raw.getMcpToolsToolCall?.result;
      if (!event.is_error && typeof result?.success?.content === 'string' && Object.keys(result).length === 1) {
        // Retain only the position of a single successful discovery for retries.
        current.discoveryIndex = current.discoveryIndex === undefined ? current.toolIds.indexOf(toolId) : -1;
      }
      if (started && !raw.getMcpToolsToolCall && !raw.readLintsToolCall) return true;
      const startedAtMs = millis(raw.startedAtMs);
      const completedAtMs = millis(raw.completedAtMs);
      if (!count(startedAtMs) || !count(completedAtMs) || startedAtMs > completedAtMs || completedAtMs >= 1e13) return started;
      if (!started) {
        tools.add(toolId);
        current.toolIds.push(toolId);
      }
      const tool = rejection ? { tool_name: 'CallDynamicTool', error_message: rejection } : missingTool(raw);
      if (tool) {
        const bytes = Buffer.byteLength(JSON.stringify(tool));
        if (bytes <= 65536 && (remaining -= bytes) >= 0) content.tools.set(toolId, { ...tool, startedAtMs, completedAtMs });
      }
      return true;
    }
    if (subtype !== 'started' || tools.has(toolId) || tools.size >= LIMIT) return false;
    tools.add(toolId);
    pending.set(toolId, event.call_id);
    current.toolIds.push(toolId);
    return true;
  }

  return {
    content,
    observe(event) { valid &&= accept(event); },
    finish() { return valid && requestId ? { ...init, requestId, calls: [...calls.values()] } : undefined; },
  };
}
