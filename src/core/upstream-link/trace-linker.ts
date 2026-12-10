import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { createLogger } from '../../utils/logger.js';
import type { CorrelationStore } from './correlation-store.js';
import { trace } from '@opentelemetry/api';
import { extractUpstreamContext } from './w3c-context.js';
import type { UpstreamCarrier } from '../../../assets/hooks/shared/upstream-ingress.mjs';

const logger = createLogger('trace-linker');

const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);
const MAX_OPENCODE_TRACE_CONTEXTS = 4096;
export const UPSTREAM_CORRELATION_HASH_FIELD = 'agent.pilot.correlation.content_hash';

interface ResolveState {
  resolved: boolean;
  traceId?: string;
  parentSpanId?: string;
  carrier?: UpstreamCarrier;
}

interface TraceLinkerOptions {
  /** Retry count when an `other` event misses (record may be slightly late). */
  retries?: number;
  retryDelayMs?: number;
}

function sessionKey(entry: AgentActivityEntry): string {
  return JSON.stringify([entry['gen_ai.agent.type'] ?? '', entry['gen_ai.session.id']]);
}

function nativeTurnId(entry: AgentActivityEntry): string | undefined {
  const value = entry['agent.pilot.correlation.native_turn_id'];
  return typeof value === 'string' && value ? value : undefined;
}

/** Parse the traceparent string persisted for a retained OpenCode root. */
function parseTraceparent(tp: string): { traceId: string; spanId: string } | null {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(tp.trim());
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
    if ((msg as Record<string, JsonValue>).role !== 'user') continue;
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
 * `other` event carrying user input or a model request with an exact native
 * identity can trigger resolution. Metadata-only events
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
  private readonly openCodeTraceContexts = new Map<string, { traceId: string; spanId: string }>();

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
      if (!sessionId || !turnId || hasDelegatedParent(entry)) continue;
      const key = sessionKey(entry);
      this.sessionLastAccess.set(key, Date.now());
      if (!this.firstTurnBySession.has(key)) {
        this.firstTurnBySession.set(key, turnId);
      }
    }

    // Resolve before applying, so leading metadata/LLM events in this batch
    // cannot escape with the local trace id or prematurely claim an env fallback.
    const inputEntries = new Set<AgentActivityEntry>();
    for (const entry of entries) {
      if (entry['event.name'] !== 'other' || (!extractUserText(entry) && !extractInputHash(entry) && !nativeTurnId(entry))) continue;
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
      const root = this.readOpenCodeRoot(local);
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
    if (!sessionId || !turnId || hasDelegatedParent(entry) || hasLockedQoderContext(entry)) return;

    const key = `${sessionKey(entry)}|${turnId}`;
    const cached = this.cache.get(key);
    if (cached && (cached.resolved || cacheMisses)) {
      if (cached.resolved) this.apply(entry, cached);
      return; // already resolved or already attempted (miss)
    }

    const isInput = entry['event.name'] === 'other';
    const nativeId = nativeTurnId(entry);
    if (!isInput && (entry['event.name'] !== 'llm.request' || !nativeId)) return;

    const text = isInput ? extractUserText(entry) : '';
    const hash = isInput ? extractInputHash(entry) : undefined;
    // Metadata is not evidence of a user input, including for session fallback.
    if (!text && !hash && !nativeId) return;
    const isFirstTurn = this.firstTurnBySession.get(sessionKey(entry)) === turnId;
    const agentId = entry['gen_ai.agent.type'];
    const local = agentId === 'opencode' && typeof entry.trace_id === 'string'
      ? entry.trace_id : undefined;
    const retainedRoot = local && this.store.hasSession(sessionId) ? this.readOpenCodeRoot(local) : undefined;
    // An exact native binding or a text/hash match yields a W3C carrier
    // (traceparent + tracestate); a retained OpenCode root already resolved it.
    const exact = !retainedRoot && typeof agentId === 'string' && nativeId
      ? await this.resolveNativeWithRetry(agentId, sessionId, nativeId) : null;
    const carrier = exact
      ?? (retainedRoot || !(text || hash) ? null : await this.resolveWithRetry(sessionId, text, isFirstTurn, turnId, hash));
    if (exact && isFirstTurn) this.store.markSessionConsumed(sessionId);

    if (!carrier && !retainedRoot) {
      if (isInput && cacheMisses) this.cache.set(key, { resolved: false });
      return;
    }
    const context = carrier ? extractUpstreamContext(carrier) : undefined;
    const extracted = context && trace.getSpanContext(context);
    const parsed = retainedRoot ?? (extracted ? { traceId: extracted.traceId, spanId: extracted.spanId } : null);
    if (!parsed) {
      if (cacheMisses) this.cache.set(key, { resolved: false });
      return;
    }
    if (local && carrier) {
      const remembered = parseTraceparent(this.store.rememberOpenCodeTraceContext(local, carrier.traceparent));
      if (remembered) this.cacheOpenCodeRoot(local, remembered);
    }
    const state: ResolveState = {
      resolved: true,
      traceId: parsed.traceId,
      parentSpanId: parsed.spanId,
      ...(carrier ? { carrier } : {}),
    };
    this.cache.set(key, state);
    this.apply(entry, state);
  }

  private async resolveNativeWithRetry(agentId: string, sessionId: string, nativeTurnId: string): Promise<UpstreamCarrier | null> {
    let carrier = this.store.resolveNativeTurn(agentId, sessionId, nativeTurnId);
    if (carrier || !this.store.isNativeBindingPending(agentId, sessionId)) return carrier;
    for (let attempt = 0; !carrier && attempt < this.retries; attempt += 1) {
      await sleep(this.retryDelayMs);
      carrier = this.store.resolveNativeTurn(agentId, sessionId, nativeTurnId);
    }
    return carrier;
  }

  private cacheOpenCodeRoot(localTraceId: string, parsed: { traceId: string; spanId: string }): void {
    this.openCodeTraceContexts.set(localTraceId, parsed);
    if (this.openCodeTraceContexts.size > MAX_OPENCODE_TRACE_CONTEXTS) {
      const oldest = this.openCodeTraceContexts.keys().next().value;
      if (oldest !== undefined) this.openCodeTraceContexts.delete(oldest);
    }
  }

  private readOpenCodeRoot(localTraceId: string): { traceId: string; spanId: string } | undefined {
    const cached = this.openCodeTraceContexts.get(localTraceId);
    if (cached) return cached;
    const tp = this.store.readOpenCodeTraceContext(localTraceId);
    const parsed = tp ? parseTraceparent(tp) : null;
    if (parsed) this.cacheOpenCodeRoot(localTraceId, parsed);
    return parsed ?? undefined;
  }

  private async resolveWithRetry(sessionId: string, text: string, isFirstTurn: boolean, turnId: string, hash?: string): Promise<UpstreamCarrier | null> {
    // No correlation file for this session → nothing was written for it, so there
    // is nothing to wait for. Short-circuit to avoid burning the retry budget
    // (retries × retryDelayMs) on the hot path — the common case when linking is
    // enabled but the adapter/env has not produced records.
    if (!this.store.hasSession(sessionId)) return null;

    // Text or a producer-supplied pre-truncation hash identifies a real input.
    if (text || hash) {
      // Turn-level record keeps priority through all retries (record may be slightly late).
      for (let attempt = 0; attempt <= this.retries; attempt += 1) {
        const turnTp = this.store.resolveTurnContext(sessionId, text, turnId, hash);
        if (turnTp) {
          if (isFirstTurn) this.store.markSessionConsumed(sessionId);
          return turnTp;
        }
        if (attempt < this.retries) await sleep(this.retryDelayMs);
      }
    }
    // Session-level (env) is the final fallback, first turn only.
    if (isFirstTurn) return this.store.resolveSessionContext(sessionId);
    return null;
  }

  /**
   * Drop cached state for sessions not touched since `cutoffMs`, keeping the
   * per-session/per-turn maps bounded in a long-running daemon. Also prunes the
   * underlying store. Called on the retention cadence with the same TTL.
   */
  pruneIdle(cutoffMs: number): void {
    // Disk expiry is authoritative for OpenCode's local-to-upstream mapping.
    this.openCodeTraceContexts.clear();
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
    if (state.carrier) {
      entry['agent.pilot.upstream.traceparent'] = state.carrier.traceparent;
      if (state.carrier.tracestate) entry['agent.pilot.upstream.tracestate'] = state.carrier.tracestate;
      else delete entry['agent.pilot.upstream.tracestate'];
    }
    if (entry['event.name'] === 'other' && state.parentSpanId) {
      entry.parent_span_id = state.parentSpanId;
    }
  }
}
