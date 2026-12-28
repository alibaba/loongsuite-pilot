import type { WorkspacePolicy } from '../shared/workspace-policy.mjs';
import type { QoderAppNotice } from './hook-wakeup.mjs';

/** A user timestamp proves ownership. Missing data may be retried, a conflict may not. */
export type CnImagePromptResolver = (session: string, request: string, submitted: number,
  first: number, tools: string[]) => Promise<number | 'conflict' | undefined>;

export interface QoderTranscriptBatch {
  changed: boolean;
  records: Record<string, unknown>[];
  state: Record<string, unknown>;
  metrics: { bytesRead: number; recordsParsed: number; sourceFilesOpened: number; peakCachedBytes: number };
}
export class QoderTranscriptCollector {
  constructor(options: {
    dataDir: string; agentId: 'qoder' | 'qoder-cn'; scanBytes?: number;
    maxTurnBytes?: number; cacheBytes?: number; stableMs?: number; settleMs?: number;
    now?: () => number; warn?: (message: string, fields: Record<string, unknown>) => void;
    resolveTraceContext?: (records: Record<string, unknown>[]) => Promise<void>;
    workspacePolicy?: () => WorkspacePolicy;
    appNoticesFor?: (key: string, sessionId: string, awaitingApp?: boolean) => QoderAppNotice[] | null | undefined;
    hasUnreadAppTurns?: (sessionId: string, requests?: string[]) => Promise<boolean>;
    resolveCnImagePrompt?: CnImagePromptResolver;
    readIdeToolOwners?: (sessionId: string, requestId: string | undefined, firstAssistantMs: number, promptMs: number) =>
      Promise<Map<string, { id: string; model?: string }> | undefined>;
    resolveTurnCredits?: (sessionId: string, requestSetId: string) => Promise<number | null | undefined>;
    resolveInitialPrompt?: (source: { sessionId: string }, requestId: string,
      cursor?: { at: number; requestId: string; inventoryId: string },
      search?: { nextIndex?: number; preferredPath?: string }) => Promise<{
      inventoryId: string; rows: Array<{ requestId: string; at: number }>; complete: boolean; reset?: boolean;
    } | null>;
    runtime?: () => { now(): number; observeRead(bytes: number, allocated: number, duration: number): void;
      observeBacklog?(bytes: number): void;
      observeCommittedBatch?(batch: { bytes: number; records: number; maxRecordBytes: number; parseSuccessRecords: number; parseFailedRecords: number }): void } | null;
  });
  start(): void;
  stop(): void;
  acknowledge(state?: Record<string, unknown>): Promise<void>;
  collect(state?: Record<string, unknown>): Promise<QoderTranscriptBatch>;
}
