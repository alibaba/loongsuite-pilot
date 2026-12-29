import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import type { Dirent } from 'node:fs';
import type { AgentActivityEntry } from '../../types/index.js';
import { ClientType, CollectionMethod } from '../../types/index.js';
import { BaseInput, type InputOptions } from '../base/base-input.js';
import { createLogger } from '../../utils/logger.js';
import {
  appendProcessed,
  coverageCovers,
  EMPTY_COVERAGE,
  normalizeEvictedCoverageMap,
  rebuildEvictedCoverage,
} from './processed-checkpoint.js';
import type { EvictedCoverage } from './processed-checkpoint.js';
import {
  normalizeStopBoundaries,
  settledRequestIds,
} from './codebuddy-history-input.js';
import { buildCodeBuddyHistoryEvents } from './codebuddy-history-builder.js';
import type {
  CodeBuddyContentBlock,
  CodeBuddyHistoryConversation,
  CodeBuddyHistoryIndex,
  CodeBuddyHistoryMessage,
  CodeBuddyHistoryRequest,
  CodeBuddyHistoryRequestUsage,
} from './codebuddy-history-types.js';

const logger = createLogger('CodeBuddyRolloutInput');

const INITIALIZED_KEY = 'codebuddyRolloutInitialized';
const PROCESSED_KEY = 'codebuddyRolloutProcessed';
const MTIME_KEY = 'codebuddyRolloutMtime';
/**
 * Per session: exact complement coverage of the evicted processed rows —
 * the highest processed row (horizon) plus the disjoint row ranges inside
 * `[0, horizon]` that are NOT processed (gapRanges: one range per maximal
 * run of unsettled requests). Eligibility is id-set based (no
 * consumed-prefix watermark here), so without this coverage an eviction
 * made the next poll treat an emitted request as new and re-emit it — same
 * replay ralf0131 reproduced on the history input (PR #734 review
 * 2026-12-23). Unlike the previous capped range merging, the complement is
 * exact by construction and can never mark an unsettled request processed
 * (ralf0131, PR #734 review 2026-12-25); storing gaps as ranges keeps a
 * long pending prefix compact (PR #734 review 2026-12-28).
 */
const PROCESSED_COVERAGE_KEY = 'codebuddyRolloutCoverage';

/**
 * A live turn keeps appending rollout lines (reasoning deltas, messages, tool
 * calls), and the turn's own UserPromptSubmit hook boundary fires ~1s after its
 * first line lands — long before the assistant response is written. Sealing an
 * incomplete last request on that boundary would mark the request processed and
 * permanently lose the usage/output its assistant line will carry, so the last
 * request is only sealed once the rollout has been quiet this long: a finished
 * (or cancelled) run stops writing, a streaming one does not.
 */
const LAST_TURN_QUIET_MS = 15_000;

const HOOK_INPUT_ID = 'codebuddy';
const HOOK_BOUNDARIES_KEY = 'boundaries';

/**
 * Input for the CodeBuddy CLI (`codebuddy` npm package, Claude-Code lineage).
 *
 * The CLI persists every session as an append-only JSONL rollout under
 * `~/.codebuddy/projects/<cwd-slug>/<sessionId>.jsonl` — the same layout on
 * Windows, macOS and Linux (`~/.codebuddy` is platform-neutral). Each line is
 * one typed record:
 *
 *   - `message`            user / assistant turn content (content blocks
 *                          `input_text` / `output_text`), with
 *                          `providerData.conversationRequestId` grouping the
 *                          lines of one model request, `providerData.usage`
 *                          or `providerData.rawUsage` (token usage — the
 *                          CLI persists the OpenAI-style `rawUsage`) and
 *                          `_meta.traceparent` (W3C, per-turn trace id; the
 *                          CLI keeps a per-turn trace carrier, so no
 *                          session-level mega-trace risk — when absent the
 *                          `providerData.traceId` hex field is used).
 *   - `function_call`      a tool invocation: `{callId, id, name, arguments}`.
 *   - `function_call_result` the matching tool output.
 *   - `reasoning`          assistant reasoning item.
 *   - `session-meta` / `ai-title` / `file-history-snapshot` — metadata, skipped.
 *
 * The input synthesizes the same conversation shape the IDE/plugin history
 * input consumes and delegates to {@link buildCodeBuddyHistoryEvents}, so
 * turn sealing, cancelled-turn capture (hook Stop / UserPromptSubmit boundary
 * evidence joined on the session id) and usage attribution behave identically
 * across both surfaces.
 */
export class CodeBuddyRolloutInput extends BaseInput {
  readonly id = 'codebuddy-rollout';
  readonly agentType = ClientType.CodeBuddy;
  readonly collectionMethod = CollectionMethod.SessionFilePolling;

  private readonly rolloutRoot: string;
  private readonly dataRoot: string;
  private watchers: fsSync.FSWatcher[] = [];

  constructor(opts: InputOptions & { rolloutRoot?: string }) {
    super(opts);
    this.dataRoot = path.join(homedir(), '.codebuddy');
    this.rolloutRoot = opts.rolloutRoot ?? path.join(this.dataRoot, 'projects');
  }

  /** `~/.codebuddy` — the CLI home, identical on Windows / macOS / Linux. */
  static getWatchPaths(home = homedir()): string[] {
    return [path.join(home, '.codebuddy')];
  }

  static async checkAvailability(home = homedir()): Promise<boolean> {
    try {
      return (await fs.stat(path.join(home, '.codebuddy'))).isDirectory();
    } catch {
      return false;
    }
  }

  protected override async onStart(): Promise<void> {
    this.watchDirectory(this.dataRoot);
  }

  protected override async onStop(): Promise<void> {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }

  private watchDirectory(dir: string): void {
    try {
      const watcher = fsSync.watch(dir, { recursive: true }, () => this.requestCollection());
      watcher.on('error', () => undefined);
      this.watchers.push(watcher);
    } catch {
      // Polling remains active when the path is absent or recursive watch is unsupported.
    }
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    const state = this.getState();
    const initialized = state.extra?.[INITIALIZED_KEY] === true;
    const processedBefore = normalizeProcessedMap(state.extra?.[PROCESSED_KEY]);
    const mtimeBefore = normalizeMtimeMap(state.extra?.[MTIME_KEY]);
    const coverageBefore = normalizeEvictedCoverageMap(state.extra?.[PROCESSED_COVERAGE_KEY]);

    const discovered = await this.discoverRollouts();
    const discoveredIds = new Set(discovered.map(file => file.sessionId));

    // Boundary evidence recorded by the CodeBuddyInput hook stream (Stop and
    // UserPromptSubmit timestamps, keyed by session id — the rollout's
    // sessionId is the same id the hooks carry).
    const boundaries = normalizeStopBoundaries(
      this.stateStore.get(HOOK_INPUT_ID).extra?.[HOOK_BOUNDARIES_KEY],
    );
    // Stop-only view: a Stop proves the CLI finished writing this turn, while a
    // UserPromptSubmit only proves the *previous* turn ended (the user typed
    // again). Only a Stop may skip the quiet window below.
    const stopOnly = normalizeStopOnlyBoundaries(
      this.stateStore.get(HOOK_INPUT_ID).extra?.[HOOK_BOUNDARIES_KEY],
    );

    const processedNow: Record<string, string[]> = {};
    const mtimeNow: Record<string, number> = {};
    const coverageNow: Record<string, EvictedCoverage> = {};
    for (const [sessionId, ids] of Object.entries(processedBefore)) {
      if (discoveredIds.has(sessionId)) processedNow[sessionId] = ids;
    }
    for (const [sessionId, mtime] of Object.entries(mtimeBefore)) {
      if (discoveredIds.has(sessionId)) mtimeNow[sessionId] = mtime;
    }
    for (const [sessionId, coverage] of Object.entries(coverageBefore)) {
      if (discoveredIds.has(sessionId)) coverageNow[sessionId] = coverage;
    }

    const entries: AgentActivityEntry[] = [];

    for (const file of discovered) {
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(file.filePath);
      } catch {
        continue;
      }
      const mtimeMs = Math.trunc(stat.mtimeMs);
      const seenMtime = mtimeNow[file.sessionId];
      mtimeNow[file.sessionId] = mtimeMs;

      const conversation = await this.readRollout(file);
      if (!conversation) continue;

      const requests = conversation.index.requests ?? [];
      const settled = settledRequestIds(requests);
      const processed = new Set(processedNow[file.sessionId] ?? []);
      const coverage = coverageNow[file.sessionId] ?? EMPTY_COVERAGE;
      const indexById = new Map<string, number>();
      for (let index = 0; index < requests.length; index++) {
        const id = requests[index]?.id;
        if (typeof id === 'string' && id.length > 0 && !indexById.has(id)) indexById.set(id, index);
      }
      // A request counts as processed when its id is still retained or when
      // the complement coverage covers its row (processed rows whose id the
      // cap evicted). The complement is exact: every row up to `horizon`
      // except the recorded gap ranges (unsettled requests), so a pending
      // request is never marked processed and can still be collected when it
      // settles.
      const requestProcessed = (id: string): boolean => {
        if (processed.has(id)) return true;
        const index = indexById.get(id);
        return index !== undefined && coverageCovers(coverage, index);
      };

      if (!initialized) {
        // Baseline: mark everything already on disk as processed so an install
        // does not replay the entire pre-existing CLI history.
        processedNow[file.sessionId] = appendProcessed(
          processedNow[file.sessionId] ?? [],
          settled,
        );
        for (const id of settled) processed.add(id);
        coverageNow[file.sessionId] = rebuildEvictedCoverage(requests, 0, processed, coverage);
        continue;
      }

      const evidence = boundaries[file.sessionId];
      const boundaryAtMs = evidence ? Math.max(...evidence) : undefined;

      // The newest not-yet-settled request becomes emittable once a boundary
      // observed after its start proves the run ended (Stop hook, or the user
      // submitting the next prompt — the CLI omits Stop on aborts) AND the
      // rollout has gone quiet (the response is no longer being streamed —
      // see LAST_TURN_QUIET_MS).
      const lastRequest = requests[requests.length - 1];
      const lastRequestQuiet = Date.now() - mtimeMs >= LAST_TURN_QUIET_MS;
      const sealableLast = lastRequest
        && typeof lastRequest.id === 'string' && lastRequest.id.length > 0
        && !settled.includes(lastRequest.id)
        && !requestProcessed(lastRequest.id)
        && typeof lastRequest.startedAt === 'number'
        && Number.isFinite(lastRequest.startedAt)
        && boundaryAtMs !== undefined
        && boundaryAtMs >= lastRequest.startedAt
        && lastRequestQuiet
        ? lastRequest.id : undefined;

      if (seenMtime === mtimeMs && settled.every(id => requestProcessed(id)) && sealableLast === undefined) {
        continue;
      }

      // A request the parser calls "settled" is only *structurally* complete:
      // `function_call` lines also flip `hasAssistant`, so a turn whose
      // assistant text has landed but whose tool calls have not yet been
      // appended reads as settled while the CLI is still writing. Emitting and
      // marking it processed there loses every later line forever (real macOS
      // trace: assistant text at t, function_call +11ms later, tool results and
      // the final summary 162s later — only the 2 opening records survived).
      //
      // Two independent proofs that the CLI is done writing this turn:
      //   1. a Stop hook observed after the turn started, or
      //   2. the file has been quiet past LAST_TURN_QUIET_MS **and** every
      //      `function_call` has its `function_call_result`.
      // The quiet window alone is not enough: a subagent tool can take minutes
      // to return, and the rollout stays completely silent meanwhile (real trace:
      // 319 s of silence between three function_calls and their results). A
      // pending tool call therefore vetoes emission no matter how quiet the file
      // looks.
      const stops = stopOnly[file.sessionId];
      const lastStopAtMs = stops && stops.length > 0 ? Math.max(...stops) : undefined;
      const settledAfterStop = typeof lastStopAtMs === 'number'
        && lastRequest !== undefined
        && typeof lastRequest.startedAt === 'number'
        && Number.isFinite(lastRequest.startedAt)
        && lastStopAtMs >= lastRequest.startedAt;
      const awaitingToolResult = (conversation as CodeBuddyHistoryConversation & {
        hasUnpairedToolCall?: boolean;
      }).hasUnpairedToolCall === true;
      const settledEmittable = settledAfterStop || (lastRequestQuiet && !awaitingToolResult);

      const newRequestIds = settledEmittable
        ? settled.filter(id => !requestProcessed(id))
        : [];
      if (newRequestIds.length === 0 && sealableLast === undefined) continue;

      const built = buildCodeBuddyHistoryEvents(conversation, {
        includeRequestIds: new Set(sealableLast ? [...newRequestIds, sealableLast] : newRequestIds),
        sealEvidence: evidence,
      });
      if (file.parentSessionId) {
        // A subagent rollout belongs to the parent turn's `Agent` tool call.
        // Record the link as attributes only — deliberately NOT as
        // `gen_ai.agent.scope = 'subagent'` plus a `parent_span_id`.
        //
        // Two reasons, both measured on real macOS data:
        //
        // 1. Window safety. The child rollout carries its own traceparent
        //    (`8c3c3005…` while the parent turn was on `e344f574…`). Forcing it
        //    onto the parent's trace produced one 13-minute trace; the
        //    downstream parser pulls new traces once per 5-minute window and
        //    never revisits one it already saw, so late subagents were dropped
        //    permanently. Keeping the child's own trace keeps every trace short
        //    (27 s in that run).
        //
        // 2. Completeness. Marking a record `scope=subagent` routes it through
        //    `prepareDelegatedTurn`; when that cannot find a matching parent
        //    span it falls back to a transparent-ENTRY path that exported only
        //    4 shell spans instead of the 26 real ones (chat/step/tool).
        //
        // So the child is exported as a normal standalone turn that happens to
        // carry the parent's ids as attributes for cross-trace correlation.
        const parentCall = this.resolveParentAgentCall(file, conversation);
        const parentSpanId = parentCall
          ? toolCallSpanId(file.parentSessionId, parentCall.callId)
          : undefined;
        for (const entry of built.entries) {
          if (!parentCall) continue;
          entry['gen_ai.subagent.parent_tool_call.id'] = parentCall.callId;
          if (parentCall.subagentType) entry['gen_ai.agent.name'] = parentCall.subagentType;
          entry['gen_ai.agent.id'] = file.sessionId;
          entry['gen_ai.agent.parent.id'] = file.parentSessionId;
          entry['agent.pilot.parent.turn.id'] = parentCall.turnId;
          if (parentSpanId) {
            entry['gen_ai.agent.parent.invocation.id'] = parentSpanId;
            entry['agent.pilot.parent.span.id'] = parentSpanId;
          }
          if (parentCall.traceId) {
            entry['agent.pilot.parent.trace.id'] = parentCall.traceId;
          }
        }
      }
      entries.push(...built.entries);
      // Withheld turns (no boundary evidence yet) stay unmarked so a later
      // cycle rebuilds them together with their seal record.
      const emitIds = (sealableLast ? [...newRequestIds, sealableLast] : newRequestIds)
        .filter(id => !built.unsealedRequestIds.includes(id));
      processedNow[file.sessionId] = appendProcessed(
        processedNow[file.sessionId] ?? [],
        emitIds,
      );
      for (const id of emitIds) processed.add(id);
      // Rebuild the complement from the current rows (now including the
      // emitted ids): exact coverage of everything processed, gaps kept for
      // every unsettled row up to the horizon.
      coverageNow[file.sessionId] = rebuildEvictedCoverage(requests, 0, processed, coverage);
    }

    const nextExtra: Record<string, unknown> = {
      ...state.extra,
      [INITIALIZED_KEY]: true,
      [PROCESSED_KEY]: processedNow,
      [MTIME_KEY]: mtimeNow,
      [PROCESSED_COVERAGE_KEY]: coverageNow,
    };
    this.setState({ extra: nextExtra });
    return entries;
  }

  /**
   * Find the parent turn's `Agent` tool call that spawned this subagent.
   *
   * The child rollout carries no back-pointer, so match on time: the parent
   * writes its `function_call` for `Agent` a moment before the child's first
   * line (measured 1.1 s on a real trace). When several `Agent` calls are in
   * flight, prefer one whose `subagent_type` equals the child's agent name.
   */
  private resolveParentAgentCall(
    file: { filePath: string; sessionId: string; parentSessionId?: string },
    conversation: CodeBuddyHistoryConversation,
  ): { callId: string; subagentType?: string; traceId?: string; turnId?: string } | undefined {
    // Layout: <rolloutRoot>/<slug>/<parentSessionId>/subagents/<agentId>.jsonl
    // so the parent rollout is three levels up from the file.
    const parentDir = path.dirname(path.dirname(path.dirname(file.filePath)));
    const parentFile = path.join(parentDir, `${file.parentSessionId}.jsonl`);
    let raw: string;
    try {
      raw = fsSync.readFileSync(parentFile, 'utf8');
    } catch {
      return undefined;
    }
    const childStart = conversation.index.requests
      ?.map(r => r.startedAt)
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
      .sort((a, b) => a - b)[0];

    // The builder gives a whole request one trace id — the first valid one it
    // sees among the request's messages (`resolveTraceId`). The CLI can write
    // two different traces into a single turn (a retried/second model wave
    // gets a fresh traceparent), so the trace on the parent's `Agent` line is
    // not necessarily the one the parent `tool.call` span ends up with. Track
    // the first trace seen in the file so the child can be aligned to whatever
    // the parent turn will actually use; otherwise the child keeps its own
    // trace and `prepareDelegatedTurn` refuses to nest it.
    const candidates: Array<{
      callId: string; subagentType?: string; at: number; traceId?: string; turnId?: string;
    }> = [];
    let firstTraceId: string | undefined;
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let rec: RolloutLine;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        rec = parsed as RolloutLine;
      } catch {
        continue;
      }
      if (firstTraceId === undefined) {
        const seen = traceIdFor(rec);
        if (seen) firstTraceId = seen;
      }
      if (rec.type !== 'function_call' || rec.name !== 'Agent') continue;
      const callId = typeof rec.callId === 'string' && rec.callId.length > 0 ? rec.callId : undefined;
      if (!callId) continue;
      let args: unknown = rec.arguments;
      if (typeof args === 'string' && args.length > 0) {
        try {
          args = JSON.parse(args);
        } catch {
          args = undefined;
        }
      }
      const subagentType = asRecord(args)?.subagent_type;
      candidates.push({
        callId,
        subagentType: typeof subagentType === 'string' ? subagentType : undefined,
        at: typeof rec.timestamp === 'number' ? rec.timestamp : 0,
        // Deliberately the turn-level trace, not this line's own: see above.
        traceId: firstTraceId,
        turnId: requestIdFor(rec),
      });
    }
    if (candidates.length === 0) return undefined;

    // Prefer an Agent call that started just before the child did; fall back to
    // the closest one either way so a clock skew still resolves.
    const scored = candidates
      .map(c => ({
        c,
        delta: childStart !== undefined ? Math.abs(c.at - childStart) : 0,
        before: childStart !== undefined ? c.at <= childStart : true,
      }))
      .sort((a, b) => {
        if (a.before !== b.before) return a.before ? -1 : 1;
        return a.delta - b.delta;
      });
    const best = scored[0].c;
    return {
      callId: best.callId,
      subagentType: best.subagentType,
      traceId: best.traceId,
      turnId: best.turnId,
    };
  }

  private async discoverRollouts(): Promise<Array<{ filePath: string; sessionId: string; parentSessionId?: string }>> {
    const found: Array<{ filePath: string; sessionId: string; parentSessionId?: string }> = [];
    let slugs: Dirent[];
    try {
      slugs = await fs.readdir(this.rolloutRoot, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const slug of slugs) {
      if (!slug.isDirectory() || isResourceFork(slug.name)) continue;
      const slugDir = path.join(this.rolloutRoot, slug.name);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(slugDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (isResourceFork(entry.name)) continue;
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          found.push({
            filePath: path.join(slugDir, entry.name),
            sessionId: entry.name.slice(0, -'.jsonl'.length),
          });
          continue;
        }
        // Subagent rollouts live one level deeper:
        //   <slug>/<parentSessionId>/subagents/agent-<id>.jsonl
        // Missing this directory is why subagent model calls never reached the
        // backend (real trace: 38 subagent calls present on disk, 0 spans on
        // the server, only an empty `invoke_agent` shell remained).
        if (!entry.isDirectory()) continue;
        const subagentsDir = path.join(slugDir, entry.name, 'subagents');
        let subFiles: Dirent[];
        try {
          subFiles = await fs.readdir(subagentsDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subFiles) {
          if (!sub.isFile() || !sub.name.endsWith('.jsonl') || isResourceFork(sub.name)) continue;
          found.push({
            filePath: path.join(subagentsDir, sub.name),
            sessionId: sub.name.slice(0, -'.jsonl'.length),
            parentSessionId: entry.name,
          });
        }
      }
    }
    return found;
  }

  private async readRollout(
    file: { filePath: string; sessionId: string },
  ): Promise<CodeBuddyHistoryConversation | null> {
    let raw: string;
    try {
      raw = await fs.readFile(file.filePath, 'utf8');
    } catch {
      return null;
    }
    return parseRolloutConversation(raw, file.sessionId);
  }
}

// ─── Rollout → conversation synthesis ───

interface RolloutLine {
  type?: string;
  role?: string;
  id?: string;
  timestamp?: number;
  sessionId?: string;
  content?: Array<Record<string, unknown>>;
  providerData?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  // function_call / function_call_result item fields:
  callId?: string;
  name?: string;
  arguments?: unknown;
  output?: unknown;
  result?: unknown;
  text?: unknown;
  summary?: unknown;
  [key: string]: unknown;
}

/**
 * Parse a rollout JSONL transcript into the conversation shape consumed by
 * {@link buildCodeBuddyHistoryEvents}. Lines that cannot contribute events
 * (session metadata, titles, snapshots) are skipped; malformed lines are
 * ignored — the file is retried on the next cycle.
 */
/** Seal the in-progress group into a request; empty groups are dropped. */
function pushGroup(
  requests: CodeBuddyHistoryRequest[],
  state: {
    id?: string;
    messageIds: string[];
    startedAt?: number;
    traceId?: string;
    usage?: CodeBuddyHistoryRequestUsage;
    hasAssistant: boolean;
  },
): void {
  if (!state.id || state.messageIds.length === 0) return;
  requests.push({
    id: state.id,
    messages: state.messageIds,
    state: state.hasAssistant ? 'complete' : 'incomplete',
    startedAt: state.startedAt,
    usage: state.usage,
  });
}

export function parseRolloutConversation(
  raw: string,
  sessionId: string,
): CodeBuddyHistoryConversation | null {
  const messages: CodeBuddyHistoryMessage[] = [];
  const requests: CodeBuddyHistoryRequest[] = [];
  // Flat scalar group state — avoids the object-narrowing pitfalls of a
  // nullable group pointer reassigned inside the line loop.
  const groupState = {
    id: undefined as string | undefined,
    messageIds: [] as string[],
    startedAt: undefined as number | undefined,
    traceId: undefined as string | undefined,
    usage: undefined as CodeBuddyHistoryRequestUsage | undefined,
    hasAssistant: false,
  };

  const lines = raw.split(/\r?\n/);
  // Track tool-call pairing: a `function_call` whose `function_call_result`
  // never arrives means the CLI is still waiting on the tool (long-running
  // subagent, big build, …). The turn looks settled but the rollout is not
  // finished, so emitting now would drop everything the tool returns.
  const pendingCalls = new Set<string>();
  let hasUnpairedToolCall = false;
  // One model call writes up to 6 separate lines — `reasoning`, `message`, and
  // several `function_call`s — all sharing one `providerData.stepSeq`. Mapping
  // each line to its own assistant message made the builder allocate one
  // step/chat span per line, inflating the call count (real trace: 96 calls
  // reported as 114). Merge the assistant-side lines of one stepSeq into a
  // single assistant message so one model call stays one step.
  let stepGroup: {
    key: string;
    requestId: string;
    traceId: string | undefined;
    line: RolloutLine;
    blocks: CodeBuddyContentBlock[];
    messageIds: string[];
    usage?: CodeBuddyHistoryRequestUsage;
  } | undefined;

  const flushStepGroup = (): void => {
    if (!stepGroup) return;
    const { key, requestId: rid, traceId: tid, line: head, blocks, usage } = stepGroup;
    stepGroup = undefined;
    if (blocks.length === 0) return;
    const id = `step:${key}`;
    const mapped = makeMessage(id, 'assistant', blocks, rid, tid, head, {
      modelId: asRecord(head.providerData)?.requestModelId,
      modelName: asRecord(head.providerData)?.requestModelName,
      responseId: asRecord(head.providerData)?.messageId,
      // Per-step usage: the builder applies `statsSnapshot` to this step's
      // response, so every model call keeps its own token counts instead of
      // only the last step of the request carrying the whole aggregate.
      ...(usage !== undefined
        ? {
            statsSnapshot: {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cachedInputTokens: usage.cacheTokens,
              cacheWriteTokens: usage.cachedWriteTokens,
              credit: usage.credit,
            },
          }
        : {}),
    });
    messages.push(mapped);
    groupState.messageIds.push(mapped.id);
    groupState.hasAssistant = true;
  };

  /** The line's stepSeq, or undefined when the CLI did not record one. */
  const stepKeyOf = (line: RolloutLine): string | undefined => {
    const seq = asRecord(line.providerData)?.stepSeq;
    return typeof seq === 'number' && Number.isFinite(seq) ? String(seq) : undefined;
  };

  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trim().length === 0) continue;
    let line: RolloutLine;
    try {
      const parsed = JSON.parse(lines[index]) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      line = parsed as RolloutLine;
    } catch {
      continue;
    }

    const type = typeof line.type === 'string' ? line.type : '';
    if (type !== 'message' && type !== 'function_call' && type !== 'function_call_result' && type !== 'reasoning') {
      continue;
    }

    const requestId: string = requestIdFor(line) ?? groupState.id ?? `${sessionId}:t${requests.length + 1}`;
    if (groupState.id !== undefined && groupState.id !== requestId) {
      pushGroup(requests, groupState);
      groupState.id = undefined;
      groupState.messageIds = [];
      groupState.startedAt = undefined;
      groupState.traceId = undefined;
      groupState.usage = undefined;
      groupState.hasAssistant = false;
    }
    if (groupState.id === undefined) groupState.id = requestId;
    const traceId = traceIdFor(line);
    if (groupState.traceId === undefined && traceId !== undefined) groupState.traceId = traceId;
    if (groupState.startedAt === undefined
      && typeof line.timestamp === 'number' && Number.isFinite(line.timestamp)) {
      groupState.startedAt = line.timestamp;
    }

    if (type === 'message') {
      // May produce 1–2 messages: a user message plus a tool-role message
      // when tool results are carried inside the user line's content.
      const produced = mapMessageLine(line, requestId, traceId ?? groupState.traceId);
      const assistantOnly = produced.filter(m => m.role === 'assistant');
      if (assistantOnly.length === 0) {
        // User / tool-role messages end any in-flight assistant step.
        flushStepGroup();
        for (const mapped of produced) {
          messages.push(mapped);
          groupState.messageIds.push(mapped.id);
        }
        continue;
      }
      // Assistant line: fold into the current step group (same stepSeq) or
      // start a new one when the stepSeq changes.
      const key = stepKeyOf(line) ?? `msg:${line.id ?? line.timestamp}`;
      if (stepGroup && stepGroup.key !== key) flushStepGroup();
      if (!stepGroup) {
        stepGroup = { key, requestId, traceId: traceId ?? groupState.traceId, line, blocks: [], messageIds: [] };
      }
      for (const m of assistantOnly) {
        // `m.message` is the JSON string of { role, content } produced by
        // mapMessageLine — reuse those blocks verbatim.
        const inner = asRecord(safeJsonParse(m.message));
        const content = inner?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === 'object') stepGroup.blocks.push(block as CodeBuddyContentBlock);
          }
        }
        const usage = usageOf(line);
        if (usage) {
          groupState.usage = usage;
          if (stepGroup) stepGroup.usage = usage;
        }
      }
      continue;
    }

    if (type === 'function_call') {
      const callId = typeof line.callId === 'string' && line.callId.length > 0
        ? line.callId
        : (typeof line.id === 'string' ? line.id : undefined);
      const name = typeof line.name === 'string' ? line.name : undefined;
      if (callId && name) {
        let args: unknown = line.arguments;
        if (typeof args === 'string' && args.length > 0) {
          try {
            args = JSON.parse(args);
          } catch {
            // Keep the raw string; toJsonValue in the builder handles primitives.
          }
        }
        const key = stepKeyOf(line) ?? `fc:${callId}`;
        if (stepGroup && stepGroup.key !== key) flushStepGroup();
        if (!stepGroup) {
          stepGroup = { key, requestId, traceId: traceId ?? groupState.traceId, line, blocks: [], messageIds: [] };
        }
        stepGroup.blocks.push({ type: 'tool-call', toolCallId: callId, toolName: name, args });
        pendingCalls.add(callId);
        // The CLI persists the model's usage on the *function_call* line (95 of
        // 96 real calls), not on the assistant `message` line. Capture it here
        // or the request ends up with no usage at all.
        const usage = usageOf(line);
        if (usage) {
          groupState.usage = usage;
          stepGroup.usage = usage;
        }
      }
      continue;
    }

    if (type === 'function_call_result') {
      flushStepGroup();
      const mapped = mapFunctionCallResult(line, requestId, traceId ?? groupState.traceId);
      if (mapped) {
        messages.push(mapped);
        groupState.messageIds.push(mapped.id);
      }
      if (typeof line.callId === 'string' && line.callId.length > 0) pendingCalls.delete(line.callId);
      continue;
    }

    // type === 'reasoning': the reasoning text belongs to the same step as the
    // assistant text / tool calls that follow, so fold it in rather than
    // emitting a separate assistant step.
    {
      const key = stepKeyOf(line) ?? `rs:${line.id ?? line.timestamp}`;
      const text = typeof line.text === 'string' && line.text.length > 0
        ? line.text
        : (typeof line.summary === 'string' ? line.summary : undefined);
      if (!text) continue;
      if (stepGroup && stepGroup.key !== key) flushStepGroup();
      if (!stepGroup) {
        stepGroup = { key, requestId, traceId: traceId ?? groupState.traceId, line, blocks: [], messageIds: [] };
      }
      stepGroup.blocks.push({ type: 'reasoning', text });
      continue;
    }
  }
  flushStepGroup();
  pushGroup(requests, groupState);
  hasUnpairedToolCall = pendingCalls.size > 0;

  if (messages.length === 0) return null;
  const index: CodeBuddyHistoryIndex = { requests };
  const conversation: CodeBuddyHistoryConversation = { conversationId: sessionId, index, messages };
  if (hasUnpairedToolCall) {
    // A `function_call` without its `function_call_result` means the CLI is
    // still waiting on a tool (typically a long-running subagent). The turn is
    // structurally settled but the rollout is NOT finished — see the emit gate
    // in collect().
    (conversation as CodeBuddyHistoryConversation & { hasUnpairedToolCall?: boolean })
      .hasUnpairedToolCall = true;
  }
  return conversation;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The span id the history builder assigns to a `tool.call` entry.
 *
 * Mirrors `stableHex(`${sessionId}:tool-call:${callId}:span`, 16)` in
 * codebuddy-history-builder.ts. A subagent record must carry this exact value
 * as its `parent_span_id` so the delegated converter can nest the child under
 * the parent's TOOL span; a mismatch silently detaches it.
 */
function toolCallSpanId(sessionId: string, callId: string): string {
  return createHash('sha256').update(`${sessionId}:tool-call:${callId}:span`).digest('hex').slice(0, 16);
}

/**
 * macOS writes an AppleDouble `._<name>` sibling next to every file on
 * non-HFS volumes, plus a `.DS_Store` per directory. They are binary junk, not
 * rollouts, and must never be parsed or reported as sessions.
 */
function isResourceFork(name: string): boolean {
  return name.startsWith('._') || name === '.DS_Store';
}

/** The model request a rollout line belongs to. */
function requestIdFor(line: RolloutLine): string | undefined {
  const provider = asRecord(line.providerData);
  const fromProvider = provider?.conversationRequestId;
  if (typeof fromProvider === 'string' && fromProvider.length > 0) return fromProvider;
  const meta = asRecord(line._meta);
  const baggage = typeof meta?.baggage === 'string' ? meta.baggage : '';
  const match = /codebuddy\.conversation_request_id=([^,;\s]+)/.exec(baggage);
  return match ? decodeURIComponent(match[1]) : undefined;
}

/** Per-turn W3C trace id carried by every message line's `_meta.traceparent`. */
function traceIdFor(line: RolloutLine): string | undefined {
  const provider = asRecord(line.providerData);
  const explicit = provider?.traceId;
  if (typeof explicit === 'string' && /^[0-9a-fA-F]{32}$/.test(explicit)) return explicit.toLowerCase();
  const meta = asRecord(line._meta);
  const traceparent = typeof meta?.traceparent === 'string' ? meta.traceparent : '';
  const parts = traceparent.split('-');
  return parts.length >= 3 && /^[0-9a-fA-F]{32}$/.test(parts[1]) ? parts[1].toLowerCase() : undefined;
}

/**
 * Token usage from an assistant rollout line.
 *
 * Two on-disk shapes are accepted:
 *  - `providerData.usage` — normalized camelCase (`inputTokens`, …), as
 *    written by some CLI/plugin builds;
 *  - `providerData.rawUsage` — OpenAI-style snake_case (`prompt_tokens`,
 *    `completion_tokens`, `prompt_tokens_details.cached_tokens`, …), the
 *    shape the CLI actually persists today.
 */
function usageOf(line: RolloutLine): CodeBuddyHistoryRequestUsage | undefined {
  const provider = asRecord(line.providerData);
  const usage = asRecord(provider?.usage) ?? asRecord(provider?.rawUsage);
  if (!usage) return undefined;
  const details = Array.isArray(usage.inputTokensDetails)
    ? (usage.inputTokensDetails as Array<Record<string, unknown>>)
    : Array.isArray(usage.prompt_tokens_details)
      ? (usage.prompt_tokens_details as Array<Record<string, unknown>>)
      : [];
  const cacheTokens = details
    .map(entry => entry?.cached_tokens)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .reduce((sum, value) => sum + value, 0);
  const pick = (key: string): number | undefined => {
    const value = usage[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  const nestedCached = (() => {
    const details = asRecord(usage.prompt_tokens_details);
    const value = details?.cached_tokens;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  })();
  const cacheRead = cacheTokens > 0 ? cacheTokens : nestedCached;
  const cacheWrite = pick('cache_creation_input_tokens') ?? pick('prompt_cache_write_tokens');
  const cacheMiss = pick('prompt_cache_miss_tokens');
  const credit = pick('credit');
  const mapped: CodeBuddyHistoryRequestUsage = {
    inputTokens: pick('inputTokens') ?? pick('prompt_tokens'),
    outputTokens: pick('outputTokens') ?? pick('completion_tokens'),
    totalTokens: pick('totalTokens') ?? pick('total_tokens'),
    ...(cacheRead !== undefined && cacheRead > 0 ? { cacheTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cachedWriteTokens: cacheWrite } : {}),
    ...(cacheMiss !== undefined ? { cachedMissTokens: cacheMiss } : {}),
    ...(credit !== undefined ? { credit } : {}),
  };
  return mapped.inputTokens !== undefined || mapped.outputTokens !== undefined || mapped.totalTokens !== undefined
    ? mapped
    : undefined;
}

function createdAtIso(line: RolloutLine): string | undefined {
  return typeof line.timestamp === 'number' && Number.isFinite(line.timestamp)
    ? new Date(line.timestamp).toISOString()
    : undefined;
}

function makeExtra(
  requestId: string,
  traceId: string | undefined,
  fields: { modelId?: unknown; modelName?: unknown; responseId?: unknown; statsSnapshot?: unknown } = {},
): string {
  return JSON.stringify({
    requestId,
    ...(traceId !== undefined ? { traceId } : {}),
    ...(typeof fields.modelId === 'string' ? { modelId: fields.modelId } : {}),
    ...(typeof fields.modelName === 'string' ? { modelName: fields.modelName } : {}),
    ...(typeof fields.responseId === 'string' ? { responseId: fields.responseId } : {}),
    ...(fields.statsSnapshot !== undefined ? { statsSnapshot: fields.statsSnapshot } : {}),
  });
}

function makeMessage(
  id: string,
  role: string,
  content: CodeBuddyContentBlock[],
  requestId: string,
  traceId: string | undefined,
  line: RolloutLine,
  fields: { modelId?: unknown; modelName?: unknown; responseId?: unknown } = {},
): CodeBuddyHistoryMessage {
  return {
    id,
    role,
    message: JSON.stringify({ role, content }),
    extra: makeExtra(requestId, traceId, fields),
    createdAt: createdAtIso(line),
  };
}

function mapMessageLine(
  line: RolloutLine,
  requestId: string,
  traceId: string | undefined,
): CodeBuddyHistoryMessage[] {
  const role = typeof line.role === 'string' ? line.role : '';
  const provider = asRecord(line.providerData);
  if (role === 'user') {
    const blocks: CodeBuddyContentBlock[] = [];
    const toolResults: CodeBuddyContentBlock[] = [];
    for (const raw of Array.isArray(line.content) ? line.content : []) {
      const block = asRecord(raw);
      if (!block) continue;
      if (block.type === 'input_text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_result' || block.type === 'tool-result') {
        toolResults.push({
          type: 'tool-result',
          toolCallId: typeof block.call_id === 'string' ? block.call_id : undefined,
          result: block.output ?? block.content,
        });
      }
    }
    if (blocks.length === 0 && toolResults.length === 0) return [];
    const id = typeof line.id === 'string' && line.id.length > 0 ? line.id : `rollout-user:${requestId}:${line.timestamp}`;
    const produced: CodeBuddyHistoryMessage[] = [];
    if (blocks.length > 0) {
      produced.push(makeMessage(id, 'user', blocks, requestId, traceId, line));
    }
    // Tool results carried inside a user message become a separate tool-role
    // message so the builder emits tool.result entries for them.
    if (toolResults.length > 0) {
      produced.push(makeMessage(`${id}:tools`, 'tool', toolResults, requestId, traceId, line));
    }
    return produced;
  }
  if (role === 'assistant') {
    const blocks: CodeBuddyContentBlock[] = [];
    for (const raw of Array.isArray(line.content) ? line.content : []) {
      const block = asRecord(raw);
      if (!block) continue;
      if (block.type === 'output_text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'reasoning' && typeof block.text === 'string') {
        blocks.push({ type: 'reasoning', text: block.text });
      }
    }
    if (blocks.length === 0) return [];
    const id = typeof line.id === 'string' && line.id.length > 0
      ? line.id
      : (typeof provider?.messageId === 'string' ? provider.messageId : `rollout-assistant:${requestId}:${line.timestamp}`);
    return [makeMessage(id, 'assistant', blocks, requestId, traceId, line, {
      modelId: provider?.requestModelId,
      modelName: provider?.requestModelName,
      responseId: provider?.messageId,
    })];
  }
  return [];
}

function mapFunctionCall(
  line: RolloutLine,
  requestId: string,
  traceId: string | undefined,
): CodeBuddyHistoryMessage | null {
  const callId = typeof line.callId === 'string' && line.callId.length > 0
    ? line.callId
    : (typeof line.id === 'string' ? line.id : undefined);
  const name = typeof line.name === 'string' ? line.name : undefined;
  if (!callId || !name) return null;
  let args: unknown = line.arguments;
  if (typeof args === 'string' && args.length > 0) {
    try {
      args = JSON.parse(args);
    } catch {
      // Keep the raw string; toJsonValue in the builder handles primitives.
    }
  }
  const id = `fc:${callId}`;
  return makeMessage(
    id,
    'assistant',
    [{ type: 'tool-call', toolCallId: callId, toolName: name, args }],
    requestId,
    traceId,
    line,
  );
}

function mapFunctionCallResult(
  line: RolloutLine,
  requestId: string,
  traceId: string | undefined,
): CodeBuddyHistoryMessage | null {
  const callId = typeof line.callId === 'string' && line.callId.length > 0
    ? line.callId
    : (typeof line.id === 'string' ? line.id : undefined);
  if (!callId) return null;
  const result = line.output ?? line.result ?? line.content;
  if (result === undefined) return null;
  const id = `fcr:${callId}`;
  return makeMessage(
    id,
    'tool',
    [{ type: 'tool-result', toolCallId: callId, result }],
    requestId,
    traceId,
    line,
  );
}

function mapReasoning(
  line: RolloutLine,
  requestId: string,
  traceId: string | undefined,
): CodeBuddyHistoryMessage | null {
  const text = typeof line.text === 'string' && line.text.length > 0
    ? line.text
    : (typeof line.summary === 'string' ? line.summary : undefined);
  if (!text) return null;
  const id = typeof line.id === 'string' && line.id.length > 0 ? line.id : `reasoning:${requestId}:${line.timestamp}`;
  return makeMessage(id, 'assistant', [{ type: 'reasoning', text }], requestId, traceId, line);
}

function normalizeProcessedMap(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    out[key] = value.filter((item): item is string => typeof item === 'string');
  }
  return out;
}

function normalizeMtimeMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * Stop-only view of the hook boundaries. {@link normalizeStopBoundaries} merges
 * Stop and UserPromptSubmit timestamps into one list, which is right for sealing
 * (either proves the previous turn ended) but wrong for deciding "the CLI is
 * done writing this turn" — a UserPromptSubmit fires when the *next* prompt is
 * typed and says nothing about whether the current turn's rollout is complete.
 */
function normalizeStopOnlyBoundaries(raw: unknown): Record<string, number[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number[]> = {};
  for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const stops = (value as { stops?: unknown }).stops;
    const valid = Array.isArray(stops)
      ? stops.filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 0)
      : [];
    if (valid.length > 0) out[sessionId] = valid;
  }
  return out;
}

/** Exposed for tests. */
export const __testing = {
  parseRolloutConversation,
};
