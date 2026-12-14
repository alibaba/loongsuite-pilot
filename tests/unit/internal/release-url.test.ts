import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { fetchReleaseUrl, fetchUpdaterReleaseUrl, regionalizeConfiguredReleaseUrl, regionalizeReleaseUrl, releaseDependenciesBaseUrl } from '../../../src/internal/release-url.js';
import { resolveTelemetryDestination } from '../../../src/internal/telemetry-endpoint.js';
import type { TelemetryDestination } from '../../../src/internal/telemetry-endpoint.js';

const SHANGHAI_PKG = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz';
const SHANGHAI_MANIFEST = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/latest/latest.json';
const SHANGHAI_NODE = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node';
const SHANGHAI_MODULES = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot/deps/node-modules';
const DEV_PKG = 'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot-dev/latest/loongsuite-pilot.tar.gz';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function dest(partial: Pick<TelemetryDestination, 'region' | 'network' | 'source'>): TelemetryDestination {
  return {
    endpoint: 'https://example.invalid',
    ...partial,
  };
}

describe('release dependency directories', () => {
  it.each([
    ['loongsuite-pilot/latest/loongsuite-pilot.tar.gz', 'loongsuite-pilot/deps'],
    ['loongsuite-pilot-dev/latest/loongsuite-pilot.tar.gz', 'loongsuite-pilot-dev/deps'],
    ['loongsuite-pilot-dev/test-alice/latest/loongsuite-pilot.tar.gz', 'loongsuite-pilot-dev/test-alice/deps'],
    ['loongsuite-pilot-dev/rust-test/latest/loongsuite-pilot.tar.gz', 'loongsuite-pilot-dev/rust-test/deps'],
    ['custom/pilot/1.22.1/loongsuite-pilot.tar.gz', 'custom/pilot/deps'],
    ['custom/pilot/v1.22.1-rc.1/loongsuite-pilot.tar.gz', 'custom/pilot/deps'],
    ['custom/pilot/latest.json', 'custom/pilot/deps'],
    ['custom/pilot/loongsuite-pilot.tar.gz', 'custom/pilot/deps'],
  ])('resolves %s without changing HTTP or the bucket prefix', (source, expected) => {
    const base = 'http://oss.example.test:8080/beijing-bucket/';
    expect(releaseDependenciesBaseUrl(base + source + '?versionId=package-only#fragment'))
      .toBe(base + expected);
  });

  it('uses the configured package channel before a different manifest channel', () => {
    expect(releaseDependenciesBaseUrl(DEV_PKG, SHANGHAI_MANIFEST))
      .toBe('https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai.aliyuncs.com/loongsuite-pilot-dev/deps');
  });

  it('uses a root manifest when the package layout is unknown', () => {
    expect(releaseDependenciesBaseUrl('https://cdn.example.test/download.tar.gz', 'http://mirror.example.test/team/latest.json'))
      .toBe('http://mirror.example.test/team/deps');
  });

  it.each([undefined, 'not-a-url', 'file:///tmp/latest/package.tar.gz', 'https://user:password@example.test/latest/package.tar.gz', 'https://cdn.example.test/arbitrary/download.tar.gz'])
    ('retains the legacy fallback when neither source defines a release layout: %s', source => {
      expect(releaseDependenciesBaseUrl(source)).toBeUndefined();
    });
});

describe('product OSS release downloads', () => {
  it('retains the actual mirrored HTTP URL on a real 404 response', async () => {
    const requested: string[] = [];
    const server = createServer((req, res) => {
      requested.push(req.url ?? '');
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>NoSuchKey</Code></Error>');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('server address unavailable');
      const endpoint = `http://127.0.0.1:${address.port}/beijing-bucket`;
      const object = '/loongsuite-pilot-dev/rust-test/deps/node-modules/1.22.1/node-modules-linux-x64.tar.gz';
      const response = await fetchUpdaterReleaseUrl(`https://source.invalid${object}`, 5_000, endpoint);
      expect(response.status).toBe(404);
      expect(response.url).toBe(endpoint + object);
      expect(requested).toEqual(['/beijing-bucket' + object]);
      await response.body?.cancel();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(['http', 'https'])('routes manifest, package and dependencies through the selected %s OSS endpoint', async scheme => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const endpoint = `${scheme}://oss.example.test:8443/product-bucket`;
    const alreadyMirrored = endpoint + new URL(SHANGHAI_PKG).pathname;
    const mirroredWithOtherScheme = alreadyMirrored.replace(scheme, scheme === 'http' ? 'https' : 'http');
    for (const url of [
      SHANGHAI_MANIFEST, SHANGHAI_PKG + '?versionId=v%201', SHANGHAI_NODE, SHANGHAI_MODULES, alreadyMirrored, mirroredWithOtherScheme,
    ]) {
      await expect(fetchUpdaterReleaseUrl(url, 1000, endpoint)).resolves.toMatchObject({ status: 503 });
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      endpoint + new URL(SHANGHAI_MANIFEST).pathname,
      alreadyMirrored + '?versionId=v%201',
      endpoint + new URL(SHANGHAI_NODE).pathname,
      endpoint + new URL(SHANGHAI_MODULES).pathname,
      alreadyMirrored,
      alreadyMirrored,
    ]);
    expect(fetchMock.mock.calls.every(([, options]) => options.redirect === 'error')).toBe(true);
  });
});

describe('regionalizeReleaseUrl', () => {
  it('sends an intranet install to the regional OSS internal bucket and keeps the object path', () => {
    const hk = dest({ region: 'cn-hongkong', network: 'intranet', source: 'sls' });
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, hk)).toBe(
      'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz',
    );
    expect(regionalizeReleaseUrl(SHANGHAI_MANIFEST, hk)).toBe(
      'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot/latest/latest.json',
    );
    expect(regionalizeReleaseUrl(SHANGHAI_NODE, hk)).toBe(
      'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot/deps/node',
    );
    expect(regionalizeReleaseUrl(SHANGHAI_MODULES, hk)).toBe(
      'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot/deps/node-modules',
    );
    expect(regionalizeReleaseUrl(DEV_PKG, hk)).toBe(
      'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot-dev/latest/loongsuite-pilot.tar.gz',
    );
  });

  it('leaves a public endpoint on the original Shanghai URL', () => {
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, dest({
      region: 'cn-hongkong',
      network: 'public',
      source: 'sls',
    }))).toBe(SHANGHAI_PKG);
  });

  it('does not infer OSS intranet access from a custom SLS gateway or its CMS region hint', () => {
    const gateway = resolveTelemetryDestination({
      slsEndpoint: 'https://logs.example.test',
      slsIsCname: true,
      slsRegion: 'cn-hongkong',
      cmsEndpoint: 'https://cn-hongkong-intranet.log.aliyuncs.com',
    });
    expect(gateway?.region).toBe('cn-hongkong');
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, gateway!)).toBe(SHANGHAI_PKG);
  });

  it.each(['', 'cn-hongkong'])('keeps configured release downloads unchanged when CNAME region=%s', region => {
    vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', join(tmpdir(), `pilot-release-missing-${process.pid}.json`));
    vi.stubEnv('LOONGSUITE_SLS_ENDPOINT', 'https://logs.example.test');
    vi.stubEnv('LOONGSUITE_SLS_IS_CNAME', 'true');
    vi.stubEnv('LOONGSUITE_SLS_REGION', region);
    vi.stubEnv('LOONGSUITE_PILOT_CMS_ENDPOINT', 'https://cn-hongkong-intranet.log.aliyuncs.com');
    expect(regionalizeConfiguredReleaseUrl(SHANGHAI_PKG)).toBe(SHANGHAI_PKG);
  });

  it.each(['', 'cn-hongkong'])('does not infer OSS intranet access from CMS-only CNAME region=%s', region => {
    vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', join(tmpdir(), `pilot-release-missing-${process.pid}.json`));
    vi.stubEnv('LOONGSUITE_SLS_ENDPOINT', '');
    vi.stubEnv('LOONGSUITE_PILOT_CMS_ENDPOINT', 'https://cms.example.test/apm/trace/opentelemetry');
    vi.stubEnv('LOONGSUITE_PILOT_CMS_IS_CNAME', 'true');
    vi.stubEnv('LOONGSUITE_PILOT_CMS_REGION', region);
    expect(regionalizeConfiguredReleaseUrl(SHANGHAI_PKG)).toBe(SHANGHAI_PKG);
  });

  it('builds an internal URL for a region that is not in any local list', () => {
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, dest({
      region: 'cn-beijing-stg',
      network: 'intranet',
      source: 'sls',
    }))).toBe(
      'https://aliyun-observability-release-cn-beijing-stg.oss-cn-beijing-stg-internal.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz',
    );
  });

  it('maps a Shanghai intranet endpoint onto oss-cn-shanghai-internal', () => {
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, dest({
      region: 'cn-shanghai',
      network: 'intranet',
      source: 'sls',
    }))).toBe(
      'https://aliyun-observability-release-cn-shanghai.oss-cn-shanghai-internal.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz',
    );
  });

  it('leaves the historical Shanghai public URL unchanged', () => {
    const shanghai = dest({ region: 'cn-shanghai', network: 'public', source: 'sls' });
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, shanghai)).toBe(SHANGHAI_PKG);
    expect(regionalizeReleaseUrl(SHANGHAI_NODE, shanghai)).toBe(SHANGHAI_NODE);
  });

  it('leaves unofficial and unconfigured downloads on their original URL', () => {
    const hk = dest({ region: 'cn-hongkong', network: 'intranet', source: 'sls' });
    expect(regionalizeReleaseUrl('https://example.com/pkg.tar.gz', hk)).toBe('https://example.com/pkg.tar.gz');
    expect(regionalizeReleaseUrl(SHANGHAI_PKG, dest({
      region: 'cn-shanghai',
      network: 'public',
      source: 'default',
    }))).toBe(SHANGHAI_PKG);
  });
});

const HK_PKG = 'https://aliyun-observability-release-cn-hongkong.oss-cn-hongkong-internal.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz';

describe('fetchReleaseUrl', () => {
  it('uses the regional response when it succeeds', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const resp = await fetchReleaseUrl(SHANGHAI_PKG, 1_000, HK_PKG, fetchImpl);
    expect(resp.status).toBe(200);
    expect(calls).toEqual([HK_PKG]);
  });

  it('falls back to Shanghai when a new region host does not exist', async () => {
    const unknown = 'https://aliyun-observability-release-cn-beijing-stg.oss-cn-beijing-stg-internal.aliyuncs.com/loongsuite-pilot/latest/loongsuite-pilot.tar.gz';
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      return new Response(url === unknown ? 'missing' : 'ok', { status: url === unknown ? 404 : 200 });
    }) as typeof fetch;

    const resp = await fetchReleaseUrl(SHANGHAI_PKG, 1_000, unknown, fetchImpl);
    expect(resp.status).toBe(200);
    expect(calls).toEqual([unknown, SHANGHAI_PKG]);
  });

  it('retries the original URL after a regional HTTP failure', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      return new Response(url === HK_PKG ? 'missing' : 'ok', { status: url === HK_PKG ? 404 : 200 });
    }) as typeof fetch;

    const resp = await fetchReleaseUrl(SHANGHAI_PKG, 1_000, HK_PKG, fetchImpl);
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe('ok');
    expect(calls).toEqual([HK_PKG, SHANGHAI_PKG]);
  });

  it('retries the original URL after a regional network error', async () => {
    let attempt = 0;
    const fetchImpl = (async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('ENOTFOUND');
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const resp = await fetchReleaseUrl(SHANGHAI_PKG, 1_000, HK_PKG, fetchImpl);
    expect(resp.status).toBe(200);
    expect(attempt).toBe(2);
  });

  it('fetches once when the regional URL is the original URL', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    await fetchReleaseUrl(SHANGHAI_PKG, 1_000, SHANGHAI_PKG, fetchImpl);
    expect(calls).toEqual([SHANGHAI_PKG]);
  });
});
