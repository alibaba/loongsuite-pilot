import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseSlsRegionEndpoint,
  readTelemetrySources,
  resolveTelemetryDestination,
} from '../../../src/internal/telemetry-endpoint.js';

const HONGKONG_INTRANET = 'cn-hongkong-intranet.log.aliyuncs.com';
const CMS_HONGKONG_INTRANET = 'https://trace-project.cn-hongkong-intranet.log.aliyuncs.com/apm/trace/opentelemetry';

describe('parseSlsRegionEndpoint', () => {
  it('parses a scheme-less intranet endpoint from the install command', () => {
    expect(parseSlsRegionEndpoint(HONGKONG_INTRANET)).toEqual({
      region: 'cn-hongkong',
      network: 'intranet',
      hostLabel: 'cn-hongkong-intranet',
    });
  });

  it('parses a public regional host', () => {
    expect(parseSlsRegionEndpoint('https://cn-shanghai.log.aliyuncs.com')).toEqual({
      region: 'cn-shanghai',
      network: 'public',
      hostLabel: 'cn-shanghai',
    });
  });

  it('strips -intranet from finance-cloud region ids', () => {
    expect(parseSlsRegionEndpoint('cn-shanghai-finance-1-intranet.log.aliyuncs.com')).toEqual({
      region: 'cn-shanghai-finance-1',
      network: 'intranet',
      hostLabel: 'cn-shanghai-finance-1-intranet',
    });
  });

  it('takes the last label of a project-qualified CMS host', () => {
    expect(parseSlsRegionEndpoint(CMS_HONGKONG_INTRANET)).toEqual({
      region: 'cn-hongkong',
      network: 'intranet',
      hostLabel: 'cn-hongkong-intranet',
    });
  });

  it('treats -internal as the intranet plane and -share as public', () => {
    expect(parseSlsRegionEndpoint('us-west-1-internal.log.aliyuncs.com')).toEqual({
      region: 'us-west-1',
      network: 'intranet',
      hostLabel: 'us-west-1-internal',
    });
    expect(parseSlsRegionEndpoint('ap-southeast-1-share.log.aliyuncs.com')).toEqual({
      region: 'ap-southeast-1',
      network: 'public',
      hostLabel: 'ap-southeast-1-share',
    });
  });

  it('rejects hosts that are not official SLS endpoints', () => {
    expect(parseSlsRegionEndpoint('https://example.com')).toBeUndefined();
    expect(parseSlsRegionEndpoint('log-global.aliyuncs.com')).toBeUndefined();
    expect(parseSlsRegionEndpoint('')).toBeUndefined();
    expect(parseSlsRegionEndpoint(undefined)).toBeUndefined();
  });
});

describe('resolveTelemetryDestination', () => {
  it('resolves the intranet host and region from the configured SLS endpoint', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: HONGKONG_INTRANET,
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    })).toEqual({
      endpoint: 'https://cn-hongkong-intranet.log.aliyuncs.com',
      region: 'cn-hongkong',
      network: 'intranet',
      source: 'sls',
    });
  });

  it('dials the configured -internal and -share hosts unchanged', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'cn-hangzhou-internal.log.aliyuncs.com',
    })).toMatchObject({
      endpoint: 'https://cn-hangzhou-internal.log.aliyuncs.com',
      region: 'cn-hangzhou',
      network: 'intranet',
      source: 'sls',
    });
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
    })).toMatchObject({
      endpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
      region: 'cn-beijing-stg',
      network: 'public',
      source: 'sls',
    });
  });

  it('uses the VPC host with the actual SLS region', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://cn-beijing-vpc.log.aliyuncs.com',
    })).toMatchObject({
      endpoint: 'https://cn-beijing-vpc.log.aliyuncs.com',
      region: 'cn-beijing',
      network: 'intranet',
    });
  });

  it('uses the Shanghai public endpoint when configured', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://cn-shanghai.log.aliyuncs.com',
    })).toMatchObject({
      endpoint: 'https://cn-shanghai.log.aliyuncs.com',
      region: 'cn-shanghai',
      network: 'public',
      source: 'sls',
    });
  });

  it('uses CMS only when no SLS endpoint is configured', () => {
    expect(resolveTelemetryDestination({ cmsEndpoint: CMS_HONGKONG_INTRANET })).toMatchObject({
      endpoint: 'https://cn-hongkong-intranet.log.aliyuncs.com',
      source: 'cms',
      network: 'intranet',
    });
  });

  it('uses the CMS gateway origin and explicit region when no SLS endpoint is configured', () => {
    expect(resolveTelemetryDestination({
      cmsEndpoint: 'https://cms.example.test:8443/apm/trace/opentelemetry?token=trace-only#trace',
      cmsIsCname: true,
      cmsRegion: ' cn-hongkong ',
    })).toEqual({
      endpoint: 'https://cms.example.test:8443',
      region: 'cn-hongkong',
      network: 'custom',
      source: 'cms',
      isCname: true,
    });
  });

  it('supports a scheme-less CMS gateway with its Trace path removed', () => {
    expect(resolveTelemetryDestination({
      cmsEndpoint: 'cms.example.test:8443/apm/trace/opentelemetry',
      cmsIsCname: true,
      cmsRegion: 'cn-beijing',
    })).toMatchObject({ endpoint: 'https://cms.example.test:8443', region: 'cn-beijing' });
  });

  it.each([undefined, '', 'bad_region', 'CN-HONGKONG'])('skips CNAME CMS self-monitoring when region=%s without borrowing SLS region', region => {
    expect(resolveTelemetryDestination({
      cmsEndpoint: 'https://cms.example.test/apm/trace/opentelemetry',
      cmsIsCname: true,
      cmsRegion: region,
      slsRegion: 'cn-hongkong',
    })).toBeUndefined();
  });

  it.each(['not a valid URL', 'ftp://cms.example.test/trace'])('skips an invalid CMS gateway endpoint %s', endpoint => {
    expect(resolveTelemetryDestination({ cmsEndpoint: endpoint, cmsIsCname: true, cmsRegion: 'cn-hongkong' })).toBeUndefined();
  });

  it('retains SLS priority over custom CMS metadata', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: HONGKONG_INTRANET,
      cmsEndpoint: 'https://cms.example.test/apm/trace/opentelemetry',
      cmsIsCname: true,
      cmsRegion: 'cn-beijing',
    })).toMatchObject({ endpoint: `https://${HONGKONG_INTRANET}`, region: 'cn-hongkong', source: 'sls' });
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://sls.example.test',
      slsIsCname: true,
      cmsEndpoint: 'https://cms.example.test/apm/trace/opentelemetry',
      cmsIsCname: true,
      cmsRegion: 'cn-beijing',
    })).toBeUndefined();
  });

  it('follows SLS when CMS is in another region', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: HONGKONG_INTRANET,
      cmsEndpoint: 'https://cn-hangzhou.log.aliyuncs.com',
    })).toMatchObject({
      region: 'cn-hongkong',
      network: 'intranet',
      source: 'sls',
      ignoredCms: { region: 'cn-hangzhou', network: 'public' },
    });
  });

  it('stays on Shanghai public when the SLS host is not official, even if CMS is', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://sls.example.internal',
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    })).toMatchObject({
      endpoint: 'https://cn-shanghai.log.aliyuncs.com',
      source: 'default',
    });
  });

  it('stays on Shanghai public when nothing is configured', () => {
    expect(resolveTelemetryDestination({})).toMatchObject({
      endpoint: 'https://cn-shanghai.log.aliyuncs.com',
      source: 'default',
    });
  });

  it('uses a CNAME gateway directly with the explicitly configured region', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'logs.example.test:8443/proxy/',
      slsIsCname: true,
      slsRegion: ' cn-hongkong ',
    })).toEqual({
      endpoint: 'https://logs.example.test:8443/proxy',
      region: 'cn-hongkong',
      network: 'custom',
      source: 'sls',
      isCname: true,
    });
  });

  it('uses the explicit CNAME region even when CMS is in another region', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://logs.example.test',
      slsIsCname: true,
      slsRegion: 'cn-beijing',
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    })).toMatchObject({
      endpoint: 'https://logs.example.test',
      region: 'cn-beijing',
      network: 'custom',
      isCname: true,
    });
  });

  it('honors explicit CNAME routing even for a host that matches an official pattern', () => {
    expect(resolveTelemetryDestination({
      slsEndpoint: HONGKONG_INTRANET,
      slsIsCname: true,
      slsRegion: 'cn-hongkong',
    })).toMatchObject({
      endpoint: `https://${HONGKONG_INTRANET}`,
      isCname: true,
    });
  });

  it.each([undefined, '', '   ', 'not_a_region', 'CN-HONGKONG', 'cn-hongkong/logs'])('disables CNAME telemetry when region=%s instead of guessing from CMS or using Shanghai', region => {
    expect(resolveTelemetryDestination({
      slsEndpoint: 'https://logs.example.test',
      slsIsCname: true,
      slsRegion: region,
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    })).toBeUndefined();
  });
});

describe('readTelemetrySources', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(body: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-telemetry-'));
    dirs.push(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, `\uFEFF${JSON.stringify(body)}`);
    return configPath;
  }

  it('lets LOONGSUITE_SLS_ENDPOINT override a single sls object and still reads CMS', () => {
    const configPath = writeConfig({
      sls: { endpoint: 'cn-hangzhou.log.aliyuncs.com', project: 'p', logstore: 'l' },
      cms: { endpoint: CMS_HONGKONG_INTRANET },
    });
    expect(readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_SLS_ENDPOINT: `  ${HONGKONG_INTRANET}  `,
    })).toEqual({
      slsEndpoint: HONGKONG_INTRANET,
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    });
  });

  it('does not let LOONGSUITE_SLS_ENDPOINT override an sls array', () => {
    const configPath = writeConfig({
      sls: [
        { endpoint: 'https://cn-beijing.log.aliyuncs.com', project: 'p', logstore: 'l' },
      ],
    });
    expect(readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_SLS_ENDPOINT: HONGKONG_INTRANET,
    })).toEqual({
      slsEndpoint: 'https://cn-beijing.log.aliyuncs.com',
    });
  });

  it('lets the CMS env override the file', () => {
    const configPath = writeConfig({
      cms: { endpoint: 'https://cn-hangzhou.log.aliyuncs.com' },
    });
    expect(readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_PILOT_CMS_ENDPOINT: CMS_HONGKONG_INTRANET,
    })).toEqual({
      cmsEndpoint: CMS_HONGKONG_INTRANET,
    });
  });

  it('reads isCname only as an explicit boolean from a single SLS object', () => {
    for (const value of [true, false, 'true', 1, null]) {
      const configPath = writeConfig({ sls: { endpoint: 'https://logs.example.test', isCname: value } });
      const sources = readTelemetrySources({ AGENT_DATA_COLLECTION_CONFIG: configPath });
      expect(sources.slsIsCname).toBe(value === true ? true : undefined);
    }
  });

  it('pairs the legacy spelling with the endpoint and gives isCname precedence', () => {
    const endpoint = 'https://logs.example.test';
    const configPath = writeConfig({
      sls: [{ endpoint, IsCname: true, region: 'cn-hongkong' }],
      cms: { endpoint, isCname: false, IsCname: true, region: 'cn-hongkong' },
    });
    const sources = readTelemetrySources({ AGENT_DATA_COLLECTION_CONFIG: configPath });
    expect(sources.slsIsCname).toBe(true);
    expect(sources.cmsIsCname).toBeUndefined();
  });

  it('keeps isCname paired with the first nonblank array endpoint and ignores env overrides', () => {
    const configPath = writeConfig({ sls: [
      { endpoint: '', isCname: false },
      { endpoint: 'https://logs.example.test', isCname: true },
      { endpoint: HONGKONG_INTRANET, isCname: false },
    ] });
    expect(readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_SLS_ENDPOINT: HONGKONG_INTRANET,
      LOONGSUITE_SLS_IS_CNAME: 'false',
    })).toEqual({ slsEndpoint: 'https://logs.example.test', slsIsCname: true });
  });

  it('supports setting and clearing CNAME mode through env for a single endpoint', () => {
    const configPath = writeConfig({ sls: { endpoint: 'https://logs.example.test', isCname: true } });
    for (const value of ['true', 'false', '']) {
      const sources = readTelemetrySources({
        AGENT_DATA_COLLECTION_CONFIG: configPath,
        LOONGSUITE_SLS_IS_CNAME: value,
      });
      expect(sources.slsIsCname).toBe(value === 'false' ? undefined : true);
    }
  });

  it('reads a valid region with the selected endpoint and gives a nonblank env value precedence', () => {
    const configPath = writeConfig({ sls: { endpoint: 'https://logs.example.test', isCname: true, region: 'cn-hongkong' } });
    for (const [value, expected] of [[' cn-beijing ', 'cn-beijing'], ['', 'cn-hongkong'], ['bad_region', undefined]]) {
      expect(readTelemetrySources({
        AGENT_DATA_COLLECTION_CONFIG: configPath,
        LOONGSUITE_SLS_REGION: value,
      }).slsRegion).toBe(expected);
    }
  });

  it('keeps array region paired with the selected endpoint and ignores the region env override', () => {
    const configPath = writeConfig({ sls: [
      { endpoint: '', region: 'cn-shanghai' },
      { endpoint: 'https://logs.example.test', isCname: true, region: 'cn-hongkong' },
      { endpoint: 'https://other.example.test', isCname: true, region: 'cn-beijing' },
    ] });
    expect(readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_SLS_REGION: 'cn-hangzhou',
    })).toEqual({ slsEndpoint: 'https://logs.example.test', slsIsCname: true, slsRegion: 'cn-hongkong' });
  });

  it('does not borrow the region of another array target when the selected CNAME target has none', () => {
    const configPath = writeConfig({ sls: [
      { endpoint: 'https://logs.example.test', isCname: true },
      { endpoint: 'https://other.example.test', isCname: true, region: 'cn-hongkong' },
    ] });
    const sources = readTelemetrySources({
      AGENT_DATA_COLLECTION_CONFIG: configPath,
      LOONGSUITE_SLS_REGION: 'cn-beijing',
    });
    expect(sources.slsRegion).toBeUndefined();
    expect(resolveTelemetryDestination(sources)).toBeUndefined();
  });

  it('reads CMS self-monitoring metadata without requiring Trace license configuration', () => {
    const configPath = writeConfig({ cms: {
      endpoint: 'https://cms.example.test/apm/trace/opentelemetry', isCname: true, region: ' cn-hongkong ',
    } });
    expect(readTelemetrySources({ AGENT_DATA_COLLECTION_CONFIG: configPath })).toEqual({
      cmsEndpoint: 'https://cms.example.test/apm/trace/opentelemetry', cmsIsCname: true, cmsRegion: 'cn-hongkong',
    });
  });

  it.each([true, false, 'true', 1])('treats file CMS isCname=%s as an explicit boolean', value => {
    const configPath = writeConfig({ cms: { endpoint: 'https://cms.example.test/trace', isCname: value, region: 'cn-hongkong' } });
    expect(readTelemetrySources({ AGENT_DATA_COLLECTION_CONFIG: configPath }).cmsIsCname).toBe(value === true ? true : undefined);
  });

  it('applies CMS env flag and region overrides independently, with blanks treated as unset', () => {
    const configPath = writeConfig({ cms: { endpoint: 'https://cms.example.test/trace', isCname: true, region: 'cn-hongkong' } });
    const cases = [
      { flag: 'false', region: 'cn-beijing', expectedFlag: undefined, expectedRegion: 'cn-beijing' },
      { flag: ' TRUE ', region: ' cn-beijing ', expectedFlag: true, expectedRegion: 'cn-beijing' },
      { flag: ' ', region: ' ', expectedFlag: true, expectedRegion: 'cn-hongkong' },
      { flag: 'true', region: 'bad_region', expectedFlag: true, expectedRegion: undefined },
    ];
    for (const entry of cases) {
      const sources = readTelemetrySources({
        AGENT_DATA_COLLECTION_CONFIG: configPath,
        LOONGSUITE_PILOT_CMS_IS_CNAME: entry.flag,
        LOONGSUITE_PILOT_CMS_REGION: entry.region,
      });
      expect(sources.cmsIsCname).toBe(entry.expectedFlag);
      expect(sources.cmsRegion).toBe(entry.expectedRegion);
    }
  });

  it('uses CMS metadata when the SLS array has no nonblank endpoint', () => {
    const configPath = writeConfig({
      sls: [{ endpoint: ' ' }],
      cms: { endpoint: 'https://cms.example.test/trace', isCname: true, region: 'cn-hongkong' },
    });
    const sources = readTelemetrySources({ AGENT_DATA_COLLECTION_CONFIG: configPath });
    expect(resolveTelemetryDestination(sources)).toMatchObject({ source: 'cms', region: 'cn-hongkong', isCname: true });
  });
});
