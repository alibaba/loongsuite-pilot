import * as fs from 'node:fs';
import { configJsonPathFrom } from '../utils/data-dir.js';
import { withDefaultHttps } from '../utils/http-endpoint.js';
import { normalizeSlsRegion } from '../utils/sls-region.js';

const SLS_HOST_SUFFIX = '.log.aliyuncs.com';

const SHANGHAI_REGION = 'cn-shanghai';
const SHANGHAI_ENDPOINT = 'https://cn-shanghai.log.aliyuncs.com';

export type TelemetryNetwork = 'public' | 'intranet';
export type TelemetrySource = 'sls' | 'cms' | 'default';

export interface SlsRegionEndpoint {
  region: string;
  network: TelemetryNetwork;
  /**
   * Last DNS label before `.log.aliyuncs.com`, including any network suffix.
   */
  hostLabel: string;
}

export interface TelemetrySources {
  slsEndpoint?: string;
  slsIsCname?: boolean;
  slsRegion?: string;
  cmsEndpoint?: string;
  cmsIsCname?: boolean;
  cmsRegion?: string;
}

export interface TelemetryDestination {
  endpoint: string;
  region: string;
  network: TelemetryNetwork | 'custom';
  source: TelemetrySource;
  isCname?: boolean;
  /** CMS parsed to a different region or network; SLS was used. */
  ignoredCms?: SlsRegionEndpoint;
}

interface EndpointConfigSlice {
  endpoint?: unknown;
  isCname?: unknown;
  IsCname?: unknown;
  region?: unknown;
}

interface ConfigSlice {
  sls?: EndpointConfigSlice | EndpointConfigSlice[];
  cms?: EndpointConfigSlice;
}

/** Existing preview configurations may still use the old spelling. */
export function readCnameFlag(config?: Pick<EndpointConfigSlice, 'isCname' | 'IsCname'>): boolean {
  if (!config) return false;
  return (config.isCname === undefined ? config.IsCname : config.isCname) === true;
}

const NETWORK_SUFFIXES: ReadonlyArray<{ suffix: string; network: TelemetryNetwork }> = [
  { suffix: '-intranet', network: 'intranet' },
  { suffix: '-internal', network: 'intranet' },
  { suffix: '-vpc', network: 'intranet' },
  { suffix: '-share', network: 'public' },
];

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Blank env counts as unset so it cannot hide the endpoint written by the installer. */
function envEndpoint(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const normalized = process.platform === 'win32' ? raw.trim() : raw;
  return blankToUndefined(normalized);
}

function hostnameOf(raw: string | undefined): string | undefined {
  const withScheme = withDefaultHttps(raw);
  if (!/^https?:\/\//.test(withScheme)) return undefined;
  try {
    return new URL(withScheme).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

export function requiresExplicitOssEndpoint(sources: TelemetrySources): boolean {
  const endpoint = sources.slsEndpoint ?? sources.cmsEndpoint;
  const isCname = sources.slsEndpoint ? sources.slsIsCname : sources.cmsIsCname;
  return isCname === true || hostnameOf(endpoint)?.endsWith('.privatelink.aliyuncs.com') === true;
}

/**
 * Pull region + network plane out of an official SLS host.
 * The region is the last label before `.log.aliyuncs.com`, so a project-qualified
 * CMS host (`{project}.{region}-intranet.log.aliyuncs.com`) still resolves.
 */
export function parseSlsRegionEndpoint(raw: string | undefined): SlsRegionEndpoint | undefined {
  const host = hostnameOf(raw);
  if (!host?.endsWith(SLS_HOST_SUFFIX)) return undefined;
  const rest = host.slice(0, -SLS_HOST_SUFFIX.length);
  const labels = rest.split('.').filter(Boolean);
  const regionLabel = labels[labels.length - 1];
  if (!regionLabel) return undefined;

  let region = regionLabel;
  let network: TelemetryNetwork = 'public';
  for (const { suffix, network: suffixNetwork } of NETWORK_SUFFIXES) {
    if (!regionLabel.endsWith(suffix)) continue;
    const stripped = regionLabel.slice(0, -suffix.length);
    if (!normalizeSlsRegion(stripped)) continue;
    region = stripped;
    network = suffixNetwork;
    break;
  }
  if (!normalizeSlsRegion(region)) return undefined;
  return { region, network, hostLabel: regionLabel };
}

function destinationFor(
  parsed: SlsRegionEndpoint,
  configuredEndpoint: string,
  source: TelemetrySource,
  ignoredCms?: SlsRegionEndpoint,
): TelemetryDestination {
  const endpoint = new URL(withDefaultHttps(configuredEndpoint));
  // Use the regional host as configured, including any network suffix, scheme and port.
  endpoint.hostname = parsed.hostLabel + SLS_HOST_SUFFIX;
  return {
    endpoint: endpoint.origin,
    region: parsed.region,
    network: parsed.network,
    source,
    ...(ignoredCms ? { ignoredCms } : {}),
  };
}

function defaultDestination(): TelemetryDestination {
  return {
    endpoint: SHANGHAI_ENDPOINT,
    region: SHANGHAI_REGION,
    network: 'public',
    source: 'default',
  };
}

function cnameDestination(raw: string, regionValue: string | undefined, source: 'sls' | 'cms'): TelemetryDestination | undefined {
  const region = normalizeSlsRegion(regionValue);
  if (!region) return undefined;
  let endpoint = withDefaultHttps(raw);
  if (!/^https?:\/\//.test(endpoint)) return undefined;
  if (source === 'cms') {
    // CMS endpoints include a Trace API path. Self-monitoring uses the same
    // origin's SLS WebTracking routes, never the Trace path or its query string.
    try {
      endpoint = new URL(endpoint).origin;
    } catch {
      return undefined;
    }
  }
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    region,
    // A gateway's DNS name does not reveal its network plane. In particular,
    // it is not a signal to rewrite OSS downloads to an intranet address.
    network: 'custom',
    source,
    isCname: true,
  };
}

/**
 * Follow the user SLS endpoint when it is an official host. A present but
 * non-official SLS endpoint stays on Shanghai public unless isCname explicitly
 * opts into routing through that gateway. CNAME gateways require an explicit
 * valid region for regional routing.
 */
export function resolveTelemetryDestination(sources: TelemetrySources): TelemetryDestination | undefined {
  const slsRaw = blankToUndefined(sources.slsEndpoint);
  if (slsRaw) {
    if (sources.slsIsCname === true) {
      return cnameDestination(slsRaw, sources.slsRegion, 'sls');
    }
    const sls = parseSlsRegionEndpoint(slsRaw);
    if (!sls) return defaultDestination();
    const cms = sources.cmsIsCname ? undefined : parseSlsRegionEndpoint(sources.cmsEndpoint);
    const ignoredCms = cms && (cms.region !== sls.region || cms.network !== sls.network)
      ? cms
      : undefined;
    return destinationFor(sls, slsRaw, 'sls', ignoredCms);
  }

  const cmsRaw = blankToUndefined(sources.cmsEndpoint);
  if (cmsRaw && sources.cmsIsCname === true) {
    return cnameDestination(cmsRaw, sources.cmsRegion, 'cms');
  }
  const cms = parseSlsRegionEndpoint(cmsRaw);
  if (cms && cmsRaw) return destinationFor(cms, cmsRaw, 'cms');
  return defaultDestination();
}

function slsEndpointFromFile(sls: ConfigSlice['sls']): { endpoint?: string; isCname?: boolean; region?: string; fromArray: boolean } {
  if (Array.isArray(sls)) {
    for (const entry of sls) {
      const endpoint = blankToUndefined(typeof entry?.endpoint === 'string' ? entry.endpoint : undefined);
      if (endpoint) return { endpoint, isCname: readCnameFlag(entry), region: normalizeSlsRegion(entry.region), fromArray: true };
    }
    return { fromArray: true };
  }
  if (sls && typeof sls === 'object') {
    return {
      endpoint: blankToUndefined(typeof sls.endpoint === 'string' ? sls.endpoint : undefined),
      isCname: readCnameFlag(sls),
      region: normalizeSlsRegion(sls.region),
      fromArray: false,
    };
  }
  return { fromArray: false };
}

export function telemetrySourcesFrom(env: NodeJS.ProcessEnv, file: ConfigSlice | null): TelemetrySources {
  const fromFile = slsEndpointFromFile(file?.sls);
  // Array form matches config-loader: the file entries are the destination, and
  // LOONGSUITE_SLS_ENDPOINT does not override them.
  const slsEndpoint = fromFile.fromArray
    ? fromFile.endpoint
    : envEndpoint(env, 'LOONGSUITE_SLS_ENDPOINT') ?? fromFile.endpoint;
  const isCnameEnv = envEndpoint(env, 'LOONGSUITE_SLS_IS_CNAME');
  const slsIsCname = fromFile.fromArray
    ? fromFile.isCname
    : isCnameEnv !== undefined ? isCnameEnv.toLowerCase() === 'true' : fromFile.isCname;
  const slsRegion = fromFile.fromArray
    ? fromFile.region
    : normalizeSlsRegion(envEndpoint(env, 'LOONGSUITE_SLS_REGION') ?? fromFile.region);
  const cmsEndpoint = envEndpoint(env, 'LOONGSUITE_PILOT_CMS_ENDPOINT')
    ?? blankToUndefined(typeof file?.cms?.endpoint === 'string' ? file.cms.endpoint : undefined);
  const cmsIsCnameEnv = envEndpoint(env, 'LOONGSUITE_PILOT_CMS_IS_CNAME');
  const cmsIsCname = cmsIsCnameEnv !== undefined
    ? cmsIsCnameEnv.toLowerCase() === 'true'
    : readCnameFlag(file?.cms);
  const cmsRegion = normalizeSlsRegion(envEndpoint(env, 'LOONGSUITE_PILOT_CMS_REGION') ?? file?.cms?.region);
  return {
    ...(slsEndpoint ? { slsEndpoint } : {}),
    ...(slsEndpoint && slsIsCname ? { slsIsCname: true } : {}),
    ...(slsEndpoint && slsRegion ? { slsRegion } : {}),
    ...(cmsEndpoint ? { cmsEndpoint } : {}),
    ...(cmsEndpoint && cmsIsCname ? { cmsIsCname: true } : {}),
    ...(cmsEndpoint && cmsRegion ? { cmsRegion } : {}),
  };
}

function readConfigSlice(configPath: string): ConfigSlice | null {
  try {
    const text = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text) as ConfigSlice;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** User SLS/CMS endpoints from env + config.json. Inner data_config is ignored. */
export function readTelemetrySources(env: NodeJS.ProcessEnv = process.env): TelemetrySources {
  return telemetrySourcesFrom(env, readConfigSlice(configJsonPathFrom(env)));
}
