import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockReadJsonFile = vi.fn().mockResolvedValue(null);
const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));

vi.mock('../../../src/utils/fs-utils.js', () => ({
  readJsonFile: (...args: unknown[]) => mockReadJsonFile(...args),
  resolveHome: (value: string) => value.replace(/^~/, '/home/test'),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: mockWarn, error: vi.fn() }),
}));

import { buildOtlpTraceConfig, loadConfig } from '../../../src/core/config-loader.js';

const project = 'proj-xtrace-pilot-cn-hangzhou';
const ep = 'ep-cmstest.log.cn-hangzhou.privatelink.aliyuncs.com/apm/trace/opentelemetry';
const cmsBase = {
  licenseKey: 'test-license',
  endpoint: 'https://trace.example.test:8443/apm/trace/opentelemetry?source=test',
  workspace: 'test-workspace',
};
const headers = {
  'x-arms-license-key': cmsBase.licenseKey,
  'x-arms-project': project,
  'x-cms-workspace': cmsBase.workspace,
};

async function loadCms(overrides: Record<string, unknown> = {}) {
  mockReadJsonFile
    .mockResolvedValueOnce({ collectTrace: true, cms: { ...cmsBase, ...overrides } })
    .mockResolvedValueOnce(null);
  return loadConfig();
}

describe('CMS Trace project routing', () => {
  beforeEach(() => {
    mockReadJsonFile.mockReset().mockResolvedValue(null);
    mockWarn.mockClear();
    for (const key of [
      'LOONGSUITE_PILOT_COLLECT_TRACE',
      'LOONGSUITE_PILOT_CMS_LICENSE_KEY', 'LOONGSUITE_PILOT_CMS_ENDPOINT', 'LOONGSUITE_PILOT_CMS_WORKSPACE',
      'LOONGSUITE_PILOT_CMS_IS_CNAME', 'LOONGSUITE_PILOT_CMS_PROJECT',
      'LOONGSUITE_PILOT_OTLP_ENDPOINT', 'LOONGSUITE_PILOT_OTLP_HEADERS', 'LOONGSUITE_PILOT_OTLP_PROTOCOL',
    ]) {
      // Vitest 1.x stringifies undefined; record the old value before removing it.
      vi.stubEnv(key, '');
      delete process.env[key];
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([cmsBase.endpoint, 'http://' + ep, 'https://' + ep])(
    'uses the configured URL and sends the explicit project in the header: %s',
    async endpoint => {
      const config = await loadCms({ endpoint, project, isCname: true, region: 'cn-hangzhou' });
      expect(buildOtlpTraceConfig(config)?.endpoints).toEqual([{ name: 'user-cms', endpoint, headers, protocol: 'http/protobuf' }]);
    },
  );

  it('supports an environment override without modifying the URL or other headers', async () => {
    vi.stubEnv('LOONGSUITE_PILOT_CMS_PROJECT', project);
    vi.stubEnv('LOONGSUITE_PILOT_OTLP_PROTOCOL', 'grpc');
    const config = await loadCms({ project: 'other-project' });
    expect(config.cms.project).toBe(project);
    expect(buildOtlpTraceConfig(config)?.endpoints[0]).toEqual({
      name: 'user-cms', endpoint: cmsBase.endpoint, headers, protocol: 'http/protobuf',
    });
  });

  it.each(['', 'ep host', 'Project-with-uppercase', 'bad/project', 42, null])(
    'does not fall back to an invented project when the explicit project is invalid (%s)',
    async invalid => {
      expect(buildOtlpTraceConfig(await loadCms({ project: invalid }))).toBeUndefined();
    },
  );

  it.each([
    ['http://' + ep, true],
    ['https://' + ep, true],
    [ep, true],
    [ep, undefined],
  ])('rejects a default EP without a Trace project: %s (CNAME=%s)', async (endpoint, isCname) => {
    const config = await loadCms({ endpoint, isCname });
    expect(buildOtlpTraceConfig(config)).toBeUndefined();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('requires cms.project'));
    vi.stubEnv('LOONGSUITE_PILOT_OTLP_ENDPOINT', 'https://other.example.test/v1/traces');
    expect(buildOtlpTraceConfig(config)?.endpoints.map(item => item.name)).toEqual(['user-otlp']);
  });

  it('keeps the existing project-qualified endpoint working without the new flag', async () => {
    const endpoint = `https://${project}.cn-hangzhou.log.aliyuncs.com/apm/trace/opentelemetry`;
    const config = await loadCms({ endpoint });
    expect(config.cms).not.toHaveProperty('project');
    expect(buildOtlpTraceConfig(config)?.endpoints).toEqual([{ name: 'user-cms', endpoint, headers, protocol: 'http/protobuf' }]);
  });
});
