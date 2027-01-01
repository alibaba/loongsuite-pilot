// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { readQoderStartup } from '../shared/qoder-startup.mjs';
import fs from 'node:fs/promises';
import { constants, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  buildLlmBoundaries, buildEventsFromBoundaries, applyQoderProductIdentity, isRealUserPrompt as isPlainUserPrompt, isControlUserRow,
  hasQoderCnTerminalMarker, isTokenLimitContinuation, isTokenLimitResponse, isIdeTranscript, alignIdeToolBoundaries,
  isTerminalStopReason,
} from '../qoder-hook-processor.mjs';
import { loadHookRuntimeConfig, applyHookContentPolicy, sanitizeObject } from '../agent-event-normalizer.mjs';
import { isLinkedWorktreeOf } from '../shared/repository-allowlist.mjs';
import { qoderWakeupRoot, qoderSourceKey, canonicalSourcePath, MAX_WAKEUP_BYTES, MAX_WAKEUPS_PER_SOURCE, withQoderWakeupLock,
  qoderWorkspaceRoots, isQoderModelKey, qoderModelLabel } from './hook-wakeup.mjs';
import { QoderSubagentLinks, QODER_DELEGATIONS_KEY, qoderTurnId, qoderDigest, qoderTaskNotification } from './subagent-links.mjs';

// Native background delivery starts a model turn without a new human prompt.
// Require the runtime's origin + meta markers before accepting its envelope.
const isRealUserPrompt = row => isPlainUserPrompt(row) || !!qoderTaskNotification(row);

export const QODER_SCAN_BYTES = 4 * 1024 * 1024;
export const QODER_MAX_TURN_BYTES = 16 * 1024 * 1024;
export const QODER_CACHE_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MAX_TURNS_PER_CYCLE = 32;
const MAX_SOURCES_PER_CYCLE = 64;
const MAX_CONTEXT_FILES = 256;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_WARNING_KEYS = 1024;
const MISSING_WARNING_INTERVAL_MS = 5 * 60_000;
const MAX_MISSING_RETRY_MS = 60_000;
const MAX_TURN_RECORDS = 8192;
const MAX_TAIL_SCANS = 256;
const MAX_DEFERRED_SOURCES = 1024;
const LEGACY_LOCK_GRACE_MS = 1000;
const LEGACY_LOCK_AGE_MS = 60_000;
const TURN_CREDITS_SETTLE_MS = 10_000;
const MAX_TRAILING_CONTROL_BYTES = 64 * 1024;
// Allow three default polls when the opening tool state cannot be inspected.
const CN_TOOL_LOOKAHEAD_WAIT_MS = 30_000;
const NATIVE_SOURCE_KEY = Symbol.for('loongsuite.qoder.native-source');
const CN_IMAGE_ONLY = Symbol('cn-image-only');
const TERMINAL_CONTEXT_EVENTS = new Set(['Stop', 'StopFailure', 'SessionEnd', 'QueryEnd']);
const TERMINAL_CONTEXT_METADATA = new Set(['workspace-directories', 'runtime-config', 'active-leaf']);
const DEFERRED_CONTENT_ERRORS = new Set([
  'record-byte-limit', 'turn-byte-limit', 'turn-record-limit',
  'bootstrap-record-byte-limit', 'invalid-json-line',
]);
const fileVersion = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
const eventOf = row => row?.type === 'progress' ? row.data?.hookEvent ?? '' : '';
const isMessage = row => row.type === 'user' || row.type === 'assistant';
const imagePromptRow = (sessionId, requestSetId, at) => ({
  type: 'user', sessionId, requestSetId, timestamp: new Date(at).toISOString(), message: { role: 'user', content: [] },
});
const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestKey = id => digest(id).slice(0, 32);
const cnToolEnded = (contexts, id, start, size) => contexts.some(c => TERMINAL_CONTEXT_EVENTS.has(c.event)
  && c.observedSize > start && c.observedSize <= size && (!c.requestSetId || c.requestSetId === id));
const noticeVersion = (value, stat) => typeof value.observationId === 'string' && value.observationId.length <= 128
  ? `id:${value.observationId}` : `stat:${digest([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])}`;
const noticeName = name => /^\d+-(?:SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop|StopFailure|SessionEnd|QueryEnd|SubagentStart|SubagentStop)-[a-f0-9]{24}\.json$/.test(name);
const MAX_PRIORITY_SOURCES = 128;
const PRIORITY_SOURCES_PER_CYCLE = 8;

// A Hook watermark can sit past the row that closed the Turn because qodercli appends
// lifecycle rows after it. Only a tail of lifecycle rows keeps that observation owned
// by the Turn being closed — a real next prompt belongs to the next Turn.
function isControlTailRow(row) {
  return isControlUserRow(row) || TERMINAL_CONTEXT_EVENTS.has(eventOf(row))
    || TERMINAL_CONTEXT_METADATA.has(row.type);
}

function isTerminalControlTail(rows) {
  return rows.every(isControlTailRow);
}

function cnToolIds(row) {
  const blocks = row.message?.content;
  return Array.isArray(blocks) && blocks.every(b => b?.type === 'tool_use' && typeof b.id === 'string' && b.id)
    ? blocks.map(b => b.id) : [];
}

// CN IDE can split parallel calls across assistant rows without message IDs.
// Follow the opening response only: a stop_reason seals its assistant blocks,
// and the last outstanding result completes the tool cycle.
function cnOpeningTools(first, ids, tail, requestId) {
  const tools = [...ids];
  const outstanding = new Set(ids);
  let responseId = first.message.id;
  let last = first;
  for (const row of tail ?? []) {
    if (row.isSidechain || (row.sessionId && row.sessionId !== first.sessionId)
      || (row.requestSetId && row.requestSetId !== requestId)) return { tools };
    if (TERMINAL_CONTEXT_METADATA.has(row.type) || ['PreToolUse', 'PostToolUse'].includes(eventOf(row))) continue;
    if (row.type === 'user') {
      const results = row.message?.content;
      if (!Array.isArray(results) || !results.length) return { tools };
      for (const result of results) {
        if (result?.type !== 'tool_result' || !outstanding.delete(result.tool_use_id)) return { tools };
      }
      if (!outstanding.size) return { tools };
      continue;
    }
    if (last.message.stop_reason || row.type !== 'assistant' || row.sessionId !== first.sessionId
      || !isIdeTranscript(row, [row]) || !Number.isFinite(Date.parse(row.timestamp))
      || (responseId && row.message?.id && row.message.id !== responseId)) return { tools };
    const more = cnToolIds(row);
    if (!more.length) return { tools };
    for (const id of more) outstanding.add(id);
    tools.push(...more);
    responseId ??= row.message.id;
    last = row;
  }
  if (isTerminalStopReason(last.message.stop_reason)) return { tools };
  return { tools, waiting: tail === null ? 'unknown' : 'running' };
}

// qodercli writes `last-prompt` before the terminal Hook fires, so a seal sitting at the
// end of the file proves the request stopped but not how. A final answer already in the
// transcript is native proof the Turn reached its own end; without one (an interrupted
// Turn ends on a `<synthetic>` row instead) only a terminal observation can name the
// outcome. The terminal spellings come from the same set the Hook processor uses to commit
// a Turn, so a `stop_sequence`-only transcript is never relabelled as an unfinished one.
function hasNativeTerminalOutcome(rows) {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row?.type === 'assistant') return isTerminalStopReason(row?.message?.stop_reason);
  }
  return false;
}

// A Stop can arrive after another prompt. Never use the nearest file offset,
// session default, or the parent turn's choice to name a different request.
function applyStopModel(records, contexts, requestSetId) {
  if (!requestSetId) return;
  let selection;
  for (const context of contexts) {
    if (context.event !== 'Stop' || context.modelSelection?.request !== requestSetId || context.subagentId) continue;
    const key = context.modelSelection?.key;
    const label = qoderModelLabel(context.modelSelection?.label);
    if (!isQoderModelKey(key) || !label) continue;
    if (selection && (selection.key !== key || selection.label !== label)) return;
    selection = { key, label };
  }
  if (!selection) return;
  for (const record of records) {
    if (record['gen_ai.request.model'] === selection.key) record['gen_ai.request.model'] = selection.label;
    if (record['gen_ai.response.model'] === selection.key) record['gen_ai.response.model'] = selection.label;
  }
}

function hasCoveringStop(checkpoint, contexts, requestSetId) {
  const { nativeStopOffset, resumedAssistantOffset } = checkpoint;
  if (!checkpoint.hasUser || checkpoint.terminal || resumedAssistantOffset === null) return false;
  // Only a resumed response can supersede a native Stop from the previous attempt.
  if (nativeStopOffset && (resumedAssistantOffset === undefined || nativeStopOffset > resumedAssistantOffset)) return false;
  const start = resumedAssistantOffset ?? checkpoint.activeStart;
  return contexts.some(context => {
    if (context.event !== 'Stop' && context.event !== 'SubagentStop') return false;
    // A delayed terminal notice still names the request it ended. When both ids are known and
    // differ, the watermark lands inside a newer Turn but the evidence belongs to the older one, so
    // it can neither seal nor truncate it. A SubagentStop published without agent_id is stamped
    // with the parent's request id and lands in the parent source, so it is judged the same way.
    // Witnesses published without any request id keep the byte-range proof.
    if (context.requestSetId && requestSetId && context.requestSetId !== requestSetId) return false;
    return context.observedSize > start && context.observedSize <= checkpoint.offset;
  });
}

function nativeWorktree(row, sessionId) {
  const state = row.worktreeSession;
  if (row.sessionId !== sessionId || row.isSidechain || state?.sessionId !== sessionId ||
    state.lifecycle !== 'owner' || state.hookBased !== false ||
    !qoderWorkspaceRoots([state.originalCwd, state.worktreePath, state.worktreeCwd])) return null;
  const { originalCwd: original, worktreePath: root } = state;
  return original !== root && state.worktreeCwd === root ? { original, root } : null;
}

const sameWorktree = (a, b) => !!a && !!b && a.original === b.original && a.root === b.root;

async function openRegular(file) {
  // A file can become a FIFO between the path stat and open. O_NONBLOCK makes
  // that open return so fstat can reject it instead of stranding the Input.
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error('not-regular-file');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function jsonSnapshot(file, limit = MAX_WAKEUP_BYTES) {
  const handle = await openRegular(file);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Qoder metadata exceeds limit');
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error('Qoder metadata grew past limit');
    return { value: JSON.parse(buffer.toString('utf8', 0, bytesRead)), stat };
  } finally { await handle.close(); }
}

async function smallJson(file, limit = MAX_WAKEUP_BYTES) {
  return (await jsonSnapshot(file, limit)).value;
}

async function names(directory, limit) {
  let handle;
  const entries = [];
  try {
    handle = await fs.opendir(directory);
    for await (const entry of handle) {
      if (entry.name.startsWith('.')) continue;
      entries.push(entry);
      if (entries.length >= limit) break;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return entries;
}

function validSource(value, agentId, key) {
  return value?.schema === 1 && value.key === key && value.agentId === agentId
    && typeof value.sessionId === 'string' && value.sessionId.length <= 512
    && typeof value.transcriptPath === 'string' && path.isAbsolute(value.transcriptPath)
    && Number.isSafeInteger(value.observedSize) && value.observedSize >= 0
    && qoderSourceKey(value.sessionId, value.transcriptPath) === key;
}

/**
 * Collector-owned tailer. State stores offsets and semantic boundaries, never
 * conversation bodies. collect() stages a new state; the Input commits it only
 * after canonicalization/token enrichment succeeds and uses its normal save.
 */
export class QoderTranscriptCollector {
  constructor({ dataDir, agentId, scanBytes = QODER_SCAN_BYTES,
    maxTurnBytes = QODER_MAX_TURN_BYTES, cacheBytes = QODER_CACHE_BYTES,
    stableMs = 250, settleMs = 5000, now = Date.now, warn = () => {}, runtime = () => null,
    resolveInitialPrompt, resolveTraceContext, resolveTurnCredits, workspacePolicy, appNoticesFor, hasUnreadAppTurns,
    readIdeToolOwners, resolveCnImagePrompt } = {}) {
    this.dataDir = dataDir;
    this.agentId = agentId;
    this.root = qoderWakeupRoot(dataDir, agentId);
    this.scanBytes = Math.max(CHUNK_BYTES, Math.min(QODER_SCAN_BYTES, scanBytes));
    this.maxTurnBytes = Math.max(CHUNK_BYTES, Math.min(QODER_MAX_TURN_BYTES, maxTurnBytes));
    this.cacheLimit = Math.max(this.maxTurnBytes, Math.min(QODER_CACHE_BYTES, cacheBytes));
    this.stableMs = Math.max(0, stableMs);
    this.settleMs = Math.max(0, Math.min(5000, settleMs));
    this.now = now;
    this.warn = warn;
    this.runtime = runtime;
    this.resolveInitialPrompt = resolveInitialPrompt;
    this.readIdeToolOwners = readIdeToolOwners;
    this.resolveCnImagePrompt = agentId === 'qoder-cn' ? resolveCnImagePrompt : undefined;
    this.appNoticesFor = appNoticesFor;
    this.hasUnreadAppTurns = hasUnreadAppTurns;
    this.resolveTraceContext = resolveTraceContext;
    this.resolveTurnCredits = resolveTurnCredits;
    this.workspacePolicy = workspacePolicy;
    this.cache = new Map();
    this.cacheSize = 0;
    this.warned = new Map();
    this.missingWarnings = 0;
    this.lastMissingWarning = -Infinity;
    this.metadata = new Map();
    this.metadataBytes = 0;
    // Physical tail progress is disposable: semantic checkpoints still end at
    // complete records. Keep only a small append witness, never partial bodies.
    this.tailScans = new Map();
    this.deferredSources = new Map();
    this.legacyOwners = new Map();
    this.legacyPending = new Set();
    this.legacyInspections = new Map();
    this.legacyInspectionSequence = 0;
    this.promptInspections = new Map();
    this.promptInspectionSequence = 0;
    this.discovery = null;
    this.pendingSources = [];
    this.prioritySources = new Map();
    this.parentAttempts = new Map();
    this.parentOwners = new Map();
    this.parentProbes = new Map();
    this.discoveryStartedAt = null;
    this.completedDiscoveryStartedAt = null;
    this.discoveryComplete = false;
    this.subagentParentFallbacks = 0;
    this.cleanupRotation = 0;
    this.cleanupKeys = new WeakMap();
    this.stopped = false;
    this.inFlight = null;
  }

  start() { this.stopped = false; }
  get repositoryPolicy() {
    const policy = this.workspacePolicy?.();
    return policy?.repositoryEnabled ? policy : undefined;
  }
  stop() {
    this.stopped = true;
    this.cache.clear(); this.cacheSize = 0;
    this.metadata.clear(); this.metadataBytes = 0;
    this.tailScans.clear(); this.deferredSources.clear();
    this.legacyOwners.clear();
    this.legacyPending.clear(); this.legacyInspections.clear();
    this.promptInspections.clear();
    const directory = this.discovery;
    this.discovery = null;
    this.pendingSources = [];
    this.prioritySources.clear();
    this.parentAttempts.clear();
    this.parentOwners.clear(); this.parentProbes.clear();
    this.parentRequests?.clear();
    this.discoveryStartedAt = null; this.completedDiscoveryStartedAt = null; this.discoveryComplete = false;
    if (directory) void directory.close().catch(() => {});
  }

  report(key, reason, fields = {}) {
    if (reason === 'ENOENT') {
      // Thousands of stale descriptors can surface in a single inventory.
      // Keep one sample and count actual failures since the last warning.
      this.missingWarnings++;
      if (this.now() - this.lastMissingWarning < MISSING_WARNING_INTERVAL_MS) return;
      this.lastMissingWarning = this.now();
      this.warn('Qoder transcript collection deferred', { source: key, reason, occurrences: this.missingWarnings });
      this.missingWarnings = 0;
      return;
    }
    const id = key + ':' + reason;
    if (this.now() - (this.warned.get(id) ?? -Infinity) < 60_000) return;
    if (this.warned.size >= MAX_WARNING_KEYS) this.warned.delete(this.warned.keys().next().value);
    this.warned.set(id, this.now());
    this.warn(reason === 'subagent-parent-unavailable-independent'
      ? 'Qoder subagent parent unresolved; exporting independent work' : 'Qoder transcript collection deferred',
    { source: key, reason, ...fields });
  }

  parentKey(source, callId, parentAgentId) {
    const owners = this.parentOwners.get(JSON.stringify([source.sessionId, callId]));
    const matches = owners && [...owners.values()].filter(owner => !parentAgentId || owner.agentId === parentAgentId);
    if (matches?.length === 1) return matches[0].key;
    if (parentAgentId && parentAgentId !== source.sessionId) {
      if (!/^[a-zA-Z0-9_-]{1,512}$/.test(parentAgentId) || parentAgentId === source.subagentId
        || path.basename(source.transcriptPath) !== `agent-${source.subagentId}.jsonl`) return;
      try { return qoderSourceKey(source.sessionId, canonicalSourcePath(path.join(path.dirname(source.transcriptPath), `agent-${parentAgentId}.jsonl`))); }
      catch { return; }
    }
    return source.subagentId && typeof source.parentTranscriptPath === 'string'
      && path.isAbsolute(source.parentTranscriptPath) && source.parentTranscriptPath !== source.transcriptPath
      ? qoderSourceKey(source.sessionId, source.parentTranscriptPath) : undefined;
  }

  prioritizeParent(source, callId, parentAgentId) {
    const parent = this.parentKey(source, callId, parentAgentId);
    if (!parent) return;
    for (const key of [parent, source.key]) {
      if (this.prioritySources.has(key)) continue;
      if (this.prioritySources.size >= MAX_PRIORITY_SOURCES) {
        this.report(source.key, 'subagent-priority-capacity');
        continue; // Preserve FIFO progress; later natural visits can retry.
      }
      this.prioritySources.set(key, { name: key });
    }
  }

  parentAttempted(source, checkpoint, callId, parentAgentId) {
    const owners = this.parentOwners.get(JSON.stringify([source.sessionId, callId]));
    // A root Hook path does not identify the immediate caller of a nested task.
    if (parentAgentId || owners?.size === 1) {
      const key = this.parentKey(source, callId, parentAgentId);
      if (key) return this.parentAttempts.has(key);
    }
    return this.completedDiscoveryStartedAt !== null
      && this.completedDiscoveryStartedAt >= checkpoint.parentPendingSince
      && ![...this.parentProbes.values()].some(probe => probe.sessionId === source.sessionId && !probe.complete);
  }

  markParentAttempt(key) {
    if (this.parentAttempts.size >= MAX_PRIORITY_SOURCES) this.parentAttempts.delete(this.parentAttempts.keys().next().value);
    this.parentAttempts.set(key, this.now());
  }

  async probeParentOwners(source, stat) {
    if (![...this.parentRequests].some(([key, request]) => key !== source.key
      && request.sessionId === source.sessionId && !this.links.find(request.sessionId, request.callId, request.parentAgentId))) return;
    let probe = this.parentProbes.get(source.key);
    if (!probe || probe.inode !== stat.ino || stat.size < probe.offset
      || (probe.size === stat.size && probe.version !== fileVersion(stat))) {
      if (!probe && this.parentProbes.size >= MAX_PRIORITY_SOURCES) {
        const finished = [...this.parentProbes].find(([, value]) => value.complete);
        if (!finished) { this.report(source.key, 'subagent-parent-probe-capacity'); return; }
        this.parentProbes.delete(finished[0]);
      }
      probe = { sessionId: source.sessionId, inode: stat.ino, offset: 0 };
      for (const [id, owners] of this.parentOwners) {
        owners.delete(source.key);
        if (!owners.size) this.parentOwners.delete(id);
      }
      this.parentProbes.set(source.key, probe);
    }
    if (probe.complete && probe.version === fileVersion(stat)) return;
    probe.complete = false; // Appended bytes also invalidate an older complete proof.
    // Unvisited candidates remain unknown when this cycle's probe budget is
    // spent. Otherwise a completed directory pass could authorize fallback.
    if (this.parentProbeBudget <= 0) {
      if (!this.prioritySources.has(source.key) && this.prioritySources.size < MAX_PRIORITY_SOURCES) {
        this.prioritySources.set(source.key, { name: source.key });
      }
      return;
    }
    this.parentProbeBudget--;
    const budget = this.remainingBytes;
    const limit = Math.min(budget, CHUNK_BYTES);
    this.remainingBytes = limit;
    try {
      for await (const line of this.lines(source.transcriptPath, probe.offset, stat.size, { checkpoint: probe, allowFinal: true })) {
        for (const block of this.links.calls(source, line.row)) {
          const id = JSON.stringify([source.sessionId, block.id]);
          if (!this.parentOwners.has(id) && this.parentOwners.size >= 4096) this.parentOwners.delete(this.parentOwners.keys().next().value);
          const owners = this.parentOwners.get(id) ?? new Map();
          // Two different sources are enough to retain an ambiguous hint.
          if (owners.size < 2) owners.set(source.key, { key: source.key, agentId: source.subagentId ?? source.sessionId });
          this.parentOwners.set(id, owners);
        }
        probe.offset = line.end;
      }
      probe.complete = probe.offset >= stat.size;
      probe.size = stat.size; probe.version = fileVersion(stat);
      if (!probe.complete && !this.prioritySources.has(source.key) && this.prioritySources.size < MAX_PRIORITY_SOURCES) {
        this.prioritySources.set(source.key, { name: source.key });
      }
    } finally { this.remainingBytes = budget - (limit - this.remainingBytes); }
  }

  finishDiscovery() {
    if (this.discoveryComplete && !this.pendingSources.length) {
      this.completedDiscoveryStartedAt = this.discoveryStartedAt;
      this.discoveryStartedAt = null; this.discoveryComplete = false;
    }
  }

  collect(state = {}) {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.collectOnce(state).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  async sources() {
    // Keep a directory cursor across cycles. Historical sessions do not impose
    // a lifetime admission limit or an unbounded readdir/all-source stat walk.
    if (this.pendingSources.length) return this.pendingSources;
    try {
      if (!this.discovery) this.discovery = await fs.opendir(this.root);
      this.discoveryStartedAt ??= this.now();
      for (let count = 0; count < MAX_SOURCES_PER_CYCLE; count++) {
        const entry = await this.discovery.read();
        if (!entry) {
          await this.discovery.close(); this.discovery = null; this.discoveryComplete = true; break;
        }
        if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) this.pendingSources.push(entry);
      }
    } catch (error) {
      this.discovery = null;
      this.discoveryStartedAt = null; this.discoveryComplete = false;
      if (error.code !== 'ENOENT' && !this.stopped) throw error;
    }
    return this.pendingSources;
  }

  async metadataFor(directory) {
    const stamp = await fs.stat(path.join(directory, 'events'));
    const previous = this.metadata.get(directory);
    if (previous?.mtime === stamp.mtimeMs && previous?.ctime === stamp.ctimeMs) return previous;
    const source = previous?.source ?? await smallJson(path.join(directory, 'source.json'));
    const contexts = await this.contexts(directory, source);
    const value = { source, contexts, mtime: stamp.mtimeMs, ctime: stamp.ctimeMs,
      bytes: Buffer.byteLength(JSON.stringify([source, contexts])) };
    if (previous) { this.metadataBytes -= previous.bytes; this.metadata.delete(directory); }
    while (this.metadata.size && this.metadataBytes + value.bytes > MAX_METADATA_BYTES) {
      const key = this.metadata.keys().next().value;
      this.metadataBytes -= this.metadata.get(key).bytes;
      this.metadata.delete(key);
    }
    if (value.bytes <= MAX_METADATA_BYTES) {
      this.metadata.set(directory, value); this.metadataBytes += value.bytes;
    }
    return value;
  }

  async collectOnce(state) {
    const repositoryScoped = !!this.repositoryPolicy;
    // Checkpoints belong to the last accepted batch. Clone the directory
    // once on the first actual change, never on an idle discovery page.
    let next = state;
    const stage = (key, checkpoint) => {
      if (next === state) next = { ...state };
      next[key] = checkpoint;
    };
    this.links = new QoderSubagentLinks(state[QODER_DELEGATIONS_KEY], this.now(), (key, reason) => this.report(key, reason));
    const records = [];
    // Invoke and delegation events are assembled outside the shared parser, so
    // the content policy has to reach the collector's own output as well.
    const policyConfig = loadHookRuntimeConfig(this.dataDir);
    // One snapshot per cycle: build()/prepareWork() reuse it instead of re-reading.
    this.runtimeConfig = policyConfig;
    this.metrics = { bytesRead: 0, recordsParsed: 0, sourceFilesOpened: 0, peakCachedBytes: this.cacheSize };
    this.remainingBytes = this.scanBytes;
    this.parentProbeBudget = 1;
    // Seed only the bounded scheduler queues; ordinary discovery adds pending
    // requests as it visits them. Do not walk/copy all historical checkpoints.
    this.parentRequests = new Map([...new Set([...this.prioritySources.keys(), ...this.pendingSources.map(entry => entry.name)])]
      .filter(key => state[key]?.parentPendingCall && state[key].parentPendingSessionId)
      .map(key => [key, { sessionId: state[key].parentPendingSessionId, callId: state[key].parentPendingCall, parentAgentId: state[key].parentPendingAgent }]));
    this.ownerInspectionBudget = 1;
    this.promptInspectionBudget = 1;
    if (this.stopped) return { records, state, metrics: this.metrics, changed: false };
    try {
      const capacity = await smallJson(path.join(this.root, '..', 'capacity.json'));
      if (capacity.observedAt > this.now() - 60_000) this.report('wakeup', capacity.reason);
    } catch {}
    let entries = await this.sources();
    const priority = [...this.prioritySources.values()].slice(0, PRIORITY_SOURCES_PER_CYCLE);
    const priorityKeys = new Set(priority.map(entry => entry.name));
    for (const key of priorityKeys) this.prioritySources.delete(key);
    if (priority.length) entries = [...priority, ...entries.filter(entry => !priorityKeys.has(entry.name))];
    if (!entries.length) { this.finishDiscovery(); return { records, state, metrics: this.metrics, changed: false }; }
    // One unavailable owner must not consume every cycle's shared DB budget.
    // Choose fairly from this bounded discovery batch, even if that source's
    // native file or legacy writer prevents its lookup from running today.
    this.promptChosenKey = entries.filter(entry => next[entry.name]?.initialOwnership)
      .reduce((chosen, entry) => !chosen || (this.promptInspections.get(entry.name) ?? 0)
        < (this.promptInspections.get(chosen) ?? 0) ? entry.name : chosen, null);
    if (this.promptChosenKey) this.rememberPromptInspection(this.promptChosenKey);
    this.legacyChosenKey = entries.filter(entry => this.legacyPending.has(entry.name))
      .reduce((chosen, entry) => !chosen || (this.legacyInspections.get(entry.name) ?? 0)
        < (this.legacyInspections.get(chosen) ?? 0) ? entry.name : chosen, null);
    if (this.legacyChosenKey) this.rememberLegacyInspection(this.legacyChosenKey);
    let visited = 0;
    for (const entry of entries) {
      if (this.stopped || this.remainingBytes <= 0 || records.length >= 4096) break;
      visited++;
      const key = entry.name;
      if (priorityKeys.has(key)) {
        this.parentAttempts.delete(key);
      }
      const directory = path.join(this.root, key);
      let metadata;
      try { metadata = await this.metadataFor(directory); }
      catch (error) { if (priorityKeys.has(key)) this.markParentAttempt(key); this.report(key, error.code ?? error.message); continue; }
      let { source, contexts: observedContexts } = metadata;
      if (!validSource(source, this.agentId, key)) { this.report(key, 'invalid-source'); continue; }
      if (repositoryScoped && source.subagentId) continue;
      const old = next[key];
      if (!repositoryScoped && !source.subagentId) {
        const notices = this.appNoticesFor?.(key, source.sessionId, old?.awaitingApp);
        if (notices === null) continue; // Failed poll with a known wait, including pre-cursor retries.
        // These observations are scoped to this poll and carry no disk receipt.
        // Apply the same inode check below without mutating the metadata cache.
        if (notices?.length) observedContexts = observedContexts.concat(notices);
      }
      // A changed events directory replaces the cached metadata, including
      // this short-lived delay. App notices and parent lookups bypass it too.
      if (metadata.retryAt > this.now() && observedContexts === metadata.contexts
        && !priorityKeys.has(key) && !old?.parentPendingCall && !old?.awaitingApp) continue;
      const previousLinks = this.links.state;
      let checkpoint = old ? clone(old) : null;
      let beforeScan;
      let version;
      try {
        const stat = await fs.stat(source.transcriptPath);
        metadata.missingDelay = undefined;
        metadata.retryAt = undefined;
        if (!stat.isFile()) continue;
        version = fileVersion(stat);
        if (!repositoryScoped && old?.parentPendingCall) this.parentRequests.set(key, { sessionId: source.sessionId, callId: old.parentPendingCall, parentAgentId: old.parentPendingAgent });
        if (!repositoryScoped) await this.probeParentOwners(source, stat);
        if (!repositoryScoped && old?.parentPendingCall && old.parentPendingVersion === version
          && !this.links.find(source.sessionId, old.parentPendingCall, old.parentPendingAgent)) {
          this.prioritizeParent(source, old.parentPendingCall, old.parentPendingAgent);
          if (this.now() - old.parentPendingSince < 60_000 || !this.parentAttempted(source, old, old.parentPendingCall, old.parentPendingAgent)) continue;
        }
        const deferred = this.deferredSources.get(key);
        if (deferred?.version === version) {
          this.report(key, deferred.reason);
          continue;
        }
        this.deferredSources.delete(key);
        if (await this.legacyWorkerAlive(source.transcriptPath, key)) continue;
        if (source.suppliedPath && source.suppliedPath !== source.transcriptPath && await this.legacyWorkerAlive(source.suppliedPath, key)) continue;
        // A crashed Turn's only witness is StopFailure; requiring Stop here would
        // leave that source unobserved and its records undrainable.
        const contexts = observedContexts.filter(context => repositoryScoped
          ? context.repositoryScoped === true && (context.event === 'Stop' || context.event === 'StopFailure')
            && context.inode === stat.ino
          : context.inode === undefined || context.inode === stat.ino);
        if (!contexts.length) continue; // Replacement has not been observed by a Hook yet.
        const rewritten = checkpoint?.fingerprint && (checkpoint.fileMtime !== stat.mtimeMs || checkpoint.fileCtime !== stat.ctimeMs)
          && !await this.matchesFingerprint(source.transcriptPath, checkpoint);
        // Check only active, top-level sources. An unrelated CLI session must
        // not wait for the desktop database to finish paging.
        const moreAppTurns = !repositoryScoped && !source.subagentId
          && (!checkpoint || checkpoint.awaitingApp || checkpoint.appBootstrap || checkpoint.backfill
            || checkpoint.offset !== stat.size || rewritten || checkpoint.inode !== stat.ino)
          && await this.hasUnreadAppTurns?.(source.sessionId);
        if (!checkpoint || !!checkpoint.repositoryScoped !== repositoryScoped ||
          checkpoint.inode !== stat.ino || stat.size < checkpoint.offset || rewritten) {
          checkpoint = await this.initialize(source, contexts, stat, !old, moreAppTurns);
          if (old?.parentPendingSince) checkpoint.parentPendingSince = old.parentPendingSince;
          if (old) checkpoint.recoveryReason = 'truncated';
          this.dropCache(key);
          this.tailScans.delete(source.transcriptPath);
        }
        if (checkpoint.unresolvedPrompt && !checkpoint.unresolvedPrompt.reason && !checkpoint.initialOwnership
          && !checkpoint.backfill && checkpoint.committedOffset === 0 && checkpoint.activeStart === null
          && contexts.some(context => context.event === 'UserPromptSubmit' && context.requestSetId)) {
          checkpoint.bootstrapEnd = checkpoint.unresolvedPrompt.through;
        }
        if (moreAppTurns) checkpoint.awaitingApp = true;
        else delete checkpoint.awaitingApp;
        beforeScan = clone(checkpoint);
        const runtime = this.runtime();
        const consumed = runtime?.observeCommittedBatch && { bytes: 0, records: 0, parseSuccessRecords: 0, parseFailedRecords: 0, maxRecordBytes: 0 };
        // A late App row may arrive after an entire native batch was saved.
        // Reuse completion evidence only for this exact file snapshot.
        this.completedAppRequests = new Set(checkpoint.recentRequests?.version === version
          ? checkpoint.recentRequests.ids : []);
        const batch = await this.scanSource(source, contexts, checkpoint, stat, consumed, moreAppTurns);
        if (this.stopped) break;
        if (checkpoint.offset !== old?.offset || rewritten || !checkpoint.fingerprint) {
          checkpoint.fingerprint = await this.fingerprint(source.transcriptPath, checkpoint.offset);
        }
        const after = await fs.stat(source.transcriptPath);
        if (after.ino !== stat.ino || after.size < checkpoint.offset
          || (after.size === stat.size && after.mtimeMs !== stat.mtimeMs)) throw new Error('source-changed-during-read');
        checkpoint.fileMtime = stat.mtimeMs;
        checkpoint.fileCtime = stat.ctimeMs;
        // A durable cursor alone is not an ACK for notices published later at
        // that same watermark (or after an in-place rewrite). Persist the exact
        // versions observed while a completed range was accepted instead.
        const advanced = checkpoint.committedOffset !== old?.committedOffset
          || checkpoint.inode !== old?.inode || rewritten
          || ((old?.initialOwnership || old?.backfill) && !checkpoint.initialOwnership && !checkpoint.backfill);
        const saved = new Set((checkpoint.receipts ?? []).map(receipt => `${receipt.name}:${receipt.version}`));
        checkpoint.receipts = contexts.filter(context => {
          if (!context.receipt) return false;
          if (saved.has(`${context.receipt.name}:${context.receipt.version}`)) return true;
          if (context.appDatabase && context.requestSetId && this.completedAppRequests.has(requestKey(context.requestSetId))) return true;
          if (!advanced || (checkpoint.unresolvedPrompt && context.observedSize <= checkpoint.unresolvedPrompt.through)) return false;
          return ['UserPromptSubmit', 'SessionStart'].includes(context.event)
            ? context.observedSize < checkpoint.committedOffset
            : context.observedSize <= checkpoint.committedOffset;
        }).map(context => context.receipt);
        // Once a receipt exists, its name and version are the durable proof.
        for (const context of contexts) {
          if (context.appDatabase && context.receipt && context.requestSetId) this.completedAppRequests.delete(requestKey(context.requestSetId));
        }
        if (this.completedAppRequests.size) checkpoint.recentRequests = {
          version, ids: [...this.completedAppRequests].slice(-MAX_WAKEUPS_PER_SOURCE),
        };
        else delete checkpoint.recentRequests;
        for (const record of batch) {
          // A record the sanitizer cannot render carries nothing to export; an empty object
          // would still travel the pipeline and land as a contentless event.
          const cleaned = sanitizeObject(applyHookContentPolicy(record, policyConfig));
          if (!cleaned) continue;
          // The sanitizer drops empty arrays. Keep a valid user message even
          // if the image is unavailable, without restoring opted-out content.
          if (record[CN_IMAGE_ONLY]) {
            const user = cleaned['gen_ai.input.messages_delta']?.[0];
            if (user?.role === 'user') user.parts ??= [];
          }
          // The IDE adapter reads provenance from a non-enumerable symbol, which
          // rebuilding the record for the content policy would otherwise drop.
          const marker = Object.getOwnPropertyDescriptor(record, NATIVE_SOURCE_KEY);
          if (marker) Object.defineProperty(cleaned, NATIVE_SOURCE_KEY, marker);
          records.push(cleaned);
        }
        if (priorityKeys.has(key) && checkpoint.offset >= stat.size) this.markParentAttempt(key);
        if (consumed) runtime.observeCommittedBatch(consumed);
        if (next !== state || previousLinks !== this.links.state || JSON.stringify(old) !== JSON.stringify(checkpoint)) {
          stage(key, checkpoint);
          if (this.links.size || state[QODER_DELEGATIONS_KEY]) next[QODER_DELEGATIONS_KEY] = this.links.state;
        }
      } catch (error) {
        this.links = new QoderSubagentLinks(previousLinks, this.now(), (key, reason) => this.report(key, reason));
        if (error.message === 'subagent-parent-pending') {
          this.parentRequests.set(key, { sessionId: source.sessionId, callId: error.callId, parentAgentId: error.parentAgentId });
          this.prioritizeParent(source, error.callId, error.parentAgentId);
        } else if (priorityKeys.has(key)) this.markParentAttempt(key);
        if (error.message === 'subagent-parent-pending' && beforeScan) {
          stage(key, { ...beforeScan, parentPendingSince: beforeScan.parentPendingSince ?? this.now(),
            parentPendingSessionId: source.sessionId, parentPendingCall: error.callId, parentPendingAgent: error.parentAgentId, parentPendingVersion: version });
        }
        this.dropCache(key);
        // Back off only the initial stat, never a failed read midway through
        // a turn. The first miss still gets a normal retry on the next poll.
        if (!version && error.code === 'ENOENT') {
          if (metadata.missingDelay) metadata.retryAt = this.now() + metadata.missingDelay;
          metadata.missingDelay = Math.min(MAX_MISSING_RETRY_MS, (metadata.missingDelay ?? 10_000) * 2);
        }
        if (version && DEFERRED_CONTENT_ERRORS.has(error.message)) {
          if (this.deferredSources.size >= MAX_DEFERRED_SOURCES) this.deferredSources.delete(this.deferredSources.keys().next().value);
          this.deferredSources.set(key, { version, reason: error.message });
        }
        this.report(key, error.code ?? error.message);
        // Retain the prior checkpoint and published observations on any I/O,
        // parse, capacity or cancellation failure. Other sources still run.
      }
    }
    this.pendingSources = entries.slice(visited);
    this.finishDiscovery();
    return { records, state: next, metrics: this.metrics, changed: next !== state };
  }

  /** Called on the next serialized Input cycle, after its prior save settled. */
  async acknowledge(state = {}) {
    if (this.stopped) return;
    // A committed snapshot is immutable. A replacement gets its own index,
    // while the old one can be collected as soon as the store releases it.
    let keys = this.cleanupKeys.get(state);
    if (!keys) {
      keys = Object.keys(state);
      this.cleanupKeys.set(state, keys);
    }
    if (!keys.length) return;
    const start = this.cleanupRotation % keys.length;
    const count = Math.min(keys.length, MAX_SOURCES_PER_CYCLE);
    this.cleanupRotation = (start + count) % keys.length;
    for (let i = 0; i < count; i++) {
      const key = keys[(start + i) % keys.length];
      const checkpoint = state[key];
      if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(checkpoint?.receipts)) continue;
      for (const receipt of checkpoint.receipts.slice(0, MAX_CONTEXT_FILES)) {
        if (!receipt || !noticeName(receipt.name) || typeof receipt.version !== 'string') continue;
        const directory = path.join(this.root, key, 'events');
        try {
          const file = path.join(directory, receipt.name);
          const { value: event, stat } = await jsonSnapshot(file);
          if (noticeVersion(event, stat) === receipt.version) {
            withQoderWakeupLock(path.dirname(directory), () => {
              // A same-watermark publication can replace the path after our
              // async read. Reclaim only the exact metadata generation read.
              const current = statSync(file);
              if (current.ino === stat.ino && current.size === stat.size
                && current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs) unlinkSync(file);
            }, 0);
          }
        } catch { /* Never turn a cleanup/read failure into an input ACK. */ }
      }
    }
  }

  rememberLegacyInspection(key) {
    this.legacyInspections.delete(key);
    if (this.legacyInspections.size >= MAX_TAIL_SCANS) this.legacyInspections.delete(this.legacyInspections.keys().next().value);
    this.legacyInspections.set(key, ++this.legacyInspectionSequence);
  }

  async legacyWorkerAlive(transcriptPath, sourceKey = transcriptPath) {
    const lock = path.join(this.dataDir, 'hooks/.retry-locks', crypto.createHash('sha1').update(transcriptPath).digest('hex') + '.lock');
    let value, stat;
    try { ({ value, stat } = await jsonSnapshot(lock)); }
    catch (error) {
      if (error.code === 'ENOENT') { this.legacyPending.delete(sourceKey); return false; }
      try { stat = await fs.stat(lock); } catch { this.legacyPending.delete(sourceKey); return false; }
      // The old writer creates an empty file before writing its JSON. Give
      // that publication a bounded grace, without deleting another writer's
      // lock or treating a crash/corrupt file as a permanently live worker.
      this.legacyPending.delete(sourceKey);
      return this.now() - stat.mtimeMs < LEGACY_LOCK_GRACE_MS;
    }
    if (!Number.isInteger(value?.pid) || value.pid <= 0 || !Number.isFinite(value.startedAt)) {
      this.legacyPending.delete(sourceKey);
      return this.now() - stat.mtimeMs < LEGACY_LOCK_GRACE_MS;
    }
    let permissionDenied = false;
    try { process.kill(value.pid, 0); }
    catch (error) {
      if (error.code !== 'EPERM') { this.legacyPending.delete(sourceKey); return false; }
      permissionDenied = true;
    }
    if (this.now() - value.startedAt <= LEGACY_LOCK_AGE_MS) {
      this.legacyPending.delete(sourceKey);
      if (permissionDenied) this.report(lock, 'legacy-owner-permission-denied');
      return true;
    }
    const version = fileVersion(stat);
    const known = this.legacyOwners.get(lock);
    if (known?.version === version && (!known.alive || this.now() - known.checkedAt < 5000)) {
      this.legacyPending.delete(sourceKey);
      return known.alive;
    }
    if (!this.legacyPending.has(sourceKey) && this.legacyPending.size >= MAX_TAIL_SCANS) this.legacyPending.delete(this.legacyPending.values().next().value);
    this.legacyPending.add(sourceKey);
    if (this.stopped || this.ownerInspectionBudget === 0 || (this.legacyChosenKey && this.legacyChosenKey !== sourceKey)) return true;
    this.ownerInspectionBudget = 0;
    this.legacyPending.delete(sourceKey);
    this.rememberLegacyInspection(sourceKey);
    // PID existence alone is not ownership: a recycled PID starts after this
    // lock's acquisition. Read only the process birth time, never argv/auth.
    const command = process.platform === 'win32' ? 'powershell.exe' : 'ps';
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${value.pid}).StartTime.ToUniversalTime().ToString('o')`]
      : ['-p', String(value.pid), '-o', 'lstart='];
    const born = await new Promise(resolve => execFile(command, args, {
      encoding: 'utf8', timeout: 1500, maxBuffer: 1024, windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' },
    }, (error, stdout) => resolve(error ? NaN : Date.parse(stdout.trim()))));
    if (this.stopped) return true;
    const alive = !Number.isFinite(born) || born <= value.startedAt + 1000;
    if (this.legacyOwners.size >= MAX_TAIL_SCANS) this.legacyOwners.delete(this.legacyOwners.keys().next().value);
    this.legacyOwners.set(lock, { version, alive, checkedAt: this.now() });
    this.report(crypto.createHash('sha1').update(transcriptPath).digest('hex'), !alive ? 'legacy-lock-pid-reused'
      : Number.isFinite(born) ? 'legacy-worker-still-active' : 'legacy-owner-unverified');
    return alive;
  }

  async contexts(directory, source) {
    const result = [source];
    for (const entry of await names(path.join(directory, 'events'), MAX_CONTEXT_FILES)) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const { value: context, stat } = await jsonSnapshot(path.join(directory, 'events', entry.name));
      if (!validSource(context, this.agentId, source.key)) throw new Error('invalid-context');
      context.receipt = { name: entry.name, version: noticeVersion(context, stat) };
      result.push(context);
    }
    return result.sort((a, b) => a.observedSize - b.observedSize || a.observedAt - b.observedAt);
  }

  async initialize(source, contexts, stat, migrate, moreAppTurns) {
    const checkpoint = { inode: stat.ino, offset: 0, committedOffset: 0, activeStart: null, hasUser: false,
      recoveryReason: 'missing-cursor',
      terminal: false, stableSize: null, stableMtime: null, stableAt: null,
      anchorSize: Math.min(stat.size, ...contexts.map(context => context.observedSize)), bootstrapEnd: null };
    if (this.repositoryPolicy) {
      // Track native workspace metadata from the beginning, but only matched
      // Stop observations from this mode can admit a turn. Legacy cursor/CWD
      // fallback must not attribute an unrelated or previously unknown turn.
      checkpoint.repositoryScoped = true;
      return checkpoint;
    }
    const hooks = contexts.filter(context => !context.appDatabase);
    const firstObservation = hooks[0];
    if (firstObservation) {
      checkpoint.anchorSize = Math.min(stat.size, firstObservation.observedSize);
      checkpoint.skipToPrompt = firstObservation.event === 'UserPromptSubmit' || firstObservation.event === 'SessionStart';
    }
    if (migrate) {
      const sessionHash = crypto.createHash('sha256').update(source.sessionId).digest('hex');
      const legacyFiles = [
        path.join(this.dataDir, 'state/hooks', `${this.agentId}-line-records`, `${sessionHash}.json`),
        path.join(this.dataDir, 'state/hooks', `${this.agentId}-line-records.json`),
        path.join(this.dataDir, 'hooks', `.line_records.${this.agentId}.json`),
      ];
      for (const file of legacyFiles) {
        try {
          const value = await smallJson(file, 1024 * 1024);
          const record = value.transcript_path ? value : value[source.transcriptPath] ?? value[source.suppliedPath];
          if (record?.session_id === source.sessionId && (!record.transcript_path
            || record.transcript_path === source.transcriptPath || record.transcript_path === source.suppliedPath)
            && Number.isSafeInteger(record.last_line_count) && record.last_line_count >= 0) {
            checkpoint.migration = { target: record.last_line_count, seen: 0 };
            checkpoint.recoveryReason = 'incremental';
            return checkpoint;
          }
        } catch {}
      }
    }
    const legacyTrigger = hooks.filter(context => Number.isSafeInteger(context.legacyTriggerLine))
      .sort((a, b) => a.legacyTriggerLine - b.legacyTriggerLine)[0];
    if (legacyTrigger) {
      checkpoint.findAnchorLine = { target: legacyTrigger.legacyTriggerLine, seen: 0 };
    } else if (moreAppTurns || contexts.some(context => context.appDatabase)) {
      checkpoint.appBootstrap = {};
    } else {
      checkpoint.bootstrapEnd = checkpoint.anchorSize;
    }
    return checkpoint;
  }

  async open(file) {
    this.metrics.sourceFilesOpened++;
    return openRegular(file);
  }

  async fingerprint(file, offset) {
    const handle = await this.open(file);
    try {
      const head = Buffer.alloc(Math.min(128, offset));
      const tail = Buffer.alloc(Math.min(128, offset));
      await this.read(handle, head, 0);
      await this.read(handle, tail, Math.max(0, offset - tail.length));
      return digest([head.toString('base64'), tail.toString('base64')]);
    } finally { await handle.close(); }
  }

  async matchesFingerprint(file, checkpoint) {
    return checkpoint.fingerprint === await this.fingerprint(file, checkpoint.offset);
  }

  async read(handle, buffer, position, length = buffer.length) {
    if (this.stopped) throw new Error('stopped');
    const runtime = this.runtime();
    const started = runtime?.now();
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    this.metrics.bytesRead += bytesRead;
    this.remainingBytes -= bytesRead;
    if (runtime && started !== undefined) runtime.observeRead(bytesRead, buffer.length, runtime.now() - started);
    return bytesRead;
  }

  async *lines(file, start, end, { allowFinal = false, rebuild = false, countOnly = false, legacyCountFinal = false,
    checkpoint, skipRanges = [] } = {}) {
    const countFinal = countOnly && legacyCountFinal;
    const handle = await this.open(file);
    const tailKey = rebuild ? file + '#rebuild' : file;
    let position = start, lineStart = start, pending = [], pendingBytes = 0, replay = false, lastBuffer, oversized = false;
    try {
      const stat = await handle.stat();
      let tail = checkpoint?.pendingLine ?? this.tailScans.get(tailKey);
      if (tail && tail.start === start && tail.ino === stat.ino && tail.dev === stat.dev
        && end >= tail.position && stat.size >= tail.size) {
        const witness = Buffer.from(tail.witness, 'base64');
        let valid = tail.version === fileVersion(stat);
        if (!valid && stat.size > tail.size) {
          const actual = Buffer.alloc(witness.length);
          valid = await this.read(handle, actual, tail.position - witness.length) === witness.length && actual.equals(witness);
        }
        if (valid) {
          position = tail.position; pendingBytes = position - start; replay = pendingBytes > 0;
          oversized = tail.oversized === true || pendingBytes > this.maxTurnBytes;
          lastBuffer = witness;
          if (position === end && !countFinal && (!allowFinal || tail.finalTried || oversized)) return;
        } else tail = null;
      } else tail = null;
      if (!tail) { this.tailScans.delete(tailKey); if (checkpoint) delete checkpoint.pendingLine; }
      const fullLine = async (from, to) => {
        const bytes = to - from;
        const body = Buffer.alloc(bytes);
        for (let offset = 0; offset < bytes;) {
          const read = await this.read(handle, body.subarray(offset, Math.min(bytes, offset + CHUNK_BYTES)), from + offset);
          if (!read) throw new Error('source-changed-during-read');
          offset += read;
        }
        return body;
      };
      const parse = body => {
        if (countOnly) return {};
        const text = body.toString('utf8').trim();
        if (!text) return {};
        try {
          const row = JSON.parse(text);
          if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error();
          this.metrics.recordsParsed++;
          return { row };
        } catch { return { quarantine: 'invalid-json-line' }; }
      };
      while (position < end && this.remainingBytes > 0) {
        // Rehydrate known quarantines by seeking, rather than rereading a huge
        // bad record. Older evicted ranges still scan under the cycle budget.
        const skipped = !pendingBytes && skipRanges.find(range => range.start === position
          && Number.isSafeInteger(range.end) && range.end > position && range.end <= end);
        if (skipped) {
          const from = position; position = skipped.end; lineStart = position;
          yield { row: null, start: from, end: position, bytes: position - from, quarantine: skipped.reason };
          continue;
        }
        const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, end - position, this.remainingBytes));
        const read = await this.read(handle, buffer, position);
        if (!read) break;
        position += read; lastBuffer = buffer.subarray(0, read);
        let cursor = 0;
        while (cursor < read) {
          const newline = buffer.indexOf(0x0a, cursor);
          const stop = newline >= 0 && newline < read ? newline : read;
          const fragment = buffer.subarray(cursor, stop);
          pendingBytes += fragment.length;
          if (!countOnly && pendingBytes <= this.maxTurnBytes && !replay) pending.push(fragment);
          if (pendingBytes > this.maxTurnBytes) oversized = true;
          if (oversized) pending = [];
          if (stop === read) break;
          const lineEnd = position - read + stop + 1;
          let parsed;
          if (countOnly) parsed = {};
          else if (oversized) parsed = { quarantine: 'record-byte-limit' };
          else parsed = parse(replay ? await fullLine(lineStart, lineEnd - 1) : Buffer.concat(pending, pendingBytes));
          this.tailScans.delete(tailKey); if (checkpoint) delete checkpoint.pendingLine;
          yield { row: null, ...parsed, start: lineStart, end: lineEnd, bytes: lineEnd - lineStart };
          lineStart = lineEnd; pending = []; pendingBytes = 0; replay = false; oversized = false; cursor = stop + 1;
        }
      }
      // The old cursor already includes its final physical line, with or
      // without LF. Count bytes only for that migration; this is not evidence
      // that an ordinary native partial row is ready to parse or deliver.
      if (countFinal && position === end && pendingBytes) {
        this.tailScans.delete(tailKey); if (checkpoint) delete checkpoint.pendingLine;
        yield { row: null, start: lineStart, end, bytes: end - lineStart };
        return;
      }
      if (pendingBytes) {
        if (this.tailScans.size >= MAX_TAIL_SCANS) this.tailScans.delete(this.tailScans.keys().next().value);
        tail = { start: lineStart, position, size: stat.size, ino: stat.ino, dev: stat.dev,
          version: fileVersion(stat), witness: Buffer.from(lastBuffer.subarray(-64)).toString('base64'), oversized, finalTried: false };
        this.tailScans.set(tailKey, tail);
        if (checkpoint) checkpoint.pendingLine = tail;
      }
      if (allowFinal && position === end && pendingBytes && !oversized && !countOnly
        && lastBuffer.toString('utf8').trimEnd().endsWith('}')) {
        if (tail) tail.finalTried = true;
        const parsed = parse(replay ? await fullLine(lineStart, end) : Buffer.concat(pending, pendingBytes));
        if (!parsed.row) return; // A non-newline malformed tail is still a partial native write.
        this.tailScans.delete(tailKey); if (checkpoint) delete checkpoint.pendingLine;
        yield { ...parsed, start: lineStart, end, bytes: end - lineStart };
      }
    } finally { await handle.close(); }
  }

  async findOwnedPrompt(source, contexts, checkpoint, stat) {
    const pending = checkpoint.initialOwnership;
    if (this.promptInspectionBudget <= 0 || (this.promptChosenKey && this.promptChosenKey !== source.key)) return false;
    this.promptInspectionBudget--;
    this.rememberPromptInspection(source.key);
    // A late submit Hook can seal the prefix before the App row becomes visible.
    // Use the exact native request ID and the existing bounded backfill range.
    if (contexts.some(item => item.appDatabase && item.requestSetId === pending.requestSetId)) {
      const match = await this.findAppPrompt(source, new Set([pending.requestSetId]), pending.appSearch ??= {}, stat.size);
      if (match === undefined) return false;
      return this.finishOwnership(source, checkpoint, stat, match);
    }
    const proof = await this.resolveInitialPrompt?.(source, pending.requestSetId, pending.dbCursor, pending.dbSearch ??= {});
    if (!proof || !Array.isArray(proof.rows) || proof.rows.length > 256) {
      this.report(source.key, 'initial-prompt-owner-unavailable'); return false;
    }
    if (proof.reset) {
      Object.assign(pending, { offset: 0, seen: 0, candidate: null });
      delete pending.dbCursor; delete pending.pendingLine;
      return false;
    }
    let index = 0;
    for await (const line of this.lines(source.transcriptPath, pending.offset, stat.size, { checkpoint: pending })) {
      if (line.quarantine) {
        this.quarantine(source, pending, line, line.quarantine);
        pending.offset = line.end;
        // A complete bad row advances physical scanning, not the DB/user
        // ordinal. A hidden user leaves unmatched inventory below and cannot
        // establish ownership. Backfill reuses normal quarantine accounting.
        continue;
      }
      if (isRealUserPrompt(line.row)) {
        const row = proof.rows[index];
        const at = Date.parse(line.row.timestamp);
        // Request IDs select the ordinal in a complete ordered inventory.
        // Clocks validate the pairing; they never select a nearest prompt.
        if (!row || !Number.isFinite(row.at) || typeof row.requestId !== 'string' || row.requestId.length > 512
          || !Number.isFinite(at) || Math.abs(at - row.at) > 5000
          || row.at <= (pending.dbCursor?.at ?? 0)) {
          this.report(source.key, 'initial-prompt-owner-pending'); return false;
        }
        if (row.requestId === pending.requestSetId) pending.candidate = line.start;
        pending.lastUserOffset = line.start;
        pending.dbCursor = { ...row, inventoryId: proof.inventoryId };
        pending.seen++; index++;
      }
      pending.offset = line.end;
    }
    if (pending.offset < stat.size || index < proof.rows.length || !proof.complete || pending.candidate === null) {
      this.report(source.key, 'initial-prompt-owner-pending'); return false;
    }
    return this.finishOwnership(source, checkpoint, stat, pending.candidate);
  }

  finishOwnership(source, checkpoint, stat, candidate) {
    const pending = checkpoint.initialOwnership;
    if (candidate < pending.anchorEnd) {
      checkpoint.backfill = { inode: stat.ino, offset: candidate, committedOffset: candidate,
        activeStart: null, hasUser: false, bootstrapEnd: null, recoveryReason: 'initial-prompt-recovery',
        activeRequestSetId: pending.requestSetId, end: pending.anchorEnd,
        sealedBoundary: pending.lastUserOffset >= pending.anchorEnd };
    }
    delete checkpoint.initialOwnership;
    if (!checkpoint.backfill) delete checkpoint.unresolvedPrompt;
    this.tailScans.delete(source.transcriptPath);
    return true;
  }

  rememberPromptInspection(key) {
    this.promptInspections.delete(key);
    if (this.promptInspections.size >= MAX_TAIL_SCANS) this.promptInspections.delete(this.promptInspections.keys().next().value);
    this.promptInspections.set(key, ++this.promptInspectionSequence);
  }

  async findAppPrompt(source, requests, search, end, moreAppTurns = false) {
    const version = digest([...requests].sort());
    if (search.version !== version) {
      search.version = version;
      search.offset = 0;
      delete search.pendingLine;
      this.tailScans.delete(source.transcriptPath);
    }
    if (search.offset >= end) return;
    // SQLite can publish B before A. Before choosing B, check the skipped
    // native IDs in bounded batches instead of opening SQLite per history row.
    const earlier = [];
    const shouldWait = async () => {
      if (!earlier.length) return false;
      if (await this.hasUnreadAppTurns(source.sessionId, earlier.map(item => item.id))) {
        search.offset = earlier[0].start;
        delete search.pendingLine;
        return true;
      }
      earlier.length = 0;
      return false;
    };
    for await (const line of this.lines(source.transcriptPath, search.offset, end, { checkpoint: search })) {
      if (isRealUserPrompt(line.row)) {
        const id = line.row.requestSetId;
        if (requests.has(id)) return await shouldWait() ? null : line.start;
        if (moreAppTurns && typeof id === 'string' && id && id.length <= 512) {
          earlier.push({ id, start: line.start });
          if (earlier.length >= MAX_WAKEUPS_PER_SOURCE && await shouldWait()) return null;
        }
      }
      search.offset = line.end;
    }
    if (await shouldWait()) return null;
  }

  async bootstrapApp(source, contexts, checkpoint, stat, moreAppTurns) {
    // The earliest Hook may belong to a later turn in the same polling batch.
    // Look for an earlier App prompt without skipping the Hook's own range.
    const hook = contexts.find(context => !context.appDatabase);
    const end = Math.min(stat.size, hook?.observedSize ?? stat.size);
    const requests = new Set(contexts.filter(context => context.requestSetId &&
      (context.appDatabase || (context.event === 'Stop' && context.observedSize <= end)))
      .map(context => context.requestSetId));
    const search = checkpoint.appBootstrap;
    if (moreAppTurns && !contexts.some(item => item.appDatabase)) return false;
    const match = await this.findAppPrompt(source, requests, search, end, moreAppTurns);
    if (match === null) return false;
    if (match !== undefined) {
      checkpoint.offset = match;
      checkpoint.committedOffset = match;
    } else if (hook && (search.pendingLine?.position ?? search.offset) >= end) {
      checkpoint.bootstrapEnd = end;
      checkpoint.skipToPrompt = hook.event === 'UserPromptSubmit' || hook.event === 'SessionStart';
    } else {
      checkpoint.offset = search.offset;
      return false;
    }
    delete checkpoint.appBootstrap;
    return true;
  }

  parkClosedPrompt(source, checkpoint, through, requestSetId) {
    if (requestSetId) {
      checkpoint.initialOwnership = { requestSetId, anchorEnd: through, offset: 0, seen: 0, candidate: null };
    }
    // Keep the unresolved range and its notices for late App evidence. Live
    // prompts can still advance from the original complete-line watermark.
    checkpoint.unresolvedPrompt = { through };
    checkpoint.offset = through;
    checkpoint.bootstrapEnd = null;
    checkpoint.bootstrapWindow = null;
    this.report(source.key, 'initial-prompt-owner-unavailable');
    return true;
  }

  async findBootstrap(source, contexts, checkpoint, stat) {
    const file = source.transcriptPath;
    const end = checkpoint.bootstrapEnd;
    if (end === 0) { checkpoint.offset = 0; checkpoint.bootstrapEnd = null; return true; }
    const window = Math.min(checkpoint.bootstrapWindow ?? Math.min(1024 * 1024, this.scanBytes), this.maxTurnBytes);
    const start = Math.max(0, end - window);
    const handle = await this.open(file);
    let buffer;
    try {
      buffer = Buffer.alloc(end - start);
      const read = await this.read(handle, buffer, start);
      buffer = buffer.subarray(0, read);
    } finally { await handle.close(); }
    let right = buffer.lastIndexOf(0x0a);
    const completeEnd = right >= 0 ? start + right + 1 : 0;
    const submit = checkpoint.skipToPrompt && contexts.find(item => item.event === 'UserPromptSubmit' && item.requestSetId);
    const witnessed = submit && contexts.some(item => TERMINAL_CONTEXT_EVENTS.has(item.event)
      && item.requestSetId === submit.requestSetId);
    // At byte zero there is no earlier line; a -1 offset searches from the end.
    while (right > 0) {
      const left = buffer.lastIndexOf(0x0a, right - 1) + 1;
      if (left === 0 && start > 0) break;
      try {
        const row = JSON.parse(buffer.subarray(left, right).toString('utf8'));
        // A crash can leave only a failure row. A final assistant response
        // can also be the last native row when both notices arrive together.
        if (checkpoint.skipToPrompt && !checkpoint.closedPrompt && (row.type === 'last-prompt'
          || eventOf(row) === 'Stop' || eventOf(row) === 'StopFailure' || eventOf(row) === 'SessionEnd'
          || (witnessed && row.type === 'assistant' && isTerminalStopReason(row.message?.stop_reason)))) {
          if (!witnessed) {
            return this.parkClosedPrompt(source, checkpoint, completeEnd, submit?.requestSetId);
          }
          // Submit can precede the native write. Carry the original boundary
          // across reverse scan windows until the native prompt proves ownership.
          checkpoint.closedPrompt = { through: completeEnd, requestSetId: submit.requestSetId };
        }
        if (isRealUserPrompt(row)) {
          const closed = checkpoint.closedPrompt;
          delete checkpoint.closedPrompt;
          if (closed && !row.requestSetId) {
            return this.parkClosedPrompt(source, checkpoint, closed.through, closed.requestSetId);
          }
          const expected = closed?.requestSetId ?? (witnessed && submit.requestSetId);
          if (expected && row.requestSetId && row.requestSetId !== expected) {
            checkpoint.offset = checkpoint.committedOffset = closed?.through ?? completeEnd;
            checkpoint.bootstrapEnd = null;
            checkpoint.bootstrapWindow = null;
            return true;
          }
          checkpoint.offset = start + left;
          checkpoint.committedOffset = checkpoint.offset;
          checkpoint.bootstrapEnd = null;
          checkpoint.bootstrapWindow = null;
          return true;
        }
      } catch { /* Non-message lines and the cut prefix cannot be anchors. */ }
      if (left === 0) break;
      right = left - 1;
    }
    if (start === 0) {
      if (checkpoint.closedPrompt) {
        const { through, requestSetId } = checkpoint.closedPrompt;
        delete checkpoint.closedPrompt;
        return this.parkClosedPrompt(source, checkpoint, through, requestSetId);
      }
      checkpoint.offset = 0;
      checkpoint.bootstrapEnd = null;
      return true;
    }
    const firstNewline = buffer.indexOf(0x0a);
    const nextEnd = firstNewline < 0 ? end : start + firstNewline + 1;
    if (nextEnd === end) {
      if (window >= this.maxTurnBytes) {
        // A backwards anchor search must not park forever at one huge row.
        // The cut prefix is not a JSON record or a consumed prompt. Retain its
        // uncertainty and seek its LF forwards under the ordinary scan budget.
        checkpoint.unresolvedPrompt = { through: end, reason: 'bootstrap-record-byte-limit' };
        checkpoint.bootstrapEnd = null;
        checkpoint.bootstrapWindow = null;
        if (firstNewline >= 0) {
          checkpoint.offset = completeEnd;
          this.quarantine(source, checkpoint, { start, end: completeEnd }, 'bootstrap-record-byte-limit');
        } else {
          checkpoint.offset = start;
          checkpoint.pendingLine = { start, position: end, size: stat.size, ino: stat.ino, dev: stat.dev,
            version: fileVersion(stat), witness: buffer.subarray(-64).toString('base64'), oversized: true, finalTried: true };
          this.tailScans.delete(file);
          this.report(source.key, 'bootstrap-record-byte-limit');
        }
        return true;
      }
      checkpoint.bootstrapWindow = Math.min(this.maxTurnBytes, window * 2);
    } else {
      checkpoint.bootstrapEnd = nextEnd;
      checkpoint.bootstrapWindow = null;
    }
    return false;
  }

  dropCache(key) {
    const previous = this.cache.get(key);
    if (previous) this.cacheSize -= previous.bytes;
    this.cache.delete(key);
  }

  remember(key, value) {
    this.dropCache(key);
    if (this.stopped || value.start === null || value.bytes === 0) return;
    if (value.bytes > this.maxTurnBytes) throw new Error('turn-byte-limit');
    while (this.cache.size && this.cacheSize + value.bytes > this.cacheLimit) this.dropCache(this.cache.keys().next().value);
    this.cache.set(key, value);
    this.cacheSize += value.bytes;
    this.metrics.peakCachedBytes = Math.max(this.metrics.peakCachedBytes, this.cacheSize);
  }

  async rowsFor(source, checkpoint) {
    if (checkpoint.activeStart === null) return { start: null, end: checkpoint.offset, rows: [], bytes: 0 };
    const cached = this.cache.get(source.key);
    let value = cached ? { ...cached, rows: [...cached.rows] } : null;
    if (!value || value.start !== checkpoint.activeStart || value.end > checkpoint.offset) {
      value = { start: checkpoint.activeStart, end: checkpoint.activeStart, rows: [], bytes: 0 };
      if (checkpoint.cnImagePromptAt !== undefined) {
        value.rows.push(imagePromptRow(source.sessionId, checkpoint.activeRequestSetId, checkpoint.cnImagePromptAt));
      }
    }
    if (value.end < checkpoint.offset) {
      // Rehydration is one bounded active-turn range, even if it exceeds the
      // normal cycle budget. Idle evicted turns never enter this path.
      // The cursor may have scanned control rows past the sealed response.
      const end = checkpoint.retainedEnd ?? checkpoint.pendingSeal ?? checkpoint.offset;
      for await (const line of this.lines(source.transcriptPath, value.end, end, {
        rebuild: true, allowFinal: true, checkpoint: value, skipRanges: checkpoint.quarantines,
      })) {
        if (line.row) value.rows.push(line.row);
        if (line.row) value.bytes += line.bytes;
        value.end = line.end;
        if (value.bytes > this.maxTurnBytes) throw new Error('turn-byte-limit');
      }
      this.remember(source.key, value);
      if (value.end < end) return null;
    }
    return value;
  }

  async trailingRows(source, endOffset, observedSize) {
    const bytes = observedSize - endOffset;
    // Repository mode is exempt from the scan budget on purpose: the peek is already capped at
    // MAX_TRAILING_CONTROL_BYTES, and skipping it would drop the terminal fact for a Turn whose
    // bytes were only reached after the budget ran out.
    if (bytes <= 0 || bytes > MAX_TRAILING_CONTROL_BYTES || (bytes > this.remainingBytes && !this.repositoryPolicy)) return null;
    let handle;
    try {
      handle = await this.open(source.transcriptPath);
      const stat = await handle.stat();
      if (observedSize > stat.size) return null;
      const buffer = Buffer.alloc(bytes);
      for (let offset = 0; offset < bytes;) {
        const read = await this.read(handle, buffer.subarray(offset), endOffset + offset);
        if (!read) return null;
        offset += read;
      }
      // Hook watermarks can observe a concurrent partial write. Such a range
      // cannot prove ownership, even when its prefix resembles a CLI control.
      if (buffer[buffer.length - 1] !== 0x0a) return null;
      const lines = buffer.toString('utf8').split('\n');
      lines.pop();
      const rows = lines.map(line => JSON.parse(line));
      return rows.every(row => row && typeof row === 'object' && !Array.isArray(row)) ? rows : null;
    } catch {
      // A collector that never completed a cycle throws in open() (its metrics are assigned in
      // collectOnce), and that surfaces here as null rather than a broken peek.
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async trailingTerminalContext(source, contexts, endOffset, requestSetId) {
    const candidate = contexts.find(item => item.observedSize > endOffset
      && TERMINAL_CONTEXT_EVENTS.has(item.event));
    if (!candidate || (requestSetId && candidate.requestSetId && candidate.requestSetId !== requestSetId)) return null;
    // Only borrow across the small control tail that follows last-prompt.
    const rows = await this.trailingRows(source, endOffset, candidate.observedSize);
    return rows && isTerminalControlTail(rows) ? candidate : null;
  }

  // A notice only describes the Turn that fired it. qodercli stamps its terminal
  // payloads with the owning request id (Stop/StopFailure carry parent_request_set_id,
  // QueryEnd carries request_set_id), so when either side is known the ids must agree —
  // a late or replayed notice can then never label a Turn that has already started.
  // Only an observation with no id on either side falls back to the watermark.
  ownsTurn(item, requestSetId, activeStart, endOffset) {
    if (item.requestSetId) return item.requestSetId === requestSetId;
    return !requestSetId && item.observedSize > activeStart && item.observedSize <= endOffset;
  }

  // Has anything named how this Turn ended? A seal row written at the end of the file
  // proves nothing on its own: it needs this Turn's own Stop/StopFailure/QueryEnd, a native
  // terminal row inside its range, or a session marker past the seal.
  terminalWitness(checkpoint, contexts, endOffset, requestSetId) {
    const inTurn = offset => offset != null && offset >= checkpoint.activeStart && offset <= endOffset;
    if (inTurn(checkpoint.nativeStopOffset) || inTurn(checkpoint.nativeFailureOffset)) return true;
    // SubagentStop is the child transcript's own Stop: its notice lives in the child
    // source, so it can only ever prove the Turn of that child.
    if (contexts.some(item => (item.event === 'Stop' || item.event === 'StopFailure'
      || item.event === 'QueryEnd' || item.event === 'SubagentStop')
      && this.ownsTurn(item, requestSetId, checkpoint.activeStart, endOffset))) return true;
    return contexts.some(item => item.event === 'SessionEnd' && item.observedSize >= endOffset
      && (!item.requestSetId || !requestSetId || item.requestSetId === requestSetId));
  }

  // Notices are reclaimed once acknowledged, so this is the only chance to keep the
  // failure fact for a Turn whose crashed attempt is already past the closure row.
  async failureWitness(source, contexts, checkpoint, endOffset, requestSetId) {
    for (const item of contexts) {
      if (item.event !== 'StopFailure') continue;
      if (this.ownsTurn(item, requestSetId, checkpoint.activeStart, endOffset)) return true;
      // Only borrow across the small control tail that follows the closure row.
      if (item.requestSetId || requestSetId || item.observedSize <= endOffset) continue;
      const rows = await this.trailingRows(source, endOffset, item.observedSize);
      if (rows && isTerminalControlTail(rows)) return true;
    }
    return false;
  }

  /**
   * A reply-less Turn is only cancelled when something proves no reply is coming.
   * QueryEnd is the only end event stamped with request_set_id, so it can name the Turn
   * it aborted; a session-level marker can, so it must be confined to the Turn whose own
   * bytes precede it. Errors are spelled by StopFailure, not here.
   */
  async cancellationWitness(source, contexts, checkpoint, endOffset, requestSetId, terminalSource) {
    if (terminalSource === 'session-end') return true;
    for (const item of contexts) {
      if (item.event === 'QueryEnd') {
        if (item.reason === 'abort' && item.requestSetId && item.requestSetId === requestSetId) return true;
        continue;
      }
      if (item.event !== 'SessionEnd' || (item.requestSetId && requestSetId && item.requestSetId !== requestSetId)) continue;
      if (item.observedSize === endOffset) return true;
      if (item.observedSize <= endOffset) continue;
      const rows = await this.trailingRows(source, endOffset, item.observedSize);
      if (rows && isTerminalControlTail(rows)) return true;
    }
    return false;
  }

  contextFor(source, contexts, checkpoint, endOffset, requestSetId = checkpoint.activeRequestSetId) {
    // A late Stop can share the current byte watermark but belong to another invocation.
    const reverseContexts = contexts.filter(item => !item.appDatabase &&
      (!requestSetId || !item.requestSetId || item.requestSetId === requestSetId)).reverse();
    return reverseContexts.find(item => requestSetId && item.requestSetId === requestSetId)
      ?? reverseContexts.find(item => item.observedSize <= endOffset
      && (item.observedSize > checkpoint.activeStart || (item.observedSize >= (checkpoint.contextFloor ?? checkpoint.activeStart)
        && (item.event === 'UserPromptSubmit' || item.event === 'SessionStart'))));
  }

  hostProductFor(context, prompt) {
    if (this.agentId !== 'qoder') return undefined;
    // New desktop runtimes carry the owning product on the native prompt,
    // including sidechains whose lifecycle Hooks omit parent_business_info.
    const product = prompt?.businessIdentity?.product;
    if (product === 'app') return 'app';
    if (product === 'cli') return undefined;
    return context?.desktop === true ? 'app' : undefined;
  }

  emitInvokes(source, contexts, checkpoint, value, records, endOffset, complete = false, context) {
    if (this.repositoryPolicy || !checkpoint.turnId || !checkpoint.traceContext) return;
    const prompt = value.rows.find(isRealUserPrompt);
    if (context === undefined) context = this.contextFor(source, contexts, checkpoint, endOffset, prompt?.requestSetId);
    // A Hook may observe progress written after the tool line. Finish this
    // bounded scan before selecting its snapshot; never borrow a later turn's.
    if (!complete && !Number.isFinite(context?.observedSize)) return;
    const hostProduct = this.hostProductFor(context, prompt);
    const firstInvoke = records.length;
    context ??= { cwd: source.cwd, desktop: source.desktop, userIdentity: source.userIdentity };
    for (const row of value.rows) {
      if (!Number.isFinite(Date.parse(row.timestamp))) continue;
      for (const { link, block } of this.links.register(source, checkpoint, row)) {
        const identity = context.userIdentity ?? source.userIdentity;
        const record = {
          'event.name': 'tool.call', 'gen_ai.agent.type': 'qoder-cli',
          'gen_ai.provider.name': 'qoder', 'gen_ai.request.model': row.message?.model,
          'gen_ai.session.id': source.sessionId, 'gen_ai.turn.id': checkpoint.turnId,
          'gen_ai.tool.name': block.name, 'gen_ai.tool.call.id': block.id,
          'gen_ai.tool.call.arguments': block.input,
          time_unix_nano: String(BigInt(Date.parse(row.timestamp)) * 1_000_000n),
          observed_time_unix_nano: String(BigInt(this.now()) * 1_000_000n),
          'user.name': identity?.name ?? '', 'user.email': identity?.email ?? '',
          ...(context.cwd ?? source.cwd ? { 'agent.qoder.cwd': context.cwd ?? source.cwd } : {}),
          ...(context.resourceAttributes ? { resourceAttributes: context.resourceAttributes } : {}),
          ...context.spanAttributes,
        };
        applyQoderProductIdentity([record], hostProduct);
        records.push(...this.links.decorate(source, checkpoint, [row], [record])
          .filter(event => event['event.name'] === 'gen_ai.agent.invoke'));
        this.links.update(this.links.state[link.id], { invokeEmitted: true });
      }
    }
    // The output buffer can already contain other turns. Only these new
    // invocations belong to this prompt, and decorate() won't emit them again.
    if (!source.subagentId && records.length > firstInvoke) {
      applyStopModel(records.slice(firstInvoke), contexts, prompt?.requestSetId ?? checkpoint.activeRequestSetId);
    }
  }

  async turnCredits(source, contexts, checkpoint, rows, terminalSource, settledCredit) {
    if (!this.resolveTurnCredits || source.subagentId || this.repositoryPolicy) return undefined;
    const prompt = rows.find(isRealUserPrompt);
    const requestSetId = prompt?.requestSetId;
    if (prompt?.businessIdentity?.product !== 'app' || prompt.isDelegatedTask
      || prompt.sessionId !== source.sessionId || typeof requestSetId !== 'string'
      || !requestSetId || requestSetId.length > 512) return undefined;
    // A pending close was already probed before rehydrating the native range.
    const pending = checkpoint.pendingCreditClose;
    if (pending) return requestSetId === pending.requestSetId ? settledCredit ?? undefined : undefined;
    const amount = await this.resolveTurnCredits(source.sessionId, requestSetId);
    if (amount !== null) return amount;
    if (checkpoint.pendingMaxTokens || checkpoint.turnTruncated || checkpoint.incomplete) return undefined;
    const reply = rows.findLast(row => row.type === 'assistant' && typeof row.timestamp === 'string');
    const terminal = contexts.findLast(item => TERMINAL_CONTEXT_EVENTS.has(item.event) && item.requestSetId === requestSetId);
    const at = Math.max(Date.parse(reply?.timestamp ?? '') || 0, terminal?.observedAt ?? 0);
    const deadline = at + TURN_CREDITS_SETTLE_MS;
    const now = this.now();
    if (now < at || now >= deadline) return undefined;
    checkpoint.pendingCreditClose = { requestSetId, terminalSource, deadline };
    return null;
  }

  async build(source, contexts, checkpoint, value, endOffset, terminalSource, earlyRecords, turnCredits) {
    if (this.stopped) throw new Error('stopped');
    if (!checkpoint.hasUser || !value.rows.length) return [];
    const prompt = value.rows.find(isRealUserPrompt);
    const repositoryPolicy = this.repositoryPolicy;
    const scope = repositoryPolicy ? await this.resolveTurnRepository(repositoryPolicy, source, contexts,
      checkpoint, value.rows, prompt, endOffset) : undefined;
    if (repositoryPolicy && !scope) return [];
    const requestSetId = prompt?.requestSetId ?? checkpoint.activeRequestSetId;
    let context = scope?.context ?? this.contextFor(source, contexts, checkpoint, endOffset, requestSetId);
    // Qoder can invoke Stop after appending last-prompt or a local /exit row.
    // Prove that intervening bytes are only that control tail before borrowing
    // the following context; a next-prompt boundary must never look forward.
    if (!context && terminalSource === 'last-prompt') {
      context = await this.trailingTerminalContext(source, contexts, endOffset, requestSetId);
    }
    // Only this Turn's observation can label a product: source.desktop belongs to
    // the first discovery and may describe an earlier App invocation. A desktop
    // App notice proves the product even when no ordinary context matched.
    const appContext = requestSetId ? contexts.find(item => item.appDatabase && item.requestSetId === requestSetId) : undefined;
    const productContext = context && appContext ? { ...context, desktop: true } : context ?? appContext;
    const hostProduct = this.hostProductFor(productContext, prompt);
    context = productContext ?? { cwd: source.cwd, desktop: source.desktop, userIdentity: source.userIdentity };
    const config = { ...(this.runtimeConfig ?? loadHookRuntimeConfig(this.dataDir)),
      hostProduct,
      userIdentity: context.userIdentity ?? source.userIdentity,
      resourceAttributes: context.resourceAttributes ?? {},
      spanAttributes: context.spanAttributes ?? {} };
    // The CLI persists local slash commands as user rows, including /exit
    // after the final response. Reuse the legacy parser's control-row contract
    // for both boundaries and messages so these cannot create an empty Turn
    // or leak into the next model request when a turn is still being drained.
    const content = value.rows.filter(row => isMessage(row) && !isControlUserRow(row));
    if (scope) checkpoint.turnId ??= qoderTurnId(this.agentId, source, checkpoint, prompt);
    else await this.prepareWork(source, checkpoint, prompt);
    if (earlyRecords) this.emitInvokes(source, contexts, checkpoint, value, earlyRecords, endOffset, true, productContext ?? null);
    const turnId = checkpoint.turnId;
    let boundaries = buildLlmBoundaries([], content);
    config.ideTurn = !hostProduct && !context.desktop && !context.appDatabase
      && !source.subagentId && !checkpoint.incomplete && isIdeTranscript(prompt, content);
    config.cnImageOnly = config.ideTurn && this.agentId === 'qoder-cn' && checkpoint.cnImagePromptAt !== undefined;
    if (this.readIdeToolOwners && config.ideTurn) {
      boundaries = await alignIdeToolBoundaries(boundaries, content, prompt,
        (first, submitted) => this.readIdeToolOwners(source.sessionId, requestSetId, first, submitted));
    }
    const records = buildEventsFromBoundaries(boundaries, content, value.rows, turnId,
      source.sessionId, this.agentId, config, scope ? prompt.cwd : context.cwd ?? source.cwd);
    if (!source.subagentId) applyStopModel(records, contexts, requestSetId);
    // The hook already attached invocation attributes to every record. Only the
    // first native prompt can own process startup, including on replay.
    if (!scope && !source.subagentId && !checkpoint.startupChecked &&
        records[0]?.['gen_ai.agent.type'] === 'qoder-cli' && records[0]['gen_ai.task.id']) {
      const prefix = checkpoint.activeStart === 0 ? [] : await this.trailingRows(source, 0, checkpoint.activeStart);
      if (prefix && !prefix.some(isRealUserPrompt)) {
        const phases = readQoderStartup(source.transcriptPath, source.sessionId, context.qoderConfigDir);
        if (phases.length) records[0]['agent.qoder.startup.phases'] = phases;
      }
      checkpoint.startupChecked = true;
    }
    // Prefer the native user row's requestSetId. SQLite-proven initial ownership
    // is a fallback; a Hook watermark alone cannot establish prompt ownership.
    const promptRequestId = checkpoint.activeRequestSetId;
    const firstRequest = records.find(record => record['event.name'] === 'llm.request');
    if (promptRequestId && firstRequest?.['agent.pilot.interceptor.correlation']
      && !firstRequest['agent.pilot.interceptor.correlation'].requestId) {
      firstRequest['agent.pilot.interceptor.correlation'].requestId = crypto.createHash('sha256').update(promptRequestId).digest('hex');
    }
    // Paired notices can corroborate a late user clock. Keep this hint private
    // and separate from the native request identity used by the interceptor.
    const correlation = firstRequest?.['agent.pilot.interceptor.correlation'];
    const submitId = checkpoint.cnImageSubmitId;
    if (config.ideTurn && this.resolveCnImagePrompt && submitId && correlation && !correlation.requestId) {
      const stops = new Set(contexts.filter(item => item.event === 'Stop' && !item.desktop && !item.appDatabase
        && item.observedSize > checkpoint.activeStart && item.observedSize <= endOffset).map(item => item.requestSetId));
      if (stops.size === 1 && stops.has(submitId)) {
        correlation.cnImageRequestId = crypto.createHash('sha256').update(submitId).digest('hex');
      }
    }
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      // In-process provenance for the IDE adapter. Never serialized to events.
      Object.defineProperty(record, NATIVE_SOURCE_KEY, {
        value: source.transcriptPath,
      });
      if (config.cnImageOnly) record[CN_IMAGE_ONLY] = true;
      record['event.id'] = digest([turnId, index, record['event.name'], record['gen_ai.tool.call.id']]);
      record['agent.transcript.cursor_mode'] = checkpoint.recoveryReason === 'incremental' ? 'incremental' : 'bootstrap';
      record['agent.transcript.cursor_reason'] = checkpoint.recoveryReason ?? 'incremental';
      record['agent.transcript.cursor_batch_id'] = turnId;
      record['agent.transcript.terminal_source'] = terminalSource;
      if (scope) {
        record['git.domain'] = scope.repo.domain;
        record['git.repo'] = scope.repo.repo;
        record['agent.qoder.workspace_roots'] = scope.roots;
      }
      if (checkpoint.incomplete) {
        record['agent.transcript_incomplete'] = true;
        // A damaged record may have been a terminal or a tool result. Do not
        // turn the parser's last-step inference into a fabricated completion.
        if (record['event.name'] === 'llm.response' && !record['agent.stop_reason']
          && record['gen_ai.response.finish_reasons']?.[0] === 'end_turn') {
          delete record['gen_ai.response.finish_reasons'];
          for (const message of record['gen_ai.output.messages'] ?? []) delete message.finish_reason;
        }
      }
    }
    checkpoint.recoveryReason = 'incremental';
    if (records.length) {
      if (!scope && !source.subagentId && typeof requestSetId === 'string' && requestSetId && requestSetId.length <= 512) {
        this.completedAppRequests.add(requestKey(requestSetId));
      }
      records[0]['gen_ai.turn.start'] = true;
      if (!records.some(record => record['gen_ai.turn.end'] === true)) records.at(-1)['gen_ai.turn.end'] = true;
      // A failed turn fires StopFailure instead of Stop and can leave no terminal
      // native row. Notices are reclaimed once acknowledged, so a replay of the
      // same transcript only has the native progress row to prove the failure.
      const nativeFailure = checkpoint.nativeFailureOffset != null
        && checkpoint.nativeFailureOffset > checkpoint.activeStart
        && checkpoint.nativeFailureOffset <= endOffset;
      const contextFailure = nativeFailure ? false
        : await this.failureWitness(source, contexts, checkpoint, endOffset, requestSetId);
      if (nativeFailure || contextFailure) {
        const terminal = records.find(record => record['gen_ai.turn.end'] === true) ?? records.at(-1);
        terminal['gen_ai.response.finish_reasons'] = ['error'];
        terminal['error.type'] = 'qoder.turn_failed';
      } else if (prompt && !hasNativeTerminalOutcome(value.rows)
        && await this.cancellationWitness(source, contexts, checkpoint, endOffset, requestSetId, terminalSource)) {
        // A killed or interrupted process fires no StopFailure: qodercli stops the request
        // and either leaves a prompt with no model reply or closes the partial reply with a
        // `<synthetic>` "Model response interrupted" row, so output on its own does not prove
        // the Turn finished. Only a native terminal `stop_reason` does. Because a Turn still
        // running keeps no terminal observation of its own, this stays unmarked while the
        // process is alive. That is a cancelled Turn, not a channel failure — the collector
        // cannot tell Ctrl-C from a crash, and Codex and WorkBuddy already spell user
        // interruption as `cancelled` rather than `error`.
        const terminal = records.find(record => record['gen_ai.turn.end'] === true) ?? records.at(-1);
        terminal['gen_ai.response.finish_reasons'] = ['cancelled'];
      }
    }
    const entry = records[0];
    // Prefer native operation usage when both sources overlap. Never add
    // the same debit again as a turn total, even on the opener.
    if (entry?.['event.name'] === 'other' && typeof turnCredits === 'number'
      && !records.some(record => record['event.name'] === 'llm.response' && record['gen_ai.usage.credits.amount'] !== undefined)) {
      const hasOperationFlag = records.some(record => record['event.name'] === 'llm.response'
        && record['gen_ai.usage.credits.billable'] !== undefined);
      const auditCarrier = !hasOperationFlag && !checkpoint.incomplete && !checkpoint.turnTruncated
        ? records.findLast(record => record['event.name'] === 'llm.response') : undefined;
      if (auditCarrier) auditCarrier['gen_ai.usage.credits.scope'] = 'turn';
      const carrier = auditCarrier ?? entry;
      carrier['gen_ai.usage.credits.amount'] = turnCredits;
      // A positive actual debit counts against quota. A zero debit alone
      // does not establish the billing status (for example, after discounts).
      if (turnCredits > 0) carrier['gen_ai.usage.credits.billable'] = true;
    }
    return scope ? records : this.links.decorate(source, checkpoint, value.rows, records, true);
  }

  async resolveTurnRepository(policy, source, contexts, checkpoint, rows, prompt, endOffset) {
    if (checkpoint.incomplete || prompt?.sessionId !== source.sessionId || prompt?.isSidechain ||
      prompt?.isDelegatedTask || qoderTaskNotification(prompt) || typeof prompt?.cwd !== 'string' ||
      typeof prompt.requestSetId !== 'string' || !prompt.requestSetId || checkpoint.activeWorkspaceRoots === null) return undefined;
    // A StopFailure tail is a terminal observation too: repository scoping is
    // admitted by either, otherwise the Turn this fix exists to export would be
    // dropped whole whenever the process died before a real Stop was written.
    const stops = contexts.filter(item => (item.event === 'Stop' || item.event === 'StopFailure')
      && item.requestSetId === prompt.requestSetId && item.observedSize > checkpoint.activeStart);
    if (!stops.length) return undefined;
    const observedSize = Math.max(...stops.map(stop => stop.observedSize));
    if (observedSize > endOffset) {
      // Every checkout must include its owning Stop's bounded control tail
      // before admission, not only the managed-worktree fallback below.
      const tail = await this.trailingRows(source, endOffset, observedSize);
      if (!tail?.every(row => TERMINAL_CONTEXT_METADATA.has(row.type) ||
        TERMINAL_CONTEXT_EVENTS.has(eventOf(row)) || row.type === 'worktree-state' || isControlUserRow(row))) return undefined;
      rows = [...rows, ...tail];
    }
    const execution = new Set([prompt.cwd]);
    const snapshots = checkpoint.activeWorkspaceRoots ? [checkpoint.activeWorkspaceRoots] : [];
    for (const stop of stops) {
      const declared = qoderWorkspaceRoots(stop.workspaceRoots);
      if (!declared || typeof stop.cwd !== 'string') return undefined;
      for (const root of [stop.cwd, ...declared]) execution.add(root);
      if (execution.size > 16) return undefined;
    }
    const roots = new Set([...execution, ...(checkpoint.activeWorkspaceRoots ?? [])]);
    for (const row of rows) {
      if ((row.sessionId !== undefined && row.sessionId !== source.sessionId) || row.isSidechain) return undefined;
      if (row.cwd !== undefined) {
        execution.add(row.cwd);
        roots.add(row.cwd);
      }
      if (row.type === 'workspace-directories') {
        const declared = qoderWorkspaceRoots(row.directories);
        if (!declared || row.sessionId !== source.sessionId) return undefined;
        snapshots.push(declared);
        for (const root of declared) roots.add(root);
      }
      if (roots.size > 16) return undefined;
    }
    const workspaceRoots = qoderWorkspaceRoots([...roots]);
    if (!workspaceRoots) return undefined;
    const scope = { session_id: source.sessionId, workspace_roots: workspaceRoots };
    const repo = policy.resolveRepository(scope, this.agentId);
    if (repo) return policy.allows(scope, this.agentId) ? { repo, roots: workspaceRoots, context: stops.at(-1) } : undefined;

    // Qoder CLI's native --worktree keeps the launch root in its workspace
    // transcript metadata. It does not declare that root as an execution
    // directory in Stop or in the current turn. Never collapse other roots.
    const state = checkpoint.activeWorktree;
    // Do not normalize away a path component (e.g. symlink/..) to create agreement.
    const atRoot = cwd => cwd === state.root;
    const singleWorkspace = dirs => dirs.length === 1 && (atRoot(dirs[0]) || dirs[0] === state.original);
    if (!state || ![...execution].every(atRoot) || !snapshots.every(singleWorkspace)
      || !snapshots.some(dirs => dirs[0] === state.original)
      || !isLinkedWorktreeOf(state.root, state.original)) return undefined;

    const agrees = row => (row.sessionId === undefined || row.sessionId === source.sessionId) && !row.isSidechain
      && (row.cwd === undefined || atRoot(row.cwd))
      && (row.type !== 'worktree-state' || sameWorktree(nativeWorktree(row, source.sessionId), state))
      && (row.type !== 'workspace-directories' || (row.sessionId === source.sessionId
        && singleWorkspace(qoderWorkspaceRoots(row.directories) ?? [])));
    if (!rows.every(agrees)) return undefined;
    // Both observed paths still participate in the local workspace denylist.
    if (!policy.allowsDirectories(scope, this.agentId)) return undefined;
    const effectiveScope = { ...scope, workspace_roots: [prompt.cwd] };
    const effectiveRepo = policy.resolveRepository(effectiveScope, this.agentId);
    return effectiveRepo && policy.allows(effectiveScope, this.agentId)
      ? { repo: effectiveRepo, roots: effectiveScope.workspace_roots, context: stops.at(-1) } : undefined;
  }

  async prepareWork(source, checkpoint, prompt) {
    if (!prompt) return;
    checkpoint.turnId ??= qoderTurnId(this.agentId, source, checkpoint, prompt);
    if (/^[0-9a-f]{32}$/.test(checkpoint.traceContext?.traceId ?? '')
      && !/^0+$/.test(checkpoint.traceContext.traceId)) {
      // Also recognize work accepted by the pre-fix checkpoint format. Once
      // a child/audit was published, changing the parent trace would detach it.
      if (!checkpoint.traceContextLocked && this.links.hasPublishedWork(source, checkpoint.turnId)) checkpoint.traceContextLocked = true;
      if (checkpoint.incoming || checkpoint.traceContext.parentSpanId || checkpoint.traceContextLocked) return;
    }
    const incoming = this.links.incoming(source, prompt);
    // Parent and child directory observations can arrive in either order.
    // Keep the original cursor replayable until the parent call is indexed.
    if (source.subagentId && prompt.isDelegatedTask === true && prompt.parent_tool_use_id && !incoming
      && (!checkpoint.parentPendingSince || this.now() - checkpoint.parentPendingSince < 60_000
        || !this.parentAttempted(source, checkpoint, prompt.parent_tool_use_id, prompt.parent_agent_id))) {
      const error = new Error('subagent-parent-pending');
      error.callId = prompt.parent_tool_use_id;
      error.parentAgentId = typeof prompt.parent_agent_id === 'string' ? prompt.parent_agent_id : undefined;
      throw error;
    }
    if (incoming) {
      checkpoint.incoming = { ...incoming };
      checkpoint.traceContext = { traceId: incoming.traceId, parentSpanId: incoming.spanId };
    } else {
      const record = { 'event.name': 'other', 'gen_ai.agent.type': this.agentId,
        'gen_ai.session.id': source.sessionId, 'gen_ai.turn.id': checkpoint.turnId,
        trace_id: qoderDigest(['qoder-trace', checkpoint.turnId]).slice(0, 32),
        'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content:
          typeof prompt.message?.content === 'string' ? prompt.message.content
            : (prompt.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('') }] }],
      };
      if (!source.subagentId) await this.resolveTraceContext?.([record]);
      else if (prompt.isDelegatedTask) this.report(source.key, 'subagent-parent-unavailable-independent',
        { fallbackCount: ++this.subagentParentFallbacks });
      checkpoint.traceContext = { traceId: record.trace_id, ...(record.parent_span_id ? { parentSpanId: record.parent_span_id } : {}) };
      delete checkpoint.incoming;
    }
  }

  clearActive(checkpoint) {
    checkpoint.activeStart = null;
    checkpoint.contextFloor = null;
    checkpoint.hasUser = false;
    checkpoint.terminal = false;
    checkpoint.terminalAt = null;
    delete checkpoint.nativeFailureOffset;
    delete checkpoint.pendingMaxTokens;
    delete checkpoint.pendingSeal;
    delete checkpoint.provisionalSeal;
    delete checkpoint.resumedAssistantOffset;
    checkpoint.stableSize = null;
    checkpoint.stableMtime = null;
    checkpoint.stableAt = null;
    delete checkpoint.incomplete;
    delete checkpoint.retainedEnd;
    delete checkpoint.turnTruncated;
    delete checkpoint.activeRequestSetId;
    delete checkpoint.cnImagePromptAt;
    delete checkpoint.cnImageSubmitId;
    delete checkpoint.hasAssistant;
    delete checkpoint.activeWorkspaceRoots;
    delete checkpoint.activeWorktree;
    delete checkpoint.turnId;
    delete checkpoint.traceContext;
    delete checkpoint.traceContextLocked;
    delete checkpoint.incoming;
    delete checkpoint.parentPendingSince;
    delete checkpoint.parentPendingSessionId;
    delete checkpoint.parentPendingCall;
    delete checkpoint.parentPendingAgent;
    delete checkpoint.parentPendingVersion;
    delete checkpoint.pendingCreditClose;
  }

  quarantine(source, checkpoint, line, reason) {
    const ranges = checkpoint.quarantines ??= [];
    if (!ranges.some(range => range.start === line.start && range.end === line.end && range.reason === reason)) {
      ranges.push({ start: line.start, end: line.end, reason });
      if (ranges.length > 32) ranges.shift();
    }
    if (checkpoint.hasUser) checkpoint.incomplete = true;
    this.report(source.key, reason);
  }

  // Keep only bounded prompt identity and the assistant bit in the cursor.
  // This also upgrades a pre-existing active cursor on its first rebuild.
  rememberTurnEvidence(checkpoint, value) {
    if (!checkpoint.hasUser || checkpoint.hasAssistant !== undefined) return;
    const id = value.rows.find(isRealUserPrompt)?.requestSetId;
    if (typeof id === 'string' && id && id.length <= 512) checkpoint.activeRequestSetId = id;
    checkpoint.hasAssistant = value.rows.some(row => row.type === 'assistant');
  }

  // Late notices at an unchanged EOF use exactly the same proof as a growing
  // transcript. StopFailure can close a turn even before the first reply.
  applyTerminalWitnesses(checkpoint, contexts, cnImageBoundary = checkpoint.cnImagePromptAt !== undefined) {
    if (!checkpoint.hasUser || checkpoint.terminal) return;
    const id = checkpoint.activeRequestSetId;
    // A native Stop survives as the next turn's context floor. For both the
    // boundary before a CN image and its own EOF, only a Stop inside the active
    // range can veto a later notice. Keep the cursor and retry evidence intact.
    const range = cnImageBoundary && checkpoint.nativeStopOffset <= checkpoint.activeStart
      ? { ...checkpoint, nativeStopOffset: undefined } : checkpoint;
    // A submit ID can rule out a different request's Stop even at an idle EOF.
    if ((checkpoint.hasAssistant && hasCoveringStop(range, contexts, id ?? checkpoint.cnImageSubmitId))
      || contexts.some(item => item.event === 'StopFailure'
        && this.ownsTurn(item, id, checkpoint.activeStart, checkpoint.offset))) {
      checkpoint.terminal = true;
      checkpoint.terminalAt = this.now();
    }
  }

  // CN IDE can omit the user row for an image-only prompt. Decide whether
  // the next assistant can start a separate turn before doing any image I/O.
  cnImageCandidate(source, contexts, checkpoint, line, value) {
    const { row } = line;
    let pending = checkpoint.cnImageSubmit;
    delete checkpoint.cnImageSubmit;
    if (row?.sessionId !== source.sessionId || row.isSidechain || source.subagentId || source.desktop) return;
    const submitting = eventOf(row) === 'UserPromptSubmit';
    if (submitting) {
      const ids = new Set(contexts.filter(c => c.event === 'UserPromptSubmit' && c.observedSize === line.start
        && !c.desktop && !c.appDatabase && c.requestSetId && c.requestSetId.length <= 512).map(c => c.requestSetId));
      const at = Date.parse(row.timestamp);
      if (ids.size !== 1 || !Number.isSafeInteger(at)) return;
      const [id] = ids;
      pending = { id, at };
    }
    if (!pending || (row.requestSetId && row.requestSetId !== pending.id)) return;
    let awaitingToolReply = false;
    if (checkpoint.hasUser) {
      // A terminal hook can precede the reply. Without a distinct request
      // ID or an existing answer, this may still be the current user's submit.
      const previous = { ...checkpoint };
      this.rememberTurnEvidence(previous, value);
      previous.activeRequestSetId ??= previous.cnImageSubmitId;
      if (pending.id === previous.activeRequestSetId || (!previous.activeRequestSetId && !previous.hasAssistant)) return;
      if (submitting) {
        this.applyTerminalWitnesses(previous, contexts, true);
        if (!previous.terminal) return;
      } else if (!previous.activeRequestSetId) {
        // A tool call counts as an assistant, but Stop can precede the
        // answer to its result. A late submit alone cannot split that step.
        const last = value.rows.findLast(isMessage);
        awaitingToolReply = last?.type === 'user' && last.message?.content?.[0]?.type === 'tool_result';
      }
    }
    if (submitting) {
      checkpoint.cnImageSubmit = pending;
      return;
    }
    if (row.type !== 'assistant' || !isIdeTranscript(row, [row])) return;
    const first = Date.parse(row.timestamp);
    if (!Number.isSafeInteger(first) || first < pending.at) return;
    return { pending, first, awaitingToolReply };
  }

  async cnImagePrompt(source, contexts, checkpoint, line, stat, { pending, first }) {
    const ids = cnToolIds(line.row);
    const tail = ids.length && stat.size > line.end ? await this.trailingRows(source, line.end, stat.size) : [];
    const group = ids.length ? cnOpeningTools(line.row, ids, tail, pending.id) : { tools: [] };
    const at = await this.resolveCnImagePrompt(source.sessionId, pending.id, pending.at, first, group.tools);
    if (at === 'conflict') return;
    if (at !== undefined) return imagePromptRow(source.sessionId, pending.id, at);
    // Only a readable tail can prove a tool is still running. Preserve the
    // first unknown deadline if a later append makes the tail unreadable again.
    if (group.waiting && pending.deadline === undefined && !cnToolEnded(contexts, pending.id, line.start, stat.size)) {
      if (group.waiting === 'running') {
        checkpoint.cnImageSubmit = { ...pending, toolTail: fileVersion(stat) };
      } else {
        // No file-version gate here: SQLite or the scan budget can recover
        // without another transcript write or a terminal notification.
        const now = this.now();
        const unknownUntil = pending.unknownUntil ?? now + CN_TOOL_LOOKAHEAD_WAIT_MS;
        if (now < unknownUntil) checkpoint.cnImageSubmit = { id: pending.id, at: pending.at, unknownUntil };
      }
      return;
    }
    // Allow one bounded settling window for late SQLite writes. Expiry only
    // discards the unverified candidate, never closes an active user turn.
    const deadline = pending.deadline ?? this.now() + this.settleMs;
    if (this.now() < deadline) checkpoint.cnImageSubmit = { id: pending.id, at: pending.at, deadline };
  }

  async scanSource(source, contexts, checkpoint, stat, consumed, moreAppTurns = false) {
    const records = [];
    const repositoryScoped = !!this.repositoryPolicy;
    const lastStopOffset = repositoryScoped ? Math.max(...contexts.map(context => context.observedSize)) : 0;
    for (const property of ['migration', 'findAnchorLine']) {
      if (!checkpoint[property]) continue;
      const migration = checkpoint[property];
      if (migration.target > migration.seen) {
        for await (const line of this.lines(source.transcriptPath, checkpoint.offset, stat.size, {
          countOnly: true, legacyCountFinal: property === 'migration', checkpoint,
        })) {
          checkpoint.offset = line.end;
          migration.seen++;
          if (migration.seen >= migration.target) break;
        }
      }
      if (migration.seen < migration.target && checkpoint.offset < stat.size) return records;
      if (migration.seen < migration.target) {
        checkpoint.offset = 0; // Native file was truncated/replaced since the legacy cursor.
        checkpoint.recoveryReason = 'truncated';
        checkpoint.bootstrapEnd = checkpoint.anchorSize;
      } else if (property === 'findAnchorLine') {
        checkpoint.anchorSize = checkpoint.offset;
        checkpoint.bootstrapEnd = checkpoint.offset;
        checkpoint.offset = 0;
      } else {
        checkpoint.committedOffset = checkpoint.offset;
      }
      delete checkpoint[property];
      if (this.remainingBytes <= 0) return records;
    }
    if (checkpoint.appBootstrap && !await this.bootstrapApp(source, contexts, checkpoint, stat, moreAppTurns)) return records;
    if (checkpoint.bootstrapEnd !== null && !await this.findBootstrap(source, contexts, checkpoint, stat)) return records;
    if (checkpoint.initialOwnership) await this.findOwnedPrompt(source, contexts, checkpoint, stat);
    if (checkpoint.backfill) {
      const backfill = checkpoint.backfill;
      // Ownership lookup may wait for the DB. Keep its bounded historical
      // range separate from the live cursor so new Turns are never parked or
      // replayed when delayed evidence eventually arrives.
      const recoverySource = { ...source, key: source.key + ':backfill' };
      records.push(...await this.scanSource(recoverySource, contexts, backfill, { ...stat, size: backfill.end }, consumed, moreAppTurns));
      if (backfill.offset >= backfill.end && backfill.activeStart === null) {
        checkpoint.committedOffset = Math.max(checkpoint.committedOffset, backfill.end);
        delete checkpoint.backfill;
        delete checkpoint.unresolvedPrompt;
        this.dropCache(recoverySource.key);
      }
    }
    this.runtime()?.observeBacklog?.(stat.size - checkpoint.offset);
    if (checkpoint.stableSize !== stat.size || checkpoint.stableMtime !== stat.mtimeMs) {
      checkpoint.stableSize = stat.size;
      checkpoint.stableMtime = stat.mtimeMs;
      checkpoint.stableAt = this.now();
    }
    const stable = this.now() - checkpoint.stableAt >= this.stableMs;
    const waiting = checkpoint.cnImageSubmit;
    if (this.resolveCnImagePrompt && waiting?.toolTail && waiting.toolTail === fileVersion(stat)
      && !cnToolEnded(contexts, waiting.id, checkpoint.offset, stat.size)) return records;
    // Only the native range and a small lookup key survive a pending debit.
    // Probe first: an unchanged pending turn must not be re-read on each poll.
    const pendingCredit = checkpoint.pendingCreditClose;
    let settledCredit;
    if (pendingCredit) {
      settledCredit = await this.resolveTurnCredits?.(source.sessionId, pendingCredit.requestSetId);
      if (settledCredit === null && this.now() < pendingCredit.deadline) return records;
    }
    const idle = checkpoint.offset === stat.size && checkpoint.activeStart !== null && !checkpoint.sealedBoundary;
    if (!pendingCredit && idle && checkpoint.hasAssistant !== undefined) {
      this.applyTerminalWitnesses(checkpoint, contexts);
      const ready = stable && checkpoint.terminal &&
        this.now() - (checkpoint.terminalAt ?? checkpoint.stableAt) >= this.settleMs;
      // A late Hook snapshot can still release a pending subagent invocation.
      if (!ready && !this.links.hasPendingInvoke(source, checkpoint.turnId)) return records;
    }
    let value = await this.rowsFor(source, checkpoint);
    if (!value) return records;
    let turns = 0;
    // Keep a late native failure inside the sealed turn, even after a debit
    // lookup releases its rows and the collector resumes from a checkpoint.
    const closeOffset = () => checkpoint.pendingSeal == null ? checkpoint.offset
      : Math.max(checkpoint.pendingSeal, checkpoint.nativeFailureOffset ?? 0);
    const finishTurn = async (terminalSource, endOffset = closeOffset()) => {
      const credits = await this.turnCredits(source, contexts, checkpoint, value.rows, terminalSource, settledCredit);
      if (credits === null) {
        this.emitInvokes(source, contexts, checkpoint, value, records, endOffset);
        this.dropCache(source.key);
        return false;
      }
      records.push(...await this.build(source, contexts, checkpoint, value, endOffset, terminalSource, records, credits));
      checkpoint.committedOffset = endOffset;
      this.clearActive(checkpoint);
      value = { start: null, end: checkpoint.offset, rows: [], bytes: 0 };
      turns++;
      return true;
    };
    if (pendingCredit) await finishTurn(pendingCredit.terminalSource);
    for await (const line of this.lines(source.transcriptPath, checkpoint.offset, stat.size, { allowFinal: stable, checkpoint })) {
      const row = line.row;
      const submit = this.resolveCnImagePrompt && checkpoint.cnImageSubmit;
      const candidate = this.resolveCnImagePrompt && !repositoryScoped && (submit || eventOf(row) === 'UserPromptSubmit')
        ? this.cnImageCandidate(source, contexts, checkpoint, line, value) : undefined;
      const nativePrompt = row && isRealUserPrompt(row);
      // A last-prompt after max_tokens is provisional until the next message
      // or stable EOF. Rehydrate the parent from the same bounded turn on restart.
      if (checkpoint.terminal && row?.type === 'user' && row.isMeta
        && isTokenLimitContinuation(row, value.rows.findLast(isMessage), source.sessionId)) {
        delete checkpoint.pendingMaxTokens;
        delete checkpoint.pendingSeal;
        checkpoint.terminal = false;
        checkpoint.terminalAt = null;
        // A delayed Stop can see the retry instruction and its metadata.
        // Wait for a new assistant row before accepting Stop evidence again.
        checkpoint.resumedAssistantOffset = null;
      } else if (checkpoint.resumedAssistantOffset === null && row?.type === 'assistant') {
        checkpoint.resumedAssistantOffset = line.start;
      }
      const hookProgress = row?.type === 'progress' && eventOf(row) !== 'SessionEnd';
      const closePending = checkpoint.pendingMaxTokens && !((TERMINAL_CONTEXT_METADATA.has(row?.type) || hookProgress)
        && (row.sessionId === undefined || row.sessionId === source.sessionId));
      const contextFloor = Math.max(closePending ? line.start : checkpoint.committedOffset, checkpoint.nativeStopOffset ?? 0);
      // A pending seal is settled by the first row after the closure that is not lifecycle plumbing:
      // that row opens the next Turn, so whatever the older build stamped in between — including the
      // StopFailure — describes the Turn the closure ended, and nothing past this row may join it.
      if (checkpoint.pendingSeal != null && (!row || !isControlTailRow(row))) {
        if (!await finishTurn('last-prompt')) return records;
      }
      // Keep a possible tool reply with its user until SQLite proves a
      // separate image prompt. Other established boundaries can close now.
      if ((nativePrompt || closePending || (candidate && !candidate.awaitingToolReply)) && checkpoint.hasUser) {
        if (!await finishTurn(closePending ? 'last-prompt' : 'next-prompt', line.start)) return records;
      }
      const image = candidate && await this.cnImagePrompt(source, contexts, checkpoint, line, stat, candidate);
      if (candidate && checkpoint.cnImageSubmit) {
        this.rememberTurnEvidence(checkpoint, value);
        this.applyTerminalWitnesses(checkpoint, contexts, true);
        this.remember(source.key, value);
        return records;
      }
      if (image && checkpoint.hasUser && !await finishTurn('next-prompt', line.start)) return records;
      const prompt = nativePrompt || image;
      if (line.quarantine) this.quarantine(source, checkpoint, line, line.quarantine);
      if (eventOf(row) === 'Stop' || eventOf(row) === 'StopFailure') checkpoint.nativeStopOffset = line.end;
      // Stop at the exact prompt awaiting a later page. A CLI turn sharing
      // the file can proceed, and the preceding turn can release its notices.
      if (moreAppTurns && prompt && typeof row.requestSetId === 'string' && row.requestSetId
        && !contexts.some(item => item.appDatabase && item.requestSetId === row.requestSetId)
        && await this.hasUnreadAppTurns(source.sessionId, [row.requestSetId])) break;
      if (repositoryScoped && row?.type === 'workspace-directories') {
        checkpoint.workspaceRoots = row.sessionId === source.sessionId ? qoderWorkspaceRoots(row.directories) ?? null : null;
      }
      if (repositoryScoped && row?.type === 'worktree-state') {
        checkpoint.worktree = nativeWorktree(row, source.sessionId);
      }
      if (prompt && checkpoint.activeStart === null) {
        // In an already indexed transcript, a new prompt may be appended
        // before the next external Stop observation. Do not consume it.
        if (repositoryScoped && line.start >= lastStopOffset) break;
        checkpoint.activeStart = line.start;
        checkpoint.contextFloor = contextFloor;
        if (image) {
          checkpoint.activeRequestSetId = image.requestSetId;
          checkpoint.cnImagePromptAt = Date.parse(image.timestamp);
          value.rows.push(image);
        } else if (submit && row.sessionId === source.sessionId && !row.isSidechain && !row.requestSetId
          && isIdeTranscript(row, [row])) {
          checkpoint.cnImageSubmitId = submit.id;
        }
        if (repositoryScoped) {
          checkpoint.activeWorkspaceRoots = checkpoint.workspaceRoots;
          checkpoint.activeWorktree = checkpoint.worktree;
        }
        value.start = line.start;
      }
      if (checkpoint.activeStart !== null) {
        // Rows past the closure still name the ending, but they are not part of the answer.
        if (row && !checkpoint.turnTruncated && checkpoint.pendingSeal == null) {
          const reason = value.rows.length >= MAX_TURN_RECORDS ? 'turn-record-limit'
            : value.bytes + line.bytes > this.maxTurnBytes ? 'turn-byte-limit' : null;
          if (reason) {
            checkpoint.turnTruncated = true;
            checkpoint.retainedEnd = line.start;
            this.quarantine(source, checkpoint, line, reason);
          } else {
            value.rows.push(row);
            value.bytes += line.bytes;
            if (row.type === 'assistant' && checkpoint.hasAssistant === false) checkpoint.hasAssistant = true;
          }
        }
        if (prompt) checkpoint.hasUser = true;
        if (!repositoryScoped && row && this.links.calls(source, row).length) {
          await this.prepareWork(source, checkpoint, value.rows.find(isRealUserPrompt));
          this.links.register(source, checkpoint, row);
          checkpoint.traceContextLocked = true;
        }
        if ((eventOf(row) === 'Stop' && checkpoint.resumedAssistantOffset !== null)
          || eventOf(row) === 'StopFailure' || (row && hasQoderCnTerminalMarker([], [row]))) {
          if (!checkpoint.terminal) checkpoint.terminalAt = this.now();
          checkpoint.terminal = true;
          // Keep the failure on the turn itself: the Hook notice may already be
          // reclaimed when this range is replayed.
          if (eventOf(row) === 'StopFailure') checkpoint.nativeFailureOffset = line.end;
        }
      }
      checkpoint.offset = line.end;
      // Physical reads include lookahead. Count logical input only once the
      // cursor accepts the line, after both App and repository gates.
      if (consumed) {
        consumed.bytes += line.bytes;
        if (row || line.quarantine) {
          consumed.records++;
          consumed.maxRecordBytes = Math.max(consumed.maxRecordBytes, line.bytes);
          if (row) consumed.parseSuccessRecords++;
          else consumed.parseFailedRecords++;
        }
      }
      value.end = line.end;
      if (row?.type === 'last-prompt' && checkpoint.hasUser && !checkpoint.turnTruncated
        && (row.sessionId === undefined || row.sessionId === source.sessionId)
        && isTokenLimitResponse(value.rows.findLast(isMessage), source.sessionId)) {
        checkpoint.pendingMaxTokens = true;
        checkpoint.terminalAt = this.now();
      } else if ((row?.type === 'last-prompt' || eventOf(row) === 'SessionEnd') && checkpoint.hasUser) {
        if (row.type === 'last-prompt') {
          // Some versions append the native failure after the seal. Keep it
          // pending across scan budgets until a new turn or the actual EOF.
          checkpoint.pendingSeal = line.end;
          continue;
        }
        if (!await finishTurn('session-end')) return records;
      }
      if (turns >= MAX_TURNS_PER_CYCLE || records.length >= 4096 || this.stopped || (repositoryScoped && this.remainingBytes <= 0)) break;
    }
    if (checkpoint.activeStart !== null && checkpoint.pendingSeal != null && checkpoint.offset === stat.size) {
      const through = closeOffset();
      const id = checkpoint.activeRequestSetId ?? value.rows.find(isRealUserPrompt)?.requestSetId;
      if (!hasNativeTerminalOutcome(value.rows) && !this.terminalWitness(checkpoint, contexts, through, id)) {
        // Metadata after last-prompt proves no more than a bare seal. Allow
        // the same bounded settling window for a late failure in both cases.
        delete checkpoint.pendingSeal;
        if (!checkpoint.terminal) checkpoint.terminalAt = this.now();
        checkpoint.terminal = true;
        checkpoint.provisionalSeal = true;
      } else if (!await finishTurn('last-prompt', through)) {
        return records;
      }
    }
    // Some native versions write neither last-prompt nor an assistant terminal
    // flag. The real Stop observation supplies that fact, while the collector
    // still waits for a stable native tail before it closes the turn.
    if (checkpoint.pendingLine && checkpoint.pendingLine.position - checkpoint.pendingLine.start > this.maxTurnBytes) {
      if (checkpoint.hasUser) checkpoint.incomplete = true;
      this.report(source.key, 'record-byte-limit');
    }
    this.rememberTurnEvidence(checkpoint, value);
    this.applyTerminalWitnesses(checkpoint, contexts);
    if (checkpoint.activeStart !== null && checkpoint.sealedBoundary && checkpoint.offset === stat.size) {
      if (!await finishTurn('next-prompt-backfill')) return records;
    }
    if (checkpoint.activeStart !== null && checkpoint.terminal && checkpoint.offset === stat.size) {
      if (checkpoint.stableSize !== stat.size || checkpoint.stableMtime !== stat.mtimeMs) {
        checkpoint.stableSize = stat.size;
        checkpoint.stableMtime = stat.mtimeMs;
        checkpoint.stableAt = this.now();
      } else if (this.now() - checkpoint.stableAt >= this.stableMs
        && this.now() - (checkpoint.terminalAt ?? checkpoint.stableAt) >= this.settleMs) {
        const terminalSource = checkpoint.pendingMaxTokens || checkpoint.provisionalSeal ? 'last-prompt' : 'stable-terminal-eof';
        if (!await finishTurn(terminalSource)) return records;
      }
    }
    if (checkpoint.activeStart !== null) this.emitInvokes(source, contexts, checkpoint, value, records, checkpoint.offset);
    this.remember(source.key, value);
    return records;
  }
}
