// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

/**
 * transcript-parser.mjs — Claude Code 原生 transcript JSONL 解析。
 *
 * Claude Code 在 ~/.claude/projects/<hash>/<sessionId>.jsonl 里存全部对话历史。
 * 同一 LLM 调用可能写入多条 assistant 记录(streaming chunks),共享 message.id;
 * 我们按 id 分组、合并、去重,提取每次 LLM 调用的 token usage、stop_reason、output content。
 *
 * v2 重构:
 *   - 时间戳全部从 transcript record.timestamp 字段获取(ISO8601),不再依赖 hook 事件推导
 *   - 新增 declaredToolIds: 从 output_content 的 tool_use block 提取 tool_use_id
 *   - 新增 toolDetails: 从 tool_use/tool_result record 提取每个 tool 的 call/result 时间和内容
 *   - turn 切分使用 user record 的 promptId 字段(Claude Code 的 turn 级标识符)
 *   - 支持 message.id 缺失的 assistant 记录(如 end_turn 的最终回答)
 *   - 删除 alignWithHookEvents / assignTimestamps (不再需要 hook 事件做时间校准)
 *
 * 增量约定:
 *   parseClaudeTranscript(path, byteOffset) 返回 { turns, nextOffset }
 */

import fs from 'node:fs';
import crypto from 'node:crypto';

export const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024; // 50 MB safety limit
const MISSING_PROMPT_ID = '__missing_prompt_id__';

// Claude Code 加载 skill 后,会以 isMeta user 记录注入 SKILL.md 内容,
// 首行形如 "Base directory for this skill: <绝对路径>"。模型触发的 Skill tool
// 通过 sourceToolUseID 关联;旧版本的模型触发正文可能没有 Base directory 头,
// 但 sourceToolUseID 仍可精确确认它属于 Skill。用户直接输入 /skill 时没有该 ID。
const SKILL_BASE_DIR_PREFIX = 'Base directory for this skill:';
const COMMAND_NAME_PATTERN = /<command-name>\s*\/([^<\s]+)\s*<\/command-name>/i;

/**
 * 从 isMeta 注入文本首行提取 skill 根目录,拼出根 SKILL.md 路径。
 * 只做原样拼接,不访问文件系统。
 * @returns {string|null} `<baseDir>/SKILL.md` 或 null(非 skill 注入)
 */
function extractSkillRootPath(text) {
  if (typeof text !== 'string' || !text.startsWith(SKILL_BASE_DIR_PREFIX)) return null;
  const nl = text.indexOf('\n');
  const firstLine = nl >= 0 ? text.slice(0, nl) : text;
  const baseDir = firstLine.slice(SKILL_BASE_DIR_PREFIX.length).trim();
  if (!baseDir) return null;
  return baseDir.replace(/[\\/]+$/, '') + '/SKILL.md';
}

function normalizeSkillName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/^\/+/, '');
  return name || null;
}

function extractSlashCommandName(text) {
  if (typeof text !== 'string') return null;
  return normalizeSkillName(text.match(COMMAND_NAME_PATTERN)?.[1]);
}

function extractSkillNameFromRootPath(rootPath) {
  if (typeof rootPath !== 'string') return null;
  const parts = rootPath.replace(/[\\/]+SKILL\.md$/i, '').split(/[\\/]/).filter(Boolean);
  return normalizeSkillName(parts.at(-1));
}

function isMetaRecord(record) {
  return record?.isMeta === true || record?.isMeta === 'true';
}

function isSyntheticAssistantRecord(record) {
  return record?.type === 'assistant' && record?.message?.model === '<synthetic>';
}

function normalizeApiErrorType(value) {
  if (typeof value !== 'string') return 'model_error';
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 64);
  return normalized || 'model_error';
}

function extractApiError(record) {
  if (record?.isApiErrorMessage !== true) return null;
  const status = Number(record.apiErrorStatus);
  const requestId = typeof record.requestId === 'string' && record.requestId.length > 0
    ? record.requestId.slice(0, 256)
    : null;
  return {
    type: normalizeApiErrorType(record.error),
    status_code: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    request_id: requestId,
  };
}

function promptMapKey(promptId) {
  return promptId || MISSING_PROMPT_ID;
}

function isToolResultContent(content) {
  return Array.isArray(content) &&
    content.every((p) => p && p.type === 'tool_result');
}

function extractTextContent(content) {
  return Array.isArray(content)
    ? content.map((p) => (p && p.type === 'text' ? (p.text || p.content || '') : '')).join('')
    : (typeof content === 'string' ? content : '');
}

function parseTimestampMs(ts) {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function laterTimestamp(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs === null) return b;
  if (bMs === null) return a;
  return bMs > aMs ? b : a;
}

function normalizeRequestStart(candidate, responseTs) {
  if (!candidate) return responseTs || null;
  const candidateMs = parseTimestampMs(candidate);
  const responseMs = parseTimestampMs(responseTs);
  if (candidateMs !== null && responseMs !== null && candidateMs > responseMs) {
    // Defense against transcript anomalies: a request start later than its own
    // response is impossible and would produce a negative-duration OTLP span.
    return responseTs;
  }
  return candidate;
}

function fillRequestStartTimes(llmCalls, promptTimestamp) {
  // Apply the same source-time fallback to every call, including turns without
  // promptId. Keep this scoped to one turn so unrelated prompts cannot leak in.
  let fallbackTs = promptTimestamp || llmCalls[0]?.timestamp || null;
  for (const call of llmCalls) {
    const candidate = call.request_start_time || fallbackTs || call.timestamp || null;
    call.request_start_time = normalizeRequestStart(candidate, call.timestamp);
    fallbackTs = laterTimestamp(fallbackTs, call.timestamp);
  }
}

// Native builds record the immutable request shape once and refer to it by
// hash. Persist only bounded file positions, never the system prompt itself.
// Follow references in the same session and file generation exclusively.
function requestIndex(file, identity, saved) {
  const refs = new Map();
  const shapes = new Map();
  const locations = new Map(saved?.identity === identity ? saved.locations : []);
  const maxBytes = 1024 * 1024;
  let budget = 4 * maxBytes;
  function remember(row, offset, bytes) {
    const key = row.shapeHash;
    if (typeof key !== 'string' || !key || key.length > 128 || bytes > maxBytes) return;
    locations.delete(key);
    locations.set(key, { offset, bytes });
    if (locations.size > 16) {
      const oldest = locations.keys().next().value;
      locations.delete(oldest);
      shapes.delete(oldest);
    }
    shapes.set(key, { sessionId: row.sessionId, system: row.shape?.system });
  }
  function shape(key) {
    if (shapes.has(key)) return shapes.get(key);
    const loc = locations.get(key);
    if (!loc || !Number.isSafeInteger(loc.bytes) || loc.bytes <= 0 || loc.bytes > maxBytes || loc.bytes > budget) return;
    budget -= loc.bytes;
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const stat = fs.fstatSync(fd);
      if (`${stat.dev}:${stat.ino}` !== identity) return;
      const bytes = Buffer.alloc(loc.bytes);
      if (fs.readSync(fd, bytes, 0, bytes.length, loc.offset) !== bytes.length) return;
      const row = JSON.parse(bytes.toString());
      if (row.type !== 'api-request-shape' || row.shapeHash !== key) return;
      const entry = { sessionId: row.sessionId, system: row.shape?.system };
      shapes.set(key, entry);
      return entry;
    } catch { return undefined; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return {
    remember,
    add(row) {
      if (typeof row.id !== 'string' || !row.id) return;
      const { sessionId, shapeHash, timestamp } = row;
      refs.set(row.id, refs.has(row.id) ? null : { sessionId, shapeHash, timestamp });
    },
    lookup(row) {
      const request = refs.get(row.requestRef);
      if (!request || !row.sessionId || row.sessionId !== request.sessionId) return;
      const source = shape(request.shapeHash);
      const system = source?.sessionId === row.sessionId ? source.system : undefined;
      return {
        timestamp: request.timestamp,
        shapeHash: request.shapeHash,
        system: Array.isArray(system) ? system.filter(part => part?.type === 'text'
          && typeof part.text === 'string' && !part.text.startsWith('x-anthropic-billing-header:'))
          .map(part => ({ type: 'text', content: part.text })) : [],
      };
    },
    checkpoint: () => locations.size ? { identity, locations: [...locations] } : undefined,
  };
}

/**
 * 解析 Claude Code transcript JSONL 文件。
 *
 * @param {string} transcriptPath - transcript 文件路径
 * @param {number} byteOffset - 增量读取起点(字节偏移)
 * @param {{ promptId: string, sourceIdentity?: string, leadingUnkeyedOnly?: boolean, firstPrompt?: boolean, progress?: boolean, resume?: boolean }} [stopBoundary]
 *   A queued Stop reads only complete records and cannot consume a later prompt.
 * @returns {{ turns: Array, nextOffset: number, sourceIdentity?: string, sawStopPrompt?: boolean, unkeyedPromptCount?: number }}
 *   turns: 按 promptId 切分的 turn 数组,每个 turn 包含 llmCalls + prompt + timestamps
 */
export function parseClaudeTranscript(transcriptPath, byteOffset = 0, stopBoundary, requestShapes) {
  if (!transcriptPath) return { turns: [], nextOffset: byteOffset };

  let buffer;
  let readFrom;
  let sourceIdentity;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const stat = fs.fstatSync(fd);
    sourceIdentity = `${stat.dev}:${stat.ino}`;
    if ((stopBoundary?.leadingUnkeyedOnly || stopBoundary?.firstPrompt) &&
      (stopBoundary.sourceIdentity !== sourceIdentity || byteOffset > stat.size || stat.size - byteOffset > MAX_TRANSCRIPT_BYTES)) {
      return { turns: [], nextOffset: byteOffset, sourceIdentity };
    }
    if (stopBoundary && (byteOffset > stat.size
      || (stopBoundary.sourceIdentity && stopBoundary.sourceIdentity !== sourceIdentity))) byteOffset = 0;

    if (byteOffset >= stat.size) return { turns: [], nextOffset: byteOffset, sourceIdentity };

    readFrom = Math.max(byteOffset, stat.size - MAX_TRANSCRIPT_BYTES, 0);
    buffer = Buffer.allocUnsafe(stat.size - readFrom);
    buffer = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, readFrom));
    if (readFrom > byteOffset) {
      const firstNewline = buffer.indexOf(10);
      if (firstNewline < 0) return { turns: [], nextOffset: byteOffset, sourceIdentity };
      readFrom += firstNewline + 1;
      buffer = buffer.subarray(firstNewline + 1);
    }
  } catch {
    return { turns: [], nextOffset: byteOffset, ...(stopBoundary?.progress ? { readFailed: true } : {}) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  if (stopBoundary) buffer = buffer.subarray(0, buffer.lastIndexOf(10) + 1);
  let nextOffset = readFrom + buffer.length;

  // Phase 1: 收集 assistant 分组 + 顺序的对话记录 + 时间戳
  const requests = requestIndex(transcriptPath, sourceIdentity, requestShapes);
  const assistantGroups = new Map(); // message.id → group
  const conversationRecords = []; // [{ type:'user'|'assistant', ... }]
  const toolResultTimestamps = new Map(); // tool_use_id → ISO8601 timestamp
  const toolResultContents = new Map(); // tool_use_id → result content
  const toolResultErrors = new Map(); // tool_use_id → boolean (is_error)
  const subagentInfoByToolId = new Map(); // Agent tool_use_id → { agentId, agentType }
  const skillToolsById = new Map(); // Skill tool_use_id → { name, promptId }
  const slashCommandsByPromptId = new Map(); // promptId → { name, timestamp }
  const notifications = [];
  const skillLoads = []; // 从 skill isMeta 注入还原的加载事实
  // An incremental read retains the previous assistant and its tool results:
  // they form the next request delta. Only resume on the verified file.
  const resume = stopBoundary?.resume && readFrom === byteOffset && readFrom > 0
    && stopBoundary.sourceIdentity === sourceIdentity;
  let currentPromptId = resume ? stopBoundary.promptId : null; // 当前 turn 的 promptId(从 user record 提取)
  let lineOffset = 0;
  let sawStopPrompt = Boolean(resume);
  if (resume) conversationRecords.push({ type: 'user', promptId: currentPromptId, isMeta: true });
  let unkeyedPromptCount = 0;
  let firstPromptId;

  for (const line of buffer.toString('utf8').split('\n')) {
    const lineStart = readFrom + lineOffset;
    const lf = buffer.indexOf(10, lineOffset);
    lineOffset = lf < 0 ? buffer.length : lf + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;

    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const recordType = record.type;
    if (!recordType) continue;
    if (stopBoundary?.child && ['assistant', 'user'].includes(recordType)
      && (record.agentId !== stopBoundary.child.agentId || record.sessionId !== stopBoundary.sessionId
        || record.isSidechain !== true)) {
      // A replaced file or a forked root prefix must never become child work.
      return { turns: [], nextOffset: byteOffset };
    }

    if (recordType === 'api-request-shape') {
      requests.remember(record, lineStart, readFrom + lineOffset - lineStart);
    } else if (recordType === 'api-request') {
      requests.add(record);
    } else if (recordType === 'assistant') {
      if (stopBoundary?.leadingUnkeyedOnly && !unkeyedPromptCount) break;
      const apiError = extractApiError(record);
      if (isSyntheticAssistantRecord(record) && !apiError) {
        continue;
      }

      const msg = record.message;
      if (!msg) continue;

      // 支持 msg.id 缺失: 生成合成 ID
      const msgId = msg.id || `_syn_${crypto.randomUUID()}`;
      const recordTs = record.timestamp || null;

      if (!assistantGroups.has(msgId)) {
        assistantGroups.set(msgId, {
          id: msgId,
          offset: lineStart,
          chunks: [],
          usage: null,
          model: null,
          stop_reason: null,
          requestId: null,
          native: null,
          order: conversationRecords.length,
          firstTimestamp: recordTs,
          toolUseTimestamps: new Map(),
          promptId: currentPromptId,
          apiError,
        });
        conversationRecords.push({ type: 'assistant', msgId, promptId: currentPromptId, cwd: record.cwd });
      }

      const group = assistantGroups.get(msgId);
      if (!group.firstTimestamp && recordTs) group.firstTimestamp = recordTs;

      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          group.chunks.push(block);
          if (block.type === 'tool_use' && block.id && recordTs) {
            group.toolUseTimestamps.set(block.id, recordTs);
          }
          if (block.type === 'tool_use' && block.name === 'Skill' && block.id) {
            skillToolsById.set(block.id, {
              name: normalizeSkillName(block.input?.skill || block.input?.name),
              promptId: currentPromptId,
            });
          }
        }
      }
      group.requestId ||= record.requestId;
      group.native ??= requests.lookup(record);
      if (msg.usage) group.usage = msg.usage;
      if (msg.model) group.model = msg.model;
      if (msg.stop_reason) group.stop_reason = msg.stop_reason;
      if (apiError) group.apiError = apiError;
    } else if (recordType === 'user') {
      const msg = record.message;
      if (!msg) continue;
      const recordTs = record.timestamp || null;
      const promptId = record.promptId || null;
      const isMeta = isMetaRecord(record);

      if (stopBoundary && !isMeta && !isToolResultContent(msg.content)) {
        // A Stop without a prompt ID can only own the first prompt after a
        // verified cursor. Keep the next prompt for its own Stop.
        if (stopBoundary.firstPrompt) {
          if (firstPromptId !== undefined && (!promptId || promptId !== firstPromptId)) {
            nextOffset = lineStart;
            break;
          }
          firstPromptId = promptId;
        }
        if (stopBoundary.leadingUnkeyedOnly) {
          if (promptId || unkeyedPromptCount) {
            nextOffset = lineStart;
            break;
          }
          currentPromptId = null;
        }
        // A later user prompt can also come from a transcript version that
        // omits its ID. Leave its bytes available for its own Stop.
        if (sawStopPrompt && stopBoundary.promptId !== promptId) {
          nextOffset = lineStart;
          break;
        }
        if (promptId && promptId === stopBoundary.promptId) sawStopPrompt = true;
        if (!promptId) unkeyedPromptCount++;
      }

      // promptId 变化 = 新 turn 开始
      if (promptId) currentPromptId = promptId;

      const userContent = msg.content;
      if (record.origin?.kind === 'task-notification' && record.promptSource === 'system'
        && promptId && typeof userContent === 'string' && userContent.startsWith('<task-notification>')
        && record.uuid && Number.isFinite(Date.parse(recordTs))) {
        const agentId = userContent.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
        const callId = userContent.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
        const status = userContent.match(/<status>(completed|failed|killed|cancelled)<\/status>/)?.[1];
        const body = userContent.match(/<result>([\s\S]*?)<\/result>/)?.[1];
        if (agentId && callId && status && (body || status !== 'completed')) {
          notifications.push({ agentId, callId, status, body, promptId, uuid: record.uuid,
            time: String(BigInt(Date.parse(recordTs)) * 1000000n) });
        }
      }
      const userText = extractTextContent(userContent);
      let metaKind = null;

      if (!isMeta) {
        const commandName = extractSlashCommandName(userText);
        if (commandName) {
          slashCommandsByPromptId.set(promptMapKey(currentPromptId), {
            name: commandName,
            timestamp: recordTs,
          });
        }
      }

      // Skill isMeta 是 Claude 实际注入给后续 LLM 的上下文。无论是否带
      // sourceToolUseID,带标准 Base directory 头的记录都识别。旧格式可能没有
      // 该头,此时仅在 sourceToolUseID 精确指向真实 Skill tool_use 时识别。
      if (isMeta) {
        const rootPath = extractSkillRootPath(userText);
        const sourceToolUseId = record.sourceToolUseID || null;
        const sourceTool = sourceToolUseId ? skillToolsById.get(sourceToolUseId) : null;
        if (rootPath || sourceTool) {
          const slashCommand = slashCommandsByPromptId.get(promptMapKey(currentPromptId));
          const name = sourceTool?.name
            || slashCommand?.name
            || extractSkillNameFromRootPath(rootPath);
          const trigger = sourceTool
            ? 'model_tool'
            : slashCommand
              ? 'slash_command'
              : 'runtime_meta';

          metaKind = 'skill_context';
          skillLoads.push({
            promptId: currentPromptId,
            trigger,
            sourceToolUseId,
            name,
            id: name,
            rootPath,
            content: userContent,
            metaUuid: record.uuid || null,
            commandTimestamp: slashCommand?.timestamp || null,
            metaTimestamp: recordTs,
          });
        }
      }

      // 提取 tool_result 的时间戳和内容
      if (Array.isArray(userContent)) {
        for (const part of userContent) {
          if (part && part.type === 'tool_result' && part.tool_use_id) {
            if (recordTs) toolResultTimestamps.set(part.tool_use_id, recordTs);
            const resultContent = part.content || part.output || part.result || '';
            toolResultContents.set(part.tool_use_id, resultContent);
            if (part.is_error) toolResultErrors.set(part.tool_use_id, true);
            const agentId = record.toolUseResult?.agentId || record.toolUseResult?.agent_id;
            if (agentId) {
              subagentInfoByToolId.set(part.tool_use_id, {
                agentId,
                agentType: record.toolUseResult?.agentType
                  || record.toolUseResult?.agent_type
                  || '',
                status: record.toolUseResult?.status || '',
                isAsync: record.toolUseResult?.isAsync === true
                  || record.toolUseResult?.is_async === true,
              });
            }
          }
        }
      }

      conversationRecords.push({
        type: 'user',
        content: userContent,
        timestamp: recordTs,
        promptId: currentPromptId,
        isMeta,
        metaKind,
        cwd: record.cwd,
        isSidechain: record.isSidechain === true,
        uuid: record.uuid || null,
      });
    }
  }

  if (assistantGroups.size === 0) {
    const shapes = requests.checkpoint();
    return { turns: [], nextOffset, sourceIdentity, sawStopPrompt, unkeyedPromptCount,
      ...(shapes ? { requestShapes: shapes } : {}) };
  }

  // Phase 2: 每组内 content blocks 去重(streaming chunks 会重复)
  for (const group of assistantGroups.values()) {
    group.mergedContent = deduplicateContentBlocks(group.chunks);
    delete group.chunks;
  }

  // Phase 3: 构建 llm_call 事件(带时间戳 + tool 归属信息)
  const llmCalls = [];
  const conversationHistoryByPromptId = new Map();
  const lastToolResultTsByPromptId = new Map();
  const historyForPrompt = (promptId) => {
    const key = promptMapKey(promptId);
    if (!conversationHistoryByPromptId.has(key)) {
      conversationHistoryByPromptId.set(key, { messages: [], emittedCount: 0 });
    }
    return conversationHistoryByPromptId.get(key);
  };
  const updateLastToolResultTs = (promptId, ts) => {
    if (!ts) return;
    const key = promptMapKey(promptId);
    const prev = lastToolResultTsByPromptId.get(key);
    if (!prev || ts > prev) lastToolResultTsByPromptId.set(key, ts);
  };

  for (const rec of conversationRecords) {
    if (rec.type === 'user') {
      const history = historyForPrompt(rec.promptId);
      if (!rec.isMeta || rec.metaKind === 'skill_context') {
        history.messages.push({ role: 'user', content: rec.content });
      }
      if (!rec.isMeta && Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (part && part.type === 'tool_result' && part.tool_use_id) {
            const ts = toolResultTimestamps.get(part.tool_use_id);
            updateLastToolResultTs(rec.promptId, ts);
          }
        }
      }
    } else if (rec.type === 'assistant') {
      const group = assistantGroups.get(rec.msgId);
      if (!group) continue;

      const usage = group.usage || {};
      const inputTokens = usage.input_tokens || 0;
      const outputTokens = usage.output_tokens || 0;
      const cacheRead = usage.cache_read_input_tokens || 0;
      const cacheCreate = usage.cache_creation_input_tokens || 0;

      const history = historyForPrompt(group.promptId);
      const delta = history.messages.slice(history.emittedCount);

      const declaredToolIds = [];
      for (const block of group.mergedContent) {
        if (block.type === 'tool_use' && block.id) {
          declaredToolIds.push(block.id);
        }
      }

      const toolDetails = new Map();
      for (const toolId of declaredToolIds) {
        const callTs = group.toolUseTimestamps.get(toolId) || group.firstTimestamp;
        const resultTs = toolResultTimestamps.get(toolId) || null;
        const resultContent = toolResultContents.get(toolId) || '';
        const isError = toolResultErrors.get(toolId) || false;
        const subagentInfo = subagentInfoByToolId.get(toolId);
        toolDetails.set(toolId, {
          call: callTs,
          result: resultTs,
          resultContent,
          isError,
          ...(subagentInfo || {}),
        });
      }

      const toolEnd = lastToolResultTsByPromptId.get(promptMapKey(group.promptId));
      const nativeStart = group.native?.timestamp;
      const requestStartTime = parseTimestampMs(nativeStart) !== null &&
        parseTimestampMs(nativeStart) <= parseTimestampMs(group.firstTimestamp)
        ? laterTimestamp(toolEnd, nativeStart) : toolEnd || null;

      llmCalls.push({
        type: 'llm_call',
        timestamp: group.firstTimestamp,
        request_start_time: requestStartTime,
        protocol: 'anthropic',
        model: group.apiError ? 'unknown' : (group.model || 'unknown'),
        message_id: group.id,
        ...(group.native?.system.length ? { system: group.native.system, shapeHash: group.native.shapeHash } : {}),
        ...(typeof group.requestId === 'string' && group.requestId ? { request_id: group.requestId.slice(0, 256) } : {}),
        ...(stopBoundary?.progress ? {
          offset: group.offset,
          finished: Boolean(group.stop_reason && group.usage),
        } : {}),
        input_messages: delta,
        _input_is_delta: true,
        output_content: group.apiError ? [] : group.mergedContent,
        stop_reason: group.apiError ? 'error' : (group.stop_reason || 'end_turn'),
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreate,
        declaredToolIds,
        toolDetails,
        promptId: group.promptId,
        api_error: group.apiError,
      });

      // Only advance past messages that were part of this request. The
      // assistant response becomes new history for the next LLM request and
      // must be emitted together with any following tool_result message.
      history.emittedCount = history.messages.length;
      if (!group.apiError) {
        history.messages.push({
          role: 'assistant',
          content: group.mergedContent,
        });
      }

      for (const toolId of declaredToolIds) {
        const ts = toolResultTimestamps.get(toolId);
        updateLastToolResultTs(group.promptId, ts);
      }
    }
  }

  // Phase 4: 按 promptId 切分 turns
  const turns = splitIntoTurns(conversationRecords, llmCalls, skillLoads);
  if (notifications.length) {
    for (const turn of turns) turn.notifications = notifications.filter(n => n.promptId === turn.promptId);
  }

  const shapes = requests.checkpoint();
  return { turns, nextOffset, sourceIdentity, sawStopPrompt, unkeyedPromptCount,
    ...(shapes ? { requestShapes: shapes } : {}) };
}

/**
 * 按 promptId 切分 turns。
 *
 * Claude Code 的每条 user record 携带 promptId(turn 级标识符),
 * 同一 turn 内所有 user record 共享同一 promptId。
 * promptId 变化 = 新 turn 开始。
 */
function splitIntoTurns(conversationRecords, llmCalls, skillLoads = []) {
  if (llmCalls.length === 0) return [];

  // 收集所有出现的 promptId(按首次出现顺序)
  const promptIdOrder = [];
  const promptIdSet = new Set();
  const promptIdInfo = new Map(); // promptId → { promptText, promptTimestamp }
  const promptIdBoundaryTs = new Map(); // promptId → 首条 user record 时间(含 meta)
  const workspaces = new Map();
  for (const rec of conversationRecords) {
    const id = promptMapKey(rec.promptId);
    let scope = workspaces.get(id);
    if (!scope) workspaces.set(id, scope = { paths: new Set(), hasPrompt: false, unproven: false });
    if (rec.cwd) scope.paths.add(rec.cwd);
    if (rec.type === 'user' && !rec.isMeta && !isToolResultContent(rec.content)) {
      scope.hasPrompt = true;
      if (typeof rec.cwd !== 'string' || !rec.cwd || rec.isSidechain) scope.unproven = true;
    }
  }
  const repositoryEvidence = (promptId) => {
    const scope = workspaces.get(promptMapKey(promptId));
    return scope?.hasPrompt && !scope.unproven ? { repositoryCwds: [...scope.paths] } : {};
  };

  for (const rec of conversationRecords) {
    if (rec.type !== 'user' || !rec.promptId) continue;
    if (!promptIdSet.has(rec.promptId)) {
      promptIdSet.add(rec.promptId);
      promptIdOrder.push(rec.promptId);
    }

    if (!promptIdBoundaryTs.has(rec.promptId) && rec.timestamp) {
      promptIdBoundaryTs.set(rec.promptId, rec.timestamp);
    }

    if (promptIdInfo.has(rec.promptId) || rec.isMeta || isToolResultContent(rec.content)) {
      continue;
    }

    promptIdInfo.set(rec.promptId, {
      promptText: extractTextContent(rec.content),
      promptTimestamp: rec.timestamp,
    });
  }

  if (promptIdOrder.length === 0) {
    // 当前片段没有 promptId，fallback 为单 turn。
    const firstTs = llmCalls[0]?.timestamp || null;
    fillRequestStartTimes(llmCalls, firstTs);
    return [{
      promptId: null,
      prompt: '',
      promptTimestamp: firstTs,
      llmCalls,
      skillLoads,
      ...repositoryEvidence(null),
    }];
  }

  // 按 promptId 分组 llmCalls
  const turns = [];
  for (const pid of promptIdOrder) {
    const turnLlmCalls = llmCalls.filter((c) => c.promptId === pid);
    if (turnLlmCalls.length === 0) continue;

    const info = promptIdInfo.get(pid) || {};
    const promptTimestamp = info.promptTimestamp || promptIdBoundaryTs.get(pid) || turnLlmCalls[0]?.timestamp || null;

    fillRequestStartTimes(turnLlmCalls, promptTimestamp);

    turns.push({
      promptId: pid,
      prompt: info.promptText || '',
      promptTimestamp,
      llmCalls: turnLlmCalls,
      skillLoads: skillLoads.filter((load) => load.promptId === pid),
      ...repositoryEvidence(pid),
    });
  }

  // 处理没有 promptId 的 llmCalls (edge case: assistant record 出现在任何 user record 之前)
  const orphanCalls = llmCalls.filter((c) => !c.promptId);
  if (orphanCalls.length > 0) {
    // 无法归属的 assistant 使用独立 fallback turn,不能污染任何真实 promptId。
    fillRequestStartTimes(orphanCalls, orphanCalls[0]?.timestamp);
    turns.push({
      promptId: null,
      prompt: '',
      promptTimestamp: orphanCalls[0]?.timestamp || null,
      llmCalls: orphanCalls,
      skillLoads: skillLoads.filter((load) => !load.promptId),
    });
  }

  return turns;
}

/**
 * Streaming chunks 内容块去重:
 *   - text:取最长一份(streaming 中后到的更完整)
 *   - thinking:同上
 *   - tool_use:按 id 去重
 *   - 其他(image 等):原样保留
 */
export function deduplicateContentBlocks(blocks) {
  if (!blocks || blocks.length === 0) return [];

  const result = [];
  const seenToolUseIds = new Set();
  let bestText = null;
  let bestThinking = null;

  for (const block of blocks) {
    if (!block || !block.type) continue;

    if (block.type === 'text') {
      if (!bestText || (block.text || '').length > (bestText.text || '').length) {
        bestText = block;
      }
    } else if (block.type === 'thinking') {
      if (!bestThinking || (block.thinking || '').length > (bestThinking.thinking || '').length) {
        bestThinking = block;
      }
    } else if (block.type === 'tool_use') {
      if (block.id && !seenToolUseIds.has(block.id)) {
        seenToolUseIds.add(block.id);
        result.push(block);
      } else if (!block.id) {
        result.push(block);
      }
    } else {
      result.push(block);
    }
  }

  // 自然顺序:thinking → text → tool_use
  if (bestText) result.unshift(bestText);
  if (bestThinking) result.unshift(bestThinking);

  return result;
}
