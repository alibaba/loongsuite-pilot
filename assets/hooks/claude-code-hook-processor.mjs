#!/usr/bin/env node
// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * claude-code-hook-processor.mjs — Claude Code hook 主分发器 (v2)。
 *
 * 由 claude-code-loongsuite-pilot-hook.sh 调用:
 *   $ node claude-code-hook-processor.mjs <subcommand>
 *
 * v2 重构:
 *   - 只处理 5 个 subcommand: pre-tool-use / stop / stop-failure / subagent-start / subagent-stop
 *   - 纯 transcript 驱动: 时间戳从 transcript record.timestamp 获取
 *   - tool→step 归属: 通过 tool_use_id 从 LLM output_content 匹配到声明方 step
 *   - 不再依赖 alignWithHookEvents / hook 事件累积
 *
 * 字段命名全部使用 ai_event_schema.md 标准 `gen_ai.*` 前缀。
 * finish_reasons 输出为 string[](规范要求 array)。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

import { readStdinJson, isCursorCaller } from './shared/stdin-reader.mjs';
import {
  INITIAL_HASH,
  computeHash,
  shouldLogFullMessages,
  generateTraceId,
  generateSpanId,
  writeJsonlRecords,
} from './shared/event-emitter.mjs';
import { logHookError } from './shared/error-logger.mjs';
import { claimUpstreamContextForTurn, recordUpstreamContextOnce } from './shared/upstream-context.mjs';
import { sharedTraceRuntime } from './shared/trace-context-adapter.mjs';
import {
  sanitizeObject,
  toJsonValue,
  loadHookRuntimeConfig,
  resolveUserId,
  applyHookContentPolicy,
  parseCaptureMessageContent,
} from './agent-event-normalizer.mjs';

import {
  loadState,
  saveState,
  readAndDeleteChildState,
  withStateLock,
  enqueueStop,
  hashStopText,
  hasPendingStop,
  listPendingStops,
  readPendingStop,
} from './claude-code/state.mjs';
import {
  buildBashUpdatedInput,
  consumeToolContext,
  markToolPropagationConsumed,
  readTurnContext,
  reserveToolContext,
  isToolPropagationConsumed,
} from './claude-code/tool-context.mjs';
import {
  parseClaudeTranscript,
} from './claude-code/transcript-parser.mjs';
import {
  convertInputMessages,
  convertOutputMessages,
  mapStopReason,
} from './claude-code/message-converter.mjs';
import {
  agentBaseFieldPatch,
  collectResourceAttributesFromEnv,
  parseSpanAttributesFromEnv,
} from './shared/resource-context.mjs';

// P0 cross-Agent guard: when running inside TRAE-CN (env TRAE_PROJECT_DIR set
// by TRAE's hook executor), skip processing entirely. Without this, a user who
// enables TRAE's "import CLAUDE hooks" switch would have pilot's Claude Code
// hook fire inside TRAE, producing gen_ai.agent.type=claude-code records for
// TRAE sessions — duplicate collection plus wrong Agent attribution
// (see user spec v2 §2.7 / §8.10). fail-open: emit {} and exit so the host
// (TRAE) treats the hook as a no-op pass-through.
if (process.env.TRAE_PROJECT_DIR) {
  process.stdout.write('{}\n');
  process.exit(0);
}

const AGENT_ID = 'claude-code';
const RESOURCE_ATTRIBUTES = collectResourceAttributesFromEnv(process.env, { agentId: AGENT_ID });
const RESOURCE_BASE_FIELD_PATCH = agentBaseFieldPatch(RESOURCE_ATTRIBUTES);
const RESOURCE_ATTRIBUTE_FIELDS = Object.keys(RESOURCE_ATTRIBUTES).length > 0
  ? { resourceAttributes: RESOURCE_ATTRIBUTES }
  : {};
// Caller-supplied span attributes (e.g. multica.*) stamped as top-level record
// fields so the trace flusher can pass matching keys through to span attributes.
const SPAN_ATTRIBUTES = parseSpanAttributesFromEnv(process.env, {
  agentId: AGENT_ID,
  allowInvocationIdentity: true,
});
const RECORD_CONTEXT = {
  resourceBaseFields: RESOURCE_BASE_FIELD_PATCH,
  resourceFields: RESOURCE_ATTRIBUTE_FIELDS,
  spanAttributes: SPAN_ATTRIBUTES,
};
const STOP_TRANSCRIPT_GRACE_MS = 60_000;
const MAX_STOPS_PER_DRAIN = 12;
const DRAIN_BUDGET_MS = 2500;
// Retain recent completion tombstones to ignore delayed duplicate SubagentStop
// events while keeping the persisted session state bounded.
const FINALIZED_SUBAGENT_LIMIT = 128;
let emittedHookResponse = false;

// ─── utilities ───

function nowSec() {
  return Date.now() / 1000;
}

function pilotDataDir() {
  return process.env.LOONGSUITE_PILOT_DATA_DIR || path.join(os.homedir(), '.loongsuite-pilot');
}

function defaultLogDir() {
  return path.join(pilotDataDir(), 'logs', AGENT_ID);
}

function isAgentTool(toolName) {
  return toolName === 'Agent' || toolName === 'agent';
}

/**
 * Resolve a direct subagent transcript at:
 * <parent-directory>/<parent-session>/subagents/agent-<agent-id>.jsonl
 *
 * Returns null when the agent ID cannot be resolved safely inside that directory.
 */
function resolveSubagentTranscriptPath(parentTranscriptPath, agentId) {
  const rawAgentId = String(agentId || '').trim();
  if (
    !rawAgentId
    || rawAgentId.includes('/')
    || rawAgentId.includes('\\')
    || rawAgentId.includes('\0')
  ) return null;

  const safeAgentId = path.basename(rawAgentId).replace(/\.jsonl$/, '');
  if (!safeAgentId || safeAgentId === '.' || safeAgentId === '..') return null;

  const parentSessionId = path.basename(parentTranscriptPath, path.extname(parentTranscriptPath));
  const filename = safeAgentId.startsWith('agent-')
    ? `${safeAgentId}.jsonl`
    : `agent-${safeAgentId}.jsonl`;
  const subagentDir = path.resolve(
    path.dirname(parentTranscriptPath),
    parentSessionId,
    'subagents',
  );
  const transcriptPath = path.resolve(subagentDir, filename);
  const relativePath = path.relative(subagentDir, transcriptPath);
  if (
    !relativePath
    || relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) return null;
  return transcriptPath;
}

function collectSubagentLinks(turn) {
  const links = [];
  for (const llmCall of (turn.llmCalls || [])) {
    for (const block of (llmCall.output_content || [])) {
      if (!block?.id || !isAgentTool(block.name)) continue;
      const detail = llmCall.toolDetails?.get(block.id);
      if (!detail?.agentId) continue;
      links.push({
        agentId: detail.agentId,
        agentName: detail.agentType || block.input?.subagent_type || 'Subagent',
        parentToolCallId: block.id,
        isBackground: block.input?.run_in_background === true
          || detail.status === 'async_launched'
          || detail.isAsync === true,
      });
    }
  }
  return links;
}

// ─── intercept (BUN_OPTIONS preload) data integration ───

const INTERCEPT_STALE_MS = 60 * 60 * 1000; // 1 hour
// Reader-side cap so a runaway session's attempts/ dir cannot grow without
// bound between exports. Enforced by deleting oldest-by-mtime files first, so
// the current turn's freshly written attempts always survive.
const MAX_ATTEMPT_FILES = 500;
const MAX_ATTEMPT_BYTES = 16 * 1024 * 1024; // 16 MiB
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_SPAN_ID = '0'.repeat(16);

function isSpanId(value) {
  return typeof value === 'string' && SPAN_ID_RE.test(value) && value !== ZERO_SPAN_ID;
}

function interceptSessionDir(sessionId) {
  return path.join(pilotDataDir(), 'intercept', AGENT_ID, sessionId);
}

/**
 * Read per-LLM-call intercept records dropped by claude-code-fetch-intercept.mjs.
 * Returns Map<response_id, { ttft_ns, system_instructions, llm_span_id, _file }>.
 * Tracks `_file` so reapInterceptFiles can delete merged records after
 * buildTurnRecords consumes them.
 */
function loadInterceptForSession(sessionId) {
  const out = new Map();
  const dir = interceptSessionDir(sessionId);
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (_) {
      // Corrupt record (preload crashed mid-write): leave the file in place
      // so the stale reaper picks it up later, do not block merging.
      continue;
    }
    if (raw && typeof raw.response_id === 'string' && raw.response_id.length > 0) {
      out.set(raw.response_id, { ...raw, _file: filePath });
    }
  }
  return out;
}

function loadAttemptRecordsForSession(sessionId) {
  const out = [];
  const dir = path.join(interceptSessionDir(sessionId), 'attempts');
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (_) {
      continue;
    }
    if (
      raw?.schema_version === 1
      && typeof raw.attempt_id === 'string'
      && typeof raw.start_time_unix_nano === 'string'
      && /^[0-9]+$/.test(raw.start_time_unix_nano)
      && typeof raw.end_time_unix_nano === 'string'
      && /^[0-9]+$/.test(raw.end_time_unix_nano)
      && ['success', 'http_error', 'network_error'].includes(raw.outcome)
    ) {
      out.push({ ...raw, _file: filePath });
    }
  }
  out.sort((left, right) => {
    const a = BigInt(left.start_time_unix_nano);
    const b = BigInt(right.start_time_unix_nano);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return out;
}

/**
 * Delete intercept files corresponding to response_ids that buildTurnRecords
 * actually merged into emitted events. Files whose response_id was not in
 * the transcript stay on disk (they may belong to a future turn or be
 * stragglers that reapStaleIntercept will clean up).
 */
function reapInterceptFiles(intercept, mergedResponseIds) {
  for (const rid of mergedResponseIds) {
    const data = intercept.get(rid);
    if (!data?._file) continue;
    try { fs.unlinkSync(data._file); } catch (_) {}
  }
}

function reapAttemptFiles(files) {
  for (const file of files) {
    try { fs.unlinkSync(file); } catch (_) {}
  }
}

/**
 * Enforce the reader-side count/byte cap on one attempts/ dir by deleting the
 * oldest-by-mtime files first, so the current turn's fresh attempts survive.
 */
function capAttemptDir(attemptDir) {
  let names;
  try { names = fs.readdirSync(attemptDir); } catch { return; }
  const files = [];
  let totalBytes = 0;
  for (const name of names) {
    const f = path.join(attemptDir, name);
    try {
      const st = fs.statSync(f);
      if (!st.isFile()) continue;
      files.push({ f, mtime: st.mtimeMs, size: st.size });
      totalBytes += st.size;
    } catch (_) {}
  }
  if (files.length <= MAX_ATTEMPT_FILES && totalBytes <= MAX_ATTEMPT_BYTES) return;
  files.sort((a, b) => a.mtime - b.mtime);
  let count = files.length;
  for (const entry of files) {
    if (count <= MAX_ATTEMPT_FILES && totalBytes <= MAX_ATTEMPT_BYTES) break;
    try {
      fs.unlinkSync(entry.f);
      count--;
      totalBytes -= entry.size;
    } catch (_) {}
  }
}

/**
 * Reap one session's intercept dir: drop stale (mtime > 1h) files, enforce the
 * attempts/ cap, then rmdir anything left empty. Fail-open throughout.
 */
function reapSessionDir(dir, now) {
  const attemptDir = path.join(dir, 'attempts');
  let attemptEntries;
  try { attemptEntries = fs.readdirSync(attemptDir); } catch { attemptEntries = []; }
  for (const name of attemptEntries) {
    const f = path.join(attemptDir, name);
    try {
      const st = fs.statSync(f);
      if (now - st.mtimeMs > INTERCEPT_STALE_MS) fs.unlinkSync(f);
    } catch (_) {}
  }
  capAttemptDir(attemptDir);
  try { fs.rmdirSync(attemptDir); } catch (_) {}

  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const f = path.join(dir, name);
    try {
      const st = fs.statSync(f);
      if (st.isFile() && now - st.mtimeMs > INTERCEPT_STALE_MS) fs.unlinkSync(f);
    } catch (_) {}
  }
  try { fs.rmdirSync(dir); } catch (_) {}
}

/**
 * Opportunistic cleanup: drop files in this session's intercept dir whose
 * mtime is older than STALE_MS (1h) and cap the attempts/ dir. Called on every
 * exportSession exit — including the early returns — so GC no longer runs only
 * on the successful path. Also sweeps sibling session dirs, since an abandoned
 * session's files are orphaned once its host process exits.
 */
function reapStaleIntercept(sessionId) {
  const now = Date.now();
  reapSessionDir(interceptSessionDir(sessionId), now);

  const root = path.join(pilotDataDir(), 'intercept', AGENT_ID);
  let sessions;
  try { sessions = fs.readdirSync(root); } catch { return; }
  for (const name of sessions) {
    if (name === sessionId) continue;
    const dir = path.join(root, name);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    reapSessionDir(dir, now);
  }
}

function tryReadStdin() {
  try {
    return readStdinJson();
  } catch (err) {
    logHookError({
      agentId: AGENT_ID,
      stage: 'stdin_parse',
      errorType: 'parse_failed',
      errorMessage: err?.message || String(err),
    });
    return {};
  }
}

function requireSessionId(event, stage = 'cmd') {
  const sid = event && event.session_id;
  if (typeof sid === 'string' && sid.length > 0) return sid;
  logHookError({
    agentId: AGENT_ID,
    stage,
    errorType: 'missing_session_id',
    errorMessage: 'hook stdin lacks session_id; skipping',
  });
  return null;
}

/**
 * ISO8601 字符串转为 time_unix_nano 字符串。
 */
function isoToUnixNanos(isoStr) {
  if (!isoStr) return '0';
  const ms = new Date(isoStr).getTime();
  if (isNaN(ms)) return '0';
  return String(ms) + '000000';
}

// ─── runtime Skill load 辅助 ───

/**
 * 显式 /skill 没有模型生成的 tool_use id。使用 transcript 中稳定字段生成 call id,
 * 使同一条 meta 注入在重放时仍映射为同一个 TOOL span。
 */
function deterministicSkillLoadId(sessionId, promptId, metaUuid, rootPath) {
  const h = crypto
    .createHash('sha256')
    .update([
      sessionId || '',
      promptId || '',
      metaUuid || '',
      rootPath || '',
    ].join('\0'))
    .digest('hex')
    .slice(0, 24);
  return `toolu_skillload_${h}`;
}

function toolPropagationEnabled(runtimeConfig) {
  return runtimeConfig?.upstreamLink?.enabled === true
    && runtimeConfig?.upstreamLink?.propagateToTools === true;
}

function cmdUserPromptSubmit() {
  const event = tryReadStdin();
  if (isCursorCaller(event) || event.agent_id || event.agent_type) return;
  const sessionId = requireSessionId(event, 'user_prompt_submit');
  if (!sessionId || typeof event.prompt !== 'string' || !event.prompt) return;
  const config = loadHookRuntimeConfig(pilotDataDir()).upstreamLink;
  if (!config.enabled || !config.sharedContext) return;
  const shared = sharedTraceRuntime(pilotDataDir());
  if (!shared) return;
  const identity = { agentType: AGENT_ID, sessionId,
    ...(typeof event.prompt_id === 'string' && event.prompt_id ? { turnId: event.prompt_id } : {}),
    inputHash: shared.api.inputHash(event.prompt) };
  const dataDir = pilotDataDir();
  const inheritsEnvironment = !isToolPropagationConsumed(dataDir, sessionId)
    && claimUpstreamContextForTurn({ dataDir, ...identity });
  if (shared.store.findTurn(identity)) return;
  const inherited = inheritsEnvironment ? { traceparent: process.env.TRACEPARENT, tracestate: process.env.TRACESTATE } : {};
  shared.store.bindTurn(identity, inherited, { generate: config.generateTraceWhenMissing, ttlMs: config.ttlMs });
}

function cmdPreToolUse() {
  const event = tryReadStdin();
  if (isCursorCaller(event)) return;
  const sessionId = requireSessionId(event, 'pre_tool_use');
  if (!sessionId) return;

  // v1 policy: only propagate from the main agent's Bash calls.
  if (event.agent_id || event.agent_type) return;
  if (event.tool_name !== 'Bash') return;
  const toolUseId = typeof event.tool_use_id === 'string' ? event.tool_use_id : '';
  if (!toolUseId) return;

  const runtimeConfig = loadHookRuntimeConfig(pilotDataDir());
  if (!toolPropagationEnabled(runtimeConfig)) return;

  const shared = runtimeConfig.upstreamLink.sharedContext ? sharedTraceRuntime(pilotDataDir()) : null;
  const binding = shared?.store.findTurn({ agentType: AGENT_ID, sessionId,
    ...(typeof event.prompt_id === 'string' && event.prompt_id ? { turnId: event.prompt_id } : {}) });
  const context = runtimeConfig.upstreamLink.sharedContext
    ? binding && shared.store.reserveOperation(binding, 'tool', toolUseId)
    : reserveToolContext({
    dataDir: pilotDataDir(),
    sessionId,
    promptId: typeof event.prompt_id === 'string' ? event.prompt_id : '',
    toolUseId,
    traceparent: process.env.TRACEPARENT,
    tracestate: process.env.TRACESTATE,
    generateTraceWhenMissing: runtimeConfig.upstreamLink.generateTraceWhenMissing === true,
  });
  const updatedInput = buildBashUpdatedInput(event.tool_input, {
    ...(context || {}),
    resourceAttributes: process.env.LOONGSUITE_PILOT_RESOURCE_ATTRIBUTES,
  });
  if (!updatedInput) return;

  emittedHookResponse = true;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput,
    },
  })}\n`);
}

function skillAttributes(skillLoad, fallbackName) {
  const name = skillLoad?.name
    || (typeof fallbackName === 'string' ? fallbackName.trim().replace(/^\/+/, '') : null);
  const id = skillLoad?.id || name;
  return {
    ...(name ? { 'gen_ai.skill.name': name } : {}),
    ...(id ? { 'gen_ai.skill.id': id } : {}),
  };
}

function skillLoadTimesAtLlmEnd(llmEndTimestamp) {
  const minDurationNanos = 1_000_000n; // converter uses millisecond start/end times
  let call = BigInt(isoToUnixNanos(llmEndTimestamp));
  if (call === 0n) call = BigInt(Date.now()) * 1_000_000n;
  const result = call + minDurationNanos;

  return { call: String(call), result: String(result) };
}

function syntheticSkillCallPart(skill) {
  return {
    type: 'tool_call',
    id: skill.callId,
    name: 'load_skill',
    arguments: { skill: skill.name },
  };
}

function syntheticSkillResultMessage(skill) {
  return {
    role: 'tool',
    parts: [{
      type: 'tool_call_response',
      id: skill.callId,
      response: { success: true },
    }],
  };
}

function appendSyntheticSkillCalls(outputMessages, syntheticSkills) {
  const assistant = outputMessages.find((message) => message.role === 'assistant');
  if (!assistant) return outputMessages;
  assistant.parts = Array.isArray(assistant.parts) ? assistant.parts : [];
  const existingIds = new Set(assistant.parts
    .filter((part) => part.type === 'tool_call')
    .map((part) => part.id));
  for (const skill of syntheticSkills) {
    if (!existingIds.has(skill.callId)) assistant.parts.push(syntheticSkillCallPart(skill));
  }
  return outputMessages;
}

function injectSyntheticSkillHistory(inputMessages, firstOutputMessages, syntheticSkills) {
  if (syntheticSkills.length === 0) return inputMessages;
  const firstAssistant = firstOutputMessages.find((message) => message.role === 'assistant');
  if (!firstAssistant) return inputMessages;

  const nativeCallIds = new Set((firstAssistant.parts || [])
    .filter((part) => part.type === 'tool_call')
    .map((part) => part.id)
    .filter(Boolean));
  let assistantIndex = inputMessages.findIndex((message) => {
    if (message.role !== 'assistant') return false;
    const ids = new Set((message.parts || [])
      .filter((part) => part.type === 'tool_call')
      .map((part) => part.id)
      .filter(Boolean));
    return nativeCallIds.size > 0 && [...nativeCallIds].every((id) => ids.has(id));
  });
  if (assistantIndex < 0) {
    const expectedParts = JSON.stringify(firstAssistant.parts || []);
    assistantIndex = inputMessages.findIndex((message) =>
      message.role === 'assistant' && JSON.stringify(message.parts || []) === expectedParts);
  }
  if (assistantIndex < 0) return inputMessages;

  const assistant = inputMessages[assistantIndex];
  assistant.parts = Array.isArray(assistant.parts) ? assistant.parts : [];
  const existingCallIds = new Set(assistant.parts
    .filter((part) => part.type === 'tool_call')
    .map((part) => part.id));
  for (const skill of syntheticSkills) {
    if (!existingCallIds.has(skill.callId)) assistant.parts.push(syntheticSkillCallPart(skill));
  }

  const existingResultIds = new Set(inputMessages
    .flatMap((message) => message.parts || [])
    .filter((part) => part.type === 'tool_call_response')
    .map((part) => part.id));
  const resultMessages = syntheticSkills
    .filter((skill) => !existingResultIds.has(skill.callId))
    .map(syntheticSkillResultMessage);
  let insertAt = assistantIndex + 1;
  while (insertAt < inputMessages.length && inputMessages[insertAt]?.role === 'tool') insertAt++;
  inputMessages.splice(insertAt, 0, ...resultMessages);
  return inputMessages;
}

// ─── cmd handlers ───

async function cmdSubagentStart() {
  const event = tryReadStdin();
  if (isCursorCaller(event)) return;
  const sessionId = requireSessionId(event, 'cmd');
  if (!sessionId) return;

  await withStateLock(sessionId, async () => {
    const state = loadState(sessionId);
    if (!state.transcript_path && event.transcript_path) {
      state.transcript_path = event.transcript_path;
    }
    if (!state.cwd && event.cwd && typeof event.cwd === 'string') {
      state.cwd = event.cwd;
    }
    state.events = state.events || [];
    state.events.push({
      type: 'subagent_start',
      timestamp: nowSec(),
      subagent_session_id: event.subagent_session_id || '',
      agent_id: event.agent_id || '',
      agent_type: event.agent_type || '',
    });
    saveState(sessionId, state);
  });
}

async function cmdSubagentStop() {
  const event = tryReadStdin();
  if (isCursorCaller(event)) return;
  const sessionId = requireSessionId(event, 'cmd');
  if (!sessionId) return;

  await withStateLock(sessionId, async () => {
    const state = loadState(sessionId);
    if (!state.transcript_path && event.transcript_path) {
      state.transcript_path = event.transcript_path;
    }
    if (!state.cwd && event.cwd && typeof event.cwd === 'string') {
      state.cwd = event.cwd;
    }

    const agentId = event.agent_id || event.subagent_session_id || '';
    const childSid = event.subagent_session_id || 'unknown';
    let childStateSnapshot = null;
    if (childSid && childSid !== 'unknown' && childSid !== sessionId) {
      childStateSnapshot = readAndDeleteChildState(childSid);
    }

    state.completed_subagents = state.completed_subagents || {};
    const finalizedSubagents = new Set(state.finalized_subagent_ids || []);
    if (agentId && !finalizedSubagents.has(agentId)) {
      state.completed_subagents[agentId] = true;
    }

    state.events = state.events || [];
    const evData = {
      type: 'subagent_stop',
      timestamp: nowSec(),
      subagent_session_id: childSid,
      agent_id: agentId,
      agent_type: event.agent_type || '',
      agent_transcript_path: event.agent_transcript_path || '',
      stop_reason: event.stop_reason || 'end_turn',
      input_tokens: event.usage?.input_tokens || event.input_tokens || 0,
      output_tokens: event.usage?.output_tokens || event.output_tokens || 0,
      cache_read_input_tokens: event.usage?.cache_read_input_tokens || event.cache_read_input_tokens || 0,
      cache_creation_input_tokens: event.usage?.cache_creation_input_tokens || event.cache_creation_input_tokens || 0,
    };
    if (childStateSnapshot && Array.isArray(childStateSnapshot.events) && childStateSnapshot.events.length > 0) {
      evData._child_state = childStateSnapshot;
    }
    state.events.push(evData);

    await finalizePendingSubagentTurns(state);
    saveState(sessionId, state);
  });
}

async function cmdTerminal(eventKind) {
  const event = tryReadStdin();
  if (isCursorCaller(event)) return;
  const sessionId = requireSessionId(event, 'cmd');
  if (!sessionId) return;
  const isFailure = eventKind === 'stop-failure';

  const runtimeConfig = loadHookRuntimeConfig(pilotDataDir());

  const usesSharedContext = runtimeConfig.upstreamLink.enabled && runtimeConfig.upstreamLink.sharedContext;
  // Shared mode claims the inherited context at UserPromptSubmit, before Stop ordering can vary.
  if (!usesSharedContext) recordUpstreamContextOnce({ agentId: AGENT_ID, sessionId, dataDir: pilotDataDir() });
  if (toolPropagationEnabled(runtimeConfig) || usesSharedContext) {
    markToolPropagationConsumed(pilotDataDir(), sessionId);
  }

  const stop = {
    observedAt: Date.now(),
    sessionId,
    transcriptPath: typeof event.transcript_path === 'string' ? event.transcript_path : '',
    cwd: typeof event.cwd === 'string' ? event.cwd : '',
    promptId: typeof event.prompt_id === 'string' ? event.prompt_id : '',
    stopReason: isFailure ? 'error' : (typeof event.stop_reason === 'string' && event.stop_reason || 'end_turn'),
    replyHash: !isFailure && typeof event.last_assistant_message === 'string' && event.last_assistant_message.trim()
      ? hashStopText(event.last_assistant_message)
      : null,
    context: {
      ...RECORD_CONTEXT,
      userId: resolveUserId({}, runtimeConfig),
      contentOff: !parseCaptureMessageContent(runtimeConfig.agents[AGENT_ID]?.captureMessageContent),
    },
  };

  await withStateLock(sessionId, async () => {
    const state = loadState(sessionId);
    stop.transcriptPath ||= state.transcript_path || '';
    const pending = hasPendingStop(pilotDataDir(), sessionId);
    const hasReplyWitness = !event.stop_hook_active && stop.promptId && stop.replyHash
      && path.isAbsolute(stop.transcriptPath);
    let parsed;
    try {
      if (!pending && hasReplyWitness && (!state.transcript_path || state.transcript_path === stop.transcriptPath)) {
        await waitForTranscriptStable(stop.transcriptPath, state.transcript_offset || 0);
        const receipt = readStopTranscript(state, stop);
        if (matchesStopReply(receipt.turn?.llmCalls.at(-1), stop)) {
          parsed = receipt.parsed;
        } else if (!receipt.turn && wasCompletedStop(state, stop, receipt.parsed.sourceIdentity)) {
          return;
        }
      }

      if (pending || (hasReplyWitness && !parsed)) {
        try {
          enqueueStop(pilotDataDir(), stop);
          return;
        } catch (error) {
          logHookError({
            agentId: AGENT_ID, stage: 'enqueue_stop', errorType: 'enqueue_failed',
            errorMessage: error?.code || error?.message || 'pending Stop write failed',
          });
          // A following Stop cannot step over a pending turn's cursor.
          if (pending) return;
        }
      }

      // An on-time transcript still produces its daily hook JSONL here. The
      // collector's deferred reader is only needed when the snapshot is short.
      state.transcript_path ||= stop.transcriptPath;
      if (stop.cwd) state.cwd = stop.cwd;
      state.stop_time = nowSec();
      saveState(sessionId, state);
      await exportSession(
        state,
        stop.stopReason,
        stop.promptId,
        { parsed },
      );
      if (typeof state._next_transcript_offset === 'number') {
        state.transcript_offset = state._next_transcript_offset;
        delete state._next_transcript_offset;
      }
      state.events = [];
      state.stop_time = null;
      if (parsed) {
        state.transcript_identity = parsed.sourceIdentity;
        state.last_completed_prompt_id = stop.promptId;
        state.last_completed_reply_hash = stop.replyHash;
      }
      saveState(sessionId, state);
    } catch (err) {
      logHookError({
        agentId: AGENT_ID,
        stage: isFailure ? 'cmd_stop_failure' : 'cmd_stop',
        errorType: 'export_failed',
        errorMessage: err?.message || String(err),
      });
    }
  });
}

async function cmdStop() {
  return cmdTerminal('stop');
}

async function cmdStopFailure() {
  return cmdTerminal('stop-failure');
}

function matchesStopReply(call, stop) {
  if (stop.stopReason === 'error') return Boolean(call?.api_error);
  if (!call || call.api_error || call.stop_reason === 'tool_use' || call.declaredToolIds.length > 0) return false;
  if (!stop.replyHash) return true;
  const text = call.output_content.filter((part) => part.type === 'text')
    .map((part) => part.text || '').join('');
  return hashStopText(text) === stop.replyHash;
}

function wasCompletedStop(state, stop, sourceIdentity) {
  return sourceIdentity && sourceIdentity === state.transcript_identity
    && stop.promptId && stop.promptId === state.last_completed_prompt_id
    && stop.replyHash && stop.replyHash === state.last_completed_reply_hash;
}

function readStopTranscript(state, stop) {
  const samePath = !state.transcript_path || state.transcript_path === stop.transcriptPath;
  const offset = samePath ? state.transcript_offset || 0 : 0;
  const sourceIdentity = samePath ? state.transcript_identity : undefined;
  const anonymousError = !stop.promptId && stop.stopReason === 'error';
  const boundary = {
    promptId: stop.promptId,
    sourceIdentity,
    firstPrompt: !stop.promptId && offset > 0 && Boolean(sourceIdentity),
  };
  let parsed = parseClaudeTranscript(stop.transcriptPath, offset, boundary);
  const onlyTurn = parsed.turns.length === 1 ? parsed.turns[0] : undefined;
  let turn = stop.promptId && parsed.sawStopPrompt
    ? parsed.turns.find((candidate) => candidate.promptId === stop.promptId)
    : (!stop.promptId || (parsed.unkeyedPromptCount === 1 && !onlyTurn?.promptId) ? onlyTurn : undefined);
  // Preserve the next prompt's bytes even when it has no response yet.
  // Only widen the legacy fallback at a committed cursor on the same
  // source, and never search later prompts for matching reply text.
  const verifiedCursor = offset > 0 && parsed.sourceIdentity === boundary.sourceIdentity;
  const singleLegacyAtStart = offset === 0 && turn && !turn.promptId;
  if (stop.promptId && stop.replyHash && !parsed.sawStopPrompt && parsed.unkeyedPromptCount &&
    parsed.sourceIdentity && (verifiedCursor || singleLegacyAtStart)) {
    const prefix = parseClaudeTranscript(stop.transcriptPath, offset, {
      ...boundary, sourceIdentity: parsed.sourceIdentity, leadingUnkeyedOnly: true,
    });
    const first = prefix.turns[0];
    if (prefix.turns.length === 1 && !first.promptId && (turn || matchesStopReply(first.llmCalls.at(-1), stop))) {
      parsed = prefix;
      turn = first;
    }
  }
  if (anonymousError && !matchesStopReply(turn?.llmCalls.at(-1), stop)) turn = undefined;

  // The synchronous reader has always recovered intervening turns on an
  // established transcript. Keep that behavior up to the confirmed Stop.
  const resumed = offset > 0 && parsed.nextOffset >= offset
    && (!sourceIdentity || sourceIdentity === parsed.sourceIdentity);
  if (turn && !(resumed && parsed.sawStopPrompt)) parsed = { ...parsed, turns: [turn] };
  return { parsed, turn, samePath };
}

async function cmdDrainStops() {
  const deadline = performance.now() + DRAIN_BUDGET_MS;
  const blockedSessions = new Set();
  let attempted = 0;
  for (const item of listPendingStops(pilotDataDir())) {
    if (attempted >= MAX_STOPS_PER_DRAIN || performance.now() >= deadline) break;
    if (blockedSessions.has(item.key)) continue;
    attempted++;
    try {
      const stop = readPendingStop(item);
      if (!stop) {
        logHookError({ agentId: AGENT_ID, stage: 'drain_stop', errorType: 'invalid_stop', errorMessage: item.name });
        fs.rmSync(item.file, { force: true });
        continue;
      }
      await withStateLock(stop.sessionId, async () => {
        if (!fs.existsSync(item.file)) return;
        const state = loadState(stop.sessionId);
        if (state.last_completed_stop === item.name) {
          fs.rmSync(item.file, { force: true });
          return;
        }

        const { parsed, turn, samePath } = readStopTranscript(state, stop);
        if (!turn && samePath && wasCompletedStop(state, stop, parsed.sourceIdentity)) {
          fs.rmSync(item.file, { force: true });
          return;
        }
        const ready = matchesStopReply(turn?.llmCalls.at(-1), stop);
        if (!ready && Date.now() - stop.observedAt < STOP_TRANSCRIPT_GRACE_MS) {
          // Yield this slot so a slow session cannot starve other sessions.
          blockedSessions.add(item.key);
          fs.utimesSync(item.file, new Date(), new Date());
          return;
        }

        if (!ready) {
          logHookError({
            agentId: AGENT_ID, stage: 'drain_stop', errorType: 'transcript_incomplete',
            errorMessage: turn ? 'exporting observed model calls' : 'no attributable model call',
          });
        }
        let output;
        if (turn) {
          state.transcript_path = stop.transcriptPath;
          state.cwd = stop.cwd || state.cwd;
          state.transcript_identity = parsed.sourceIdentity;
          output = await exportSession(state, stop.stopReason, stop.promptId, {
            parsed,
            context: stop.context,
          });
          state.transcript_offset = state._next_transcript_offset;
          delete state._next_transcript_offset;
        }
        state.last_completed_stop = item.name;
        state.last_completed_prompt_id = stop.promptId;
        state.last_completed_reply_hash = stop.replyHash;
        state.stop_time = null;
        state.events = [];
        saveState(stop.sessionId, state, { publish: output?.publish });
        output?.reap();
        fs.rmSync(item.file, { force: true });
      });
    } catch (error) {
      blockedSessions.add(item.key);
      logHookError({
        agentId: AGENT_ID, stage: 'drain_stop', errorType: 'export_failed',
        errorMessage: error?.code || error?.message || 'pending Stop processing failed',
      });
      try { fs.utimesSync(item.file, new Date(), new Date()); } catch {}
    }
  }
}

// ─── transcript 稳定性等待 ───

async function waitForTranscriptStable(transcriptPath, minSize = 0) {
  let prevSize = -1;
  let stableCount = 0;
  for (let i = 0; i < 10; i++) {
    let size = 0;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      break;
    }
    if (size <= minSize) {
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }
    if (size === prevSize) {
      stableCount++;
      if (stableCount >= 2) return;
    } else {
      stableCount = 0;
    }
    prevSize = size;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function sortRecordsByTimestamp(records) {
  records.sort((a, b) => {
    const ta = BigInt(a.time_unix_nano || '0');
    const tb = BigInt(b.time_unix_nano || '0');
    if (ta < tb) return -1;
    if (ta > tb) return 1;
    return 0;
  });
  return records;
}

function cleanRecords(records, runtimeConfig) {
  return records.map((record) =>
    applyHookContentPolicy(sanitizeObject(record) || record, runtimeConfig));
}

function withStopContentPolicy(runtimeConfig, recordContext) {
  if (!recordContext?.contentOff) return runtimeConfig;
  return {
    ...runtimeConfig,
    agents: { ...runtimeConfig.agents, [AGENT_ID]: { captureMessageContent: false } },
  };
}

function extendBackgroundAgentResult(records, link, childRecords) {
  let childEnd = 0n;
  for (const record of childRecords) {
    const timestamp = BigInt(record.time_unix_nano || '0');
    if (timestamp > childEnd) childEnd = timestamp;
  }
  if (childEnd === 0n) return;

  const parentResult = records.find((record) =>
    record['event.name'] === 'tool.result'
    && record['gen_ai.tool.call.id'] === link.parentToolCallId);
  if (!parentResult) return;
  if (BigInt(parentResult.time_unix_nano || '0') < childEnd) {
    parentResult.time_unix_nano = String(childEnd);
  }
}

function buildSubagentRecords({
  parentTranscriptPath,
  parentSessionId,
  parentTraceId,
  parentTurnId,
  link,
  userId,
  cwd,
  intercept,
  attemptContext,
  recordContext,
}) {
  const childTranscriptPath = resolveSubagentTranscriptPath(parentTranscriptPath, link.agentId);
  if (!childTranscriptPath || !fs.existsSync(childTranscriptPath)) {
    return { records: [], mergedResponseIds: new Set(), consumedAttemptFiles: new Set() };
  }

  let childParseResult;
  try {
    childParseResult = parseClaudeTranscript(childTranscriptPath, 0);
  } catch (err) {
    logHookError({
      agentId: AGENT_ID,
      stage: 'subagent_transcript_parse',
      errorType: 'parse_failed',
      errorMessage: err?.message || String(err),
    });
    return { records: [], mergedResponseIds: new Set(), consumedAttemptFiles: new Set() };
  }

  const childRecords = [];
  const mergedResponseIds = new Set();
  const consumedAttemptFiles = new Set();
  let childHash = INITIAL_HASH;
  for (let childTurnIndex = 0; childTurnIndex < childParseResult.turns.length; childTurnIndex++) {
    const childBuild = buildTurnRecords(
      childParseResult.turns[childTurnIndex],
      childTurnIndex,
      link.agentId,
      childHash,
      userId,
      'end_turn',
      cwd,
      intercept,
      '',
      attemptContext,
      recordContext,
    );
    childHash = childBuild.hash;
    for (const rid of childBuild.mergedResponseIds) mergedResponseIds.add(rid);
    for (const file of childBuild.consumedAttemptFiles) consumedAttemptFiles.add(file);

    for (const childRecord of childBuild.records) {
      // The child prompt is already present in the first llm.request delta.
      // Keeping its `other` record would incorrectly feed the parent ENTRY.
      if (childRecord['event.name'] === 'other') continue;
      childRecords.push({
        ...childRecord,
        trace_id: parentTraceId,
        'gen_ai.session.id': parentSessionId,
        'gen_ai.turn.id': parentTurnId,
        'gen_ai.agent.scope': 'subagent',
        'gen_ai.agent.depth': 1,
        'gen_ai.agent.id': link.agentId,
        'gen_ai.agent.name': link.agentName,
        'gen_ai.agent.parent.id': parentSessionId,
        'gen_ai.subagent.parent_tool_call.id': link.parentToolCallId,
      });
    }
  }

  return { records: childRecords, mergedResponseIds, consumedAttemptFiles };
}

async function finalizePendingSubagentTurns(state) {
  const pendingTurns = Array.isArray(state.pending_subagent_turns)
    ? state.pending_subagent_turns
    : [];
  if (pendingTurns.length === 0) return;

  const runtimeConfig = loadHookRuntimeConfig(pilotDataDir());
  const sessionId = state.session_id || 'unknown';
  const userId = resolveUserId({}, runtimeConfig);
  const cwd = state.cwd || undefined;
  const intercept = loadInterceptForSession(sessionId);
  const mergedResponseIds = new Set();
  const attemptContext = {
    records: loadAttemptRecordsForSession(sessionId),
    consumed: new Set(),
  };
  const consumedAttemptFiles = new Set();
  const completedSubagents = state.completed_subagents || {};
  const remainingTurns = [];

  for (const pending of pendingTurns) {
    const recordContext = pending.record_context;
    const transcriptPath = pending.transcript_path || state.transcript_path;
    const records = Array.isArray(pending.records) ? [...pending.records] : [];
    const backgroundLinks = Array.isArray(pending.background_links)
      ? pending.background_links
      : [];

    for (const link of backgroundLinks) {
      if (link.completed) {
        delete completedSubagents[link.agentId];
        continue;
      }
      if (!completedSubagents[link.agentId]) continue;
      const childTranscriptPath = resolveSubagentTranscriptPath(
        transcriptPath,
        link.agentId,
      );
      if (childTranscriptPath) {
        await waitForTranscriptStable(childTranscriptPath, 0);
      }
      const childBuild = buildSubagentRecords({
        parentTranscriptPath: transcriptPath,
        parentSessionId: sessionId,
        parentTraceId: pending.trace_id,
        parentTurnId: pending.turn_id,
        link,
        userId: recordContext?.userId || userId,
        cwd: pending.cwd || cwd,
        intercept,
        attemptContext,
        recordContext,
      });
      extendBackgroundAgentResult(records, link, childBuild.records);
      records.push(...cleanRecords(childBuild.records, withStopContentPolicy(runtimeConfig, recordContext)));
      for (const rid of childBuild.mergedResponseIds) mergedResponseIds.add(rid);
      for (const file of childBuild.consumedAttemptFiles) consumedAttemptFiles.add(file);
      link.completed = true;
      delete completedSubagents[link.agentId];
    }

    if (backgroundLinks.every((link) => link.completed)) {
      writeJsonlRecords(
        defaultLogDir(),
        AGENT_ID,
        sortRecordsByTimestamp(records),
      );
      state.finalized_subagent_ids = [
        ...(state.finalized_subagent_ids || []),
        ...backgroundLinks.map((link) => link.agentId),
      ].slice(-FINALIZED_SUBAGENT_LIMIT);
    } else {
      remainingTurns.push({
        ...pending,
        records,
        background_links: backgroundLinks,
      });
    }
  }

  state.pending_subagent_turns = remainingTurns;
  state.completed_subagents = completedSubagents;
  reapInterceptFiles(intercept, mergedResponseIds);
  reapAttemptFiles(consumedAttemptFiles);
  reapStaleIntercept(sessionId);
}

// ─── Stop 主导出流程 ───

async function parseLegacyStop(transcriptPath, baseOffset) {
  // 先等 transcript 写入稳定，再判 EOF。StopFailure 常与 transcript 落盘竞态：
  // hook 先于 Claude Code flush 合成错误记录时 size 尚未越过 baseOffset，若在等待
  // 之前就按 size<=offset 短路 return，会丢掉终态的 retry/error span。
  await waitForTranscriptStable(transcriptPath, baseOffset);

  // Duplicate Stop/StopFailure hooks are possible during shutdown or wrapper
  // retries. If, *after* waiting for stability, the offset is still at EOF, there
  // is genuinely no new data: skip the empty-parse retry loop below (which would
  // otherwise consume the hook's entire execution budget).
  try {
    if (fs.statSync(transcriptPath).size <= baseOffset) {
      return { turns: [], nextOffset: baseOffset };
    }
  } catch (_) {
    // Keep the existing parser/error path for missing or transient files.
  }

  // 解析 transcript (纯 transcript 驱动,不需要 hook 事件)
  let parseResult;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      parseResult = parseClaudeTranscript(transcriptPath, baseOffset);
      if (parseResult.turns.length > 0) break;
    } catch (err) {
      logHookError({
        agentId: AGENT_ID,
        stage: 'transcript_parse',
        errorType: 'parse_failed',
        errorMessage: err?.message || String(err),
      });
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
    await waitForTranscriptStable(transcriptPath, baseOffset);
  }
  return parseResult;
}

async function exportSession(state, stopReason, stopPromptId = '', options) {
  const deferredContext = options?.context;
  const runtimeConfig = withStopContentPolicy(loadHookRuntimeConfig(pilotDataDir()), deferredContext);
  const sessionId = state.session_id || 'unknown';

  if (!state.transcript_path) {
    logHookError({
      agentId: AGENT_ID,
      stage: 'export',
      errorType: 'missing_transcript_path',
      errorMessage: 'no transcript_path in state; cannot export',
    });
    return;
  }

  const transcriptPath = state.transcript_path;
  const baseOffset = state.transcript_offset || 0;
  const parseResult = options?.parsed ?? await parseLegacyStop(transcriptPath, baseOffset);

  if (!parseResult) {
    reapStaleIntercept(sessionId);
    return;
  }
  state._next_transcript_offset = parseResult.nextOffset;
  if (parseResult.turns.length === 0) {
    reapStaleIntercept(sessionId);
    return;
  }

  const userId = deferredContext?.userId || resolveUserId({}, runtimeConfig);
  const allRecords = [];
  let logHash = INITIAL_HASH;

  const baseTurnCount = state.turn_count || 0;

  // 首次运行防护: 新安装/重装后 state 被清空(offset=0, 无 turn_count),
  // 如果 transcript 包含大量历史 turn, 只上报最后一个(当前对话), 跳过历史。
  const isFirstRun = !state.turn_count && baseOffset === 0;
  let turnsToExport = parseResult.turns;
  if (isFirstRun && parseResult.turns.length > 1) {
    turnsToExport = parseResult.turns.slice(-1);
  }

  // Some Claude transcript versions omit promptId even though Stop carries it.
  // Use the hook value only for an unambiguous single-turn parse; applying one
  // Stop prompt id across multiple recovered turns could link the wrong turn.
  const promptIdFallback = parseResult.turns.length === 1
    && turnsToExport.length === 1
    && !turnsToExport[0].promptId
    ? stopPromptId
    : '';

  const cwd = state.cwd || undefined;

  // Load per-session intercept data once; buildTurnRecords looks up by
  // response_id (= Anthropic message_id). Empty Map when preload didn't
  // produce any files — merge logic safely no-ops in that case.
  const intercept = loadInterceptForSession(sessionId);
  const mergedResponseIds = new Set();
  const attemptContext = {
    records: loadAttemptRecordsForSession(sessionId),
    consumed: new Set(),
  };
  const consumedAttemptFiles = new Set();

  for (let i = 0; i < turnsToExport.length; i++) {
    const turn = turnsToExport[i];
    const isLast = i === turnsToExport.length - 1;
    const turnStopReason = isLast ? stopReason : 'end_turn';
    const {
      records,
      hash,
      mergedResponseIds: turnMerged,
      consumedAttemptFiles: turnAttemptFiles,
    } = buildTurnRecords(
      turn,
      baseTurnCount + i,
      sessionId,
      logHash,
      userId,
      turnStopReason,
      cwd,
      intercept,
      promptIdFallback,
      attemptContext,
      deferredContext,
    );
    if (deferredContext) {
      const terminal = records.findLast((record) => record['event.name'] === 'llm.response');
      if (terminal) terminal['gen_ai.turn.end'] = true;
    }
    logHash = hash;
    if (turnMerged) {
      for (const rid of turnMerged) mergedResponseIds.add(rid);
    }
    for (const file of turnAttemptFiles) {
      consumedAttemptFiles.add(file);
    }

    const turnRecords = [...records];
    const backgroundLinks = [];
    const parentRecord = records[0];
    if (parentRecord) {
      // 只展开主会话的直接子 Agent。子 transcript 内再次调用 Agent 时，
      // buildTurnRecords 会保留 TOOL span，但不会递归读取孙级 transcript。
      for (const link of collectSubagentLinks(turn)) {
        const completion = state.completed_subagents?.[link.agentId];
        if (link.isBackground && !completion) {
          backgroundLinks.push({ ...link, completed: false });
          continue;
        }
        const childBuild = buildSubagentRecords({
          parentTranscriptPath: transcriptPath,
          parentSessionId: sessionId,
          parentTraceId: parentRecord.trace_id,
          parentTurnId: parentRecord['gen_ai.turn.id'],
          link,
          userId,
          cwd,
          intercept,
          attemptContext,
          recordContext: deferredContext,
        });
        if (link.isBackground) {
          extendBackgroundAgentResult(turnRecords, link, childBuild.records);
        }
        turnRecords.push(...childBuild.records);
        for (const rid of childBuild.mergedResponseIds) mergedResponseIds.add(rid);
        for (const file of childBuild.consumedAttemptFiles) consumedAttemptFiles.add(file);
        if (completion) delete state.completed_subagents[link.agentId];
      }
    }

    sortRecordsByTimestamp(turnRecords);
    if (backgroundLinks.length > 0 && parentRecord) {
      state.pending_subagent_turns = state.pending_subagent_turns || [];
      state.pending_subagent_turns.push({
        created_at: nowSec(),
        ...(deferredContext ? { transcript_path: transcriptPath, cwd, record_context: deferredContext } : {}),
        trace_id: parentRecord.trace_id,
        turn_id: parentRecord['gen_ai.turn.id'],
        records: cleanRecords(turnRecords, runtimeConfig),
        background_links: backgroundLinks,
      });
    } else {
      allRecords.push(...turnRecords);
    }
  }

  // turn_count 计入全部 turns(含跳过的历史), 确保 offset 正确推进不重复上报
  state.turn_count = baseTurnCount + parseResult.turns.length;

  const cleaned = cleanRecords(allRecords, runtimeConfig);
  const publish = () => writeJsonlRecords(defaultLogDir(), AGENT_ID, cleaned);

  // Cleanup intercept files: delete what we merged + drop stragglers from
  // earlier turns. A queued Stop retains this evidence until its cursor is saved.
  const reap = () => {
    reapInterceptFiles(intercept, mergedResponseIds);
    reapAttemptFiles(consumedAttemptFiles);
    reapStaleIntercept(sessionId);
  };
  if (deferredContext) return { publish, reap };
  publish();
  reap();
}

// ─── buildTurnRecords — 单 turn 的 JSONL 记录构造 (v2: tool_use_id 归属) ───

function consumeAttemptsForCall(attemptContext, llmCall, turnStartNs = 0n, bindingId) {
  const attempts = attemptContext?.records;
  const consumed = attemptContext?.consumed;
  if (!Array.isArray(attempts) || attempts.length === 0 || !(consumed instanceof Set)) return [];

  const lowerBound = typeof turnStartNs === 'bigint' ? turnStartNs : BigInt(turnStartNs || 0);
  const withinTurn = (attempt) =>
    BigInt(attempt.start_time_unix_nano || '0') >= lowerBound;

  const matches = [];
  for (let i = 0; i < attempts.length; i++) {
    if (attempts[i].pilot_binding_id && attempts[i].pilot_binding_id !== bindingId) continue;
    const matchesId = llmCall.api_error?.request_id
      ? attempts[i].request_id === llmCall.api_error.request_id
      : llmCall.message_id && attempts[i].response_id === llmCall.message_id;
    if (matchesId) matches.push(i);
  }
  // Time/model proximity cannot establish ownership in a shared parent/child session.
  if (matches.length !== 1) return [];
  const matchIndex = matches[0];
  const anchor = attempts[matchIndex];
  if (consumed.has(matchIndex) || !withinTurn(anchor)) return [];

  const indices = [];
  let next = anchor;
  if (anchor.request_hash) {
    for (let i = matchIndex - 1; i >= 0; i--) {
      const prev = attempts[i];
      if (prev.pilot_binding_id && prev.pilot_binding_id !== bindingId) continue;
      if (prev.request_hash !== anchor.request_hash) continue;
      if (consumed.has(i) || prev.outcome === 'success' || !withinTurn(prev)) break;
      if (BigInt(prev.end_time_unix_nano) > BigInt(next.start_time_unix_nano)) {
        indices.length = 0;
        break;
      }
      indices.push(i);
      next = prev;
    }
  }
  indices.reverse();
  indices.push(matchIndex);

  return indices.map((i) => {
    consumed.add(i);
    return attempts[i];
  });
}

function applyAttemptAttributes(record, attempt) {
  if (!attempt) return;
  const requestId = attempt.request_id || attempt.client_request_id;
  if (requestId && !record['gen_ai.request.id']) {
    record['gen_ai.request.id'] = requestId;
  }
}

function buildRetryAttemptRecords({
  attempts,
  baseFields,
  currentStepId,
  currentStepSpanId,
  model,
}) {
  const records = [];
  for (const attempt of attempts) {
    if (attempt.outcome === 'success') continue;
    // Reuse the id the preload advertised to the gateway on this physical
    // request; each attempt minted its own, so a retry's gateway spans nest
    // under the attempt that issued it.
    const spanId = isSpanId(attempt.llm_span_id) ? attempt.llm_span_id : generateSpanId();
    // Provider request IDs may be reused across physical retries.
    const responseId = `attempt:${attempt.attempt_id}`;
    const request = {
      time_unix_nano: attempt.start_time_unix_nano,
      'event.id': crypto.randomUUID(),
      'event.name': 'llm.request',
      ...baseFields,
      span_id: spanId,
      parent_span_id: currentStepSpanId,
      'gen_ai.step.id': currentStepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': attempt.model || model || 'unknown',
      'gen_ai.input.messages_delta': [],
    };
    applyAttemptAttributes(request, attempt);

    const response = {
      time_unix_nano: attempt.end_time_unix_nano,
      'event.id': crypto.randomUUID(),
      'event.name': 'llm.response',
      ...baseFields,
      span_id: spanId,
      parent_span_id: currentStepSpanId,
      'gen_ai.step.id': currentStepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': attempt.model || model || 'unknown',
      'gen_ai.response.model': attempt.model || model || 'unknown',
      // A failed physical attempt produced no model output, so it carries the
      // sentinel finish reason "error" rather than a model stop reason. The
      // failure detail is still on error.type + http.response.status_code, and
      // the OTLP flusher sets the LLM span status to ERROR from error.type;
      // this attempt does not terminate the surrounding turn.
      'gen_ai.response.finish_reasons': ['error'],
      'gen_ai.output.messages': [],
      'gen_ai.usage.input_tokens': 0,
      'gen_ai.usage.output_tokens': 0,
      'gen_ai.usage.total_tokens': 0,
      'error.type': attempt.error_type || 'model_error',
    };
    applyAttemptAttributes(response, attempt);
    if (typeof attempt.status_code === 'number') {
      response['http.response.status_code'] = attempt.status_code;
    }
    records.push(request, response);
  }
  return records;
}

function buildTurnRecords(
  turn,
  turnIndex,
  sessionId,
  prevHash,
  userId,
  turnStopReason,
  cwd,
  intercept,
  promptIdFallback = '',
  attemptContext = null,
  recordContext = RECORD_CONTEXT,
) {
  const records = [];
  const turnId = `${sessionId}:t${turnIndex + 1}`;
  let stepRound = 0;
  let runningHash = prevHash;
  let prevInputMsgs = [];
  // response_ids whose intercept record we actually merged into emitted
  // events. exportSession uses this set to delete the corresponding
  // intercept files after JSONL is flushed.
  const mergedResponseIds = new Set();
  const consumedAttemptFiles = new Set();

  const turnContext = readTurnContext(
    pilotDataDir(),
    sessionId,
    turn.promptId || promptIdFallback,
  );
  const runtimeConfig = loadHookRuntimeConfig(pilotDataDir());
  const shared = runtimeConfig.upstreamLink.enabled && runtimeConfig.upstreamLink.sharedContext ? sharedTraceRuntime(pilotDataDir()) : null;
  const sharedBinding = shared?.store.resolveTurn({ agentType: AGENT_ID, sessionId,
    ...(turn.promptId || promptIdFallback ? { turnId: turn.promptId || promptIdFallback } : {}),
    ...(turn.prompt ? { inputHash: shared.api.inputHash(turn.prompt) } : {}) }, turnId);
  const traceId = sharedBinding?.traceId || turnContext?.traceId || generateTraceId();
  const entrySpanId = generateSpanId();
  const agentSpanId = generateSpanId();

  const baseFields = {
    trace_id: traceId,
    'gen_ai.session.id': sessionId,
    'gen_ai.turn.id': turnId,
    'gen_ai.agent.type': AGENT_ID,
    'gen_ai.agent.id': sessionId,
    ...recordContext.resourceBaseFields,
    'user.id': userId,
    ...(cwd ? { 'agent.claude-code.cwd': cwd } : {}),
    // SPAN_ATTRIBUTES first so structural/pipeline fields (e.g. resourceAttributes)
    // win over caller-supplied attributes; aligns with qoder's Object.assign order.
    ...recordContext.spanAttributes,
    ...recordContext.resourceFields,
    ...(sharedBinding ? shared.api.bindingFields(sharedBinding) : {}),
  };

  // 用户输入: 做法 A (EVENT_LOG_TO_TRACE_SPEC §5.1, 0.1.0-beta.3+)
  // event.name="other" + messages_delta → 转换器归并到 ENTRY/AGENT 的 input.messages
  if (turn.prompt) {
    records.push({
      time_unix_nano: isoToUnixNanos(turn.promptTimestamp),
      'event.id': crypto.randomUUID(),
      'event.name': 'other',
      ...baseFields,
      'gen_ai.input.messages_delta': [
        { role: 'user', parts: [{ type: 'text', content: turn.prompt }] },
      ],
    });
  }

  // Phase 1: 为每个 llm_call 创建 step + 生成 LLM 事件
  const toolIdToStep = new Map(); // tool_use_id → { stepId, stepSpanId }
  const llmCalls = turn.llmCalls || [];
  // Without promptId, promptTimestamp may be the response time rather than a safe lower bound.
  let turnStartNs = 0n;
  if (turn.promptId && turn.promptTimestamp) {
    try { turnStartNs = BigInt(isoToUnixNanos(turn.promptTimestamp)); } catch (_) { turnStartNs = 0n; }
  }
  const skillLoads = Array.isArray(turn.skillLoads) ? turn.skillLoads : [];
  const realSkillToolIds = new Set();
  for (const ev of llmCalls) {
    for (const block of (ev.output_content || [])) {
      if (block?.type === 'tool_use' && block.name === 'Skill'
          && block.id && ev.toolDetails?.has(block.id)) {
        realSkillToolIds.add(block.id);
      }
    }
  }
  const synthesizedCallIds = new Set();
  const syntheticSkills = [];
  for (const skillLoad of skillLoads) {
    if (skillLoad.sourceToolUseId && realSkillToolIds.has(skillLoad.sourceToolUseId)) continue;
    const callId = deterministicSkillLoadId(
      sessionId,
      skillLoad.promptId || turn.promptId,
      skillLoad.metaUuid || skillLoad.metaTimestamp,
      skillLoad.rootPath,
    );
    if (synthesizedCallIds.has(callId)) continue;
    synthesizedCallIds.add(callId);
    syntheticSkills.push({
      callId,
      load: skillLoad,
      name: skillLoad.name || skillLoad.id || 'unknown',
    });
  }
  const firstOutputMessages = llmCalls[0]
    ? convertOutputMessages(llmCalls[0].output_content, llmCalls[0].stop_reason)
    : [];
  let firstStepOwner = null;

  for (const [llmIndex, ev] of llmCalls.entries()) {
    stepRound++;
    const currentStepId = `${turnId}:s${stepRound}`;
    const currentStepSpanId = generateSpanId();
    const responseId = ev.message_id || `${currentStepId}:r`;
    if (!firstStepOwner) {
      firstStepOwner = { stepId: currentStepId, stepSpanId: currentStepSpanId };
    }

    const callAttempts = consumeAttemptsForCall(attemptContext, ev, turnStartNs, sharedBinding?.bindingId);
    for (const attempt of callAttempts) {
      if (attempt._file) consumedAttemptFiles.add(attempt._file);
    }
    const finalAttempt = callAttempts.at(-1);
    const retryAttempts = callAttempts.slice(0, -1);

    // Look up preload-captured data once per LLM call. ev.message_id matches
    // the SSE message_start `message.id` the preload script extracted.
    const captured = intercept && ev.message_id
      ? intercept.get(ev.message_id)
      : undefined;
    const interceptData = captured?.pilot_binding_id && captured.pilot_binding_id !== sharedBinding?.bindingId
      ? undefined : captured;
    if (interceptData) mergedResponseIds.add(ev.message_id);

    // The preload already advertised its minted span id to the LLM gateway as
    // traceparent parent-id, so this span has to claim the same id — otherwise
    // the gateway's spans parent to something pilot never emits. A call that
    // never reached message_start (terminal API failure) has no enrichment
    // record, but its last physical attempt still carries the id.
    const llmSpanId = isSpanId(interceptData?.llm_span_id) ? interceptData.llm_span_id
      : isSpanId(finalAttempt?.llm_span_id) ? finalAttempt.llm_span_id
      : generateSpanId();

    // 注册该 LLM 声明的所有 tool_use_id → 当前 step
    for (const toolId of (ev.declaredToolIds || [])) {
      toolIdToStep.set(toolId, { stepId: currentStepId, stepSpanId: currentStepSpanId });
    }

    // input messages delta/full hash
    const inputMsgs = convertInputMessages(ev.input_messages, ev.protocol || 'anthropic');
    if (llmIndex > 0) {
      injectSyntheticSkillHistory(inputMsgs, firstOutputMessages, syntheticSkills);
    }
    let currentFullHash;
    let delta;
    let logFull;
    if (ev._input_is_delta) {
      delta = inputMsgs;
      currentFullHash = computeHash(runningHash, delta);
      logFull = false;
    } else {
      currentFullHash = computeHash(INITIAL_HASH, inputMsgs);
      delta = inputMsgs.slice(prevInputMsgs.length);
      logFull = shouldLogFullMessages(runningHash, delta, currentFullHash);
    }

    // llm.request
    const reqRecord = {
      time_unix_nano: finalAttempt?.start_time_unix_nano
        || isoToUnixNanos(ev.request_start_time),
      'event.id': crypto.randomUUID(),
      'event.name': 'llm.request',
      ...baseFields,
      span_id: llmSpanId,
      parent_span_id: currentStepSpanId,
      'gen_ai.step.id': currentStepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': ev.model || 'unknown',
      'gen_ai.input.messages_hash': currentFullHash,
      'gen_ai.input.messages_delta': delta,
    };
    records.push(...buildRetryAttemptRecords({
      attempts: retryAttempts,
      baseFields,
      currentStepId,
      currentStepSpanId,
      model: ev.model,
    }));
    applyAttemptAttributes(reqRecord, finalAttempt);
    if (ev.api_error?.request_id) {
      reqRecord['gen_ai.request.id'] = ev.api_error.request_id;
    }
    if (logFull) {
      reqRecord['gen_ai.input.messages'] = inputMsgs;
    }
    if (interceptData && Array.isArray(interceptData.system_instructions)
        && interceptData.system_instructions.length > 0) {
      reqRecord['gen_ai.system_instructions'] = interceptData.system_instructions;
    }
    records.push(reqRecord);

    // token 全量公式: input = api + cacheRead + cacheCreation
    const apiInputTokens = ev.input_tokens || 0;
    const cacheRead = ev.cache_read_input_tokens || 0;
    const cacheCreation = ev.cache_creation_input_tokens || 0;
    const inputTokens = apiInputTokens + cacheRead + cacheCreation;
    const outputTokens = ev.output_tokens || 0;
    const totalTokens = inputTokens + outputTokens;

    // llm.response
    const respRecord = {
      time_unix_nano: isoToUnixNanos(ev.timestamp),
      'event.id': crypto.randomUUID(),
      'event.name': 'llm.response',
      ...baseFields,
      span_id: llmSpanId,
      parent_span_id: currentStepSpanId,
      'gen_ai.step.id': currentStepId,
      'gen_ai.response.id': responseId,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': ev.model || 'unknown',
      'gen_ai.response.model': ev.model || 'unknown',
      'gen_ai.response.finish_reasons': [mapStopReason(ev.stop_reason || 'stop')],
      'gen_ai.usage.input_tokens': inputTokens,
      'gen_ai.usage.output_tokens': outputTokens,
      'gen_ai.usage.cache_read.input_tokens': cacheRead,
      'gen_ai.usage.cache_creation.input_tokens': cacheCreation,
      'gen_ai.usage.total_tokens': totalTokens,
      'gen_ai.output.messages': llmIndex === 0
        ? appendSyntheticSkillCalls(
          convertOutputMessages(ev.output_content, ev.stop_reason),
          syntheticSkills,
        )
        : convertOutputMessages(ev.output_content, ev.stop_reason),
    };
    applyAttemptAttributes(respRecord, finalAttempt);
    if (interceptData && typeof interceptData.ttft_ns === 'number'
        && Number.isFinite(interceptData.ttft_ns) && interceptData.ttft_ns >= 0) {
      respRecord['gen_ai.response.time_to_first_token'] = interceptData.ttft_ns;
    }
    const attemptFailed = finalAttempt && finalAttempt.outcome !== 'success';
    if (attemptFailed) {
      respRecord.time_unix_nano = finalAttempt.end_time_unix_nano;
    }
    if (ev.api_error || attemptFailed) {
      const transcriptErrorType = ev.api_error?.type;
      respRecord['error.type'] = (
        transcriptErrorType
        && transcriptErrorType !== 'unknown'
        && transcriptErrorType !== 'model_error'
      ) ? transcriptErrorType : (finalAttempt?.error_type || transcriptErrorType || 'model_error');
      respRecord['gen_ai.response.finish_reasons'] = ['error'];
      if (llmIndex === llmCalls.length - 1) respRecord['gen_ai.turn.end'] = true;
      if (ev.api_error) respRecord['gen_ai.output.messages'] = [];
      if (ev.api_error?.request_id) {
        respRecord['gen_ai.request.id'] = ev.api_error.request_id;
      }
      const statusCode = typeof ev.api_error?.status_code === 'number'
        ? ev.api_error.status_code
        : finalAttempt?.status_code;
      if (typeof statusCode === 'number') {
        respRecord['http.response.status_code'] = statusCode;
      }
    }
    records.push(respRecord);

    runningHash = currentFullHash;
    prevInputMsgs = ev._input_is_delta ? [] : inputMsgs;
  }

  const skillLoadsByToolId = new Map(
    skillLoads
      .filter((load) => load.sourceToolUseId)
      .map((load) => [load.sourceToolUseId, load]),
  );
  const consumedSkillLoads = new Set();

  // Phase 2: 为每个 tool 生成 tool.call + tool.result，归属到声明方 LLM 的 step
  for (const ev of llmCalls) {
    for (const toolId of (ev.declaredToolIds || [])) {
      const owner = toolIdToStep.get(toolId);
      if (!owner) continue;

      const timestamps = ev.toolDetails?.get(toolId);
      if (!timestamps) continue;

      // 从 output_content 找到该 tool_use block 的 name + input
      const toolBlock = ev.output_content.find(
        (b) => b.type === 'tool_use' && b.id === toolId,
      );
      if (!toolBlock) continue;

      const toolName = toolBlock.name || 'unknown';

      const reservedContext = sharedBinding
        ? shared.store.reserveOperation(sharedBinding, 'tool', toolId)
        : consumeToolContext(pilotDataDir(), sessionId, toolId);
      const toolSpanId = reservedContext?.spanId || generateSpanId();
      const skillLoad = toolName === 'Skill' ? skillLoadsByToolId.get(toolId) : null;
      const skillFields = toolName === 'Skill'
        ? skillAttributes(skillLoad, toolBlock.input?.skill || toolBlock.input?.name)
        : {};
      if (skillLoad) consumedSkillLoads.add(skillLoad);

      // tool.call
      records.push({
        time_unix_nano: isoToUnixNanos(timestamps.call),
        'event.id': crypto.randomUUID(),
        'event.name': 'tool.call',
        ...baseFields,
        span_id: toolSpanId,
        parent_span_id: owner.stepSpanId,
        'gen_ai.step.id': owner.stepId,
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.call.id': toolId,
        'gen_ai.tool.call.arguments': toJsonValue(toolBlock.input || {}),
        ...skillFields,
      });

      // tool.result (only if we have a result timestamp)
      if (timestamps.result) {
        const resultRecord = {
          time_unix_nano: isoToUnixNanos(timestamps.result),
          'event.id': crypto.randomUUID(),
          'event.name': 'tool.result',
          ...baseFields,
          span_id: toolSpanId,
          parent_span_id: owner.stepSpanId,
          'gen_ai.step.id': owner.stepId,
          'gen_ai.tool.name': toolName,
          'gen_ai.tool.call.id': toolId,
          'gen_ai.tool.call.result': toJsonValue(timestamps.resultContent || ''),
          'tool.result.status': timestamps.isError ? 'error' : 'success',
          ...skillFields,
        };
        if (timestamps.isError) {
          resultRecord['error.type'] = 'ToolError';
          resultRecord['error.message'] = typeof timestamps.resultContent === 'string'
            ? timestamps.resultContent.slice(0, 500)
            : 'tool execution failed';
        }
        records.push(resultRecord);
      }

    }
  }

  // /skill 和其他 runtime meta 注入没有 LLM tool_use。将加载事实建模成
  // extension TOOL span，并补入首轮 LLM output 与后续请求历史。
  if (firstStepOwner) {
    for (const skill of syntheticSkills) {
      const { callId, load: skillLoad } = skill;
      if (consumedSkillLoads.has(skillLoad)) continue;
      const toolSpanId = generateSpanId();
      const skillFields = skillAttributes(skillLoad);
      const times = skillLoadTimesAtLlmEnd(llmCalls[0]?.timestamp);
      records.push({
        time_unix_nano: times.call,
        'event.id': crypto.randomUUID(),
        'event.name': 'tool.call',
        ...baseFields,
        span_id: toolSpanId,
        parent_span_id: firstStepOwner.stepSpanId,
        'gen_ai.step.id': firstStepOwner.stepId,
        'gen_ai.tool.name': 'load_skill',
        'gen_ai.tool.type': 'extension',
        'gen_ai.tool.call.id': callId,
        'gen_ai.tool.call.arguments': toJsonValue({
          skill: skillLoad.name || skillLoad.id || 'unknown',
        }),
        ...skillFields,
      });
      records.push({
        time_unix_nano: times.result,
        'event.id': crypto.randomUUID(),
        'event.name': 'tool.result',
        ...baseFields,
        span_id: toolSpanId,
        parent_span_id: firstStepOwner.stepSpanId,
        'gen_ai.step.id': firstStepOwner.stepId,
        'gen_ai.tool.name': 'load_skill',
        'gen_ai.tool.type': 'extension',
        'gen_ai.tool.call.id': callId,
        'gen_ai.tool.call.result': toJsonValue({ success: true }),
        'tool.result.status': 'success',
        ...skillFields,
      });
    }
  }

  // 按 time_unix_nano 排序，确保 tool 事件交错在 LLM 事件之间。
  if (sharedBinding) shared.store.completeTurn(sharedBinding);
  // OTLP flusher 在收到 finish_reasons=stop 时立即 flush turn buffer，
  // 如果 tool 事件全部堆在末尾（在 stop 之后），会被丢弃。
  records.sort((a, b) => {
    const ta = BigInt(a.time_unix_nano || '0');
    const tb = BigInt(b.time_unix_nano || '0');
    if (ta < tb) return -1;
    if (ta > tb) return 1;
    return 0;
  });

  return { records, hash: runningHash, mergedResponseIds, consumedAttemptFiles };
}

// ─── dispatcher ───

const DISPATCH = {
  'user-prompt-submit': cmdUserPromptSubmit,
  'pre-tool-use': cmdPreToolUse,
  'stop': cmdStop,
  'stop-failure': cmdStopFailure,
  'subagent-start': cmdSubagentStart,
  'subagent-stop': cmdSubagentStop,
  'drain-stops': cmdDrainStops,
};

const sub = process.argv[2] || 'unknown';
const fn = DISPATCH[sub];
if (fn) {
  Promise.resolve(fn()).catch((err) => {
    logHookError({
      agentId: AGENT_ID,
      stage: `dispatch_${sub}`,
      errorType: 'unhandled',
      errorMessage: err?.message || String(err),
    });
  }).finally(() => {
    if (!emittedHookResponse) process.stdout.write('{}\n');
  });
} else {
  process.stdout.write('{}\n');
}
