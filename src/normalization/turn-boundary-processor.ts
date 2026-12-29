import type { AgentActivityEntry } from '../types/index.js';
import { normalizeAgentType } from '../utils/agent-type-normalize.js';

const MAX_TRACKED_TURNS = 4_096;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const TERMINAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'cancelled', 'error']);
// Pi retries a failed model attempt inside the same turn: 'error' is an
// attempt outcome, never the turn boundary. Natural stop/abort close a turn;
// a terminal failure relies on the plugin's explicit gen_ai.turn.end marker.
const PI_TERMINAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'cancelled']);

interface TrackedTurn {
  started: boolean;
  ended: boolean;
  updatedAt: number;
}

/**
 * Fill-only turn boundary enrichment shared by every canonical Agent input.
 *
 * The processor deliberately mutates only `gen_ai.turn.start/end`. Existing
 * markers stay authoritative, records are never reordered or synthesized, and
 * records without a reliable turn.id are left untouched. Tracking is bounded
 * and process-local so enrichment never participates in input checkpoints.
 */
export class TurnBoundaryProcessor {
  private readonly turns = new Map<string, TrackedTurn>();

  checkpoint(entries: AgentActivityEntry[]): () => void {
    const previous = new Map<string, TrackedTurn | undefined>();
    for (const entry of entries) {
      const key = turnKey(entry);
      if (!key || previous.has(key)) continue;
      const tracked = this.turns.get(key);
      previous.set(key, tracked && { ...tracked });
    }
    return () => {
      for (const [key, tracked] of previous) {
        if (tracked) this.turns.set(key, tracked);
        else this.turns.delete(key);
      }
    };
  }

  enrich(entries: AgentActivityEntry[]): void {
    if (entries.length === 0) return;

    const grouped = new Map<string, AgentActivityEntry[]>();
    for (const entry of entries) {
      if (entry['gen_ai.agent.scope'] === 'subagent'
        && normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) !== 'codex') continue;
      if (entry['event.name'] === 'gen_ai.agent.invoke' || entry['event.name'] === 'gen_ai.agent.result') continue;
      const key = turnKey(entry);
      if (!key) continue;
      const group = grouped.get(key);
      if (group) group.push(entry);
      else grouped.set(key, [entry]);
    }
    if (grouped.size === 0) return;

    const now = Date.now();
    for (const [key, turnEntries] of grouped) {
      const tracked = this.turns.get(key) ?? {
        started: false,
        ended: false,
        updatedAt: now,
      };

      // Inspect the complete batch before filling anything. Producers may put
      // an explicit start marker after the first record; a single-pass fill
      // would create a duplicate marker.
      if (turnEntries.some(entry => hasOwnBoundary(entry, 'gen_ai.turn.start'))) {
        tracked.started = true;
      }
      if (turnEntries.some(entry => hasOwnBoundary(entry, 'gen_ai.turn.end'))) {
        tracked.ended = true;
      }

      // These inputs persist prompt emission with their native cursor. A
      // fresh processor can first see a restored suffix, not a new turn.
      const type = normalizeAgentType(String(turnEntries[0]['gen_ai.agent.type'] ?? ''));
      const ownsStart = type === 'codex' || (type === 'claude-code'
        && turnEntries[0]['agent.claude-code.collection'] === 'transcript-v1');
      if (!tracked.started && !ownsStart) {
        turnEntries[0]['gen_ai.turn.start'] = true;
        tracked.started = true;
      }

      if (!tracked.ended) {
        const terminal = [...turnEntries].reverse().find(isTerminalTurnEntry);
        if (terminal) {
          terminal['gen_ai.turn.end'] = true;
          tracked.ended = true;
        }
      }

      tracked.updatedAt = now;
      this.turns.set(key, tracked);
    }

    this.compact(now);
  }

  private compact(now: number): void {
    for (const [key, turn] of this.turns) {
      if (now - turn.updatedAt > STATE_TTL_MS) this.turns.delete(key);
    }
    if (this.turns.size <= MAX_TRACKED_TURNS) return;

    const overflow = [...this.turns.entries()]
      .sort((left, right) => left[1].updatedAt - right[1].updatedAt)
      .slice(0, this.turns.size - MAX_TRACKED_TURNS);
    for (const [key] of overflow) this.turns.delete(key);
  }
}

/** Agent-aware terminal signal used only for additive boundary enrichment. */
export function isTerminalTurnEntry(entry: AgentActivityEntry): boolean {
  if (entry['gen_ai.agent.type'] === 'dsh' && entry['gen_ai.agent.parent.id']) return entry['gen_ai.turn.end'] === true;
  if (entry['gen_ai.agent.scope'] === 'subagent'
    && normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) !== 'codex') return false;
  if (entry['gen_ai.turn.end'] === true) return true;

  const agentType = normalizeAgentType(String(entry['gen_ai.agent.type'] ?? ''));
  // DSH settles a failed model attempt before deciding whether to retry.
  if (agentType === 'dsh' && entry['event.name'] === 'llm.response' && entry['error.type']) return false;
  // Codex stamps interrupted status on every record of an aborted turn.
  // Only its explicit native end marker closes a turn split across batches.
  if (agentType === 'codex') return false;
  if (agentType === 'claude-code' && entry['agent.claude-code.collection'] === 'transcript-v1') return false;
  if (agentType === 'hermes' && entry['agent.hermes.collection'] === 'realtime-v1') {
    // An individual API stop/error is not the end of a retry/tool turn. The
    // incremental producer owns the explicit lifecycle marker, even when the
    // response and marker arrive in different input batches.
    return false;
  }
  if (agentType === 'openclaw') {
    // A fixed-session cron execution can contain multiple llm_output hooks
    // during fallback. Its producer owns the outer cron_finished boundary.
    if (entry['agent.openclaw.collection'] === 'cron-lifecycle-v1') return false;
    return entry['agent.openclaw.hook'] === 'llm_output';
  }
  if (agentType === 'trae-agent') {
    // trae-agent trajectories are polled incrementally while the run is still
    // in progress, and an intermediate step can carry a natural
    // finish_reason='stop' (the model returned plain text mid-run) before a
    // later task_done step. The converter stamps gen_ai.turn.end only on the
    // finalized last step (handled by the explicit check above), so never
    // derive the boundary from finish_reason here — doing so would mark an
    // intermediate step as the turn end during partial polling.
    return false;
  }
  if (agentType === 'pi-coding-agent') {
    // Pi retries a failed attempt within the same turn, so 'error' must not
    // be a terminal signal: otherwise an error batch that arrives before the
    // successful stop would be marked as the turn end while a combined batch
    // marks stop. Keep JSONL and OTLP consistent with the flusher: only a
    // natural stop/abort closes the turn; a terminal failure closes it via the
    // plugin's explicit gen_ai.turn.end marker (handled above).
    const reasons = entry['gen_ai.response.finish_reasons'];
    return Array.isArray(reasons)
      && reasons.some(reason => typeof reason === 'string' && PI_TERMINAL_FINISH_REASONS.has(reason));
  }

  const reasons = entry['gen_ai.response.finish_reasons'];
  return Array.isArray(reasons)
    && reasons.some(reason => typeof reason === 'string' && TERMINAL_FINISH_REASONS.has(reason));
}

function turnKey(entry: AgentActivityEntry): string | undefined {
  const turnId = nonEmptyString(entry['gen_ai.turn.id']);
  if (!turnId) return undefined;
  const agentType = normalizeAgentType(nonEmptyString(entry['gen_ai.agent.type']) ?? 'unknown');
  const sessionId = nonEmptyString(entry['gen_ai.session.id']) ?? '';
  // Hermes journal and trace buffers isolate user/session/turn. Do not let a
  // boundary observed for one user suppress another user's start marker.
  if (agentType === 'hermes') return JSON.stringify([agentType, entry['user.id'] ?? null, sessionId, turnId]);
  return `${agentType}\u0000${sessionId}\u0000${turnId}`;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function hasOwnBoundary(
  entry: AgentActivityEntry,
  field: 'gen_ai.turn.start' | 'gen_ai.turn.end',
): boolean {
  return Object.prototype.hasOwnProperty.call(entry, field);
}
