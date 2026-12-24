export * from './client-type.js';
export * from './deployment.js';
export * from './events.js';

/**
 * Configuration for a single tool listener.
 */
export interface ListenerConfig {
  /** Opt-in Claude Code native OTLP HTTP/JSON receiver on IPv4 loopback. */
  nativeOtlpEndpoint?: string;
  enabled: boolean;
  pollInterval: number;
  /** Restrict the Qwen Work collaboration input to these conversation IDs. */
  includeConversationIds?: string[];
  /** Read-only source log directory override for a Doubao product listener. */
  logDir?: string;
  /**
   * log-watch trajectory agents (e.g. trae-agent): directory scanned for
   * `trajectory*.json` files. Overrides the built-in default watch dir (P1-1).
   */
  trajectoryDir?: string;
  /**
   * log-watch trajectory agents: pin one exact trajectory file to poll.
   * Takes precedence over `trajectoryDir` discovery when set (testing/advanced).
   */
  trajectoryFile?: string;
  /** Explicit project root for Trae Agent trajectories. */
  workspaceRoot?: string;
  /** Legacy source selection on doubao-work; use separate product listeners for concurrent collection. */
  client?: 'doubao-work' | 'doubao';
}

/**
 * Global analytics configuration.
 */
export interface AutoUpdateConfig {
  enabled: boolean;
  checkIntervalMs: number;
  manifestUrl?: string;
  packageUrl?: string;
  /** HTTP(S) release base URL, optionally including a bucket path. */
  ossEndpoint?: string;
  installId?: string;
  canaryPolicy?: 'auto' | 'latest' | 'off';
  canaryHotfixVersion?: number;
  tamperProtection?: boolean;
}

export interface CmsConfig {
  enabled: boolean;
  licenseKey: string;
  endpoint: string;
  workspace: string;
  /** Explicit CMS Trace project, independent of the service hostname. */
  project?: string;
  debug?: boolean;
  /** Self-monitoring metadata only; CMS Trace endpoint and headers are unchanged. */
  isCname?: boolean;
  region?: string;
}

export type MaskMode = 'none' | 'all' | 'custom';
export type MaskReplacementMode = 'placeholder' | 'preview';

export const PII_MASK_TYPES = [
  'idCard',
  'phone',
  'email',
  'ipAddress',
  'bankCard',
] as const;

export type PiiMaskType = (typeof PII_MASK_TYPES)[number];

export const SUPPORTED_MASK_TYPES = [
  'cloudAccessKey',
  'apiKey',
  'privateKey',
  'databaseUrl',
  ...PII_MASK_TYPES,
] as const;

export type MaskType = (typeof SUPPORTED_MASK_TYPES)[number];

export interface MaskConfig {
  mode: MaskMode;
  types: MaskType[];
  replacementMode?: MaskReplacementMode;
}

export interface InterceptorConfig {
  /** Explicit opt-in for managed rules and interception hooks. */
  mode: 'none' | 'all';
}

export interface OtlpTraceRawConfig {
  /** Trusted local .mjs modules exporting a synchronous SpanEnricher. */
  spanEnrichers?: string[];
  /** Legacy trace endpoint. Prefer traceEndpoint for signal-specific routing. */
  endpoint?: string;
  /** Full OTLP trace endpoint, used as-is. Takes precedence over endpoint. */
  traceEndpoint?: string;
  headers?: Record<string, string>;
  resourceAttributes?: Record<string, string>;
  serviceName?: string;
  debug?: boolean;
  captureMessageContent?: boolean;
  turnIdleTimeoutMs?: number;
  resourceAttributeKeys?: string[];
  /** Top-level record-key prefixes (e.g. "multica.") whose fields are passed through to span attributes. */
  spanAttributePassthroughPrefixes?: string[];
  maxExportBatchBytes?: number;
  compression?: 'none' | 'gzip';
}

/** A single OTLP trace backend (managed inner or user), export-time only. */
export interface OtlpEndpointEntry {
  name?: string;
  /** Legacy trace endpoint. Prefer traceEndpoint for new configurations. */
  endpoint?: string;
  /** Full OTLP trace endpoint, used as-is. */
  traceEndpoint?: string;
  headers?: Record<string, string>;
  compression?: 'none' | 'gzip';
}

/** ARMS/CMS shorthand; expanded into an OtlpEndpoint with x-arms-* headers. */
export interface CmsEndpointEntry {
  name?: string;
  endpoint: string;
  licenseKey?: string;
  workspace?: string;
  project?: string;
}

/** Managed trace backends loaded from configs/inner/data_config.json. */
export interface InnerTraceConfig {
  otlp?: OtlpEndpointEntry[];
  cms?: CmsEndpointEntry[];
  /** service.name prefix for managed backends; falls back to the user prefix. */
  serviceNamePrefix?: string;
}

export interface AnalyticsConfig {
  privacy?: { excludeWorkspaces: string[]; includeRepositories?: string[] };
  enabled: boolean;
  autoStart: boolean;
  dataDir: string;
  userId: string;
  hostSn?: string;
  hostIdentityTags: boolean;
  collectLog: boolean;
  collectTrace: boolean;
  /** Exact service.name shared by every agent and backend. */
  serviceName?: string;
  /** Legacy base name; agent type is appended when serviceName is unset. */
  serviceNamePrefix: string;
  cms: CmsConfig;
  otlpTrace?: OtlpTraceRawConfig;
  /** Managed trace backends from configs/inner/data_config.json (added to user backends). */
  innerTrace?: InnerTraceConfig;
  listeners: Record<string, ListenerConfig>;
  flushers: FlusherConfig;
  retention: LogRetentionConfig;
  agents: AgentsConfig;
  mask: MaskConfig;
  hookWatchdog: HookWatchdogConfig;
  fileCollection: FileCollectionToggle;
  pipeline: PipelineToggle;
  statusBar: StatusBarConfig;
  dashboard: DashboardConfig;
  autoUpdate?: AutoUpdateConfig;
  upstreamLink: UpstreamLinkConfig;
  /** Global multimodal storage. */
  multimodal?: MultimodalRuntimeConfig;
  /** User-defined attributes injected into trace spans only (config + env baseline). */
  globalSpanAttributes?: Record<string, string>;
  /** Local interceptor rules. Same `{ mode, types }` shape as mask; types are a subset. */
  interceptor: InterceptorConfig;
}

/**
 * Upstream trace linking: stamp collected records with an upstream trace_id /
 * parent_span_id resolved from the acp-correlate store so agent spans reparent
 * under the upstream span. Disabled by default.
 */
export interface UpstreamLinkConfig {
  enabled: boolean;
  /** Propagate the linked context into supported downstream CLI tool calls. */
  propagateToTools: boolean;
  /** @deprecated Legacy preload setting. Configure Claude Code native trace propagation instead. */
  propagateToLlm: boolean;
  /** Generate a per-turn trace context for tools when no upstream context is available. */
  generateTraceWhenMissing: boolean;
  /** TTL (ms) after which acp-correlate files/locks are cleaned up. */
  ttlMs: number;
}

export const MULTIMODAL_UPLOAD_MODES = [
  'none',
  'input',
  'output',
  'all',
] as const;
export type MultimodalUploadMode = (typeof MULTIMODAL_UPLOAD_MODES)[number];

/** uploadMode covers user input. */
export function multimodalUploadIncludesInput(mode: MultimodalUploadMode): boolean {
  return mode === 'input' || mode === 'all';
}

/** uploadMode covers model output. */
export function multimodalUploadIncludesOutput(mode: MultimodalUploadMode): boolean {
  return mode === 'output' || mode === 'all';
}

export const MULTIMODAL_STORAGE_TYPES = ['sls', 'delegatedOss', 'oss'] as const;
export type MultimodalStorageType = (typeof MULTIMODAL_STORAGE_TYPES)[number];

export const MULTIMODAL_SLS_AUTH_MODES = ['ak', 'apiKey', 'anonymous'] as const;
export type MultimodalSlsAuthMode = (typeof MULTIMODAL_SLS_AUTH_MODES)[number];

export interface MultimodalAkAuth {
  mode: 'ak';
  accessKeyId: string;
  accessKeySecret: string;
  securityToken?: string;
}

export interface MultimodalApiKeyAuth {
  mode: 'apiKey';
  apiKey: string;
}

export interface MultimodalAnonymousAuth {
  mode: 'anonymous';
}

/** Credential-bearing auth shared by SLS, delegated OSS, and direct OSS. */
export type MultimodalCredentialAuth = MultimodalAkAuth | MultimodalApiKeyAuth;
/** SLS PutObject also supports explicit credential-free anonymous writes. */
export type MultimodalStorageAuth = MultimodalCredentialAuth | MultimodalAnonymousAuth;

export interface MultimodalSlsTarget {
  endpoint: string;
  project: string;
  logstore: string;
}

export interface MultimodalOssTarget {
  endpoint: string;
  storageBasePath: string;
}

export type MultimodalStorage =
  | { type: 'sls'; target: MultimodalSlsTarget; auth: MultimodalStorageAuth }
  | { type: 'delegatedOss'; target: MultimodalSlsTarget; auth: MultimodalCredentialAuth }
  | { type: 'oss'; target: MultimodalOssTarget; auth: MultimodalAkAuth };

/**
 * Experimental global multimodal storage; per-agent policy is under agents.<id>.multimodal.
 * This subtree and multimodal event fields may change without migration.
 */
export interface MultimodalRuntimeConfig {
  storage: MultimodalStorage;
  storageBasePath: string;
}

/** Agent ids with multimodal extraction implemented. */
export const MULTIMODAL_SUPPORTED_AGENT_IDS = [
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-work-cn',
  'antigravity',
  'antigravity-cli',
] as const;

/** Experimental per-agent multimodal policy (`uploadMode: none` disables). */
export interface AgentMultimodalConfig {
  uploadMode: MultimodalUploadMode;
  /** Extra local roots for pathToUri (merged with agent defaults). `~` expanded. */
  allowedRootPaths?: string[];
}

export interface AgentConfig {
  enabled?: boolean;
  captureMessageContent: boolean;
  multimodal?: AgentMultimodalConfig;
}

export type AgentsConfig = Record<string, AgentConfig>;

export interface FlusherConfig {
  sls?: SlsFlusherConfig;
  jsonl?: JsonlFlusherConfig;
  http?: HttpFlusherConfig;
}

/** A resolved OTLP backend the flusher exports to (name required for logging). */
export interface OtlpEndpoint {
  name: string;
  /** Legacy trace route retained for compatibility. */
  endpoint?: string;
  /** Full signal-specific trace route, used as-is. */
  traceEndpoint?: string;
  headers?: Record<string, string>;
  compression?: 'none' | 'gzip';
  /** Overrides the shared config.serviceName for this backend's spans. */
  serviceName?: string;
}

export interface OtlpTraceFlusherConfig {
  /** Resolved local .mjs paths, in execution order. */
  spanEnricherPaths?: string[];
  enabled: boolean;
  /** One or more backends; the same converted spans are exported to each. */
  endpoints: OtlpEndpoint[];
  protocol: 'http/protobuf';
  // Shared across backends unless an endpoint overrides it (see OtlpEndpoint.serviceName).
  serviceName: string;
  /** Legacy mode appends the normalized agent type to serviceName. Defaults to true. */
  appendAgentTypeToServiceName?: boolean;
  resourceAttributes?: Record<string, string>;
  captureMessageContent?: boolean;
  debug?: boolean;
  turnIdleTimeoutMs?: number;
  resourceAttributeKeys?: string[];
  /** Top-level record-key prefixes (e.g. "multica.") whose fields are passed through to span attributes. */
  spanAttributePassthroughPrefixes?: string[];
  maxExportBatchBytes?: number;
  dataDir?: string;
}

export type SlsMode = 'ak' | 'webtracking' | 'apiKey';

export interface SlsTimeoutConfig {
  /** Overall request timeout in ms (default 30000). Acts as a hard cap when phase timeouts are set. */
  timeoutMs?: number;
  /** DNS + TCP + TLS connection timeout in ms (default 10000). Only effective for webtracking mode. */
  connectTimeoutMs?: number;
  /** Timeout waiting for response headers in ms (default 30000). Only effective for webtracking mode. */
  headersTimeoutMs?: number;
  /** Timeout reading response body in ms (default 15000). Only effective for webtracking mode. */
  bodyTimeoutMs?: number;
}

export interface SlsRetryConfig {
  /** Max number of retry attempts (default 3). */
  retryMaxAttempts?: number;
  /** Base delay for exponential backoff in ms (default 1000). */
  retryBaseDelayMs?: number;
  /** Whether to add random jitter to backoff delay (default true). */
  retryJitter?: boolean;
}

export interface SlsFlusherConfig {
  enabled: boolean;
  /** 上报模式：'ak' 使用 AK/SK 签名，'apiKey' 使用 Bearer API Key，'webtracking' 使用 WebTracking */
  mode: SlsMode;
  accessKeyId: string;
  accessKeySecret: string;
  apiKey: string;
  /** 完整 SLS endpoint URL，如 https://cn-hangzhou.log.aliyuncs.com */
  endpoint: string;
  /** Use endpoint directly and route project through x-log-project. Default false. */
  isCname?: boolean;
  /** Explicit region required for custom-domain self-monitoring. */
  region?: string;
  endpoints: SlsEndpoint[];
  batchMaxSize: number;
  flushIntervalMs: number;
  /** Exact __service_name__ shared by every agent and endpoint. */
  serviceName?: string;
  serviceNamePrefix: string;
  /** Timeout configuration for SLS requests. */
  timeout?: SlsTimeoutConfig;
  /** Retry configuration for failed SLS requests. */
  retry?: SlsRetryConfig;
  /** Max concurrent flush tasks (default 3). Controls how many endpoint buckets flush in parallel. */
  flushConcurrency?: number;
}

export interface SlsEndpoint {
  /** Unique identifier for this destination. Used in bounded failure-metadata filenames. */
  name: string;
  /** Per-endpoint base URL, e.g. "https://cn-hangzhou.log.aliyuncs.com". */
  endpoint: string;
  /** Use endpoint directly and route project through x-log-project. Default false. */
  isCname?: boolean;
  /** Explicit region required for custom-domain self-monitoring. */
  region?: string;
  project: string;
  logstore: string;
  kind: 'agentActivity' | 'agentTelemetry' | 'mcp' | 'trace';
  /** Per-endpoint transport mode. 'ak' requires AK/SK; 'apiKey' requires apiKey. */
  mode: SlsMode;
  accessKeyId?: string;
  accessKeySecret?: string;
  apiKey?: string;
  redact?: boolean;
  /** Overrides the shared serviceNamePrefix for this endpoint's __service_name__ tag. */
  serviceName?: string;
}

export interface JsonlFlusherConfig {
  enabled: boolean;
  outputDir: string;
  rotateDaily: boolean;
  maxFileSizeMb: number;
}

export interface HttpFlusherConfig {
  enabled: boolean;
  url: string;
  headers?: Record<string, string>;
  batchMaxSize: number;
  flushIntervalMs: number;
  requestTimeoutMs: number;
}

/**
 * Agent detection entry — describes how to discover and manage a single agent.
 */
export interface AgentDetectionEntry {
  id: string;
  type: string;
  isAvailable: () => Promise<boolean>;
  watchPaths: string[];
  enabled: () => boolean;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  pollIntervalMs: number;
  runOnActive?: boolean;
  /** Consecutive unavailable checks required before stopping a running entry (default 1). */
  unavailableThreshold?: number;
}

export interface LogRetentionConfig {
  enabled: boolean;
  intervalMs: number;
  hookHistoryDays: number;
  hookErrorDays: number;
  hookDebugDays: number;
  outputDays: number;
  slsFailedDays: number;
  otlpFailedDays: number;
  metricAlarmDays: number;
}

export interface HookWatchdogConfig {
  enabled: boolean;
  intervalMs: number;
  repairCooldownMs: number;
  tamperProtection: boolean;
}

export interface PipelineToggle {
  enabled: boolean;
  file: { enabled: boolean };
  qoderApi: { enabled: boolean };
  multica?: { enabled: boolean; mode?: 'on' | 'off'; collectReferenceTaskTypes?: boolean; serviceNamePrefix?: string; discoverLocalSources?: boolean };
}

/** @deprecated Use PipelineToggle instead */
export type FileCollectionToggle = PipelineToggle;

export interface StatusBarConfig {
  enabled: boolean;
  metricsSummaryIntervalMs: number;
  runtimeRefreshIntervalMs: number;
}

export interface DashboardConfig {
  enabled: boolean;
  port: number;
}

export type AgentControlMode = 'on' | 'off' | 'auto';

export interface AgentControlConfig {
  version: number;
  tools: Record<string, AgentControlMode>;
}

/**
 * Input state persisted between runs.
 */
export interface InputState {
  lastOffset?: number;
  lastFile?: string;
  lastRowId?: number;
  lastTimestamp?: number;
  highWatermark?: number;
  extra?: Record<string, unknown>;
}

export type AgentStopReason = 'unavailable' | 'disabled' | 'shutdown' | 'unexpected';

export type EntryState = 'idle' | 'starting' | 'running' | 'stopping';
