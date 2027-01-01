import type { CodexSubagentLink } from './codex-subagent-linker.js';
import type { JsonValue } from '../../types/index.js';

export type CodexTerminalStatus = 'completed' | 'interrupted';

export interface CodexTranscriptInputContext {
  /** Chain hash for the complete request context represented by this state. */
  hash: string;
  /** Incremental messages required by the next LLM request. */
  delta?: JsonValue[];
  /** Full context is retained only while it remains below the configured limit. */
  fullMessages?: JsonValue[];
  /** Transcript range used to rebuild an oversized delta without bloating input-state.json. */
  deltaRange?: {
    startOffset: number;
    endOffset: number;
  };
}

export interface CodexToolOffsets {
  dynamic?: number;
  additions?: number[];
}

export interface CodexActiveTranscriptTurn {
  /** Re-read only the declarations needed after advancing the incremental cursor. */
  toolOffsets?: CodexToolOffsets;
  toolResponseIds?: string[];
  turnId: string;
  startOffset: number;
  startedAtMs: number;
  /** Start-time proxy for the first LLM wave reconstructed by the next incremental scan. */
  nextStepStartedAtMs?: number;
  /** Session-cumulative token total at the last committed incremental boundary. */
  lastCumulativeTokenTotal?: number;
  /** Turn-scoped context is needed after incremental recovery advances past turn_context. */
  model?: string;
  cwd?: string;
  developerInstructions?: string;
  repositoryCwds?: string[];
  repositoryKey?: string;
  emittedPrompt?: boolean;
  emittedStepCount?: number;
  emittedStepRequestIds?: string[];
  emittedStepResponseIds?: string[];
  emittedToolCallIds?: string[];
  emittedToolResultIds?: string[];
  inputContext?: CodexTranscriptInputContext;
  /** Incoming work is bound by evidence, independently of creation lineage. */
  delegation?: CodexSubagentLink;
  /** New unbound work invalidated the old incoming context for this turn. */
  delegationUnbound?: boolean;
  /** Fixed at first emission; late links must not re-export an existing trace. */
  emittedTraceId?: string;
  emittedAuditEventIds?: string[];
  /** Legacy fusion checkpoint only: previously observed direct spawn calls. */
  subagentSpawns?: CodexPendingFusionChild[];
}

/** Legacy fusion descriptor retained only for checkpoint migration. */
export interface CodexPendingFusionChild {
  parentToolCallId: string;
  parentTraceId: string;
  spawnedAtMs: number;
  taskName?: string;
  agentPath?: string;
  childThreadId?: string;
}

/** Legacy parent terminal barrier retained only for checkpoint migration. */
export interface CodexPendingFusionTurn {
  turnId: string;
  parentThreadId: string;
  parentTraceId: string;
  terminalEndOffset: number;
  children: CodexPendingFusionChild[];
}

/**
 * Legacy captured child turn consumed but not independently emitted.
 * New collection never creates this state; it is retained for migration only.
 * The active-turn snapshot lets fusion reconstruct it after the child scan
 * offset advances or the collector restarts.
 */
export interface CodexPendingSubagentTurn {
  turnId: string;
  parentThreadId: string;
  parentTurnId: string;
  parentTraceId: string;
  parentToolCallId: string;
  confidence: 'explicit_id' | 'agent_path';
  terminalEndOffset: number;
  activeTurn: CodexActiveTranscriptTurn;
}

/**
 * A terminal record that was fully persisted but could not yet be converted.
 * Keep the exact range so the next collection cycle can retry without
 * depending on the transcript offset being revisited.
 */
export interface CodexPendingTerminalTurn {
  turnId: string;
  terminalEndOffset: number;
  retryCount?: number;
  firstPendingAtMs?: number;
  lastAttemptAtMs?: number;
  sourceRecordCount?: number;
  /** A failed version is retried only after a source change and bounded backoff. */
  failure?: {
    sourceVersion: string;
    /** Earliest retry time in epoch milliseconds; the source must also change. */
    retryAtMs: number;
    /** Current exponential backoff delay in milliseconds (1,000–60,000). */
    delayMs: number;
  };
}

/** Failed ranges retain their semantic context without retaining parsed bodies. */
export interface CodexDeferredTerminalTurn {
  activeTurn: CodexActiveTranscriptTurn;
  pendingTerminal: CodexPendingTerminalTurn;
}

interface CodexForkBootstrapBase {
  /** Hook-provided first turn owned by this rollout. */
  initialTurnId?: string;
  /** Terminal Hook evidence for an owned turn; it may not be the first one. */
  recoveryTurnId?: string;
  /** A Hook for this file indicates that its first turn may still be buffered. */
  awaitingInitial?: boolean;
  /** Terminal IDs whose records may still be buffered or await a recheck. */
  recoveryCandidates?: string[];
  /** Explicit Starts for this file that may not have reached the reader yet. */
  localStartTurnIds?: string[];
  /** Subset of candidates confirmed by explicit Stops for this file, in Hook order. */
  localRecoveryTurnIds?: string[];
  /** A late terminal may match a record behind the search cursor. */
  recheckRecovery?: boolean;
  /** Base64 membership filter for starts in the prefix needing explicit evidence. */
  ambiguousStarts?: string;
  /** A late terminal to check. Null pins one comparison with a known fallback. */
  pendingRecoveryTurnId?: string | null;
  /** Old-file cursor while comparing a retained same-thread prefix after revert. */
  retainedPrefix?: {
    inode: number;
    offset: number;
    lastTurnId?: string;
    open?: string;
    /** First unresolved start in this file and the sibling size when we saw it. */
    openStart?: number;
    /** Turn at openStart; a sibling can finish bootstrap without growing. */
    openStartTurnId?: string;
    observedSize?: number;
    /** Seek the previously matched turn when switching to another possible owner. */
    seekingPrevious?: boolean;
    /** Inodes of other files anchored in the copied prefix and not yet ruled out. */
    matchedOwners?: number[];
    /** Inode and size of each sibling already checked for this turn. */
    openOwners?: [number, number][];
    /** A later local Hook must not skip a still-ambiguous initial turn. */
    pendingInitial?: boolean;
  };
  /** First fallback while looking for the exact Hook. Null means no candidate so far. */
  fallbackOffset?: number | null;
  /** Owner and source version at the start of a fallback-aware search. */
  searchVersion?: string;
  /** How far the append-only rollout has been searched for an owned turn. */
  searchOffset: number;
}

/** First-owned-turn bootstrap for a fork/subagent rollout. */
export type CodexForkBootstrap = CodexForkBootstrapBase & (
  /** A file discovered while Pilot is running; retain until owned bytes advance. */
  | { state: 'live-pending' }
  /** A startup no-replay file whose first owned turn has not been located yet. */
  | { state: 'baseline-search' }
  /** A bounded no-output rebuild below the startup baseline. */
  | {
      state: 'baseline-tail';
      /** Last unfinished owned candidate reconstructed below the baseline scanOffset. */
      tailCandidate?: CodexActiveTranscriptTurn;
    }
);

export interface CodexTranscriptCheckpoint {
  toolOffsets?: CodexToolOffsets;
  inode: number;
  /** No-replay floor and next byte for normal event collection. Never rewound by fork probing. */
  scanOffset: number;
  activeTurn: CodexActiveTranscriptTurn | null;
  pendingTerminal: CodexPendingTerminalTurn | null;
  deferredTerminals?: CodexDeferredTerminalTurn[];
  /** Legacy terminal barriers; new collection writes null. */
  pendingFusion: CodexPendingFusionTurn | null;
  pendingSubagent: CodexPendingSubagentTurn | null;
  /**
   * Offset of the session_meta that describes this rollout file itself.
   *
   * Forked Codex rollouts can contain multiple session_meta records: the
   * child's own meta followed by copied parent history. Keeping the latest
   * meta therefore misattributes child turns to the parent session.
   */
  ownerSessionMetaOffset: number | null;
  firstOwnedTurnId?: string;
  /** Lower bound of owned history established by a Stop or a retained prefix. */
  recoveredFromTurnId?: string;
  /** Independent ownership probe; searchOffset never acts as the normal collection cursor. */
  forkBootstrap?: CodexForkBootstrap;
}

export interface CodexTranscriptMeta {
  /** The Codex thread/rollout described by this session_meta record. */
  threadId: string;
  /** Root user session shared by a subagent tree when Codex supplies it. */
  rootSessionId: string;
  threadSource: 'user' | 'subagent' | 'unknown';
  parentThreadId?: string;
  /** Top-level session_meta.forked_from_id — fork/resume lineage marker. */
  forkedFromId?: string;
  depth: number;
  createdAtMs?: number;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  provider: string;
  baseInstructions?: string;
  toolDefinitions?: JsonValue;
}

export interface CodexTranscriptUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  reasoningOutputTokens?: number;
  totalTokens: number;
}

export interface CodexTranscriptTool {
  callId: string;
  name: string;
  input?: JsonValue;
  startedAtMs: number;
  output?: JsonValue;
  completedAtMs?: number;
}

export interface CodexTranscriptStep {
  toolCatalog?: { source: 'request' | 'rollout'; tools: JsonValue[] };
  /** Only a native usage record can bind this step to an external request. */
  verifiedResponse?: boolean;
  startedAtMs: number;
  responseAtMs: number;
  hasResponseEvidence: boolean;
  completedAtMs: number;
  responseId?: string;
  inputMessages?: JsonValue[];
  assistantParts: { type: 'text' | 'reasoning'; content: string }[];
  tools: CodexTranscriptTool[];
  tokenUsage?: CodexTranscriptUsage;
  finalText?: string;
}

export interface CodexTranscriptSourceRecord {
  startOffset: number;
  endOffset: number;
  record: Record<string, unknown>;
}

export interface CodexTranscriptSourceRange {
  startOffset: number;
  endOffset: number;
}

/**
 * Partial extraction keeps semantic LLM-wave boundaries and byte-consumption
 * boundaries together so the input cannot advance by a different unit than it
 * emits.
 */
export interface CodexPartialTurnExtraction {
  turn: CodexExtractedTranscriptTurn;
  committedStepCount: number;
  committedStepRanges: CodexTranscriptSourceRange[];
  consumedEndOffset: number;
  /** Continuation state aligned with consumedEndOffset, never with an uncommitted suffix. */
  nextStepStartedAtMs?: number;
  lastCumulativeTokenTotal?: number;
}

export interface CodexExtractedTranscriptTurn {
  sessionId: string;
  transcriptTurnId: string;
  provider: string;
  model: string;
  status: CodexTerminalStatus;
  abortReason?: string;
  terminalErrorType?: 'codex.turn_failed' | 'codex.turn_timeout';
  startedAtMs: number;
  terminalAtMs: number;
  prompt?: string;
  /**
   * True once the transcript proves that the submitted prompt is complete.
   * A user response_item alone may only be Codex control context while the
   * UserPromptSubmit wakeup races the persisted user message.
   */
  promptReady: boolean;
  inputMessages: JsonValue[];
  cwd?: string;
  developerInstructions?: string;
  baseInstructions?: string;
  toolDefinitions?: JsonValue;
  steps: CodexTranscriptStep[];
  /** Token samples that could not be tied to a completed response wave. */
  unmatchedTokenUsages: CodexTranscriptUsage[];
}
