// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { decodePayload } from '../shared/decode-payload.mjs';
import { collectResourceAttributesFromEnv, INVOCATION_SPAN_KEYS, parseSpanAttributesFromEnv } from '../shared/resource-context.mjs';
import { recordUpstreamContextOnce } from '../shared/upstream-context.mjs';

export const MAX_WAKEUP_BYTES = 16 * 1024;
export const MAX_WAKEUPS_PER_SOURCE = 128;
const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'StopFailure', 'SessionEnd', 'QueryEnd', 'SubagentStart', 'SubagentStop']);
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const require = createRequire(import.meta.url);
let GateDatabase;

// Measure the complete wire record, including JSON escaping and UTF-8 bytes.
// Only shed task enrichment from this wakeup, never truncate an array or ID.
function fitWakeupMetadata(record) {
  const fits = () => Buffer.byteLength(JSON.stringify(record)) <= MAX_WAKEUP_BYTES;
  if (fits()) return true;
  const attrs = record.spanAttributes;
  if (!attrs) return false;

  // Startup context and aligned task references are optional enrichment.
  delete record.qoderConfigDir;
  const dependencies = 'agentcore.subtask_depends_on';
  for (const keys of [
    ['gen_ai.task.reference_task_ids', 'gen_ai.task.reference_task_types'],
    [dependencies],
    ['agentcore.task_name', 'agentcore.subtask_name'],
    ['agentcore.delegated_from_task_id', 'agentcore.delegated_from_subtask_id'],
    ['agentcore.task_id', 'agentcore.subtask_id'],
  ]) {
    if (!keys.some(key => Object.hasOwn(attrs, key))) continue;
    for (const key of keys) delete attrs[key];
    if (attrs[INVOCATION_SPAN_KEYS]) {
      attrs[INVOCATION_SPAN_KEYS] = attrs[INVOCATION_SPAN_KEYS].filter(key => Object.hasOwn(attrs, key));
    }
    if (fits()) return true;
  }
  // Metadata added for automatic export must never make a previously valid wakeup fail.
  delete attrs[INVOCATION_SPAN_KEYS];
  return fits();
}

function gateDatabase() {
  if (GateDatabase) return GateDatabase;
  // Node 22 advertises the required builtin as experimental at require time.
  // Hook stderr is a protocol surface. Suppress only that exact advertisement
  // during synchronous loading; preserve every other warning and restore the
  // process handler before running any caller action.
  const original = process.emitWarning;
  process.emitWarning = function emitGateWarning(...args) {
    if (args[0] === 'SQLite is an experimental feature and might change at any time'
      && args[1] === 'ExperimentalWarning') return;
    return original.apply(this, args);
  };
  try { GateDatabase = require('node:sqlite').DatabaseSync; }
  finally { process.emitWarning = original; }
  return GateDatabase;
}

function field(value, limit = 4096) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit ? value : undefined;
}

// Only catalog aliases and organization keys. Never interpret a tier, a
// provider's custom name, or a placeholder as the model behind a route.
export function isQoderModelKey(value) {
  return typeof value === 'string' && /^(?:[a-z][a-z0-9]{0,15}model(?:_[a-z0-9_]{1,48})?|mode-[a-f0-9]{32})$/.test(value);
}

export function qoderModelLabel(value) {
  const label = field(value, 128)?.trim();
  if (!label || /[\x00-\x1f\x7f]/.test(label) || isQoderModelKey(label)
    || /^(?:auto|fast|lite|ultimate|efficient|performance|unknown(?:_model)?|custom_model|<synthetic>)$/i.test(label)) return undefined;
  return label;
}

export function qoderWorkspaceRoots(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 16 &&
    value.every(root => field(root) && path.isAbsolute(root)) ? [...new Set(value)] : undefined;
}

export function qoderWakeupRoot(dataDir, agentId) {
  if (agentId !== 'qoder' && agentId !== 'qoder-cn') throw new Error('Invalid Qoder agent');
  return path.join(dataDir, 'state', 'qoder-transcripts', agentId, 'sources');
}

export function qoderSourceKey(sessionId, transcriptPath) {
  return crypto.createHash('sha256').update(JSON.stringify([sessionId, transcriptPath])).digest('hex');
}

export function canonicalSourcePath(file) {
  let candidate = path.resolve(file);
  const suffix = [];
  // realpath of the nearest existing ancestor also works before the native
  // writer creates a file or several trailing directories. Resolve dangling
  // symlinks explicitly so their eventual target keeps the same source key.
  for (let count = 0; count < 64; count++) {
    try { return path.join(fs.realpathSync(candidate), ...suffix); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        if (fs.lstatSync(candidate).isSymbolicLink()) {
          candidate = path.resolve(path.dirname(candidate), fs.readlinkSync(candidate));
          continue;
        }
      } catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      suffix.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
  throw new Error('Qoder source path exceeds normalization budget');
}

function atCapacity(directory, limit) {
  let handle;
  try {
    handle = fs.opendirSync(directory);
    let count = 0;
    for (let entry; (entry = handle.readSync());) {
      if (!entry.name.startsWith('.') && ++count >= limit) return true;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  finally { handle?.closeSync(); }
  return false;
}

function atomicJson(file, value, exclusive = false) {
  const temporary = path.join(path.dirname(file), `.${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (exclusive) {
      // Same-directory hard-link publication is atomic and never replaces the
      // first observation when concurrent Hooks discover one transcript.
      try { fs.linkSync(temporary, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } else {
      fs.renameSync(temporary, file);
    }
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

function warnCapacity(root, reason) {
  const file = path.join(root, '..', 'capacity.json');
  try {
    try { if (Date.now() - fs.statSync(file).mtimeMs < 60_000) return; } catch {}
    atomicJson(file, { schema: 1, reason, observedAt: Date.now() });
  } catch {}
}

// Coordinate only tiny metadata publication/reclamation, never native parsing.
// Capacity must be reserved before publishing, including competing Hook PIDs.
export function withQoderWakeupLock(directory, action, waitMs = 25) {
  // Node's required SQLite runtime provides a process-owned OS transaction
  // lock: no age-based stealing, PID reuse, or path-unlink ownership race.
  // No schema or business data is written. Keep this file in place: unlinking
  // a database while another process has it open would split the lock domain.
  const file = path.join(directory, '.wakeup-gate.sqlite');
  const deadline = performance.now() + Math.max(0, Math.min(25, Number(waitMs) || 0));
  let database;
  let acquired = false;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') return { acquired: false }; }
    if (!fs.lstatSync(file).isFile()) return { acquired: false };
    const Database = gateDatabase();
    database = new Database(file);
    database.exec('PRAGMA busy_timeout=0');
    while (!acquired) {
      try { database.exec('BEGIN IMMEDIATE'); acquired = true; }
      catch (error) {
        if ((error.errcode !== 5 && error.errcode !== 6) || performance.now() >= deadline) return { acquired: false };
        Atomics.wait(LOCK_WAIT, 0, 0, Math.min(5, Math.max(0, deadline - performance.now())));
      }
    }
    return { acquired: true, value: action() };
  } catch (error) {
    if (acquired) throw error;
    return { acquired: false, ...(error.code === 'ERR_UNKNOWN_BUILTIN_MODULE'
      ? { reason: 'runtime-sqlite-unavailable' } : {}) };
  } finally {
    if (acquired) { try { database.exec('ROLLBACK'); } catch {} }
    try { database?.close(); } catch {}
  }
}

/** No transcript body, tool input/result or prompt is read or copied here. */
export function publishQoderWakeup(payload, { dataDir, agentId, userIdentity, repositoryScoped = false,
  appDatabase = false, onAppCapacity } = {}) {
  const sessionId = field(payload?.session_id ?? payload?.conversation_id, 512);
  const parentPath = field(payload?.transcript_path);
  const subagentId = field(payload?.agent_id, 512);
  // StopFailure is admitted as a repository witness alongside Stop: it carries the
  // same ownership payload and is the only terminal Hook a crashed Turn fires.
  const terminalEvent = payload?.hook_event_name === 'Stop' || payload?.hook_event_name === 'StopFailure';
  if (repositoryScoped && (agentId !== 'qoder' || !terminalEvent || payload.agent_id)) return false;
  // Native sidechains share session_id but have their own agent_id and file.
  // Start can precede creation; never publish against the parent's cursor.
  if (subagentId && !/^[a-zA-Z0-9_-]+$/.test(subagentId)) return false;
  const suppliedPath = subagentId && parentPath
    ? field(payload.agent_transcript_path) ?? path.join(path.dirname(parentPath),
      path.basename(parentPath, '.jsonl'), 'subagents', `agent-${subagentId}.jsonl`)
    : parentPath;
  if (!sessionId || !suppliedPath || !path.isAbsolute(suppliedPath) || payload.stop_hooks_active) return false;
  let transcriptPath;
  let stat;
  try {
    transcriptPath = canonicalSourcePath(suppliedPath);
    try { stat = fs.statSync(transcriptPath); }
    catch (error) { if (error.code !== 'ENOENT') return false; }
    if (stat && !stat.isFile()) return false;
  } catch (error) {
    return false;
  }
  const event = EVENTS.has(payload.hook_event_name) ? payload.hook_event_name : 'Stop';
  // A terminal payload names its owning request as parent_request_set_id (Stop,
  // StopFailure) or request_set_id (QueryEnd). Carrying that id lets the collector bind
  // the fact to the Turn that fired the Hook instead of to whichever watermark lines up.
  // A SubagentStop without agent_id targets the parent file. Keep the parent
  // request for that file only, never as the identity of a child transcript.
  const parentTerminal = !subagentId && (terminalEvent || event === 'SubagentStop');
  const owner = repositoryScoped ? (payload.parent_request_set_id ?? payload.request_set_id)
    : payload.request_set_id ?? (parentTerminal ? payload.parent_request_set_id : undefined);
  const requestSetId = field(owner, 512);
  const modelKey = payload.parent_business_info?.model_key;
  // Stop reports the parent request even when the ordinary cursor notification
  // has no request_set_id. Do not change prompt ownership or cursor matching.
  const modelRequest = field(payload.parent_request_set_id ?? payload.request_set_id, 512);
  const modelLabel = payload.hook_event_name === 'Stop' && modelRequest && !subagentId && isQoderModelKey(modelKey)
    ? qoderModelLabel(payload.model) : undefined;
  if (appDatabase && (repositoryScoped || subagentId || event !== 'UserPromptSubmit' || !requestSetId || !stat)) return false;
  const root = qoderWakeupRoot(dataDir, agentId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = qoderSourceKey(sessionId, transcriptPath);
  const directory = path.join(root, key);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const workspaceRoots = repositoryScoped ? qoderWorkspaceRoots(payload.workspace_dirs) : undefined;
  const mainInvocation = !subagentId && payload.parent_business_info?.product !== 'app';
  const record = {
    schema: 1, key, agentId, sessionId, transcriptPath, event,
    ...(subagentId ? { subagentId, parentTranscriptPath: canonicalSourcePath(parentPath),
      ...(field(payload.agent_type, 512) ? { subagentName: payload.agent_type } : {}) } : {}),
    observationId: crypto.randomUUID(),
    ...(requestSetId ? { requestSetId } : {}),
    // QueryEnd/SessionEnd name the outcome (abort, error, end_turn, other) on a payload
    // that also carries their watermark. Native rows do not, so this is the only place
    // the distinction between an interrupted and a completed Turn survives.
    ...(field(payload.reason, 64) ? { reason: payload.reason } : {}),
    ...(appDatabase ? { appDatabase: true } : {}),
    ...(repositoryScoped ? { repositoryScoped: true, ...(workspaceRoots ? { workspaceRoots } : {}) } : {}),
    ...(transcriptPath !== suppliedPath ? { suppliedPath } : {}),
    observedSize: stat?.size ?? 0, observedAt: Date.now(),
    ...(stat ? { inode: stat.ino } : {}),
    ...(field(payload.cwd) ? { cwd: payload.cwd } : {}),
    ...(payload.parent_business_info?.product === 'app' ? { desktop: true } : {}),
    ...(!repositoryScoped && !appDatabase && userIdentity ? { userIdentity } : {}),
    ...(!repositoryScoped && !appDatabase && Number.isSafeInteger(payload.legacy_trigger_line) && payload.legacy_trigger_line >= 0
      ? { legacyTriggerLine: payload.legacy_trigger_line } : {}),
    ...(!repositoryScoped && !appDatabase ? {
      resourceAttributes: collectResourceAttributesFromEnv(process.env, { agentId }),
      spanAttributes: parseSpanAttributesFromEnv(process.env, {
        agentId, allowInvocationIdentity: true, allowTaskAttributes: mainInvocation,
      }),
    } : {}),
  };
  if (agentId === 'qoder' && record.spanAttributes?.['gen_ai.task.id']) {
    const home = field(process.env.QODER_CONFIG_DIR);
    if (home && path.isAbsolute(home)) record.qoderConfigDir = home;
  }
  if (!fitWakeupMetadata(record)) {
    warnCapacity(root, 'metadata-bytes');
    return false;
  }
  if (modelLabel) {
    record.modelSelection = { request: modelRequest, key: modelKey, label: modelLabel };
    // Optional evidence must never displace an otherwise valid wake-up.
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_WAKEUP_BYTES) delete record.modelSelection;
  }
  const descriptor = path.join(directory, 'source.json');
  if (!fs.existsSync(descriptor)) atomicJson(descriptor, record, true);
  const events = path.join(directory, 'events');
  fs.mkdirSync(events, { recursive: true, mode: 0o700 });
  // Repeated notifications at the same watermark and with the same context
  // coalesce; different lifecycle facts/identities retain their own record.
  const context = crypto.createHash('sha256').update(JSON.stringify([
    record.userIdentity, record.desktop, record.cwd, record.spanAttributes, record.resourceAttributes,
    record.legacyTriggerLine, record.requestSetId, record.reason,
    ...(record.qoderConfigDir ? [record.qoderConfigDir] : []),
    ...(record.modelSelection ? [record.modelSelection] : []),
    ...(appDatabase ? [true] : []),
    ...(repositoryScoped ? [record.repositoryScoped, record.workspaceRoots] : []),
  ])).digest('hex').slice(0, 24);
  const destination = path.join(events, `${record.observedSize}-${event}-${context}.json`);
  const published = withQoderWakeupLock(directory, () => {
    if (!fs.existsSync(destination) && atCapacity(events, MAX_WAKEUPS_PER_SOURCE)) {
      warnCapacity(root, 'context-limit');
      return false;
    }
    atomicJson(destination, record);
    return true;
  });
  if (!published.acquired) {
    // The descriptor remains durable: polling can still drain native data.
    // Metadata contention/capacity is observable and never acts as a cursor ACK.
    warnCapacity(root, published.reason ?? 'context-lock');
    return false;
  }
  if (!published.value) {
    // Only the capacity check returns false inside the acquired gate. Pass
    // the validated observation back to discovery, outside the writer lock.
    if (appDatabase) onAppCapacity?.(record);
    return false;
  }
  if (!subagentId && !repositoryScoped && !appDatabase) recordUpstreamContextOnce({ agentId, sessionId, dataDir });
  if (subagentId) {
    const parentKey = qoderSourceKey(sessionId, canonicalSourcePath(parentPath));
    if (!fs.existsSync(path.join(root, parentKey, 'source.json'))) {
      // Index a still-running parent before its Stop arrives. This is discovery,
      // not a terminal observation, and carries no transcript/tool contents.
      publishQoderWakeup({ ...payload, agent_id: undefined, agent_transcript_path: undefined,
        hook_event_name: 'SubagentStart' }, { dataDir, agentId, userIdentity });
    }
  }
  return true;
}

export async function readQoderHookPayload() {
  return new Promise(resolve => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.pause();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1000);
    process.stdin.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) { chunks.length = 0; finish(null); return; }
      chunks.push(chunk);
    });
    process.stdin.once('error', () => finish(null));
    process.stdin.once('end', () => {
      try {
        const parsed = JSON.parse(decodePayload(Buffer.concat(chunks)) || '{}');
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      } catch { finish(null); }
    });
    process.stdin.resume();
  });
}
