import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { contentHash } from '../../utils/content-hash.js';
import { createLogger } from '../../utils/logger.js';
import { hasPendingUpstreamTurn, readUpstreamSession, readUpstreamTurn, type UpstreamCarrier } from '../../../assets/hooks/shared/upstream-ingress.mjs';

const logger = createLogger('correlation-store');

interface TurnRecord {
  type: 'turn';
  contentHash?: string;
  contentPrefix?: string;
  traceparent: string;
  tracestate?: string;
}

interface SessionRecord {
  type: 'session';
  traceparent: string;
  tracestate?: string;
}

interface SessionState {
  mtimeMs: number;
  turns: TurnRecord[];
  sessions: SessionRecord[];
  /** Indices already consumed (consume-once), preserved across file re-reads. */
  consumedTurns: Set<number>;
  /** Native turn -> record, allowing checkpoint replay to recover its own claim. */
  resolvedTurns: Map<string, number>;
  sessionConsumed: boolean;
  /** contentHash -> ascending turn indices, for O(1) exact-match lookup. */
  hashIndex: Map<string, number[]>;
  /** contentHash -> next bucket position to consider (skips consumed prefix). */
  hashCursor: Map<string, number>;
  /** Wall-clock of the last access; used to evict idle sessions. */
  lastAccessMs: number;
}

function buildHashIndex(turns: TurnRecord[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  for (let i = 0; i < turns.length; i += 1) {
    const h = turns[i].contentHash;
    if (h === undefined) continue;
    const bucket = index.get(h);
    if (bucket) bucket.push(i);
    else index.set(h, [i]);
  }
  return index;
}

function safeName(value: string): string {
  return path.basename(String(value)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown';
}

/**
 * Reads upstream-context correlation records written to
 * `${dataDir}/acp-correlate/<sessionId>.jsonl`:
 *   - `turn`    records (adapter, per prompt): matched by content, consume-once.
 *   - `session` records (env hook, first turn): applied to a session's first turn.
 *
 * State is per-session and lazily (re)loaded by mtime. Atomic disk claims keep
 * consume-once semantics across collector restarts and idle-state eviction.
 * In-memory cursors avoid rechecking claims within one collector incarnation.
 */
export class CorrelationStore {
  private readonly dir: string;
  private readonly states = new Map<string, SessionState>();

  constructor(correlateDir: string) {
    this.dir = correlateDir;
  }

  private sessionConsumedPath(sessionId: string): string {
    return path.join(this.dir, `${safeName(sessionId)}.session-context.done`);
  }

  private isSessionConsumedOnDisk(sessionId: string): boolean {
    try {
      return fs.statSync(this.sessionConsumedPath(sessionId)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Atomically claim the session-level context across collector processes.
   * EEXIST means another collector (or an earlier collector incarnation) has
   * already applied it. Other I/O failures remain fail-open after a warning.
   */
  private claimSessionContext(sessionId: string): boolean {
    try {
      fs.writeFileSync(
        this.sessionConsumedPath(sessionId),
        JSON.stringify({ sessionId, ts: new Date().toISOString() }),
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
      logger.warn('failed to persist session context consumption', {
        sessionId,
        error: String(err),
      });
      return true;
    }
  }

  private claimTurnContext(
    sessionId: string, index: number, record: TurnRecord, turnId?: string,
  ): { claimed: boolean; turnId?: string } {
    // Include record identity so replacing a file does not make a new context
    // collide with an old claim at the same append-only position. No prompt
    // text or upstream credentials are copied into the marker or its name.
    const identity = { type: record.type, contentHash: record.contentHash, contentPrefix: record.contentPrefix, traceparent: record.traceparent };
    const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const marker = path.join(this.dir, `${safeName(sessionId)}.turn-context-${index}-${digest}.done`);
    const temporary = path.join(this.dir, `.turn-claim-${randomUUID()}.tmp`);
    try {
      // Publish a complete owner atomically. A collector crash between create
      // and write must not leave an empty claim that loses a replayed turn.
      fs.writeFileSync(temporary, JSON.stringify({ turnId }), { flag: 'wx', mode: 0o600 });
      fs.linkSync(temporary, marker);
      return { claimed: true, turnId };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        try {
          const owner = JSON.parse(fs.readFileSync(marker, 'utf8')).turnId;
          return { claimed: !!turnId && owner === turnId, turnId: typeof owner === 'string' ? owner : undefined };
        } catch {
          return { claimed: false };
        }
      }
      logger.warn('failed to persist turn context consumption', {
        sessionId, index, error: String(err),
      });
      return { claimed: true, turnId }; // I/O failure must not block collection.
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* absent or left for retention */ }
    }
  }

  private load(sessionId: string): SessionState | null {
    const file = path.join(this.dir, `${safeName(sessionId)}.jsonl`);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      const session = readUpstreamSession(this.dir, sessionId);
      if (!session) return null;
      stat = fs.statSync(path.join(this.dir, `${safeName(sessionId)}.env.lock`));
    }

    const existing = this.states.get(sessionId);
    if (existing && existing.mtimeMs === stat.mtimeMs) {
      existing.lastAccessMs = Date.now();
      return existing;
    }

    const turns: TurnRecord[] = [];
    const sessions: SessionRecord[] = [];
    try {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let rec: unknown;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        const r = rec as Record<string, unknown>;
        if (r.type === 'turn' && typeof r.traceparent === 'string') {
          turns.push({
            type: 'turn',
            contentHash: typeof r.contentHash === 'string' ? r.contentHash : undefined,
            contentPrefix: typeof r.contentPrefix === 'string' ? r.contentPrefix : undefined,
            traceparent: r.traceparent,
            ...(typeof r.tracestate === 'string' ? { tracestate: r.tracestate } : {}),
          });
        } else if (r.type === 'session' && typeof r.traceparent === 'string') {
          sessions.push({ type: 'session', traceparent: r.traceparent, ...(typeof r.tracestate === 'string' ? { tracestate: r.tracestate } : {}) });
        }
      }
      if (sessions.length === 0) {
        const recovered = readUpstreamSession(this.dir, sessionId);
        if (recovered) sessions.push({ type: 'session', ...recovered });
      }
    } catch (err) {
      logger.warn('failed to read correlation file', { sessionId, error: String(err) });
      const recovered = readUpstreamSession(this.dir, sessionId);
      if (!recovered) return existing ?? null;
      sessions.push({ type: 'session', ...recovered });
    }

    const state: SessionState = {
      mtimeMs: stat.mtimeMs,
      turns,
      sessions,
      consumedTurns: existing?.consumedTurns ?? new Set<number>(),
      resolvedTurns: existing?.resolvedTurns ?? new Map<string, number>(),
      sessionConsumed: existing?.sessionConsumed ?? this.isSessionConsumedOnDisk(sessionId),
      // Rebuilt on every (re)read; indices are stable (append-only file), and
      // cursors re-derive from consumedTurns on first use, so a reset is safe.
      hashIndex: buildHashIndex(turns),
      hashCursor: new Map<string, number>(),
      lastAccessMs: Date.now(),
    };
    this.states.set(sessionId, state);
    return state;
  }

  /**
   * Resolve a per-turn upstream traceparent by matching the collected user text
   * against turn records. Exact `contentHash` matches take precedence and are
   * looked up via a per-hash index (O(1) amortized, so a session with many
   * turns stays linear overall instead of O(turns^2)); `contentPrefix` is a
   * fallback used only when no exact record matches (covers agents that rewrite
   * the prompt, e.g. appending `@file`). Both consume the lowest unconsumed
   * matching record in file order. An optional producer hash uses the same raw
   * UTF-8 algorithm before display truncation. Null if no match.
   */
  resolveTurn(sessionId: string, collectedText: string, turnId?: string, collectedHash?: string): string | null {
    return this.resolveTurnContext(sessionId, collectedText, turnId, collectedHash)?.traceparent ?? null;
  }

  resolveNativeTurn(agentId: string, sessionId: string, nativeTurnId: string): UpstreamCarrier | null {
    return readUpstreamTurn(this.dir, agentId, sessionId, nativeTurnId);
  }

  isNativeBindingPending(agentId: string, sessionId: string): boolean {
    return hasPendingUpstreamTurn(this.dir, agentId, sessionId);
  }

  resolveTurnContext(sessionId: string, collectedText: string, turnId?: string, collectedHash?: string): UpstreamCarrier | null {
    const state = this.load(sessionId);
    if (!state || state.turns.length === 0) return null;
    const resolved = turnId ? state.resolvedTurns.get(turnId) : undefined;
    if (resolved !== undefined) return state.turns[resolved];

    // Exact path: advance the hash bucket cursor past already-consumed entries
    // (a bucket entry may have been consumed via the prefix fallback), then take
    // the first unconsumed index.
    const hash = collectedHash && /^[0-9a-f]{16}$/.test(collectedHash)
      ? collectedHash : contentHash(collectedText);
    const bucket = state.hashIndex.get(hash);
    if (bucket) {
      let c = state.hashCursor.get(hash) ?? 0;
      while (c < bucket.length) {
        const idx = bucket[c++];
        if (state.consumedTurns.has(idx)) continue;
        state.consumedTurns.add(idx);
        const claim = this.claimTurnContext(sessionId, idx, state.turns[idx], turnId);
        if (claim.turnId) state.resolvedTurns.set(claim.turnId, idx);
        if (!claim.claimed) continue;
        state.hashCursor.set(hash, c);
        return state.turns[idx];
      }
      state.hashCursor.set(hash, c);
    }

    // Prefix fallback: lowest unconsumed turn whose contentPrefix the collected
    // text starts with. Linear in turns, but only reached when the exact lookup
    // misses (prompt-rewrite turns are the minority).
    for (let i = 0; i < state.turns.length; i += 1) {
      if (state.consumedTurns.has(i)) continue;
      const t = state.turns[i];
      if (t.contentPrefix !== undefined && t.contentPrefix.length > 0 && collectedText.startsWith(t.contentPrefix)) {
        state.consumedTurns.add(i);
        const claim = this.claimTurnContext(sessionId, i, t, turnId);
        if (claim.turnId) state.resolvedTurns.set(claim.turnId, i);
        if (!claim.claimed) continue;
        return t;
      }
    }
    return null;
  }

  /**
   * Resolve the session-level (env) traceparent, consumed once per session.
   * Intended to be applied only to the session's first collected turn.
   */
  resolveSessionFirst(sessionId: string): string | null {
    return this.resolveSessionContext(sessionId)?.traceparent ?? null;
  }

  resolveSessionContext(sessionId: string): UpstreamCarrier | null {
    const state = this.load(sessionId);
    if (!state || state.sessions.length === 0 || state.sessionConsumed) return null;
    state.sessionConsumed = true;
    if (!this.claimSessionContext(sessionId)) return null;
    return state.sessions[0];
  }

  /**
   * Consume a session-level fallback without returning it. A first-turn ACP
   * record has higher priority, but the environment context must still expire
   * with that first turn so a collector restart cannot apply it later.
   */
  markSessionConsumed(sessionId: string): void {
    const state = this.load(sessionId);
    if (!state || state.sessions.length === 0 || state.sessionConsumed) return;
    state.sessionConsumed = true;
    this.claimSessionContext(sessionId);
  }

  /**
   * Whether a correlation file currently exists for the session. Callers use
   * this to avoid waiting/retrying for records that were never written (the
   * common case when linking is enabled but no adapter/env produced records) —
   * the adapter writes the record when it sends the prompt, so by collection
   * time the file exists if it ever will.
   */
  hasSession(sessionId: string): boolean {
    try {
      return fs.statSync(path.join(this.dir, `${safeName(sessionId)}.jsonl`)).isFile();
    } catch {
      return readUpstreamSession(this.dir, sessionId) !== null;
    }
  }

  /**
   * A captured OpenCode delegation already has its exact native TOOL parent,
   * but its local trace ID precedes collector-side upstream resolution. Store
   * the chosen traceparent once under that local ID so a child read after a
   * collector restart can follow the same external trace. The normal ACP
   * retention job expires these identity-only files.
   */
  readOpenCodeTraceContext(localTraceId: string): string | undefined {
    if (!/^[0-9a-f]{32}$/.test(localTraceId)) return;
    try {
      return fs.readFileSync(path.join(this.dir, `opencode-${localTraceId}.trace-context`), 'utf8');
    } catch { return; }
  }

  rememberOpenCodeTraceContext(localTraceId: string, traceparent: string): string {
    if (!/^[0-9a-f]{32}$/.test(localTraceId)) return traceparent;
    const file = path.join(this.dir, `opencode-${localTraceId}.trace-context`);
    const temporary = path.join(this.dir, `.opencode-context-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, traceparent, { flag: 'wx', mode: 0o600 });
      fs.linkSync(temporary, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return this.readOpenCodeTraceContext(localTraceId) ?? traceparent;
      logger.warn('failed to retain OpenCode upstream trace context', { error: String(err) });
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* absent or left for retention */ }
    }
    return traceparent;
  }

  /**
   * Drop in-memory state for sessions not accessed since `cutoffMs`. Called
   * periodically (same cadence/TTL as file cleanup) so the per-session maps do
   * not grow unbounded in a long-running daemon. Returns the number evicted.
   */
  pruneIdle(cutoffMs: number): number {
    let evicted = 0;
    for (const [sessionId, state] of this.states) {
      if (state.lastAccessMs < cutoffMs) {
        this.states.delete(sessionId);
        evicted += 1;
      }
    }
    return evicted;
  }
}
