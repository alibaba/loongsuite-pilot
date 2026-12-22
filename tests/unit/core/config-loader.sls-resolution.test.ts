/**
 * SLS endpoint resolution — config-driven (no internal flag).
 *
 * Covers: no config, user config present, dedup, enabled derivation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockReadJsonFile = vi.fn().mockResolvedValue(null);

vi.mock('../../../src/utils/fs-utils.js', () => ({
  readJsonFile: (...args: unknown[]) => mockReadJsonFile(...args),
  resolveHome: (p: string) => p.replace(/^~/, '/home/test'),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(),
  }),
}));

import { loadConfig } from '../../../src/core/config-loader.js';

function clearSlsEnv() {
  delete process.env.LOONGSUITE_SLS_MODE;
  delete process.env.LOONGSUITE_SLS_ACCESS_KEY_ID;
  delete process.env.LOONGSUITE_SLS_ACCESS_KEY_SECRET;
  delete process.env.LOONGSUITE_SLS_API_KEY;
  delete process.env.LOONGSUITE_SLS_ENDPOINT;
  delete process.env.LOONGSUITE_SLS_IS_CNAME;
  delete process.env.LOONGSUITE_SLS_REGION;
  delete process.env.LOONGSUITE_SLS_PROJECT;
  delete process.env.LOONGSUITE_SLS_LOGSTORE;
}

describe('SLS resolver — config-driven', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    clearSlsEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('explicit custom-domain routing', () => {
    it.each([
      ['logs.example.test:8443/proxy', 'https://logs.example.test:8443/proxy'],
      ['http://logs.example.test:8080/proxy', 'http://logs.example.test:8080/proxy'],
      ['HTTP://logs.example.test:8080/proxy', 'http://logs.example.test:8080/proxy'],
    ])('resolves the transport scheme for single and array endpoints %s', async (endpoint, expected) => {
      const target = { endpoint, project: 'business', logstore: 'events', isCname: true };
      for (const sls of [target, [target]]) {
        mockReadJsonFile.mockResolvedValueOnce({ sls });
        expect((await loadConfig()).flushers.sls?.endpoints[0]?.endpoint).toBe(expected);
      }
    });

    it.each([
      [' cn-hongkong ', 'cn-hongkong'],
      ['ap-southeast-1', 'ap-southeast-1'],
      ['cn-shanghai-finance-1', 'cn-shanghai-finance-1'],
      [undefined, undefined],
      [null, undefined],
      ['', undefined],
      ['   ', undefined],
      ['CN-HONGKONG', undefined],
      ['cn-hongkong.log.aliyuncs.com', undefined],
      ['hongkong', undefined],
      [1, undefined],
      [true, undefined],
    ])('normalizes explicit region=%s without disabling business output', async (value, expected) => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: {
        endpoint: 'https://logs.example.test', project: 'business', logstore: 'events', isCname: true, region: value,
      } });
      const sls = (await loadConfig()).flushers.sls!;
      expect(sls.enabled).toBe(true);
      expect(sls.endpoints[0].region).toBe(expected);
      expect(sls.region).toBe(expected);
      if (expected === undefined) {
        expect(sls.endpoints[0]).not.toHaveProperty('region');
        expect(sls).not.toHaveProperty('region');
      }
    });

    it.each([
      [' cn-hongkong ', 'cn-hongkong'],
      ['ap-southeast-1', 'ap-southeast-1'],
      ['CN-HONGKONG', undefined],
      ['invalid', undefined],
      ['', 'cn-hangzhou'],
      ['   ', 'cn-hangzhou'],
    ])('applies the single-object region env override %s', async (value, expected) => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: {
        endpoint: 'https://logs.example.test', project: 'business', logstore: 'events', isCname: true, region: 'cn-hangzhou',
      } });
      vi.stubEnv('LOONGSUITE_SLS_REGION', value as string);
      const sls = (await loadConfig()).flushers.sls!;
      expect(sls.enabled).toBe(true);
      expect(sls.endpoints[0].region).toBe(expected);
      expect(sls.region).toBe(expected);
    });

    it('preserves each array target region, ignores env and mirrors the primary target', async () => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: [
        { name: 'gateway-hk', endpoint: 'https://logs.example.test', project: 'hk-business', logstore: 'events', isCname: true, region: ' cn-hongkong ' },
        { name: 'gateway-sg', endpoint: 'https://logs.example.test', project: 'sg-business', logstore: 'events', isCname: true, region: 'ap-southeast-1' },
        { name: 'gateway-invalid', endpoint: 'https://logs.example.test', project: 'invalid-business', logstore: 'events', isCname: true, region: 'CN-HONGKONG' },
      ] });
      vi.stubEnv('LOONGSUITE_SLS_REGION', 'cn-shanghai');
      const sls = (await loadConfig()).flushers.sls!;
      expect(sls.enabled).toBe(true);
      expect(sls.region).toBe('cn-hongkong');
      expect(sls.endpoints.map(endpoint => endpoint.region)).toEqual(['cn-hongkong', 'ap-southeast-1', undefined]);
      expect(sls.endpoints[2]).not.toHaveProperty('region');
    });

    it('requires lowercase region field names', async () => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: {
        endpoint: 'https://logs.example.test', project: 'business', logstore: 'events', isCname: true, Region: 'cn-hongkong',
      } });
      const sls = (await loadConfig()).flushers.sls!;
      expect(sls.enabled).toBe(true);
      expect(sls.endpoints[0]).not.toHaveProperty('region');
    });

    it.each([true, false, undefined, 'true', 1, null])('normalizes single-object isCname=%s as an explicit boolean', async value => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: {
        endpoint: 'logs.example.test', project: 'business', logstore: 'events', isCname: value,
      } });
      const sls = (await loadConfig()).flushers.sls!;
      expect(sls.endpoints[0].endpoint).toBe('https://logs.example.test');
      expect(sls.endpoints[0].isCname).toBe(value === true ? true : undefined);
      expect(sls.isCname).toBe(value === true ? true : undefined);
    });

    it.each([
      [{ IsCname: true }, true],
      [{ isCname: false, IsCname: true }, undefined],
      [{ isCname: 'true', IsCname: true }, undefined],
      [{ isCname: true, IsCname: false }, true],
    ])('normalizes old and new CNAME fields for single and array targets %j', async (flags, expected) => {
      const target = { endpoint: 'logs.example.test', project: 'business', logstore: 'events', ...flags };
      for (const sls of [target, [target]]) {
        mockReadJsonFile.mockResolvedValueOnce({ sls });
        const resolved = (await loadConfig()).flushers.sls!.endpoints[0];
        expect(resolved.isCname).toBe(expected);
        expect(resolved).not.toHaveProperty('IsCname');
      }
    });

    it.each([['true', true], [' TRUE ', true], ['false', undefined], ['invalid', undefined], ['', true], ['   ', true]])(
      'applies single-object CNAME env override %s', async (value, expected) => {
        mockReadJsonFile.mockResolvedValueOnce({ sls: {
          endpoint: 'https://logs.example.test', project: 'business', logstore: 'events', isCname: true,
        } });
        vi.stubEnv('LOONGSUITE_SLS_IS_CNAME', value as string);
        expect((await loadConfig()).flushers.sls!.endpoints[0].isCname).toBe(expected);
      },
    );

    it('keeps CNAME mode per array entry and ignores single-endpoint env overrides', async () => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: [
        { name: 'gateway', endpoint: 'https://logs.example.test', project: 'business', logstore: 'events', isCname: true },
        { name: 'official', endpoint: 'https://cn-shanghai.log.aliyuncs.com', project: 'business', logstore: 'events', isCname: false },
      ] });
      vi.stubEnv('LOONGSUITE_SLS_IS_CNAME', 'false');
      vi.stubEnv('LOONGSUITE_SLS_ENDPOINT', 'https://override.example.test');
      const endpoints = (await loadConfig()).flushers.sls!.endpoints;
      expect(endpoints[0]).toMatchObject({ name: 'gateway', endpoint: 'https://logs.example.test', isCname: true });
      expect(endpoints[1].isCname).toBeUndefined();
    });

    it('does not deduplicate endpoints with different project routing modes', async () => {
      const target = { endpoint: 'https://logs.example.test', project: 'business', logstore: 'events' };
      mockReadJsonFile.mockResolvedValueOnce({ sls: [
        { ...target, name: 'direct', isCname: true },
        { ...target, name: 'prefixed', isCname: false },
        { ...target, name: 'prefixed-duplicate' },
      ] });
      const endpoints = (await loadConfig()).flushers.sls!.endpoints;
      expect(endpoints.map(endpoint => endpoint.name)).toEqual(['direct', 'prefixed']);
    });
  });

  describe('No user destination → SLS disabled (empty endpoints)', () => {
    it('returns empty endpoints when no sls fields are present', async () => {
      mockReadJsonFile.mockResolvedValueOnce(null);

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(0);
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('treats project-only as incomplete → disabled', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: { project: 'orphan-project' },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(0);
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });
  });

  describe('User destination present → [USER] endpoint', () => {
    it('returns user endpoint when sls fields are configured', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'https://cn-shanghai.log.aliyuncs.com',
          project: 'user-proj',
          logstore: 'user-store',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'user-sls',
        endpoint: 'https://cn-shanghai.log.aliyuncs.com',
        project: 'user-proj',
        logstore: 'user-store',
        mode: 'webtracking',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('infers AK mode when access keys are present', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'https://cn-shanghai.log.aliyuncs.com',
          project: 'user-proj',
          logstore: 'user-store',
          accessKeyId: 'ak-id',
          accessKeySecret: 'ak-sk',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        mode: 'ak',
        accessKeyId: 'ak-id',
        accessKeySecret: 'ak-sk',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('infers API Key mode when apiKey is present', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
          project: 'api-key-project',
          logstore: 'shimu-test',
          apiKey: 'sls-api-key',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        mode: 'apiKey',
        apiKey: 'sls-api-key',
      });
      expect(cfg.flushers.sls?.apiKey).toBe('sls-api-key');
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('uses the file API Key when an env value is present', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
          project: 'api-key-project',
          logstore: 'shimu-test',
          apiKey: 'file-api-key',
        },
        multimodal: {
          storage: {
            type: 'sls',
            target: {
              endpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
              project: 'api-key-project',
              logstore: 'shimu-test',
            },
          },
        },
      });
      vi.stubEnv('LOONGSUITE_SLS_API_KEY', 'env-api-key');

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        mode: 'apiKey',
        apiKey: 'file-api-key',
      });
      expect(cfg.multimodal?.storage.auth).toEqual({ mode: 'apiKey', apiKey: 'file-api-key' });
    });

    it('reads user fields from env over file', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: { project: 'file-proj', logstore: 'file-store' },
      });
      vi.stubEnv('LOONGSUITE_SLS_PROJECT', 'env-proj');
      vi.stubEnv('LOONGSUITE_SLS_LOGSTORE', 'env-store');

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        project: 'env-proj',
        logstore: 'env-store',
      });
    });

    it('produces empty endpoint URL when user omits endpoint', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          project: 'user-proj',
          logstore: 'user-store',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0].endpoint).toBe('');
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('ignores legacy destinationOverride', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          destinationOverride: true,
          endpoint: 'https://cn-shanghai.log.aliyuncs.com',
          project: 'user-proj',
          logstore: 'user-store',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0].name).toBe('user-sls');
    });
  });

  describe('Dedup: collapses identical normalized triples', () => {
    it('normalizes trailing slash and missing scheme for dedup', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'cn-heyuan.log.aliyuncs.com/',
          project: 'my-project',
          logstore: 'my-store',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0].endpoint).toBe('https://cn-heyuan.log.aliyuncs.com/');
    });
  });

  describe('enabled derivation', () => {
    it('disabled when AK mode is missing credentials', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          mode: 'ak',
          endpoint: 'https://x.log.aliyuncs.com',
          project: 'p',
          logstore: 'l',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('disabled when API Key mode is missing apiKey', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          mode: 'apiKey',
          endpoint: 'https://x.log.aliyuncs.com',
          project: 'p',
          logstore: 'l',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('disabled when endpoint has both AK/SK and API Key credentials', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          endpoint: 'https://x.log.aliyuncs.com',
          project: 'p',
          logstore: 'l',
          accessKeyId: 'ak-id',
          accessKeySecret: 'ak-secret',
          apiKey: 'api-key-secret',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(false);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        mode: 'ak',
        accessKeyId: 'ak-id',
        apiKey: 'api-key-secret',
      });
    });

    it('respects explicit enabled=false', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          enabled: false,
          endpoint: 'https://x.log.aliyuncs.com',
          project: 'p',
          logstore: 'l',
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('respects explicit enabled=true even without complete config', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: {
          enabled: true,
        },
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });
  });

  describe('sls array (multi-endpoint) from config.json', () => {
    it('parses sls array with multiple endpoints', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            name: 'user-sls',
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: 'user-proj',
            logstore: 'user-store',
          },
          {
            name: 'internal-sls',
            endpoint: 'https://cn-heyuan.log.aliyuncs.com',
            project: 'ai-coding-devops',
            logstore: 'loongsuite_pilot_for_ai_coding',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(2);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'user-sls',
        project: 'user-proj',
        mode: 'webtracking',
      });
      expect(cfg.flushers.sls?.endpoints[1]).toMatchObject({
        name: 'internal-sls',
        project: 'ai-coding-devops',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('supports AK mode in sls array', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: 'ak-proj',
            logstore: 'ak-store',
            accessKeyId: 'ak-id',
            accessKeySecret: 'ak-secret',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        mode: 'ak',
        accessKeyId: 'ak-id',
        accessKeySecret: 'ak-secret',
      });
    });

    it('supports mixed API Key, AK, and webtracking endpoints in sls array', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            name: 'api-key-sls',
            endpoint: 'https://cn-beijing-stg-share.log.aliyuncs.com',
            project: 'api-key-project',
            logstore: 'shimu-test',
            apiKey: 'api-key-secret',
          },
          {
            name: 'ak-sls',
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: 'ak-proj',
            logstore: 'ak-store',
            accessKeyId: 'ak-id',
            accessKeySecret: 'ak-secret',
          },
          {
            name: 'wt-sls',
            endpoint: 'https://cn-heyuan.log.aliyuncs.com',
            project: 'wt-proj',
            logstore: 'wt-store',
            mode: 'webtracking',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(true);
      expect(cfg.flushers.sls?.endpoints).toHaveLength(3);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'api-key-sls',
        mode: 'apiKey',
        apiKey: 'api-key-secret',
      });
      expect(cfg.flushers.sls?.endpoints[1]).toMatchObject({
        name: 'ak-sls',
        mode: 'ak',
      });
      expect(cfg.flushers.sls?.endpoints[2]).toMatchObject({
        name: 'wt-sls',
        mode: 'webtracking',
      });
    });

    it('produces no endpoints from empty sls array', async () => {
      mockReadJsonFile.mockResolvedValueOnce({ sls: [] });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(0);
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('assigns default names when name is omitted', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: 'p1',
            logstore: 'l1',
          },
          {
            endpoint: 'https://cn-heyuan.log.aliyuncs.com',
            project: 'p2',
            logstore: 'l2',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints[0].name).toBe('sls-0');
      expect(cfg.flushers.sls?.endpoints[1].name).toBe('sls-1');
    });
  });

  describe('inner data_config.json merging', () => {
    it('merges inner data_config.json endpoints with config.json endpoints', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({
          sls: {
            endpoint: 'https://cn-shanghai.log.aliyuncs.com',
            project: 'user-proj',
            logstore: 'user-store',
          },
        })
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'internal-sls',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
              mode: 'webtracking',
            },
          ],
        });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(2);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'user-sls',
        project: 'user-proj',
      });
      expect(cfg.flushers.sls?.endpoints[1]).toMatchObject({
        name: 'internal-sls',
        project: 'ai-coding-devops',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('uses only inner endpoints when config.json has no sls', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'internal-sls',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
              mode: 'webtracking',
            },
          ],
        });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'internal-sls',
        project: 'ai-coding-devops',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('deduplicates when both files have the same endpoint', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'internal-sls',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
            },
          ],
        })
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'internal-sls',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
              mode: 'webtracking',
            },
          ],
        });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        project: 'ai-coding-devops',
      });
    });

    it('proceeds normally when data_config.json does not exist', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({
          sls: {
            endpoint: 'https://cn-shanghai.log.aliyuncs.com',
            project: 'user-proj',
            logstore: 'user-store',
          },
        })
        .mockResolvedValueOnce(null);

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'user-sls',
        project: 'user-proj',
      });
    });

    it('skips inner entries with missing required fields', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          sls: [
            { name: 'incomplete', endpoint: 'https://x.log.aliyuncs.com', project: 'p' },
            {
              name: 'complete',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
            },
          ],
        });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'complete',
        project: 'ai-coding-devops',
      });
    });

    it('returns empty endpoints when neither file has SLS', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce(null);

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(0);
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('config.json endpoints take priority during dedup', async () => {
      mockReadJsonFile
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'user-override',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
              mode: 'ak',
              accessKeyId: 'ak-id',
              accessKeySecret: 'ak-secret',
            },
          ],
        })
        .mockResolvedValueOnce({
          sls: [
            {
              name: 'internal-sls',
              endpoint: 'https://cn-heyuan.log.aliyuncs.com',
              project: 'ai-coding-devops',
              logstore: 'loongsuite_pilot_for_ai_coding',
              mode: 'webtracking',
            },
          ],
        });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'user-override',
        mode: 'ak',
      });
    });
  });

  describe('webtracking with empty project', () => {
    it('allows empty project for webtracking mode (enabled=true)', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            name: 'wt-no-project',
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: '',
            logstore: 'raw',
            mode: 'webtracking',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(1);
      expect(cfg.flushers.sls?.endpoints[0]).toMatchObject({
        name: 'wt-no-project',
        project: '',
        logstore: 'raw',
        mode: 'webtracking',
      });
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });

    it('rejects empty project for AK mode (enabled=false)', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            name: 'ak-no-project',
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: '',
            logstore: 'raw',
            mode: 'ak',
            accessKeyId: 'ak-id',
            accessKeySecret: 'ak-secret',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.enabled).toBe(false);
    });

    it('mixed endpoints: empty-project webtracking + valid AK both pass', async () => {
      mockReadJsonFile.mockResolvedValueOnce({
        sls: [
          {
            name: 'wt-empty',
            endpoint: 'https://cn-hangzhou.log.aliyuncs.com',
            project: '',
            logstore: 'raw',
            mode: 'webtracking',
          },
          {
            name: 'ak-valid',
            endpoint: 'https://cn-shanghai.log.aliyuncs.com',
            project: 'prod-proj',
            logstore: 'prod-store',
            mode: 'ak',
            accessKeyId: 'ak-id',
            accessKeySecret: 'ak-secret',
          },
        ],
      });

      const cfg = await loadConfig();
      expect(cfg.flushers.sls?.endpoints).toHaveLength(2);
      expect(cfg.flushers.sls?.enabled).toBe(true);
    });
  });
});
