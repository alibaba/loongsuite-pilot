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

  it('leaves hook tamper repair off unless the watchdog parent and child are both on', () => {
    expect(buildAutoUpdateConfig(null).tamperProtection).toBe(false);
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

  it('turns auto-update and hook tamper off for a unified install', () => {
    const file = {
      autoUpdate: { enabled: true, packageUrl: 'https://example.com/pkg.tar.gz' },
      hookWatchdog: { enabled: true, tamperProtection: { enabled: true } },
    };
    const config = buildAutoUpdateConfig(file, true);
    expect(config.enabled).toBe(false);
    expect(config.tamperProtection).toBe(false);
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
