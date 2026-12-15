import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';

const { mockUpdaterWarn } = vi.hoisted(() => ({ mockUpdaterWarn: vi.fn() }));
vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: mockUpdaterWarn, error: vi.fn(),
  }),
}));

// Mock child_process: route tar to real exec, npm/loongsuite-pilot to mock
const mockExecFile = vi.fn();
vi.mock('node:child_process', () => ({
  execFile: (...args: any[]) => mockExecFile(...args),
}));
vi.mock('node:util', async () => {
  return {
    promisify: () => (...args: any[]) => mockExecFile(...args),
  };
});

// Mock global fetch
const mockFetch = vi.fn();

import { Updater } from '../../src/updater/updater.js';
import { computeSha256 } from '../../src/updater/version-utils.js';
import type { AutoUpdateConfig } from '../../src/types/index.js';

describe('Updater integration (real filesystem)', () => {
  let testDir: string;

  beforeEach(async () => {
    vi.stubGlobal('fetch', mockFetch);
    mockExecFile.mockResolvedValue({ stdout: '', stderr: '' });

    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'updater-test-'));
    vi.stubEnv('HOME', testDir);
    vi.stubEnv('USERPROFILE', testDir);
    vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', path.join(testDir, 'config.json'));
    await fs.mkdir(path.join(testDir, 'versions'), { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  function makeConfig(overrides: Partial<AutoUpdateConfig> = {}): AutoUpdateConfig {
    return {
      enabled: true,
      checkIntervalMs: 60_000,
      manifestUrl: 'https://example.com/latest.json',
      packageUrl: 'https://example.com/pkg.tar.gz',
      ...overrides,
    };
  }

  /**
   * Create a fake version directory with the minimal required files.
   */
  async function createFakeVersion(version: string, commit: string): Promise<string> {
    const dirName = `${version}_${commit}`;
    const versionDir = path.join(testDir, 'versions', dirName);
    await fs.mkdir(path.join(versionDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(versionDir, 'scripts'), { recursive: true });
    await fs.writeFile(
      path.join(versionDir, 'VERSION'),
      `version=${version}\ngit_commit=${commit}\nbuild_time=2026-05-03T00:00:00Z\n`,
    );
    await fs.writeFile(path.join(versionDir, 'dist', 'index.js'), '// placeholder\n');
    await fs.writeFile(path.join(versionDir, 'package.json'), '{"name":"test"}\n');
    await fs.writeFile(
      path.join(versionDir, 'scripts', 'collector-daemon.js'),
      '// bootstrap\n',
    );
    return dirName;
  }

  /**
   * Create a tarball containing a fake package with the given version info.
   * Uses vi.importActual to get real child_process (vi.mock is hoisted).
   */
  async function createFakeTarball(
    version: string,
    commit: string,
    preparePackage?: (pkgDir: string) => Promise<void>,
  ): Promise<{
    tarballBytes: Buffer;
    sha256: string;
  }> {
    const realCp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const realUtil = await vi.importActual<typeof import('node:util')>('node:util');
    const exec = realUtil.promisify(realCp.execFile);

    const stageDir = path.join(testDir, 'stage');
    const pkgDir = path.join(stageDir, 'loongsuite-pilot');
    await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(pkgDir, 'scripts'), { recursive: true });
    await fs.writeFile(
      path.join(pkgDir, 'VERSION'),
      `version=${version}\ngit_commit=${commit}\n`,
    );
    await fs.writeFile(path.join(pkgDir, 'dist', 'index.js'), '// new version\n');
    await fs.writeFile(path.join(pkgDir, 'package.json'), '{"name":"loongsuite-pilot"}\n');
    await fs.writeFile(path.join(pkgDir, 'scripts', 'collector-daemon.js'), '// boot\n');
    await preparePackage?.(pkgDir);

    const tarballPath = path.join(testDir, 'package.tar.gz');
    await exec('tar', ['-czf', tarballPath, '-C', stageDir, 'loongsuite-pilot']);

    const tarballBytes = await fs.readFile(tarballPath);
    const hash = crypto.createHash('sha256').update(tarballBytes).digest('hex');

    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.rm(tarballPath);
    return { tarballBytes, sha256: hash };
  }

  async function setCurrentPointer(dirName: string) {
    await fs.writeFile(path.join(testDir, 'current'), dirName + '\n');
  }

  async function writeCollectorRuntime(version: string, gitCommit = '') {
    const logsDir = path.join(testDir, 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(path.join(logsDir, 'runtime.json'), JSON.stringify({
      status: 'active',
      packageVersion: version,
      ...(gitCommit ? { gitCommit } : {}),
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }));
    const interceptorDir = path.join(testDir, 'interceptor');
    await fs.mkdir(interceptorDir, { recursive: true });
    await fs.writeFile(path.join(interceptorDir, 'runtime.json'), JSON.stringify({
      service: 'loongsuite-pilot-interceptor',
      status: 'ok',
      pid: process.pid,
      version,
      daemon_port: 18791,
      packageVersion: version,
      ...(gitCommit ? { gitCommit } : {}),
      updatedAt: new Date().toISOString(),
    }));
  }

  async function readPointer(name: string): Promise<string | null> {
    try {
      return (await fs.readFile(path.join(testDir, name), 'utf-8')).trim();
    } catch {
      return null;
    }
  }

  // ─── Helper: setup fetch mocks + execFile routing ──────

  let realExec: (cmd: string, args: string[], opts?: any) => Promise<{ stdout: string; stderr: string }>;

  beforeEach(async () => {
    const realCp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const realUtil = await vi.importActual<typeof import('node:util')>('node:util');
    realExec = realUtil.promisify(realCp.execFile) as any;
  });

  function setupExecFileRouting(opts?: {
    npmFails?: boolean;
    sqliteHealthCheckFails?: boolean;
  }) {
    mockExecFile.mockImplementation((cmd: string, args: string[], execOpts: any) => {
      if (cmd === 'tar') {
        return realExec(cmd, args, execOpts);
      }
      if (cmd === 'npm' && opts?.npmFails) {
        return Promise.reject(new Error('npm ERR!'));
      }
      if (
        cmd === process.execPath
        && args[0] === '-e'
        && args[1]?.includes("require('node:sqlite')")
        && opts?.sqliteHealthCheckFails
      ) {
        return Promise.reject(new Error('Could not locate the bindings file'));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    });
  }

  function mockFetchForUpgrade(
    tarballBytes: Buffer,
    manifest: Record<string, unknown>,
  ) {
    mockFetch
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve(manifest),
      })
      .mockResolvedValueOnce({
        ok: true, status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(tarballBytes));
            controller.close();
          },
        }),
      });
  }

  it.skipIf(process.platform === 'win32')('retires the guarded Qoder CLI preload during auto-update without running the watchdog', async () => {
    const v1Dir = await createFakeVersion('1.0.1', 'aaa');
    await setCurrentPointer(v1Dir);
    const home = path.join(testDir, 'home');
    const hooks = path.join(testDir, 'hooks');
    const rc = path.join(home, '.profile');
    const bin = path.join(home, 'bin');
    const wrapper = 'qodercli-runtime-wrapper.sh';
    const preload = 'qodercli-token-intercept.mjs';
    const log = path.join(testDir, 'logs', 'qodercli-intercept.jsonl');
    await Promise.all([bin, hooks, path.dirname(log)].map(dir => fs.mkdir(dir, { recursive: true })));
    await fs.writeFile(path.join(hooks, wrapper), '#!/bin/sh\nexport BUN_OPTIONS=--preload=old\n');
    await fs.writeFile(path.join(hooks, preload), 'globalThis.oldInterceptor = true;\n');
    await fs.writeFile(log, '{"type":"token"}\n');
    const userRc = 'alias mycli=echo\n';
    const oldAsset = path.join(hooks, preload);
    await fs.writeFile(rc, [
      '# loongsuite-pilot BEGIN qodercli-intercept',
      'if ! alias qodercli >/dev/null 2>&1 && ! typeset -f qodercli >/dev/null 2>&1; then',
      `  eval 'qodercli() { BUN_OPTIONS="--preload=${oldAsset}" command qodercli "$@"; }'`,
      'fi',
      '# loongsuite-pilot END qodercli-intercept',
      userRc,
    ].join('\n'));
    await fs.writeFile(path.join(bin, 'qodercli'), '#!/bin/sh\nprintf "%s\\n" "$BUN_OPTIONS"\n', { mode: 0o755 });
    const userOptions = '--user-runtime-option';
    const launch = () => realExec('/bin/bash', ['--noprofile', '--norc', '-c',
      '. "$1"; qodercli --version', 'qoder-upgrade-test', rc], {
      env: { ...process.env, HOME: home, BASH_ENV: '', PATH: `${bin}:${process.env.PATH}`, BUN_OPTIONS: userOptions },
    });
    expect((await launch()).stdout.trim()).toBe(`--preload=${oldAsset}`);
    const { tarballBytes, sha256 } = await createFakeTarball('1.0.2', 'bbb', async (pkgDir) => {
      await fs.writeFile(path.join(pkgDir, 'package.json'), '{"name":"loongsuite-pilot","type":"module"}\n');
      await fs.writeFile(path.join(pkgDir, 'scripts', 'updater-daemon.js'), '// boot\n');
      await fs.writeFile(path.join(pkgDir, 'scripts', 'loongsuite-pilot.sh'), '#!/bin/sh\nexit 0\n');
      await fs.copyFile('scripts/postinstall.js', path.join(pkgDir, 'scripts', 'postinstall.js'));
      const packagedHooks = path.join(pkgDir, 'assets', 'hooks');
      await fs.mkdir(packagedHooks, { recursive: true });
      for (const file of [wrapper, preload]) await fs.copyFile(path.join('assets', 'hooks', file), path.join(packagedHooks, file));
    });
    mockFetchForUpgrade(tarballBytes, {
      version: '1.0.2', git_commit: 'bbb', package_url: 'https://example.com/pkg.tar.gz', sha256,
    });
    setupExecFileRouting();
    const route = mockExecFile.getMockImplementation()!;
    const beforeRestart: string[] = [];
    mockExecFile.mockImplementation(async (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      if (args[0]?.endsWith('postinstall.js')) {
        return realExec(cmd, args, { ...opts, env: { ...opts.env, HOME: home, USERPROFILE: home } });
      }
      if (args.includes('restart-collector')) {
        beforeRestart.push(await fs.readFile(rc, 'utf8'));
        await writeCollectorRuntime('1.0.2', 'bbb');
      }
      return route(cmd, args, opts);
    });
    await new Updater(makeConfig(), testDir).check();

    expect(await readPointer('current'), JSON.stringify(mockUpdaterWarn.mock.calls)).toBe('1.0.2_bbb');
    expect(await readPointer('previous')).toBe(v1Dir);
    expect(beforeRestart).toEqual([userRc]);
    expect((await launch()).stdout.trim()).toBe(userOptions);
    expect(await fs.readFile(path.join(hooks, wrapper), 'utf8')).toBe(await fs.readFile(path.join('assets', 'hooks', wrapper), 'utf8'));
    expect(await fs.readFile(path.join(hooks, preload), 'utf8')).toBe(await fs.readFile(path.join('assets', 'hooks', preload), 'utf8'));
    expect(await fs.readFile(log, 'utf8')).toBe('{"type":"token"}\n');
  });

  it('excludes a concurrent installer during postinstall and finishes the restart handoff', async () => {
    await setCurrentPointer(await createFakeVersion('1.0.1', 'aaa'));
    const { tarballBytes, sha256 } = await createFakeTarball('1.0.2', 'bbb', async pkg => {
      await fs.writeFile(path.join(pkg, 'scripts', 'updater-daemon.js'), '// boot\n');
      const cli = process.platform === 'win32' ? 'loongsuite-pilot.ps1' : 'loongsuite-pilot.sh';
      await fs.writeFile(path.join(pkg, 'scripts', cli), '# fixture\n');
    });
    mockFetchForUpgrade(tarballBytes, {
      version: '1.0.2', git_commit: 'bbb', package_url: 'https://example.com/pkg.tar.gz', sha256,
    });
    setupExecFileRouting();
    const updater = new Updater(makeConfig(), testDir);
    const owners = path.join(testDir, 'installation-in-progress');
    const during: string[] = [];
    vi.spyOn(updater as any, 'ensureManagedNode').mockImplementation(async () => {
      if ((await fs.readdir(owners)).includes(String(process.pid))) during.push('runtime');
      return null;
    });
    vi.spyOn(updater as any, 'runPackagePostinstall').mockImplementation(async () => {
      // The installer writes its PID, sees the publisher and exits before preflight.
      const competitor = path.join(owners, String(process.ppid));
      await fs.writeFile(competitor, '');
      if ((await fs.readdir(owners)).includes(String(process.pid))) during.push('excluded');
      await fs.rm(competitor);
      return true;
    });
    vi.spyOn(updater as any, 'restartCollector').mockImplementation(async () => {
      if ((await fs.readdir(owners)).includes(String(process.pid))) during.push('collector');
    });
    vi.spyOn(updater as any, 'scheduleUpdaterRestart').mockImplementation(async () => {
      if ((await fs.readdir(owners)).includes(String(process.pid))) during.push('updater');
    });
    await updater.check();
    expect(during).toEqual(['runtime', 'excluded', 'collector', 'updater']);
    expect(await readPointer('current')).toBe('1.0.2_bbb');
    expect(await fs.readdir(owners)).toEqual([]);
  });

  it.each(['checksum', 'extraction'])('never deletes a runtime published during %s', async phase => {
    const updater = new Updater(makeConfig(), testDir) as any;
    const bin = path.join(testDir, 'runtime', 'node-v22.22.2-linux-x64', 'bin', 'node');
    async function publish() {
      await fs.mkdir(path.dirname(bin), { recursive: true });
      await fs.writeFile(bin, 'manual install');
      await fs.writeFile(path.join(testDir, 'node-bin'), bin);
    }
    vi.spyOn(updater, 'managedNodePlatform').mockReturnValue({ os: 'linux', arch: 'x64' });
    vi.spyOn(updater, 'downloadFile').mockResolvedValue(undefined);
    vi.spyOn(updater, 'nodeReportsVersion').mockResolvedValue(true);
    vi.spyOn(updater, 'verifyChecksum').mockImplementation(async () => {
      if (phase === 'checksum') await publish();
      return true;
    });
    const extract = vi.spyOn(updater, 'extractArchive').mockImplementation(async (_archive, dest) => {
      await publish();
      await fs.writeFile(path.join(String(dest), 'partial'), 'incomplete');
      throw new Error('unpack failed');
    });
    expect(await updater.ensureManagedNode()).toBe(phase === 'checksum' ? bin : null);
    expect(extract).toHaveBeenCalledTimes(phase === 'checksum' ? 0 : 1);
    expect(await readPointer('node-bin')).toBe(bin);
    expect(await fs.readFile(bin, 'utf8')).toBe('manual install');
    expect(await fs.readdir(path.join(testDir, 'runtime'))).toEqual(['node-v22.22.2-linux-x64']);
  });

  it.each(['failed preflight', 'removed', 'replaced', 'different pid', 'stale failure'])(
    'rechecks the delayed updater restart after %s', async scenario => {
      const updater = new Updater(makeConfig({ enabled: false }), testDir) as any;
      const command = vi.spyOn(updater, 'runCollectorCommand').mockResolvedValue(undefined);
      await setCurrentPointer(await createFakeVersion('1.0.2', 'bbb'));
      const pidFile = path.join(testDir, 'loongsuite-pilot-updater.pid');
      await fs.writeFile(pidFile, String(process.pid));
      await updater.scheduleUpdaterRestart();
      const marker = path.join(testDir, 'installation-in-progress', String(process.pid));
      await fs.mkdir(path.dirname(marker));
      await fs.writeFile(marker, '');
      await fs.mkdir(path.join(testDir, 'logs'), { recursive: true });
      const ts = Math.ceil(Date.now() / 1000) + (scenario === 'stale failure' ? -60 : 0);
      await fs.writeFile(path.join(testDir, 'logs', 'last-restart-failure-updater.json'), JSON.stringify({
        schema: 1, ts, target: 'updater', stage: 'service-manager-refused', detail: 'Pilot installation in progress',
      }));
      await updater.check();
      expect(command).toHaveBeenCalledTimes(1);
      if (scenario === 'removed') await fs.rm(path.join(testDir, 'current'));
      if (scenario === 'replaced') await setCurrentPointer('other');
      if (scenario === 'different pid') await fs.writeFile(pidFile, String(process.ppid));
      await fs.rm(marker);
      await updater.check();
      expect(command).toHaveBeenCalledTimes(scenario === 'failed preflight' ? 2 : 1);
      expect(command).toHaveBeenLastCalledWith('schedule-updater-restart');
    },
  );

  // ─── npm install failure → no pointer update ──────────

  it('does NOT update pointer when npm install fails', async () => {
    const v1Dir = await createFakeVersion('1.0.1', 'aaa');
    await setCurrentPointer(v1Dir);

    const { tarballBytes, sha256 } = await createFakeTarball('1.0.2', 'bbb');
    mockFetchForUpgrade(tarballBytes, {
      version: '1.0.2', git_commit: 'bbb',
      package_url: 'https://example.com/pkg.tar.gz', sha256,
    });
    setupExecFileRouting({ npmFails: true });

    const updater = new Updater(makeConfig(), testDir);
    await updater.check();

    expect(await readPointer('current')).toBe('1.0.1_aaa');
    expect(await readPointer('previous')).toBeNull();
  });

  // ─── node:sqlite health check failure → no activation ─────

  it('does NOT update pointers or restart collector when the node:sqlite probe fails', async () => {
    const v1Dir = await createFakeVersion('1.0.1', 'aaa');
    await setCurrentPointer(v1Dir);
    await fs.writeFile(path.join(testDir, 'previous'), '1.0.0_old\n');

    const { tarballBytes, sha256 } = await createFakeTarball('1.0.2', 'bbb');
    mockFetchForUpgrade(tarballBytes, {
      version: '1.0.2', git_commit: 'bbb',
      package_url: 'https://example.com/pkg.tar.gz', sha256,
    });
    setupExecFileRouting({ sqliteHealthCheckFails: true });

    const updater = new Updater(makeConfig(), testDir);
    await updater.check();

    expect(mockExecFile).toHaveBeenCalledWith(
      process.execPath,
      ['-e', "require('node:sqlite')"],
      expect.objectContaining({
        cwd: path.join(testDir, 'versions', '1.0.2_bbb.candidate'),
        env: expect.any(Object),
      }),
    );
    const probe = mockExecFile.mock.calls.find(
      ([, args]: [string, string[]]) => args?.[0] === '-e' && String(args?.[1]).includes('node:sqlite'),
    )?.[1]?.[1];
    expect(probe).toBe("require('node:sqlite')");
    expect(String(probe)).not.toMatch(/process\.versions|m>=|M===/);
    expect(await readPointer('current')).toBe('1.0.1_aaa');
    expect(await readPointer('previous')).toBe('1.0.0_old');
    const restartCalls = mockExecFile.mock.calls.filter(
      ([, args]: [string, string[]]) => args.includes('restart-collector'),
    );
    expect(restartCalls).toHaveLength(0);
  });

  // ─── SHA-256 mismatch → no pointer update ─────────────

  it('does NOT update pointer when SHA-256 does not match', async () => {
    const v1Dir = await createFakeVersion('1.0.1', 'aaa');
    await setCurrentPointer(v1Dir);

    const { tarballBytes } = await createFakeTarball('1.0.2', 'bbb');
    mockFetchForUpgrade(tarballBytes, {
      version: '1.0.2', git_commit: 'bbb',
      package_url: 'https://example.com/pkg.tar.gz',
      sha256: 'deliberately_wrong_hash',
    });
    setupExecFileRouting();

    const updater = new Updater(makeConfig(), testDir);
    await updater.check();

    expect(await readPointer('current')).toBe('1.0.1_aaa');
  });

  // ─── Downgrade prevention ─────────────────────────────

  it('does NOT downgrade when remote version is older', async () => {
    const v2Dir = await createFakeVersion('1.0.2', 'bbb');
    await setCurrentPointer(v2Dir);
    await writeCollectorRuntime('1.0.2', 'bbb');

    // Remote says 1.0.1 (older)
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: () => Promise.resolve({
        version: '1.0.1', git_commit: 'aaa',
        package_url: 'https://example.com/pkg.tar.gz',
      }),
    });

    const updater = new Updater(makeConfig(), testDir);
    await updater.check();

    // Should NOT have attempted download
    expect(mockFetch).toHaveBeenCalledTimes(1); // only manifest, no download
    expect(await readPointer('current')).toBe('1.0.2_bbb');
  });

  it('recovers the collector on an already-current version before clearing failure state', async () => {
    const currentDir = await createFakeVersion('1.0.2', 'bbb');
    await setCurrentPointer(currentDir);
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: () => Promise.resolve({
        version: '1.0.2', git_commit: 'bbb',
        package_url: 'https://example.com/pkg.tar.gz',
      }),
    });
    mockExecFile.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('start-collector')) await writeCollectorRuntime('1.0.2', 'bbb');
      return { stdout: '', stderr: '' };
    });
    const updater = new Updater(makeConfig(), testDir);
    (updater as any).consecutiveFailures = 3;

    await updater.check();

    const commands = mockExecFile.mock.calls
      .map(([, args]: [string, string[]]) => args.find((arg) => [
        'start-collector', 'schedule-updater-restart',
      ].includes(arg)))
      .filter(Boolean);
    expect(commands).toEqual(['start-collector', 'schedule-updater-restart']);
    expect((updater as any).consecutiveFailures).toBe(0);
  });

  // ─── GC preserves current + previous ──────────────────

  it('GC removes old versions but keeps current and previous', async () => {
    const v1 = await createFakeVersion('1.0.0', 'old');
    const v2 = await createFakeVersion('1.0.1', 'aaa');
    const v3 = await createFakeVersion('1.0.2', 'bbb');
    const candidate = await createFakeVersion('1.0.3', 'candidate');
    const oldTimestamp = new Date(Date.now() - 2 * 60 * 60_000);
    await fs.utimes(path.join(testDir, 'versions', v1), oldTimestamp, oldTimestamp);

    await setCurrentPointer(v3);
    await fs.writeFile(path.join(testDir, 'previous'), v2 + '\n');

    // Trigger gc via full check cycle (already up to date)
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: () => Promise.resolve({
        version: '1.0.2', git_commit: 'bbb',
        package_url: 'https://example.com/pkg.tar.gz',
      }),
    });

    const updater = new Updater(makeConfig(), testDir);
    // We can't easily trigger gc alone, so we test the directory state
    // directly via the private method
    const markerDir = path.join(testDir, 'installation-in-progress');
    await fs.mkdir(markerDir);
    const marker = path.join(markerDir, String(process.pid));
    await fs.writeFile(marker, '');
    await (updater as any).gcOldVersions();
    await fs.access(path.join(testDir, 'versions', v1));

    await fs.rm(marker);
    await (updater as any).gcOldVersions();
    await (updater as any).gcOldVersions();
    await fs.access(path.join(testDir, 'versions', candidate));

    // v1 should be removed
    const v1Exists = await fs.access(path.join(testDir, 'versions', v1))
      .then(() => true).catch(() => false);
    expect(v1Exists).toBe(false);

    // v2 and v3 should remain
    const v2Exists = await fs.access(path.join(testDir, 'versions', v2))
      .then(() => true).catch(() => false);
    const v3Exists = await fs.access(path.join(testDir, 'versions', v3))
      .then(() => true).catch(() => false);
    expect(v2Exists).toBe(true);
    expect(v3Exists).toBe(true);
  });

  // ─── Legacy fallback ──────────────────────────────────

  it('falls back to legacy package/ dir when no current pointer', async () => {
    // No current pointer file, but legacy package/ exists
    const legacyDir = path.join(testDir, 'package', 'dist');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'index.js'), '// legacy\n');
    await fs.writeFile(
      path.join(testDir, 'package', 'VERSION'),
      'version=0.9.0\ngit_commit=legacy\n',
    );

    // Remote has newer version
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: () => Promise.resolve({
        version: '1.0.0', git_commit: 'new',
        package_url: 'https://example.com/pkg.tar.gz',
      }),
    });

    const updater = new Updater(makeConfig(), testDir);
    const local = await (updater as any).readLocalVersion();
    expect(local).toEqual({ version: '0.9.0', gitCommit: 'legacy' });
  });

  it('recovers a timed-out collector restart through start-only and verifies runtime health', async () => {
    mockExecFile.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('restart-collector')) {
        throw new Error('Command timed out after 30000ms');
      }
      if (args.includes('start-collector')) {
        const logsDir = path.join(testDir, 'logs');
        await fs.mkdir(logsDir, { recursive: true });
        await fs.writeFile(path.join(logsDir, 'runtime.json'), JSON.stringify({
          status: 'active',
          packageVersion: '1.0.2',
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        }));
      }
      return { stdout: '', stderr: '' };
    });
    const updater = new Updater(makeConfig(), testDir);

    await (updater as any).restartCollector('1.0.2', false);

    const commands = mockExecFile.mock.calls
      .map(([, args]: [string, string[]]) => args.find((arg) => [
        'restart-collector', 'start-collector',
      ].includes(arg)))
      .filter(Boolean);
    expect(commands).toContain('restart-collector');
    expect(commands).toContain('start-collector');
  });
});
