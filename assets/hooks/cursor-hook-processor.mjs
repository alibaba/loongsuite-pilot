#!/usr/bin/env node
/**
 * Cursor hook processor for loongsuite-pilot.
 *
 * Stateful processor: each hook event is appended to an event journal.
 * On parent "stop", all journal events are assembled into canonical history
 * records with proper step division, subagent nesting, and trace ids.
 *
 * History JSONL is the sole formal data source for CursorHookInput.
 * Raw capture is behind LOONGSUITE_CURSOR_RAW_TRACE=1 env flag.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { filterWorkspaceRecords } from './shared/workspace-privacy.mjs';
import { decodePayload } from './shared/decode-payload.mjs';
import { appendRawJsonl } from './shared/raw-jsonl-writer.mjs';
import {
  applyHookContentPolicy,
  shouldCaptureHookMessageContent,
  hashJson,
  loadHookRuntimeConfig,
  sanitizeObject,
} from './agent-event-normalizer.mjs';
import { cursorVariantFromVersion, omitCursorEventContent, toInternalEvent } from './cursor/source-event.mjs';
import { appendEvent, CURSOR_DATA_DIR, readAllEvents, rewriteJournal } from './cursor/event-journal.mjs';
import { withAssemblyLock } from './cursor/assembly-lock.mjs';
import { inspectTurnJournal, selectTurnEvents } from './cursor/turn-events.mjs';
import { assembleTurn } from './cursor/react-assembler.mjs';
import { resolveWorkspacePath } from './cursor/workspace-context.mjs';
import {
  buildCursorRecordsFromTranscript, buildCursorCliTranscriptRecords, cliTranscriptDir, cliThoughtTurn, cliProgress, readCliTurn, SESSION,
} from './cursor/transcript-assembler.mjs';
import {
  agentBaseFieldPatch,
  collectResourceAttributesFromEnv,
} from './shared/resource-context.mjs';

function localDateString(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function appendErrorJsonl(dataDir, now, fields) {
  const day = localDateString(now);
  const record = sanitizeObject({
    time: now.toISOString(),
    clientType: 'CursorHook',
    ...fields,
  }) || { time: now.toISOString(), clientType: 'CursorHook', stage: 'unknown' };
  const candidates = [
    path.join(dataDir, 'logs', 'cursor', 'errors', `cursor-error-${day}.jsonl`),
    path.join(os.tmpdir(), 'loongsuite-pilot', 'cursor', 'errors', `cursor-error-${day}.jsonl`),
  ];
  for (const filePath of candidates) {
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf-8');
      return;
    } catch {
      // best-effort
    }
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  // decodePayload 去 BOM 并修复中文 UTF-8->GBK 双重编码(纠偏已从 PS 侧移入 node)。
  return decodePayload(Buffer.concat(chunks));
}

async function appendJsonl(filePath, record) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf-8');
}

async function appendBatchJsonl(filePath, records, variant) {
  // Throw on policy errors so the caller retains the journal for a later retry.
  records = filterWorkspaceRecords(records, variant);
  if (records.length === 0) return;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  await fs.appendFile(filePath, content, 'utf-8');
}

function writeEmptyResponse() {
  process.stdout.write('{}\n');
}

function captureForVariant(variant, runtimeConfig) {
  if (!runtimeConfig.policyAvailable) return false;
  if (variant) return shouldCaptureHookMessageContent(variant, runtimeConfig);
  return shouldCaptureHookMessageContent('cursor', runtimeConfig) && shouldCaptureHookMessageContent('cursor-cli', runtimeConfig);
}

function prepareHistory(events, conversationId, runtimeConfig) {
  const variantsByConversation = new Map();
  for (const event of events) {
    const variant = cursorVariantFromVersion(event.cursor_version);
    if (!variant) continue;
    const variants = variantsByConversation.get(event.conversation_id) ?? new Set();
    variants.add(variant);
    variantsByConversation.set(event.conversation_id, variants);
  }
  const variants = variantsByConversation.get(conversationId);
  // CLI evidence determines whether a response can arrive after Stop. Mixed
  // evidence does not allow either source's content policy to override the other.
  const variant = variants?.has('cursor-cli') ? 'cursor-cli' : 'cursor';
  const unambiguous = variants?.size === 1;
  const captureContent = captureForVariant(unambiguous ? variant : undefined, runtimeConfig);
  const visibleEvents = events.map(event => {
    const mixture = variantsByConversation.get(event.conversation_id)?.size > 1;
    const source = mixture ? undefined : cursorVariantFromVersion(event.cursor_version);
    return captureContent && captureForVariant(source, runtimeConfig) ? event : omitCursorEventContent(event);
  });
  // The transcript can reintroduce content omitted from this turn's journal.
  const allowTranscriptText = captureContent && !visibleEvents.some(event =>
    event.conversation_id === conversationId && event.content_omitted,
  );
  const historyConfig = captureContent ? runtimeConfig : {
    ...runtimeConfig,
    agents: { ...runtimeConfig.agents, [variant]: { captureMessageContent: false } },
  };
  return { variant, events: visibleEvents, runtimeConfig: historyConfig, allowTranscriptText };
}

function findConversationResourceAttributes(events, conversationId) {
  const scopedEvents = events.filter(event => event.conversation_id === conversationId);
  const promptContext = scopedEvents.find(event =>
    event.hook_event === 'beforeSubmitPrompt' &&
    event.resource_attributes &&
    Object.keys(event.resource_attributes).length > 0
  );
  const contextEvent = promptContext || scopedEvents.find(event =>
    event.resource_attributes && Object.keys(event.resource_attributes).length > 0
  );
  return contextEvent?.resource_attributes || {};
}

function applyCursorCliResourceContext(records, events, conversationId, variant) {
  if (variant !== 'cursor-cli' || records.length === 0) return;
  const scopedEvents = events.filter(event => event.conversation_id === conversationId);
  const cliEvents = scopedEvents.filter(event => cursorVariantFromVersion(event.cursor_version) === 'cursor-cli');
  if (cliEvents.length === 0) return;
  const mixed = scopedEvents.some(event => cursorVariantFromVersion(event.cursor_version) === 'cursor');
  const resourceAttributes = findConversationResourceAttributes(mixed ? cliEvents : scopedEvents, conversationId);
  if (Object.keys(resourceAttributes).length === 0) return;

  const baseFieldPatch = agentBaseFieldPatch(resourceAttributes);
  for (const record of records) {
    Object.assign(record, baseFieldPatch, { resourceAttributes });
  }
}

const CURSOR_ORPHAN_GRACE_MS = 15 * 60 * 1000;

function compactJournal(snapshot, consumedConversationIds, turnEvents, staleBefore) {
  const consumed = new Set(turnEvents.filter(e => consumedConversationIds.has(e.conversation_id)));
  const unconsumed = snapshot.filter(e => !consumed.has(e));
  rewriteJournal(inspectTurnJournal(unconsumed, staleBefore).remaining, snapshot);
}

function applyPolicy(record, runtimeConfig) {
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function toolCallIdsFromMessages(messages) {
  const ids = new Set();
  if (!Array.isArray(messages)) return ids;
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (part?.type === 'tool_call' && part.id) ids.add(part.id);
    }
  }
  return ids;
}

/**
 * Merge synthetic Skill reads into the previous round's single assistant
 * output, then add one independent tool-role response message per Skill read.
 */
function mergeSkillExchange(
  messages,
  sourceToolCallIds,
  sourceHadToolCalls,
  callParts,
  responseParts,
) {
  const merged = Array.isArray(messages) ? cloneJson(messages) : [];
  const existingPartIds = new Set(merged.flatMap(message =>
    Array.isArray(message?.parts) ? message.parts.map(part => part?.id).filter(Boolean) : []
  ));
  const pendingCalls = callParts.filter(part => !existingPartIds.has(part.id));
  if (pendingCalls.length === 0) return merged;

  const responseById = new Map(responseParts.map(part => [part.id, part]));
  const responseMessages = pendingCalls.flatMap(call => {
    const response = responseById.get(call.id);
    return response ? [{ role: 'tool', parts: [cloneJson(response)] }] : [];
  });

  let assistantIndex = merged.findIndex(message =>
    message?.role === 'assistant' &&
    message.parts?.some(part => part?.id && sourceToolCallIds.has(part.id))
  );
  // Cursor can omit tool_use_id while still preserving the prior assistant in
  // request history. In that case reuse the first assistant (the target is the
  // first LLM response) instead of creating a second, Skill-only assistant.
  // Keep the no-source-tool path unchanged: there is no prior tool assistant to
  // reuse, so the synthetic exchange must remain its own assistant message.
  if (assistantIndex < 0 && sourceHadToolCalls) {
    assistantIndex = merged.findIndex(message => message?.role === 'assistant');
  }

  if (assistantIndex < 0) {
    const firstHistoryIndex = merged.findIndex(message =>
      message?.role === 'assistant' || message?.role === 'tool'
    );
    const insertAt = firstHistoryIndex >= 0 ? firstHistoryIndex : merged.length;
    merged.splice(
      insertAt,
      0,
      { role: 'assistant', parts: cloneJson(pendingCalls) },
      ...responseMessages,
    );
  } else {
    merged[assistantIndex].parts.push(...cloneJson(pendingCalls));
    let insertAt = assistantIndex + 1;
    while (insertAt < merged.length && merged[insertAt]?.role === 'tool') insertAt++;
    merged.splice(insertAt, 0, ...responseMessages);
  }
  return merged;
}

function injectSkillRecords(records, skills, runtimeConfig = {}) {
  if (!Array.isArray(skills) || skills.length === 0) return;
  // Skill-to-step alignment is best-effort: attach detected reads to the first
  // assembled LLM response. Cursor's assemblers synthesize a response even for
  // thought-only and implicit tool steps, so never attach output to a request.
  const targetLlmIdx = records.findIndex(r => r['event.name'] === 'llm.response');
  if (targetLlmIdx < 0) return;

  // Generate each call ID once so the LLM output, tool.call, and tool.result
  // records all describe the same synthetic tool invocation.
  const skillEntries = skills.map(skill => ({
    skill,
    toolCallId: crypto.randomUUID(),
  }));

  // Append canonical Read tool_call entries to the first LLM response.
  const llmRecord = records[targetLlmIdx];
  const outputMsgs = Array.isArray(llmRecord['gen_ai.output.messages'])
    ? llmRecord['gen_ai.output.messages']
    : [];
  const sourceToolCallIds = toolCallIdsFromMessages(outputMsgs);
  const sourceHadToolCalls = outputMsgs.some(message =>
    message?.role === 'assistant' &&
    message.parts?.some(part => part?.type === 'tool_call')
  );

  let assistantMsg = outputMsgs.find(m => m.role === 'assistant');
  if (!assistantMsg) {
    assistantMsg = { role: 'assistant', parts: [] };
    outputMsgs.push(assistantMsg);
  }
  if (!Array.isArray(assistantMsg.parts)) assistantMsg.parts = [];

  for (const { skill, toolCallId } of skillEntries) {
    assistantMsg.parts.push({
      type: 'tool_call',
      id: toolCallId,
      name: 'Read',
      arguments: { path: skill.skillPath },
    });
  }
  llmRecord['gen_ai.output.messages'] = outputMsgs;
  records[targetLlmIdx] = applyPolicy(llmRecord, runtimeConfig);

  const skillCallParts = skillEntries.map(({ skill, toolCallId }) => ({
    type: 'tool_call',
    id: toolCallId,
    name: 'Read',
    arguments: { path: skill.skillPath },
  }));
  // Preserve the call/response relationship without copying SKILL.md content.
  const skillResponseParts = skillEntries.map(({ toolCallId }) => ({
    type: 'tool_call_response',
    id: toolCallId,
    response: '',
  }));

  // The assemblers computed request history before this post-assembly injection.
  // Backfill the immediate next request's delta/full messages, then keep the
  // synthetic exchange in every later full context for this same turn.
  const targetTraceId = llmRecord.trace_id;
  const targetTurnId = llmRecord['gen_ai.turn.id'];
  const laterRequestIndexes = [];
  for (let index = targetLlmIdx + 1; index < records.length; index++) {
    const record = records[index];
    if (record['event.name'] !== 'llm.request') continue;
    if (record['gen_ai.agent.scope'] === 'subagent') continue;
    if (targetTraceId && record.trace_id !== targetTraceId) continue;
    if (targetTurnId && record['gen_ai.turn.id'] !== targetTurnId) continue;
    laterRequestIndexes.push(index);
  }
  for (let index = 0; index < laterRequestIndexes.length; index++) {
    const requestIndex = laterRequestIndexes[index];
    const request = records[requestIndex];
    if (index === 0) {
      request['gen_ai.input.messages_delta'] = mergeSkillExchange(
        request['gen_ai.input.messages_delta'],
        sourceToolCallIds,
        sourceHadToolCalls,
        skillCallParts,
        skillResponseParts,
      );
    }
    request['gen_ai.input.messages'] = mergeSkillExchange(
      request['gen_ai.input.messages'],
      sourceToolCallIds,
      sourceHadToolCalls,
      skillCallParts,
      skillResponseParts,
    );
    records[requestIndex] = applyPolicy(request, runtimeConfig);
  }

  // Create tool.call + tool.result record pairs for each skill read
  const insertRecords = [];
  const baseTime = BigInt(llmRecord.time_unix_nano);
  const baseObservedTime = BigInt(
    llmRecord.observed_time_unix_nano ?? llmRecord.time_unix_nano
  );
  for (let index = 0; index < skillEntries.length; index++) {
    const { skill, toolCallId } = skillEntries[index];
    const callOffset = BigInt(index * 2 + 1);
    const resultOffset = callOffset + 1n;
    const agentType = llmRecord['gen_ai.agent.type'];
    const agentCwdKey = `agent.${agentType}.cwd`;
    const agentCwd = llmRecord[agentCwdKey];
    const baseFields = {
      trace_id: llmRecord.trace_id,
      'gen_ai.session.id': llmRecord['gen_ai.session.id'],
      'gen_ai.turn.id': llmRecord['gen_ai.turn.id'],
      'gen_ai.step.id': llmRecord['gen_ai.step.id'] || 'step_1',
      'gen_ai.agent.type': agentType,
      'user.id': llmRecord['user.id'],
      ...(agentCwd ? { [agentCwdKey]: agentCwd } : {}),
    };

    // tool.call
    insertRecords.push(applyPolicy({
      ...baseFields,
      time_unix_nano: String(baseTime + callOffset),
      observed_time_unix_nano: String(baseObservedTime + callOffset),
      'event.id': crypto.randomUUID(),
      'event.name': 'tool.call',
      'gen_ai.tool.name': 'Read',
      'gen_ai.tool.call.id': toolCallId,
      'gen_ai.tool.call.arguments': { path: skill.skillPath },
      'gen_ai.skill.name': skill.skillName,
      'gen_ai.skill.id': skill.skillId || skill.skillName,
      'agent.cursor.skill_detection_source':
        skill.detectionSource || 'transcript_post_assembly',
    }, runtimeConfig));

    // tool.result
    insertRecords.push(applyPolicy({
      ...baseFields,
      time_unix_nano: String(baseTime + resultOffset),
      observed_time_unix_nano: String(baseObservedTime + resultOffset),
      'event.id': crypto.randomUUID(),
      'event.name': 'tool.result',
      'gen_ai.tool.name': 'Read',
      'gen_ai.tool.call.id': toolCallId,
      'gen_ai.skill.name': skill.skillName,
      'gen_ai.skill.id': skill.skillId || skill.skillName,
      'agent.cursor.skill_detection_source':
        skill.detectionSource || 'transcript_post_assembly',
    }, runtimeConfig));
  }

  // Insert after the first LLM response.
  records.splice(targetLlmIdx + 1, 0, ...insertRecords);
}

function filterSkillsForReadInjection(skills, assembledFromTranscript) {
  return skills.filter(skill => {
    const sources = skill.detectionSources || [];
    const hasExplicitUsageSignal = sources.includes('manual_attachment') ||
      sources.includes('agent_skill');

    if (!assembledFromTranscript) {
      return hasExplicitUsageSignal ||
        sources.includes('transcript_read');
    }

    // The transcript assembler already materializes real Read tool_use entries.
    // Only synthesize a Read when an explicit user-row signal has no matching
    // transcript Read. A skill with both sources already has its real Read in the
    // assembled step.
    return hasExplicitUsageSignal &&
      !sources.includes('transcript_read');
  });
}

function cliTranscriptFile(event, cwd) {
  const id = event.conversation_id;
  if (!SESSION.test(id) || id !== event.session_id || !cwd || !path.isAbsolute(cwd)) return;
  const dir = cliTranscriptDir(path.join(os.homedir(), '.cursor'), cwd);
  const file = path.join(dir, id, id + '.jsonl');
  if (event.transcript_path === file) return file;
}

async function matchCliTranscript(stop, events) {
  const parent = events.filter(e => e.conversation_id === stop.conversation_id);
  const prompt = parent.find(e => e.hook_event === 'beforeSubmitPrompt');
  const file = cliTranscriptFile(stop, resolveWorkspacePath([stop, prompt]));
  if (!file || !prompt?.prompt) return;
  const until = Date.parse(stop._journal_ts);
  const since = Number.isSafeInteger(stop.duration_ms) && stop.duration_ms > 0
    ? until - stop.duration_ms : Date.parse(prompt._journal_ts);
  const stat = await fs.lstat(file);
  if (!(stat.mtimeMs >= since && stat.mtimeMs <= until)) return;
  const turn = await readCliTurn(file, stop.conversation_id, stat, true);
  if (!turn) return;
  const progress = cliProgress(turn.rows, parent, prompt.prompt);
  if (progress) return { progress, turnId: turn.turnId };
}

// Some CLI builds emit thought/tool hooks and sessionEnd but neither prompt nor stop.
async function recoverCliTurn(end, duration, snapshot, runtimeConfig, dataDir, now) {
  const id = end.conversation_id;
  const cwd = resolveWorkspacePath([end]);
  const file = cliTranscriptFile(end, cwd);
  if (!file || !Number.isSafeInteger(duration) || duration <= 0) return;
  const until = Date.parse(end._journal_ts);
  const since = until - duration;
  const events = snapshot.filter(e => e.conversation_id === id
    && Date.parse(e._journal_ts) >= since && Date.parse(e._journal_ts) <= until);
  if (!events.some(e => ['afterAgentThought', 'preToolUse'].includes(e.hook_event))
    || events.some(e => ['beforeSubmitPrompt', 'stop', 'afterAgentResponse'].includes(e.hook_event)
      || e.session_id !== id || e.cursor_version !== end.cursor_version
      || (resolveWorkspacePath([e]) ?? cwd) !== cwd)) return;

  const history = prepareHistory(events, id, runtimeConfig);
  let records;
  if (!captureForVariant('cursor-cli', runtimeConfig)) {
    // Tool hooks reuse the session ID across resumes. Only thought hooks
    // identify the generation without opening the transcript.
    const turn = cliThoughtTurn(history.events, id);
    if (!turn) return;
    records = assembleTurn(history.events, {
      variant: 'cursor-cli', runtimeConfig: history.runtimeConfig,
      turnStart: { ...turn.thoughts[0], generation_id: turn.id, _journal_ts: new Date(since).toISOString() },
    }).records;
  } else {
    if (!history.allowTranscriptText) return;
    const stat = await fs.lstat(file).catch(() => undefined);
    if (!stat || stat.mtimeMs < since || stat.mtimeMs > until) return;
    const turn = await readCliTurn(file, id, stat).catch(() => undefined);
    if (!turn) return;
    records = buildCursorCliTranscriptRecords(turn.rows, id, turn.turnId, cwd, since,
      history.runtimeConfig, history.events);
  }
  if (!records.length) return;
  if (!history.allowTranscriptText) records[0]._cursorTranscriptUntil = until;
  applyCursorCliResourceContext(records, events, id, 'cursor-cli');
  const historyFile = path.join(dataDir, 'logs', 'cursor', 'history', `cursor-${localDateString(now)}.jsonl`);
  await appendBatchJsonl(historyFile, records, 'cursor-cli');
  return new Set(events);
}

async function main() {
  const dataDir = CURSOR_DATA_DIR;
  const raw = await readStdin();
  if (!raw || raw.trim().length === 0) {
    writeEmptyResponse();
    return;
  }

  const now = new Date();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Cursor on Windows may insert spurious 0x3F (?) after closing quotes in JSON
    // events containing Chinese text (GB18030 codepage maps some chars to ?).
    // The ? appears after a closing " and before a structural char (, } ]):
    //   "value"?,  → "value",
    //   "value"?}  → "value"}
    if (process.platform === 'win32') {
      const repaired = raw
        .replace(/"?\?,/g, '",')   // "?, or ?, before comma
        .replace(/"?\?}/g, '"}')   // "?} or ?} before }
        .replace(/"?\?]/g, '"]');  // "?] or ?] before ]
      if (repaired !== raw) {
        try {
          payload = JSON.parse(repaired);
        } catch {
          // repair didn't help
        }
      }
    }
    if (!payload) {
      await appendErrorJsonl(dataDir, now, {
        stage: 'parse',
        'error.type': 'invalid_json',
        'error.message': 'Invalid hook payload JSON',
        input_bytes: Buffer.byteLength(raw),
        input_sha256: hashJson(raw),
      });
      writeEmptyResponse();
      return;
    }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    await appendErrorJsonl(dataDir, now, {
      stage: 'validate',
      'error.type': 'invalid_payload_root',
      'error.message': 'Expected JSON object root payload',
      input_bytes: Buffer.byteLength(raw),
      input_sha256: hashJson(raw),
    });
    writeEmptyResponse();
    return;
  }

  // Installed hooks follow the collector, even if Cursor inherited a different
  // config override. Standalone hooks retain the normal environment fallback.
  let configPath;
  let implicitDefault = false;
  try {
    const marker = (await fs.readFile(new URL('./cursor-config-path', import.meta.url), 'utf8')).trim();
    if (marker.startsWith('{')) {
      const location = JSON.parse(marker);
      configPath = location.path;
      implicitDefault = location.implicitDefault === true;
    } else {
      configPath = marker; // Earlier deployments stored just the path.
    }
    if (typeof configPath !== 'string' || !path.isAbsolute(configPath)) {
      throw new Error('Invalid deployed Cursor config path');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    configPath = process.env.AGENT_DATA_COLLECTION_CONFIG?.trim();
    implicitDefault = !configPath;
  }
  configPath = (configPath || path.join(os.homedir(), '.loongsuite-pilot', 'config.json'))
    .replace(/^~(?=[/\\]|$)/, os.homedir());
  const runtimeConfig = loadHookRuntimeConfig(undefined, { configPath, implicitDefault });
  // Workspace exclusions and content capture must use the same file.
  process.env.AGENT_DATA_COLLECTION_CONFIG = configPath;
  const eventVariant = cursorVariantFromVersion(payload.cursor_version);
  // Only inspect the open journal when this event would otherwise be allowed
  // and the other Cursor source has a different policy.
  const captureContent = captureForVariant(eventVariant, runtimeConfig);
  const checkConflictingSource = captureContent && !captureForVariant(undefined, runtimeConfig);
  let internalEvent = toInternalEvent(payload, captureContent);
  const invocationResourceAttributes = collectResourceAttributesFromEnv(process.env, {
    agentId: 'cursor-cli',
  });
  if (Object.keys(invocationResourceAttributes).length > 0) {
    internalEvent.resource_attributes = invocationResourceAttributes;
  }
  try {
    internalEvent = appendEvent(internalEvent, checkConflictingSource ? (event, previous) => {
      const conflicting = previous.some(item => {
        if (item.conversation_id !== event.conversation_id) return false;
        const source = cursorVariantFromVersion(item.cursor_version);
        return source && source !== eventVariant;
      });
      return conflicting ? omitCursorEventContent(event) : event;
    } : undefined);
  } catch (err) {
    await appendErrorJsonl(dataDir, now, {
      stage: 'journal_append',
      'error.type': 'journal_failed',
      'error.message': err instanceof Error ? err.message : String(err),
      hookEvent: internalEvent.hook_event,
    });
    writeEmptyResponse();
    return;
  }

  if (!internalEvent.content_omitted && process.env.LOONGSUITE_CURSOR_RAW_TRACE === '1') {
    try {
      const rawFile = path.join(dataDir, 'logs', 'cursor', 'raw', 'cursor-raw-trace.jsonl');
      appendRawJsonl(rawFile, JSON.stringify({ _captured_at: now.toISOString(), ...payload }) + '\n',
        10 * 1024 * 1024, { diagnosticMaxBytes: 100 * 1024 * 1024 });
    } catch {
      // best-effort
    }
  }

  // Keep the journal available for a later retry once its policy can be read.
  if (!runtimeConfig.policyAvailable) {
    writeEmptyResponse();
    return;
  }

  // Ownership covers snapshot, history write and consumption. Other hooks may
  // append meanwhile; journal compaction preserves those appended events.
  await withAssemblyLock(async () => {
    const staleBefore = Date.now() - CURSOR_ORPHAN_GRACE_MS;
    const snapshot = readAllEvents();
    const recover = eventVariant === 'cursor-cli' && internalEvent.hook_event === 'sessionEnd'
      && payload.reason === 'completed' && !process.env.LOONGSUITE_CURSOR_PRINT_ID;
    const used = recover && await recoverCliTurn(internalEvent, payload.duration_ms, snapshot, runtimeConfig, dataDir, now);
    const { stops, remaining } = inspectTurnJournal(used ? snapshot.filter(e => !used.has(e)) : snapshot, staleBefore);
    if (remaining.length !== snapshot.length) rewriteJournal(remaining, snapshot);
    for (const stop of stops) {
      const isCurrentStop = internalEvent.hook_event === 'stop'
        && stop.conversation_id === internalEvent.conversation_id
        && stop.generation_id === internalEvent.generation_id
        && stop._journal_ts === internalEvent._journal_ts;
      await assembleJournalEvent(stop, dataDir, runtimeConfig, now, isCurrentStop, staleBefore);
    }
  });
  writeEmptyResponse();
}

async function assembleJournalEvent(internalEvent, dataDir, runtimeConfig, now, isCurrentStop, staleBefore) {
  // On stop: assemble turn and write history
  if (internalEvent.hook_event === 'stop') {
    try {
      const snapshot = readAllEvents();
      const allEvents = selectTurnEvents(snapshot, internalEvent);

      // NOTE: preToolUse events may arrive after stop is processed due to Cursor's
      // parallel hook invocation. When this happens, tool.call/result records are
      // absent from the output — this is a known Cursor hook timing limitation.

      // Another Stop in the same scan may already have consumed this turn.
      const hasPendingTurn = allEvents.some(e =>
        e.hook_event === 'beforeSubmitPrompt' &&
        e.conversation_id === internalEvent.conversation_id
      );
      if (!hasPendingTurn) return;

      // ─── Deferred-stop for Cursor CLI ───
      // Cursor CLI fires stop BEFORE afterAgentResponse. If there's a prompt but
      // no response yet for this conversation, defer assembly until the late
      // response arrives. IDE sessions always assemble immediately (abort/error
      // scenarios must not lose data).
      const convId = internalEvent.conversation_id;
      const history = prepareHistory(allEvents, convId, runtimeConfig);
      const { variant } = history;
      // Only the bounded CLI progress lookup can verify a deferred stop
      // against a transcript that may already contain a newer turn.
      const transcriptPath = history.allowTranscriptText && isCurrentStop
        ? internalEvent.transcript_path : undefined;
      const hasResponse = allEvents.some(e =>
        e.hook_event === 'afterAgentResponse' && e.conversation_id === convId
      );
      if (variant === 'cursor-cli' && !hasResponse) {
        // defer — afterAgentResponse handler will trigger assembly
        return;
      }

      let records;
      let consumedConversationIds;
      let assembledFromTranscript = false;
      // Pin the matching user row at Stop. By the time history drains, --resume
      // can already have written another turn with the same prompt and answer.
      const transcript = variant === 'cursor-cli' && history.allowTranscriptText && internalEvent.status === 'completed'
        ? await matchCliTranscript(internalEvent, history.events).catch(() => undefined) : undefined;

      // On Windows: use transcript as source of truth for text content.
      // This bypasses GB18030 codepage corruption of hook payload text.
      if (process.platform === 'win32' && transcriptPath) {
        const transcriptRecords = buildCursorRecordsFromTranscript(
          transcriptPath,
          history.events,
          { runtimeConfig: history.runtimeConfig, stopConversationId: convId, variant }
        );
        if (transcriptRecords && transcriptRecords.length > 0) {
          records = transcriptRecords;
          consumedConversationIds = new Set([convId]);
          assembledFromTranscript = true;
        }
      }

      // Fallback: use hook-event-driven assembleTurn (Mac/Linux or transcript unavailable)
      if (!records) {
        const result = assembleTurn(history.events, {
          progress: transcript?.progress,
          runtimeConfig: history.runtimeConfig,
          variant,
          stopConversationId: convId,
          transcriptPath,
          journalSnapshot: snapshot,
        });
        records = result.records;
        consumedConversationIds = result.consumedConversationIds;
      }

      // ─── Post-assembly: Skill Usage Detection from Transcript ───
      try {
        const transcriptPathForSkill = transcriptPath;
        const promptForSkill = allEvents.find(e =>
          e.hook_event === 'beforeSubmitPrompt' && e.conversation_id === convId
        );
        if (transcriptPathForSkill && promptForSkill?.prompt && records.length > 0) {
          const { detectSkillFromTranscript } = await import('./cursor/skill-detector.mjs');
          const detectedSkills = detectSkillFromTranscript(transcriptPathForSkill, promptForSkill.prompt);
          if (detectedSkills && detectedSkills.length > 0) {
            // The Windows transcript assembler already materializes transcript
            // Read tool_use entries. Synthesize only pure manual attachments on
            // that path; hook-event assembly still needs both evidence sources.
            const readSkills = filterSkillsForReadInjection(
              detectedSkills,
              assembledFromTranscript,
            );
            if (readSkills.length > 0) {
              injectSkillRecords(records, readSkills, history.runtimeConfig);
            }
          }
        }
      } catch { /* best-effort skill detection — never block output */ }

      if (['aborted', 'error', 'cancelled'].includes(internalEvent.status)) {
        const response = records.findLast(r => r['event.name'] === 'llm.response' && r['gen_ai.agent.scope'] !== 'subagent');
        if (response) response['agent.cursor.stop_status'] = internalEvent.status;
      }
      applyCursorCliResourceContext(records, allEvents, convId, variant);

      if (records.length > 0) {
        if (transcript) records[0]._cursorTranscriptTurn = transcript.turnId;
        else if (variant === 'cursor-cli') records[0]._cursorTranscriptUntil = Date.parse(internalEvent._journal_ts);
        const day = localDateString(now);
        const historyFile = path.join(dataDir, 'logs', 'cursor', 'history', `cursor-${day}.jsonl`);
        await appendBatchJsonl(historyFile, records, variant);
      }

      compactJournal(snapshot, consumedConversationIds, allEvents, staleBefore);
    } catch (err) {
      await appendErrorJsonl(dataDir, now, {
        stage: 'assemble',
        'error.type': 'assemble_failed',
        'error.message': err instanceof Error ? err.message : String(err),
      });
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch(async err => {
    await appendErrorJsonl(CURSOR_DATA_DIR, new Date(), {
      stage: 'runtime',
      'error.type': 'unhandled_exception',
      'error.message': err instanceof Error ? err.message : String(err),
    });
    writeEmptyResponse();
  });
}

export {
  applyCursorCliResourceContext,
  filterSkillsForReadInjection,
  findConversationResourceAttributes,
  injectSkillRecords,
};
