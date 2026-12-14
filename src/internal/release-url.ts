import { createLogger } from '../utils/logger.js';
import { withDefaultHttps } from '../utils/http-endpoint.js';
import {
  readTelemetrySources,
  resolveTelemetryDestination,
  type TelemetryDestination,
} from './telemetry-endpoint.js';

const logger = createLogger('ReleaseUrl');

/**
 * Virtual-hosted release bucket:
 * `aliyun-observability-release-{region}.oss-{region}.aliyuncs.com`.
 */
const RELEASE_HOST = /^aliyun-observability-release-[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/;

const logged = new Set<string>();

export function normalizeReleaseOssEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = withDefaultHttps(value);
  if (!/^https?:\/\/[^/\\]/.test(url)) return undefined;
  try {
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return undefined;
    return endpoint.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/** Resolve deps next to a release's latest/, version directory or root manifest. */
export function releaseDependenciesBaseUrl(packageUrl?: string, manifestUrl?: string): string | undefined {
  for (const configured of [packageUrl, manifestUrl]) {
    if (!configured) continue;
    try {
      const url = new URL(configured);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
      const parts = url.pathname.split('/');
      const file = parts.pop();
      const parent = parts[parts.length - 1];
      if (parent === 'latest' || /^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(parent)) {
        parts.pop();
      } else if (file !== 'latest.json' && file !== 'loongsuite-pilot.tar.gz') {
        // Arbitrary CDN/package layouts have no defined sibling deps directory.
        continue;
      }
      url.pathname = parts.join('/') + '/deps';
      url.search = '';
      url.hash = '';
      return url.href;
    } catch {
      // Try the manifest, then let the caller retain the legacy dependency base.
    }
  }
  return undefined;
}

/** A path-style endpoint may include the bucket as a base path. */
export function resolveOssReleaseUrl(url: string, ossEndpoint: string): string {
  const source = new URL(url);
  const target = new URL(ossEndpoint);
  const prefix = target.pathname.replace(/\/+$/, '');
  const alreadyUnderPrefix = source.host === target.host
    && (source.pathname === prefix || source.pathname.startsWith(prefix + '/'));
  target.pathname = alreadyUnderPrefix ? source.pathname : prefix + source.pathname;
  target.search = source.search;
  return target.href;
}

/** Log the mirror request path without any signed query parameters. */
export function updaterReleaseUrlForLog(url?: string, ossEndpoint?: string): string | undefined {
  if (!url || !ossEndpoint) return url;
  try {
    const requested = new URL(resolveOssReleaseUrl(url, ossEndpoint));
    requested.search = '';
    return requested.href;
  } catch {
    // A malformed source is handled by the download, not by startup logging.
    return undefined;
  }
}

export function fetchOssReleaseUrl(url: string, ossEndpoint: string, signal: AbortSignal): Promise<Response> {
  return fetch(resolveOssReleaseUrl(url, ossEndpoint), { signal, redirect: 'error' });
}

export function fetchUpdaterReleaseUrl(url: string, timeoutMs: number, ossEndpoint?: string): Promise<Response> {
  if (ossEndpoint) return fetchOssReleaseUrl(url, ossEndpoint, AbortSignal.timeout(timeoutMs));
  return fetchReleaseUrl(url, timeoutMs, regionalizeConfiguredReleaseUrl(url));
}

/**
 * Intranet installs download from `oss-{region}-internal`. There is no region
 * allowlist: a newly opened region is reached by the same host pattern, and
 * `fetchReleaseUrl` retries the original URL when that host does not exist.
 * Public endpoints keep the original URL. The object path stays put.
 */
export function regionalizeReleaseUrl(
  url: string,
  dest: Pick<TelemetryDestination, 'region' | 'network' | 'source'>,
): string {
  if (dest.source === 'default' || dest.network !== 'intranet') return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!RELEASE_HOST.test(host)) return url;

  const nextHost = `aliyun-observability-release-${dest.region}.oss-${dest.region}-internal.aliyuncs.com`;
  if (nextHost === host) return url;
  parsed.hostname = nextHost;
  return parsed.toString();
}

/** Resolve region from config.json, then rewrite. Logs each changed URL once. */
export function regionalizeConfiguredReleaseUrl(url: string): string {
  const dest = resolveTelemetryDestination(readTelemetrySources());
  const resolved = dest ? regionalizeReleaseUrl(url, dest) : url;
  const key = `${url}\n${resolved}`;
  if (resolved !== url && !logged.has(key)) {
    logged.add(key);
    logger.info('release download follows user region', { from: url, to: resolved });
  }
  return resolved;
}

/**
 * Try the regional intranet URL first. A non-2xx response or a network error
 * falls back to the original URL, with its own timeout. Each attempt gets a
 * fresh AbortSignal so a timed-out regional request does not cancel the fallback.
 */
export async function fetchReleaseUrl(
  url: string,
  timeoutMs: number,
  regionalUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  if (regionalUrl !== url) {
    try {
      const regional = await fetchImpl(regionalUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (regional.ok) return regional;
      logger.warn('regional release fetch failed, retrying original url', {
        url: regionalUrl,
        status: regional.status,
        fallback: url,
      });
      await regional.body?.cancel?.().catch(() => {});
    } catch (err) {
      logger.warn('regional release fetch failed, retrying original url', {
        url: regionalUrl,
        error: String(err),
        fallback: url,
      });
    }
  }
  return fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
}
