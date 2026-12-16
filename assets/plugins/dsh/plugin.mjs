/**
 * loongsuite-pilot DeepSeek Harness (dsh) observability plugin.
 *
 * Subscribes to dsh's `session/created` + `session/event` streams and
 * appends each event verbatim to a per-session JSONL file under
 * `$PILOT_DATA/logs/dsh/dsh-<sid>.jsonl`. Per-session files mean two
 * concurrent dsh processes never contend on the same file (hard gate #2).
 *
 * Event → GenAI trace conversion happens downstream in
 * `src/inputs/dsh/dsh-event-transform.ts`; this plugin only taps the
 * event stream to disk. Sensitive fields (API keys / credentials) are
 * filtered here so they never enter the JSONL, fixtures, or traces
 * (hard gate #5).
 *
 * Worker identity is captured here, inside the DSH process. The collector
 * reads the JSONL later and does not see this process environment.
 */
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectResourceAttributesFromEnv } from '../shared/resource-context.mjs';
import { createRequire } from 'node:module';
let privateLog;
try { privateLog = createRequire(import.meta.url)('../shared/private-log-dir.cjs'); }
catch { privateLog = { ensurePrivateLogDir() {}, writerSuffix: () => '' }; }
const { ensurePrivateLogDir, writerSuffix } = privateLog;
const sharedRootLogs = /^(1|true|yes|on)$/i.test(String(process.env.LOONGSUITE_PILOT_ROOT_TRIGGER || '').trim());
import { appendRawJsonl, RAW_SEGMENT_BYTES } from '../shared/raw-jsonl-writer.mjs';

const AGENT = 'loongsuite-pilot-observability';
const MAX_CONTEXT_MESSAGES = 2_048;
const MAX_CONTEXT_BYTES = 1024 * 1024;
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
function appendLine(file, obj) {
  try {
    if (!existsSync(file)) ensureDir(path.dirname(file));
    const line = JSON.stringify(obj) + '\n';
    if (obj.type === 'request/header') {
      headers.delete(file);
      headers.set(file, line);
      if (headers.size > 1024) headers.delete(headers.keys().next().value);
    }
    appendRawJsonl(file, line, RAW_SEGMENT_BYTES, {
      allowRotate: obj.type === 'turn/start' && headers.has(file),
      prefix: headers.get(file),
      privateOwner: sharedRootLogs,
    });
  } catch {
    // Collection is best effort. Retry only when another business event arrives.
  }
}
function observe(handler) {
  return (...args) => {
    try {
      if (collectionEnabled()) handler(...args);
    } catch {
      // Malformed or unserializable telemetry must not interrupt a DSH session.
    }
  };
}
function installedCompaction(event) {
  const source = event?.data?.source;
  return event?.type === 'user/message' && event.surfaceOp?.op === 'replace'
    && source?.kind === 'compact-checkpoint' && typeof source.compactionId === 'string'
    ? source.compactionId : undefined;
}

function retainedCompaction(session) {
  // A resumed session seeds its surface without publishing session/event.
  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length > MAX_CONTEXT_MESSAGES || typeof session.eventAt !== 'function') return;
  let newest = -1;
  let id;
  for (const seq of nodes) {
    if (seq <= newest) continue;
    const candidate = installedCompaction(session.eventAt(seq));
    if (!candidate) continue;
    newest = seq;
    id = candidate;
  }
  return id;
}

function boundedRequestMessages(session) {
  const messages = session.deriveMessages?.();
  if (!Array.isArray(messages) || messages.length > MAX_CONTEXT_MESSAGES) return;
  let bytes = 2;
  for (const message of messages) {
    bytes += Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
    if (bytes > MAX_CONTEXT_BYTES) return;
  }
  return messages;
}

// The response, pre-rewrite and installed surfaces are different observations.
// A batch observer may already see later events, so require the exact revision.
function measureContext(ctx, session, event) {
  const response = event.type === 'assistant/message';
  if (!response && event.type !== 'compaction/start' && event.type !== 'compaction/end') return;
  if (event.data?.interrupted || event.data?.error || !Number.isSafeInteger(event.seq)
    || session.seq !== event.seq + 1) return;
  try {
    const source = event.data?.message?.source;
    const route = session.requestContext?.();
    if (!route?.model || !route.provider) return;
    if (response && (route.model !== source?.model || route.provider !== source.provider)) return;
    const nodes = session.surface?.nodes;
    if (!Array.isArray(nodes) || nodes.length > MAX_CONTEXT_MESSAGES) return;
    const measurement = ctx.get?.('tokenMeter')?.measure?.(session);
    if (measurement?.logRevision !== event.seq + 1 || !Number.isSafeInteger(measurement.totalTokens)
      || measurement.totalTokens < 0 || (response && measurement.totalTokens === 0)) return;
    return { windowSize: route.contextWindow, tokensUsed: measurement.totalTokens,
      ...(!response ? { model: route.model, provider: route.provider } : {}),
      method: measurement.baseline?.kind === 'usage' && measurement.surfaceDeltaTokens === 0
        ? 'native_usage' : 'native_estimate' };
  } catch {
    // The optional meter must never interrupt the underlying session record.
    return;
  }
}

const headers = new Map();
function workerFields() {
  const resourceAttributes = collectResourceAttributesFromEnv(process.env, { agentId: 'dsh' });
  return Object.keys(resourceAttributes).length > 0 ? { resourceAttributes } : {};
}

export default function apply(ctx) {
  if (!collectionEnabled()) {
    ctx.logger(AGENT).info('loongsuite-pilot-observability collection is disabled');
    return;
  }
  const identity = workerFields();
  appendLine(path.join(logDir(), `dsh-${process.pid}${sharedRootLogs ? writerSuffix() : ''}.jsonl`), {
    type: `${AGENT}/loaded`,
    logDir: logDir(),
    time: Date.now(),
    ...identity,
  });
  ctx.on('session/created', observe((s) => {
    appendLine(sessionFile(s.id), {
      type: 'session/created', sid: String(s.id), time: Date.now(),
      ...identity,
    });
  }));
  const contextVersions = new WeakMap();
  ctx.on('session/event', observe((s, e) => {
    const compactionId = installedCompaction(e);
    if (compactionId) contextVersions.set(s, compactionId);
    const measurement = measureContext(ctx, s, e);
    appendLine(sessionFile(s.id), {
      sid: String(s.id),
      seq: e.seq,
      time: e.time,
      type: e.type,
      data: redact(e.data),
      responseContext: e.type === 'assistant/message' ? measurement : undefined,
      compressionContext: e.type !== 'assistant/message' ? measurement : undefined,
      surfaceOp: e.surfaceOp,
      ...identity,
    });
  }));
  const recordCompactedRequest = observe(({ agent, frame }) => {
    const session = agent?.session;
    if (!session || !Number.isSafeInteger(frame.turn) || !Number.isSafeInteger(frame.step)) return;
    if (!contextVersions.has(session)) contextVersions.set(session, retainedCompaction(session));
    const compactionId = contextVersions.get(session);
    if (!compactionId) return;
    // The agent has built the request from deriveMessages() by this point.
    // Capture the start frame only, before chunks or the response mutate history.
    appendLine(sessionFile(session.id), {
      sid: String(session.id),
      time: Date.now(),
      type: 'loongsuite-pilot/request-context',
      data: redact({ turn: frame.turn, step: frame.step, compactionId,
        messages: boundedRequestMessages(session) }),
      ...identity,
    });
  });
  ctx.on('agent/assistant-stream', (event) => {
    if (event?.frame?.type === 'start') recordCompactedRequest(event);
  });
  ctx.logger(AGENT).info('loongsuite-pilot-observability plugin loaded; logDir=%s', logDir());
}
