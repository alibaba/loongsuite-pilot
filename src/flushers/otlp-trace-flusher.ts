import { createRequire } from 'node:module';
import { emitQoderStartup } from './qoder-startup.js';
import { taskAttributes } from '../../assets/hooks/shared/resource-context.mjs';
import { ExportResultCode } from '@opentelemetry/core';
import { SpanStatusCode } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import { SpanKind } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter, type TraceExportResult } from './otlp-trace-exporter.js';
import { CompressionAlgorithm } from '@opentelemetry/otlp-exporter-base';
import {
  convertEventLogToTrace,
  ExtendedTelemetryHandler,
  type EventLogRecord,
  type InputMessage,
  type FunctionToolDefinition,
} from '@loongsuite/otel-util-genai';
import { isLiveTurn, prepareLiveTurn, progressRecords } from './live-turn.js';
import { CursorHistory } from './cursor-history.js';
import { planTurnStream } from './turn-stream.js';
import { prepareCodexTurn } from './codex-turn-converter.js';
import { prepareDelegatedTurn, prepareIndependentTurn } from './delegated-turn-converter.js';
import { DrainingInMemorySpanExporter } from './draining-in-memory-span-exporter.js';
import { prepareQoderTurn, QODER_RESPONSE_KEYS, QODER_TRANSCRIPT_AGENT_TYPES } from './qoder-turn-converter.js';
import { expandTraeHistory, omitEmptyTraeModelSpans } from './trae-cn-history-spans.js';
import { isAgentAuditEvent, prepareTraceEvents } from './trace-event-compat.js';
import { convertDoubaoWorkTurn, enrichDoubaoClientRequest } from './doubao-work-converter.js';
import { convertQwenWorkCollaborationTurn } from './qwen-work-collaboration-converter.js';
import { isDoubaoAgentType, type DoubaoClient } from '../utils/doubao-work-paths.js';
import { withDefaultHttps } from '../utils/http-endpoint.js';
import { isCodeBuddyIde } from '../inputs/codebuddy-ide/codebuddy-edition.js';
import type { RolloutProbe } from '../inputs/codex-transcript/rollout-probe.js';
import { JournalReplay } from './journal-recovery.js';
import { exportFailure, isRetryableFailure, targetId, TraceDelivery } from './trace-delivery.js';
import type { CodexTurnReader } from './codex-turn-reader.js';
import { CodexTurnJournal, codexTurnJournalGroupKey } from './codex-turn-journal.js';
import { retainedWorkspaceRoots, type WorkspaceScopedEntry } from '../core/workspace-policy.js';
import { currentHermesProcessNamespace, hermesProcessIdentity, isHermesProcessDead,
  type HermesProcessIdentity } from './hermes-process-identity.js';
import { convertQwenSubagents } from './qwen-subagent-converter.js';
import { createReadableSpanToOtlpSpanJsonArray } from './otlp-json-serializer.js';
import { multimodalMetadataItemsFromMessages } from '../multimodal/rewrite.js';
import { removeMessageContentFields, stripAgentMessageContent } from '../normalization/agent-content-policy.js';
import { normalizeGuardrailFields } from '../normalization/guardrail-fields.js';
import { isTerminalTurnEntry } from '../normalization/turn-boundary-processor.js';
import { prepareTaskAttributes, TASK_SPAN_KEYS, type ResolveTask } from '../normalization/task-attributes.js';

import { CURSOR_SESSION_TOOLS, type AgentActivityEntry, type OtlpTraceFlusherConfig, type OtlpTraceProtocol } from '../types/index.js';
import { BaseFlusher } from './base-flusher.js';
import { applySessionAliasAttributes } from './session-alias-attributes.js';
import { SpanEnricherRunner } from './span-enricher.js';
import type { TraceRuntimeCounters, TraceRuntimeSnapshot } from '../metrics/trace-runtime-types.js';
import { normalizeAgentType } from '../utils/agent-type-normalize.js';
import { invocationSpanKeys } from '../normalization/invocation-span-attributes.js';
import { DSH_PRESET } from '../normalization/dsh-identity.js';
import { resolveAgentSystem } from '../normalization/agent-system-map.js';
import {
  DEFAULT_GIT_PASSTHROUGH_KEYS,
  isReservedKey,
  type GlobalAttributesProvider,
} from '../normalization/global-attributes.js';
import { createLogger } from '../utils/logger.js';
import { ensureDir, getTodayDateString, readInstalledVersion } from '../utils/fs-utils.js';
import { appendSegmentedJsonl, DEFAULT_JSONL_SEGMENT_BYTES } from '../utils/segmented-jsonl-writer.js';
import { formatTime } from '../utils/time-utils.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  attachReservedLlmSpanIds,
  attachReservedToolSpanIds,
  ReservedSpanIdGenerator,
  type SpanIdReservations,
} from './span-id-reservation.js';

import {
  OPENCLAW_SESSION_KEY, OPENCLAW_SESSION_KEY_AMBIGUOUS, isOpenClawSessionKey,
} from '../normalization/openclaw-session-key.js';

const logger = createLogger('otlp-trace-flusher');

const VALID_TRACE_ID_RE = /^[0-9a-f]{32}$/;
// Give input polling time to drain the producer's last records. A live or
// unidentifiable producer is never closed by this recovery timer.
const HERMES_ABANDONED_GRACE_MS = 5 * 60_000;
const HERMES_DEAD_CONFIRM_MS = 60_000;
const HERMES_OWNER_CHECK_INTERVAL_MS = 30_000;
const HERMES_OWNER_CHECK_LIMIT = 32;
const HERMES_SOURCE_DRAIN_LIMIT = 2;
const HERMES_SOURCE_GROUP_LIMIT = 10_000;
const HERMES_SOURCE_PER_GROUP_LIMIT = 16;
const TERMINAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'cancelled', 'error']);
// Claude Code marks a failed attempt (mid-turn retry or terminal API failure)
// with finish_reasons=['error']. 'error' must NOT be a turn boundary on its own,
// or a mid-turn retry would flush the turn before its later records arrive; the
// terminal failure is flagged with gen_ai.turn.end===true instead.
const CLAUDE_CODE_TURN_TERMINAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'cancelled']);
// Pi Coding Agent marks a failed model attempt (e.g. a gateway 502) with
// finish_reasons=['error'] and then retries the SAME turn (the turn id is
// fixed at before_agent_start). Treating 'error' as the turn boundary sealed
// the buffer early, put the key in flushedTurnKeys, and permanently dropped
// every post-retry record as late entries (field sample 2026-12-21: 56 of
// 255 spans exported, 199 dropped with "Dropping late entries for
// already-flushed turn"). 'cancelled' (user abort) and 'stop' (final answer)
// are real turn ends. A final failure is flagged by current producers with an
// explicit gen_ai.turn.end marker once Pi settles; older producers only emit
// the error response, so a bounded Pi-specific fallback seals an idle turn
// whose last record is an error attempt even when turnIdleTimeoutMs=0.
const PI_TURN_TERMINAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'cancelled']);
const PI_ERROR_ATTEMPT_FINISH_REASONS = new Set(['error']);
// Pi retries a failed attempt with exponential backoff (default 2s, 4s, 8s).
// Wait well past the default retry window before treating an error response
// with no following activity (and no explicit settle marker from an older
// producer) as the final failure. This is independent of turnIdleTimeoutMs,
// whose default 0 otherwise leaves the turn buffered forever.
const PI_ERROR_FALLBACK_IDLE_MS = 5 * 60_000;
const GROK_TERMINAL_FINISH_REASONS = new Set(['length', 'content_filter']);
const GROK_PASSTHROUGH_KEYS = [
  'loongsuite.grok.match.strategy',
  'loongsuite.grok.timing.source',
] as const;
const USER_IDENTITY_PASSTHROUGH_KEYS = [
  'user.name',
  'user.email',
] as const;
const OPENCLAW_COMPAT_PASSTHROUGH_KEYS = [
  'agent.openclaw.run_id',
  'agent.openclaw.compatibility',
  'agent.openclaw.timing.inferred',
  'agent.openclaw.timing.source',
  'agent.openclaw.timing.quantized_ms',
  'agent.openclaw.collection.incomplete',
  'agent.openclaw.collection.end_reason',
  'agent.openclaw.correlation.ambiguous',
] as const;
const TRAE_FLUSH_ONLY_MARKER = 'agent.trajectory.flush_only';
const TRAE_COLLECTION_PASSTHROUGH_KEYS = [
  'agent.trajectory.collection.incomplete',
  'agent.trajectory.completion.reason',
] as const;

function isTraePreResponseFailure(record: EventLogRecord): boolean {
  return record['event.name'] === 'other'
    && record['loongsuite.observation.scope'] === 'agent_turn'
    && record['agent.trajectory.run.outcome'] === 'failed_before_response';
}

function isTraeFlushOnlyMarker(record: AgentActivityEntry): boolean {
  return normalizeAgentType(String(record['gen_ai.agent.type'] ?? '')) === 'trae-agent'
    && record['event.name'] === 'other'
    && record['gen_ai.turn.end'] === true
    && record[TRAE_FLUSH_ONLY_MARKER] === true;
}

// Apply links after conversion and history expansion to preserve native string arrays.
// Non-Qoder adapters pass task ID and name through the converter independently.
function applyTaskAttributes(agentType: string, records: AgentActivityEntry[], spans: ReadableSpan[]): void {
  const first = records[0];
  if (!first?.['gen_ai.task.id']) return;
  const qoder = agentType === 'qoder-cli';
  if (!qoder && !first['gen_ai.task.reference_task_ids'] && !first['gen_ai.task.main_task.id']) return;
  const fields = taskAttributes(first);
  const id = fields['gen_ai.task.id'];
  if (!id || !records.every(record =>
    record['gen_ai.task.id'] === id &&
    record['autowonder.tenant.id'] === fields['autowonder.tenant.id'] &&
    record['autowonder.task.type'] === fields['autowonder.task.type']
  )) return;
  if (!qoder) {
    for (const key of [...TASK_SPAN_KEYS, 'autowonder.tenant.id', 'autowonder.task.type']) delete fields[key];
  }
  for (const span of spans) {
    if (qoder || span.attributes['gen_ai.task.id'] === id) Object.assign(span.attributes, fields);
  }
}

function prepareTraeCollectionRecords(records: AgentActivityEntry[]): AgentActivityEntry[] {
  const incompleteMarker = records.find(record =>
    isTraeFlushOnlyMarker(record)
    && record['agent.trajectory.collection.incomplete'] === true);
  if (!incompleteMarker) return records;
  const diagnostics = {
    'agent.trajectory.collection.incomplete': true,
    'agent.trajectory.completion.reason': incompleteMarker['agent.trajectory.completion.reason'],
  };
  return records.map(record => isTraeFlushOnlyMarker(record)
    ? record
    : { ...record, ...diagnostics });
}

function prepareOpenClawCollectionRecords(records: AgentActivityEntry[]): AgentActivityEntry[] {
  const key = (r: AgentActivityEntry) => JSON.stringify([r.trace_id, r['gen_ai.turn.id']]);
  const endings = new Map<string, Partial<AgentActivityEntry>>();
  for (const r of records) {
    if ((r['agent.openclaw.compatibility'] === 'legacy' && r['agent.openclaw.hook'] === 'legacy_cleanup')
      || (r['agent.openclaw.hook'] === 'cron_finished'
        && (r['agent.openclaw.collection.incomplete'] === true || r['agent.openclaw.correlation.ambiguous'] === true))) {
      endings.set(key(r), {
        ...((r['agent.openclaw.compatibility'] === 'legacy' || r['agent.openclaw.collection.incomplete'] === true) ? {
          'agent.openclaw.collection.incomplete': true,
          'agent.openclaw.collection.end_reason': r['agent.openclaw.collection.end_reason'],
        } : {}),
        ...(r['agent.openclaw.correlation.ambiguous'] === true
          ? { 'agent.openclaw.correlation.ambiguous': true } : {}),
      });
    }
  }
  // The converter discards non-input `other` records before collecting span
  // attributes. Carry only content-free terminal diagnostics on same-turn
  // copies so an incomplete trace does not look like complete collection.
  return endings.size ? records.map(r => ({ ...r, ...endings.get(key(r)) })) : records;
}
// Hard cap on simultaneously-open turn buffers. Above this, the oldest
// incomplete buffers are force-flushed to bound memory in pathological
// cases (e.g. an agent that never emits a terminal llm.response AND never
// sends a same-session successor AND turnIdleTimeoutMs=0). Normal load
// stays well under this; the cap is defense-in-depth, not a tuned limit.
const MAX_TURN_BUFFERS = 64;
// Payload budgets apply while turns wait for a native terminal, not conversion.
const MAX_CODEX_TURN_RESIDENT_BYTES = 8 * 1024 * 1024;
const MAX_CODEX_RESIDENT_BYTES = 32 * 1024 * 1024;
// Bound diagnostics even if input supplies arbitrary agent names.
const MAX_RUNTIME_AGENTS = 64;
const SKILL_ATTRIBUTE_KEYS = [
  'gen_ai.skill.name',
  'gen_ai.skill.id',
  'gen_ai.skill.description',
  'gen_ai.skill.version',
] as const;
const MULTIMODAL_METADATA_KEYS = [
  'gen_ai.input.multimodal_metadata',
  'gen_ai.input.multimodal_metadata_delta',
  'gen_ai.output.multimodal_metadata',
] as const;

interface TurnBuffer {
  live?: { offset: number; dirty: boolean; receipts?: TraceDelivery };
  key: string;
  keySource: 'turn_id' | 'trace_id' | 'session_id' | 'ephemeral';
  keyValue: string;
  agentType: string;
  sessionId?: string;
  records: AgentActivityEntry[];
  journalKey?: string;
  spillable?: boolean;
  spilledRecords?: number;
  spilledEventIds?: Set<string>;
  /** A buffer evicted under the count limit can be restored from its entire journal. */
  replayEntireJournal?: boolean;
  residentBytes?: number;
  // Stable source IDs index resident replay records. Spilled durable turns
  // retain their identities in spilledEventIds until payload rehydration.
  recordIndex: Map<string, number>;
  completed: boolean;
  /** All realtime producers can overlap turns in one session. */
  isRealtimeHermes?: boolean;
  /** Only a turn covered by the native observer may bypass idle flushing. */
  hasHermesNativeRunObserver?: boolean;
  hermesOwner?: HermesProcessIdentity;
  hermesOwnerUncertain?: boolean;
  hermesAbandoned?: boolean;
  hermesDeadSinceMs?: number;
  hermesNextDrainMs?: number;
  hermesDrainFailures?: number;
  /** A fixed-session cron execution has an explicit outer completion event. */
  isObservedOpenClawCron?: boolean;
  /** Native Antigravity tool calls the input has explicitly left open. */
  pendingAntigravityTools?: Set<string>;
  /** Usage already reported while its transcript planner is still missing. */
  pendingAntigravityPlanners?: Set<string>;
  lastActivityMs: number;
  activityVersion: number;
  logicalBytes: number;
  unmeasuredRecords: number;
  openedAtMs: number;
  runtimeCounters?: TraceRuntimeCounters;
}

interface AgentConvertState {
  provider: BasicTracerProvider;
  handler: ExtendedTelemetryHandler;
  inMem: DrainingInMemorySpanExporter;
  toolSpanIds: SpanIdReservations;
  llmSpanIds: SpanIdReservations;
  idGenerator: ReservedSpanIdGenerator;
  active: number;
}

interface PreparedConversion {
  records: EventLogRecord[];
  handler: ExtendedTelemetryHandler;
  takeRequestTools?: (records: EventLogRecord[]) => void;
  readonly removedEntryCount: number;
  cleanup?: () => void;
}

interface GrokConversionMetadata {
  systemInstructions: unknown[];
  agentDescription?: string;
  dataSourceId?: string;
}

interface OpenClawIdentityMetadata {
  senderId?: string;
  channel?: string;
  accountId?: string;
  channelId?: string;
  userIdSource?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * OpenClaw's before_model_resolve hook can emit before before_agent_run exposes
 * senderId. Reconcile record copies at the full-turn boundary so the converter
 * cannot select the earlier collector fallback as the trace-wide user ID.
 */
function prepareOpenClawIdentityRecords(records: AgentActivityEntry[]): {
  records: AgentActivityEntry[];
  metadata: OpenClawIdentityMetadata;
} {
  const metadata: OpenClawIdentityMetadata = {};
  let senderIdentity: OpenClawIdentityMetadata | undefined;

  for (const record of records) {
    const recordSenderId = nonEmptyString(record['agent.openclaw.sender.id']);
    metadata.senderId ??= recordSenderId;
    metadata.channel ??= nonEmptyString(record['agent.openclaw.channel']);
    metadata.accountId ??= nonEmptyString(record['agent.openclaw.account.id']);
    metadata.channelId ??= nonEmptyString(record['agent.openclaw.channel.id']);
    metadata.userIdSource ??= nonEmptyString(record['agent.openclaw.user.id.source']);
    if (record['agent.openclaw.user.id.source'] === 'sender' && recordSenderId) {
      // Keep the selected sender and its provenance metadata atomic. Otherwise
      // an earlier config/hostname fallback can survive as the turn-wide source
      // even after user.id has been reconciled to a later sender.
      senderIdentity = {
        senderId: recordSenderId,
        channel: nonEmptyString(record['agent.openclaw.channel']),
        accountId: nonEmptyString(record['agent.openclaw.account.id']),
        channelId: nonEmptyString(record['agent.openclaw.channel.id']),
        userIdSource: 'sender',
      };
    }
  }

  if (!senderIdentity?.senderId) return { records, metadata };
  const senderUserId = senderIdentity.senderId;
  const reconciledMetadata: OpenClawIdentityMetadata = {
    senderId: senderUserId,
    channel: senderIdentity.channel ?? metadata.channel,
    accountId: senderIdentity.accountId ?? metadata.accountId,
    channelId: senderIdentity.channelId ?? metadata.channelId,
    userIdSource: 'sender',
  };
  const reconciledFields = {
    'user.id': senderUserId,
    'agent.openclaw.sender.id': senderUserId,
    ...(reconciledMetadata.channel
      ? { 'agent.openclaw.channel': reconciledMetadata.channel }
      : {}),
    ...(reconciledMetadata.accountId
      ? { 'agent.openclaw.account.id': reconciledMetadata.accountId }
      : {}),
    ...(reconciledMetadata.channelId
      ? { 'agent.openclaw.channel.id': reconciledMetadata.channelId }
      : {}),
    'agent.openclaw.user.id.source': 'sender',
  };
  return {
    records: records.map(record => ({ ...record, ...reconciledFields })),
    metadata: reconciledMetadata,
  };
}

function parseGrokSystemInstructions(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return [{ type: 'text', content: value }];
}

function stripSystemRoleMessages(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter(message =>
      !message || typeof message !== 'object'
      || (message as Record<string, unknown>).role !== 'system');
  }
  if (typeof value !== 'string' || value.length === 0) return value;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return value;
    return JSON.stringify(parsed.filter(message =>
      !message || typeof message !== 'object'
      || (message as Record<string, unknown>).role !== 'system'));
  } catch {
    return value;
  }
}

/**
 * Isolate Grok-only reconstruction fields from the generic converter. The
 * upstream converter treats several record attributes as turn-wide and can
 * otherwise copy a system prompt or one tool's duration to sibling spans.
 */
function prepareGrokConversionRecords(records: AgentActivityEntry[]): {
  records: AgentActivityEntry[];
  metadata: GrokConversionMetadata;
} {
  const metadata: GrokConversionMetadata = { systemInstructions: [] };
  const prepared = records.map((record) => {
    const copy = { ...record } as AgentActivityEntry;
    if (metadata.systemInstructions.length === 0 && copy['gen_ai.system_instructions'] != null) {
      metadata.systemInstructions = parseGrokSystemInstructions(copy['gen_ai.system_instructions']);
    }
    if (!metadata.agentDescription && typeof copy['gen_ai.agent.description'] === 'string') {
      metadata.agentDescription = copy['gen_ai.agent.description'];
    }
    if (!metadata.dataSourceId && typeof copy['gen_ai.data_source.id'] === 'string') {
      metadata.dataSourceId = copy['gen_ai.data_source.id'];
    }

    delete copy['gen_ai.system_instructions'];
    delete copy['gen_ai.agent.description'];
    delete copy['gen_ai.data_source.id'];
    delete copy['gen_ai.tool.call.duration'];
    for (const key of ['gen_ai.input.messages', 'gen_ai.input.messages_delta'] as const) {
      if (copy[key] != null) copy[key] = stripSystemRoleMessages(copy[key]) as never;
    }

    // Preserve a content-free structural marker for prompt-only and failed
    // turns. The converter ignores an `other` event without a messages field.
    if (
      copy['event.name'] === 'other'
      && copy['gen_ai.input.messages'] == null
      && copy['gen_ai.input.messages_delta'] == null
    ) {
      copy['gen_ai.input.messages_delta'] = [] as never;
    }

    // Terminal errors describe ENTRY/AGENT, not the preceding tool_call LLM.
    // Root status is applied after conversion using the original records.
    if (copy['event.name'] === 'other') {
      delete copy['error.type'];
      delete copy['error.message'];
    }
    return copy;
  });
  return { records: prepared, metadata };
}

/** Minimal exporter surface used by the flusher; lets tests inject fakes. */
export interface TraceExporterLike {
  export(spans: ReadableSpan[], resultCallback: (result: TraceExportResult) => void): void;
  shutdown(): Promise<void>;
}

interface ExporterOptions {
  name: string;
  protocol: OtlpTraceProtocol;
  url: string;
  headers: Record<string, string>;
  compression: CompressionAlgorithm;
}

/** Factory for exporters, injectable for testing. */
export type OtlpExporterFactory = (opts: ExporterOptions) => TraceExporterLike;

interface ResolvedOtlpEndpoint extends ExporterOptions {
  serviceName: string;
  appendAgentTypeToServiceName: boolean;
}

interface DeliveryContext {
  leaves?: TraceDelivery;
  readySteps?: Set<string>;
  reader?: CodexTurnReader;
  receipts?: TraceDelivery;
  replaying: boolean;
  // Only skip destinations rejected on a previous attempt of this turn.
  // Other batches of the current attempt still get their first delivery.
  paused?: ReadonlySet<string>;
  rejectedTargets?: Set<string>;
  retryable?: boolean;
}

interface ExportTarget {
  name: string;
  id: string;
  protocol: OtlpTraceProtocol;
  exporter?: TraceExporterLike;
}

interface AgentExportState {
  exporters: ExportTarget[];
}

/**
 * Per-endpoint export counters, mirroring SlsFlusher's EndpointCounter so both
 * output legs of the agent pipeline can be reported side by side in L2.
 * Unit is spans (the OTLP equivalent of SLS log entries).
 */
export interface OtlpEndpointCounter {
  inSpans: number;
  inBytes: number;
  outSpans: number;
  /**
   * Estimated bytes actually exported to this endpoint (same estimator as
   * inBytes). Counted per endpoint, so a span exported to two backends is
   * counted twice — the billing view wants both writes.
   */
  outBytes: number;
  outFailed: number;
  totalDelayMs: number;
  lastFlushTime: string;
  startTime: string;
  /** True when this endpoint is an ARMS/CMS backend (x-arms-* / x-cms-* headers). */
  isCms: boolean;
  /**
   * SLS project this backend's spans land in, so a CMS destination is billable
   * on the same project axis as an SLS one. ARMS derives it from the endpoint
   * host, which config-loader has already done into `x-arms-project`; empty for
   * a plain OTLP backend, whose storage is not ours to name.
   */
  project: string;
  /** ARMS's fixed trace logstore. Empty for a plain OTLP backend. */
  logstore: string;
}

/**
 * Every ARMS trace endpoint writes into this one logstore inside its project —
 * ARMS's own convention, not something the endpoint or headers tell us, so it
 * is hardcoded here rather than derived.
 */
const ARMS_TRACE_LOGSTORE = 'logstore-tracing';

/**
 * A CMS/ARMS backend is an OTLP endpoint carrying the ARMS auth headers that
 * cmsEntryToOtlpEndpoint injects. Classifying by header (not by endpoint name)
 * keeps a plain user-configured OTLP backend from being mislabelled as CMS.
 */
function isCmsEndpoint(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((h) => {
    const k = h.toLowerCase();
    return k === 'x-cms-workspace' || k === 'x-arms-license-key' || k === 'x-arms-project';
  });
}

/**
 * The ARMS project for a CMS endpoint. config-loader already resolved it (from
 * the entry's explicit project, else the endpoint host) into `x-arms-project`,
 * so read that instead of parsing the URL a second time and risking a different
 * answer. Falls back to the host's first label — an endpoint classified as CMS
 * by workspace/license header alone carries no project header.
 */
function cmsProjectOf(headers: Record<string, string>, url: string): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-arms-project' && value) return value;
  }
  try {
    return new URL(url).hostname.split('.')[0] ?? '';
  } catch {
    return '';
  }
}

const RESERVED_RESOURCE_KEYS = new Set([
  'service.name',
  'service.version',
  'service.instance.id',
  'service.namespace',
  'host.name',
  'gen_ai.agent.type',
  'gen_ai.agent.system',
  'gen_ai.framework',
]);

type ResourceProjectionValue = string | number | boolean;

interface AgentResourceIdentity {
  system: string;
  framework: string;
}

const SENSITIVE_RESOURCE_KEY_RE = /(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE)([_.-]|$)|^(API_KEY|API_HEADER)$/i;

function resolveEndpointUrl(raw: string, protocol: OtlpTraceProtocol): string {
  if (protocol === 'grpc') return withDefaultHttps(raw);
  const url = raw.replace(/\/+$/, '');
  return url.endsWith('/v1/traces') ? url : url + '/v1/traces';
}

const defaultExporterFactory: OtlpExporterFactory = ({ protocol, url, headers, compression }) => {
  if (protocol !== 'grpc') return new OTLPTraceExporter({ protocol, url, headers, compression });

  // The gRPC exporter silently discards URL paths and credentials.
  const address = new URL(url);
  if (!['http:', 'https:'].includes(address.protocol) || address.pathname !== '/'
    || address.search || address.hash || address.username || address.password) {
    throw new Error('Expected an OTLP/gRPC service address');
  }

  // Load the gRPC runtime only for destinations that use it.
  const require = createRequire(import.meta.url);
  const { Metadata, credentials }: typeof import('@grpc/grpc-js') = require('@grpc/grpc-js');
  const metadata = new Metadata();
  for (const [key, value] of Object.entries(headers)) metadata.set(key, value);
  // URL strips port 80 for HTTP, but grpc-js defaults a portless host to 443.
  if (address.protocol === 'http:' && !address.port) {
    return new OTLPTraceExporter({
      protocol, url: address.hostname + ':80', credentials: credentials.createInsecure(), metadata, compression,
    });
  }
  return new OTLPTraceExporter({ protocol, url, metadata, compression });
};

const DEFAULT_MAX_EXPORT_BATCH_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_CONVERT_STATES = 64;
const GEN_AI_HIERARCHY_PASSTHROUGH_KEYS = [
  'gen_ai.turn.id',
  'gen_ai.agent.scope',
  'gen_ai.agent.depth',
  'gen_ai.agent.parent.id',
  'gen_ai.agent.id',
  'gen_ai.agent.parent.invocation.id',
  'gen_ai.subagent.parent_tool_call.id',
  'agent.pilot.parent.turn.id',
  'agent.qwen-code-cli.subagent.collection',
  'agent.qwen-code-cli.subagent.status',
  'agent.qwen-code-cli.timing.source',
];

function estimateSpanSize(span: ReadableSpan): number {
  let size = 512;
  for (const val of Object.values(span.attributes)) {
    if (typeof val === 'string') size += val.length;
    else size += 32;
  }
  for (const event of span.events ?? []) {
    size += 64;
    for (const val of Object.values(event.attributes ?? {})) {
      if (typeof val === 'string') size += val.length;
      else size += 32;
    }
  }
  return size;
}

/**
 * Apply QoderWork's explicit loop.iteration boundaries to STEP spans without
 * changing the enclosed LLM timestamps. The converter otherwise derives STEP
 * start/end from child records, which loses the small but real orchestration
 * window around each model/tool wave.
 */
export function applyQoderWorkStepTiming(
  records: AgentActivityEntry[],
  spans: ReadableSpan[],
): void {
  // OtlpTraceFlusher invokes the converter once per turn, so session + round
  // uniquely identifies a STEP even though the converter does not carry the
  // event-log turn id onto STEP spans.
  const boundaries = new Map<string, { startNano?: string; endNano?: string }>();
  for (const record of records) {
    const sessionId = record['gen_ai.session.id'];
    const stepId = record['gen_ai.step.id'];
    if (typeof sessionId !== 'string' || typeof stepId !== 'string') continue;
    const startNano = record['agent.qoderwork.step.start_time_unix_nano'];
    const endNano = record['agent.qoderwork.step.end_time_unix_nano'];
    if (typeof startNano !== 'string' && typeof endNano !== 'string') continue;
    const round = stepRound(stepId);
    if (round === undefined) continue;
    boundaries.set(`${sessionId}\0${round}`, {
      ...(typeof startNano === 'string' ? { startNano } : {}),
      ...(typeof endNano === 'string' ? { endNano } : {}),
    });
  }
  if (boundaries.size === 0) return;

  for (const span of spans) {
    if (span.attributes['gen_ai.span.kind'] !== 'STEP') continue;
    const sessionId = span.attributes['gen_ai.session.id'];
    const round = span.attributes['gen_ai.react.round'];
    if (typeof sessionId !== 'string' || typeof round !== 'number') continue;
    const boundary = boundaries.get(`${sessionId}\0${round}`);
    if (!boundary) continue;

    const currentStartNano = hrTimeToNano(span.startTime);
    const currentEndNano = currentStartNano + hrTimeToNano(span.duration);
    const desiredStartNano = parseNano(boundary.startNano) ?? currentStartNano;
    const desiredEndNano = parseNano(boundary.endNano) ?? currentEndNano;
    if (desiredEndNano < desiredStartNano) continue;

    // ReadableSpan declares these values readonly and SDK Span exposes duration
    // through a getter. Define per-instance values so this stays independent of
    // the SDK Span's private backing fields.
    Object.defineProperties(span, {
      startTime: { value: nanoToHrTime(desiredStartNano), configurable: true },
      endTime: { value: nanoToHrTime(desiredEndNano), configurable: true },
      duration: { value: nanoToHrTime(desiredEndNano - desiredStartNano), configurable: true },
    });
  }
}

function stepRound(stepId: string): number | undefined {
  const match = stepId.match(/(?:^|[_:s])(\d+)$/);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseNano(value: string | undefined): bigint | undefined {
  if (!value) return undefined;
  try { return BigInt(value); } catch { return undefined; }
}

function hrTimeToNano(value: readonly [number, number]): bigint {
  return BigInt(value[0]) * 1_000_000_000n + BigInt(value[1]);
}

function nanoToHrTime(value: bigint): [number, number] {
  return [Number(value / 1_000_000_000n), Number(value % 1_000_000_000n)];
}

// Remove once the pinned converter includes loongsuite-js#67. Turn-wide
// passthrough would copy the first count to unrelated responses and parents.
function withDshReasoning(records: AgentActivityEntry[], handler: ExtendedTelemetryHandler): ExtendedTelemetryHandler {
  const key = 'gen_ai.usage.reasoning.output_tokens';
  if (!records.some(record => record[key] !== undefined)) return handler;

  const counts = new Map<string, number | undefined>();
  for (const record of records) {
    const id = record['gen_ai.response.id'];
    if (record['event.name'] !== 'llm.response' || !id) continue;
    // A repeated ID cannot identify a unique call within this turn.
    counts.set(id, counts.has(id) ? undefined : record[key]);
  }

  // Match before the SDK applies attribute length limits to the response ID.
  const startLlm: ExtendedTelemetryHandler['startLlm'] = (inv, context, start) => {
    const count = inv.responseId ? counts.get(inv.responseId) : undefined;
    if (typeof count === 'number') inv.passthroughAttributes = { [key]: count, ...inv.passthroughAttributes };
    return handler.startLlm(inv, context, start);
  };
  return withLlmStart(handler, startLlm);
}

// Only carry built-ins backed by completed exchanges in the visible context.
// Dynamic tools and workspace servers can change between requests.
const CURSOR_BUILTINS = new Set(['Read', 'Glob', 'Grep', 'Shell', 'StrReplace', 'Write', 'Delete', 'WebSearch']);

function cursorDefinitions(args: unknown, value: unknown, previous: FunctionToolDefinition[] = []): FunctionToolDefinition[] | undefined {
  if (!args || typeof args !== 'object' || !('namespace' in args) || args.namespace !== 'cursor') return;
  const requested = 'toolName' in args ? args.toolName : undefined;
  if (requested !== undefined && (typeof requested !== 'string' || !requested)) return;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > 65536) return;
    try { value = JSON.parse(value); } catch { return; }
  }
  if (!value || typeof value !== 'object') return;
  const result = value as Record<string, unknown>;
  if (requested && result.tool !== requested) return;
  if (!requested && (result.mode !== 'namespace' || result.namespace !== 'cursor')) return;
  const tools = requested ? [result] : result.tools;
  if (!Array.isArray(tools) || !tools.length || tools.length > 128) return;
  const definitions = new Map<string, FunctionToolDefinition>();
  for (const item of tools) {
    const { tool, description, inputSchema } = item ?? {};
    if (typeof tool !== 'string' || !/^[\w.-]{1,128}$/.test(tool) || definitions.has(tool)
      || typeof description !== 'string' || !inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) return;
    definitions.set(tool, { type: 'function', name: tool, description, parameters: inputSchema });
  }
  // A named lookup updates one definition. A namespace response replaces the catalog.
  if (requested) {
    for (const tool of previous) if (tool.name !== requested) definitions.set(tool.name, tool);
  }
  const next = [...definitions.values()];
  if (next.length <= 128 && Buffer.byteLength(JSON.stringify(next)) <= 65536) return next;
}

// Read visible history once, then inspect just the latest exchange per step.
// A discovery becomes available only after its matching result.
function cursorContext(messages: InputMessage[] = [], observed: Set<string>, definitions?: FunctionToolDefinition[]) {
  const history = messages[0]?.role === 'user' && messages.at(-1)?.role === 'user';
  let start = 0;
  if (!history) {
    start = messages.length - 1;
    while (messages[start]?.role === 'tool') start--;
    if (messages[start]?.role !== 'assistant' || start === messages.length - 1) return;
  }
  const calls = new Map<string, { name: string; done: boolean; args?: unknown; result?: unknown } | null>();
  for (let i = start; i <= messages.length; i++) {
    const message = messages[i];
    if (!message || message.role === 'user') {
      for (const call of calls.values()) {
        if (!call?.done) continue;
        if (history && CURSOR_BUILTINS.has(call.name)) observed.add(call.name);
        if (call.name === 'GetDynamicTools') {
          definitions = cursorDefinitions(call.args, call.result, definitions) ?? definitions;
        }
      }
      calls.clear();
      continue;
    }
    for (const part of message.parts) {
      if (part?.type !== 'tool_call' && part?.type !== 'tool_call_response') continue;
      const id = part.id;
      if (typeof id !== 'string' || !id.trim()) continue;
      if (message.role === 'assistant' && part.type === 'tool_call') {
        calls.set(id, !calls.has(id) && typeof part.name === 'string'
          ? { name: part.name, done: false, args: part.arguments } : null);
      }
      if (message.role === 'tool' && part.type === 'tool_call_response') {
        const call = calls.get(id);
        if (call && !call.done) {
          call.done = true;
          call.result = part.response;
        } else calls.set(id, null);
      }
    }
  }
  return definitions;
}

// Cursor hooks expose calls, not the full request catalog. Snapshot the observed subset
// per LLM so later calls never appear on earlier steps or on the agent.
function withCursorTools(records: AgentActivityEntry[], handler: ExtendedTelemetryHandler): ExtendedTelemetryHandler {
  if (records.some(r => r['gen_ai.agent.scope'] === 'subagent')) return handler;
  const catalog = records.find(r => r['gen_ai.tool.definitions'] != null);
  if (catalog && !catalog[CURSOR_SESSION_TOOLS]) return handler;
  const calls = new Map<string, string | undefined>();
  for (const row of records) {
    const id = row['gen_ai.tool.call.id'];
    const name = row['gen_ai.tool.name'];
    if (row['event.name'] !== 'tool.call' || !id || typeof name !== 'string' || name.length > 512 || !name.trim()) continue;
    calls.set(id, calls.has(id) && calls.get(id) !== name ? undefined : name);
  }
  const observed = new Set<string>();
  let discovered: FunctionToolDefinition[] | undefined;
  return withLlmStart(handler, (inv, context, start) => {
    discovered = cursorContext(inv.inputMessages, observed, discovered) ?? discovered;
    for (const message of inv.outputMessages ?? []) {
      if (message.role !== 'assistant') continue;
      for (const part of message.parts) {
        if (part?.type === 'tool_call' && typeof part.id === 'string' && typeof part.name === 'string'
          && calls.get(part.id) === part.name && observed.size < 128) observed.add(part.name);
      }
    }
    if ((observed.size || discovered) && (catalog || !inv.toolDefinitions?.length)) {
      const tools = new Map(inv.toolDefinitions?.map(t => [t.name, t]));
      for (const tool of discovered ?? []) tools.set(tool.name, tool);
      for (const name of observed) if (!tools.has(name)) tools.set(name, { type: 'function', name });
      inv.toolDefinitions = [...tools.values()];
    }
    return handler.startLlm(inv, context, start);
  });
}

function withLlmStart(handler: ExtendedTelemetryHandler, startLlm: ExtendedTelemetryHandler['startLlm']): ExtendedTelemetryHandler {
  return new Proxy(handler, {
    get(target, property) {
      if (property === 'startLlm') return startLlm;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function enrichTraeCacheUsage(records: AgentActivityEntry[], spans: ReadableSpan[]): void {
  const llmSpans = new Map(spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM')
    .map(span => [span.spanContext().spanId, span]));
  for (const record of records) {
    if (record['event.name'] !== 'llm.response' || !record.span_id) continue;
    const span = llmSpans.get(record.span_id);
    const ratio = record['agent.trajectory.cache_hit_ratio'];
    if (span && typeof ratio === 'number') span.attributes['agent.trajectory.cache_hit_ratio'] = ratio;
  }
  const roots = spans.filter(span => ['ENTRY', 'AGENT'].includes(String(span.attributes['gen_ai.span.kind'])));
  // The shared converter may have aggregated just the observed subset.
  for (const span of roots) delete span.attributes['gen_ai.usage.cache_read.input_tokens'];
  if (!roots.length || records.some(record => record['agent.trajectory.collection.incomplete'] === true)) return;
  let totalInput = 0;
  let totalCached = 0;
  for (const record of records) {
    if (record['event.name'] !== 'llm.response') continue;
    const input = record['gen_ai.usage.input_tokens'];
    const cached = record['gen_ai.usage.cache_read.input_tokens'];
    if (typeof input !== 'number' || typeof cached !== 'number' || cached > input) return;
    totalInput += input;
    totalCached += cached;
  }
  if (totalInput <= 0) return;
  for (const span of roots) {
    span.attributes['gen_ai.usage.cache_read.input_tokens'] = totalCached;
    span.attributes['agent.trajectory.cache_hit_ratio'] = totalCached / totalInput;
  }
}

function enrichTraePreResponseFailure(records: AgentActivityEntry[], spans: ReadableSpan[]): void {
  const start = records.find(record => isTraePreResponseFailure(record) && record['gen_ai.turn.start'] === true);
  const end = records.find(record => isTraePreResponseFailure(record) && record['gen_ai.turn.end'] === true);
  if (!start || !end) return;
  const from = parseNano(start.time_unix_nano);
  const to = parseNano(end.time_unix_nano);
  for (const span of spans) {
    const kind = span.attributes['gen_ai.span.kind'];
    if (kind !== 'ENTRY' && kind !== 'AGENT') continue;
    Object.assign(span.status, { code: SpanStatusCode.ERROR });
    span.attributes['error.type'] = 'trae_agent.run_failed_before_response';
    span.attributes['loongsuite.observation.scope'] = 'agent_turn';
    delete span.attributes['gen_ai.provider.name'];
    // The known trace ID creates a virtual parent in the shared converter.
    if (kind === 'ENTRY') Object.assign(span, { parentSpanId: undefined });
    if (from !== undefined && to !== undefined && to >= from) {
      Object.defineProperties(span, {
        startTime: { value: nanoToHrTime(from), configurable: true },
        endTime: { value: nanoToHrTime(to), configurable: true },
        duration: { value: nanoToHrTime(to - from), configurable: true },
      });
    }
  }
}

/**
 * Deep-merge a new AgentActivityEntry into an existing one, preserving
 * earlier non-empty values when the new record's field is empty. Earlier
 * polls carry some fields (e.g. gen_ai.llm.reasoning.text on the first
 * reasoning-event poll) that later polls lack — replace semantics (v7)
 * silently dropped them, causing tester CP5 v6 to see reasoning.text=0/6
 * and resolved_model missing from ENTRY spans. Deep merge keeps the
 * first non-empty value per field; later non-empty values are ignored
 * (first-write-wins to avoid flapping on transient field changes).
 */
function mergeRecordFields(
  existing: AgentActivityEntry,
  incoming: AgentActivityEntry,
): AgentActivityEntry {
  const merged = { ...existing } as Record<string, unknown>;
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.length === 0) continue;
    const cur = merged[k];
    if (cur === undefined || cur === null || (typeof cur === 'string' && cur.length === 0)) {
      merged[k] = v;
    }
    // cur is non-empty → keep first-write value, ignore incoming
  }
  return merged as AgentActivityEntry;
}

function messageListAttribute(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function eventTimeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value / 1_000_000);
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  return Number(BigInt(value) / 1_000_000n);
}

function spanStartTimeMs(span: ReadableSpan): number | undefined {
  const start = span.startTime;
  if (!start || start.length < 2) return undefined;
  return start[0] * 1000 + Math.floor(start[1] / 1_000_000);
}

function turnStartKey(turnId: unknown, startMs: number | undefined): string | undefined {
  if (typeof turnId !== 'string' || turnId.length === 0 || startMs === undefined) return undefined;
  return JSON.stringify([turnId, startMs]);
}

export class OtlpTraceFlusher extends BaseFlusher {
  private readonly runtimeCounters = new Map<string, TraceRuntimeCounters>();
  readonly name = 'otlp-trace';

  private readonly cfg: OtlpTraceFlusherConfig;
  private readonly spanEnrichers: SpanEnricherRunner;
  private readonly turnBuffers = new Map<string, TurnBuffer>();
  private readonly agentConvertStates = new Map<string, AgentConvertState>();
  private readonly agentExportStates = new Map<string, AgentExportState>();
  private readonly instanceId = randomUUID();
  private readonly pilotVersion: string;
  private readonly endpoints: ResolvedOtlpEndpoint[];
  private readonly endpointCounters: Map<string, OtlpEndpointCounter> = new Map();
  private readonly exporterFactory: OtlpExporterFactory;
  private readonly debugDir: string;
  private readonly failedDir: string;
  private readonly resourceAttributeKeys: string[];
  private readonly spanAttributePassthroughPrefixes: string[];
  private readonly globalAttributesProvider?: GlobalAttributesProvider;

  private idleTimer?: ReturnType<typeof setInterval>;
  private readonly piErrorFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private hermesOwnerTimer?: ReturnType<typeof setInterval>;
  private hermesOwnerCheckRunning = false;
  private hermesOwnerCursor = 0;
  private readonly hermesSourceGroups = new Map<string, Set<string>>();
  private readonly hermesGroupSources = new Map<string, Set<string>>();
  private readonly hermesDeferredTurns = new Map<string, TurnBuffer>();
  private hermesSourceTrackingOverflow = false;
  private stopping = false;
  private inFlightExports = new Set<Promise<void>>();
  private flushedTurnKeys = new Set<string>();
  private warnedHermesIdleTimeout = false;
  private warnedHermesLegacyIdleTimeout = false;
  private warnedOpenClawCronIdleTimeout = false;
  private readonly convertLocks = new Map<string, Promise<void>>();
  private journalRestore?: Promise<void>;
  // Block live appends only while reconstructing a prefix. A slow destination
  // must not block unrelated inputs while the completed turn is being sent.
  private restoringTurn?: Promise<void>;
  private releasePrefix?: () => void;
  private readonly recovery = new JournalReplay(
    () => this.batchDepth > 0 || this.inFlightExports.size > 0,
    async (key, group) => {
      // A failed completed turn has left the memory buffer but still owns its JSONL.
      if (group) this.flushedTurnKeys.delete(group);
      this.restoringTurn = new Promise(resolve => { this.releasePrefix = resolve; });
      try {
        await this.replayCodexJournal(this.codexJournal!.loadBatches(key), true);
      } finally {
        this.prefixReady();
      }
    },
  );
  private codexFlushTail: Promise<void> = Promise.resolve();

  // 批量调用计数：大于 0 时 send() 中 Signal A（finish_reason=stop）只标记
  // completed，不立即 flush；最后一个批量调用完成 append 后统一 flush。
  // 同时覆盖单条持久化、journal 恢复和不同 Input 的并发调用。
  // 解决的问题：Cursor subagent 的子 records 排在父 stop 之后，如果 Signal A
  // 即时 flush 会把 key 加入 flushedTurnKeys，导致后续同 key 的子 records 被丢弃。
  private batchDepth = 0;

  constructor(
    cfg: OtlpTraceFlusherConfig,
    globalAttributesProvider?: GlobalAttributesProvider,
    exporterFactory?: OtlpExporterFactory,
    private readonly codexJournal?: CodexTurnJournal,
    private readonly prepareCodexReplay?: (entries: AgentActivityEntry[]) => AgentActivityEntry[],
    private readonly confirmHermesSourceDrained?: (sourceToken: string) => Promise<boolean>,
    private readonly resolveMulticaTask?: ResolveTask,
    private readonly cursorHistory = new CursorHistory(),
  ) {
    super();
    if (!cfg.endpoints || cfg.endpoints.length === 0) {
      throw new Error('[otlp-trace-flusher] config.endpoints must be non-empty when enabled');
    }
    if (!cfg.serviceName) {
      throw new Error('[otlp-trace-flusher] config.serviceName is required when enabled');
    }
    this.cfg = cfg;
    this.spanEnrichers = new SpanEnricherRunner(cfg.spanEnricherPaths ?? []);
    this.globalAttributesProvider = globalAttributesProvider;
    this.exporterFactory = exporterFactory ?? defaultExporterFactory;
    this.endpoints = cfg.endpoints.map((ep, i) => {
      const protocol = ep.protocol ?? cfg.protocol ?? 'http/protobuf';
      return {
        name: ep.name || `otlp-${i}`,
        protocol,
        url: resolveEndpointUrl(ep.endpoint, protocol),
        headers: ep.headers ?? {},
        compression: ep.compression === 'none' ? CompressionAlgorithm.NONE : CompressionAlgorithm.GZIP,
        serviceName: ep.serviceName || cfg.serviceName,
        appendAgentTypeToServiceName: cfg.appendAgentTypeToServiceName !== false,
      };
    });
    for (const ep of this.endpoints) {
      const isCms = isCmsEndpoint(ep.headers);
      this.endpointCounters.set(ep.name, {
        inSpans: 0, inBytes: 0, outSpans: 0, outBytes: 0, outFailed: 0,
        totalDelayMs: 0, lastFlushTime: '', startTime: '',
        isCms,
        project: isCms ? cmsProjectOf(ep.headers, ep.url) : '',
        logstore: isCms ? ARMS_TRACE_LOGSTORE : '',
      });
    }
    const dataDir = cfg.dataDir ?? os.homedir() + '/.loongsuite-pilot';
    this.pilotVersion = readInstalledVersion(dataDir);
    this.debugDir = path.join(dataDir, 'logs', 'otlp-debug');
    this.failedDir = path.join(dataDir, 'logs', 'otlp-failed');
    this.resourceAttributeKeys = (cfg.resourceAttributeKeys ?? [])
      .map(key => key.trim())
      .filter(key => key.length > 0);
    this.spanAttributePassthroughPrefixes = (cfg.spanAttributePassthroughPrefixes ?? [])
      .map(prefix => prefix.trim())
      .filter(prefix => prefix.length > 0);

    // The converter reads these process-wide settings at conversion time.
    // Keep inherited SDK opt-outs from removing content when capture is enabled.
    // captureMessageContent=false is enforced at the input and final Span boundaries.
    const semconvOptIns = (process.env.OTEL_SEMCONV_STABILITY_OPT_IN ?? '')
      .split(',').map(value => value.trim()).filter(Boolean);
    if (!semconvOptIns.some(value => value.toLowerCase() === 'gen_ai_latest_experimental')) {
      semconvOptIns.push('gen_ai_latest_experimental');
    }
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = semconvOptIns.join(',');
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'SPAN_ONLY';

    if (cfg.turnIdleTimeoutMs && cfg.turnIdleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => this.tickIdleTimeout(), 1000);
      this.idleTimer.unref();
    }
    if (process.platform === 'linux') {
      this.hermesOwnerTimer = setInterval(() => { void this.recoverAbandonedHermesTurns(); }, HERMES_OWNER_CHECK_INTERVAL_MS);
      this.hermesOwnerTimer.unref();
    }

    logger.info(
      `OTLP trace flusher initialized → ${this.endpoints.map(e => `${e.name}(${e.protocol})`).join(', ')}`,
    );
  }

  // --- Public API (BaseFlusher) ---

  override hasDurableTraceJournal(agentType: string): boolean {
    return this.codexJournal?.acceptsAgent(agentType) === true;
  }

  async maintainCodexRollouts(probe: RolloutProbe): Promise<void> {
    if (!this.codexJournal?.maintenanceDue() || this.stopping || this.batchDepth || this.restoringTurn) return;
    await this.codexJournal.maintainRollouts(probe);
    if (!this.codexJournal.retentionSnapshot() || this.batchDepth || this.restoringTurn) return;
    this.getRuntimeCounters('codex');
    for (const [key, buf] of this.turnBuffers) {
      if (buf.agentType !== 'codex' || buf.completed || !buf.spillable || !buf.journalKey
        || !this.codexJournal.isIsolated(buf.journalKey)) continue;
      this.turnBuffers.delete(key);
      this.recordBufferRemoval(buf);
    }
  }

  override getTraceRuntimeSnapshot(): TraceRuntimeSnapshot[] {
    const now = performance.now();
    const rows = new Map<string, TraceRuntimeSnapshot>();
    for (const [agentType, counters] of this.runtimeCounters) {
      rows.set(agentType, {
        ...counters,
        ...(agentType === 'codex' ? this.codexJournal?.retentionSnapshot() : undefined),
        agent_type: agentType,
        pending_buffers: 0,
        pending_records: 0,
        ...(this.codexJournal?.acceptsAgent(agentType) ? {
          resident_records: 0, resident_payload_bytes: 0,
          spilled_buffers: 0, spilled_records: 0,
        } : {}),
        pending_logical_bytes: 0,
        pending_unmeasured_records: 0,
        largest_buffer_logical_bytes: 0,
        largest_buffer_records: 0,
        largest_buffer_age_ms: 0,
        oldest_buffer_age_ms: 0,
      });
    }
    // Inspect only existing bounded buffers, never walk or copy their records.
    // In-flight conversion/export has already left this map and is excluded.
    for (const buf of this.turnBuffers.values()) {
      const row = rows.get(buf.agentType);
      if (!row) continue;
      const age = Math.max(0, Math.round(now - buf.openedAtMs));
      row.pending_buffers++;
      if (row.resident_records !== undefined) {
        row.resident_records += buf.records.length;
        row.resident_payload_bytes! += buf.residentBytes ?? 0;
        row.spilled_buffers! += buf.spilledRecords ? 1 : 0;
        row.spilled_records! += buf.spilledRecords ?? 0;
      }
      row.pending_records += buf.records.length + (buf.spilledRecords ?? 0);
      row.pending_logical_bytes += buf.logicalBytes;
      row.pending_unmeasured_records += buf.unmeasuredRecords;
      row.oldest_buffer_age_ms = Math.max(row.oldest_buffer_age_ms, age);
      if (row.pending_buffers === 1 || buf.logicalBytes > row.largest_buffer_logical_bytes) {
        row.largest_buffer_logical_bytes = buf.logicalBytes;
        row.largest_buffer_records = buf.records.length + (buf.spilledRecords ?? 0);
        row.largest_buffer_age_ms = age;
        row.largest_buffer_turn_id = buf.keySource === 'turn_id' ? buf.keyValue : undefined;
        row.largest_buffer_session_id = buf.sessionId;
      }
    }
    return [...rows.values()];
  }

  private getRuntimeCounters(agentType: string): TraceRuntimeCounters | undefined {
    let counters = this.runtimeCounters.get(agentType);
    if (!counters && this.runtimeCounters.size < MAX_RUNTIME_AGENTS) {
      counters = {
        removed_buffers_total: 0,
        removed_logical_bytes_total: 0,
        removed_unmeasured_records_total: 0,
        converter_calls_total: 0,
        converter_duration_ms_total: 0,
        converter_failed_total: 0,
      };
      this.runtimeCounters.set(agentType, counters);
    }
    return counters;
  }

  private recordBufferRemoval(buf: TurnBuffer): void {
    this.clearPiErrorFallback(buf.key);
    const counters = buf.runtimeCounters;
    if (!counters) return;
    counters.removed_buffers_total++;
    counters.removed_logical_bytes_total += buf.logicalBytes;
    counters.removed_unmeasured_records_total += buf.unmeasuredRecords;
  }

  private clearPiErrorFallback(key: string): void {
    const timer = this.piErrorFallbackTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.piErrorFallbackTimers.delete(key);
  }

  // Older Pi plugins emit only llm.response(finish_reasons=['error']) for a
  // final failure and no gen_ai.turn.end marker. Retry attempts arrive within
  // Pi's default backoff (2s/4s/8s), so seal the buffer only after a bounded
  // quiet period. Any later record clears the timer, and current producers
  // close the turn immediately through their explicit settle marker.
  private schedulePiErrorFallback(buf: TurnBuffer): void {
    if (this.stopping) return;
    this.clearPiErrorFallback(buf.key);
    const timer = setTimeout(() => {
      this.piErrorFallbackTimers.delete(buf.key);
      if (this.stopping) return;
      if (this.turnBuffers.get(buf.key) !== buf || buf.completed) return;
      if (this.batchDepth > 0) {
        this.schedulePiErrorFallback(buf);
        return;
      }
      const last = buf.records[buf.records.length - 1];
      if (!last || last['event.name'] !== 'llm.response'
        || !hasFinishReason(last['gen_ai.response.finish_reasons'], PI_ERROR_ATTEMPT_FINISH_REASONS)) return;
      if (Date.now() - buf.lastActivityMs < PI_ERROR_FALLBACK_IDLE_MS) {
        this.schedulePiErrorFallback(buf);
        return;
      }
      buf.completed = true;
      this.triggerFlush(buf);
    }, PI_ERROR_FALLBACK_IDLE_MS);
    timer.unref?.();
    this.piErrorFallbackTimers.set(buf.key, timer);
  }

  override hasPendingHermesSource(sourceToken: string): boolean {
    return this.hermesSourceTrackingOverflow || (this.hermesSourceGroups.get(sourceToken)?.size ?? 0) > 0;
  }

  private trackHermesSource(groupKey: string, sourceToken: string): void {
    let sources = this.hermesGroupSources.get(groupKey);
    if (!sources) {
      if (this.hermesGroupSources.size >= HERMES_SOURCE_GROUP_LIMIT) {
        if (!this.hermesSourceTrackingOverflow) {
          this.hermesSourceTrackingOverflow = true;
          logger.warn('Hermes source protection limit reached; retaining raw Hermes sources until collector restart',
            { limit: HERMES_SOURCE_GROUP_LIMIT });
        }
        return;
      }
      sources = new Set();
      this.hermesGroupSources.set(groupKey, sources);
    }
    if (sources.has(sourceToken)) return;
    if (sources.size >= HERMES_SOURCE_PER_GROUP_LIMIT) {
      if (!this.hermesSourceTrackingOverflow) {
        this.hermesSourceTrackingOverflow = true;
        logger.warn('Hermes source-owner limit reached; retaining raw Hermes sources until collector restart',
          { limit: HERMES_SOURCE_PER_GROUP_LIMIT });
      }
      return;
    }
    sources.add(sourceToken);
    let groups = this.hermesSourceGroups.get(sourceToken);
    if (!groups) { groups = new Set(); this.hermesSourceGroups.set(sourceToken, groups); }
    groups.add(groupKey);
  }

  private releaseHermesSources(groupKey: string): void {
    const sources = this.hermesGroupSources.get(groupKey);
    if (!sources) return;
    for (const token of sources) {
      const groups = this.hermesSourceGroups.get(token);
      groups?.delete(groupKey);
      if (groups?.size === 0) this.hermesSourceGroups.delete(token);
    }
    this.hermesGroupSources.delete(groupKey);
  }

  async send(entry: AgentActivityEntry, logicalBytes?: number): Promise<void> {
    await this.start();
    if (this.restoringTurn) await this.restoringTurn;
    // A public call always owns durable acceptance, even while another call
    // is replaying or appending. Keep its resident prefix until I/O completes.
    await this.persistBatch([entry]);
    await this.appendEntry(entry, logicalBytes);
    if (this.batchDepth === 0) await this.flushCompleted();
  }

  private async appendEntry(entry: AgentActivityEntry, logicalBytes?: number): Promise<void> {
    // Audit delegation/result records describe an existing tool/work boundary.
    // They must not create, close or reopen a model turn buffer.
    if (isAgentAuditEvent(entry)) return;
    // Session summaries are log events, never an extra or reopened trace.
    if (entry['gen_ai.agent.type'] === 'copilot' && entry['gen_ai.copilot.session_summary'] === true) return;
    if (isDoubaoAgentType(String(entry['gen_ai.agent.type'])) && entry['loongsuite.doubao_work.trace_role'] === 'log_only') return;
    const { source, value, key } = this.resolveGroupKey(entry);
    const agentType = normalizeAgentType(
      (entry['gen_ai.agent.type'] as string) ?? '',
    );
    const isAntigravity = resolveAgentSystem(agentType) === 'antigravity';
    const plannerJoined = isAntigravity && entry['agent.antigravity.planner_joined'] === true;
    // A recovered join can outlive the export buffer across a process restart.
    if (plannerJoined && !this.turnBuffers.has(key)) return;

    if (source === 'ephemeral') {
      // Drop metadata-only "other" events (e.g. OpenClaw before_message_write /
      // tool_result_persist records that lack turn.id/trace_id/session.id).
      // The converter silently discards them inside a turn (converter.js:73),
      // but converting them standalone via the ephemeral path produces a fresh
      // ENTRY+AGENT pair per record, polluting the trace tree with phantom
      // roots. Skip them so only entries carrying real LLM/tool/input data
      // get a standalone conversion.
      if (isMetadataOnlyOtherEvent(entry)) {
        logger.debug('Dropping metadata-only ephemeral other event', {
          eventName: entry['event.name'],
          hook: entry['agent.openclaw.hook'],
        });
        return;
      }
      await this.convertAndExport(agentType, [entry]);
      return;
    }

    // Drop late arrivals for already-flushed turns
    if (this.flushedTurnKeys.has(key)) {
      logger.debug(`Dropping late entry for already-flushed turn ${key}`);
      return;
    }

    // Signal B: a different turn from the same agent type is a boundary only
    // when both turns are confirmed to belong to the same session.
    // Different or unknown sessions may be concurrent; preempting one would
    // split its records and synthesize duplicate ENTRY/AGENT spans.
    const incomingSessionId = (entry['gen_ai.session.id'] as string | undefined) || undefined;
    // An older tool can complete after a newer prompt in the same session.
    // Its result is a continuation, even if its buffer no longer exists.
    const continuesAntigravityTurn = isAntigravity
      && (this.turnBuffers.has(key) || entry['event.name'] === 'tool.result');
    for (const [bufKey, buf] of this.turnBuffers) {
      // Native Codex task_complete/turn_aborted is authoritative. A second
      // work item in the same thread must not truncate a still-running turn.
      if (agentType === 'codex' || isDoubaoAgentType(agentType) || continuesAntigravityTurn) break;
      if (buf.agentType !== agentType || bufKey === key || buf.completed || buf.live) continue;
      // Incremental Hermes turns may overlap inside one IM session. They have
      // their own explicit completion, so a successor is not an implicit end.
      if (agentType === 'hermes'
        && buf.isRealtimeHermes) continue;
      // Another turn in the same session may overlap a cron task. Its native
      // cron_finished event, not the successor, owns completion.
      if (agentType === 'openclaw' && buf.isObservedOpenClawCron) continue;
      if (hasPendingAntigravityData(buf)) continue;
      if (!incomingSessionId || !buf.sessionId || incomingSessionId !== buf.sessionId) continue;
      buf.completed = true;
      this.triggerFlush(buf, false);
    }

    // Preparation has already checked/restored this prefix. Do not evict it
    // before appending the continuation, or evict a later turn in this batch.
    if (this.batchDepth === 0) this.trimTurnBuffers(key);

    let buf = this.turnBuffers.get(key);
    if (!buf) {
      // A real continuation takes ownership back from the deferred-recovery
      // list; the journal replay path restores its prefix before this suffix.
      this.hermesDeferredTurns.delete(key);
      buf = {
        key,
        keySource: source,
        keyValue: value,
        agentType,
        sessionId: incomingSessionId,
        records: [],
        recordIndex: new Map(),
        completed: false,
        lastActivityMs: Date.now(),
        activityVersion: 0,
        logicalBytes: 0,
        unmeasuredRecords: 0,
        openedAtMs: performance.now(),
        runtimeCounters: this.getRuntimeCounters(agentType),
      };
      this.turnBuffers.set(key, buf);
    } else if (!buf.sessionId && incomingSessionId) {
      buf.sessionId = incomingSessionId;
    }
    if (agentType === 'hermes' && entry['agent.hermes.collection'] === 'realtime-v1') {
      buf.isRealtimeHermes = true;
      if (entry['agent.hermes.native_run_observer'] === true) {
        buf.hasHermesNativeRunObserver = true;
      }
      const owner = hermesProcessIdentity(entry);
      if (!owner || (buf.hermesOwner && JSON.stringify(owner) !== JSON.stringify(buf.hermesOwner))) {
        buf.hermesOwnerUncertain = true;
        // This turn can no longer use process-based recovery. Preserve the
        // existing journal/retention behavior rather than pinning raw files
        // indefinitely for an owner we cannot safely identify.
        this.releaseHermesSources(key);
      } else {
        buf.hermesOwner = owner;
        if (!buf.hermesOwnerUncertain) this.trackHermesSource(key, owner.sourceToken);
      }
    }
    if (agentType === 'openclaw' && entry['agent.openclaw.collection'] === 'cron-lifecycle-v1') {
      buf.isObservedOpenClawCron = true;
    }
    const antigravityCallId = isAntigravity ? entry['gen_ai.tool.call.id'] : undefined;
    if (antigravityCallId) {
      const toolKey = JSON.stringify([entry['gen_ai.step.id'], antigravityCallId]);
      if (entry['event.name'] === 'tool.call' && entry['gen_ai.turn.end'] === false) {
        (buf.pendingAntigravityTools ??= new Set()).add(toolKey);
      } else if (entry['event.name'] === 'tool.result') {
        buf.pendingAntigravityTools?.delete(toolKey);
      }
    }
    const responseId = isAntigravity && entry['gen_ai.response.id'];
    if (responseId) {
      if (entry['agent.antigravity.planner_pending'] === true) {
        (buf.pendingAntigravityPlanners ??= new Set()).add(responseId);
      } else if (plannerJoined) {
        buf.pendingAntigravityPlanners?.delete(responseId);
      }
    }
    if (isLiveTurn(entry)) {
      buf.live ??= { offset: 0, dirty: false };
      if (typeof entry['agent.claude-code.step_complete'] === 'boolean') buf.live.dirty = true;
    }
    const durable = this.codexJournal?.accepts(entry) === true;
    if (durable && this.isRetainedCodexEvent(buf, entry)) return;
    const residentSize = durable ? Buffer.byteLength(JSON.stringify(entry)) : 0;
    if (durable) {
      buf.journalKey ??= codexTurnJournalGroupKey(entry);
      buf.spillable ??= buf.records.length === 0;
      // Restored records must use the same normalized logical size as new ones.
      logicalBytes ??= residentSize;
    } else {
      // Malformed/unpersistable continuations must never be discarded by spill.
      if (buf.spilledRecords) await this.rehydrateCodexTurn(buf);
      buf.spillable = false;
    }
    // Preserve known fields when a retained delegated prefix is delivered
    // again. Audit records never enter these buffers or their journal.
    const eventId = buf.live || entry['gen_ai.agent.type'] === 'copilot'
      || (durable && (agentType === 'codex' || isAntigravity || agentType === 'hermes' || agentType === 'openclaw' || agentType === 'trae-agent'))
      ? (entry['event.id'] as string | undefined) : undefined;
    let residentDelta = residentSize;
    if (buf.spilledRecords && durable) {
      // The journal owns both the retained prefix and this appended suffix.
      // Keep only identity metadata resident until the whole turn is restored.
      buf.spilledEventIds!.add(entry['event.id']);
      buf.spilledRecords = buf.spilledEventIds!.size;
    } else if (typeof eventId === 'string' && eventId.length > 0) {
      const existingIdx = buf.recordIndex.get(eventId);
      if (existingIdx !== undefined) {
        const previous = buf.records[existingIdx];
        const merged = mergeRecordFields(previous, entry);
        if (durable) {
          residentDelta = Buffer.byteLength(JSON.stringify(merged)) - Buffer.byteLength(JSON.stringify(previous));
        }
        buf.records[existingIdx] = merged;
      } else {
        buf.recordIndex.set(eventId, buf.records.length);
        buf.records.push(entry);
      }
    } else {
      buf.records.push(entry);
    }
    if (!buf.spilledRecords) buf.residentBytes = (buf.residentBytes ?? 0) + residentDelta;
    buf.lastActivityMs = Date.now();
    buf.activityVersion++;
    buf.hermesDeadSinceMs = undefined;
    buf.hermesNextDrainMs = undefined;
    buf.hermesDrainFailures = undefined;
    if (typeof logicalBytes === 'number' && Number.isFinite(logicalBytes) && logicalBytes >= 0) {
      buf.logicalBytes += logicalBytes;
    } else {
      buf.unmeasuredRecords++;
    }

    // Only new resident, spillable payload can increase either budget.
    if (buf.spillable && !buf.spilledRecords) this.spillCodexPayloads();

    // Signal A: terminal event detected → mark turn complete.
    // Default: gen_ai.response.finish_reasons ∈ {stop, end_turn, cancelled, error}.
    // OpenClaw has a dedicated run-level terminal hook because each ReAct
    // model call carries its own finish reason.
    // 逐条模式下立即 flush；批量模式下（batchDepth>0）仅标记 completed，
    // 由 sendBatch() 在所有 entries append 完后统一 flush。
    if (this.isTerminalEvent(entry)) {
      if (isAntigravity && entry['gen_ai.response.finish_reasons']?.includes('cancelled')) {
        buf.pendingAntigravityTools?.clear();
        buf.pendingAntigravityPlanners?.clear();
      }
      buf.completed = true;
      if (this.batchDepth === 0 && !hasPendingAntigravityData(buf)) {
        this.triggerFlush(buf);
      }
    }
    if (agentType === 'pi-coding-agent') {
      if (entry['event.name'] === 'llm.response'
        && hasFinishReason(entry['gen_ai.response.finish_reasons'], PI_ERROR_ATTEMPT_FINISH_REASONS)) {
        this.schedulePiErrorFallback(buf);
      } else {
        // Any later record (retry response, tool, explicit settle marker or a
        // new step) is still flowing in; a pending error fallback must not
        // seal the turn underneath it.
        this.clearPiErrorFallback(buf.key);
      }
    }
  }

  async sendBatch(entries: AgentActivityEntry[], logicalBytes?: readonly number[]): Promise<void> {
    await this.start();
    if (this.restoringTurn) await this.restoringTurn;
    await this.persistBatch(entries, () => this.appendBatch(entries, logicalBytes));
    await this.finishBatch();
  }

  private async persistBatch(entries: AgentActivityEntry[], append?: () => Promise<void>): Promise<void> {
    this.batchDepth++;
    let blocked = false;
    try {
      await this.persistCodexEntries(entries);
      if (append) await append();
    } catch (error) {
      blocked = (error as Error & { cause?: Error })?.cause?.name === 'CodexTurnJournalCapacityError';
      throw error;
    } finally {
      this.batchDepth--;
      // A concurrent sender may have deferred its terminal export while we
      // held the batch open. Its ACK can free the space this rejection needs.
      if (blocked && this.batchDepth === 0) await this.flushCompleted();
    }
  }

  private async appendBatch(entries: AgentActivityEntry[], logicalBytes?: readonly number[]): Promise<void> {
    const sizes = logicalBytes?.length === entries.length ? logicalBytes : undefined;
    for (let i = 0; i < entries.length; i++) {
      await this.appendEntry(entries[i], sizes?.[i]);
    }
  }

  private async finishBatch(): Promise<void> {
    // Another caller may still be preparing a prefix or appending records.
    if (this.batchDepth === 0) {
      await this.flushCompleted();
      // Another Input may begin a batch while completed exports are awaited.
      if (this.batchDepth === 0) this.trimTurnBuffers();
    }
  }

  private trimTurnBuffers(incomingKey?: string): void {
    if (this.turnBuffers.size <= MAX_TURN_BUFFERS) return;
    const overflow = this.turnBuffers.size - MAX_TURN_BUFFERS;
    const candidates = [...this.turnBuffers.values()]
      .filter((buf) => (!buf.completed || hasPendingAntigravityData(buf)) && buf.key !== incomingKey)
      .sort((a, b) => a.lastActivityMs - b.lastActivityMs)
      .slice(0, overflow);
    for (const buf of candidates) {
      if (this.codexJournal?.acceptsAgent(buf.agentType) && (buf.agentType !== 'claude-code' || buf.live)) {
        // The durable prefix can be rehydrated when this native turn resumes.
        // A killed producer never resumes, so retain only bounded recovery
        // metadata and restore its journal lazily once the owner is confirmed dead.
        if (buf.agentType === 'hermes' && buf.isRealtimeHermes && buf.journalKey
          && buf.hermesOwner && !buf.hermesOwnerUncertain) {
          if (this.hermesDeferredTurns.size < HERMES_SOURCE_GROUP_LIMIT) {
            this.hermesDeferredTurns.set(buf.key, { ...buf, records: [], recordIndex: new Map(),
              spilledRecords: 1, spilledEventIds: undefined, replayEntireJournal: true, residentBytes: 0 });
          } else if (!this.hermesSourceTrackingOverflow) {
            this.hermesSourceTrackingOverflow = true;
            logger.warn('Hermes deferred recovery limit reached; retaining raw sources until collector restart',
              { limit: HERMES_SOURCE_GROUP_LIMIT });
          }
        } else if (buf.agentType === 'hermes' && !buf.journalKey) {
          this.releaseHermesSources(buf.key);
        }
        this.turnBuffers.delete(buf.key);
        this.recordBufferRemoval(buf);
      } else {
        buf.completed = true;
        this.triggerFlush(buf, hasPendingAntigravityData(buf));
      }
    }
  }

  async flush(): Promise<void> {
    if (this.restoringTurn) await this.restoringTurn;
    for (const buf of this.turnBuffers.values()) {
      if ((buf.live || (buf.agentType !== 'claude-code' && this.hasDurableTraceJournal(buf.agentType))) && !buf.completed) continue;
      buf.completed = true;
    }
    await this.flushCompleted(true);
    while (this.inFlightExports.size > 0) {
      const batch = [...this.inFlightExports];
      await Promise.allSettled(batch);
    }
    this.flushedTurnKeys.clear();
  }

  override async start(): Promise<void> {
    if (!this.codexJournal) return;
    this.journalRestore ??= this.codexJournal.planRecovery().then(keys => {
      if (this.codexJournal!.retentionSnapshot()) this.getRuntimeCounters('codex');
      if (keys) return this.recovery.defer(keys);
      return this.replayCodexJournal(this.codexJournal!.loadBatches());
    }).catch(cause => {
      const error = new Error('Codex pending trace could not be restored', { cause });
      error.name = 'CodexTurnJournalError';
      throw error;
    });
    await this.journalRestore;
  }

  private prefixReady(): void {
    this.releasePrefix?.();
    this.releasePrefix = undefined;
    this.restoringTurn = undefined;
  }

  private async replayCodexJournal(
    groups: ReturnType<CodexTurnJournal['loadBatches']>,
    background = false,
  ): Promise<void> {
    let holding = false;
    let accepted = false;
    try {
      for await (const batch of groups) {
        if (this.prepareCodexReplay) {
          // Workspace evidence may appear late in a turn. Prime policy for the
          // whole group before accepting any earlier, metadata-poor records.
          this.prepareCodexReplay(batch.entries);
          if (!batch.last) continue;
          this.batchDepth++; holding = true; accepted = false;
          for await (const prepared of this.preparedJournalBatches(batch.key, false)) {
            accepted ||= prepared.length > 0;
            await this.appendBatch(prepared);
          }
          if (!accepted) await this.codexJournal!.remove(batch.key);
          this.batchDepth--; holding = false;
          if (background) this.prefixReady();
          await this.finishBatch();
          continue;
        }
        if (!holding) { this.batchDepth++; holding = true; accepted = false; }
        const prepared = batch.entries.map(stripAntigravityJournalRoots);
        accepted ||= prepared.length > 0;
        await this.appendBatch(prepared);
        if (batch.last) {
          if (!accepted) await this.codexJournal!.remove(batch.key);
          this.batchDepth--; holding = false;
          if (background) this.prefixReady();
          await this.finishBatch();
        }
      }
    } finally { if (holding) this.batchDepth--; }
  }

  /** Release only payloads whose durable journal already owns every event. */
  private spillCodexPayloads(): void {
    const candidates = [...this.turnBuffers.values()].filter(buf =>
      this.codexJournal?.acceptsAgent(buf.agentType) && buf.spillable && !buf.spilledRecords);
    let resident = candidates.reduce((sum, buf) => sum + (buf.residentBytes ?? 0), 0);
    for (const buf of candidates.sort((a, b) => (b.residentBytes ?? 0) - (a.residentBytes ?? 0))) {
      if ((buf.residentBytes ?? 0) <= MAX_CODEX_TURN_RESIDENT_BYTES && resident <= MAX_CODEX_RESIDENT_BYTES) continue;
      resident -= buf.residentBytes ?? 0;
      buf.spilledRecords = buf.records.length;
      buf.spilledEventIds = new Set(buf.records.map(entry => entry['event.id']));
      buf.records = [];
      buf.residentBytes = 0;
      buf.recordIndex.clear();
    }
  }

  private async *preparedJournalBatches(key: string, preflight = true, reader?: CodexTurnReader): AsyncGenerator<AgentActivityEntry[]> {
    if (preflight && this.prepareCodexReplay) {
      for await (const batch of this.codexJournal!.loadBatches(key)) this.prepareCodexReplay(batch.entries);
    }
    for await (const batch of this.codexJournal!.loadBatches(key, reader)) {
      const entries = this.prepareCodexReplay ? this.prepareCodexReplay(batch.entries) : batch.entries;
      yield entries.map(stripAntigravityJournalRoots);
    }
  }

  private async rehydrateCodexTurn(buf: TurnBuffer, reader?: CodexTurnReader): Promise<void> {
    if (!buf.spilledRecords) return;
    const restored: AgentActivityEntry[] = [];
    let resident = 0;
    for await (const entries of this.preparedJournalBatches(buf.journalKey!, true, reader)) {
      for (const entry of entries) {
        // Do not pull a future suffix forward when an unpersistable entry
        // forces early materialization of a still-open turn.
        if (!buf.replayEntireJournal && !buf.spilledEventIds!.has(entry['event.id'])) continue;
        const json = JSON.stringify(entry);
        const record = reader ? reader.project(entry, json) : entry;
        restored.push(record);
        resident += Buffer.byteLength(record === entry ? json : JSON.stringify(record));
      }
    }
    if (!restored.length) throw new Error('Retained Codex payload is unavailable; refusing to acknowledge its turn');
    if (reader && !reader.canReplay()) {
      // No conversion started. Preserve the original prefix selection.
      return this.rehydrateCodexTurn(buf);
    }
    buf.records = restored;
    if (!reader) {
      buf.recordIndex.clear();
      restored.forEach((entry, index) => buf.recordIndex.set(entry['event.id'], index));
    }
    buf.residentBytes = resident;
    buf.spilledRecords = 0;
    buf.spilledEventIds = undefined;
    buf.replayEntireJournal = false;
  }

  // A crash can leave the durable journal ahead of the rollout cursor.
  // Match loadBatches' first-event-wins rule, including disk-spilled turns.
  private isRetainedCodexEvent(buf: TurnBuffer | undefined, entry: AgentActivityEntry): boolean {
    return entry['gen_ai.agent.type'] === 'codex' && !!buf?.spillable
      && (buf.recordIndex.has(entry['event.id']) || !!buf.spilledEventIds?.has(entry['event.id']))
      && buf.journalKey === codexTurnJournalGroupKey(entry);
  }

  private async persistCodexEntries(entries: AgentActivityEntry[]): Promise<void> {
    if (!this.codexJournal) return;
    try {
      const codex = entries.filter(entry => this.codexJournal!.accepts(entry));
      const checked = new Set<string>();
      for (const entry of codex) {
        const key = this.resolveGroupKey(entry).key;
        if (checked.has(key) || this.turnBuffers.has(key) || this.flushedTurnKeys.has(key)) continue;
        checked.add(key);
        if (await this.codexJournal.isAcknowledged(entry)) {
          this.flushedTurnKeys.add(key);
          continue;
        }
        const journalKey = codexTurnJournalGroupKey(entry);
        await this.replayCodexJournal(this.codexJournal.loadBatches(journalKey));
        this.recovery.claim(journalKey);
      }
      await this.codexJournal.append(codex.filter(entry => {
        const key = this.resolveGroupKey(entry).key;
        return !this.flushedTurnKeys.has(key) && !this.isRetainedCodexEvent(this.turnBuffers.get(key), entry);
      })
        .map(entry => {
          if (resolveAgentSystem(entry['gen_ai.agent.type']) !== 'antigravity') return entry;
          const roots = (entry as WorkspaceScopedEntry)[retainedWorkspaceRoots];
          const retained = this.cfg.captureMessageContent === false ? stripAgentMessageContent(entry) : entry;
          return roots?.length ? { ...retained, workspace_roots: roots } : retained;
        }), entry => this.isTerminalEvent(entry));
    } catch (cause) {
      const error = new Error(`Codex pending trace could not be persisted: ${String(cause)}`, { cause });
      error.name = 'CodexTurnJournalError';
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    await this.recovery.stop();
    if (this.hermesOwnerTimer) {
      clearInterval(this.hermesOwnerTimer);
      this.hermesOwnerTimer = undefined;
    }
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    for (const timer of this.piErrorFallbackTimers.values()) clearTimeout(timer);
    this.piErrorFallbackTimers.clear();

    await this.flush();

    const exportShutdowns = [...this.agentExportStates.values()].flatMap(
      (s) => s.exporters.map((e) => e.exporter?.shutdown()),
    );
    const providerShutdowns = [...this.agentConvertStates.values()].map(
      (s) => s.provider.shutdown(),
    );
    await Promise.allSettled([...exportShutdowns, ...providerShutdowns]);

    this.agentExportStates.clear();
    this.agentConvertStates.clear();
    this.cursorHistory.clear();
    logger.info('OTLP trace flusher shut down');
  }

  // --- Test seam ---

  async exportSpansForAgent(agentType: string, spans: ReadableSpan[]): Promise<void> {
    if (this.cfg.debug) {
      await this.writeDebugLog(agentType, spans);
    }
    // Fan out to every backend; each endpoint belongs to exactly one serviceName
    // group, so the spans reach each backend once.
    const serviceNames = [...new Set(
      this.endpoints.map((endpoint) => this.resolveEndpointServiceName(endpoint, agentType)),
    )];
    await Promise.all(
      serviceNames.map((serviceName) =>
        this.exportInBatches(this.getOrCreateExportState(agentType, serviceName), agentType, spans),
      ),
    );
  }

  // --- Internal ---

  private isTerminalEvent(entry: AgentActivityEntry): boolean {
    if (isLiveTurn(entry)) return entry['gen_ai.turn.end'] === true;
    if (entry['gen_ai.agent.type'] === 'dsh' && entry['error.type']) return isTerminalTurnEntry(entry);
    // The IDE persists a request terminal state separately from model output.
    if (isCodeBuddyIde(entry['gen_ai.agent.type'])) return entry['gen_ai.turn.end'] === true;
    if (resolveAgentSystem(String(entry['gen_ai.agent.type'] ?? '')) === 'antigravity'
      && entry['gen_ai.turn.end'] !== undefined) return entry['gen_ai.turn.end'];
    if (entry['agent.source'] === 'qwen-work-cn-collaboration') {
      return entry['event.name'] === 'other' && entry['gen_ai.turn.end'] === true;
    }
    if (entry['gen_ai.agent.type'] === 'copilot' && entry['gen_ai.copilot.source'] === 'hybrid-v2') return entry['gen_ai.turn.end'] === true;
    // V2 step completion (including a failed/retried model request) is not
    // execution completion. Preserve V1's existing finish-reason behavior.
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'opencode'
      && entry['agent.opencode.collection'] === 'v2') {
      return entry['gen_ai.turn.end'] === true;
    }
    // The passive Doubao adapter observes client message completion, not a
    // model finish reason. Only its explicit terminal boundary closes the turn.
    if (isDoubaoAgentType(normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')))) {
      if (entry['loongsuite.doubao_work.observation_scope'] === 'native_sandbox_execution') {
        return entry['event.name'] === 'other' && entry['loongsuite.doubao_work.local_execution_phase'] === 'end';
      }
      return entry['event.name'] === 'other' && entry['gen_ai.turn.end'] === true;
    }
    // Incremental Hermes producers emit errors/stop per API invocation. Only
    // their explicit lifecycle marker closes a turn (which may retry or run
    // tools after a model completion). Keep old installed producers compatible.
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'hermes'
      && entry['agent.hermes.collection'] === 'realtime-v1') {
      return entry['gen_ai.turn.end'] === true;
    }
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'qwen-code-cli'
      && entry['agent.qwen-code-cli.collection'] === 'foreground-v1') {
      return entry['gen_ai.agent.scope'] !== 'subagent' && entry['gen_ai.turn.end'] === true;
    }

    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'codex') {
      // A `stop` closes one Codex model wave, not necessarily the surrounding
      // transcript turn. The transcript input stamps this status only when it
      // has observed task_complete / turn_aborted, which is the lifecycle
      // boundary that is safe to flush.
      const turnStatus = entry['agent.codex.turn_status'];
      if (turnStatus !== 'completed' && turnStatus !== 'interrupted') return false;
      return entry['gen_ai.turn.end'] === true;
    }
    // A fixed-session cron can perform multiple provider attempts. Only its
    // observed outer job completion closes that turn. Older producers and
    // other OpenClaw runs retain their existing llm_output behavior.
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'openclaw') {
      if (entry['agent.openclaw.collection'] === 'cron-lifecycle-v1') {
        return entry['agent.openclaw.hook'] === 'cron_finished' && entry['gen_ai.turn.end'] === true;
      }
      return entry['agent.openclaw.hook'] === 'llm_output'
        || (entry['agent.openclaw.compatibility'] === 'legacy'
          && (entry['agent.openclaw.hook'] === 'agent_end' || entry['agent.openclaw.hook'] === 'legacy_cleanup')
          && entry['gen_ai.turn.end'] === true);
    }
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'grok-build') {
      // The Grok processor emits one explicit turn-terminal `other` record.
      // LLM finish reasons close model attempts, not the turn buffer itself;
      // requiring the terminal record also prevents a single-record delivery
      // path from flushing before later TOOL/terminal evidence arrives.
      return entry['event.name'] === 'other'
        && (hasTerminalFinishReason(entry['gen_ai.response.finish_reasons'])
          || hasFinishReason(
            entry['gen_ai.response.finish_reasons'],
            GROK_TERMINAL_FINISH_REASONS,
          ));
    }
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'claude-code') {
      // A failed attempt carries finish_reasons=['error']: a mid-turn retry
      // must not end the turn (its later records still arrive), so 'error' is
      // excluded here. The terminal API failure is flagged with
      // gen_ai.turn.end===true; successful turns end with a model stop reason.
      return entry['gen_ai.turn.end'] === true
        || hasFinishReason(
          entry['gen_ai.response.finish_reasons'],
          CLAUDE_CODE_TURN_TERMINAL_FINISH_REASONS,
        );
    }
    // trae-agent trajectories are polled incrementally, so an intermediate step
    // can carry a natural finish_reason='stop' (the model returned plain text
    // mid-run) while trae-agent keeps going to a later task_done step. Only the
    // converter-stamped gen_ai.turn.end on the finalized last step is the real
    // turn boundary; flushing on the intermediate 'stop' would split one ReAct
    // run into two duplicate traces under the same traceId.
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'trae-agent') {
      return entry['gen_ai.turn.end'] === true;
    }
    if (normalizeAgentType(String(entry['gen_ai.agent.type'] ?? '')) === 'pi-coding-agent') {
      // Pi retries a failed attempt inside the same turn, so a
      // finish_reasons=['error'] response is a model-attempt outcome, not the
      // turn boundary — sealing on it dropped every post-retry record of that
      // turn (field sample 2026-12-21, 56/255 spans exported). A natural
      // 'stop'/'cancelled' ends the turn immediately. Current plugins also
      // write an explicit gen_ai.turn.end on the turn's final settle record
      // (an `other` event), which closes a terminal error without waiting for
      // the bounded error fallback below.
      return entry['gen_ai.turn.end'] === true
        || hasFinishReason(
          entry['gen_ai.response.finish_reasons'],
          PI_TURN_TERMINAL_FINISH_REASONS,
        );
    }
    return hasTerminalFinishReason(entry['gen_ai.response.finish_reasons']);
  }

  private resolveGroupKey(entry: AgentActivityEntry): {
    source: TurnBuffer['keySource'];
    value: string;
    key: string;
  } {
    const localExecution = entry['loongsuite.doubao_work.native_execution_id'];
    if (isDoubaoAgentType(String(entry['gen_ai.agent.type'])) && entry['loongsuite.doubao_work.observation_scope'] === 'native_sandbox_execution'
      && typeof localExecution === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(localExecution)) {
      return { source: 'turn_id', value: localExecution, key: `doubao-local-execution:${entry.trace_id}:${localExecution}` };
    }
    const traceId = entry['trace_id'] as string | undefined;
    // The client can reuse chat_session_id. The producer trace identity also
    // includes queryMs, conversation and source scope; preserve that identity.
    if (isDoubaoAgentType(String(entry['gen_ai.agent.type'])) && traceId && VALID_TRACE_ID_RE.test(traceId)) {
      return { source: 'trace_id', value: traceId, key: `doubao-request:${traceId}` };
    }
    const turnId = entry['gen_ai.turn.id'] as string | undefined;
    if (turnId && turnId.length > 0) {
      const agentType = normalizeAgentType(String(entry['gen_ai.agent.type'] ?? ''));
      if (isLiveTurn(entry)) {
        return { source: 'turn_id', value: turnId, key: 'claude-code:' + codexTurnJournalGroupKey(entry) };
      }
      if (agentType === 'hermes') {
        const sessionId = entry['gen_ai.session.id'];
        if (typeof sessionId === 'string' && sessionId.length > 0) {
          // Older Hermes plugins reuse the native turn ID after session
          // compression. Match the durable journal's user/session/turn
          // identity so a terminal cannot export or acknowledge another
          // user's or session's independently persisted turn.
          return { source: 'turn_id', value: turnId,
            key: `hermes:${JSON.stringify([entry['user.id'] ?? null, sessionId, turnId])}` };
        }
      }
      if (agentType === 'codex') {
        return { source: 'turn_id', value: turnId,
          key: `codex:${[entry['user.id'], entry['gen_ai.session.id'], turnId]
            .map(v => typeof v === 'string' ? `${v.length}:${v}` : '0:').join('')}` };
      }
      if (agentType === 'workbuddy-ai') {
        // An imported native turn can also exist in the CN profile.
        return { source: 'turn_id', value: turnId,
          key: `workbuddy-ai:${JSON.stringify([traceId, entry['gen_ai.session.id'], turnId])}` };
      }
      if (isCodeBuddyIde(agentType)) {
        return { source: 'turn_id', value: turnId,
          key: `${agentType}:${JSON.stringify([traceId, entry['gen_ai.session.id'], turnId])}` };
      }
      if (resolveAgentSystem(agentType) === 'antigravity') {
        return { source: 'turn_id', value: turnId,
          key: `antigravity:${JSON.stringify([agentType, entry['gen_ai.session.id'], turnId])}` };
      }
      return { source: 'turn_id', value: turnId, key: `turn:${turnId}` };
    }

    if (traceId && VALID_TRACE_ID_RE.test(traceId)) {
      return { source: 'trace_id', value: traceId, key: `trace:${traceId}` };
    }

    const sessionId = entry['gen_ai.session.id'] as string | undefined;
    if (sessionId && sessionId.length > 0) {
      return { source: 'session_id', value: sessionId, key: `session:${sessionId}` };
    }

    const ephemeralId = (entry['event.id'] as string) ?? randomUUID();
    return { source: 'ephemeral', value: ephemeralId, key: `ephemeral:${ephemeralId}` };
  }

  private triggerFlush(buf: TurnBuffer, markFlushed = true): void {
    if (markFlushed) {
      this.flushedTurnKeys.add(buf.key);
    }
    this.turnBuffers.delete(buf.key);
    this.recordBufferRemoval(buf);
    void this.trackTurnExport(buf);
  }

  private trackTurnExport(buf: TurnBuffer): Promise<void> {
    const p = this.flushSingleTurn(buf).catch((err) => {
      if (buf.completed && buf.journalKey) this.recovery.retry(buf.journalKey, buf.key);
      logger.error(`Failed to flush turn ${buf.key}`, { err: String(err) });
    }).finally(() => {
      this.inFlightExports.delete(p);
    });
    this.inFlightExports.add(p);
    return p;
  }

  private async liveReceipts(buf: TurnBuffer): Promise<TraceDelivery> {
    const live = buf.live!;
    return live.receipts ??= buf.journalKey && this.codexJournal
      ? await this.codexJournal.delivery(buf.journalKey, []) : TraceDelivery.memory();
  }

  private flushProgress(buf: TurnBuffer): Promise<void> {
    const live = buf.live!;
    live.dirty = false;
    // Share the durable conversion queue with Stop. A terminal that races
    // this send must observe its receipts before it can export or ACK.
    const next = this.codexFlushTail.then(async () => {
      if (buf.completed || this.turnBuffers.get(buf.key) !== buf) return;
      // Respect the resident budget. Rehydrating a spilled journal on each
      // poll would re-read an ever growing turn and defeat the spill limit.
      // Terminal replay still exports every leaf without a success receipt.
      if (buf.spilledRecords) return;
      const records = buf.records;
      const progress = progressRecords(records, live.offset);
      live.offset = records.length;
      if (!progress || buf.completed) return;
      await this.convertAndExport(buf.agentType, progress.selected, undefined, {
        replaying: false, leaves: await this.liveReceipts(buf), readySteps: progress.ready,
      });
    }).catch(error => {
      // No receipt on failure. The terminal conversion retries those spans.
      logger.warn('Early trace export failed', { agentType: buf.agentType, error: String(error) });
    });
    this.codexFlushTail = next;
    return next;
  }

  private async flushCompleted(force = false): Promise<void> {
    const completed: TurnBuffer[] = [];
    const progress: Promise<void>[] = [];
    for (const [key, buf] of this.turnBuffers) {
      if (buf.live?.dirty && !buf.completed) progress.push(this.flushProgress(buf));
      // An explicit drain retains incomplete durable Antigravity prefixes too,
      // even when a later model response marked the buffer completed.
      const canForce = force && !(resolveAgentSystem(buf.agentType) === 'antigravity' &&
        this.hasDurableTraceJournal(buf.agentType));
      if (buf.completed && (canForce || !hasPendingAntigravityData(buf))) {
        completed.push(buf);
        this.flushedTurnKeys.add(key);
        this.turnBuffers.delete(key);
        this.recordBufferRemoval(buf);
      }
    }
    await Promise.allSettled(
      [...progress, ...completed.map((buf) => this.trackTurnExport(buf))],
    );
  }

  private flushSingleTurn(buf: TurnBuffer): Promise<void> {
    if (!buf.live && !this.codexJournal?.acceptsAgent(buf.agentType)) return this.flushSingleTurnReady(buf);
    // Rehydrate/convert one durable turn at a time. Otherwise a terminal burst
    // could materialize every large spooled turn before converter locks run.
    const next = this.codexFlushTail.then(() => this.flushSingleTurnReady(buf));
    this.codexFlushTail = next.catch(() => {});
    return next;
  }

  private async flushSingleTurnReady(buf: TurnBuffer): Promise<void> {
    if (buf.agentType === 'codex' && buf.completed && buf.spilledRecords && buf.journalKey
      && buf.keySource === 'turn_id') {
      const reader = this.codexJournal!.turnReader(buf.journalKey, this.endpoints.length > 1, this.prepareCodexReplay);
      const began = performance.now();
      await this.rehydrateCodexTurn(buf, reader);
      const counters = this.getRuntimeCounters('codex');
      const compatible = reader.canReplay();
      if (counters) {
        reader.sample('restore', counters);
        counters.codex_recovery_records_total = (counters.codex_recovery_records_total ?? 0) + buf.records.length;
        if (!compatible) counters.codex_batch_fallback_total = (counters.codex_batch_fallback_total ?? 0) + 1;
        counters.codex_restore_ms_total = (counters.codex_restore_ms_total ?? 0) + performance.now() - began;
        counters.codex_deferred_bytes_total = (counters.codex_deferred_bytes_total ?? 0) + reader.deferredBytes;
      }
      try {
        return await this.exportReadyTurn(buf, compatible ? reader : undefined);
      } finally {
        if (counters) {
          counters.codex_largest_restore_step_bytes =
            Math.max(counters.codex_largest_restore_step_bytes ?? 0, reader.maxStepBytes);
        }
        await reader.close();
      }
    } else {
      await this.rehydrateCodexTurn(buf);
    }
    return this.exportReadyTurn(buf);
  }

  private async exportReadyTurn(buf: TurnBuffer, reader?: CodexTurnReader): Promise<void> {
    // Backfill gen_ai.turn.id if needed (D4)
    if (buf.keySource !== 'turn_id') {
      for (const record of buf.records) {
        if (!record['gen_ai.turn.id']) {
          (record as Record<string, unknown>)['gen_ai.turn.id'] = buf.keyValue;
        }
      }
    }
    let records = buf.records;
    if (buf.pendingAntigravityPlanners || records.some(record => record['agent.antigravity.planner_joined'] === true)) {
      records = reconcileAntigravityPlanners(records);
    }
    if (buf.hermesAbandoned && records.length > 0) {
      // Only the export boundary needs this marker. Avoid cloning every event
      // in a large rehydrated turn or changing the journal-owned records.
      records = records.slice();
      records[0] = { ...records[0],
        'agent.hermes.collection.incomplete': true,
        'agent.hermes.collection.end_reason': 'producer_process_exited' };
    }
    // A late trae-agent finalize poll emits a control-plane marker when the
    // actual last llm.response was already buffered in an earlier cycle. The
    // marker closes the turn, but must never reach EventLog-to-Trace conversion:
    // the downstream library aggregates usage and selects parent output before
    // response-id merging, so a second response double-counts tokens or clears
    // ENTRY/AGENT output. A marker-only buffer has no reconstructible payload.
    const preparedRecords = buf.agentType === 'trae-agent'
      ? prepareTraeCollectionRecords(records)
      : records;
    let recordsForConversion = preparedRecords.filter(record => !isTraeFlushOnlyMarker(record));
    if ((buf.agentType === 'cursor' || buf.agentType === 'cursor-cli') && this.cfg.captureMessageContent !== false) {
      await this.cursorHistory.restore();
      recordsForConversion = this.cursorHistory.prepare(recordsForConversion);
    }
    if (recordsForConversion.length === 0) {
      if (buf.completed) await this.codexJournal?.acknowledge(buf.records);
      return;
    }
    // Keep run diagnostics separate from model records, including on journal replay.
    const runFailure = buf.agentType === 'trae-agent'
      ? preparedRecords.find(record => isTraeFlushOnlyMarker(record) && record['agent.trajectory.run.outcome'] === 'failed')
      : undefined;
    let delivery: DeliveryContext | undefined;
    if (buf.completed && buf.journalKey) {
      const replay = this.recovery.replaying(buf.journalKey);
      delivery = {
        reader,
        replaying: !!replay,
        paused: replay?.rejectedTargets,
        rejectedTargets: replay?.rejectedTargets && new Set(replay.rejectedTargets),
        receipts: !buf.live && this.endpoints.length > 1
          ? await this.codexJournal?.delivery(buf.journalKey, buf.records, reader?.fingerprint()) : undefined,
      };
    }
    if (buf.live) {
      delivery ??= { replaying: false };
      delivery.leaves = await this.liveReceipts(buf);
    }
    const exported = await this.convertAndExport(buf.agentType, recordsForConversion, runFailure, delivery);
    // Release the read handle before ACK unlinks the journal (including on Windows).
    await reader?.close();
    if (exported && this.codexJournal?.acceptsAgent(buf.agentType) && buf.completed) {
      await this.codexJournal.acknowledge(buf.records);
    } else if (!exported && buf.completed && buf.journalKey) {
      this.recovery.retry(buf.journalKey, buf.key, delivery);
    }
    // A normal terminal is already durable in the journal, even when an OTLP
    // endpoint failed. Only an abandoned turn needs its source retained for a
    // later recovery attempt after an unsuccessful export.
    const terminalDurable = !buf.hermesAbandoned && !!buf.journalKey && !!this.codexJournal
      && buf.records.every(record => this.codexJournal!.accepts(record));
    if (buf.completed && buf.agentType === 'hermes' && (exported || terminalDurable)) {
      this.releaseHermesSources(buf.key);
    }
  }

  private async convertAndExport(
    agentType: string,
    sourceRecords: AgentActivityEntry[],
    runFailure?: AgentActivityEntry,
    delivery?: DeliveryContext,
  ): Promise<boolean> {
    if (sourceRecords.length === 0) return true;
    // The buffered and journaled records retain the canonical source for
    // replay policy. Remove it before configurable resource/span projection.
    const traceRecords = agentType === 'trae-agent'
      ? sourceRecords.map(({ 'agent.trajectory.source.path': _sourcePath, ...record }) => record)
      : sourceRecords;
    // A restarted TraceLinker may no longer have the first input's upstream
    // association in memory. The durable prefix owns the selected trace.
    const traceId = delivery?.leaves && traceRecords[0]?.trace_id;
    const linked = traceId ? traceRecords.map(r => r.trace_id === traceId ? r : { ...r, trace_id: traceId }) : traceRecords;
    const records = await prepareTaskAttributes(linked, this.resolveMulticaTask);
    const projectedResourceAttributes = this.collectResourceAttributes(records);
    const resourceIdentity = this.resolveAgentResourceIdentity(agentType, records);
    // Convert once per distinct service.name (backends may split into user/inner
    // service names). Each service name owns an independent convert state, so the
    // common single-name case still converts exactly once.
    const serviceNames = [...new Set(
      this.endpoints.map((endpoint) => this.resolveEndpointServiceName(endpoint, agentType)),
    )];
    const results = await Promise.all(
      serviceNames.map((serviceName) => {
        const convertKey = this.buildConvertStateKey(agentType, serviceName, projectedResourceAttributes);
        const prev = this.convertLocks.get(convertKey) ?? Promise.resolve();
        const current = prev.then(() => this.doConvertAndExport(
          agentType,
          serviceName,
          records,
          projectedResourceAttributes,
          resourceIdentity,
          convertKey,
          runFailure,
          delivery,
        ));
        this.convertLocks.set(convertKey, current.then(() => undefined, () => undefined));
        return current;
      }),
    );
    return results.every(Boolean);
  }

  private async doConvertAndExport(
    agentType: string,
    serviceName: string,
    records: AgentActivityEntry[],
    projectedResourceAttributes: Record<string, ResourceProjectionValue>,
    resourceIdentity: AgentResourceIdentity,
    convertKey: string,
    runFailure?: AgentActivityEntry,
    delivery?: DeliveryContext,
  ): Promise<boolean> {
    const convertState = this.getOrCreateConvertState(
      agentType,
      serviceName,
      projectedResourceAttributes,
      resourceIdentity,
      convertKey,
    );
    const { provider, inMem, toolSpanIds, llmSpanIds, idGenerator } = convertState;
    convertState.active += 1;
    let grokMetadata: GrokConversionMetadata = { systemInstructions: [] };
    let openClawIdentity: OpenClawIdentityMetadata = {};
    let streamedExportSucceeded: boolean | undefined;

    try {
      try {
        // Inject user-defined custom attributes (config/env/file) into trace
        // spans only — never the event log. Resolved per turn so the mutable
        // file is picked up on change. Values are fill-only stamped onto record
        // copies (originals untouched) so passthroughKeys can read them; git.*
        // are already on the records and only need to be listed as keys.
        const customAttrs = this.globalAttributesProvider?.resolve() ?? {};
        const customKeys = Object.keys(customAttrs);
        // Hooks identify explicit env attributes per invocation. Prefixes independently
        // select additional native fields and records from older producers.
        const prefixKeys = this.spanAttributePassthroughPrefixes.length === 0
          ? []
          : [...new Set(
              records.flatMap(r =>
                Object.keys(r).filter(k =>
                  // Defense-in-depth: never surface reserved/pipeline keys even if a
                  // misconfigured prefix (e.g. "gen_ai.") happens to match them.
                  !isReservedKey(k) &&
                  this.spanAttributePassthroughPrefixes.some(p => k.startsWith(p)),
                ),
              ),
            )];
        const agentSpecificKeys = agentType === 'grok-build' ? GROK_PASSTHROUGH_KEYS
          : agentType === 'pi-coding-agent' ? ['agent.pi.preset']
          : agentType === 'openclaw' ? OPENCLAW_COMPAT_PASSTHROUGH_KEYS
          : agentType === 'copilot' ? ['gen_ai.copilot.telemetry.source']
          : agentType === 'trae-agent' ? TRAE_COLLECTION_PASSTHROUGH_KEYS
          : QODER_TRANSCRIPT_AGENT_TYPES.has(agentType) ? ['agent.transcript_incomplete', ...QODER_RESPONSE_KEYS] : [];
        const selectedKeys = new Set<string>([
          ...DEFAULT_GIT_PASSTHROUGH_KEYS,
          ...USER_IDENTITY_PASSTHROUGH_KEYS,
          ...GEN_AI_HIERARCHY_PASSTHROUGH_KEYS,
          ...(agentType === 'qoder-cli' ? [] : TASK_SPAN_KEYS),
          ...(agentType === 'openclaw' || agentType === 'hermes' ? ['agent.pilot.request_context.truncated'] : []),
          ...(agentType === 'hermes' ? ['agent.hermes.profile'] : []),
          ...(agentType === 'dsh' ? [DSH_PRESET] : []),
          ...agentSpecificKeys,
          ...customKeys,
          ...prefixKeys,
        ]);
        for (const record of records) {
          for (const key of invocationSpanKeys(record)) selectedKeys.add(key);
        }
        const passthroughKeys = [...selectedKeys];
        let recordsForConversion = customKeys.length === 0
          ? records
          : records.map((r) => {
              const copy: AgentActivityEntry = { ...r };
              for (const [k, v] of Object.entries(customAttrs)) {
                if (copy[k] === undefined) copy[k] = v;
              }
              return copy;
            });
        if (agentType === 'openclaw') {
          recordsForConversion = prepareOpenClawCollectionRecords(recordsForConversion);
          const prepared = prepareOpenClawIdentityRecords(recordsForConversion);
          recordsForConversion = prepared.records;
          openClawIdentity = prepared.metadata;
        }
        if (agentType === 'grok-build') {
          const prepared = prepareGrokConversionRecords(recordsForConversion);
          recordsForConversion = prepared.records;
          grokMetadata = prepared.metadata;
        }

        // agent.input is a compatibility copy of the input-bearing `other`.
        // Keep it in the normal OTLP flusher path, but exclude it at the
        // EventLog-to-Trace boundary so the converter does not emit an extra
        // empty STEP for the duplicate input boundary.
        const traceConversionRecords = prepareTraceEvents(recordsForConversion);
        // Legacy Claude turns can carry the native interaction's parent on
        // the final response. The SDK only reads upstream ids from 'other'.
        if (agentType === 'claude-code' && !delivery?.leaves) {
          const end = traceConversionRecords.find(r => r['gen_ai.turn.end'] && r['agent.claude-code.native_trace'] === true);
          const upstream = end?.['agent.claude-code.upstream_parent'];
          if (end && typeof upstream === 'string' && /^(?!0{16}$)[0-9a-f]{16}$/.test(upstream)
            && !traceConversionRecords.some(r => r['event.name'] === 'other' && r.parent_span_id)) {
            // A request/response pair may have no prompt marker at all.
            traceConversionRecords.push({
              'event.name': 'other', 'event.id': end['event.id'] + ':upstream', time_unix_nano: end.time_unix_nano,
              'user.id': end['user.id'], 'gen_ai.agent.type': agentType, 'gen_ai.session.id': end['gen_ai.session.id'],
              'gen_ai.turn.id': end['gen_ai.turn.id'], trace_id: end.trace_id, parent_span_id: upstream,
            });
          }
        }

        // Drop orphan llm.request / tool.call events before conversion so the
        // converter doesn't emit empty LLM/TOOL spans with duration=0 and
        // missing output.messages / tool.call.result. This happens when a
        // turn is interrupted before llm.response / tool.result arrive (e.g.
        // user Ctrl+C, agent errored mid-step). The converter library would
        // otherwise still emit a span for the orphan request/call.
        const sanitized = dropOrphanPairs(traceConversionRecords);
        // Clear parent_span_id on metadata-only "other" events (e.g. trae-cn's
        // ENTRY/AGENT/STEP synthetic spans). The converter reads parent_span_id
        // from "other" events to resolve the turn's upstream traceparent parent,
        // and flags multiple different values as "Inconsistent parent_span_id
        // within turn". But trae-cn emits a chain of ENTRY→AGENT→STEP "other"
        // events with intra-trace parent pointers (AGENT.parent=ENTRY.span_id,
        // STEP.parent=AGENT.span_id) — these are span-tree nodes, NOT upstream
        // traceparent markers. The converter discards them anyway (they lack
        // gen_ai.input.messages), so clearing parent_span_id here only
        // suppresses the false inconsistency warning without affecting span
        // tree construction. User-input "other" events (with
        // gen_ai.input.messages) keep their parent_span_id.
        const withCleanParents = stripIntraTraceParentSpanIds(sanitized);
        toolSpanIds.prepare(withCleanParents);
        llmSpanIds.prepare(withCleanParents);
        let result;
        const counters = this.getRuntimeCounters(agentType);
        const convertStarted = performance.now();
        let streamExportDurationMs = 0;
        let succeeded = false;
        let cleanup: (() => void) | undefined;
        try {
          let handler = agentType === 'dsh' ? withDshReasoning(records, convertState.handler) : convertState.handler;
          if ((agentType === 'cursor' || agentType === 'cursor-cli') && this.cfg.captureMessageContent !== false) {
            const policy = this.cfg.agents?.[agentType] ?? this.cfg.agents?.cursor;
            if (policy?.captureMessageContent !== false && policy?.captureToolDefinitions !== false) {
              handler = withCursorTools(records, handler);
            }
          }
          const prepared: PreparedConversion = delivery?.leaves ? prepareLiveTurn(withCleanParents, handler, idGenerator)
            : agentType === 'codex' ? prepareCodexTurn(withCleanParents, { handler, idGenerator })
            : QODER_TRANSCRIPT_AGENT_TYPES.has(agentType) ? prepareQoderTurn(withCleanParents, { handler, idGenerator })
            : (agentType === 'hermes' || agentType === 'openclaw' || agentType === 'opencode'
              || (isCodeBuddyIde(agentType) && withCleanParents.some(r => r['gen_ai.agent.scope'] === 'subagent')))
              ? prepareDelegatedTurn(withCleanParents, handler, idGenerator)
            : (agentType === 'trae-cn' || agentType === 'workbuddy-ai' || agentType === 'claude-code')
              ? prepareIndependentTurn(withCleanParents, handler, idGenerator)
              : { records: withCleanParents, handler, removedEntryCount: 0 };
          cleanup = prepared.cleanup;
          // Existing process-wide OTel env vars may still request content on
          // spans. Enforce this flusher's explicit opt-out at the conversion
          // boundary instead of relying on env defaults.
          let conversionRecords = this.cfg.captureMessageContent === false
            ? prepared.records.map(stripAgentMessageContent)
            : prepared.records;
          if (agentType === 'trae-agent') {
            // The event-log converter reads agent identity from an input
            // boundary. An empty delta keeps that identity without content.
            conversionRecords = conversionRecords.map(record =>
              isTraePreResponseFailure(record) && record['gen_ai.turn.start'] === true
                ? { ...record, 'gen_ai.input.messages_delta': [] } : record);
          }
          const qwenCollaboration = conversionRecords.some(record => record['agent.source'] === 'qwen-work-cn-collaboration');
          const hasTraeHistory = agentType === 'trae-cn' && records.some(r => Array.isArray(r['loongsuite.trae_cn.model_responses']));
          const reader = this.cfg.captureMessageContent === false ? undefined : delivery?.reader;
          const stream = (qwenCollaboration || hasTraeHistory) ? null : planTurnStream(conversionRecords, {
            handler: prepared.handler, passthroughKeys, reader, takeRequestTools: prepared.takeRequestTools,
          });
          if (agentType === 'qoder-cli') {
            emitQoderStartup(recordsForConversion, provider.getTracer('loongsuite-pilot.qoder.startup'),
              idGenerator, [...customKeys, ...prefixKeys]);
          }
          if (stream) {
            streamedExportSucceeded = true;
            const reasoning = { seen: false, total: 0 };
            let pending: ReadableSpan[] = [];
            let pendingBytes = 0;
            let grokInstructionsApplied = false;
            const limit = this.cfg.maxExportBatchBytes ?? DEFAULT_MAX_EXPORT_BATCH_BYTES;
            let sentBatch = false;
            const exportPending = async (final = false) => {
              if (!pending.length) return;
              const batch = pending;
              pending = [];
              pendingBytes = 0;
              const metadata = grokInstructionsApplied ? { ...grokMetadata, systemInstructions: [] } : grokMetadata;
              // If everything fits in the final drain, write one whole-turn
              // receipt per destination. Earlier chunks still need batch IDs.
              const exported = await this.exportConvertedSpans(agentType, serviceName, records, batch,
                metadata, openClawIdentity, runFailure, reasoning, delivery, sentBatch || !final);
              sentBatch = true;
              if (batch.some(span => span.attributes['gen_ai.span.kind'] === 'LLM')) grokInstructionsApplied = true;
              streamedExportSucceeded = exported && streamedExportSucceeded;
            };
            result = await stream(async final => {
              reader?.sample('convert', counters);
              const exportStarted = performance.now();
              try {
                await provider.forceFlush();
                // Native forceFlush does not await InMemorySpanExporter's timer
                // callbacks. Drain explicitly only for incremental execution.
                await inMem.drain();
                const spans = inMem.getFinishedSpans();
                inMem.reset();
                for (const span of spans) {
                  const size = estimateSpanSize(span);
                  if (pending.length && pendingBytes + size > limit) await exportPending();
                  pending.push(span);
                  pendingBytes += size;
                  if (pendingBytes >= limit) await exportPending();
                }
                if (final) await exportPending(true);
              } finally {
                streamExportDurationMs += performance.now() - exportStarted;
              }
            });
          } else {
            // Preserve batch semantics for shapes that did not pass the stream
            // preflight. Never switch executors after a partial export.
            if (reader) {
              if (counters) counters.codex_batch_fallback_total = (counters.codex_batch_fallback_total ?? 0) + 1;
              conversionRecords = await reader.restore(conversionRecords);
              reader.sample('convert', counters);
            }
            prepared.takeRequestTools?.(conversionRecords);
            const convert = qwenCollaboration ? convertQwenWorkCollaborationTurn
              : agentType === 'qwen-code-cli' ? convertQwenSubagents
              : isDoubaoAgentType(agentType) ? convertDoubaoWorkTurn
              : convertEventLogToTrace;
            result = convert(
              conversionRecords,
              { handler: prepared.handler, strict: false, passthroughKeys,
                ...(isDoubaoAgentType(agentType) ? { observationTracer: provider.getTracer('@loongsuite/pilot-doubao-local-observation') } : {}) },
            );
          }
          result.spanCount -= prepared.removedEntryCount;
          succeeded = true;
        } finally {
          cleanup?.();
          toolSpanIds.clear();
          llmSpanIds.clear();
          if (counters) {
            counters.converter_calls_total++;
            counters.converter_duration_ms_total += Math.max(0, performance.now() - convertStarted - streamExportDurationMs);
            if (!succeeded) counters.converter_failed_total++;
          }
        }
        if (result.warnings.length > 0) {
          logger.warn(`Conversion warnings for ${agentType}`, { warnings: result.warnings.join('; ') });
        }
      } catch (err) {
        logger.error(`convertEventLogToTrace failed for ${agentType}`, { err: String(err) });
        // Reset the shared in-memory exporter even on conversion failure: a
        // partial run may have already pushed spans into it via the handler,
        // and leaving them would pollute the next call's getFinishedSpans()
        // snapshot — leaking spans across turns and ultimately producing
        // duplicate span IDs that ARMS rejects, which looks like "OTLP trace
        // not exported, pollutes subsequent sessions". Resetting here keeps
        // each convert attempt's span set isolated.
        inMem.reset();
        if (delivery) delivery.retryable = true;
        return false;
      }

      if (streamedExportSucceeded !== undefined) {
        if (delivery?.receipts) {
          for (const { id } of this.getOrCreateExportState(agentType, serviceName).exporters) {
            await delivery.receipts.complete(id);
          }
        }
        return streamedExportSucceeded;
      }
      await provider.forceFlush();
      const spans = inMem.getFinishedSpans();
      inMem.reset();
      return await this.exportConvertedSpans(agentType, serviceName, records, spans, grokMetadata, openClawIdentity, runFailure, undefined, delivery);
    } catch (err) {
      logger.error(`convert and export failed for ${agentType}`, { err: String(err) });
      if (delivery) delivery.retryable = true;
      return false;
    } finally {
      convertState.active -= 1;
      this.evictConvertStates();
    }
  }

  /** The same enrichment and fan-out contract for batch and streamed spans. */
  private async exportConvertedSpans(
    agentType: string,
    serviceName: string,
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
    grokMetadata: GrokConversionMetadata,
    openClawIdentity: OpenClawIdentityMetadata,
    runFailure?: AgentActivityEntry,
    reasoning?: { seen: boolean; total: number },
    delivery?: DeliveryContext,
    partialTurn = false,
  ): Promise<boolean> {
    if (delivery?.leaves) {
      const targets = this.getOrCreateExportState(agentType, serviceName).exporters;
      const { leaves, readySteps } = delivery;
      const end = records.find(r => r['gen_ai.turn.end']);
      const reason = end?.['agent.claude-code.end_reason'];
      const upstream = end?.['agent.claude-code.upstream_parent'];
      spans = spans.filter(span => {
        const kind = span.attributes['gen_ai.span.kind'];
        if (readySteps && kind !== 'LLM' && kind !== 'TOOL'
          && !(kind === 'STEP' && readySteps.has(span.spanContext().spanId))) return false;
        if (kind === 'ENTRY' && end?.['agent.claude-code.native_trace'] === true
          && typeof upstream === 'string' && /^(?!0{16}$)[0-9a-f]{16}$/.test(upstream)) {
          Object.assign(span, { parentSpanId: upstream });
        }
        if ((reason === 'cancelled' || reason === 'incomplete') && (kind === 'ENTRY' || kind === 'AGENT')) {
          span.attributes['agent.claude-code.end_reason'] = reason;
          Object.assign(span.status, { code: SpanStatusCode.ERROR, message: reason });
        }
        return targets.some(target => leaves.pending(target.id, span));
      });
    }
    if (spans.length === 0) return true;
    // The explicit marker closes the Codex buffer, even when the last
    // response arrived in an earlier batch or there was no response at all.
    const end = records.at(-1);
    if (agentType === 'codex' && end?.['gen_ai.turn.end'] === true) {
      const interrupted = end['agent.codex.turn_status'] === 'interrupted';
      const reason = end['agent.codex.abort_reason'];
      const errorType = end['error.type'];
      for (const span of spans) {
        const kind = span.attributes['gen_ai.span.kind'];
        if (kind !== 'ENTRY' && kind !== 'AGENT') continue;
        if (interrupted) {
          // The converter copies the last model output to both roots, even on abort.
          delete span.attributes['gen_ai.output.messages'];
          span.attributes['agent.codex.turn_status'] = 'interrupted';
          if (typeof reason === 'string') span.attributes['agent.codex.abort_reason'] = reason;
        }
        if (errorType) {
          span.attributes['error.type'] = errorType;
          Object.assign(span.status, { code: SpanStatusCode.ERROR });
        }
      }
    }
    if (agentType === 'hermes' && records.some(record =>
      record['agent.hermes.collection.end_reason'] === 'producer_process_exited')) {
      for (const span of spans) {
        span.attributes['agent.hermes.collection.incomplete'] = true;
        span.attributes['agent.hermes.collection.end_reason'] = 'producer_process_exited';
      }
    }
    if (agentType === 'trae-agent') {
      if (runFailure) {
        const message = runFailure['error.message'];
        for (const span of spans) {
          const kind = span.attributes['gen_ai.span.kind'];
          if (kind !== 'ENTRY' && kind !== 'AGENT') continue;
          Object.assign(span.status, { code: SpanStatusCode.ERROR });
          span.attributes['agent.trajectory.run.outcome'] = 'failed';
          span.attributes['error.type'] = 'trae_agent.run_failed';
          if (this.cfg.captureMessageContent !== false && typeof message === 'string') {
            span.attributes['error.message'] = message;
          }
        }
      }
      enrichTraePreResponseFailure(records, spans);
      enrichTraeCacheUsage(records, spans);
    }
    if (agentType === 'trae-cn') {
      for (const span of spans) {
        if (span.attributes['gen_ai.span.kind'] !== 'LLM') continue;
        const response = records.find(r => r['event.name'] === 'llm.response' &&
          r.span_id === span.spanContext().spanId);
        for (const [key, value] of Object.entries(response ?? {})) {
          if ((key.startsWith('agent.trae-cn.hub.') || key === 'gen_ai.usage.reasoning_tokens' ||
              key === 'gen_ai.usage.cache_creation.input_tokens') &&
              (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
            span.attributes[key] = value;
          }
        }
      }
    }
    if (agentType === 'trae-cn') {
      spans = omitEmptyTraeModelSpans(expandTraeHistory(records, spans));
      this.enrichToolResultAttributes(records, spans, 'TRAE-CN');
    }
    applyTaskAttributes(agentType, records, spans);
    if (agentType === 'opencode') this.enrichToolResultAttributes(records, spans, 'OpenCode');
    applyQoderWorkStepTiming(records, spans);
    this.enrichToolSkillAttributes(records, spans);
    this.enrichMultimodalAttributes(records, spans);
    if (agentType === 'dsh' && !records.some(record => record.parent_span_id)) {
      // DSH derives a trace ID per turn. The converter carries it through a
      // virtual parent that must not appear as a missing upstream DSH span.
      for (const span of spans) {
        if (span.attributes['gen_ai.span.kind'] === 'ENTRY' && span.parentSpanId === '0000000000000001') {
          Object.assign(span, { parentSpanId: undefined });
        }
      }
    }
    if (agentType === 'openclaw') {
      this.enrichOpenClawIdentityAttributes(openClawIdentity, spans);
      this.enrichOpenClawSessionKey(records, spans);
      this.enrichToolResultAttributes(records, spans, 'OpenClaw');
      this.enrichOpenClawLlmAttributes(records, spans);
      if (reasoning) {
        for (const span of spans) {
          const value = span.attributes['gen_ai.usage.reasoning_tokens'];
          if (span.attributes['gen_ai.span.kind'] === 'LLM' && typeof value === 'number') {
            reasoning.seen = true;
            reasoning.total += value;
          }
        }
        if (reasoning.seen) {
          for (const span of spans) {
            if (span.attributes['gen_ai.span.kind'] === 'AGENT') span.attributes['gen_ai.usage.reasoning_tokens'] = reasoning.total;
          }
        }
      }
    }
    if (agentType === 'pi-coding-agent') {
      // Pi supplies a trace ID even for standalone turns. The converter's
      // virtual parent carries that ID but does not represent an upstream span.
      const root = spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY'
        && span.parentSpanId === '0000000000000001');
      if (root && !records.some(record => record.parent_span_id)) {
        Object.assign(root, { parentSpanId: undefined });
      }
    }
    if (agentType === 'claude-code' || agentType === 'dsh') this.enrichModelRequestAttributes(records, spans);
    if (agentType === 'grok-build') this.enrichGrokBuildSpans(records, spans, grokMetadata);
    if (agentType === 'qwen-work-cn') {
      const nativeRecords = records.filter(record => record['agent.source'] === 'qwen-work-cn-native');
      if (nativeRecords.length > 0) {
        this.enrichToolResultAttributes(nativeRecords, spans, 'QwenWorkCN');
        const modelErrors = new Map(nativeRecords.filter(record => record['event.name'] === 'llm.response' && record['error.type'])
          .map(record => [record['gen_ai.response.id'], record]));
        for (const span of spans) {
          const kind = span.attributes['gen_ai.span.kind'];
          if (kind === 'ENTRY' && span.parentSpanId === '0000000000000001'
            && !records.some(record => record.parent_span_id === span.parentSpanId)) {
            Object.assign(span, { parentSpanId: undefined });
          }
          if (kind === 'LLM') {
            const error = modelErrors.get(span.attributes['gen_ai.response.id'] as string);
            if (error) {
              span.attributes['error.type'] = error['error.type'];
              if (error['error.message']) span.attributes['error.message'] = error['error.message'];
              Object.assign(span.status, { code: SpanStatusCode.ERROR, message: error['error.message'] });
            }
          }
        }
      }
      const withoutResponseModel = new Set(records.filter(record => record['event.name'] === 'llm.response'
        && record['gen_ai.response.id'] && !record['gen_ai.response.model']).map(record => record['gen_ai.response.id']));
      for (const span of spans) {
        if (span.attributes['gen_ai.span.kind'] === 'LLM'
          && withoutResponseModel.has(span.attributes['gen_ai.response.id'] as string)) {
          // The shared converter falls back to the requested model when the response model is absent.
          delete span.attributes['gen_ai.response.model'];
        }
      }
    }
    if (records.some(record => record['agent.source'] === 'qwen-work-cn-collaboration')) {
      const start = records.find(record => record['gen_ai.turn.start'] === true);
      const terminal = records.find(record => record['gen_ai.turn.end'] === true);
      const hasProvider = records.some(record => typeof record['gen_ai.provider.name'] === 'string'
        && record['gen_ai.provider.name'].trim().length > 0);
      const startNano = start?.time_unix_nano;
      const endNano = terminal?.time_unix_nano;
      const validTimes = typeof startNano === 'string' && /^\d+$/.test(startNano)
        && typeof endNano === 'string' && /^\d+$/.test(endNano)
        && BigInt(endNano) > BigInt(startNano);
      for (const span of spans) {
        if (!['ENTRY', 'AGENT'].includes(String(span.attributes['gen_ai.span.kind']))) continue;
        // The shared converter defaults an absent provider to "unknown". A
        // collaboration card cannot establish a model provider, so omit it.
        if (!hasProvider) delete span.attributes['gen_ai.provider.name'];
        span.attributes['loongsuite.qwenworkcn.observation_scope'] = 'collaboration_conversation';
        const source = terminal?.['loongsuite.qwenworkcn.completion_time_source'];
        if (typeof source === 'string') span.attributes['loongsuite.qwenworkcn.completion_time_source'] = source;
        if (validTimes) {
          const toHrTime = (value: bigint): [number, number] => [
            Number(value / 1_000_000_000n), Number(value % 1_000_000_000n),
          ];
          const from = BigInt(startNano), to = BigInt(endNano);
          Object.defineProperties(span, {
            startTime: { value: toHrTime(from), configurable: true },
            endTime: { value: toHrTime(to), configurable: true },
            duration: { value: toHrTime(to - from), configurable: true },
          });
        }
      }
    }
    if (isDoubaoAgentType(agentType)) {
      this.enrichDoubaoWorkSpans(agentType, records, spans);
      enrichDoubaoClientRequest(records, spans);
    }
    if (isCodeBuddyIde(agentType)) {
      const terminal = records.find(record => record['gen_ai.turn.end'] === true);
      const reasons = terminal?.['gen_ai.response.finish_reasons'];
      const outcome = reasons?.find(reason => reason === 'error' || reason === 'cancelled');
      const toolOutcomes = new Map(records.filter(record => record['event.name'] === 'tool.result')
        .map(record => [record['gen_ai.tool.call.id'], record]));
      const modelErrors = new Map(records.filter(record => record['event.name'] === 'llm.response' && record['error.type'])
        .map(record => [record['gen_ai.response.id'], record['error.type']]));
      for (const span of spans) {
        span.attributes['gen_ai.framework'] = agentType;
        const kind = span.attributes['gen_ai.span.kind'];
        if (kind === 'ENTRY' && span.parentSpanId === '0000000000000001'
          && !records.some(record => record.parent_span_id === span.parentSpanId)) {
          // The util carries an explicitly supplied trace ID in a virtual parent.
          Object.assign(span, { parentSpanId: undefined });
        }
        if (outcome && (kind === 'ENTRY' || kind === 'AGENT')) {
          span.attributes['error.type'] = terminal?.['error.type'] ?? 'codebuddy.request_cancelled';
          Object.assign(span.status, { code: SpanStatusCode.ERROR });
        }
        if (kind === 'TOOL') {
          const result = toolOutcomes.get(this.nonEmptyString(span.attributes['gen_ai.tool.call.id']));
          const status = result?.['tool.result.status'];
          if (status) span.attributes['tool.result.status'] = status;
          if (status === 'failure' || status === 'cancelled') {
            span.attributes['error.type'] = result?.['error.type'] ?? 'codebuddy.tool_cancelled';
            Object.assign(span.status, { code: SpanStatusCode.ERROR });
          }
        } else if (kind === 'LLM') {
          const error = modelErrors.get(this.nonEmptyString(span.attributes['gen_ai.response.id']));
          if (error) {
            span.attributes['error.type'] = error;
            Object.assign(span.status, { code: SpanStatusCode.ERROR });
          }
        }
      }
    }
    if (QODER_TRANSCRIPT_AGENT_TYPES.has(agentType)) {
      // One qoder batch can carry several turns; only the failed ones are errors.
      const failed = new Set(records.filter(record => record['error.type'] === 'qoder.turn_failed')
        .map(record => record['gen_ai.turn.id']));
      for (const span of spans) {
        const kind = span.attributes['gen_ai.span.kind'];
        const turnId = span.attributes['gen_ai.turn.id'];
        if ((kind !== 'ENTRY' && kind !== 'AGENT') || typeof turnId !== 'string' || !failed.has(turnId)) continue;
        span.attributes['error.type'] = 'qoder.turn_failed';
        Object.assign(span.status, { code: SpanStatusCode.ERROR });
      }
    }
    if (resolveAgentSystem(agentType) === 'antigravity') {
      const cancelledResponses = new Set(records.filter(record => record['event.name'] === 'llm.response'
        && record['error.type'] === 'antigravity.model_cancelled').map(record => record['gen_ai.response.id']));
      for (const span of spans) {
        if (span.attributes['gen_ai.span.kind'] === 'LLM'
          && cancelledResponses.has(span.attributes['gen_ai.response.id'] as string)) {
          Object.assign(span.status, { code: SpanStatusCode.ERROR, message: 'model request cancelled' });
          span.attributes['error.type'] = 'antigravity.model_cancelled';
        }
      }
      const entry = spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY'
        && span.parentSpanId === '0000000000000001');
      // The converter uses a virtual parent to carry a supplied trace_id.
      // Export independent Antigravity executions as roots.
      if (entry && !records.some(record => record['event.name'] === 'other'
        && record.parent_span_id === entry.parentSpanId)) {
        Object.assign(entry, { parentSpanId: undefined });
      }
    }

    applySessionAliasAttributes(spans);
    spans = await this.spanEnrichers.enrich(spans, { agentType, serviceName });
    this.patchCopilotCustomAttributes(spans, records);

    // Enrichers can reattach source fields after conversion. Apply the same
    // schema and content opt-out to final attributes and events before debug or export.
    for (const span of spans) {
      normalizeGuardrailFields(span.attributes as Record<string, unknown>);
      for (const event of span.events) {
        if (event.attributes) normalizeGuardrailFields(event.attributes as Record<string, unknown>);
      }
      if (this.cfg.captureMessageContent === false) {
        removeMessageContentFields(span.attributes as Record<string, unknown>);
        for (const event of span.events) {
          if (event.attributes) removeMessageContentFields(event.attributes as Record<string, unknown>);
        }
      }
    }

    const exportState = this.getOrCreateExportState(agentType, serviceName);

    if (this.cfg.debug) await this.writeDebugLog(agentType, spans);

    if (!delivery?.reader) return this.exportInBatches(exportState, agentType, spans, delivery, partialTurn);
    const started = performance.now();
    const counters = this.getRuntimeCounters(agentType);
    try {
      return await this.exportInBatches(exportState, agentType, spans, delivery, partialTurn);
    } finally {
      delivery.reader.sample('export', counters);
      if (counters) counters.codex_export_ms_total = (counters.codex_export_ms_total ?? 0) + performance.now() - started;
    }
  }

  private enrichDoubaoWorkSpans(agentType: DoubaoClient, records: AgentActivityEntry[], spans: ReadableSpan[]): void {
    const clients = new Set(records.map(record => record['loongsuite.doubao_work.client'])
      .filter((client): client is 'doubao' | 'doubao-work' => client === 'doubao' || client === 'doubao-work'));
    const client = clients.size === 1 ? [...clients][0] : undefined;
    const terminal = [...records].reverse().find(record => record['gen_ai.turn.end'] === true);
    const outcome = terminal?.['loongsuite.doubao_work.client_outcome'];
    const hasUpstreamParent = records.some(record => record['event.name'] === 'other'
      && typeof record.parent_span_id === 'string'
      && /^[0-9a-f]{16}$/.test(record.parent_span_id)
      && !/^0+$/.test(record.parent_span_id));
    for (const span of spans) {
      if (client) span.attributes['loongsuite.doubao_work.client'] = client;
      if (terminal?.['loongsuite.doubao_work.mode'] === 'chat') span.attributes['loongsuite.doubao_work.mode'] = 'chat';
      span.attributes['gen_ai.framework'] = agentType;
      const kind = span.attributes['gen_ai.span.kind'];
      if (kind !== 'ENTRY' && kind !== 'AGENT') continue;
      for (const key of ['loongsuite.doubao_work.selected_skills', 'loongsuite.doubao_work.selected_partners']) {
        const values = terminal?.[key];
        if (Array.isArray(values) && values.length <= 32 && values.every(value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value))) span.attributes[key] = values as string[];
      }
      // util beta.13 preserves trace_id via a virtual parent. A locally
      // identified turn has no external parent; retain only explicit linking.
      if (kind === 'ENTRY' && !hasUpstreamParent) {
        Object.assign(span, { parentSpanId: undefined });
      }
      // A received reply (including capacity/entitlement notices) says nothing
      // about business success. No native model finish reason is synthesized.
      const failed = outcome === 'error' || outcome === 'cancelled';
      Object.assign(span.status, { code: failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET });
      if (failed) {
        span.attributes['error.type'] = outcome === 'cancelled'
          ? 'doubao.client_request_cancelled' : 'doubao.client_request_failed';
      }
    }
  }

  private async exportInBatches(
    exportState: AgentExportState,
    agentType: string,
    spans: ReadableSpan[],
    delivery?: DeliveryContext,
    streaming = false,
  ): Promise<boolean> {
    const maxBytes = this.cfg.maxExportBatchBytes ?? DEFAULT_MAX_EXPORT_BATCH_BYTES;
    const batches: ReadableSpan[][] = [];
    let current: ReadableSpan[] = [];
    let currentSize = 0;

    for (const span of spans) {
      const size = estimateSpanSize(span);
      if (current.length > 0 && currentSize + size > maxBytes) {
        batches.push(current);
        current = [];
        currentSize = 0;
      }
      current.push(span);
      currentSize += size;
    }
    if (current.length > 0) batches.push(current);

    if (batches.length > 1) {
      logger.info(`Exporting ${spans.length} spans in ${batches.length} batches`, { agentType, maxBytes });
    }

    // Fan out per-endpoint in parallel: each backend drains its own batches
    // sequentially, but backends run concurrently — so a slow/hung backend
    // only delays itself, not the healthy ones (no head-of-line blocking).
    const results = await Promise.allSettled(
      exportState.exporters.map(endpoint =>
        this.exportBatchesToEndpoint(endpoint, agentType, batches, streaming, delivery),
      ),
    );
    if (delivery && results.some(result => result.status === 'rejected')) delivery.retryable = true;
    return results.every(result => result.status === 'fulfilled' && result.value);
  }

  private async exportBatchesToEndpoint(
    endpoint: ExportTarget,
    agentType: string,
    batches: ReadableSpan[][],
    streaming: boolean,
    delivery?: DeliveryContext,
  ): Promise<boolean> {
    const target = endpoint.id;
    if (delivery?.paused?.has(target)) return false;
    let succeeded = true;
    for (const batch of batches) {
      if (delivery?.leaves) {
        const pending = batch.filter(span => delivery.leaves!.pending(target, span));
        if (!pending.length) continue;
        if (await this.doExport(endpoint, agentType, pending, delivery)) {
          await delivery.leaves.confirm(target, pending);
        } else succeeded = false;
        continue;
      }
      const send = () => this.doExport(endpoint, agentType, batch, delivery);
      const whole = !streaming && batches.length === 1;
      const ok = delivery?.receipts ? await delivery.receipts.deliver(target, batch, send, whole) : await send();
      if (!ok) succeeded = false;
    }
    if (!streaming && succeeded) await delivery?.receipts?.complete(target);
    return succeeded;
  }

  private async doExport(
    { exporter, name, id, protocol }: ExportTarget,
    agentType: string,
    spans: ReadableSpan[],
    delivery?: DeliveryContext,
  ): Promise<boolean> {
    const counter = this.endpointCounters.get(name);
    const startMs = Date.now();
    // Sized once and reused on the success path: in and out must measure the
    // same thing, or the drop rate between them becomes meaningless.
    let batchBytes = 0;
    if (counter) {
      counter.inSpans += spans.length;
      for (const span of spans) batchBytes += estimateSpanSize(span);
      counter.inBytes += batchBytes;
      if (!counter.startTime) counter.startTime = formatTime(new Date());
    }
    let result: TraceExportResult;
    try {
      result = exporter
        ? await new Promise<TraceExportResult>(done => exporter.export(spans, done))
        : { code: ExportResultCode.FAILED };
    } catch (error) {
      // An exporter can throw before invoking its callback.
      result = { code: ExportResultCode.FAILED, error: error instanceof Error ? error : undefined };
    }

    if (counter) counter.totalDelayMs += Date.now() - startMs;
    if (result.code === ExportResultCode.SUCCESS) {
      if (counter) {
        const rejected = Math.min(spans.length, Math.max(0, result.rejectedSpans ?? 0));
        const accepted = spans.length - rejected;
        counter.outSpans += accepted;
        counter.outFailed += rejected;
        // OTLP gives a count only. Estimate accepted bytes from the batch mean.
        counter.outBytes += Math.round(batchBytes * accepted / spans.length);
        counter.lastFlushTime = formatTime(new Date());
      }
      // Partial success is terminal. Replaying would duplicate accepted spans.
      return true;
    }

    if (counter) counter.outFailed += spans.length;
    const failure = exportFailure(result.code, result.error, protocol);
    if (delivery) {
      if (exporter && isRetryableFailure(failure)) delivery.retryable = true;
      else (delivery.rejectedTargets ??= new Set()).add(id);
    }
    logger.warn(`Export failed for ${agentType} → ${name}: ${failure.message}`);
    // Recovery already owns the payload. Otherwise finish persistence before
    // releasing the batch so a fast-failing destination cannot queue writes.
    if (!delivery?.replaying) await this.writeFailedLog(agentType, name, spans, failure);
    return false;
  }

  getEndpointCounters(): Map<string, OtlpEndpointCounter> {
    return this.endpointCounters;
  }

  /**
   * Copy Copilot-specific custom attributes from input records onto the
   * auto-created ENTRY and LLM spans.
   *
   * The otel-util-genai converter creates ENTRY/AGENT/STEP/LLM/TOOL spans
   * automatically from records, but `buildEntryInvocation` and
   * `buildLlmInvocation` do not extract Copilot's session-level usage fields
   * (`gen_ai.session.usage.*`, `gen_ai.session.abort.reason`,
   * `gen_ai.session.total_premium_requests`, `gen_ai.session.code_changes.*`)
   * or `gen_ai.llm.reasoning.text` from records — so they never reach the
   * span attributes via the standard conversion path. Patch them here.
   *
   * ENTRY spans are matched by kind=SERVER + name="enter_ai_application_system".
   * For multi-turn sessions the converter emits one ENTRY per turn group; we
   * apply session-level fields to ALL of them (they share the same session).
   *
   * LLM spans are matched by `gen_ai.response.id` between record and span.
   */
  private patchCopilotCustomAttributes(
    spans: ReadableSpan[],
    records: AgentActivityEntry[],
  ): void {
    records = records.filter(record => record['gen_ai.agent.type'] === 'copilot');
    if (!records.length) return;
    const interactionError = records.find(r => r['gen_ai.copilot.interaction.error'])?.['gen_ai.copilot.interaction.error'];
    if (interactionError) for (const span of spans) {
      if (span.attributes['gen_ai.operation.name'] === 'invoke_agent') {
        (span as any).status = { code: 2 };
        (span.attributes as Record<string, unknown>)['error.type'] = interactionError;
      }
    }
    for (const record of records) {
      if (record['event.name'] !== 'llm.response' || !record['error.type']) continue;
      const span = spans.find(s => s.attributes['gen_ai.response.id'] === record['gen_ai.response.id']);
      if (span) {
        (span as any).status = { code: 2 };
        (span.attributes as Record<string, unknown>)['error.type'] = record['error.type'];
      }
    }
    const ENTRY_ATTR_KEYS = [
      'gen_ai.session.usage.input_tokens',
      'gen_ai.session.usage.output_tokens',
      'gen_ai.session.usage.cache_read.input_tokens',
      'gen_ai.session.usage.cache_creation.input_tokens',
      'gen_ai.session.usage.reasoning_tokens',
      'gen_ai.session.usage.total_api_duration_ms',
      'gen_ai.session.abort.reason',
      'gen_ai.session.total_premium_requests',
      'gen_ai.session.conversation_tokens',
      'gen_ai.session.code_changes.lines_added',
      'gen_ai.session.code_changes.lines_removed',
      'gen_ai.session.code_changes.files_modified',
      'gen_ai.session.current_model',
      'gen_ai.session.resolved_model',
    ];

    // Find the session-level carrier record (ENTRY record emitted by Copilot
    // transcript-parser — event.name='other' with session-level fields).
    const entryRecord = records.find(r =>
      (r as Record<string, unknown>)['gen_ai.session.usage.input_tokens'] !== undefined
      || (r as Record<string, unknown>)['gen_ai.session.abort.reason'] !== undefined
    );

    if (entryRecord) {
      const entrySpans = spans.filter(s =>
        s.kind === SpanKind.SERVER && s.name === 'enter_ai_application_system'
      );
      for (const span of entrySpans) {
        for (const key of ENTRY_ATTR_KEYS) {
          const v = (entryRecord as Record<string, unknown>)[key];
          if (v !== undefined && v !== null) {
            (span.attributes as Record<string, unknown>)[key] = v;
          }
        }
      }
    }

    // LLM: copy gen_ai.llm.reasoning.text + gen_ai.input.messages from
    // llm.response records onto the matching LLM span (matched by
    // gen_ai.response.id). The converter passes output.messages through but
    // drops input.messages on the standard LLM attribute path, so we reattach
    // it here.
    const llmRecords = records.filter(r =>
      (r as Record<string, unknown>)['event.name'] === 'llm.response'
      && (
        typeof (r as Record<string, unknown>)['gen_ai.llm.reasoning.text'] === 'string'
        || typeof (r as Record<string, unknown>)['gen_ai.input.messages'] === 'string'
      )
    );
    if (llmRecords.length > 0) {
      const llmSpans = spans.filter(s => s.kind === SpanKind.CLIENT);
      for (const rec of llmRecords) {
        const respId = (rec as Record<string, unknown>)['gen_ai.response.id'];
        if (typeof respId !== 'string' || !respId) continue;
        const span = llmSpans.find(s => s.attributes['gen_ai.response.id'] === respId);
        if (!span) continue;
        const reasoning = (rec as Record<string, unknown>)['gen_ai.llm.reasoning.text'];
        if (typeof reasoning === 'string') {
          (span.attributes as Record<string, unknown>)['gen_ai.llm.reasoning.text'] = reasoning;
        }
        const inputMsgs = (rec as Record<string, unknown>)['gen_ai.input.messages'];
        if (typeof inputMsgs === 'string' && inputMsgs.length > 0) {
          (span.attributes as Record<string, unknown>)['gen_ai.input.messages'] = inputMsgs;
        }
      }
    }

    // TOOL: copy gen_ai.tool.success / error.code / error.message /
    // permission.* from tool.result records onto the matching TOOL span
    // (matched by gen_ai.tool.call.id). The converter's
    // applyExecuteToolFinishAttributes only sets standard fields
    // (gen_ai.tool.call.id / gen_ai.tool.name / gen_ai.tool.call.arguments /
    // gen_ai.tool.call.result) — it does not propagate Copilot's
    // permission/denied-state fields. Without this patch, scenario B
    // (permission denied) TOOL spans lose success/error context.
    const toolResultRecords = records.filter(r =>
      (r as Record<string, unknown>)['event.name'] === 'tool.result'
    );
    if (toolResultRecords.length > 0) {
      const toolSpans = spans.filter(s => s.kind === SpanKind.INTERNAL
        && typeof s.attributes['gen_ai.tool.call.id'] === 'string');
      const TOOL_ATTR_KEYS = [
        'gen_ai.tool.success',
        'error.code',
        'error.message',
        'permission.result.kind',
        'permission.decision_source',
      ];
      for (const rec of toolResultRecords) {
        const callId = (rec as Record<string, unknown>)['gen_ai.tool.call.id'];
        if (typeof callId !== 'string' || !callId) continue;
        const span = toolSpans.find(s => s.attributes['gen_ai.tool.call.id'] === callId);
        if (!span) continue;
        if (rec['gen_ai.tool.success'] === false) {
          (span as any).status = { code: 2 };
          (span.attributes as Record<string, unknown>)['error.type'] = rec['error.type'] || rec['error.code'] || 'tool_error';
        }
        for (const key of TOOL_ATTR_KEYS) {
          const v = (rec as Record<string, unknown>)[key];
          if (v !== undefined && v !== null) {
            (span.attributes as Record<string, unknown>)[key] = v;
          }
        }
      }
    }
  }

  private getOrCreateConvertState(
    agentType: string,
    serviceName: string,
    projectedResourceAttributes: Record<string, ResourceProjectionValue> = {},
    resourceIdentity: AgentResourceIdentity = {
      system: resolveAgentSystem(agentType),
      framework: agentType,
    },
    key = this.buildConvertStateKey(agentType, serviceName, projectedResourceAttributes),
  ): AgentConvertState {
    let state = this.agentConvertStates.get(key);
    if (state) {
      this.agentConvertStates.delete(key);
      this.agentConvertStates.set(key, state);
      return state;
    }

    const resource = this.buildResource(agentType, serviceName, projectedResourceAttributes, resourceIdentity);
    // All compatible event shapes can stream. Batch fallback retains native
    // forceFlush scheduling; only the stream invokes the explicit drain barrier.
    const inMem = new DrainingInMemorySpanExporter();
    const idGenerator = new ReservedSpanIdGenerator();
    const provider = new BasicTracerProvider({
      resource,
      idGenerator,
      spanProcessors: [new SimpleSpanProcessor(inMem)],
    });
    const handler = new ExtendedTelemetryHandler({ tracerProvider: provider });
    const toolSpanIds = attachReservedToolSpanIds(handler, idGenerator);
    const llmSpanIds = attachReservedLlmSpanIds(handler, idGenerator);

    state = { provider, handler, inMem, toolSpanIds, llmSpanIds, idGenerator, active: 0 };
    this.agentConvertStates.set(key, state);
    this.evictConvertStates();
    return state;
  }

  private enrichToolSkillAttributes(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
  ): void {
    const attributesByCallId = new Map<string, Record<string, string>>();
    for (const record of records) {
      if (record['event.name'] !== 'tool.call' && record['event.name'] !== 'tool.result') continue;
      const callId = record['gen_ai.tool.call.id'];
      if (typeof callId !== 'string' || callId.length === 0) continue;

      const attributes = attributesByCallId.get(callId) ?? {};
      for (const key of SKILL_ATTRIBUTE_KEYS) {
        const value = record[key];
        if (typeof value === 'string' && value.length > 0) attributes[key] = value;
      }
      if (Object.keys(attributes).length > 0) attributesByCallId.set(callId, attributes);
    }

    for (const span of spans) {
      if (span.attributes['gen_ai.span.kind'] !== 'TOOL') continue;
      const callId = span.attributes['gen_ai.tool.call.id'];
      if (typeof callId !== 'string') continue;
      const attributes = attributesByCallId.get(callId);
      if (attributes) Object.assign(span.attributes, attributes);
    }
  }

  private enrichMultimodalAttributes(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
  ): void {
    const responseIdByStep = new Map<string, string>();
    for (const record of records) {
      if (record['event.name'] !== 'llm.response') continue;
      const stepId = record['gen_ai.step.id'];
      const responseId = record['gen_ai.response.id'];
      if (typeof stepId !== 'string' || stepId.length === 0) continue;
      if (typeof responseId !== 'string' || responseId.length === 0) continue;
      const prior = responseIdByStep.get(stepId);
      responseIdByStep.set(stepId, prior === undefined || prior === responseId ? responseId : '');
    }

    const attributesByCallId = new Map<string, Record<string, string>>();
    const attributesByResponseId = new Map<string, Record<string, string>>();
    const deltaByTurnStart = new Map<string, string>();
    for (const record of records) {
      const name = record['event.name'];
      let target: Map<string, Record<string, string>> | undefined;
      let id: string | undefined;
      if (name === 'tool.call' || name === 'tool.result') {
        const callId = record['gen_ai.tool.call.id'];
        if (typeof callId === 'string' && callId.length > 0) {
          target = attributesByCallId;
          id = callId;
        }
      } else if (name === 'llm.request' || name === 'llm.response') {
        const responseId = record['gen_ai.response.id'];
        const resolved = typeof responseId === 'string' && responseId.length > 0
          ? responseId
          : name === 'llm.request' && typeof record['gen_ai.step.id'] === 'string'
            ? responseIdByStep.get(record['gen_ai.step.id'])
            : undefined;
        if (resolved) {
          target = attributesByResponseId;
          id = resolved;
        } else if (name === 'llm.request') {
          const turnKey = turnStartKey(record['gen_ai.turn.id'], eventTimeMs(record.time_unix_nano));
          const delta = record['gen_ai.input.multimodal_metadata_delta'];
          if (turnKey && delta != null && typeof delta === 'object') {
            deltaByTurnStart.set(turnKey, JSON.stringify(delta));
          }
        }
      }
      if (!target || !id) continue;

      const attributes = target.get(id) ?? {};
      for (const key of MULTIMODAL_METADATA_KEYS) {
        const value = record[key];
        if (value == null || typeof value !== 'object') continue;
        attributes[key] = JSON.stringify(value);
      }
      if (Object.keys(attributes).length > 0) target.set(id, attributes);
    }

    for (const span of spans) {
      const kind = span.attributes['gen_ai.span.kind'];
      const id = kind === 'TOOL'
        ? span.attributes['gen_ai.tool.call.id']
        : kind === 'LLM'
          ? span.attributes['gen_ai.response.id']
          : undefined;
      if (typeof id === 'string' && id.length > 0) {
        const attributes = (kind === 'TOOL' ? attributesByCallId : attributesByResponseId).get(id);
        if (attributes) Object.assign(span.attributes, attributes);
      } else if (kind === 'LLM') {
        const turnKey = turnStartKey(span.attributes['gen_ai.turn.id'], spanStartTimeMs(span));
        const delta = turnKey && deltaByTurnStart.get(turnKey);
        if (delta) span.attributes['gen_ai.input.multimodal_metadata_delta'] = delta;
      }
      if (kind !== 'LLM') continue;
      // Span input.messages is the accumulated turn; the copied field is only this record.
      for (const [messagesKey, metadataKey] of [
        ['gen_ai.input.messages', 'gen_ai.input.multimodal_metadata'],
        ['gen_ai.output.messages', 'gen_ai.output.multimodal_metadata'],
      ] as const) {
        const messages = messageListAttribute(span.attributes[messagesKey]);
        if (!messages) continue;
        const items = multimodalMetadataItemsFromMessages(messages);
        if (items.length === 0) delete span.attributes[metadataKey];
        else span.attributes[metadataKey] = JSON.stringify(items);
      }
    }
  }

  private enrichOpenClawLlmAttributes(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
  ): void {
    const extensionByResponseId = new Map<string, {
      reasoningTokens?: number;
      errorType?: string;
    }>();

    for (const record of records) {
      if (record['event.name'] !== 'llm.response') continue;
      const responseId = record['gen_ai.response.id'];
      if (typeof responseId !== 'string' || responseId.length === 0) continue;
      const reasoning = record['gen_ai.usage.reasoning_tokens'];
      const errorType = record['error.type'];
      extensionByResponseId.set(responseId, {
        reasoningTokens: typeof reasoning === 'number' && Number.isFinite(reasoning)
          ? reasoning
          : undefined,
        errorType: typeof errorType === 'string' && errorType.length > 0
          ? errorType
          : undefined,
      });
    }

    let totalReasoningTokens = 0;
    let sawReasoningTokens = false;
    for (const span of spans) {
      if (span.attributes['gen_ai.span.kind'] !== 'LLM') continue;
      const responseId = span.attributes['gen_ai.response.id'];
      if (typeof responseId !== 'string') continue;
      const extension = extensionByResponseId.get(responseId);
      if (!extension) continue;
      if (extension.reasoningTokens !== undefined) {
        span.attributes['gen_ai.usage.reasoning_tokens'] = extension.reasoningTokens;
        totalReasoningTokens += extension.reasoningTokens;
        sawReasoningTokens = true;
      }
      if (extension.errorType) {
        span.attributes['error.type'] = extension.errorType;
        Object.assign(span.status, {
          code: SpanStatusCode.ERROR,
          message: 'OpenClaw model call failed',
        });
      }
    }

    if (sawReasoningTokens) {
      for (const span of spans) {
        if (span.attributes['gen_ai.span.kind'] === 'AGENT') {
          span.attributes['gen_ai.usage.reasoning_tokens'] = totalReasoningTokens;
        }
      }
    }
  }

  private enrichModelRequestAttributes(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
  ): void {
    const byTool = new Map<string, string>();
    // DSH has stable attempt span IDs. Response attributes can be truncated.
    const dsh = records[0]?.['gen_ai.agent.type'] === 'dsh';
    let terminalError: string | undefined;
    const byCall = new Map<string, {
      errorType?: string;
      statusCode?: number;
      requestId?: string;
    }>();

    for (const record of records) {
      if (dsh && record['gen_ai.turn.end']) terminalError = record['error.type'];
      const invocation = record['gen_ai.agent.invocation.id'];
      if (record.span_id && typeof invocation === 'string' && record['event.name'] === 'tool.call') {
        byTool.set(record.span_id, invocation);
      }
      if (record['event.name'] !== 'llm.request' && record['event.name'] !== 'llm.response') continue;
      const id = dsh ? record.span_id : record['gen_ai.response.id'];
      if (!id) continue;
      const current = byCall.get(id) ?? {};
      const errorType = record['error.type'];
      const statusCode = record['http.response.status_code'];
      const requestId = record['gen_ai.request.id'];
      if (typeof errorType === 'string' && errorType) current.errorType = errorType;
      if (typeof statusCode === 'number' && Number.isFinite(statusCode)) current.statusCode = statusCode;
      if (typeof requestId === 'string' && requestId) current.requestId = requestId;
      byCall.set(id, current);
    }

    for (const span of spans) {
      const kind = span.attributes['gen_ai.span.kind'];
      if (terminalError && (kind === 'ENTRY' || kind === 'AGENT')) {
        span.attributes['error.type'] = terminalError;
        Object.assign(span.status, { code: SpanStatusCode.ERROR });
      }
      if (kind === 'TOOL') {
        const invocation = byTool.get(span.spanContext().spanId);
        if (invocation) span.attributes['gen_ai.agent.invocation.id'] = invocation;
      }
      if (kind !== 'LLM') continue;
      const id = dsh ? span.spanContext().spanId : span.attributes['gen_ai.response.id'];
      if (typeof id !== 'string') continue;
      const data = byCall.get(id);
      if (!data) continue;
      if (data.requestId) span.attributes['gen_ai.request.id'] = data.requestId;
      if (data.statusCode !== undefined) {
        span.attributes['http.response.status_code'] = data.statusCode;
      }
      if (data.errorType) {
        span.attributes['error.type'] = data.errorType;
        Object.assign(span.status, {
          code: SpanStatusCode.ERROR,
          message: 'model request failed',
        });
      }
    }
  }

  private enrichOpenClawSessionKey(records: AgentActivityEntry[], spans: ReadableSpan[]): void {
    const keys = new Set<string>();
    const scopes = new Set<string>();
    for (const record of records) {
      if (record['gen_ai.agent.type'] !== 'openclaw'
        || record[OPENCLAW_SESSION_KEY_AMBIGUOUS] === true) return;
      scopes.add(JSON.stringify([
        record.trace_id, record['gen_ai.session.id'], record['gen_ai.turn.id'],
        record['gen_ai.agent.id'], record['gen_ai.agent.name'], record['gen_ai.agent.scope'],
      ]));
      const value = record[OPENCLAW_SESSION_KEY];
      if (value !== undefined && value !== null) {
        if (!isOpenClawSessionKey(value)) return;
        keys.add(value);
      }
    }
    // Normal OpenClaw buffers contain a single native run. Do not guess for a
    // mixed/fused scope (especially a child without its own key), or conflicts.
    // This is deliberately post-conversion: passthrough can select a first value
    // and not all synthetic parent/STEP spans carry the native turn identifier.
    if (scopes.size !== 1 || keys.size !== 1) return;
    const sessionKey = [...keys][0];
    const traceId = records[0]?.trace_id;
    for (const span of spans) {
      if (span.spanContext().traceId === traceId
        && ['ENTRY', 'AGENT', 'STEP', 'LLM', 'TOOL'].includes(String(span.attributes['gen_ai.span.kind']))) {
        span.attributes[OPENCLAW_SESSION_KEY] = sessionKey;
      }
    }
  }

  private enrichOpenClawIdentityAttributes(
    identity: OpenClawIdentityMetadata,
    spans: ReadableSpan[],
  ): void {
    const attributes = {
      ...(identity.senderId ? { 'agent.openclaw.sender.id': identity.senderId } : {}),
      ...(identity.channel ? { 'agent.openclaw.channel': identity.channel } : {}),
      ...(identity.accountId ? { 'agent.openclaw.account.id': identity.accountId } : {}),
      ...(identity.channelId ? { 'agent.openclaw.channel.id': identity.channelId } : {}),
      ...(identity.userIdSource
        ? { 'agent.openclaw.user.id.source': identity.userIdSource }
        : {}),
    };
    if (Object.keys(attributes).length === 0) return;
    for (const span of spans) Object.assign(span.attributes, attributes);
  }

  private enrichGrokBuildSpans(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
    metadata: GrokConversionMetadata,
  ): void {
    const toolData = new Map<string, {
      duration?: number;
      status?: string;
      errorType?: string;
      matchStrategy?: string;
      timingSource?: string;
    }>();
    const llmData = new Map<string, {
      errorType?: string;
      timingSource?: string;
    }>();
    let terminal: { reason: string; errorType?: string } | undefined;

    for (const record of records) {
      if (record['event.name'] === 'tool.call' || record['event.name'] === 'tool.result') {
        const callId = record['gen_ai.tool.call.id'];
        if (typeof callId === 'string' && callId) {
          const current = toolData.get(callId) ?? {};
          const duration = record['gen_ai.tool.call.duration'];
          const status = record['tool.result.status'];
          const errorType = record['error.type'];
          const matchStrategy = record['loongsuite.grok.match.strategy'];
          const timingSource = record['loongsuite.grok.timing.source'];
          if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
            current.duration = duration;
          }
          if (typeof status === 'string' && status) current.status = status;
          if (typeof errorType === 'string' && errorType) current.errorType = errorType;
          if (typeof matchStrategy === 'string' && matchStrategy) current.matchStrategy = matchStrategy;
          if (typeof timingSource === 'string' && timingSource) current.timingSource = timingSource;
          toolData.set(callId, current);
        }
      }

      if (record['event.name'] === 'llm.request' || record['event.name'] === 'llm.response') {
        const responseId = record['gen_ai.response.id'];
        if (typeof responseId === 'string' && responseId) {
          const current = llmData.get(responseId) ?? {};
          const errorType = record['error.type'];
          const timingSource = record['loongsuite.grok.timing.source'];
          if (typeof errorType === 'string' && errorType) current.errorType = errorType;
          if (typeof timingSource === 'string' && timingSource) current.timingSource = timingSource;
          llmData.set(responseId, current);
        }
      }

      if (record['event.name'] === 'other') {
        const rawReasons = record['gen_ai.response.finish_reasons'];
        const reasons = Array.isArray(rawReasons)
          ? rawReasons.filter((reason): reason is string => typeof reason === 'string')
          : [];
        const reason = reasons.find(value => value === 'error' || value === 'cancelled');
        if (reason) {
          const errorType = record['error.type'];
          terminal = {
            reason,
            errorType: typeof errorType === 'string' && errorType ? errorType : undefined,
          };
        }
      }
    }

    const llmSpans: ReadableSpan[] = [];
    for (const span of spans) {
      const spanKind = span.attributes['gen_ai.span.kind'];
      if (spanKind === 'TOOL') {
        const callId = span.attributes['gen_ai.tool.call.id'];
        if (typeof callId !== 'string') continue;
        const data = toolData.get(callId);
        if (!data) continue;
        if (data.duration !== undefined) {
          span.attributes['gen_ai.tool.call.duration'] = data.duration;
        }
        if (data.status) span.attributes['tool.result.status'] = data.status;
        if (data.matchStrategy) span.attributes['loongsuite.grok.match.strategy'] = data.matchStrategy;
        if (data.timingSource) span.attributes['loongsuite.grok.timing.source'] = data.timingSource;
        if (data.status === 'failure' || data.status === 'cancelled') {
          const cancelled = data.status === 'cancelled';
          span.attributes['error.type'] = data.errorType
            ?? (cancelled ? 'ToolCancelled' : 'ToolError');
          span.attributes['error.message'] = cancelled
            ? 'tool execution cancelled'
            : 'tool execution failed';
          Object.assign(span.status, {
            code: SpanStatusCode.ERROR,
            message: cancelled ? 'tool execution cancelled' : 'tool execution failed',
          });
        }
        continue;
      }

      if (spanKind === 'LLM') {
        llmSpans.push(span);
        const responseId = span.attributes['gen_ai.response.id'];
        if (typeof responseId !== 'string') continue;
        const data = llmData.get(responseId);
        if (!data) continue;
        if (data.timingSource) span.attributes['loongsuite.grok.timing.source'] = data.timingSource;
        if (data.errorType) {
          span.attributes['error.type'] = data.errorType;
          span.attributes['error.message'] = 'model request failed';
          Object.assign(span.status, {
            code: SpanStatusCode.ERROR,
            message: 'model request failed',
          });
        }
        continue;
      }

      if (spanKind === 'AGENT') {
        if (metadata.agentDescription) {
          span.attributes['gen_ai.agent.description'] = metadata.agentDescription;
        }
        if (metadata.dataSourceId) {
          span.attributes['gen_ai.data_source.id'] = metadata.dataSourceId;
        }
      }

      if (terminal && (spanKind === 'AGENT' || spanKind === 'ENTRY')) {
        const cancelled = terminal.reason === 'cancelled';
        span.attributes['error.type'] = terminal.errorType
          ?? (cancelled ? 'cancelled' : 'model_error');
        span.attributes['error.message'] = cancelled ? 'turn cancelled' : 'model request failed';
        Object.assign(span.status, {
          code: SpanStatusCode.ERROR,
          message: cancelled ? 'turn cancelled' : 'model request failed',
        });
      }
    }

    if (metadata.systemInstructions.length > 0 && llmSpans.length > 0) {
      llmSpans.sort((left, right) => {
        if (left.startTime[0] !== right.startTime[0]) return left.startTime[0] - right.startTime[0];
        return left.startTime[1] - right.startTime[1];
      });
      llmSpans[0].attributes['gen_ai.system_instructions'] = JSON.stringify(
        metadata.systemInstructions,
      );
    }
  }

  private enrichToolResultAttributes(
    records: AgentActivityEntry[],
    spans: ReadableSpan[],
    agentName: string,
  ): void {
    const extensionByCallId = new Map<string, {
      resultStatus?: string;
      errorType?: string;
      errorMessage?: string;
    }>();

    for (const record of records) {
      if (record['event.name'] !== 'tool.result' && record['event.name'] !== 'gen_ai.tool.result') continue;
      const callId = record['gen_ai.tool.call.id'];
      if (typeof callId !== 'string' || callId.length === 0) continue;
      const resultStatus = record['tool.result.status'];
      const errorType = record['error.type'];
      const errorMessage = record['error.message'];
      extensionByCallId.set(callId, {
        resultStatus: typeof resultStatus === 'string' && resultStatus.length > 0
          ? resultStatus
          : undefined,
        errorType: typeof errorType === 'string' && errorType.length > 0
          ? errorType
          : undefined,
        errorMessage: typeof errorMessage === 'string' && errorMessage.length > 0
          ? errorMessage
          : undefined,
      });
    }

    for (const span of spans) {
      if (span.attributes['gen_ai.span.kind'] !== 'TOOL') continue;
      const callId = span.attributes['gen_ai.tool.call.id'];
      if (typeof callId !== 'string') continue;
      const extension = extensionByCallId.get(callId);
      if (!extension) continue;
      if (extension.resultStatus) {
        span.attributes['tool.result.status'] = extension.resultStatus;
      }
      if (extension.errorType) span.attributes['error.type'] = extension.errorType;
      const message = agentName === 'TRAE-CN'
        || (agentName === 'OpenCode' && this.cfg.captureMessageContent === false)
        ? undefined : extension.errorMessage;
      if (message) span.attributes['error.message'] = message;

      const resultStatus = extension.resultStatus?.toLowerCase();
      if (extension.errorType || resultStatus === 'failure' || resultStatus === 'error') {
        Object.assign(span.status, {
          code: SpanStatusCode.ERROR,
          message: message || `${agentName} tool call failed`,
        });
      }
    }
  }

  private evictConvertStates(): void {
    while (this.agentConvertStates.size > MAX_CONVERT_STATES) {
      const entry = [...this.agentConvertStates.entries()].find(([, state]) => state.active === 0);
      if (!entry) {
        // Prefer correctness over a hard cap: active providers may still receive
        // spans, so allow a temporary overflow and retry when a conversion exits.
        return;
      }

      const [key, state] = entry;
      this.agentConvertStates.delete(key);
      this.convertLocks.delete(key);
      state.provider.shutdown().catch(err => {
        logger.warn('failed to shut down evicted convert state', { key, error: String(err) });
      });
    }
  }

  private buildConvertStateKey(
    agentType: string,
    serviceName: string,
    projectedResourceAttributes: Record<string, ResourceProjectionValue>,
  ): string {
    return `${agentType}|${serviceName}|${this.stableJson(projectedResourceAttributes)}`;
  }

  private resolveAgentResourceIdentity(
    agentType: string,
    records: AgentActivityEntry[],
  ): AgentResourceIdentity {
    let system: string | undefined;
    let framework: string | undefined;
    for (const record of records) {
      system ??= this.nonEmptyString(record['gen_ai.agent.system']);
      framework ??= this.nonEmptyString(record['gen_ai.framework']);
      if (system && framework) break;
    }
    return {
      system: system ?? resolveAgentSystem(agentType),
      // Preserve the existing resource value for Agents that do not emit an
      // explicit framework. Registered PI SDK Agents emit `pi` explicitly.
      framework: framework ?? agentType,
    };
  }

  private nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private stableJson(value: Record<string, ResourceProjectionValue>): string {
    const sorted: Record<string, ResourceProjectionValue> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = value[key];
    }
    return JSON.stringify(sorted);
  }

  private collectResourceAttributes(records: AgentActivityEntry[]): Record<string, ResourceProjectionValue> {
    const allowed = new Set(this.resourceAttributeKeys);
    const attributes: Record<string, ResourceProjectionValue> = {};

    for (const record of records) {
      this.collectResourceAttributeMap(attributes, record.resourceAttributes);
      if (allowed.size === 0) continue;

      for (const [key, rawValue] of Object.entries(record)) {
        if (!allowed.has(key)) continue;
        this.collectResourceAttribute(attributes, key, rawValue);
      }
    }

    return attributes;
  }

  private collectResourceAttributeMap(
    attributes: Record<string, ResourceProjectionValue>,
    rawMap: unknown,
  ): void {
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return;

    for (const [key, rawValue] of Object.entries(rawMap as Record<string, unknown>)) {
      this.collectResourceAttribute(attributes, key, rawValue);
    }
  }

  private collectResourceAttribute(
    attributes: Record<string, ResourceProjectionValue>,
    key: string,
    rawValue: unknown,
  ): void {
    if (SENSITIVE_RESOURCE_KEY_RE.test(key)) {
      logger.warn(`resource attribute key "${key}" looks sensitive and will be ignored`);
      return;
    }

    const value = this.normalizeResourceAttributeValue(rawValue);
    if (value === undefined) return;

    if (attributes[key] !== undefined && attributes[key] !== value) {
      logger.warn(`resource attribute key "${key}" has conflicting values in one turn; keeping first value`);
      return;
    }
    attributes[key] = value;
  }

  private normalizeResourceAttributeValue(value: unknown): ResourceProjectionValue | undefined {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return undefined;
  }

  private getOrCreateExportState(agentType: string, serviceName: string): AgentExportState {
    const key = `${agentType}|${serviceName}`;
    let state = this.agentExportStates.get(key);
    if (state) return state;

    const exporters = this.endpoints
      .filter((endpoint) => this.resolveEndpointServiceName(endpoint, agentType) === serviceName)
      .map((ep) => ({
        name: ep.name,
        protocol: ep.protocol,
        // Preserve existing HTTP receipts across upgrades.
        id: targetId(ep.protocol === 'grpc' ? 'grpc:' + ep.url : ep.url, ep.headers, serviceName),
        exporter: this.createExporter(ep),
      }));

    state = { exporters };
    this.agentExportStates.set(key, state);
    return state;
  }

  private createExporter(ep: ResolvedOtlpEndpoint): TraceExporterLike | undefined {
    try {
      return this.exporterFactory(ep);
    } catch {
      // A malformed URL or metadata value must not disable the other destinations.
      // SDK errors may contain credentials. Use the usual per-target failure path.
      logger.warn('Failed to initialize OTLP trace exporter', { name: ep.name, protocol: ep.protocol });
      return undefined;
    }
  }

  private resolveEndpointServiceName(endpoint: ResolvedOtlpEndpoint, agentType: string): string {
    return endpoint.appendAgentTypeToServiceName
      ? `${endpoint.serviceName}-${agentType}`
      : endpoint.serviceName;
  }

  private buildResource(
    agentType: string,
    serviceName: string,
    projectedResourceAttributes: Record<string, ResourceProjectionValue> = {},
    resourceIdentity: AgentResourceIdentity = {
      system: resolveAgentSystem(agentType),
      framework: agentType,
    },
  ): Resource {
    const userAttrs: Record<string, string> = {};
    if (this.cfg.resourceAttributes) {
      for (const [k, v] of Object.entries(this.cfg.resourceAttributes)) {
        if (RESERVED_RESOURCE_KEYS.has(k)) {
          logger.warn(`resourceAttributes key "${k}" is reserved and will be ignored`);
          continue;
        }
        userAttrs[k] = v;
      }
    }

    const projectedAttrs: Record<string, ResourceProjectionValue> = {};
    for (const [k, v] of Object.entries(projectedResourceAttributes)) {
      if (RESERVED_RESOURCE_KEYS.has(k)) {
        logger.warn(`projected resource attribute key "${k}" is reserved and will be ignored`);
        continue;
      }
      if (SENSITIVE_RESOURCE_KEY_RE.test(k)) {
        logger.warn(`projected resource attribute key "${k}" looks sensitive and will be ignored`);
        continue;
      }
      if (userAttrs[k] !== undefined && userAttrs[k] !== String(v)) {
        logger.warn(`resourceAttributes key "${k}" is overridden by projected resource attribute`);
      }
      projectedAttrs[k] = v;
    }

    return new Resource({
      'service.name': serviceName,
      'service.version': this.pilotVersion,
      'service.instance.id': this.instanceId,
      'service.namespace': 'loongsuite-pilot',
      'host.name': os.hostname(),
      'gen_ai.agent.type': agentType,
      'gen_ai.agent.system': resourceIdentity.system,
      // ARMS GenAI semconv recommends gen_ai.framework on every span. The
      // converter library doesn't set it on span attributes, so we set it on
      // the Resource — OTel resources propagate to all spans of the trace,
      // which CMS reads the same way as span-level gen_ai.framework.
      'gen_ai.framework': resourceIdentity.framework,
      ...userAttrs,
      ...projectedAttrs,
    });
  }

  private async writeDebugLog(agentType: string, spans: ReadableSpan[]): Promise<void> {
    try {
      const svcName = `${this.cfg.serviceName}-${agentType}`;
      const dir = this.debugDir;
      await ensureDir(dir);
      const filename = `${svcName}-${getTodayDateString()}.jsonl`;
      const filepath = path.join(dir, filename);
      const jsonLines = createReadableSpanToOtlpSpanJsonArray(spans);
      for (const line of jsonLines) {
        await appendSegmentedJsonl(filepath, line);
      }
    } catch (err) {
      logger.warn('Debug log write failed (non-blocking)', { err: String(err) });
    }
  }

  private async writeFailedLog(
    agentType: string,
    endpointName: string,
    spans: ReadableSpan[],
    error: { code: number; message: string },
  ): Promise<void> {
    try {
      // Sanitize endpointName (comes from managed config `name`) so it cannot
      // escape failedDir via path traversal or create unintended subdirs.
      const safeEndpoint = endpointName.replace(/[^A-Za-z0-9._-]/g, '_');
      const svcName = `${this.cfg.serviceName}-${agentType}__${safeEndpoint}`;
      const dir = this.failedDir;
      await ensureDir(dir);
      const filepath = path.join(dir, `${svcName}-${getTodayDateString()}.jsonl`);
      const jsonLines = createReadableSpanToOtlpSpanJsonArray(spans);
      for (const line of jsonLines) {
        const obj = JSON.parse(line);
        obj._error = error;
        await appendSegmentedJsonl(filepath, JSON.stringify(obj), DEFAULT_JSONL_SEGMENT_BYTES, 'failed');
      }
    } catch (err) {
      logger.warn('Failed-log write failed', { err: String(err) });
    }
  }

  private async recoverAbandonedHermesTurns(): Promise<void> {
    if (this.stopping || this.hermesOwnerCheckRunning || this.batchDepth > 0) return;
    const now = Date.now();
    const candidates = [...this.turnBuffers.values(), ...this.hermesDeferredTurns.values()].filter(buf => buf.isRealtimeHermes
      && !buf.completed && !buf.hermesOwnerUncertain && buf.hermesOwner
      && now - buf.lastActivityMs >= HERMES_ABANDONED_GRACE_MS);
    if (!candidates.length) return;
    this.hermesOwnerCheckRunning = true;
    try {
      const current = await currentHermesProcessNamespace();
      if (!current) return;
      // Advance fairly even when many alive producers occupy older buffers.
      const start = this.hermesOwnerCursor % candidates.length;
      const selected = Array.from({ length: Math.min(candidates.length, HERMES_OWNER_CHECK_LIMIT) },
        (_, index) => candidates[(start + index) % candidates.length]);
      this.hermesOwnerCursor = (start + selected.length) % candidates.length;
      const checked = new Map<string, boolean>();
      const drained = new Map<string, boolean>();
      for (const [index, buf] of selected.entries()) {
        if (Date.now() - buf.lastActivityMs < HERMES_ABANDONED_GRACE_MS) continue;
        const owner = buf.hermesOwner!;
        const key = JSON.stringify(owner);
        const activityVersion = buf.activityVersion;
        let dead = checked.get(key);
        if (dead === undefined) {
          dead = await isHermesProcessDead(owner, current);
          checked.set(key, dead);
        }
        // A new batch or lifecycle marker may arrive while /proc is read.
        const isCurrent = () => this.turnBuffers.get(buf.key) === buf || this.hermesDeferredTurns.get(buf.key) === buf;
        if (this.stopping || this.batchDepth > 0 || buf.completed
          || !isCurrent() || buf.activityVersion !== activityVersion) continue;
        if (!dead) {
          buf.hermesDeadSinceMs = undefined;
          continue;
        }
        // The process may have exited normally after a long idle tool call.
        // Observe its death separately and allow the input poller to drain its
        // final records before treating the turn as abandoned.
        if (buf.hermesDeadSinceMs === undefined) {
          buf.hermesDeadSinceMs = Date.now();
          continue;
        }
        if (Date.now() - buf.hermesDeadSinceMs < HERMES_DEAD_CONFIRM_MS) continue;
        if (buf.hermesNextDrainMs && Date.now() < buf.hermesNextDrainMs) continue;
        // Age and process death alone cannot prove the input/dispatch queue is
        // caught up. Force a collection and check every source segment before
        // sealing. If the source cannot be verified, keep the journal pending.
        if (!this.confirmHermesSourceDrained) continue;
        let sourceDrained = drained.get(owner.sourceToken);
        if (sourceDrained === undefined) {
          if (drained.size >= HERMES_SOURCE_DRAIN_LIMIT) {
            this.hermesOwnerCursor = (start + index) % candidates.length;
            break;
          }
          sourceDrained = await this.confirmHermesSourceDrained(owner.sourceToken);
          drained.set(owner.sourceToken, sourceDrained);
        }
        if (!sourceDrained) {
          const failures = Math.min((buf.hermesDrainFailures ?? 0) + 1, 5);
          buf.hermesDrainFailures = failures;
          buf.hermesNextDrainMs = Date.now() + Math.min(300_000, 30_000 * 2 ** (failures - 1));
          continue;
        }
        if (this.stopping || this.batchDepth > 0 || buf.completed
          || !isCurrent() || buf.activityVersion !== activityVersion) continue;
        logger.warn('Recovering incomplete Hermes turn after producer process exited', {
          sessionId: buf.sessionId, turnId: buf.keyValue, pid: owner.pid,
          idleMs: Date.now() - buf.lastActivityMs,
        });
        buf.hermesAbandoned = true;
        buf.completed = true;
        if (this.hermesDeferredTurns.get(buf.key) === buf) {
          // Conversion rehydrates a single journal at a time via codexFlushTail.
          this.hermesDeferredTurns.delete(buf.key);
          this.flushedTurnKeys.add(buf.key);
          void this.trackTurnExport(buf);
        } else {
          this.triggerFlush(buf);
        }
      }
    } catch (error) {
      logger.warn('Hermes producer process recovery check failed', { error: String(error) });
    } finally {
      this.hermesOwnerCheckRunning = false;
    }
  }

  private tickIdleTimeout(): void {
    const timeout = this.cfg.turnIdleTimeoutMs ?? 0;
    if (timeout <= 0 || this.batchDepth > 0) return;
    const now = Date.now();
    for (const [, buf] of this.turnBuffers) {
      if (!buf.completed && now - buf.lastActivityMs > timeout) {
        if (buf.live || hasPendingAntigravityData(buf)) continue;
        if (buf.isObservedOpenClawCron) {
          if (!this.warnedOpenClawCronIdleTimeout) {
            this.warnedOpenClawCronIdleTimeout = true;
            logger.warn('Ignoring idle timeout for observed OpenClaw cron turns; waiting for native job completion', {
              turnIdleTimeoutMs: timeout,
            });
          }
          continue;
        }
        if (buf.hasHermesNativeRunObserver) {
          // Idleness does not prove native completion. Sealing here puts the
          // key in flushedTurnKeys and discards later tools/model responses.
          // Retain this turn under the existing buffer cap and expose its age
          // via the runtime snapshot. Diagnose this setting once per flusher.
          if (!this.warnedHermesIdleTimeout) {
            this.warnedHermesIdleTimeout = true;
            logger.warn('Ignoring idle timeout for realtime Hermes turns; waiting for native completion', {
              turnIdleTimeoutMs: timeout,
              pendingRecords: buf.records.length,
              bufferAgeMs: Math.max(0, performance.now() - buf.openedAtMs),
            });
          }
          continue;
        }
        if (buf.isRealtimeHermes && !this.warnedHermesLegacyIdleTimeout) {
          this.warnedHermesLegacyIdleTimeout = true;
          logger.warn('Realtime Hermes turn lacks native completion capability; applying legacy idle timeout. Restart Hermes after updating the plugin', {
            turnIdleTimeoutMs: timeout,
          });
        }
        // A legacy Hermes producer without native completion still relies on
        // idle sealing. Journal durability must not disable that existing path.
        if (this.codexJournal?.acceptsAgent(buf.agentType) && buf.agentType !== 'hermes' && buf.agentType !== 'claude-code') {
          this.turnBuffers.delete(buf.key);
          this.recordBufferRemoval(buf);
          continue;
        }
        buf.completed = true;
        this.triggerFlush(buf);
      }
    }
  }
}

function hasPendingAntigravityData(buf: TurnBuffer): boolean {
  return Boolean(buf.pendingAntigravityTools?.size || buf.pendingAntigravityPlanners?.size);
}

function stripAntigravityJournalRoots(entry: AgentActivityEntry): AgentActivityEntry {
  if (entry.workspace_roots === undefined || resolveAgentSystem(entry['gen_ai.agent.type']) !== 'antigravity') return entry;
  const { workspace_roots: _roots, ...record } = entry;
  return record as AgentActivityEntry;
}

function reconcileAntigravityPlanners(records: AgentActivityEntry[]): AgentActivityEntry[] {
  const joins = new Map<string, AgentActivityEntry>();
  for (const record of records) {
    const responseId = record['gen_ai.response.id'];
    if (responseId && record['agent.antigravity.planner_joined'] === true) joins.set(responseId, record);
  }
  if (joins.size === 0) return records;
  return records.flatMap(record => {
    if (record['agent.antigravity.planner_joined'] === true) return [];
    const join = record['gen_ai.response.id'] && joins.get(record['gen_ai.response.id']);
    if (!join || (record['event.name'] !== 'llm.request' && record['event.name'] !== 'llm.response')) return [record];
    return [{
      ...record,
      'gen_ai.step.id': join['gen_ai.step.id'] ?? record['gen_ai.step.id'],
      parent_span_id: join.parent_span_id ?? record.parent_span_id,
      ...(record['event.name'] === 'llm.response' ? {
        'gen_ai.response.finish_reasons': join['gen_ai.response.finish_reasons'] ?? record['gen_ai.response.finish_reasons'],
        'error.type': join['error.type'] ?? record['error.type'],
        'gen_ai.output.messages': join['gen_ai.output.messages'] ?? record['gen_ai.output.messages'],
        'gen_ai.output.multimodal_metadata': join['gen_ai.output.multimodal_metadata'] ?? record['gen_ai.output.multimodal_metadata'],
      } : {
        'gen_ai.input.messages_delta': join['gen_ai.input.messages_delta'] ?? record['gen_ai.input.messages_delta'],
        'gen_ai.input.messages_hash': join['gen_ai.input.messages_hash'] ?? record['gen_ai.input.messages_hash'],
        'gen_ai.input.multimodal_metadata': join['gen_ai.input.multimodal_metadata'] ?? record['gen_ai.input.multimodal_metadata'],
        'gen_ai.input.multimodal_metadata_delta': join['gen_ai.input.multimodal_metadata_delta'] ?? record['gen_ai.input.multimodal_metadata_delta'],
      }),
    }];
  });
}

function hasTerminalFinishReason(finishReasons: unknown): boolean {
  return hasFinishReason(finishReasons, TERMINAL_FINISH_REASONS);
}

function hasFinishReason(finishReasons: unknown, expected: ReadonlySet<string>): boolean {
  return Array.isArray(finishReasons)
    && finishReasons.some(reason => typeof reason === 'string' && expected.has(reason));
}

/**
 * Drop orphan llm.request and tool.call events that have no matching
 * llm.response / tool.result in the same turn buffer. Without this, the
 * converter library still emits an LLM/TOOL span for the orphan event with
 * duration=0 (endMs=startMs) and missing output.messages / tool.call.result.
 *
 * Pairing scope:
 *   - llm.request ↔ llm.response: by gen_ai.step.id (a step is "complete"
 *     if it has at least one llm.response).
 *   - tool.call ↔ tool.result: by gen_ai.tool.call.id (a tool call is
 *     "complete" if a tool.result with the same call.id exists).
 *
 * Records whose pairing mate is missing are dropped. Records without
 * step.id (user-hook prompts / "other" events / llm.response-only) and
 * tool.result-only records are always kept — they don't produce orphan
 * spans downstream.
 */
function isMetadataOnlyOtherEvent(entry: AgentActivityEntry): boolean {
  // The converter (converter.js:73-74) only consumes "other" events that
  // carry gen_ai.input.messages(_delta) — they feed the ENTRY span's
  // input.messages. All other "other" events are silently discarded inside
  // a turn. Converting such records standalone via the ephemeral path
  // still produces a phantom ENTRY+AGENT pair, so drop them at the door.
  if (entry['event.name'] !== 'other') return false;
  if (entry['gen_ai.input.messages'] !== undefined) return false;
  if (entry['gen_ai.input.messages_delta'] !== undefined) return false;
  return true;
}

function dropOrphanPairs(records: AgentActivityEntry[]): AgentActivityEntry[] {
  const stepsWithResponse = new Set<string>();
  const completedToolCallIds = new Set<string>();
  for (const r of records) {
    if (r['event.name'] === 'llm.response') {
      const stepId = (r['gen_ai.step.id'] as string | undefined) ?? '__no_step__';
      stepsWithResponse.add(stepId);
    }
    if (r['event.name'] === 'tool.result') {
      const callId = r['gen_ai.tool.call.id'] as string | undefined;
      if (callId) completedToolCallIds.add(callId);
    }
  }
  return records.filter((r) => {
    const name = r['event.name'];
    if (name === 'llm.request') {
      const stepId = (r['gen_ai.step.id'] as string | undefined) ?? '__no_step__';
      return stepsWithResponse.has(stepId);
    }
    if (name === 'tool.call') {
      const callId = r['gen_ai.tool.call.id'] as string | undefined;
      // Keep tool.call only if it has no call.id (rare) or a matching result.
      return !callId || completedToolCallIds.has(callId);
    }
    return true;
  });
}

/**
 * Clear `parent_span_id` on metadata-only "other" events (those without
 * gen_ai.input.messages(_delta)) ONLY when the turn has ≥2 distinct non-empty
 * parent_span_id values among those events. The upstream converter library
 * reads parent_span_id from "other" events to resolve a turn's upstream
 * traceparent parent, and flags multiple distinct values within a turn as
 * "Inconsistent parent_span_id within turn".
 *
 * trae-cn emits a chain of ENTRY→AGENT→STEP synthetic "other" events whose
 * parent_span_id points up the span tree (AGENT.parent=ENTRY.span_id,
 * STEP.parent=AGENT.span_id) — these are intra-trace span-tree pointers, NOT
 * upstream traceparent markers. They produce ≥2 distinct values, so we clear
 * them to suppress the false warning. The converter discards these events
 * anyway (they lack gen_ai.input.messages), so clearing parent_span_id only
 * suppresses the warning without affecting span tree construction.
 *
 * When the turn has only 0 or 1 distinct non-empty parent_span_id value
 * among metadata-only "other" events (e.g. the shared upstream traceparent
 * in a delegated subagent turn), the values are consistent and clearing is
 * not needed — leaving them intact lets `prepareDelegatedTurn`'s marker
 * detection (which requires all records to share the same trace_id +
 * parent_span_id) succeed, keeping the child ENTRY transparent.
 *
 * User-input "other" events (with gen_ai.input.messages) always keep their
 * parent_span_id so legitimate upstream parents are still captured.
 */
function stripIntraTraceParentSpanIds(records: AgentActivityEntry[]): AgentActivityEntry[] {
  const distinct = new Set<string>();
  for (const r of records) {
    if (r['event.name'] !== 'other') continue;
    if (!isMetadataOnlyOtherEvent(r)) continue;
    const p = r['parent_span_id'];
    if (p === undefined || p === '') continue;
    distinct.add(String(p));
  }
  if (distinct.size < 2) return records;
  return records.map((r) => {
    if (r['event.name'] !== 'other') return r;
    if (!isMetadataOnlyOtherEvent(r)) return r;
    const p = r['parent_span_id'];
    if (p === undefined || p === '') return r;
    return { ...r, parent_span_id: '' };
  });
}
