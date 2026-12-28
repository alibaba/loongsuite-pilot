import * as os from 'node:os';
import { validateExcludedWorkspaces, validateIncludedRepositories } from './workspace-policy.js';
import {
  DEFAULT_ANTIGRAVITY_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  globalPollIntervalMs,
} from '../utils/poll-interval.js';
import * as path from 'node:path';
import type {
  AgentsConfig,
  ListenerConfig,
  AnalyticsConfig,
  AutoUpdateConfig,
  CmsConfig,
  DashboardConfig,
  PipelineToggle,
  FlusherConfig,
  HookWatchdogConfig,
  LogRetentionConfig,
  MaskConfig,
  MaskReplacementMode,
  MaskType,
  AgentMultimodalConfig,
  MultimodalRuntimeConfig,
  MultimodalSlsAuthMode,
  MultimodalStorage,
  MultimodalStorageAuth,
  MultimodalUploadMode,
  OtlpEndpoint,
  OtlpEndpointEntry,
  CmsEndpointEntry,
  OtlpTraceFlusherConfig,
  OtlpTraceRawConfig,
  SlsEndpoint,
  SlsFlusherConfig,
  SlsMode,
  StatusBarConfig,
  UpstreamLinkConfig,
} from '../types/index.js';
import {
  MULTIMODAL_SLS_AUTH_MODES,
  MULTIMODAL_UPLOAD_MODES,
  SUPPORTED_MASK_TYPES,
} from '../types/index.js';
import { readJsonFile, resolveHome } from '../utils/fs-utils.js';
import { configJsonPath, pickDataDir } from '../utils/data-dir.js';
import { withDefaultHttps } from '../utils/http-endpoint.js';
import { createLogger } from '../utils/logger.js';
import { normalizeReleaseOssEndpoint } from '../internal/release-url.js';
import { readCnameFlag, requiresExplicitOssEndpoint, telemetrySourcesFrom } from '../internal/telemetry-endpoint.js';
import { normalizeSlsRegion } from '../utils/sls-region.js';
import { resolveOtlpTraceUrl } from '../utils/otlp-endpoint.js';
import { parseKeyValueAttributes, sanitizeAttributes } from '../normalization/global-attributes.js';
import { buildInterceptorConfig, ensureMaskCoversInterceptor } from '../interceptor/config.js';
import { resolveDoubaoAppEnabled, resolveDoubaoWorkSource } from '../utils/doubao-work-paths.js';

const logger = createLogger('ConfigLoader');

export interface SlsEndpointEntry {
  name?: string;
  endpoint: string;
  /** Route through endpoint directly and send project in x-log-project. */
  isCname?: boolean;
  /** @deprecated Use isCname. */
  IsCname?: boolean;
  /** Explicit SLS region for custom-domain routing. */
  region?: string;
  project: string;
  logstore: string;
  mode?: SlsMode;
  accessKeyId?: string;
  accessKeySecret?: string;
  apiKey?: string;
}

export interface SlsSingleConfig {
  enabled?: boolean;
  mode?: SlsMode;
  accessKeyId?: string;
  accessKeySecret?: string;
  apiKey?: string;
  endpoint?: string;
  isCname?: boolean;
  /** @deprecated Use isCname. */
  IsCname?: boolean;
  region?: string;
  project?: string;
  logstore?: string;
  /** @deprecated Ignored. */
  destinationOverride?: boolean;
  batchMaxSize?: number;
  flushIntervalMs?: number;
  timeout?: import('../types/index.js').SlsTimeoutConfig;
  retry?: import('../types/index.js').SlsRetryConfig;
  flushConcurrency?: number;
}

export interface InnerDataConfig {
  sls?: SlsEndpointEntry[];
  otlp?: OtlpEndpointEntry[];
  cms?: CmsEndpointEntry[];
  serviceNamePrefix?: string;
  /** Default storage used when the user has not configured a multimodal block. */
  multimodal?: ConfigFile['multimodal'];
  /** Managed per-agent defaults only configure multimodal uploads. */
  agents?: Record<string, Pick<NonNullable<ConfigFile['agents']>[string], 'multimodal'>>;
}

/**
 * On-disk config file shape.
 * All fields optional — missing fields fall back to env vars then defaults.
 */
export interface ConfigFile {
  enabled?: boolean;
  dataDir?: string;
  userId?: string;
  'user.id'?: string;
  hostSn?: string;
  hostIdentityTags?: boolean;

  sls?: SlsSingleConfig | SlsEndpointEntry[];

  jsonl?: {
    enabled?: boolean;
    outputDir?: string;
    rotateDaily?: boolean;
    maxFileSizeMb?: number;
  };

  http?: {
    enabled?: boolean;
    url?: string;
    headers?: Record<string, string>;
    batchMaxSize?: number;
    flushIntervalMs?: number;
    requestTimeoutMs?: number;
  };

  listeners?: Record<string, {
    nativeOtlpEndpoint?: string;
    enabled?: boolean;
    pollInterval?: number;
    logDir?: string;
    /**
     * log-watch trajectory agents (e.g. trae-agent): directory scanned for
     * `trajectory*.json` files. Overrides the built-in default watch dir.
     */
    trajectoryDir?: string;
    /**
     * log-watch trajectory agents: explicit single trajectory file to poll.
     * Takes precedence over `trajectoryDir` discovery when set.
     */
    trajectoryFile?: string;
    workspaceRoot?: string;
    client?: 'doubao-work' | 'doubao';
    includeConversationIds?: string[];
  }>;

  retention?: {
    enabled?: boolean;
    intervalMs?: number;
    hookHistoryDays?: number;
    hookErrorDays?: number;
    hookDebugDays?: number;
    outputDays?: number;
    slsFailedDays?: number;
    otlpFailedDays?: number;
    metricAlarmDays?: number;
  };

  hookWatchdog?: {
    enabled?: boolean;
    intervalMs?: number;
    repairCooldownMs?: number;
    tamperProtection?: {
      enabled?: boolean;
    };
  };

  privacy?: { excludeWorkspaces?: string[]; includeRepositories?: string[] };
  interceptor?: {
    mode?: string;
    types?: string[];
  };

  collectLog?: boolean;
  collectTrace?: boolean;
  serviceName?: string;
  serviceNamePrefix?: string;

  upstreamLink?: {
    enabled?: boolean;
    propagateToTools?: boolean;
    propagateToLlm?: boolean;
    generateTraceWhenMissing?: boolean;
    ttlMs?: number;
  };

  multimodal?: {
    storage?: {
      type?: string;
      target?: {
        endpoint?: string;
        project?: string;
        logstore?: string;
        storageBasePath?: string;
      };
      auth?: {
        mode?: string;
        accessKeyId?: string;
        accessKeySecret?: string;
        securityToken?: string;
        apiKey?: string;
      };
    };
  };

  mask?: {
    mode?: string;
    types?: string[];
    replacementMode?: string;
  };

  cms?: {
    licenseKey?: string;
    endpoint?: string;
    workspace?: string;
    project?: string;
    debug?: boolean;
    /** Routing metadata, independent of the CMS Trace endpoint. */
    isCname?: boolean;
    /** @deprecated Use isCname. */
    IsCname?: boolean;
    region?: string;
  };

  otlpTrace?: {
    spanEnrichers?: string[];
    endpoint?: string;
    traceEndpoint?: string;
    headers?: Record<string, string>;
    resourceAttributes?: Record<string, string>;
    serviceName?: string;
    debug?: boolean;
    captureMessageContent?: boolean;
    turnIdleTimeoutMs?: number;
    resourceAttributeKeys?: string[];
    spanAttributePassthroughPrefixes?: string[];
  };

  agents?: Record<string, {
    enabled?: boolean;
    captureMessageContent?: boolean | string;
    multimodal?: {
      uploadMode?: string;
      allowedRootPaths?: string[];
    };
  }>;

  autoUpdate?: {
    enabled?: boolean;
    checkIntervalMs?: number;
    manifestUrl?: string;
    packageUrl?: string;
    ossEndpoint?: string;
    /** Installer-recorded OSS object path for the selected release channel. */
    ossReleasePath?: string;
  };

  fileCollection?: {
    enabled?: boolean;
  };

  pipeline?: {
    enabled?: boolean;
    file?: { enabled?: boolean };
    qoderApi?: { enabled?: boolean };
    multica?: { enabled?: boolean; mode?: 'on' | 'off'; collectReferenceTaskTypes?: boolean };
  };

  enableStatusBarApp?: boolean | string;

  dashboard?: {
    enabled?: boolean;
    port?: number;
  };

  /** User-defined attributes injected into trace spans (merged with OTEL_SPAN_ATTRIBUTES env). */
  globalSpanAttributes?: Record<string, unknown>;

  installId?: string;
  canary?: {
    policy?: 'auto' | 'latest' | 'off';
    hotfix_version?: number;
  };
}

function env(key: string): string | undefined {
  const v = process.env[key];
  return v !== undefined ? (process.platform === 'win32' ? v.trim() : v) : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function envBool(key: string, fallback: boolean): boolean {
  const v = env(key)?.trim().toLowerCase();
  if (!v) return fallback;
  return v !== 'false' && v !== '0';
}

function envInt(key: string, fallback: number): number {
  const v = env(key);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Load configuration with three priority layers:
 *   1. Environment variables (highest)
 *   2. Config file (~/.loongsuite-pilot/config.json or AGENT_DATA_COLLECTION_CONFIG)
 *   3. Built-in defaults (lowest)
 *
 * Env vars override config file values. Config file overrides defaults.
 */
export async function loadConfig(): Promise<AnalyticsConfig> {
  const configPath = configJsonPath();
  // An unreadable or truncated file cannot mean "there is no privacy policy".
  const file = await readJsonFile<ConfigFile>(configPath, true);

  if (file) {
    logger.info('loaded config file', { path: configPath });
  } else {
    logger.debug('no config file found, using env + defaults', { path: configPath });
  }

  const dataDir = pickDataDir(env('LOONGSUITE_PILOT_DATA_DIR'), file?.dataDir);

  const innerDataConfigPath = resolveHome(`${dataDir}/configs/inner/data_config.json`);
  const innerDataConfig = await readJsonFile<InnerDataConfig>(innerDataConfigPath);

  const userId = env('LOONGSUITE_PILOT_USER_ID') ?? file?.userId ?? file?.['user.id'] ?? os.hostname();
  const hostSn = typeof file?.hostSn === 'string' ? file.hostSn.trim() : '';
  const hostIdentityTags = envBool(
    'LOONGSUITE_PILOT_HOST_IDENTITY_TAGS',
    file?.hostIdentityTags ?? true,
  );

  const serviceName = nonEmpty(env('LOONGSUITE_PILOT_SERVICE_NAME')) ?? nonEmpty(file?.serviceName);
  const configuredServiceNamePrefix = env('LOONGSUITE_PILOT_SERVICE_NAME_PREFIX') ?? file?.serviceNamePrefix;
  const serviceNamePrefix = configuredServiceNamePrefix ?? 'loongsuite-pilot';
  const interceptor = buildInterceptorConfig(file?.interceptor);
  const pipeline = buildPipelineConfig(file, configuredServiceNamePrefix);
  const includeRepositories = validateIncludedRepositories(file?.privacy?.includeRepositories);
  if (includeRepositories !== undefined && interceptor.mode !== 'none') {
    throw new Error('Repository allowlist PoC cannot be combined with Agent interception; set interceptor.mode to none');
  }

  return {
    enabled: envBool('LOONGSUITE_PILOT_ENABLED', file?.enabled ?? true),
    autoStart: true,
    dataDir,
    userId,
    hostSn,
    hostIdentityTags,
    collectLog: envBool('LOONGSUITE_PILOT_COLLECT_LOG', file?.collectLog ?? true),
    collectTrace: envBool('LOONGSUITE_PILOT_COLLECT_TRACE', file?.collectTrace ?? true),
    serviceName,
    serviceNamePrefix,
    cms: buildCmsConfig(file),
    otlpTrace: buildOtlpTraceRawConfig(file),
    innerTrace: innerDataConfig
      ? {
          otlp: innerDataConfig.otlp,
          cms: innerDataConfig.cms,
          serviceNamePrefix: innerDataConfig.serviceNamePrefix,
        }
      : undefined,
    autoUpdate: buildAutoUpdateConfig(file),

    listeners: buildListenersConfig(file),
    flushers: buildFlushersConfig(file, dataDir, serviceName, serviceNamePrefix, innerDataConfig),
    retention: buildRetentionConfig(file),
    agents: buildAgentsConfig(file, innerDataConfig),
    privacy: {
      excludeWorkspaces: validateExcludedWorkspaces(file?.privacy?.excludeWorkspaces),
      ...(includeRepositories !== undefined ? { includeRepositories } : {}),
    },
    mask: ensureMaskCoversInterceptor(buildMaskConfig(file), interceptor),
    hookWatchdog: buildHookWatchdogConfig(file),
    fileCollection: pipeline,
    pipeline,
    statusBar: buildStatusBarConfig(file),
    dashboard: buildDashboardConfig(file),
    upstreamLink: buildUpstreamLinkConfig(file),
    multimodal: buildMultimodalConfig(file, innerDataConfig),
    globalSpanAttributes: resolveGlobalSpanAttributes(file),
    interceptor,
  };
}

function buildUpstreamLinkConfig(file: ConfigFile | null): UpstreamLinkConfig {
  const ttlMs = envInt('LOONGSUITE_PILOT_UPSTREAM_LINK_TTL_MS', file?.upstreamLink?.ttlMs ?? 86_400_000); // 24h
  return {
    enabled: envBool('LOONGSUITE_PILOT_UPSTREAM_LINK', file?.upstreamLink?.enabled ?? false),
    propagateToTools: envBool(
      'LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_TOOLS',
      file?.upstreamLink?.propagateToTools ?? false,
    ),
    propagateToLlm: envBool(
      'LOONGSUITE_PILOT_UPSTREAM_LINK_PROPAGATE_TO_LLM',
      file?.upstreamLink?.propagateToLlm ?? false,
    ),
    generateTraceWhenMissing: envBool(
      'LOONGSUITE_PILOT_UPSTREAM_LINK_GENERATE_TRACE_WHEN_MISSING',
      file?.upstreamLink?.generateTraceWhenMissing ?? false,
    ),
    // Clamp: ttlMs <= 0 would make the retention cutoff Date.now() (or the future),
    // deleting all freshly-written correlation files and silently breaking linking.
    ttlMs: ttlMs > 0 ? ttlMs : 86_400_000,
  };
}

const MULTIMODAL_UPLOAD_MODE_SET = new Set<string>(MULTIMODAL_UPLOAD_MODES);

type MultimodalStorageRaw = NonNullable<NonNullable<ConfigFile['multimodal']>['storage']>;

function buildMultimodalConfig(
  file: ConfigFile | null,
  innerDataConfig?: InnerDataConfig | null,
): MultimodalRuntimeConfig | undefined {
  // Select a whole block so managed storage targets and user credentials are not merged.
  const block = file?.multimodal !== undefined
    ? file.multimodal
    : innerDataConfig?.multimodal;
  try {
    if (block === undefined) return undefined;
    if (block === null || typeof block !== 'object' || Array.isArray(block)) {
      throw new Error('multimodal must be an object');
    }
    if (block.storage === undefined) {
      throw new Error('multimodal.storage is required');
    }
    if (typeof block.storage !== 'object' || Array.isArray(block.storage)) {
      throw new Error('multimodal.storage must be an object');
    }
    const storageRaw = block.storage;
    const type = (storageRaw.type ?? '').trim();
    if (type === 'oss') {
      const storage = buildMultimodalOssStorage(storageRaw);
      return { storage, storageBasePath: storage.target.storageBasePath };
    }
    if (type === 'sls' || type === 'delegatedOss') {
      const storage = buildMultimodalSlsBackedStorage(type, storageRaw, file);
      return {
        storage,
        storageBasePath: `sls://${storage.target.project}/${storage.target.logstore}`,
      };
    }
    throw new Error(`invalid multimodal.storage.type: ${type || '(missing)'}`);
  } catch (err) {
    logger.error('multimodal config invalid; disabled for process', { error: String(err) });
    return undefined;
  }
}

function multimodalDestKey(endpoint: string, project: string, logstore: string): string | undefined {
  try {
    return `${normalizeEndpointUrl(regionalizeSlsEndpoint(endpoint, project))}|${project}|${logstore}`;
  } catch {
    return undefined;
  }
}

function findReusedApiKeyAuth(
  target: { endpoint: string; project: string; logstore: string },
  file: ConfigFile | null,
): { mode: 'apiKey'; apiKey: string } | undefined {
  const dest = multimodalDestKey(target.endpoint, target.project, target.logstore);
  if (!dest) return undefined;
  const raw = file?.sls;
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  let apiKey: string | undefined;
  for (const ep of entries) {
    if (!ep || typeof ep !== 'object') continue;
    if (inferSlsMode(ep) !== 'apiKey' || (ep.apiKey && (ep.accessKeyId || ep.accessKeySecret))) continue;
    const candidate = isNonEmptyString(ep.apiKey) ? ep.apiKey.trim() : undefined;
    const endpoint = isNonEmptyString(ep.endpoint) ? ep.endpoint.trim() : undefined;
    const project = isNonEmptyString(ep.project) ? ep.project.trim() : undefined;
    const logstore = isNonEmptyString(ep.logstore) ? ep.logstore.trim() : undefined;
    if (!candidate || !endpoint || !project || !logstore) continue;
    if (multimodalDestKey(endpoint, project, logstore) !== dest) continue;
    if (apiKey !== undefined && apiKey !== candidate) return undefined;
    apiKey = candidate;
  }
  return apiKey ? { mode: 'apiKey', apiKey } : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function buildMultimodalOssStorage(
  raw: NonNullable<NonNullable<ConfigFile['multimodal']>['storage']>,
): Extract<MultimodalStorage, { type: 'oss' }> {
  const endpoint = (raw.target?.endpoint ?? '').trim();
  const storageBasePathRaw = (raw.target?.storageBasePath ?? '').trim();
  if (!endpoint) throw new Error('multimodal.storage.target.endpoint is required when type=oss');
  if (!storageBasePathRaw) {
    throw new Error('multimodal.storage.target.storageBasePath is required when type=oss');
  }
  if (!storageBasePathRaw.startsWith('oss://')) {
    throw new Error('multimodal.storage.target.storageBasePath must start with oss:// when type=oss');
  }
  const auth = buildMultimodalStorageAuth(raw.auth);
  if (auth.mode === 'anonymous') {
    throw new Error('multimodal.storage.auth.mode=anonymous is only supported when type=sls');
  }
  if (auth.mode !== 'ak') {
    throw new Error('multimodal.storage.type=oss requires auth.mode=ak');
  }
  return {
    type: 'oss',
    target: {
      endpoint: endpoint.replace(/\/+$/, ''),
      storageBasePath: storageBasePathRaw.replace(/\/+$/, ''),
    },
    auth,
  };
}

function buildMultimodalSlsBackedStorage(
  type: 'sls' | 'delegatedOss',
  raw: NonNullable<NonNullable<ConfigFile['multimodal']>['storage']>,
  file: ConfigFile | null,
): Extract<MultimodalStorage, { type: 'sls' | 'delegatedOss' }> {
  const endpointRaw = (raw.target?.endpoint ?? '').trim().replace(/\/+$/, '');
  const logstore = (raw.target?.logstore ?? '').trim();
  if (!endpointRaw || !logstore) {
    throw new Error(`multimodal.storage.target requires endpoint and logstore when type=${type}`);
  }
  const project = resolveMultimodalProject(raw.target!);
  const endpoint = regionalizeSlsEndpoint(endpointRaw, project);
  const auth = buildMultimodalStorageAuth(
    raw.auth ?? findReusedApiKeyAuth({ endpoint, project, logstore }, file),
  );
  const target = { endpoint, project, logstore };
  if (type === 'delegatedOss') {
    if (auth.mode === 'anonymous') {
      throw new Error('multimodal.storage.auth.mode=anonymous is only supported when type=sls');
    }
    return { type, target, auth };
  }
  return { type, target, auth };
}

const SLS_PUBLIC_HOST_SUFFIX = '.log.aliyuncs.com';

/** Explicit project, then project-qualified multimodal host. */
function resolveMultimodalProject(
  target: NonNullable<MultimodalStorageRaw['target']>,
): string {
  let explicit: string | undefined;
  if ('project' in target) {
    if (!isNonEmptyString(target.project)) {
      throw new Error('multimodal.storage.target.project is invalid');
    }
    explicit = target.project.trim();
  }
  const fromHost = projectFromQualifiedSlsHost(target.endpoint);
  if (explicit && fromHost && explicit !== fromHost) {
    throw new Error('multimodal.storage.target.project conflicts with project-qualified endpoint');
  }
  if (explicit) return explicit;
  if (fromHost) return fromHost;
  throw new Error('multimodal.storage.target.project is required');
}

/** Strip `{project}.` from a public SLS host so request builders can prepend it once. */
function regionalizeSlsEndpoint(endpoint: string, project: string): string {
  let url: URL;
  try {
    url = new URL(normalizeEndpointUrl(endpoint));
  } catch {
    return endpoint;
  }
  const host = url.hostname.replace(/\.$/, '');
  if (!host.endsWith(SLS_PUBLIC_HOST_SUFFIX)) return endpoint;
  const rest = host.slice(0, -SLS_PUBLIC_HOST_SUFFIX.length);
  const parts = rest.split('.').filter(Boolean);
  if (parts.length < 2) return endpoint;
  if (parts[0] !== project) {
    throw new Error('multimodal.storage.target.project conflicts with project-qualified endpoint');
  }
  const regionalHost = `${parts.slice(1).join('.')}${SLS_PUBLIC_HOST_SUFFIX}`;
  const port = url.port ? `:${url.port}` : '';
  return `${url.protocol}//${regionalHost}${port}`;
}

/** `{project}.{region}.log.aliyuncs.com` — regional `{region}.log.aliyuncs.com` has no project. */
function projectFromQualifiedSlsHost(endpoint: string | undefined): string | undefined {
  if (!isNonEmptyString(endpoint)) return undefined;
  try {
    const host = new URL(normalizeEndpointUrl(endpoint)).hostname.replace(/\.$/, '');
    if (!host.endsWith(SLS_PUBLIC_HOST_SUFFIX)) return undefined;
    const rest = host.slice(0, -SLS_PUBLIC_HOST_SUFFIX.length);
    const parts = rest.split('.').filter(Boolean);
    return parts.length >= 2 ? parts[0] : undefined;
  } catch {
    return undefined;
  }
}

function buildMultimodalStorageAuth(
  raw: { mode?: string; accessKeyId?: string; accessKeySecret?: string; securityToken?: string; apiKey?: string } | undefined,
): MultimodalStorageAuth {
  const accessKeyId = (raw?.accessKeyId ?? '').trim();
  const accessKeySecret = (raw?.accessKeySecret ?? '').trim();
  const securityToken = (raw?.securityToken ?? '').trim();
  const apiKey = (raw?.apiKey ?? '').trim();
  const hasAk = !!(accessKeyId && accessKeySecret);
  const hasApiKey = !!apiKey;
  if (hasApiKey && (accessKeyId || accessKeySecret || securityToken)) {
    throw new Error('multimodal.storage.auth cannot include both apiKey and access keys');
  }

  const mode = resolveMultimodalStorageAuthMode(raw?.mode, { hasAk, hasApiKey });
  if (mode === 'anonymous') {
    if (accessKeyId || accessKeySecret || securityToken || apiKey) {
      throw new Error('multimodal.storage.auth.mode=anonymous cannot include credentials');
    }
    return { mode: 'anonymous' };
  }
  if (mode === 'apiKey') {
    if (!apiKey) throw new Error('multimodal.storage.auth requires apiKey when mode=apiKey');
    return { mode: 'apiKey', apiKey };
  }
  if (!hasAk) {
    throw new Error('multimodal.storage.auth requires accessKeyId and accessKeySecret when mode=ak');
  }
  return {
    mode: 'ak',
    accessKeyId,
    accessKeySecret,
    ...(securityToken ? { securityToken } : {}),
  };
}

function resolveMultimodalStorageAuthMode(
  raw: string | undefined,
  creds: { hasAk: boolean; hasApiKey: boolean },
): MultimodalSlsAuthMode {
  const mode = (raw ?? '').trim();
  if ((MULTIMODAL_SLS_AUTH_MODES as readonly string[]).includes(mode)) {
    return mode as MultimodalSlsAuthMode;
  }
  if (mode) throw new Error(`unsupported multimodal.storage.auth.mode: ${mode}`);
  if (creds.hasApiKey === creds.hasAk) {
    throw new Error('multimodal.storage.auth requires exactly one complete credential set when mode is omitted');
  }
  return creds.hasApiKey ? 'apiKey' : 'ak';
}

/**
 * User-defined global span attributes: config.json `globalSpanAttributes` merged
 * with the `OTEL_SPAN_ATTRIBUTES` env (key1=value1,key2=value2). Env wins over
 * config. Reserved-prefix keys and non-string values are dropped.
 */
function resolveGlobalSpanAttributes(file: ConfigFile | null): Record<string, string> {
  const fromConfig = (file?.globalSpanAttributes as Record<string, unknown>) ?? {};
  const fromEnv = parseKeyValueAttributes(env('OTEL_SPAN_ATTRIBUTES'));
  // Sanitize the merged result so config and env are treated consistently
  // (drop reserved-prefix keys and non-string values from both).
  return sanitizeAttributes({ ...fromConfig, ...fromEnv });
}

function buildOtlpTraceRawConfig(file: ConfigFile | null): OtlpTraceRawConfig | undefined {
  if (!file?.otlpTrace) return undefined;
  return { ...file.otlpTrace };
}

function parseOptionalBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return undefined;
}

function buildCmsConfig(file: ConfigFile | null): CmsConfig {
  const project = env('LOONGSUITE_PILOT_CMS_PROJECT') ?? file?.cms?.project;
  const licenseKey = env('LOONGSUITE_PILOT_CMS_LICENSE_KEY') ?? file?.cms?.licenseKey ?? '';
  const endpoint = env('LOONGSUITE_PILOT_CMS_ENDPOINT') ?? file?.cms?.endpoint ?? '';
  const workspace = env('LOONGSUITE_PILOT_CMS_WORKSPACE') ?? file?.cms?.workspace ?? '';
  const isCnameEnv = env('LOONGSUITE_PILOT_CMS_IS_CNAME')?.trim();
  const isCname = isCnameEnv ? isCnameEnv.toLowerCase() === 'true' : readCnameFlag(file?.cms);
  const regionEnv = env('LOONGSUITE_PILOT_CMS_REGION')?.trim();
  const region = normalizeSlsRegion(regionEnv || file?.cms?.region);
  return {
    enabled: !!licenseKey,
    licenseKey,
    endpoint,
    workspace,
    ...(project !== undefined ? { project } : {}),
    debug: file?.cms?.debug ?? false,
    ...(isCname ? { isCname: true } : {}),
    ...(region ? { region } : {}),
  };
}

function configValueType(value: unknown): string {
  return Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
}

function buildAgentsConfig(file: ConfigFile | null, innerDataConfig: InnerDataConfig | null): AgentsConfig {
  const policies: NonNullable<ConfigFile['agents']> = {};
  for (const [source, managed] of [
    [innerDataConfig?.agents, true],
    [file?.agents, false],
  ] as const) {
    if (source === undefined) continue;
    const sourceName = managed ? 'inner' : 'user';
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      logger.warn('Ignoring invalid agents config; expected an object', {
        source: sourceName, type: configValueType(source),
      });
      continue;
    }
    for (const [agentType, policy] of Object.entries(source)) {
      if (!agentType || !policy || typeof policy !== 'object' || Array.isArray(policy)) {
        logger.warn('Ignoring invalid agent policy; expected an object', {
          source: sourceName, agentType, type: configValueType(policy),
        });
        continue;
      }
      const multimodal = policy.multimodal;
      if (managed) {
        const ignoredFields = Object.keys(policy).filter(key => key !== 'multimodal');
        if (!multimodal || typeof multimodal !== 'object' || Array.isArray(multimodal)) {
          logger.warn('Ignoring managed agent policy without valid multimodal settings', {
            agentType, type: configValueType(multimodal), ignoredFields,
          });
          continue;
        }
        if (ignoredFields.length > 0) {
          logger.warn('Ignoring unsupported managed agent fields', { agentType, ignoredFields });
        }
      }
      // Only user agent policies may supply enabled and captureMessageContent.
      const acceptedPolicy = managed ? { multimodal } : policy;
      const previous = policies[agentType];
      policies[agentType] = {
        ...previous,
        ...acceptedPolicy,
        ...(multimodal && typeof multimodal === 'object' && !Array.isArray(multimodal)
          ? { multimodal: { ...previous?.multimodal, ...multimodal } }
          : {}),
      };
    }
  }

  const result: AgentsConfig = {};
  for (const [agentType, policy] of Object.entries(policies)) {
    const captureMessageContent = parseOptionalBool(policy.captureMessageContent) ?? true;
    const multimodal = buildAgentMultimodalConfig(agentType, policy.multimodal);
    result[agentType] = {
      enabled: policy.enabled,
      captureMessageContent,
      ...(multimodal ? { multimodal } : {}),
    };
  }

  return result;
}

function buildAgentMultimodalConfig(
  agentType: string,
  block: { uploadMode?: string; allowedRootPaths?: string[] } | undefined,
): AgentMultimodalConfig | undefined {
  if (block == null) return undefined;
  if (typeof block !== 'object' || Array.isArray(block)) {
    logger.warn('Ignoring invalid agent multimodal config; expected an object', {
      agentType, type: configValueType(block),
    });
    return undefined;
  }

  const uploadModeRaw = block.uploadMode ?? 'none';
  const uploadMode = MULTIMODAL_UPLOAD_MODE_SET.has(uploadModeRaw)
    ? (uploadModeRaw as MultimodalUploadMode)
    : 'none';
  if (uploadModeRaw !== uploadMode) {
    logger.warn('Invalid agent multimodal uploadMode; using none', {
      agentType, type: configValueType(uploadModeRaw),
    });
  }
  if (uploadMode === 'none') return { uploadMode };

  const allowedRootPaths = Array.isArray(block.allowedRootPaths)
    ? [...new Set(
      block.allowedRootPaths
        .filter((p): p is string => typeof p === 'string')
        .map(p => resolveHome(p.trim()))
        .filter(Boolean),
    )]
    : undefined;

  return {
    uploadMode,
    ...(allowedRootPaths && allowedRootPaths.length > 0 ? { allowedRootPaths } : {}),
  };
}

const SUPPORTED_MASK_TYPE_SET = new Set<string>(SUPPORTED_MASK_TYPES);
const SUPPORTED_MASK_REPLACEMENT_MODES = new Set<MaskReplacementMode>([
  'placeholder',
  'preview',
]);

function parseMaskTypes(value: string | string[] | undefined): MaskType[] {
  const rawTypes = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  return rawTypes
    .map(type => type.trim())
    .filter((type): type is MaskType => SUPPORTED_MASK_TYPE_SET.has(type));
}

function buildMaskConfig(file: ConfigFile | null): MaskConfig {
  const fileReplacementMode = file?.mask?.replacementMode;
  const rawReplacementMode =
    nonEmpty(env('LOONGSUITE_PILOT_MASK_REPLACEMENT_MODE')) ??
    (typeof fileReplacementMode === 'string' ? nonEmpty(fileReplacementMode) : undefined);
  const replacementMode: MaskReplacementMode = rawReplacementMode === 'placeholder'
    ? 'placeholder'
    : 'preview';
  if (rawReplacementMode && !SUPPORTED_MASK_REPLACEMENT_MODES.has(rawReplacementMode as MaskReplacementMode)) {
    logger.warn('invalid mask replacement mode, using preview', {
      replacementMode: rawReplacementMode,
    });
  }

  const mode = env('LOONGSUITE_PILOT_MASK_MODE') ?? file?.mask?.mode;
  if (mode !== 'all' && mode !== 'custom' && mode !== 'none') {
    return { mode: 'none', types: [], replacementMode };
  }

  if (mode === 'all' || mode === 'none') {
    return { mode, types: [], replacementMode };
  }

  const types = parseMaskTypes(env('LOONGSUITE_PILOT_MASK_TYPES') ?? file?.mask?.types);

  return { mode: 'custom', types, replacementMode };
}

function buildListenersConfig(
  file: ConfigFile | null,
): Record<string, ListenerConfig> {
  const defaults: Record<string, ListenerConfig> = {
    qoder: { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-trace': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-sqlite': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-cn-trace': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-cn-hook': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-cn-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qoder-work-cn-sqlite': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qwen-work-cn-trace': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qwen-work-cn-hook': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qwen-work-cn-sqlite': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'qwen-work-cn-collaboration': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'cursor-hook': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'claude-code-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'grok-build-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'codex-transcript': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'copilot-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'opencode-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'pi-coding-agent-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    workbuddy: { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'workbuddy-ai': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'codebuddy-ide': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'codebuddy-ide-intl': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'doubao-work': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    doubao: { enabled: resolveDoubaoAppEnabled(file?.listeners, file?.agents), pollInterval: DEFAULT_POLL_INTERVAL_MS },
    'hermes-agent-log': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
    antigravity: { enabled: true, pollInterval: DEFAULT_ANTIGRAVITY_POLL_INTERVAL_MS },
    'antigravity-cli': { enabled: true, pollInterval: DEFAULT_ANTIGRAVITY_POLL_INTERVAL_MS },
    'trae-agent-trajectory': { enabled: true, pollInterval: DEFAULT_POLL_INTERVAL_MS },
  };

  const result = { ...defaults };

  // Merge file-level listener overrides
  if (file?.listeners) {
    for (const [key, val] of Object.entries(file.listeners)) {
      const merged: ListenerConfig = {
        enabled: val.enabled ?? result[key]?.enabled ?? true,
        pollInterval: val.pollInterval ?? result[key]?.pollInterval ?? DEFAULT_POLL_INTERVAL_MS,
        ...(key === 'claude-code-log' && typeof val.nativeOtlpEndpoint === 'string'
          ? { nativeOtlpEndpoint: val.nativeOtlpEndpoint } : {}),
        ...(key === 'doubao-work' || key === 'doubao' ? resolveDoubaoWorkSource(val) : {}),
      };
      // Preserve log-watch trajectory discovery overrides (P1-1) so an operator
      // can point trae-agent at a custom dir or pin one exact file. Fall back to
      // any previously-resolved value so a partial override doesn't drop the other.
      const trajectoryDir = val.trajectoryDir ?? result[key]?.trajectoryDir;
      const trajectoryFile = val.trajectoryFile ?? result[key]?.trajectoryFile;
      if (trajectoryDir !== undefined) merged.trajectoryDir = trajectoryDir;
      if (trajectoryFile !== undefined) merged.trajectoryFile = trajectoryFile;
      if (key === 'trae-agent-trajectory' && val.workspaceRoot !== undefined) {
        const workspaceRoot = typeof val.workspaceRoot === 'string'
          ? resolveHome(val.workspaceRoot.trim(), { preservePathSegments: true }) : '';
        if (path.isAbsolute(workspaceRoot)) {
          merged.workspaceRoot = workspaceRoot;
        } else {
          logger.warn('Invalid Trae Agent workspaceRoot; disabling trajectory collection');
          merged.enabled = false;
        }
      }
      result[key] = merged;
      if (key === 'qwen-work-cn-collaboration' && Object.hasOwn(val, 'includeConversationIds')) {
        const ids: unknown = val.includeConversationIds;
        if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id =>
          typeof id !== 'string' || id.trim() === '' || id.length > 512)) {
          // Invalid restrictions must never widen the collection scope.
          logger.warn('Invalid Qwen Work collaboration conversation allowlist; collecting no conversations');
          result[key].includeConversationIds = [];
        } else {
          result[key].includeConversationIds = [...new Set(ids.map(id => id.trim()))];
        }
      }
      if (key === 'doubao-work' && val.client !== undefined && val.client !== 'doubao' && val.client !== 'doubao-work') {
        logger.warn('Invalid Doubao client; disabling this listener', {
          valueType: typeof val.client,
          allowedValues: ['doubao-work', 'doubao'],
        });
        result[key].enabled = false;
      }
      if (key === 'doubao' && val.client !== undefined && val.client !== 'doubao') {
        logger.warn('Invalid Doubao App client; disabling this listener', {
          valueType: typeof val.client, allowedValues: ['doubao'],
        });
        result[key].enabled = false;
      }
    }
  }

  // Completed and interrupted Codex turns now share one transcript collector.
  // Keep legacy listener overrides effective until the new key is configured.
  if (!file?.listeners?.['codex-transcript']) {
    const legacy = file?.listeners?.['codex-log'] ?? file?.listeners?.['codex-aborted-turn'];
    if (legacy) {
      result['codex-transcript'] = {
        enabled: legacy.enabled ?? defaults['codex-transcript'].enabled,
        pollInterval: legacy.pollInterval ?? defaults['codex-transcript'].pollInterval,
      };
    }
  }

  // Env overrides for specific poll intervals. The unified var wins over these.
  const envPoll = envInt('QODER_ANALYTICS_POLL_INTERVAL', 0);
  if (envPoll > 0) result.qoder.pollInterval = envPoll;
  if (envPoll > 0) result['qoder-trace'].pollInterval = envPoll;

  const globalPoll = globalPollIntervalMs();
  if (globalPoll !== undefined) {
    for (const entry of Object.values(result)) {
      entry.pollInterval = globalPoll;
    }
  }

  return result;
}

function buildRetentionConfig(file: ConfigFile | null): LogRetentionConfig {
  const unifiedDays = envInt('LOONGSUITE_PILOT_LOG_RETENTION_DAYS', 0);

  const resolve = (fileVal: number | undefined, fallback: number): number => {
    if (fileVal !== undefined) return fileVal;
    if (unifiedDays > 0) return unifiedDays;
    return fallback;
  };

  return {
    enabled: envBool('LOONGSUITE_PILOT_LOG_RETENTION_ENABLED', file?.retention?.enabled ?? true),
    intervalMs: envInt(
      'LOONGSUITE_PILOT_LOG_RETENTION_INTERVAL_MS',
      file?.retention?.intervalMs ?? 21_600_000, // 6 hours
    ),
    hookHistoryDays: resolve(file?.retention?.hookHistoryDays, 7),
    hookErrorDays: resolve(file?.retention?.hookErrorDays, 7),
    hookDebugDays: resolve(file?.retention?.hookDebugDays, 7),
    outputDays: resolve(file?.retention?.outputDays, 7),
    slsFailedDays: resolve(file?.retention?.slsFailedDays, 7),
    otlpFailedDays: resolve(file?.retention?.otlpFailedDays, 7),
    metricAlarmDays: resolve(file?.retention?.metricAlarmDays, 7),
  };
}

function buildHookWatchdogConfig(file: ConfigFile | null): HookWatchdogConfig {
  const enabled = envBool('LOONGSUITE_PILOT_HOOK_WATCHDOG_ENABLED', file?.hookWatchdog?.enabled ?? true);
  const requested = envBool('LOONGSUITE_PILOT_HOOK_TAMPER_ENABLED', file?.hookWatchdog?.tamperProtection?.enabled ?? true);
  return {
    enabled,
    tamperProtection: enabled && requested,
    intervalMs: envInt(
      'LOONGSUITE_PILOT_HOOK_WATCHDOG_INTERVAL_MS',
      file?.hookWatchdog?.intervalMs ?? 5 * 60_000, // 5 minutes
    ),
    repairCooldownMs: envInt(
      'LOONGSUITE_PILOT_HOOK_WATCHDOG_COOLDOWN_MS',
      file?.hookWatchdog?.repairCooldownMs ?? 10 * 60_000, // 10 minutes
    ),
  };
}

function buildPipelineConfig(file: ConfigFile | null, configuredServiceNamePrefix?: string): PipelineToggle {
  const configured = file?.pipeline?.enabled ?? file?.fileCollection?.enabled;
  const enabled = (fallback: boolean) => envBool('LOONGSUITE_PILOT_PIPELINE_ENABLED',
    envBool('LOONGSUITE_PILOT_FILE_COLLECTION_ENABLED', configured ?? fallback));
  const multicaEnabled = envBool('LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED', file?.pipeline?.multica?.enabled ?? true);
  const mode = buildMulticaMode(file?.pipeline?.multica?.mode);
  return {
    enabled: enabled(false),
    file: {
      enabled: envBool('LOONGSUITE_PILOT_PIPELINE_FILE_ENABLED', file?.pipeline?.file?.enabled ?? true),
    },
    qoderApi: {
      enabled: envBool('LOONGSUITE_PILOT_PIPELINE_QODER_API_ENABLED', file?.pipeline?.qoderApi?.enabled ?? true),
    },
    multica: {
      enabled: multicaEnabled,
      collectReferenceTaskTypes: file?.pipeline?.multica?.collectReferenceTaskTypes === true || undefined,
      mode,
      discoverLocalSources: multicaEnabled && mode === 'on' && enabled(true) || undefined,
      // Pilot's built-in prefix must not rename environments on existing installations.
      serviceNamePrefix: configuredServiceNamePrefix,
    },
  };
}

function buildMulticaMode(value: unknown): 'on' | 'off' {
  const raw = process.env.LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE ?? value ?? 'off';
  const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (mode === 'on' || mode === 'off') return mode;
  logger.warn('Invalid Multica collection mode; collection disabled');
  return 'off';
}

function buildStatusBarConfig(file: ConfigFile | null): StatusBarConfig {
  // Intentionally accepts '0' as false (differs from parseOptionalBool which only handles 'true'/'false').
  // This matches AI Trace's resolveStatusBarAppEnabled() semantics for cross-product consistency.
  const rawEnabled = file?.enableStatusBarApp;
  const fallback = typeof rawEnabled === 'string'
    ? rawEnabled.trim().toLowerCase() !== 'false' && rawEnabled.trim() !== '0'
    : rawEnabled ?? true;
  return {
    enabled: envBool('LOONGSUITE_PILOT_ENABLE_STATUS_BAR_APP', fallback),
    metricsSummaryIntervalMs: 60_000,
    runtimeRefreshIntervalMs: 30_000,
  };
}

const DEFAULT_DASHBOARD_PORT = 8_765;

function buildDashboardConfig(file: ConfigFile | null): DashboardConfig {
  const port = file?.dashboard?.port;
  return {
    enabled: file?.dashboard?.enabled === true,
    port: typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535
      ? port
      : DEFAULT_DASHBOARD_PORT,
  };
}

function buildFlushersConfig(
  file: ConfigFile | null,
  dataDir: string,
  serviceName: string | undefined,
  serviceNamePrefix: string,
  innerDataConfig: InnerDataConfig | null,
): FlusherConfig {
  return {
    sls: buildSlsConfig(file, serviceName, serviceNamePrefix, innerDataConfig),
    jsonl: buildJsonlConfig(file, dataDir),
    http: buildHttpConfig(file),
  };
}

/**
 * Build OtlpTraceFlusherConfig by taking the UNION of all configured trace
 * backends and exporting the same spans to each:
 *   - user config.otlpTrace (generic OTLP, endpoint from env or config)
 *   - user config.cms (ARMS shorthand, auto-assembles x-arms-* headers)
 *   - inner config.innerTrace.otlp[]  (managed generic OTLP backends)
 *   - inner config.innerTrace.cms[]   (managed ARMS shorthand backends)
 *
 * Routes are deduped by normalized URL + full headers + serviceName.
 * Conversion happens once; serviceName / resourceAttributes /
 * captureMessageContent are therefore shared across all backends. Requires
 * collectTrace=true.
 */
export function buildOtlpTraceConfig(config: AnalyticsConfig): OtlpTraceFlusherConfig | undefined {
  if (!config.collectTrace) return undefined;

  const endpoints: OtlpEndpoint[] = [];
  // Collected from any ARMS/CMS backend; merged into the shared resource.
  const armsResourceAttributes: Record<string, string> = {};
  // An exact top-level serviceName wins for every user/managed backend. Without
  // it, user backends use the legacy base and managed backends may override that
  // base via inner serviceNamePrefix. Only tag an override when it differs, so
  // the default case stays on the flusher's single-conversion path.
  const userServiceName = config.serviceName
    ?? config.otlpTrace?.serviceName
    ?? (config.serviceNamePrefix || 'loongsuite-pilot');
  const innerPrefix = config.serviceName ? undefined : config.innerTrace?.serviceNamePrefix;
  const innerServiceName = innerPrefix && innerPrefix !== userServiceName ? innerPrefix : undefined;

  // 1. User generic OTLP. The signal-specific route wins over the legacy
  // endpoint while preserving the legacy environment-variable precedence.
  const envTraceEndpoint = nonEmpty(env('LOONGSUITE_PILOT_OTLP_TRACES_ENDPOINT'));
  const envLegacyEndpoint = env('LOONGSUITE_PILOT_OTLP_ENDPOINT');
  const fileTraceEndpoint = config.otlpTrace?.traceEndpoint;
  let userTraceEndpoint: string | undefined;
  let userLegacyEndpoint: string | undefined;
  if (envTraceEndpoint !== undefined) {
    userTraceEndpoint = envTraceEndpoint;
  } else if (envLegacyEndpoint !== undefined) {
    userLegacyEndpoint = envLegacyEndpoint;
  } else {
    userTraceEndpoint = typeof fileTraceEndpoint === 'string'
      ? nonEmpty(fileTraceEndpoint)
      : fileTraceEndpoint ?? undefined;
    if (userTraceEndpoint === undefined) userLegacyEndpoint = config.otlpTrace?.endpoint;
  }
  if (userTraceEndpoint !== undefined || userLegacyEndpoint) {
    let headers: Record<string, string> | undefined;
    const envHeaders = env('LOONGSUITE_PILOT_OTLP_HEADERS');
    if (envHeaders) {
      // Do NOT log the raw value — it carries auth headers (license key / token).
      try { headers = JSON.parse(envHeaders); } catch { logger.warn('LOONGSUITE_PILOT_OTLP_HEADERS is not valid JSON, ignoring', { length: envHeaders.length }); }
    } else {
      headers = config.otlpTrace?.headers;
    }
    endpoints.push({
      name: 'user-otlp',
      endpoint: userLegacyEndpoint,
      traceEndpoint: userTraceEndpoint,
      headers,
      compression: config.otlpTrace?.compression,
    });
  }

  // 2. User CMS/ARMS shorthand. Use the configured URL and route by project
  // header when explicitly set; otherwise keep legacy hostname inference.
  if (config.cms.enabled && config.cms.endpoint) {
    const { endpoint, licenseKey, workspace, project } = config.cms;
    if (project !== undefined && !isValidCmsTraceProject(project)) {
      logger.warn('Skipping CMS trace export: cms.project must be a valid SLS project name');
    } else if (!project && isDefaultSlsPrivateLinkUrl(endpoint)) {
      // A default EP hostname identifies the connection, not the Trace project.
      logger.warn('Skipping CMS trace export: a default PrivateLink endpoint used as cms.endpoint requires cms.project');
    } else {
      endpoints.push(cmsEntryToOtlpEndpoint('user-cms', { endpoint, licenseKey, workspace, project }, armsResourceAttributes));
    }
  }

  // 3. Inner managed generic OTLP backends.
  // Managed data_config.json can contain malformed arrays or entries. Keep
  // valid backends available when the control plane sends a bad route.
  const innerOtlp = Array.isArray(config.innerTrace?.otlp) ? config.innerTrace!.otlp : [];
  innerOtlp.forEach((ep, i) => {
    if (ep?.endpoint == null && ep?.traceEndpoint == null) return;
    endpoints.push({
      name: ep.name ?? `inner-otlp-${i}`,
      endpoint: ep.endpoint,
      traceEndpoint: ep.traceEndpoint,
      headers: ep.headers,
      compression: ep.compression,
      serviceName: innerServiceName,
    });
  });

  // 4. Inner managed CMS/ARMS shorthand backends.
  const innerCms = Array.isArray(config.innerTrace?.cms) ? config.innerTrace!.cms : [];
  innerCms.forEach((ep, i) => {
    if (!ep?.endpoint) return;
    endpoints.push(
      cmsEntryToOtlpEndpoint(ep.name ?? `inner-cms-${i}`, ep, armsResourceAttributes, innerServiceName),
    );
  });

  const deduped = dedupOtlpEndpoints(endpoints);
  if (deduped.length === 0) return undefined;

  const otlp = config.otlpTrace;
  // The global Trace switch is independent of per-agent policies. InputManager
  // applies those policies before records reach this shared flusher.
  const captureMessageContent = otlp?.captureMessageContent ?? true;
  const serviceName = userServiceName;
  const resourceAttributes = { ...(otlp?.resourceAttributes ?? {}), ...armsResourceAttributes };

  return {
    enabled: true,
    endpoints: deduped,
    protocol: 'http/protobuf',
    serviceName,
    appendAgentTypeToServiceName: config.serviceName ? false : undefined,
    resourceAttributes: Object.keys(resourceAttributes).length > 0 ? resourceAttributes : undefined,
    captureMessageContent,
    debug: otlp?.debug ?? config.cms.debug ?? false,
    turnIdleTimeoutMs: otlp?.turnIdleTimeoutMs ?? 0,
    resourceAttributeKeys: resolveResourceAttributeKeys(otlp),
    spanAttributePassthroughPrefixes: resolveSpanAttributePassthroughPrefixes(otlp, config.pipeline?.multica?.discoverLocalSources),
    spanEnricherPaths: resolveSpanEnricherPaths(otlp?.spanEnrichers, config.dataDir),
    maxExportBatchBytes: otlp?.maxExportBatchBytes,
  };
}

/** Resolve explicitly configured modules relative to the configuration file. */
function resolveSpanEnricherPaths(value: unknown, dataDir: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    logger.warn('otlpTrace.spanEnrichers must be an array; ignoring');
    return [];
  }
  const paths: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || !entry.trim().endsWith('.mjs')) {
      logger.warn('Ignoring invalid span enricher path; expected a local .mjs file');
      continue;
    }
    const expanded = entry.trim().replace(/^\$PILOT_DATA(?=[/\\]|$)/, () => path.resolve(resolveHome(dataDir)));
    const resolved = path.resolve(path.dirname(configJsonPath()), resolveHome(expanded));
    if (!paths.includes(resolved)) paths.push(resolved);
    if (paths.length === 16) {
      logger.warn('At most 16 span enrichers are loaded');
      break;
    }
  }
  return paths;
}

/** Expand an ARMS/CMS shorthand entry into an OTLP endpoint with x-arms-* headers. */
function cmsEntryToOtlpEndpoint(
  name: string,
  cms: { endpoint: string; licenseKey?: string; workspace?: string; project?: string },
  armsResourceAttributes: Record<string, string>,
  serviceName?: string,
): OtlpEndpoint {
  const headers: Record<string, string> = {};
  const endpoint = withDefaultHttps(cms.endpoint);
  const armsProject = cms.project || extractArmsProject(endpoint);
  if (cms.licenseKey) headers['x-arms-license-key'] = cms.licenseKey;
  if (armsProject) headers['x-arms-project'] = armsProject;
  if (cms.workspace) headers['x-cms-workspace'] = cms.workspace;
  armsResourceAttributes['acs.arms.service.feature'] = 'genai_app';
  return { name, endpoint, headers, serviceName };
}

/**
 * Dedup by resolved trace URL + full headers + serviceName. Because the CMS
 * shorthand encodes license-key, project, and workspace as headers, those
 * fields remain tenant boundaries. First occurrence wins.
 */
function dedupOtlpEndpoints(endpoints: OtlpEndpoint[]): OtlpEndpoint[] {
  const seen = new Set<string>();
  const result: OtlpEndpoint[] = [];
  let firstInvalidRoute: unknown;
  for (const ep of endpoints) {
    let traceRoute: string | undefined;
    try {
      traceRoute = resolveOtlpTraceUrl(ep);
    } catch (error) {
      firstInvalidRoute ??= error;
      logger.warn('Skipping invalid OTLP trace backend', {
        backend: ep.name,
        reason: error instanceof Error ? error.message : 'Invalid trace route',
      });
      continue;
    }
    if (!traceRoute) continue;
    const requestUrl = new URL(traceRoute);
    // The exporter merges headers from the environment and its defaults before
    // Node collapses case aliases. Keep the original names and the order within
    // each case-insensitive group, while sorting independent headers.
    const orderedHeaders = Object.entries(ep.headers ?? {}).sort(([left], [right]) => {
      const a = left.toLowerCase();
      const b = right.toLowerCase();
      return a === b ? 0 : a < b ? -1 : 1;
    });
    // OTLP/HTTP uses the origin and path. Keep header and route boundaries
    // intact even when their values contain delimiters.
    const key = JSON.stringify([requestUrl.origin, requestUrl.pathname, orderedHeaders, ep.serviceName ?? '']);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ep);
  }
  if (result.length === 0 && firstInvalidRoute !== undefined) throw firstInvalidRoute;
  return result;
}

function resolveResourceAttributeKeys(
  otlp: AnalyticsConfig['otlpTrace'],
): string[] {
  const keys = Array.isArray(otlp?.resourceAttributeKeys)
    ? otlp.resourceAttributeKeys
    : [];
  return [...new Set(
    keys
      .filter((key): key is string => typeof key === 'string')
      .map(key => key.trim())
      .filter(key => key.length > 0),
  )];
}

function resolveSpanAttributePassthroughPrefixes(
  otlp: AnalyticsConfig['otlpTrace'],
  discoverLocalMulticaSources = false,
): string[] {
  const prefixes = Array.isArray(otlp?.spanAttributePassthroughPrefixes)
    ? otlp.spanAttributePassthroughPrefixes
    : [];
  return [...new Set(
    [...prefixes, ...(discoverLocalMulticaSources ? ['multica.'] : [])]
      .filter((prefix): prefix is string => typeof prefix === 'string')
      .map(prefix => prefix.trim())
      .filter(prefix => prefix.length > 0),
  )];
}

function isDefaultSlsPrivateLinkUrl(endpoint: string): boolean {
  try {
    // Normalize before parsing: an endpoint without a scheme still denotes the same EP.
    const { hostname } = new URL(normalizeEndpointUrl(endpoint));
    return /^ep-[a-z0-9]+\.log\.[a-z0-9]+(?:-[a-z0-9]+)+\.privatelink\.aliyuncs\.com$/.test(hostname);
  } catch {
    return false;
  }
}

function isValidCmsTraceProject(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value);
}

function extractArmsProject(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    const hostParts = url.hostname.split('.');
    return hostParts[0] ?? '';
  } catch {
    return '';
  }
}

function inferSlsMode(args: {
  mode?: SlsMode;
  accessKeyId?: string;
  accessKeySecret?: string;
  apiKey?: string;
}): SlsMode {
  if (args.mode) return args.mode;
  if (args.accessKeyId && args.accessKeySecret) return 'ak';
  if (args.apiKey) return 'apiKey';
  return 'webtracking';
}

function parseSlsEndpointEntry(ep: SlsEndpointEntry, index: number): SlsEndpoint {
  const mode = inferSlsMode(ep);
  const region = normalizeSlsRegion(ep.region);
  const endpoint = withDefaultHttps(ep.endpoint);
  const result: SlsEndpoint = {
    name: ep.name ?? `sls-${index}`,
    endpoint,
    ...(readCnameFlag(ep) ? { isCname: true } : {}),
    ...(region ? { region } : {}),
    project: ep.project,
    logstore: ep.logstore,
    kind: 'agentActivity',
    mode,
    redact: false,
  };
  if (mode === 'ak' || ep.accessKeyId || ep.accessKeySecret) {
    result.accessKeyId = ep.accessKeyId ?? '';
    result.accessKeySecret = ep.accessKeySecret ?? '';
  }
  if (mode === 'apiKey' || ep.apiKey) {
    result.apiKey = ep.apiKey ?? '';
  }
  warnIfAmbiguousSlsCredentials(result);
  return result;
}

function buildSlsConfig(
  file: ConfigFile | null,
  serviceName: string | undefined,
  serviceNamePrefix: string,
  innerDataConfig: InnerDataConfig | null,
) {
  const rawSls = file?.sls;
  const isArray = Array.isArray(rawSls);
  const single = isArray ? null : (rawSls as SlsSingleConfig | undefined) ?? null;

  if (single?.destinationOverride !== undefined) {
    logger.warn('config.sls.destinationOverride is deprecated and ignored — remove it from config.json');
  }

  let endpoints: SlsEndpoint[];

  if (isArray) {
    endpoints = (rawSls as SlsEndpointEntry[]).map((ep, i) => parseSlsEndpointEntry(ep, i));
  } else if (single) {
    const userMode = readUserSlsMode(single);
    const userAk = env('LOONGSUITE_SLS_ACCESS_KEY_ID') ?? single.accessKeyId;
    const userSk = env('LOONGSUITE_SLS_ACCESS_KEY_SECRET') ?? single.accessKeySecret;
    const userApiKey = single.apiKey;
    const userRawEndpoint = env('LOONGSUITE_SLS_ENDPOINT') ?? single.endpoint;
    const userIsCnameEnv = env('LOONGSUITE_SLS_IS_CNAME')?.trim();
    const userIsCname = userIsCnameEnv ? userIsCnameEnv.toLowerCase() === 'true' : readCnameFlag(single);
    const userRegionEnv = env('LOONGSUITE_SLS_REGION')?.trim();
    const userRegion = normalizeSlsRegion(userRegionEnv || single.region);
    const userProject = env('LOONGSUITE_SLS_PROJECT') ?? single.project;
    const userLogstore = env('LOONGSUITE_SLS_LOGSTORE') ?? single.logstore;

    const hasUserDestination = !!(userProject && userLogstore);

    if (hasUserDestination) {
      const userEndpoint = buildUserSlsEndpoint({
        mode: userMode,
        rawEndpoint: userRawEndpoint,
        isCname: userIsCname,
        region: userRegion,
        project: userProject!,
        logstore: userLogstore!,
        accessKeyId: userAk,
        accessKeySecret: userSk,
        apiKey: userApiKey,
      });
      endpoints = [userEndpoint];
    } else {
      endpoints = [];
    }
  } else {
    endpoints = [];
  }

  if (innerDataConfig?.sls && Array.isArray(innerDataConfig.sls)) {
    // An exact user serviceName wins globally. Otherwise managed endpoints get
    // their own __service_name__ base only when the inner prefix differs.
    const innerPrefix = serviceName ? undefined : innerDataConfig.serviceNamePrefix;
    const innerServiceName = innerPrefix && innerPrefix !== serviceNamePrefix ? innerPrefix : undefined;
    const innerEndpoints = innerDataConfig.sls
      .filter(ep => ep.endpoint && ep.logstore)
      .map((ep, i) => {
        const parsed = parseSlsEndpointEntry(ep, i);
        return innerServiceName ? { ...parsed, serviceName: innerServiceName } : parsed;
      });
    endpoints = [...endpoints, ...innerEndpoints];
  }

  endpoints = dedupSlsEndpoints(endpoints);

  const primary = endpoints[0] as SlsEndpoint | undefined;
  const topLevelMode = primary?.mode ?? 'webtracking';
  const topLevelEndpoint = primary?.endpoint ?? '';
  const topLevelAk = primary?.accessKeyId ?? '';
  const topLevelSk = primary?.accessKeySecret ?? '';
  const topLevelApiKey = primary?.apiKey ?? '';

  const enabled = single?.enabled !== undefined
    ? single.enabled
    : endpoints.length > 0 && endpoints.every(ep => {
        if (!ep.endpoint || !ep.logstore) return false;
        if (hasAmbiguousSlsCredentials(ep)) return false;
        if (ep.mode === 'ak') return !!(ep.project && ep.accessKeyId && ep.accessKeySecret);
        if (ep.mode === 'apiKey') return !!(ep.project && ep.apiKey);
        return true;
      });

  return {
    enabled,
    mode: topLevelMode,
    accessKeyId: topLevelAk,
    accessKeySecret: topLevelSk,
    apiKey: topLevelApiKey,
    endpoint: topLevelEndpoint,
    ...(primary?.isCname ? { isCname: true } : {}),
    ...(primary?.region ? { region: primary.region } : {}),
    endpoints,
    batchMaxSize: single?.batchMaxSize ?? 20,
    flushIntervalMs: single?.flushIntervalMs ?? 2_000,
    serviceName,
    serviceNamePrefix,
    timeout: single?.timeout,
    retry: single?.retry,
    flushConcurrency: single?.flushConcurrency,
  };
}

function readUserSlsMode(single: SlsSingleConfig | null): SlsMode | undefined {
  const raw = env('LOONGSUITE_SLS_MODE') ?? single?.mode;
  if (raw === 'ak' || raw === 'webtracking' || raw === 'apiKey') return raw;
  return undefined;
}

function buildUserSlsEndpoint(args: {
  mode: SlsMode | undefined;
  rawEndpoint: string | undefined;
  isCname?: boolean;
  region?: string;
  project: string;
  logstore: string;
  accessKeyId: string | undefined;
  accessKeySecret: string | undefined;
  apiKey: string | undefined;
}): SlsEndpoint {
  const mode = inferSlsMode(args);

  const endpoint = withDefaultHttps(args.rawEndpoint);

  const result: SlsEndpoint = {
    name: 'user-sls',
    endpoint,
    ...(args.isCname === true ? { isCname: true } : {}),
    ...(args.region ? { region: args.region } : {}),
    project: args.project,
    logstore: args.logstore,
    kind: 'agentActivity',
    mode,
    redact: false,
  };
  if (mode === 'ak' || args.accessKeyId || args.accessKeySecret) {
    result.accessKeyId = args.accessKeyId ?? '';
    result.accessKeySecret = args.accessKeySecret ?? '';
  }
  if (mode === 'apiKey' || args.apiKey) {
    result.apiKey = args.apiKey ?? '';
  }
  warnIfAmbiguousSlsCredentials(result);
  return result;
}

function hasAmbiguousSlsCredentials(endpoint: SlsEndpoint): boolean {
  return !!(endpoint.apiKey && (endpoint.accessKeyId || endpoint.accessKeySecret));
}

function warnIfAmbiguousSlsCredentials(endpoint: SlsEndpoint): void {
  if (!hasAmbiguousSlsCredentials(endpoint)) return;
  logger.warn('SLS endpoint has both API Key and AK/SK credentials; endpoint disabled until credentials are unambiguous', {
    endpoint: endpoint.name,
    mode: endpoint.mode,
    project: endpoint.project,
    logstore: endpoint.logstore,
  });
}

/**
 * Normalize an SLS endpoint URL for dedup comparison:
 *   - prepend https:// if no scheme
 *   - strip trailing slash
 *   - lowercase host (preserve path case)
 */
function normalizeEndpointUrl(raw: string): string {
  const s = withDefaultHttps(raw).replace(/\/+$/, '');
  // Lowercase scheme + host portion only.
  return s.replace(/^(https?:\/\/)([^/]+)/i, (_, scheme: string, host: string) =>
    `${scheme.toLowerCase()}${host.toLowerCase()}`,
  );
}

function dedupSlsEndpoints(endpoints: SlsEndpoint[]): SlsEndpoint[] {
  const seen = new Set<string>();
  const result: SlsEndpoint[] = [];
  for (const ep of endpoints) {
    const key = `${normalizeEndpointUrl(ep.endpoint)}|${ep.project}|${ep.logstore}|${ep.serviceName ?? ''}|${ep.isCname === true}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ep);
  }
  return result;
}

function buildJsonlConfig(file: ConfigFile | null, dataDir: string) {
  return {
    enabled: envBool('JSONL_ENABLED', file?.jsonl?.enabled ?? false),
    outputDir: resolveHome(
      env('JSONL_OUTPUT_DIR') ?? file?.jsonl?.outputDir ?? `${dataDir}/logs/output`,
    ),
    rotateDaily: file?.jsonl?.rotateDaily ?? true,
    maxFileSizeMb: file?.jsonl?.maxFileSizeMb ?? 100,
  };
}

function buildHttpConfig(file: ConfigFile | null) {
  const url = env('HTTP_REPORT_URL') ?? file?.http?.url ?? '';
  let headers: Record<string, string> | undefined;
  const envHeaders = env('HTTP_REPORT_HEADERS');
  if (envHeaders) {
    try { headers = JSON.parse(envHeaders); } catch { /* ignore */ }
  } else {
    headers = file?.http?.headers;
  }

  const enabled = env('HTTP_REPORT_URL') !== undefined
    ? !!url
    : file?.http?.enabled ?? !!url;

  return {
    enabled,
    url,
    headers,
    batchMaxSize: file?.http?.batchMaxSize ?? 20,
    flushIntervalMs: file?.http?.flushIntervalMs ?? 5_000,
    requestTimeoutMs: file?.http?.requestTimeoutMs ?? 10_000,
  };
}

const DEFAULT_CHECK_INTERVAL_MS = 60_000; // 1 minute

/**
 * Build AutoUpdateConfig from env vars + config file.
 * Exported for use by the standalone updater process.
 */
export function buildAutoUpdateConfig(
  file: ConfigFile | null,
): AutoUpdateConfig {
  const rawOssEndpoint = file?.autoUpdate?.ossEndpoint;
  const ossEndpoint = normalizeReleaseOssEndpoint(rawOssEndpoint);
  // The installer records the object path selected by --channel. URL overrides
  // must never supply either the mirror host or the release path.
  const savedReleasePath = file?.autoUpdate?.ossReleasePath;
  const releasePath = typeof savedReleasePath === 'string' &&
    /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(savedReleasePath)
    ? savedReleasePath : 'loongsuite-pilot';
  const ossLatest = ossEndpoint ? `${ossEndpoint}/${releasePath}/latest` : undefined;

  const packageUrl = ossLatest
    ? `${ossLatest}/loongsuite-pilot.tar.gz`
    : env('LOONGSUITE_PILOT_PACKAGE_URL') ?? file?.autoUpdate?.packageUrl;
  let manifestUrl = ossLatest
    ? `${ossLatest}/latest.json`
    : env('LOONGSUITE_PILOT_MANIFEST_URL') ?? file?.autoUpdate?.manifestUrl;
  if (!manifestUrl && packageUrl) {
    const lastSlash = packageUrl.lastIndexOf('/');
    manifestUrl = lastSlash >= 0
      ? packageUrl.substring(0, lastSlash + 1) + 'latest.json'
      : undefined;
  }

  const privateEndpoint = requiresExplicitOssEndpoint(telemetrySourcesFrom(process.env, file));
  const hasOssSetting = rawOssEndpoint != null && rawOssEndpoint !== '';
  const downloadsAllowed = !!ossEndpoint || (!hasOssSetting && !privateEndpoint);
  const hasUpdateSource = !!packageUrl;
  const updateRequested = envBool('LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED', file?.autoUpdate?.enabled ?? true);
  if (updateRequested && hasUpdateSource && !downloadsAllowed) {
    logger.warn('auto-update disabled: configure a valid autoUpdate.ossEndpoint for release downloads');
  }
  const enabled = envBool('LOONGSUITE_PILOT_HOOK_WATCHDOG_ENABLED', file?.hookWatchdog?.enabled ?? true);
  const requested = envBool('LOONGSUITE_PILOT_HOOK_TAMPER_ENABLED', file?.hookWatchdog?.tamperProtection?.enabled ?? true);

  return {
    enabled: downloadsAllowed && hasUpdateSource && updateRequested,
    tamperProtection: enabled && requested,
    checkIntervalMs: envInt(
      'LOONGSUITE_PILOT_AUTO_UPDATE_INTERVAL_MS',
      file?.autoUpdate?.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS,
    ),
    manifestUrl: downloadsAllowed ? manifestUrl : undefined,
    packageUrl: downloadsAllowed ? packageUrl : undefined,
    ...(ossEndpoint ? { ossEndpoint } : {}),
    installId: file?.installId,
    canaryPolicy: file?.canary?.policy,
    canaryHotfixVersion: file?.canary?.hotfix_version ?? 0,
  };
}
