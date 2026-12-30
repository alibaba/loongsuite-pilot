import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { createLogger } from '../../utils/logger.js';
import { isHermesAuxiliary } from '../../normalization/hermes-auxiliary.js';
import type { CorrelationStore, TraceContextAgent } from './correlation-store.js';

const logger = createLogger('trace-linker');

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);
const MAX_TRACE_CONTEXTS = 4096;
export const UPSTREAM_CORRELATION_HASH_FIELD = 'agent.pilot.correlation.content_hash';

interface ResolveState {
  resolved: boolean;
  traceId?: string;
  parentSpanId?: string;
}

interface TraceLinkerOptions {
  /** Retry count when an `other` event misses (record may be slightly late). */
  retries?: number;
  retryDelayMs?: number;
}

function parseTraceparent(tp: string): { traceId: string; spanId: string } | null {
  const m = TRACEPARENT_RE.exec(tp.trim());
  if (!m) return null;
  const traceId = m[1].toLowerCase();
  const spanId = m[2].toLowerCase();
  if (traceId === ZERO_TRACE || spanId === ZERO_SPAN) return null;
  return { traceId, spanId };
}

function extractUserText(entry: AgentActivityEntry): string {
  const delta = entry['gen_ai.input.messages_delta'] as JsonValue | undefined;
  if (!Array.isArray(delta)) return '';
  let text = '';
  for (const msg of delta) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const parts = (msg as Record<string, JsonValue>).parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const p = part as Record<string, JsonValue>;
      if (p.type === 'text' && typeof p.content === 'string') text += p.content;
    }
  }
  return text;
}

function extractInputHash(entry: AgentActivityEntry): string | undefined {
  const value = entry[UPSTREAM_CORRELATION_HASH_FIELD];
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) ? value : undefined;
}

function hasDelegatedParent(entry: AgentActivityEntry): boolean {
  return entry['gen_ai.agent.scope'] === 'subagent'
    && typeof entry.trace_id === 'string' && /^[0-9a-f]{32}$/.test(entry.trace_id)
    && entry.trace_id !== ZERO_TRACE
    && typeof entry.parent_span_id === 'string' && /^[0-9a-f]{16}$/.test(entry.parent_span_id)
    && entry.parent_span_id !== ZERO_SPAN;
}

function hasLockedQoderContext(entry: AgentActivityEntry): boolean {
  return entry['agent.qoder.trace_context_locked'] === true
    && typeof entry.trace_id === 'string' && /^[0-9a-f]{32}$/.test(entry.trace_id) && entry.trace_id !== ZERO_TRACE;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Stamps collected records with an upstream trace_id / parent_span_id resolved
 * from the correlation store, so `convertEventLogToTrace` reparents the turn's
 * span tree under the upstream span.
 *
 * Stateful across collect batches: a turn's events may arrive in separate
 * batches, so the resolved context is cached by (sessionId, turnId). The
 * `other` event carrying user input triggers resolution. Metadata-only events
 * can precede it: resolve input-bearing events first within each batch, then
 * stamp the whole batch without changing source order. Empty-text misses stay
 * unresolved so a later batch can still supply the input.
 *
 * Precedence: turn-level record (adapter) > session-level record (env, first
 * turn only) > existing value. On hit the record's value overrides whatever
 * trace_id the collection side generated. `gen_ai.turn.id` is never changed.
 * Valid native subagent parent contexts take precedence over file correlation.
 * Fully fail-open.
 */
export class TraceLinker {
  private readonly store: CorrelationStore;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly cache = new Map<string, ResolveState>();
  private readonly firstTurnBySession = new Map<string, string>();
  private readonly sessionLastAccess = new Map<string, number>();
  private readonly traceContexts = new Map<string, { traceId: string; spanId: string }>();

  constructor(store: CorrelationStore, opts: TraceLinkerOptions = {}) {
    this.store = store;
    this.retries = opts.retries ?? 3;
    this.retryDelayMs = opts.retryDelayMs ?? 100;
  }

  /** Pre-publication probes may leave misses open; normal output keeps the
   * established per-turn negative cache. Published native work stays pinned. */
  async stamp(entries: AgentActivityEntry[], { cacheMisses = true }: { cacheMisses?: boolean } = {}): Promise<void> {
    // Establish the first turn from source order, before the input-first pass.
    // Otherwise a later turn with text could consume the first-turn env fallback.
    for (const entry of entries) {
      const sessionId = entry['gen_ai.session.id'] as string | undefined;
      const turnId = entry['gen_ai.turn.id'] as string | undefined;
      if (!sessionId || !turnId || hasDelegatedParent(entry) || isHermesAuxiliary(entry)) continue;
      this.sessionLastAccess.set(sessionId, Date.now());
      if (!this.firstTurnBySession.has(sessionId)) {
        this.firstTurnBySession.set(sessionId, turnId);
      }
    }

    // Resolve before applying, so leading metadata/LLM events in this batch
    // cannot escape with the local trace id or prematurely claim an env fallback.
    const inputEntries = new Set<AgentActivityEntry>();
    for (const entry of entries) {
      if (entry['event.name'] !== 'other' || (!extractUserText(entry) && !extractInputHash(entry))) continue;
      inputEntries.add(entry);
      await this.tryStampEntry(entry, cacheMisses);
    }
    for (const entry of entries) {
      if (inputEntries.has(entry)) continue;
      await this.tryStampEntry(entry, cacheMisses);
    }

    // All input-bearing roots have now resolved their upstream context. Only
    // change the trace ID of delegated records: their real TOOL parent stays.
    // Cache misses only within this batch; a later batch may resolve the root.
    const missed = new Set<string>();
    for (const entry of entries) {
      const local = entry.trace_id;
      if (entry['gen_ai.agent.type'] !== 'opencode' || !hasDelegatedParent(entry)
        || typeof local !== 'string' || missed.has(local)) continue;
      const root = this.readRoot('opencode', local);
      if (root) entry.trace_id = root.traceId;
      else missed.add(local);
    }
  }

  private async tryStampEntry(entry: AgentActivityEntry, cacheMisses: boolean): Promise<void> {
    try {
      await this.stampEntry(entry, cacheMisses);
    } catch (err) {
      logger.warn('stamp entry failed (skipped)', { error: String(err) });
    }
  }

  private async stampEntry(entry: AgentActivityEntry, cacheMisses: boolean): Promise<void> {
    const sessionId = entry['gen_ai.session.id'] as string | undefined;
    const turnId = entry['gen_ai.turn.id'] as string | undefined;
    // Native delegation already identifies the real parent TOOL in its trace.
    // A separate correlation file must not detach the child or consume a claim.
    // Claude's hook TRACEPARENT can point to its internal interaction span,
    // which Pilot does not forward. Keep the native gateway trace pinned.
    if (entry['gen_ai.agent.type'] === 'claude-code' && entry['agent.claude-code.native_trace'] === true) return;
    if (!sessionId || !turnId || hasDelegatedParent(entry) || hasLockedQoderContext(entry)) return;

    const key = `${sessionId}|${turnId}`;
    const cached = this.cache.get(key);
    if (isHermesAuxiliary(entry)) {
      // Preserve the reserved local ENTRY parent even when the native turn
      // was linked upstream. Background work must never claim a user input.
      if (entry.parent_span_id && typeof entry.trace_id === 'string') {
        const root = cached ?? this.readRoot('hermes', entry.trace_id);
        if (root?.traceId) entry.trace_id = root.traceId;
      }
      return;
    }
    if (cached && (cached.resolved || cacheMisses)) {
      if (cached.resolved) this.apply(entry, cached);
      return; // already resolved or already attempted (miss)
    }

    // Other events may be metadata-only; their empty text is not a final miss.
    if (entry['event.name'] !== 'other') return;

    const text = extractUserText(entry);
    const hash = extractInputHash(entry);
    // Metadata is not evidence of a user input, including for session fallback.
    if (!text && !hash) return;
    // Check once per native input. Unlinked sessions need neither a retained
    // trace lookup nor the retry budget for a late turn record.
    if (!this.store.hasSession(sessionId)) {
      if (cacheMisses) this.cache.set(key, { resolved: false });
      return;
    }
    const isFirstTurn = this.firstTurnBySession.get(sessionId) === turnId;
    const agent = entry['gen_ai.agent.type'];
    const retain = agent === 'opencode' || (agent === 'hermes'
      && entry['agent.hermes.collection'] === 'realtime-v1' && entry['agent.hermes.hook'] === 'turn_start');
    const local = typeof entry.trace_id === 'string' ? entry.trace_id : undefined;
    const retainedRoot = retain && local ? this.readRoot(agent, local) : undefined;
    const tp = retainedRoot ? undefined : await this.resolveWithRetry(sessionId, text, isFirstTurn, turnId, hash);

    let parsed = retainedRoot ?? (tp ? parseTraceparent(tp) : null);
    if (!parsed) {
      if (cacheMisses) this.cache.set(key, { resolved: false });
      return;
    }
    if (retain && local && tp) {
      parsed = parseTraceparent(this.store.rememberTraceContext(agent, local, tp)) ?? parsed;
      this.cacheRoot(agent, local, parsed);
    }
    const state: ResolveState = { resolved: true, traceId: parsed.traceId, parentSpanId: parsed.spanId };
    this.cache.set(key, state);
    this.apply(entry, state);
  }

  private cacheRoot(agent: TraceContextAgent, localTraceId: string, parsed: { traceId: string; spanId: string }): void {
    this.traceContexts.set(`${agent}:${localTraceId}`, parsed);
    if (this.traceContexts.size > MAX_TRACE_CONTEXTS) {
      const oldest = this.traceContexts.keys().next().value;
      if (oldest !== undefined) this.traceContexts.delete(oldest);
    }
  }

  private readRoot(agent: TraceContextAgent, localTraceId: string): { traceId: string; spanId: string } | undefined {
    const cached = this.traceContexts.get(`${agent}:${localTraceId}`);
    if (cached) return cached;
    const tp = this.store.readTraceContext(agent, localTraceId);
    const parsed = tp ? parseTraceparent(tp) : null;
    if (parsed) this.cacheRoot(agent, localTraceId, parsed);
    return parsed ?? undefined;
  }

  private async resolveWithRetry(sessionId: string, text: string, isFirstTurn: boolean, turnId: string, hash?: string): Promise<string | null> {
    // Text or a producer-supplied pre-truncation hash identifies a real input.
    if (text || hash) {
      // Turn-level record keeps priority through all retries (record may be slightly late).
      for (let attempt = 0; attempt <= this.retries; attempt += 1) {
        const turnTp = this.store.resolveTurn(sessionId, text, turnId, hash);
        if (turnTp) {
          if (isFirstTurn) this.store.markSessionConsumed(sessionId);
          return turnTp;
        }
        if (attempt < this.retries) await sleep(this.retryDelayMs);
      }
    }
    // Session-level (env) is the final fallback, first turn only.
    if (isFirstTurn) return this.store.resolveSessionFirst(sessionId);
    return null;
  }

  /**
   * Drop cached state for sessions not touched since `cutoffMs`, keeping the
   * per-session/per-turn maps bounded in a long-running daemon. Also prunes the
   * underlying store. Called on the retention cadence with the same TTL.
   */
  pruneIdle(cutoffMs: number): void {
    // Disk expiry is authoritative for local-to-upstream mappings.
    this.traceContexts.clear();
    for (const [sessionId, last] of this.sessionLastAccess) {
      if (last >= cutoffMs) continue;
      this.sessionLastAccess.delete(sessionId);
      this.firstTurnBySession.delete(sessionId);
      const prefix = `${sessionId}|`;
      for (const key of this.cache.keys()) {
        if (key.startsWith(prefix)) this.cache.delete(key);
      }
    }
    this.store.pruneIdle(cutoffMs);
  }

  private apply(entry: AgentActivityEntry, state: ResolveState): void {
    if (state.traceId) entry.trace_id = state.traceId;
    if (entry['event.name'] === 'other' && state.parentSpanId) {
      entry.parent_span_id = state.parentSpanId;
    }
  }
}
