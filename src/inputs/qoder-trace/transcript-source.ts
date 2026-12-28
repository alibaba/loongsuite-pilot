import * as path from 'node:path';
import {
  QoderTranscriptCollector,
  type CnImagePromptResolver,
  type QoderTranscriptBatch,
} from '../../../assets/hooks/qoder/transcript-collector.mjs';
import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import type { AgentActivityEntry } from '../../types/index.js';
import { readQoderPromptOwnership } from './prompt-ownership.js';
import { readIdeToolOwners } from './ide-tool-owners.js';
import type { WorkspacePolicy } from '../../core/workspace-policy.js';
import type { StateStore } from '../../checkpoints/state-store.js';
import { QoderAppTranscriptDiscovery, resolveQoderDesktopDbPath } from './app-transcript-discovery.js';
import { readQoderTurnCredits } from './turn-credits-reader.js';

/** Recheck the native turn's original Git identity before enrichment or attachment I/O. */
export function matchesQoderRepository(policy: WorkspacePolicy, record: Record<string, unknown>, agent: string): boolean {
  const repo = policy.resolveRepository(record, agent);
  return !!repo && repo.domain === record['git.domain'] && repo.repo === record['git.repo'] &&
    policy.allows(record, agent);
}

/** Shared native source; Qoder and CN keep their own token enrichment/outputs. */
export class QoderTranscriptSource {
  private readonly collector: QoderTranscriptCollector;
  private readonly appDiscovery: QoderAppTranscriptDiscovery;

  constructor(
    logDir: string,
    agentId: 'qoder' | 'qoder-cn',
    private readonly runtime: () => InputRuntimeAccumulator | null,
    warn: (message: string, fields: Record<string, unknown>) => void,
    dataDir = path.resolve(logDir, '../../..'),
    resolveTraceContext?: (entries: AgentActivityEntry[]) => Promise<void>,
    workspacePolicy?: () => WorkspacePolicy,
    resolveCnImagePrompt?: CnImagePromptResolver,
  ) {
    this.appDiscovery = new QoderAppTranscriptDiscovery(agentId, dataDir, warn);
    const creditsDbPath = resolveQoderDesktopDbPath(agentId);
    this.collector = new QoderTranscriptCollector({
      dataDir, agentId, runtime, warn, workspacePolicy, resolveCnImagePrompt,
      readIdeToolOwners: (session, request, first, prompt) =>
        readIdeToolOwners(agentId, session, request, first, prompt, runtime()?.enrichment),
      appNoticesFor: (key, sessionId, awaiting) => this.appDiscovery.noticesFor(key, sessionId, awaiting),
      hasUnreadAppTurns: (sessionId, requests) => this.appDiscovery.hasUnreadTurns(sessionId, requests, runtime()?.enrichment),
      resolveTraceContext: resolveTraceContext
        ? records => resolveTraceContext(records as unknown as AgentActivityEntry[]) : undefined,
      resolveInitialPrompt: (source, requestId, cursor, search) => readQoderPromptOwnership(agentId, source.sessionId, requestId, cursor, search, runtime()?.enrichment),
      resolveTurnCredits: (sessionId, requestSetId) => readQoderTurnCredits(creditsDbPath, sessionId, requestSetId, runtime()?.enrichment),
    });
  }

  start(): void { this.collector.start(); }
  stop(): void { this.collector.stop(); }

  async discoverApp(store: StateStore, inputId: string, policy: WorkspacePolicy): Promise<void> {
    if (policy.repositoryEnabled || !store.isPersisted(inputId, 'qoderAppDiscovery')) return;
    const state = await this.appDiscovery.poll(store.get(inputId).extra?.qoderAppDiscovery,
      cwd => !policy.excludes(cwd), this.runtime()?.enrichment);
    if (state) store.update(inputId, { extra: { ...store.get(inputId).extra, qoderAppDiscovery: state } });
  }

  async read(extra: unknown, persisted: boolean): Promise<QoderTranscriptBatch> {
    const state = extra && typeof extra === 'object'
      ? (extra as Record<string, unknown>).qoderTranscripts
      : undefined;
    const checkpoints = state && typeof state === 'object' && !Array.isArray(state)
      ? state as Record<string, unknown> : {};
    // A failed ordinary disk save leaves optimistic state in memory. Wait for
    // BaseInput to retry that save before collecting more or reclaiming notices.
    // Do not await the shared save here: output holds must remain stoppable.
    if (!persisted && Object.keys(checkpoints).length) {
      return { records: [], state: checkpoints, changed: false,
        metrics: { bytesRead: 0, recordsParsed: 0, sourceFilesOpened: 0, peakCachedBytes: 0 } };
    }
    if (persisted) await this.collector.acknowledge(checkpoints);
    return this.collector.collect(checkpoints);
  }
}
