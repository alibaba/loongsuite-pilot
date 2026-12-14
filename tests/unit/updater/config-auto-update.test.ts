import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/utils/fs-utils.js', () => ({
  readJsonFile: vi.fn().mockResolvedValue(null),
  resolveHome: (p: string) => p.replace(/^~/, '/home/test'),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(),
  }),
}));

import { buildAutoUpdateConfig } from '../../../src/core/config-loader.js';

describe('buildAutoUpdateConfig', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('disabled when no packageUrl configured', () => {
    const config = buildAutoUpdateConfig(null);
    expect(config.enabled).toBe(false);
    expect(config.packageUrl).toBeUndefined();
    expect(config.manifestUrl).toBeUndefined();
  });

  it('derives manifest URL from package URL', () => {
    const config = buildAutoUpdateConfig({
      autoUpdate: {
        packageUrl: 'https://example.com/latest/pkg.tar.gz',
      },
    });
    expect(config.manifestUrl).toBe('https://example.com/latest/latest.json');
  });

  it('uses file values over defaults', () => {
    const config = buildAutoUpdateConfig({
      autoUpdate: {
        enabled: false,
        checkIntervalMs: 120_000,
        manifestUrl: 'https://example.com/manifest.json',
        packageUrl: 'https://example.com/pkg.tar.gz',
      },
    });
    expect(config.enabled).toBe(false);
    expect(config.checkIntervalMs).toBe(120_000);
    expect(config.manifestUrl).toBe('https://example.com/manifest.json');
    expect(config.packageUrl).toBe('https://example.com/pkg.tar.gz');
  });

  it('env LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED=false disables', () => {
    vi.stubEnv('LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED', 'false');
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', 'https://example.com/pkg.tar.gz');
    const config = buildAutoUpdateConfig(null);
    expect(config.enabled).toBe(false);
  });

  it('env LOONGSUITE_PILOT_AUTO_UPDATE_INTERVAL_MS overrides interval', () => {
    vi.stubEnv('LOONGSUITE_PILOT_AUTO_UPDATE_INTERVAL_MS', '300000');
    const config = buildAutoUpdateConfig(null);
    expect(config.checkIntervalMs).toBe(300_000);
  });

  it('env LOONGSUITE_PILOT_PACKAGE_URL overrides package URL and enables', () => {
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', 'https://custom.com/pkg.tar.gz');
    const config = buildAutoUpdateConfig(null);
    expect(config.enabled).toBe(true);
    expect(config.packageUrl).toBe('https://custom.com/pkg.tar.gz');
    expect(config.manifestUrl).toBe('https://custom.com/latest.json');
  });

  it('env LOONGSUITE_PILOT_MANIFEST_URL overrides manifest URL', () => {
    vi.stubEnv('LOONGSUITE_PILOT_MANIFEST_URL', 'https://custom.com/versions.json');
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', 'https://custom.com/pkg.tar.gz');
    const config = buildAutoUpdateConfig(null);
    expect(config.manifestUrl).toBe('https://custom.com/versions.json');
  });

  it('env overrides file values', () => {
    vi.stubEnv('LOONGSUITE_PILOT_AUTO_UPDATE_INTERVAL_MS', '999');
    const config = buildAutoUpdateConfig({
      autoUpdate: { checkIntervalMs: 5000 },
    });
    expect(config.checkIntervalMs).toBe(999);
  });

  it.each([
    { sls: { endpoint: 'https://logs.example.test', isCname: true } },
    { sls: { endpoint: 'https://logs.example.test', IsCname: true } },
    { cms: { endpoint: 'https://traces.example.test/v1/traces', isCname: true } },
    { sls: [{ endpoint: 'ep-example.log.cn-beijing.privatelink.aliyuncs.com', project: 'p', logstore: 'l' }] },
  ])('disables release downloads but keeps hook tamper protection without an OSS endpoint for %j', (destination) => {
    vi.stubEnv('LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED', 'true');
    const config = buildAutoUpdateConfig({
      ...destination,
      autoUpdate: { packageUrl: 'https://releases.example.test/pkg.tar.gz' },
      hookWatchdog: { tamperProtection: { enabled: true } },
    });
    expect(config.enabled).toBe(false);
    expect(config.packageUrl).toBeUndefined();
    expect(config.manifestUrl).toBeUndefined();
    expect(config.tamperProtection).toBe(true);
  });

  it('uses the saved OSS endpoint and honors explicit update disabling', () => {
    const file = {
      sls: { endpoint: 'https://logs.example.test', isCname: true, region: 'cn-beijing' },
      autoUpdate: {
        packageUrl: 'https://release-old.example.test/obsolete/loongsuite-pilot.tar.gz',
        manifestUrl: 'https://releases.example.test/obsolete/latest.json',
        ossEndpoint: 'oss.example.test/product-a/',
      },
    };
    const expected = {
      enabled: true,
      ossEndpoint: 'https://oss.example.test/product-a',
      manifestUrl: 'https://oss.example.test/product-a/loongsuite-pilot/latest/latest.json',
      packageUrl: 'https://oss.example.test/product-a/loongsuite-pilot/latest/loongsuite-pilot.tar.gz',
    };
    expect(buildAutoUpdateConfig(file)).toMatchObject(expected);
    vi.stubEnv('LOONGSUITE_PILOT_UPDATE_OSS_ENDPOINT', 'http://oss.example.test:8080/product-b');
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', 'https://env.example.test/foreign/release.tar.gz');
    vi.stubEnv('LOONGSUITE_PILOT_MANIFEST_URL', 'https://env.example.test/foreign/manifest.json');
    expect(buildAutoUpdateConfig(file)).toMatchObject(expected);
    vi.stubEnv('LOONGSUITE_PILOT_AUTO_UPDATE_ENABLED', 'false');
    expect(buildAutoUpdateConfig(file).enabled).toBe(false);
  });

  it.each([
    { ossReleasePath: undefined, path: 'loongsuite-pilot' },
    { ossReleasePath: 'loongsuite-pilot-dev/test-alice', path: 'loongsuite-pilot-dev/test-alice' },
    { ossReleasePath: 'custom/test-alice/loongsuite-pilot', path: 'custom/test-alice/loongsuite-pilot' },
    { ossReleasePath: '../unexpected/channel', path: 'loongsuite-pilot' },
  ])('uses the installer release path $path with only a mirror configured', ({ ossReleasePath, path }) => {
    const ossEndpoint = 'http://oss.example.test:8080/bucket';
    const config = buildAutoUpdateConfig({ autoUpdate: { ossEndpoint, ossReleasePath } });
    expect(config).toMatchObject({
      enabled: true,
      ossEndpoint,
      manifestUrl: `${ossEndpoint}/${path}/latest/latest.json`,
      packageUrl: `${ossEndpoint}/${path}/latest/loongsuite-pilot.tar.gz`,
    });
  });

  it.each(['/product-bucket', 'ftp://oss.example.test', 'https://user:secret@oss.example.test',
    'https://oss.example.test/bucket?query=1', 'https://oss.example.test/bucket#fragment',
  ])('rejects invalid OSS bases instead of falling back to standard downloads (%s)', (ossEndpoint) => {
    const config = buildAutoUpdateConfig({
      autoUpdate: { ossEndpoint, packageUrl: 'https://releases.example.test/pkg.tar.gz' },
    });
    expect(config.enabled).toBe(false);
    expect(config.manifestUrl).toBeUndefined();
  });

  it('retains regional OSS behavior for the standard -vpc network', () => {
    const config = buildAutoUpdateConfig({
      sls: { endpoint: 'https://cn-beijing-vpc.log.aliyuncs.com' },
      autoUpdate: { packageUrl: 'https://releases.example.test/pkg.tar.gz' },
    });
    expect(config.enabled).toBe(true);
    expect(config.ossEndpoint).toBeUndefined();
  });

  it('turns hook tamper repair on when the child switch is omitted and the watchdog is on', () => {
    expect(buildAutoUpdateConfig(null).tamperProtection).toBe(true);
    expect(buildAutoUpdateConfig({ hookWatchdog: { enabled: true, tamperProtection: { enabled: true } } }).tamperProtection).toBe(true);
    expect(buildAutoUpdateConfig({ hookWatchdog: { enabled: true, tamperProtection: { enabled: false } } }).tamperProtection).toBe(false);
    expect(buildAutoUpdateConfig({ hookWatchdog: { enabled: false, tamperProtection: { enabled: true } } }).tamperProtection).toBe(false);
    expect(buildAutoUpdateConfig({ hookWatchdog: { enabled: false, tamperProtection: { enabled: false } } }).tamperProtection).toBe(false);
  });

  it('env LOONGSUITE_PILOT_HOOK_TAMPER_ENABLED overrides the child and still requires the watchdog', () => {
    vi.stubEnv('LOONGSUITE_PILOT_HOOK_TAMPER_ENABLED', 'true');
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', 'https://example.com/pkg.tar.gz');
    expect(buildAutoUpdateConfig(null).tamperProtection).toBe(true);

    vi.stubEnv('LOONGSUITE_PILOT_HOOK_WATCHDOG_ENABLED', 'false');
    expect(buildAutoUpdateConfig({ hookWatchdog: { tamperProtection: { enabled: true } } }).tamperProtection).toBe(false);
  });

  it('reads installId and canary fields from config', () => {
    const config = buildAutoUpdateConfig({
      installId: 'test-install-id',
      canary: { policy: 'auto', hotfix_version: 3 },
      autoUpdate: { packageUrl: 'https://example.com/pkg.tar.gz' },
    });
    expect(config.installId).toBe('test-install-id');
    expect(config.canaryPolicy).toBe('auto');
    expect(config.canaryHotfixVersion).toBe(3);
  });
});
