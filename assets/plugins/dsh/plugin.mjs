/**
 * loongsuite-pilot DeepSeek Harness (dsh) observability plugin.
 *
 * Writes filtered DSH session events and subagent start records
 * to a per-session JSONL file under
 * `$PILOT_DATA/logs/dsh/dsh-<sid>.jsonl`. Per-session files mean two
 * concurrent dsh processes never contend on the same file (hard gate #2).
 *
 * Event → GenAI trace conversion happens downstream in
 * `src/inputs/dsh/dsh-event-transform.ts`; this plugin only taps the
 * event stream to disk. Sensitive fields (API keys / credentials) are
 * filtered here so they never enter the JSONL, fixtures, or traces
 * (hard gate #5).
 *
 * Worker identity and the selected session preset are captured inside DSH. The collector
 * reads the JSONL later and does not see this process environment.
 */
import { mkdirSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as resourceContext from '../shared/resource-context.mjs';
import { createRequire } from 'node:module';
let privateLog;
try { privateLog = createRequire(import.meta.url)('../shared/private-log-dir.cjs'); }
catch { privateLog = { ensurePrivateLogDir() {}, writerSuffix: () => '' }; }
const { ensurePrivateLogDir, writerSuffix } = privateLog;
const sharedRootLogs = /^(1|true|yes|on)$/i.test(String(process.env.LOONGSUITE_PILOT_ROOT_TRIGGER || '').trim());
import { appendRawJsonl, RAW_SEGMENT_BYTES } from '../shared/raw-jsonl-writer.mjs';
import { readPilotConfig } from '../shared/pilot-config.mjs';

// Keep a rotation header within the DSH collector's single-record budget.
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const AGENT = 'loongsuite-pilot-observability';
const SENSITIVE_KEY_RE = /(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|API_KEY)([_.-]|$)/i;
const ENABLED_MARKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '.collection-enabled');
const INSTALLED_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function dataDir() {
  return process.env.LOONGSUITE_PILOT_DATA_DIR
    || process.env.PILOT_DATA
    || INSTALLED_DATA_DIR;
}
function logDir() { return path.join(dataDir(), 'logs', 'dsh'); }
function collectionEnabled() { return existsSync(ENABLED_MARKER); }
function ensureDir(d) {
  if (sharedRootLogs) return ensurePrivateLogDir(d);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(d, 0o700);
}
function sessionFile(sid) {
  const safe = String(sid).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(logDir(), `dsh-${safe}${sharedRootLogs ? writerSuffix() : ''}.jsonl`);
}
function redact(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    out[k] = typeof v === 'object' ? redact(v) : v;
  }
  return out;
}

// Use the same projected messages as DSH's request builder. Avoid retaining
// history between turns or staging partial snapshots of oversized contexts.
function projectedHistory(session) {
  try {
    const messages = session.deriveMessages?.();
    if (!Array.isArray(messages)) return;
    const history = [];
    let bytes = 2; // Array brackets.
    for (const { role, content, source, isError } of messages) {
      if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
      if (history.length >= 2048 || !Array.isArray(content)) return;
      if (content.some(part => part.type === 'image'
        || (part.type === 'tool-result' && part.content?.some(p => p.type === 'image')))) return;
      const item = { role, content: redact(content) };
      if (role === 'tool' && typeof source?.callId === 'string') {
        item.source = { callId: source.callId };
        if (typeof isError === 'boolean') item.isError = isError;
      }
      bytes += Buffer.byteLength(JSON.stringify(item)) + (history.length ? 1 : 0);
      if (bytes > 512 * 1024) return;
      history.push(item);
    }
    return history;
  } catch { /* An unavailable projection must not drop the turn boundary. */ }
}

function requestPolicy() {
  const policy = readPilotConfig().agents?.dsh;
  const enabled = key => String(policy?.[key]).trim().toLowerCase() !== 'false';
  const capture = enabled('captureMessageContent');
  return {
    capture,
    system: capture && enabled('captureSystemInstructions'),
    tools: capture && enabled('captureToolDefinitions'),
  };
}

function appendRecord(headers, file, obj) {
  try {
    if (!existsSync(file)) ensureDir(path.dirname(file));
    const line = JSON.stringify(obj) + '\n';
    const cached = headers.get(file) ?? {};
    if (obj.type === 'request/header' || obj.type === 'system/message') {
      if (obj.type === 'system/message') {
        cached.system = obj.data?.message;
      } else {
        cached.header = obj;
        if (typeof obj.data?.header?.system === 'string') delete cached.system;
      }
      headers.delete(file);
      headers.set(file, cached);
      if (headers.size > 1024) headers.delete(headers.keys().next().value);
    }
    let prefix;
    appendRawJsonl(file, line, RAW_SEGMENT_BYTES, {
      get allowRotate() {
        return obj.type === 'turn/start' && !!cached.header && Buffer.byteLength(this.prefix) <= MAX_RECORD_BYTES;
      },
      // Before the segment pointer is published, only a single header is safe to expose.
      get prefix() {
        return prefix ??= JSON.stringify({
          ...cached.header, data: { ...cached.header.data, rotatedSystemMessage: cached.system },
        }) + '\n';
      },
      privateOwner: sharedRootLogs,
    });
  } catch {
    // Collection is best effort. Retry only when another business event arrives.
  }
}

function workerFields() {
  const resourceAttributes = resourceContext.collectResourceAttributesFromEnv(process.env, { agentId: 'dsh' });
  return Object.keys(resourceAttributes).length > 0 ? { resourceAttributes } : {};
}

function validPreset(value) {
  return typeof value === 'string' && value.length <= 512 && value.trim().length > 0
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

// The header is the initial selection. Recheck the native projection at turn
// boundaries too: a selection may have happened while collection was disabled.
function sessionObserver(ctx, identity) {
  const sessions = new WeakMap();
  const needsRefresh = new WeakSet();
  function fieldsFor(session, event) {
    const cached = sessions.get(session);
    const resumed = needsRefresh.delete(session);
    const selected = event?.type === 'agent-preset/selected';
    if (cached && !resumed && !selected && event?.type !== 'turn/start') return cached;
    let preset;
    try {
      preset = selected ? event.data?.agentPreset
        : ctx.get?.('agentPresets')?.presetForSession?.(session);
      if (!selected && preset == null) {
        if (cached) return cached;
        preset = session.header?.agentPreset;
      }
    } catch {
      // Retry a temporarily unavailable registry at the next turn boundary.
      if (cached) return cached;
    }
    const fields = validPreset(preset) ? { ...identity, 'agent.dsh.preset': preset } : identity;
    sessions.set(session, fields);
    return fields;
  }
  return handler => (session, event) => {
    try {
      if (!collectionEnabled()) {
        needsRefresh.add(session);
        // Only a missed selection invalidates the last known preset. Keep a
        // worker-only fallback so an unavailable registry cannot revive the initial header.
        if (event?.type === 'agent-preset/selected') sessions.set(session, identity);
        return;
      }
      handler(fieldsFor(session, event), session, event);
    } catch {
      // Malformed or unserializable telemetry must not interrupt a DSH session.
    }
  };
}

export default function apply(ctx) {
  if (!collectionEnabled()) {
    ctx.logger(AGENT).info('loongsuite-pilot-observability collection is disabled');
    return;
  }
  const identity = workerFields();
  try {
    // Resolve from the host, not the independently installed plugin.
    const file = createRequire(process.argv[1]).resolve('@deepseek-ai/dsh/package.json');
    const { version } = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof version === 'string') identity['gen_ai.agent.version'] = version;
  } catch { /* Bundled hosts may not expose a package manifest. */ }
  const policy = requestPolicy();
  const appendLine = appendRecord.bind(null, new Map());
  const observe = sessionObserver(ctx, identity);
  const spanAttributes = resourceContext.parseSpanAttributesFromEnv?.(process.env, {
    agentId: 'dsh', allowInvocationUserId: true,
  }) ?? {};
  // These keys belong to the DSH envelope. They must never be exported as caller values.
  const keys = resourceContext.INVOCATION_SPAN_KEYS;
  if (Array.isArray(spanAttributes[keys])) {
    spanAttributes[keys] = spanAttributes[keys].filter(key => !['sid', 'seq', 'time', 'type', 'data'].includes(key));
  }
  appendLine(path.join(logDir(), `dsh-${process.pid}${sharedRootLogs ? writerSuffix() : ''}.jsonl`), {
    type: `${AGENT}/loaded`,
    logDir: logDir(),
    time: Date.now(),
    ...identity,
  });
  ctx.on('session/created', observe((fields, s) => {
    const header = s.header;
    const parent = header?.origin === 'subagent' && typeof header.parentSession === 'string'
      && header.parentSession !== s.id && header.parentSession.length <= 512
      ? header.parentSession : undefined;
    appendLine(sessionFile(s.id), {
      type: 'session/created', sid: String(s.id), time: Date.now(),
      parentSession: parent,
      delegationDepth: parent && Number.isSafeInteger(header.delegationDepth) && header.delegationDepth > 0
        ? header.delegationDepth : undefined,
      ...fields,
    });
  }));
  // A cold send_message starts a new run. Steering a live child does not.
  // Record the same native run ID on both sides, without the message body.
  ctx.on('subagent/start', info => {
    if (!info?.local || !collectionEnabled()) return;
    const { id, parentSessionId, runId } = info;
    if (id === parentSessionId
      || ![id, parentSessionId, runId].every(v => typeof v === 'string' && v.length && v.length <= 512)) return;
    const data = { childId: id, parentSessionId, runId };
    for (const sid of [parentSessionId, id]) {
      appendLine(sessionFile(sid), { type: 'subagent/start', sid, time: Date.now(), data });
    }
  });
  ctx.on('session/event', observe((fields, s, e) => {
    // New DSH versions emit system messages separately. Older headers are
    // cached for rotation, so filter the detached copy before appendLine.
    if (!policy.system && e.type === 'system/message') return;
    const data = redact(e.data);
    const replaced = e.surfaceOp?.op === 'replace' || e.type === 'image/offload';
    if (policy.capture && data && (e.type === 'turn/start' || replaced)) {
      const history = projectedHistory(s);
      if (history?.length || replaced) data.projectedHistory = history ?? [];
    }
    if (e.type === 'request/header' && data?.header) {
      if (!policy.system) delete data.header.system;
      if (!policy.tools) delete data.header.tools;
    }
    if (e.type === 'developer/message' && Array.isArray(data?.message?.content)) {
      if (!policy.system) data.message.content = data.message.content.filter(part =>
        part?.type === 'tool-addition' || part?.type === 'tool-removal');
      if (!policy.tools) {
        for (const part of data.message.content) if (part?.type === 'tool-addition') delete part.tool;
      }
    }
    appendLine(sessionFile(s.id), {
      ...spanAttributes,
      sid: String(s.id),
      seq: e.seq,
      time: e.time,
      type: e.type,
      data,
      ...fields,
    });
  }));
  ctx.logger(AGENT).info('loongsuite-pilot-observability plugin loaded; logDir=%s', logDir());
}
