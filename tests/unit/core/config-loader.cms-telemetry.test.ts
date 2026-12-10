import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockReadJsonFile = vi.fn().mockResolvedValue(null);

vi.mock('../../../src/utils/fs-utils.js', () => ({
  readJsonFile: (...args: unknown[]) => mockReadJsonFile(...args),
  resolveHome: (value: string) => value.replace(/^~/, '/home/test'),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { buildOtlpTraceConfig, loadConfig } from '../../../src/core/config-loader.js';

const cmsBase = {
  licenseKey: 'test-license',
  endpoint: 'https://trace.example.test:8443/apm/trace/opentelemetry?source=test',
  workspace: 'test-workspace',
};

async function loadCms(metadata: Record<string, unknown> = {}) {
  mockReadJsonFile
    .mockResolvedValueOnce({ collectTrace: true, cms: { ...cmsBase, ...metadata } })
    .mockResolvedValueOnce(null);
  return loadConfig();
}

describe('CMS self-monitoring metadata', () => {
  beforeEach(() => {
    mockReadJsonFile.mockReset().mockResolvedValue(null);
    for (const key of [
      'LOONGSUITE_PILOT_CMS_ENDPOINT',
      'LOONGSUITE_PILOT_CMS_WORKSPACE',
      'LOONGSUITE_PILOT_CMS_IS_CNAME',
      'LOONGSUITE_PILOT_CMS_REGION',
      'LOONGSUITE_PILOT_OTLP_ENDPOINT',
      'LOONGSUITE_PILOT_OTLP_HEADERS',
      'LOONGSUITE_PILOT_CMS_LICENSE_KEY',
    ]) {
      // Vitest 1.x stringifies undefined; record the old value before removing it.
      vi.stubEnv(key, '');
      delete process.env[key];
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([true, false, undefined, null, 'true', 1])('normalizes isCname=%s as a strict file boolean', async value => {
    const config = await loadCms({ isCname: value, region: ' cn-hongkong ' });
    expect(config.cms.isCname).toBe(value === true ? true : undefined);
    expect(config.cms.region).toBe('cn-hongkong');
    expect(config.cms.enabled).toBe(true);
  });

  it('normalizes the legacy CMS spelling and honors an explicit isCname override', async () => {
    expect((await loadCms({ IsCname: true })).cms).toHaveProperty('isCname', true);
    expect((await loadCms({ isCname: false, IsCname: true })).cms).not.toHaveProperty('isCname');
  });

  it.each([
    ['trace.example.test:8443/v1/traces', 'https://trace.example.test:8443/v1/traces'],
    ['http://trace.example.test:8080/v1/traces', 'http://trace.example.test:8080/v1/traces'],
  ])('resolves the CMS Trace transport scheme for %s', async (endpoint, expected) => {
    const config = await loadCms({ endpoint, isCname: true, region: 'cn-beijing' });
    expect(buildOtlpTraceConfig(config)?.endpoints).toContainEqual(expect.objectContaining({
      name: 'user-cms', endpoint: expected, headers: expect.objectContaining({ 'x-arms-project': 'trace' }),
    }));
  });

  it.each(['CN-HONGKONG', 'invalid', '', '   ', undefined, null, 1])('omits invalid region=%s without disabling Trace', async region => {
    const config = await loadCms({ isCname: true, region });
    expect(config.cms).not.toHaveProperty('region');
    expect(config.cms.enabled).toBe(true);
    expect(buildOtlpTraceConfig(config)?.endpoints).toContainEqual(expect.objectContaining({
      name: 'user-cms', endpoint: cmsBase.endpoint,
    }));
  });

  it.each([
    ['true', true], [' TRUE ', true], ['false', undefined], ['invalid', undefined], ['', true], ['   ', true],
  ])('applies CMS isCname env override %s', async (value, expected) => {
    vi.stubEnv('LOONGSUITE_PILOT_CMS_IS_CNAME', value as string);
    const config = await loadCms({ isCname: true });
    expect(config.cms.isCname).toBe(expected);
  });

  it.each([
    [' cn-hongkong ', 'cn-hongkong'], ['ap-southeast-1', 'ap-southeast-1'],
    ['CN-HONGKONG', undefined], ['invalid', undefined], ['', 'cn-shanghai'], ['   ', 'cn-shanghai'],
  ])('applies CMS region env override %s', async (value, expected) => {
    vi.stubEnv('LOONGSUITE_PILOT_CMS_REGION', value as string);
    const config = await loadCms({ isCname: true, region: 'cn-shanghai' });
    expect(config.cms.region).toBe(expected);
  });

  it('does not change any resolved CMS Trace endpoint, headers, or other OTLP configuration', async () => {
    const base = await loadCms();
    const metadata = await loadCms({ isCname: true, region: 'cn-hongkong' });
    expect(buildOtlpTraceConfig(metadata)).toEqual(buildOtlpTraceConfig(base));
    expect(metadata.cms.endpoint).toBe(cmsBase.endpoint);
    expect(metadata.cms.licenseKey).toBe(cmsBase.licenseKey);
    expect(metadata.cms.workspace).toBe(cmsBase.workspace);
    expect(metadata.cms).not.toHaveProperty('project');
  });

  it('does not change resolved Trace configuration with invalid metadata env overrides', async () => {
    const base = await loadCms();
    vi.stubEnv('LOONGSUITE_PILOT_CMS_IS_CNAME', 'invalid');
    vi.stubEnv('LOONGSUITE_PILOT_CMS_REGION', 'INVALID-REGION');
    const invalid = await loadCms({ isCname: true, region: 'cn-hongkong' });
    expect(invalid.cms).not.toHaveProperty('isCname');
    expect(invalid.cms).not.toHaveProperty('region');
    expect(buildOtlpTraceConfig(invalid)).toEqual(buildOtlpTraceConfig(base));
  });
});
