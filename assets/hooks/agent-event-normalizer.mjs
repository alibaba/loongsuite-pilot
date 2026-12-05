import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isQoderIdeaSession } from './shared/qoder-db-utils.mjs';

const MESSAGE_CONTENT_FIELDS = new Set([
  'gen_ai.input.messages',
  'gen_ai.input.messages_delta',
  'gen_ai.input.multimodal_metadata',
  'gen_ai.input.multimodal_metadata_delta',
  'gen_ai.output.messages',
  'gen_ai.output.messages_delta',
  'gen_ai.output.multimodal_metadata',
  'gen_ai.system_instructions',
  'gen_ai.tool.definitions',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'input.messages',
  'input.messages_delta',
  'output.messages',
  'tool.arguments',
  'tool.result.payload',
  'content',
  'error_message',
  'inlineDiffMessage',
  'agent.content',
  'agent.inline_diff_message',
  'error.message',
]);

const MESSAGE_CONTENT_SOURCE_KEYS = new Set([
  'attachments',
  'content',
  'error_message',
  'inlineDiffMessage',
  'input',
  'input_messages',
  'input_messages_delta',
  'new_string',
  'old_string',
  'output_messages',
  'prompt',
  'result_json',
  'text',
  'toolUseResult',
  'tool_input',
  'tool_output',
  'tool_results',
]);

const CURSOR_MAPPED_SOURCE_KEYS = new Set([
  'cache_read_tokens',
  'cache_write_tokens',
  'conversation_id',
  'cost_cache_read',
  'cost_cache_write',
  'cost_input',
  'cost_output',
  'cost_total',
  'duration',
  'duration_ms',
  'error',
  'error_message',
  'error_type',
  'event.id',
  'event.name',
  'failure_type',
  'generation_id',
  'gen_ai.agent.type',
  'gen_ai.provider.name',
  'gen_ai.request.model',
  'gen_ai.response.model',
  'gen_ai.session.id',
  'gen_ai.step.id',
  'gen_ai.turn.id',
  'hookEvent',
  'hookEventName',
  'hook_event_name',
  'input_messages',
  'input_messages_delta',
  'input_messages_hash',
  'input_tokens',
  'model',
  'observed_time_unix_nano',
  'output_tokens',
  'prompt',
  'provider',
  'provider.name',
  'provider_name',
  'response_finish_reasons',
  'result_json',
  'session.id',
  'session_id',
  'step_id',
  'text',
  'time_unix_nano',
  'timestamp',
  'tool_input',
  'tool_name',
  'tool_output',
  'tool_results',
  'tool_use_id',
  'total_tokens',
  'turn.id',
  'turn_id',
  'user.id',
  'userId',
  'user_id',
]);

const QODER_MAPPED_SOURCE_KEYS = new Set([
  'conversation_id',
  'cwd',
  'entrypoint',
  'event.id',
  'event_type',
  'gen_ai.session.id',
  'hookEvent',
  'hook_event_name',
  'message',
  'observed_time_unix_nano',
  'sessionId',
  'session_id',
  'sessionid',
  'timestamp',
  'time_unix_nano',
  'toolUseResult',
  'tool_input',
  'tool_name',
  'tool_use_id',
  'turn_id',
  'type',
  'user.id',
  'userId',
  'user_id',
  'uuid',
]);

const COPILOT_MAPPED_SOURCE_KEYS = new Set([
  'apiCallId',
  'chosenModel',
  'cwd',
  'decisionSource',
  'event.id',
  'event.name',
  'gen_ai.session.id',
  'hookEvent',
  'hook_event_name',
  'hookInvocationId',
  'interactionId',
  'interaction_id',
  'model',
  'newModel',
  'observed_time_unix_nano',
  'parentAgentTaskId',
  'permissionMode',
  'permissionRequest',
  'promptRequest',
  'reasoningEffort',
  'reasoningOpaque',
  'reasoningText',
  'requestId',
  'routingMethod',
  'sessionId',
  'session_id',
  'shutdownType',
  'timestamp',
  'time_unix_nano',
  'toolCallId',
  'tool_call_id',
  'toolName',
  'tool_name',
  'toolRequests',
  'toolTelemetry',
  'turnId',
  'turn_id',
  'user.id',
]);

export function sanitizeObject(obj) {
  if (obj === null || obj === undefined) return undefined;
  if (Array.isArray(obj)) {
    const list = obj.map(item => sanitizeObject(item)).filter(item => item !== undefined);
    return list.length > 0 ? list : undefined;
  }
  if (typeof obj !== 'object') return obj;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const cleaned = sanitizeObject(value);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function timestampToUnixNanos(value = Date.now()) {
  if (value instanceof Date) return `${value.getTime()}000000`;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{16,}$/.test(trimmed)) return trimmed;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return timestampToUnixNanos(numeric);
    const parsed = Date.parse(trimmed);
    return timestampToUnixNanos(Number.isNaN(parsed) ? Date.now() : parsed);
  }
  if (!Number.isFinite(value)) return timestampToUnixNanos(Date.now());
  if (value >= 1e16) return String(Math.trunc(value));
  if (value >= 1e12) return `${Math.trunc(value)}000000`;
  return `${Math.trunc(value * 1000)}000000`;
}

export function getStringValue(data, key) {
  const val = data?.[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

export function getNumberValue(data, key) {
  const val = data?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

export function toJsonValue(value) {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const list = value.map(item => toJsonValue(item)).filter(item => item !== undefined);
    return list.length > 0 ? list : undefined;
  }
  if (typeof value === 'object') return toJsonObject(value);
  return String(value);
}

export function toJsonObject(value) {
  const out = {};
  for (const [key, raw] of Object.entries(value ?? {})) {
    const json = toJsonValue(raw);
    if (json !== undefined) out[key] = json;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hashJson(value) {
  try {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    return crypto.createHash('sha256').update(serialized).digest('hex');
  } catch {
    return undefined;
  }
}

export function loadHookRuntimeConfig(dataDir, { fallbackToHome = false, configPath: resolvedConfigPath, implicitDefault = false } = {}) {
  const explicitConfig = resolvedConfigPath ?? process.env.AGENT_DATA_COLLECTION_CONFIG?.trim();
  const homeConfigPath = path.join(os.homedir(), '.loongsuite-pilot', 'config.json');
  let configPath = explicitConfig || (dataDir ? path.join(dataDir, 'config.json') : homeConfigPath);
  if (configPath === '~') configPath = os.homedir();
  else if (configPath.startsWith('~/') || (process.platform === 'win32' && configPath.startsWith('~\\'))) {
    configPath = path.join(os.homedir(), configPath.slice(2));
  }
  const configPaths = [configPath];
  if (!explicitConfig && fallbackToHome && path.resolve(configPath) !== path.resolve(homeConfigPath)) {
    configPaths.push(homeConfigPath);
  }
  let file = {};
  let policyAvailable = true;
  for (const candidate of configPaths) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed;
      else policyAvailable = false;
    } catch (error) {
      // Only an absent implicit config permits a fallback or the defaults.
      if (error.code === 'ENOENT' && (!explicitConfig || implicitDefault)) continue;
      policyAvailable = false;
    }
    break;
  }

  const envBool = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    return raw === '1' || raw.toLowerCase() === 'true';
  };
  const upstreamLink = file.upstreamLink && typeof file.upstreamLink === 'object'
    ? file.upstreamLink
    : {};

  return {
    policyAvailable,
    userId: process.env.LOONGSUITE_PILOT_USER_ID
      || file.userId
      || file['user.id']
      || os.hostname(),
    agents: file.agents && typeof file.agents === 'object' ? file.agents : {},
    upstreamLink: {
      enabled: envBool(
        'LOONGSUITE_PILOT_UPSTREAM_LINK',
        upstreamLink.enabled === true,
      ),
      propagateToTools: envBool(
        'LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_TOOLS',
        upstreamLink.propagateToTools === true,
      ),
      generateTraceWhenMissing: envBool(
        'LOONGSUITE_PILOT_UPSTREAM_LINK_GENERATE_TRACE_WHEN_MISSING',
        upstreamLink.generateTraceWhenMissing === true,
      ),
    },
  };
}

export function inferProviderName(record) {
  const explicit = getStringValue(record, 'gen_ai.provider.name')
    || getStringValue(record, 'provider.name')
    || getStringValue(record, 'provider')
    || getStringValue(record, 'provider_name');
  if (explicit) return explicit;

  const model = (
    getStringValue(record, 'gen_ai.request.model')
    || getStringValue(record, 'request.model')
    || getStringValue(record, 'gen_ai.response.model')
    || getStringValue(record, 'response.model')
    || getStringValue(record, 'model')
    || ''
  ).toLowerCase();
  if (/claude|anthropic/.test(model)) return 'anthropic';
  if (/gpt|openai|codex/.test(model)) return 'openai';
  if (/qwen|tongyi/.test(model)) return 'qwen';
  if (/deepseek/.test(model)) return 'deepseek';
  if (/gemini/.test(model)) return 'gcp.gemini';
  if (/grok|xai|x_ai/.test(model)) return 'x_ai';

  const agentType = (getStringValue(record, 'gen_ai.agent.type') || '').toLowerCase();
  if (agentType.includes('codex')) return 'openai';
  if (agentType.includes('claude')) return 'anthropic';
  if (agentType.includes('qoder') || agentType.includes('qwen')) return 'qwen';
  if (agentType.includes('gemini')) return 'gcp.gemini';
  return 'unknown';
}

export function resolveUserId(record, runtimeConfig = {}) {
  return getStringValue(record, 'user.id')
    || getStringValue(record, 'user_id')
    || getStringValue(record, 'userId')
    || getStringValue(record, 'identity')
    || runtimeConfig.userId
    || os.hostname();
}

const AGENT_TYPE_TO_CONFIG_KEY = {
  'qoder-cli': 'qoder',
  'qoder-cli-hook': 'qoder',
  'qoder-cn': 'qoder-cn',
  'qoder-cn-hook': 'qoder-cn',
  'cursor-hook': 'cursor',
  'cursor-cli': 'cursor',
  'openclaw': 'openclaw',
};

export function shouldCaptureHookMessageContent(agentType, runtimeConfig = {}) {
  const agents = runtimeConfig.agents;
  const policy = agentType && agents
    ? (agents[agentType] || agents[AGENT_TYPE_TO_CONFIG_KEY[agentType] || ''])
    : undefined;
  return parseCaptureMessageContent(policy?.captureMessageContent) !== false;
}

export function applyHookContentPolicy(record, runtimeConfig = {}) {
  const agentType = getStringValue(record, 'gen_ai.agent.type') || getStringValue(record, 'agent.type');
  if (shouldCaptureHookMessageContent(agentType, runtimeConfig)) return record;

  return removeContentFields(record);
}

function removeContentFields(value) {
  if (Array.isArray(value)) {
    const list = value.map(item => removeContentFields(item)).filter(item => item !== undefined);
    return list.length > 0 ? list : undefined;
  }
  if (!value || typeof value !== 'object') return value;

  const next = {};
  for (const [key, raw] of Object.entries(value)) {
    if (isContentSourceKey(key)) continue;
    const cleaned = removeContentFields(raw);
    if (cleaned !== undefined) next[key] = cleaned;
  }
  return next;
}

function isContentSourceKey(key) {
  if (MESSAGE_CONTENT_FIELDS.has(key) || MESSAGE_CONTENT_SOURCE_KEYS.has(key)) return true;
  const last = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  return MESSAGE_CONTENT_SOURCE_KEYS.has(last);
}

function addSourceAttributes(record, source, raw, mappedKeys) {
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (mappedKeys.has(key)) continue;
    const json = toJsonValue(value);
    if (json !== undefined) record[`agent.${source}.${key}`] = json;
  }
}

export function parseCaptureMessageContent(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return true;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'false') return false;
  if (normalized === 'true') return true;
  return true;
}

export function getSourceHookEvent(payload) {
  return getStringValue(payload, 'hook_event_name')
    || getStringValue(payload, 'hookEventName')
    || getStringValue(payload, 'hookEvent')
    || getStringValue(payload, 'event_type')
    || 'unknown';
}

export function mapSourceHookEventToEventName(sourceEvent) {
  const event = String(sourceEvent || '').toLowerCase();
  if (event.includes('agentresponse') || event.includes('agentthought')) return 'llm.response';
  if (event.includes('beforesubmitprompt')) return 'other';
  if (event.includes('pretooluse') || event.includes('beforemcpexecution') || event.includes('beforeshellexecution')) return 'tool.call';
  if (
    event.includes('posttooluse') ||
    event.includes('posttoolusefailure') ||
    event.includes('aftermcpexecution') ||
    event.includes('aftershellexecution')
  ) {
    return 'tool.result';
  }
  return 'other';
}

const DEFAULT_CURSOR_MODEL = 'composer-2.5';

/** Coerce raw model string to a concrete model name. */
export function resolveCursorModel(rawModel) {
  if (!rawModel || rawModel === 'default' || rawModel === 'unknown') return DEFAULT_CURSOR_MODEL;
  return rawModel;
}

/** Whether this event type carries user input messages (prompt). */
export function hasInputMessages(eventName) {
  return eventName === 'llm.request' || eventName === 'other';
}

export function buildCursorHookRecord(payload, options = {}) {
  const now = options.now || new Date();
  const runtimeConfig = options.runtimeConfig || {};
  const sourceEvent = getSourceHookEvent(payload);
  const eventName = getStringValue(payload, 'event.name') || mapSourceHookEventToEventName(sourceEvent);
  const rawModel = getStringValue(payload, 'model') || 'unknown';
  const model = resolveCursorModel(rawModel);
  const toolOutput = parseMaybeJson(payload.tool_output ?? payload.result_json ?? payload.tool_results);
  const toolArguments = parseMaybeJson(payload.tool_input);
  // Stop events duplicate token/cost data already reported by afterAgentResponse
  const isStopEvent = sourceEvent.toLowerCase() === 'stop';
  const record = {
    'event.id': getStringValue(payload, 'event.id') || crypto.randomUUID(),
    'event.name': eventName,
    'user.id': resolveUserId(payload, runtimeConfig),
    'gen_ai.session.id': getStringValue(payload, 'gen_ai.session.id')
      || getStringValue(payload, 'session_id')
      || getStringValue(payload, 'conversation_id')
      || getStringValue(payload, 'session.id')
      || '',
    'gen_ai.turn.id': getStringValue(payload, 'gen_ai.turn.id')
      || getStringValue(payload, 'generation_id')
      || getStringValue(payload, 'turn_id')
      || getStringValue(payload, 'turn.id'),
    'gen_ai.step.id': getStringValue(payload, 'gen_ai.step.id') || getStringValue(payload, 'step_id'),
    'gen_ai.agent.type': 'cursor',
    'gen_ai.provider.name': /^composer/i.test(model) ? 'cursor' : inferProviderName({ ...payload, 'gen_ai.request.model': model, 'gen_ai.agent.type': 'cursor' }),
    'gen_ai.request.model': getStringValue(payload, 'gen_ai.request.model') || model,
    'gen_ai.response.model': getStringValue(payload, 'gen_ai.response.model') || model,
    'gen_ai.response.finish_reasons': getStringValue(payload, 'response_finish_reasons'),
    'gen_ai.usage.input_tokens': isStopEvent ? undefined : getNumberValue(payload, 'input_tokens'),
    'gen_ai.usage.output_tokens': isStopEvent ? undefined : getNumberValue(payload, 'output_tokens'),
    'gen_ai.usage.cache_read.input_tokens': isStopEvent ? undefined : getNumberValue(payload, 'cache_read_tokens'),
    'gen_ai.usage.cache_creation.input_tokens': isStopEvent ? undefined : getNumberValue(payload, 'cache_write_tokens'),
    'gen_ai.usage.total_tokens': isStopEvent ? undefined : (getNumberValue(payload, 'total_tokens')
      || sumTokens(getNumberValue(payload, 'input_tokens'), getNumberValue(payload, 'output_tokens'))),
    'gen_ai.usage.input_cost': isStopEvent ? undefined : getNumberValue(payload, 'cost_input'),
    'gen_ai.usage.output_cost': isStopEvent ? undefined : getNumberValue(payload, 'cost_output'),
    'gen_ai.usage.cache_read.input_cost': isStopEvent ? undefined : getNumberValue(payload, 'cost_cache_read'),
    'gen_ai.usage.cache_creation.input_cost': isStopEvent ? undefined : getNumberValue(payload, 'cost_cache_write'),
    'gen_ai.usage.total_cost': isStopEvent ? undefined : getNumberValue(payload, 'cost_total'),
    'gen_ai.input.messages_hash': getStringValue(payload, 'input_messages_hash'),
    'gen_ai.input.messages_delta': hasInputMessages(eventName) ? buildCursorInputMessagesDelta(payload) : undefined,
    'gen_ai.input.messages': hasInputMessages(eventName) ? toJsonValue(parseMaybeJson(payload.input_messages)) : undefined,
    'gen_ai.output.messages': eventName === 'llm.response' ? buildCursorOutputMessages(payload, sourceEvent) : undefined,
    'gen_ai.tool.name': getStringValue(payload, 'tool_name'),
    'gen_ai.tool.call.id': getStringValue(payload, 'tool_use_id'),
    'gen_ai.tool.call.exec.id': getStringValue(payload, 'tool_use_id'),
    'gen_ai.tool.call.arguments': eventName === 'tool.call' ? toJsonValue(toolArguments) : undefined,
    'gen_ai.tool.call.result': eventName === 'tool.result' ? toJsonValue(toolOutput) : undefined,
    'gen_ai.tool.call.duration': getNumberValue(payload, 'duration_ms') || getNumberValue(payload, 'duration'),
    'tool.result.status': eventName === 'tool.result' ? inferToolStatus(toolOutput, sourceEvent) : undefined,
    'error.type': inferErrorType(payload, sourceEvent, toolOutput),
    'error.message': inferErrorMessage(payload, sourceEvent, toolOutput),
    'agent.cursor.hook_event_name': sourceEvent,
    observed_time_unix_nano: getStringValue(payload, 'observed_time_unix_nano') || timestampToUnixNanos(now),
    time_unix_nano: getStringValue(payload, 'time_unix_nano') || timestampToUnixNanos(payload.timestamp ?? now),
  };
  addSourceAttributes(record, 'cursor', payload, CURSOR_MAPPED_SOURCE_KEYS);
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}

export function buildQoderHookRecord(row, options = {}) {
  const runtimeConfig = options.runtimeConfig || {};
  const sourceAgentId = getStringValue(options, 'agentId');
  const hookEntry = buildQoderPostToolUseRecord(row, runtimeConfig, sourceAgentId, options.turnId);
  if (hookEntry) return hookEntry;

  const rowType = getStringValue(row, 'type');
  if (!rowType || ['ai-title', 'last-prompt', 'session_meta', 'progress'].includes(rowType)) return null;
  if (rowType !== 'assistant' && rowType !== 'user') return null;

  const message = asRecord(row.message);
  const content = selectDominantContentBlock(message.content);
  if (!content) return null;

  const variant = inferQoderVariant(row, sourceAgentId, options.sessionId);
  const sourceNamespace = qoderSourceNamespace(variant);
  const eventName = inferQoderEventName(rowType, content);
  const model = rowType === 'user' ? undefined : (getStringValue(message, 'model') || 'unknown');
  const agentType = variant;
  const toolCallId = getStringValue(content, 'id') || getStringValue(content, 'tool_use_id');
  const record = {
    'event.id': getStringValue(row, 'event.id') || getStringValue(row, 'uuid') || crypto.randomUUID(),
    'event.name': eventName,
    'user.id': resolveUserId(row, runtimeConfig),
    'gen_ai.session.id': getStringValue(row, 'gen_ai.session.id')
      || getStringValue(row, 'sessionId')
      || getStringValue(row, 'session_id')
      || getStringValue(row, 'sessionid')
      || getStringValue(row, 'conversation_id')
      || '',
    'gen_ai.turn.id': (variant === 'qoder-cli' || variant === 'qoder' || variant === 'qoder-cn')
      ? options.turnId
      : getStringValue(row, 'turn_id'),
    'gen_ai.agent.type': agentType,
    'gen_ai.provider.name': inferProviderName({ ...row, 'gen_ai.request.model': model, 'gen_ai.agent.type': agentType }),
    'gen_ai.request.model': model,
    'gen_ai.response.model': model,
    'gen_ai.response.id': eventName === 'llm.response' ? getStringValue(message, 'id') : undefined,
    'gen_ai.response.finish_reasons': getStringValue(message, 'stop_reason'),
    'gen_ai.input.messages_delta': eventName === 'llm.request' || (eventName === 'other' && rowType === 'user')
      ? buildQoderInputMessagesDelta(content)
      : undefined,
    'gen_ai.output.messages': eventName === 'llm.response' ? buildQoderOutputMessages(content) : undefined,
    'gen_ai.tool.name': eventName === 'tool.call' ? getStringValue(content, 'name') : undefined,
    'gen_ai.tool.call.id': eventName === 'tool.call' || eventName === 'tool.result' ? toolCallId : undefined,
    'gen_ai.tool.call.exec.id': eventName === 'tool.call' || eventName === 'tool.result' ? toolCallId : undefined,
    'gen_ai.tool.call.arguments': eventName === 'tool.call' ? toJsonValue(content.input) : undefined,
    'gen_ai.tool.call.result': eventName === 'tool.result' ? toJsonValue(row.toolUseResult ?? content.content) : undefined,
    'tool.result.status': eventName === 'tool.result' ? inferQoderToolResultStatus(content) : undefined,
    'host.name': os.hostname(),
    'workspace.current_root': getStringValue(row, 'cwd') || undefined,
    [`agent.${sourceNamespace}.cwd`]: getStringValue(row, 'cwd') || undefined,
    'agent.source': 'qoder-transcript-hook',
    [`agent.${sourceNamespace}.variant`]: variant,
    [`agent.${sourceNamespace}.raw_type`]: rowType,
    [`agent.${sourceNamespace}.content_type`]: content.type,
    time_unix_nano: timestampToUnixNanos(row.time_unix_nano ?? row.timestamp ?? Date.now()),
    observed_time_unix_nano: timestampToUnixNanos(Date.now()),
  };
  addSourceAttributes(record, sourceNamespace, row, QODER_MAPPED_SOURCE_KEYS);
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}

function buildQoderPostToolUseRecord(row, runtimeConfig, sourceAgentId, turnId) {
  const data = asRecord(row.data) && Object.keys(asRecord(row.data)).length > 0 ? asRecord(row.data) : row;
  const eventType = getStringValue(data, 'event_type') || getStringValue(data, 'hook_event_name') || getStringValue(row, 'hookEvent');
  if (eventType !== 'PostToolUse') return null;
  const toolInput = asRecord(data.tool_input);
  const variant = sourceAgentId === 'qoder-work' ? 'qoder-work'
    : sourceAgentId === 'qoder-cn' ? 'qoder-cn'
    : 'qoder-cli';
  const sourceNamespace = qoderSourceNamespace(variant);
  const record = {
    'event.id': getStringValue(data, 'event.id') || crypto.randomUUID(),
    'event.name': 'tool.result',
    'user.id': resolveUserId(data, runtimeConfig),
    'gen_ai.session.id': getStringValue(data, 'session_id') || '',
    'gen_ai.turn.id': turnId,
    'gen_ai.agent.type': variant,
    'gen_ai.provider.name': inferProviderName({ 'gen_ai.agent.type': variant }),
    'gen_ai.request.model': 'unknown',
    'gen_ai.response.model': 'unknown',
    'gen_ai.tool.name': getStringValue(data, 'tool_name'),
    'gen_ai.tool.call.id': getStringValue(data, 'tool_use_id'),
    'gen_ai.tool.call.exec.id': getStringValue(data, 'tool_use_id'),
    'gen_ai.tool.call.arguments': toJsonValue(toolInput),
    'gen_ai.tool.call.result': toJsonValue({
      file_path: getStringValue(toolInput, 'file_path') || getStringValue(data, 'file_path'),
      content: toolInput.content ?? toolInput.new_string,
    }),
    'tool.result.status': 'success',
    'host.name': os.hostname(),
    'workspace.current_root': getStringValue(data, 'cwd') || getStringValue(row, 'cwd') || undefined,
    [`agent.${sourceNamespace}.cwd`]: getStringValue(data, 'cwd') || getStringValue(row, 'cwd') || undefined,
    'agent.source': 'qoder-transcript-hook',
    [`agent.${sourceNamespace}.variant`]: variant,
    [`agent.${sourceNamespace}.raw_type`]: eventType,
    'agent.loongsuite_pilot_pre_file_exists': data.loongsuite_pilot_pre_file_exists,
    'agent.file_path': getStringValue(toolInput, 'file_path') || getStringValue(data, 'file_path'),
    time_unix_nano: timestampToUnixNanos(data.time_unix_nano ?? data.timestamp ?? Date.now()),
    observed_time_unix_nano: timestampToUnixNanos(Date.now()),
  };
  addSourceAttributes(record, sourceNamespace, data, QODER_MAPPED_SOURCE_KEYS);
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}

function qoderSourceNamespace(variant) {
  if (variant === 'qoder-work') return 'qoderwork';
  if (variant === 'qoder-cn') return 'qodercn';
  if (variant === 'qoder-idea') return 'qoderidea';
  return 'qoder';
}

function buildCursorInputMessagesDelta(payload) {
  const delta = parseMaybeJson(payload.input_messages_delta);
  if (delta !== undefined) return toJsonValue(delta);
  const prompt = getStringValue(payload, 'prompt') || getStringValue(payload, 'text');
  return prompt ? [{ role: 'user', parts: [{ type: 'text', content: prompt }] }] : undefined;
}

function buildCursorOutputMessages(payload, sourceEvent) {
  const text = getStringValue(payload, 'text');
  if (!text) return undefined;
  const type = String(sourceEvent).toLowerCase().includes('thought') ? 'reasoning' : 'text';
  return [{ role: 'assistant', parts: [{ type, content: text }] }];
}

function inferToolStatus(toolOutput, sourceEvent) {
  if (String(sourceEvent).toLowerCase().includes('posttoolusefailure')) return 'failure';
  const output = asRecord(toolOutput);
  const exitCode = output.exitCode ?? output.exit_code;
  if (typeof exitCode === 'number') return exitCode === 0 ? 'success' : 'failure';
  return getStringValue(output, 'status');
}

function inferErrorType(payload, sourceEvent, toolOutput) {
  return getStringValue(payload, 'error.type')
    || getStringValue(payload, 'error_type')
    || getStringValue(payload, 'failure_type')
    || (String(sourceEvent).toLowerCase().includes('posttoolusefailure') ? 'tool_use_failure' : undefined)
    || (inferToolStatus(toolOutput, sourceEvent) === 'failure' ? '_OTHER' : undefined);
}

function inferErrorMessage(payload, sourceEvent, toolOutput) {
  const hasError = payload.error_message !== undefined
    || payload.error !== undefined
    || payload.error_type !== undefined
    || payload.failure_type !== undefined
    || String(sourceEvent).toLowerCase().includes('posttoolusefailure')
    || inferToolStatus(toolOutput, sourceEvent) === 'failure';
  if (!hasError) return undefined;
  return getStringValue(payload, 'error.message')
    || getStringValue(payload, 'error_message')
    || getStringValue(payload, 'error')
    || getStringValue(payload, 'message');
}

function sumTokens(...values) {
  const numbers = values.filter(value => value !== undefined);
  return numbers.length > 0 ? numbers.reduce((sum, value) => sum + value, 0) : undefined;
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function inferQoderVariant(row, sourceAgentId, sessionId) {
  if (sourceAgentId === 'qoder-work') return 'qoder-work';
  if (sourceAgentId === 'qoder-cn') return 'qoder-cn';
  if (
    getStringValue(row, 'entrypoint') === 'cli'
    || row.promptId !== undefined
    || row.permissionMode !== undefined
    || row.userType !== undefined
  ) {
    return 'qoder-cli';
  }
  // DB-based detection via shared helper
  if (sessionId) {
    const result = isQoderIdeaSession(sessionId);
    if (result === true) return 'qoder-idea';
    if (result === false) return 'qoder';
  }
  return 'qoder';
}

function inferQoderEventName(rowType, content) {
  const contentType = getStringValue(content, 'type');
  if (contentType === 'tool_result') return 'tool.result';
  if (contentType === 'tool_use') return 'tool.call';
  return rowType === 'assistant' ? 'llm.response' : 'other';
}

function selectDominantContentBlock(rawContent) {
  if (typeof rawContent === 'string') return { type: 'text', text: rawContent };
  const blocks = Array.isArray(rawContent)
    ? rawContent.filter(block => block && typeof block === 'object' && !Array.isArray(block))
    : [];
  return blocks.find(block => block.type === 'tool_result')
    || blocks.find(block => block.type === 'tool_use')
    || blocks.find(block => block.type === 'text')
    || blocks.find(block => block.type === 'thinking')
    || null;
}

function buildQoderInputMessagesDelta(content) {
  const text = getStringValue(content, 'text') || getStringValue(content, 'content');
  return text ? [{ role: 'user', parts: [{ type: 'text', content: text }] }] : undefined;
}

function buildQoderOutputMessages(content) {
  const contentType = getStringValue(content, 'type');
  const text = getStringValue(content, 'text')
    || getStringValue(content, 'thinking')
    || getStringValue(content, 'content');
  if (!text) return undefined;
  const type = contentType === 'thinking' ? 'reasoning' : 'text';
  return [{ role: 'assistant', parts: [{ type, content: text }] }];
}

function inferQoderToolResultStatus(content) {
  if (content.is_error === true) return 'failure';
  if (content.is_error === false) return 'success';
  return undefined;
}

// ─── ZCode step.id lazy resolver (plan 1.2) ────────────────────────────────
//
// Why this exists: ZCode rollout JSONL has step.id (allocated per turn by
// zcode-rollout-input from turnId+requestId), but the hook side (tool.call /
// tool.result from zcode-hook-processor) has no step.id — and the hook fires
// *before* the rollout record is written to disk. So at the moment a hook
// tool.call event arrives at the collector, the rollout llm.response that
// carries the matching tool_call.id (and thus the step.id) hasn't been read
// yet. Lazy resolution: buffer the unmatched tool event, backfill step.id
// once the rollout llm.response arrives.
//
// The resolver is process-scoped (in-memory, not persisted): if the pilot
// daemon restarts mid-turn, pending tool events are lost — acceptable, since
// the rollout input's own offset/state is persisted and the next poll will
// re-emit the rollout llm.response with step.id intact; only the hook side
// loses its (already-volatile) pending state.

const ZCODE_AGENT_TYPE = 'zcode';

/**
 * Extract tool_call.id values from a record's gen_ai.output.messages parts.
 * Rollout llm.response carries one assistant message whose parts include
 * {type:'tool_call', id, name, input} blocks.
 */
function extractToolCallIds(record) {
  const out = [];
  const messages = record?.['gen_ai.output.messages'];
  if (!Array.isArray(messages)) return out;
  for (const msg of messages) {
    const parts = msg?.parts;
    if (!Array.isArray(parts)) continue;
    for (const p of parts) {
      const id = p?.id ?? p?.tool_call_id ?? p?.toolCallId;
      if (typeof id === 'string' && id.length > 0) out.push(id);
    }
  }
  return out;
}

/**
 * ZcodeStepResolver — lazy step.id resolver for ZCode hook tool events.
 *
 * Caller contract:
 *   - Feed every zcode agent record (from any source) through resolve().
 *   - resolve() mutates and returns the record:
 *     - llm.response with tool_call.id → registers call_id→step.id mapping,
 *       no other mutation (step.id already set by rollout input).
 *     - tool.call / tool.result without step.id → looks up by call_id;
 *       HIT: backfills gen_ai.step.id; MISS: buffers in pending.
 *   - Call flushTurn(turnId) before the flusher exports the turn's spans:
 *     scans pending entries for that turn, backfills any now-resolved,
 *     logs unresolved ones for diagnostics, then clears the turn's pending
 *     set.
 */
export class ZcodeStepResolver {
  constructor() {
    /** @type {Map<string,string>} call_id → step_id (from rollout llm.response) */
    this.stepIdByCallId = new Map();
    /** @type {Map<string, {record: object, turnId: string}[]>} call_id → pending tool records */
    this.pendingToolByCallId = new Map();
    /** @type {Map<string, Set<string>>} turnId → set of call_ids awaiting resolution */
    this.pendingByTurn = new Map();
  }

  resolve(record) {
    if (!record || typeof record !== 'object') return record;
    const agentType = record['gen_ai.agent.type'];
    if (agentType !== ZCODE_AGENT_TYPE) return record;

    const eventName = record['event.name'];
    const turnId = record['gen_ai.turn.id'] || '';
    const callId = record['gen_ai.tool.call.id'] || record['gen_ai.tool.call.exec.id'];
    const stepId = record['gen_ai.step.id'];

    // A. rollout llm.response: register call_id → step.id, then drain pending.
    if (eventName === 'llm.response' && stepId) {
      const callIds = extractToolCallIds(record);
      for (const id of callIds) {
        this.stepIdByCallId.set(id, stepId);
        const pending = this.pendingToolByCallId.get(id);
        if (pending) {
          for (const { record: pendingRec } of pending) {
            if (!pendingRec['gen_ai.step.id']) {
              pendingRec['gen_ai.step.id'] = stepId;
            }
          }
          this.pendingToolByCallId.delete(id);
        }
      }
      return record;
    }

    // B. hook tool.call / tool.result: look up step.id by call_id, buffer if MISS.
    if ((eventName === 'tool.call' || eventName === 'tool.result') && !stepId && callId) {
      const resolved = this.stepIdByCallId.get(callId);
      if (resolved) {
        record['gen_ai.step.id'] = resolved;
      } else {
        // Buffer the record reference (mutated in place when step.id arrives).
        const pendingList = this.pendingToolByCallId.get(callId) ?? [];
        pendingList.push({ record, turnId });
        this.pendingToolByCallId.set(callId, pendingList);
        if (turnId) {
          const set = this.pendingByTurn.get(turnId) ?? new Set();
          set.add(callId);
          this.pendingByTurn.set(turnId, set);
        }
      }
    }
    return record;
  }

  /**
   * Called before the flusher exports a turn's spans. Backfills any
   * resolved-but-still-pending tool records, logs unresolved ones for
   * diagnostics, then clears the turn's pending set.
   *
   * Returns the list of unresolved call_ids for caller-side logging.
   */
  flushTurn(turnId) {
    if (!turnId) return [];
    const callIds = this.pendingByTurn.get(turnId);
    if (!callIds) return [];
    const unresolved = [];
    for (const id of callIds) {
      const pendingList = this.pendingToolByCallId.get(id);
      if (!pendingList) continue;
      const resolved = this.stepIdByCallId.get(id);
      if (resolved) {
        for (const { record } of pendingList) {
          if (!record['gen_ai.step.id']) record['gen_ai.step.id'] = resolved;
        }
        this.pendingToolByCallId.delete(id);
      } else {
        // Drop the buffered records too: the turn's spans are about to be
        // exported without step.id, and a late rollout arrival after export
        // can no longer mutate the exported spans — so there's no point
        // keeping the pending entry around (it would just leak).
        unresolved.push(id);
        this.pendingToolByCallId.delete(id);
      }
    }
    this.pendingByTurn.delete(turnId);
    return unresolved;
  }
}

/**
 * Build a normalized hook record for Copilot (GitHub Copilot CLI).
 *
 * Note: CopilotLogInput reads events.jsonl directly via transcript-parser.mjs
 * and does not flow through this builder. This function exists for parity with
 * buildCursorHookRecord / buildQoderHookRecord so future hook-JSONL paths
 * (should the Copilot hook processor ever emit raw JSONL) have a stable
 * normalization contract. It is intentionally isolated: it never touches the
 * shared MESSAGE_CONTENT_FIELDS / MESSAGE_CONTENT_SOURCE_KEYS sets and only
 * attaches Copilot-specific source fields under the `agent.copilot.*`
 * namespace.
 */
export function buildCopilotHookRecord(payload, options = {}) {
  const now = options.now || new Date();
  const runtimeConfig = options.runtimeConfig || {};
  const sourceEvent = getSourceHookEvent(payload);
  const eventName = getStringValue(payload, 'event.name') || mapSourceHookEventToEventName(sourceEvent);
  const model = getStringValue(payload, 'model') || 'unknown';
  const toolArguments = parseMaybeJson(payload.toolArguments ?? payload.arguments);
  const toolResult = parseMaybeJson(payload.toolResult ?? payload.result);
  const record = {
    'event.id': getStringValue(payload, 'event.id') || crypto.randomUUID(),
    'event.name': eventName,
    'user.id': resolveUserId(payload, runtimeConfig),
    'gen_ai.session.id': getStringValue(payload, 'gen_ai.session.id')
      || getStringValue(payload, 'sessionId')
      || getStringValue(payload, 'session_id')
      || '',
    'gen_ai.turn.id': getStringValue(payload, 'gen_ai.turn.id')
      || getStringValue(payload, 'turnId')
      || getStringValue(payload, 'turn_id'),
    'gen_ai.agent.type': 'copilot',
    'gen_ai.provider.name': inferProviderName({ ...payload, 'gen_ai.request.model': model, 'gen_ai.agent.type': 'copilot' }),
    'gen_ai.request.model': getStringValue(payload, 'gen_ai.request.model') || model,
    'gen_ai.response.model': getStringValue(payload, 'gen_ai.response.model') || model,
    'gen_ai.tool.name': getStringValue(payload, 'toolName') || getStringValue(payload, 'tool_name'),
    'gen_ai.tool.call.id': getStringValue(payload, 'toolCallId') || getStringValue(payload, 'tool_call_id'),
    'gen_ai.tool.call.exec.id': getStringValue(payload, 'toolCallId') || getStringValue(payload, 'tool_call_id'),
    'gen_ai.tool.call.arguments': eventName === 'tool.call' ? toJsonValue(toolArguments) : undefined,
    'gen_ai.tool.call.result': eventName === 'tool.result' ? toJsonValue(toolResult) : undefined,
    'gen_ai.tool.success': typeof payload.success === 'boolean' ? payload.success : undefined,
    'error.code': getStringValue(payload, 'error.code') || getStringValue(payload, 'error_code'),
    'error.message': getStringValue(payload, 'error.message') || getStringValue(payload, 'error_message'),
    'permission.result.kind': getStringValue(payload, 'permission.result.kind'),
    'permission.decision_source': getStringValue(payload, 'decisionSource') || getStringValue(payload, 'decision_source'),
    'agent.copilot.hook_event_name': sourceEvent,
    'agent.copilot.hook_invocation_id': getStringValue(payload, 'hookInvocationId'),
    'agent.copilot.interaction_id': getStringValue(payload, 'interactionId'),
    'agent.copilot.reasoning_text': getStringValue(payload, 'reasoningText'),
    observed_time_unix_nano: getStringValue(payload, 'observed_time_unix_nano') || timestampToUnixNanos(now),
    time_unix_nano: getStringValue(payload, 'time_unix_nano') || timestampToUnixNanos(payload.timestamp ?? now),
  };
  addSourceAttributes(record, 'copilot', payload, COPILOT_MAPPED_SOURCE_KEYS);
  return sanitizeObject(applyHookContentPolicy(record, runtimeConfig)) || {};
}
