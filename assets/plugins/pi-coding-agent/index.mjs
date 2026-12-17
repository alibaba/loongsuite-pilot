/**
 * LoongSuite Pilot extension for Pi Coding Agent.
 *
 * Runs inside the Pi process and converts Pi extension lifecycle events into
 * canonical GenAI JSONL records consumed by PiCodingAgentLogInput.
 *
 * The extension is deliberately dependency-free and fail-open: telemetry
 * failures must never interrupt an agent turn or tool execution.
 */

import crypto from 'node:crypto';
import { appendRawJsonl } from '../shared/raw-jsonl-writer.mjs';
import { readPilotConfig } from '../shared/pilot-config.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Worker labels are optional. A missing helper during a partial update must not
// turn telemetry into a Pi startup dependency or prevent ordinary collection.
const resourceContext = await import('../shared/resource-context.mjs').catch(() => null);
// Both the source tree and the installed layout place hooks/ beside plugins/.
// A partial upgrade must not permit writes in repository-allowlist mode.
const workspacePrivacy = await import('../../hooks/shared/workspace-privacy.mjs').catch(() => null);
const agentBaseFieldPatch = typeof resourceContext?.agentBaseFieldPatch === 'function'
  ? resourceContext.agentBaseFieldPatch : () => ({});
const collectResourceAttributesFromEnv = typeof resourceContext?.collectResourceAttributesFromEnv === 'function'
  ? resourceContext.collectResourceAttributesFromEnv : () => ({});
// Source and installed layouts both place the common codec under hooks/shared.
// A partial update must not interrupt Pi or disable ordinary collection.
const invocationAttributes = await import('../../hooks/shared/invocation-attributes.mjs').catch(() => null);

const LOG_PREFIX = 'pi-coding-agent';
const REQUEST_CUSTOM_TYPE = 'loongsuite-pilot.request';
const DEFAULT_IDENTITY = Object.freeze({
  agentType: 'pi-coding-agent',
  agentId: 'pi-coding-agent',
  agentName: 'Pi Coding Agent',
  agentSystem: 'pi',
  framework: 'pi-coding-agent',
});
const MAX_STRING_LENGTH = 64 * 1024;
const MAX_MESSAGES = 40;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 100;
const MAX_DEPTH = 8;

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
// Installed layout: $PILOT_DATA/plugins/pi-coding-agent/index.mjs.
const installedDataDir = path.resolve(pluginDir, '..', '..');

function resolveDataDir() {
  return process.env.LOONGSUITE_PILOT_DATA_DIR || installedDataDir;
}

function resolveLogDir() {
  return path.join(resolveDataDir(), 'logs', LOG_PREFIX);
}

function todayStamp() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}

function timestampMillis(timestamp = Date.now()) {
  return Number.isFinite(timestamp) ? Math.trunc(timestamp) : Date.now();
}

function timestampNanos(timestamp = Date.now()) {
  const millis = timestampMillis(timestamp);
  return String(BigInt(millis) * 1_000_000n);
}

function timestampStrictlyAfter(timestamp, startedAt) {
  const millis = timestampMillis(timestamp);
  // The downstream OTel converter consumes numeric timestamps in milliseconds,
  // so a 1ns adjustment would be truncated back to a zero-duration span.
  return Number.isFinite(startedAt) ? Math.max(millis, Math.trunc(startedAt) + 1) : millis;
}

function traceId() {
  return crypto.randomBytes(16).toString('hex');
}

function spanId() {
  return crypto.randomBytes(8).toString('hex');
}

function truncate(value, max = MAX_STRING_LENGTH) {
  if (typeof value !== 'string' || value.length <= max) return value;
  return `${value.slice(0, max)}...[truncated]`;
}

function toSerializable(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return truncate(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth >= MAX_DEPTH) return '[Max depth]';

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map(item => toSerializable(item, depth + 1, seen))
      .filter(item => item !== undefined);
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    const out = {};
    for (const [key, nested] of Object.entries(value).slice(0, MAX_OBJECT_KEYS)) {
      const serializable = toSerializable(nested, depth + 1, seen);
      if (serializable !== undefined) out[key] = serializable;
    }
    seen.delete(value);
    return out;
  }

  return String(value);
}

function safeStringify(value) {
  return JSON.stringify(toSerializable(value));
}

let logDirReady = false;

function ensureLogDir() {
  if (logDirReady) return;
  const dir = resolveLogDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  logDirReady = true;
}

function appendLogFile(fileName, content) {
  const filePath = path.join(resolveLogDir(), fileName);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      ensureLogDir();
      fd = fs.openSync(filePath, 'a', 0o600);
      // `mode` only applies when creating a file. Tighten the actual opened
      // inode before every append so log rotation/replacement cannot leave a
      // permissive file receiving sensitive telemetry.
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, content, { encoding: 'utf8' });
      return;
    } catch (error) {
      if (attempt === 0 && error?.code === 'ENOENT') {
        logDirReady = false;
        continue;
      }
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}

function writeError(source, error) {
  try {
    // Startup and extension errors can quote input. Do not log their bodies
    // when a strict policy is active or cannot be read.
    if (isRepositoryPrivacyConfigured()) return;
    appendLogFile(
      `${LOG_PREFIX}-error-${todayStamp()}.log`,
      `${new Date().toISOString()} [${source}] ${error?.stack || error}\n`,
    );
  } catch {
    // Telemetry errors are intentionally ignored.
  }
}

function isRepositoryPrivacyConfigured() {
  if (typeof workspacePrivacy?.loadWorkspacePolicy === 'function') {
    return workspacePrivacy.loadWorkspacePolicy(resolveDataDir()).repositoryEnabled;
  }
  const configFile = process.env.AGENT_DATA_COLLECTION_CONFIG || path.join(resolveDataDir(), 'config.json');
  try {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
    return config?.privacy?.includeRepositories !== undefined;
  } catch (error) { return error?.code !== 'ENOENT'; }
}

function repositoryAdmission(record) {
  if (typeof workspacePrivacy?.loadWorkspacePolicy !== 'function') {
    return isRepositoryPrivacyConfigured() ? 'denied' : 'disabled';
  }
  const policy = workspacePrivacy.loadWorkspacePolicy(resolveDataDir());
  if (!policy.repositoryEnabled) return 'disabled';
  return (policy.allows(record) && policy.resolveRepository(record)?.key) || 'denied';
}

function writeRecord(record, turnAdmission) {
  try {
    const admission = repositoryAdmission(record);
    if (admission !== 'disabled' && (admission === 'denied' || admission !== turnAdmission)) return;
    ensureLogDir();
    appendRawJsonl(path.join(resolveLogDir(), `${LOG_PREFIX}-${todayStamp()}.jsonl`), `${safeStringify(record)}\n`);
  } catch (error) {
    writeError('writeRecord', error);
  }
}

function safeHandler(name, handler) {
  return async (event, ctx) => {
    try {
      await handler(event, ctx);
    } catch (error) {
      writeError(name, error);
    }
  };
}

function loadPilotConfig() {
  return readPilotConfig();
}

function resolveUserId(config) {
  return process.env.LOONGSUITE_PILOT_USER_ID
    || process.env.LOONGSUITE_USER_ID
    || config.userId
    || config['user.id']
    || os.hostname()
    || 'unknown';
}

function shouldCaptureContent(config, agentType) {
  const value = config.agents?.[agentType]?.captureMessageContent
    ?? config.agents?.[DEFAULT_IDENTITY.agentType]?.captureMessageContent;
  if (typeof value === 'string') return value.trim().toLowerCase() !== 'false';
  return value !== false;
}

function normalizeProvider(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return 'unknown';
  const value = provider.toLowerCase();
  if (value.includes('anthropic')) return 'anthropic';
  if (value.includes('openai')) return 'openai';
  if (value.includes('google') || value.includes('gemini')) return 'gcp.gemini';
  if (value.includes('bedrock')) return 'aws.bedrock';
  if (value.includes('azure')) return 'azure.ai.openai';
  if (value.includes('qwen') || value.includes('dashscope')) return 'qwen';
  if (value.includes('deepseek')) return 'deepseek';
  return provider;
}

function normalizeFinishReason({ stopReason: reason, content }) {
  if (reason === 'toolUse') return 'tool_call';
  if (reason === 'aborted') return 'cancelled';
  // Some OpenAI-compatible providers report `stop` despite returning a
  // tool call Pi will execute. Keep the trace open for the next model wave.
  if (reason === 'stop' && Array.isArray(content)
      && content.some(block => block?.type === 'toolCall' && block.id && block.name)) return 'tool_call';
  return reason || 'stop';
}

function contentParts(content) {
  if (typeof content === 'string') {
    return [{ type: 'text', content: truncate(content) }];
  }
  if (!Array.isArray(content)) return [];

  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      parts.push({ type: 'text', content: truncate(block.text || '') });
    } else if (block.type === 'thinking') {
      parts.push({ type: 'reasoning', content: truncate(block.thinking || '') });
    } else if (block.type === 'toolCall') {
      parts.push({
        type: 'tool_call',
        id: block.id || null,
        name: block.name || 'unknown',
        arguments: toSerializable(block.arguments),
      });
    } else if (block.type === 'image') {
      parts.push({
        type: 'image',
        mime_type: block.mimeType || 'application/octet-stream',
        modality: 'image',
      });
    }
  }
  return parts;
}

function toolResultResponse(content) {
  if (typeof content === 'string') return truncate(content);
  const parts = contentParts(content);
  if (parts.every(part => part.type === 'text')) {
    return truncate(parts.map(part => part.content).join('\n'));
  }
  return truncate(safeStringify(parts));
}

function canonicalMessage(message) {
  if (!message || typeof message !== 'object') return null;

  if (message.role === 'toolResult') {
    return {
      role: 'tool',
      parts: [{
        type: 'tool_call_response',
        id: message.toolCallId || null,
        response: toolResultResponse(message.content),
        name: message.toolName || 'unknown',
        is_error: message.isError === true,
      }],
    };
  }

  if (message.role === 'assistant' || message.role === 'user') {
    return { role: message.role, parts: contentParts(message.content) };
  }

  if (message.role === 'custom') {
    return { role: 'user', parts: contentParts(message.content) };
  }

  if (message.role === 'bashExecution') {
    return {
      role: 'tool',
      parts: [{
        type: 'tool_call_response',
        id: null,
        response: truncate(message.output || ''),
        name: 'bash',
        is_error: typeof message.exitCode === 'number' && message.exitCode !== 0,
      }],
    };
  }

  return null;
}

function canonicalMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .slice(-MAX_MESSAGES)
    .map(canonicalMessage)
    .filter(Boolean);
}

function sameCanonicalMessage(left, right) {
  return safeStringify(left) === safeStringify(right);
}

/**
 * Return the messages appended since the previous request snapshot.
 *
 * Pi caps the captured request context to the most recent MAX_MESSAGES, so a
 * later snapshot may have dropped messages from the front. Matching the
 * longest previous-suffix/current-prefix overlap handles both ordinary append
 * growth and that rolling window. A non-overlapping replacement (for example
 * compaction or another extension rewriting context) is not representable as
 * an append-only delta, so leave the field absent instead of fabricating one.
 */
function appendedInputMessages(previous, current, hasPreviousSnapshot) {
  if (!hasPreviousSnapshot || previous.length === 0) return current.slice();
  if (current.length === 0) return [];

  const maxOverlap = Math.min(previous.length, current.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    const previousStart = previous.length - overlap;
    let matches = true;
    for (let index = 0; index < overlap; index++) {
      if (!sameCanonicalMessage(previous[previousStart + index], current[index])) {
        matches = false;
        break;
      }
    }
    if (matches) return current.slice(overlap);
  }
  return undefined;
}

function canonicalOutputMessage(message) {
  const canonical = canonicalMessage(message);
  if (!canonical) return undefined;
  return [{
    ...canonical,
    role: 'assistant',
    finish_reason: normalizeFinishReason(message),
  }];
}

function activeToolDefinitions(pi) {
  const active = new Set(pi.getActiveTools());
  return pi.getAllTools()
    .filter(tool => active.has(tool.name))
    .map(tool => ({
      type: 'function',
      name: tool.name,
      description: truncate(tool.description || '', 8 * 1024),
      parameters: toSerializable(tool.parameters),
    }));
}

function normalizeIdentity(options = {}) {
  const stringOr = (value, fallback) => typeof value === 'string' && value.trim()
    ? value.trim()
    : fallback;
  const agentType = stringOr(options.agentType, DEFAULT_IDENTITY.agentType);
  return Object.freeze({
    agentType,
    agentId: stringOr(options.agentId, agentType),
    agentName: stringOr(options.agentName, DEFAULT_IDENTITY.agentName),
    agentSystem: stringOr(options.agentSystem, DEFAULT_IDENTITY.agentSystem),
    framework: stringOr(options.framework, DEFAULT_IDENTITY.framework),
  });
}

function turnFields(ctx, state, runtime, timestamp = Date.now()) {
  const { identity, resourceBaseFieldPatch, resourceAttributeFields } = runtime;
  const sessionId = ctx.sessionManager.getSessionId();
  const eventTime = timestampMillis(timestamp);
  const observedTime = Math.max(Date.now(), eventTime);
  state.traceId ||= traceId();
  state.turnId ||= crypto.randomUUID();
  return {
    time_unix_nano: timestampNanos(eventTime),
    observed_time_unix_nano: timestampNanos(observedTime),
    'event.id': crypto.randomUUID(),
    trace_id: state.traceId,
    span_id: spanId(),
    'user.id': state.userId,
    'gen_ai.session.id': sessionId,
    'gen_ai.turn.id': state.turnId,
    'gen_ai.agent.type': identity.agentType,
    'gen_ai.agent.id': identity.agentId,
    'gen_ai.agent.name': identity.agentName,
    'gen_ai.agent.system': identity.agentSystem,
    'gen_ai.framework': identity.framework,
    [`agent.${identity.agentType}.cwd`]: ctx.cwd,
    ...resourceBaseFieldPatch,
    ...resourceAttributeFields,
    ...(state.invocationAttributes
      ? { [invocationAttributes.INVOCATION_ATTRIBUTES_FIELD]: state.invocationAttributes }
      : {}),
  };
}

function nativeInvocationAttributes(event) {
  // Only a native custom message that starts this run owns its attributes.
  // Context/history and in-flight steer/follow-up messages are never searched.
  if (!invocationAttributes || event?.messageType !== 'custom'
    || event.message?.customType !== REQUEST_CUSTOM_TYPE) return undefined;
  try {
    const attributes = event.message.details?.pilot?.span_attributes;
    if (attributes === undefined) return undefined;
    return Object.freeze(invocationAttributes.parseInvocationAttributes(attributes));
  } catch {
    return undefined;
  }
}

function commonFields(ctx, state, runtime, timestamp = Date.now()) {
  const model = ctx.model;
  state.turnId ||= crypto.randomUUID();
  state.stepId ||= `${state.turnId}:s1`;
  return {
    ...turnFields(ctx, state, runtime, timestamp),
    'gen_ai.step.id': state.stepId,
    'gen_ai.provider.name': normalizeProvider(model?.provider),
    'gen_ai.request.model': model?.id || 'unknown',
  };
}

function promptInputMessages(event) {
  const content = [];
  if (typeof event?.prompt === 'string' && event.prompt.length > 0) {
    content.push({ type: 'text', text: event.prompt });
  }
  if (Array.isArray(event?.images)) content.push(...event.images);
  const message = canonicalMessage({ role: 'user', content });
  return message?.parts?.length > 0 ? [message] : [];
}

function trailingUserInputMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  const recent = messages.slice(-MAX_MESSAGES);
  for (let index = recent.length - 1; index >= 0; index--) {
    const message = recent[index];
    if (message?.role !== 'user' && message?.role !== 'custom') break;
    const canonical = canonicalMessage(message);
    if (canonical?.parts?.length > 0) out.unshift(canonical);
  }
  return out;
}

export function createPiTelemetryExtension(identityOptions = {}) {
  const identity = normalizeIdentity(identityOptions);
  const onInvocationStart = typeof identityOptions.onInvocationStart === 'function'
    ? identityOptions.onInvocationStart : undefined;
  const resourceAttributes = collectResourceAttributesFromEnv(process.env, { agentId: identity.agentId });
  const runtime = {
    identity,
    resourceBaseFieldPatch: agentBaseFieldPatch(resourceAttributes),
    resourceAttributeFields: Object.keys(resourceAttributes).length > 0
      ? { resourceAttributes }
      : {},
  };

  return function loongSuitePilotPiCodingAgent(pi) {
  const state = {
    userId: 'unknown',
    captureContent: true,
    invocationAttributes: undefined,
    traceId: null,
    turnId: null,
    stepId: null,
    stepStartedAt: 0,
    lastToolEnd: 0,
    requestEmitted: false,
    requestStartedAt: 0,
    systemPrompt: null,
    pendingUserInput: [],
    fallbackRequestInput: [],
    userInputEmitted: false,
    previousRequestMessages: [],
    hasPreviousRequestSnapshot: false,
    toolStarts: new Map(),
    repositoryTurnAdmission: 'denied',
    repositorySessionDenied: false,
  };

  const resetSessionConfig = () => {
    const config = loadPilotConfig();
    state.userId = resolveUserId(config);
    state.captureContent = shouldCaptureContent(config, identity.agentType);
  };

  pi.on('session_start', safeHandler('session_start', async () => {
    state.invocationAttributes = undefined;
    resetSessionConfig();
    state.traceId = null;
    state.turnId = null;
    state.stepId = null;
    state.stepStartedAt = 0;
    state.lastToolEnd = 0;
    state.requestEmitted = false;
    state.requestStartedAt = 0;
    state.pendingUserInput = [];
    state.fallbackRequestInput = [];
    state.userInputEmitted = false;
    state.previousRequestMessages = [];
    state.hasPreviousRequestSnapshot = false;
    state.toolStarts.clear();
    state.repositoryTurnAdmission = 'denied';
    state.repositorySessionDenied = false;
  }));

  pi.on('before_agent_start', safeHandler('before_agent_start', async (event, ctx) => {
    state.invocationAttributes = nativeInvocationAttributes(event);
    resetSessionConfig();
    state.repositoryTurnAdmission = 'denied';
    const admission = repositoryAdmission({ 'gen_ai.agent.type': identity.agentType, cwd: ctx.cwd,
      'gen_ai.session.id': ctx.sessionManager.getSessionId() });
    if (admission === 'denied') state.repositorySessionDenied = true;
    state.repositoryTurnAdmission = admission !== 'disabled' && state.repositorySessionDenied ? 'denied' : admission;
    state.traceId = traceId();
    state.turnId = crypto.randomUUID();
    state.stepId = null;
    state.stepStartedAt = 0;
    state.lastToolEnd = 0;
    state.requestEmitted = false;
    state.requestStartedAt = 0;
    state.systemPrompt = event.systemPrompt;
    state.pendingUserInput = state.captureContent ? promptInputMessages(event) : [];
    state.fallbackRequestInput = state.pendingUserInput.slice();
    state.userInputEmitted = false;
    state.previousRequestMessages = [];
    state.hasPreviousRequestSnapshot = false;
    state.toolStarts.clear();
    if (onInvocationStart) {
      // Expose the exact key this extension will emit. A trusted in-process
      // caller can bind synchronously without adding anything to the prompt.
      // Never await a caller promise or change Pi's hook return value.
      const failed = () => writeError('onInvocationStart', new Error('invocation binding callback failed'));
      try {
        const result = onInvocationStart({ sessionId: ctx.sessionManager.getSessionId(), turnId: state.turnId });
        if (result && typeof result.then === 'function') void Promise.resolve(result).catch(failed);
      } catch {
        failed();
      }
    }
  }));

  pi.on('turn_start', safeHandler('turn_start', async (event) => {
    state.turnId ||= crypto.randomUUID();
    state.stepId = `${state.turnId}:s${event.turnIndex + 1}`;
    // A fast tool can finish in the same clock tick. Its emitted end is
    // rounded up by timestampStrictlyAfter. Keep the next model step after it.
    state.stepStartedAt = Math.max(timestampMillis(event.timestamp), state.lastToolEnd);
    state.requestEmitted = false;
    state.requestStartedAt = 0;
    state.userInputEmitted = false;
  }));

  const emitUserInput = (event, ctx) => {
    if (state.userInputEmitted || !state.captureContent) return;
    const messages = state.repositoryTurnAdmission === 'disabled' ? trailingUserInputMessages(event.messages) : [];
    const inputDelta = messages.length > 0 ? messages : state.pendingUserInput;
    if (inputDelta.length === 0) return;
    state.userInputEmitted = true;
    state.pendingUserInput = [];
    writeRecord({
      ...turnFields(ctx, state, runtime, state.stepStartedAt || Date.now()),
      'event.name': 'other',
      'gen_ai.input.messages_delta': inputDelta,
    }, state.repositoryTurnAdmission);
  };

  const emitLlmRequest = (event, ctx) => {
    if (state.requestEmitted) return;
    state.requestEmitted = true;
    state.requestStartedAt = timestampMillis(state.stepStartedAt || Date.now());

    const record = {
      ...commonFields(ctx, state, runtime, state.requestStartedAt),
      'event.name': 'llm.request',
    };
    if (state.captureContent) {
      // A resumed session's full context can include turns from another repo.
      const messages = state.repositoryTurnAdmission === 'disabled' ? canonicalMessages(event.messages) : [];
      if (messages.length > 0) record['gen_ai.input.messages'] = messages;
      if (messages.length > 0) {
        const delta = appendedInputMessages(
          state.previousRequestMessages,
          messages,
          state.hasPreviousRequestSnapshot,
        );
        if (delta !== undefined) record['gen_ai.input.messages_delta'] = delta;
        state.previousRequestMessages = messages;
        state.hasPreviousRequestSnapshot = true;
      } else if (!state.hasPreviousRequestSnapshot && state.fallbackRequestInput.length > 0) {
        // `context` should precede every provider request, but older/custom Pi
        // runtimes may deliver only message_end. Preserve the user input known
        // from before_agent_start without pretending it was a full snapshot.
        record['gen_ai.input.messages_delta'] = state.fallbackRequestInput;
        state.previousRequestMessages = state.fallbackRequestInput.slice();
        state.hasPreviousRequestSnapshot = true;
      }
      state.fallbackRequestInput = [];
      if (state.systemPrompt) {
        record['gen_ai.system_instructions'] = [
          { type: 'text', content: truncate(state.systemPrompt) },
        ];
      }
      const tools = activeToolDefinitions(pi);
      if (tools.length > 0) record['gen_ai.tool.definitions'] = tools;
    }
    writeRecord(record, state.repositoryTurnAdmission);
  };

  pi.on('context', safeHandler('context', async (event, ctx) => {
    emitUserInput(event, ctx);
    emitLlmRequest(event, ctx);
  }));

  pi.on('message_end', safeHandler('message_end', async (event, ctx) => {
    const message = event.message;
    if (!message || message.role !== 'assistant') return;

    // A response without a preceding context event would otherwise be
    // converted into a zero-duration response-only LLM span downstream.
    emitUserInput({ messages: [] }, ctx);
    emitLlmRequest({ messages: [] }, ctx);
    // Pi assigns AssistantMessage.timestamp when provider streaming starts;
    // handler receipt time is the closest available response-completion time.
    const responseAt = timestampStrictlyAfter(Date.now(), state.requestStartedAt);

    const usage = message.usage || {};
    const cacheRead = Number(usage.cacheRead) || 0;
    const cacheWrite = Number(usage.cacheWrite) || 0;
    const inputTokens = (Number(usage.input) || 0) + cacheRead + cacheWrite;
    const outputTokens = Number(usage.output) || 0;
    const cost = usage.cost || {};
    const record = {
      ...commonFields(ctx, state, runtime, responseAt),
      'event.name': 'llm.response',
      'gen_ai.provider.name': normalizeProvider(message.provider || ctx.model?.provider),
      'gen_ai.request.model': message.model || ctx.model?.id || 'unknown',
      'gen_ai.response.model': message.responseModel || message.model || ctx.model?.id || 'unknown',
      'gen_ai.response.finish_reasons': [normalizeFinishReason(message)],
      'gen_ai.usage.input_tokens': inputTokens,
      'gen_ai.usage.output_tokens': outputTokens,
      'gen_ai.usage.cache_read.input_tokens': cacheRead,
      'gen_ai.usage.cache_creation.input_tokens': cacheWrite,
      'gen_ai.usage.total_tokens': Number(usage.totalTokens) || inputTokens + outputTokens,
      'gen_ai.usage.input_cost': Number(cost.input) || 0,
      'gen_ai.usage.output_cost': Number(cost.output) || 0,
      'gen_ai.usage.cache_read.input_cost': Number(cost.cacheRead) || 0,
      'gen_ai.usage.cache_creation.input_cost': Number(cost.cacheWrite) || 0,
      'gen_ai.usage.total_cost': Number(cost.total) || 0,
    };
    if (message.responseId) record['gen_ai.response.id'] = message.responseId;
    if (state.captureContent) {
      const output = canonicalOutputMessage(message);
      if (output) record['gen_ai.output.messages'] = output;
    }
    if (message.stopReason === 'error') {
      record['error.type'] = 'llm_error';
      if (state.captureContent && message.errorMessage) {
        record['error.message'] = truncate(message.errorMessage, 8 * 1024);
      }
    }
    writeRecord(record, state.repositoryTurnAdmission);
  }));

  pi.on('tool_execution_start', safeHandler('tool_execution_start', async (event, ctx) => {
    const startedAt = timestampMillis();
    state.toolStarts.set(event.toolCallId, startedAt);
    const record = {
      ...commonFields(ctx, state, runtime, startedAt),
      'event.name': 'tool.call',
      'gen_ai.tool.name': event.toolName,
      'gen_ai.tool.call.id': event.toolCallId,
    };
    if (state.captureContent) {
      record['gen_ai.tool.call.arguments'] = toSerializable(event.args);
    }
    writeRecord(record, state.repositoryTurnAdmission);
  }));

  pi.on('tool_execution_end', safeHandler('tool_execution_end', async (event, ctx) => {
    const startedAt = state.toolStarts.get(event.toolCallId);
    const endedAt = timestampStrictlyAfter(Date.now(), startedAt);
    state.toolStarts.delete(event.toolCallId);
    if (startedAt !== undefined) state.lastToolEnd = Math.max(state.lastToolEnd, endedAt);
    const record = {
      ...commonFields(ctx, state, runtime, endedAt),
      'event.name': 'tool.result',
      'gen_ai.tool.name': event.toolName,
      'gen_ai.tool.call.id': event.toolCallId,
      'tool.result.status': event.isError ? 'error' : 'success',
    };
    if (startedAt !== undefined) {
      record['gen_ai.tool.call.duration'] = endedAt - startedAt;
    }
    if (state.captureContent) {
      record['gen_ai.tool.call.result'] = toSerializable(event.result);
    }
    if (event.isError) record['error.type'] = 'tool_error';
    writeRecord(record, state.repositoryTurnAdmission);
  }));

  pi.on('session_shutdown', safeHandler('session_shutdown', async () => {
    state.invocationAttributes = undefined;
    state.pendingUserInput = [];
    state.fallbackRequestInput = [];
    state.previousRequestMessages = [];
    state.hasPreviousRequestSnapshot = false;
    state.toolStarts.clear();
  }));
  };
}

export default createPiTelemetryExtension(DEFAULT_IDENTITY);
