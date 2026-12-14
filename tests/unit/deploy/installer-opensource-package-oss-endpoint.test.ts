import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildAutoUpdateConfig } from '../../../src/core/config-loader.js';
import { normalizeReleaseOssEndpoint, releaseDependenciesBaseUrl, resolveOssReleaseUrl } from '../../../src/internal/release-url.js';
import { repairHookAssets } from '../../../src/updater/hook-asset-repair.js';
import { Updater } from '../../../src/updater/updater.js';

const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const hasPowerShell = spawnSync(powershell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
const installers = [
  { file: 'installer-opensource.sh', shell: true, supported: process.platform !== 'win32' },
  { file: 'installer-opensource.ps1', shell: false, supported: hasPowerShell },
];

type Installer = (typeof installers)[number];
type ConfigFile = NonNullable<Parameters<typeof buildAutoUpdateConfig>[0]>;

function installerSection(source: string, from: string, through: string) {
  const start = source.indexOf(from);
  const end = source.indexOf(through, start + from.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

async function runInstaller(
  installer: Installer,
  args: string[],
  snippet: (source: string) => string,
  existing?: ConfigFile,
) {
  const source = (await readFile(path.join('deploy', installer.file), 'utf8')).replace(/^\uFEFF/, '');
  const startup = installerSection(source, '', '\n# Language detection');
  const directory = await mkdtemp(path.join(tmpdir(), 'pilot-package-oss-'));
  try {
    const script = path.join(directory, installer.file);
    const configPath = path.join(directory, 'config.json');
    if (existing) await writeFile(configPath, JSON.stringify(existing));
    await writeFile(script, `${installer.shell ? '' : '\uFEFF'}${startup}\n${snippet(source)}\n`);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: directory,
      USERPROFILE: directory,
      TEMP: directory,
      PILOT_TEST_NODE_BIN: process.execPath,
    };
    env.LOONGSUITE_PILOT_NODE_DEPS_URL = 'https://obsolete.example.test/runtime';
    env.LOONGSUITE_PILOT_NODE_MODULES_URL = 'https://obsolete.example.test/modules';
    const prefix = installer.shell ? [] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
    const dataDir = installer.shell ? '--data-dir' : '-DataDir';
    const result = spawnSync(installer.shell ? 'bash' : powershell, [...prefix, script, 'install', dataDir, directory, ...args], {
      encoding: 'utf8',
      env,
    });
    const config = existsSync(configPath) ? JSON.parse(await readFile(configPath, 'utf8')) as ConfigFile : undefined;
    return { ...result, config };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runStartup(installer: Installer, args: string[]) {
  return runInstaller(installer, args, () => installer.shell
    ? `printf 'PLAN|%s|%s|%s|%s\\n' "$PACKAGE_URL" "$NODE_DEPS_BASE" "$NODE_MODULES_BASE" "$UPDATE_OSS_ENDPOINT"`
    : `Write-Output "PLAN|$PackageUrl|$script:NODE_DEPS_BASE|$script:NODE_MODULES_BASE|$PackageOssEndpoint"`);
}

// Run the native config writer with the production OSS payload and update
// block. Leave unrelated reporting and agent mutations out of this fixture.
function ossConfigWriter(source: string, installer: Installer) {
  const writer = installer.shell
    ? installerSection(source, '\nwrite_config() {', '\n# Common: install/update')
    : installerSection(source, '\nfunction Write-Config {', '\n# ============================================================');
  const configStart = writer.indexOf('const config = {');
  const configEnd = writer.indexOf('\n};', configStart) + '\n};'.length;
  const updateStart = writer.indexOf(installer.shell
    ? 'if (process.env.LP_UPDATE_OSS_ENDPOINT_SET'
    : 'if (opts.updateOssEndpointSet)');
  expect(configStart).toBeGreaterThan(0);
  expect(configEnd).toBeGreaterThan(configStart);
  expect(updateStart).toBeGreaterThan(configEnd);
  return writer.slice(0, configEnd) + '\n\n' + writer.slice(updateStart);
}

async function installConfig(installer: Installer, args: string[], existing?: ConfigFile) {
  const result = await runInstaller(installer, args, source => installer.shell ? `
msg() { :; }
NODE_BIN="$PILOT_TEST_NODE_BIN"
PROBE_RESULT="[]"
${ossConfigWriter(source, installer)}
write_config
` : `
function Msg($zh, $en) { Write-Host $en }
function Get-HostSerial {}
function Remove-PilotPathQuietly($path) { Remove-Item -LiteralPath $path -Force }
$script:NODE_BIN = $env:PILOT_TEST_NODE_BIN
$script:PROBE_RESULT = "[]"
${ossConfigWriter(source, installer)}
Write-Config
`, existing);
  expect(result.status, (result.stderr || result.stdout).slice(0, 1400)).toBe(0);
  expect(result.config).toBeDefined();
  return result.config!;
}

function readPlan(result: Awaited<ReturnType<typeof runStartup>>) {
  expect(result.status, result.stderr).toBe(0);
  const plan = result.stdout.split(/\r?\n/).find(line => line.startsWith('PLAN|'));
  expect(plan).toBeDefined();
  const [, install, node, modules, mirror] = plan!.split('|');
  return { install, node, modules, mirror };
}

async function serveRelease() {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host}`);
    requests.push(url.href);
    if (url.pathname.endsWith('/latest.json')) {
      res.end(JSON.stringify({
        version: '2.0.0', git_commit: 'abc',
        package_url: new URL('loongsuite-pilot.tar.gz', url).href,
      }));
    } else {
      // Stop at the package request, before extraction or service changes.
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing release server address');
  return { endpoint: `http://127.0.0.1:${address.port}/bucket`, requests };
}

describe.each(installers)('$file package OSS routing', installer => {
  const mirrorFlag = installer.shell ? '--package-oss-endpoint' : '-PackageOssEndpoint';
  const versionFlag = installer.shell ? '--version' : '-Version';
  const packageFlag = installer.shell ? '--package-url' : '-PackageUrl';

  it.runIf(installer.supported).each([
    { endpoint: 'mirror.example.test/bucket/', version: '1.2.3' },
    { endpoint: 'http://mirror.example.test:8080/bucket', version: undefined },
  ])('routes package and dependencies through a single endpoint $endpoint', async ({ endpoint, version }) => {
    const plan = readPlan(await runStartup(installer, [
      mirrorFlag, endpoint, ...(version ? [versionFlag, version] : []),
    ]));
    const mirror = normalizeReleaseOssEndpoint(endpoint)!;
    expect(plan.mirror).toBe(mirror);
    const extension = installer.shell ? 'tar.gz' : 'zip';
    expect(plan.install).toBe(`${mirror}/loongsuite-pilot/${version ?? 'latest'}/loongsuite-pilot.${extension}`);
    expect(plan.node).toBe(`${mirror}/loongsuite-pilot/deps/node`);
    expect(plan.modules).toBe(`${mirror}/loongsuite-pilot/deps/node-modules`);
  });

  it.runIf(installer.supported).each(['', '1.2.3'])('enables mirror updates after installing version "%s"', async version => {
    const mirror = 'http://mirror.example.test:8080/bucket';
    const file = await installConfig(installer, [mirrorFlag, mirror, ...(version ? [versionFlag, version] : [])]);
    const update = buildAutoUpdateConfig(file);
    expect(update.enabled).toBe(true);
    expect(resolveOssReleaseUrl(update.manifestUrl!, update.ossEndpoint!)).toBe(
      `${mirror}/loongsuite-pilot/latest/latest.json`,
    );

    const cleared = await installConfig(installer, [mirrorFlag, ''], file);
    expect(buildAutoUpdateConfig(cleared).enabled).toBe(false);
  });

  it.runIf(installer.supported)('fetches both manifest and package from the new source after clearing a mirror', async () => {
    const old = await serveRelease();
    const next = await serveRelease();
    const file = await installConfig(installer, [mirrorFlag, old.endpoint]);
    const cleared = await installConfig(installer, [mirrorFlag, ''], file);
    const base = `${next.endpoint}/latest`;
    const packageUrl = `${base}/loongsuite-pilot.tar.gz`;
    vi.stubEnv('LOONGSUITE_PILOT_PACKAGE_URL', packageUrl);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const dir = await mkdtemp(path.join(tmpdir(), 'pilot-switch-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const update = buildAutoUpdateConfig({ ...cleared, installId: 'switch-test' });
    expect(update.manifestUrl).toBe(`${base}/latest.json`);
    await new Updater(update, dir).check();
    expect(old.requests).toEqual([]);
    expect(next.requests).toEqual([`${base}/latest.json`, packageUrl]);
  });

  it.runIf(installer.supported)('stops remote hook repair when the mirror is cleared without a replacement', async () => {
    const old = await serveRelease();
    const file = await installConfig(installer, [mirrorFlag, old.endpoint]);
    const cleared = await installConfig(installer, [mirrorFlag, ''], file);
    const dir = await mkdtemp(path.join(tmpdir(), 'pilot-repair-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const active = path.join(dir, 'versions', 'v1');
    await mkdir(active, { recursive: true });
    await writeFile(path.join(dir, 'current'), 'v1');
    await writeFile(path.join(active, 'VERSION'), 'version=1.0.0\ngit_commit=abc\n');
    // Both copies are missing. Verify this fixture reaches remote repair before clearing.
    const options = { cacheDir: dir, dataDir: dir, expected: { 'missing.sh': 'abc' } };
    await repairHookAssets({ ...options, ...buildAutoUpdateConfig(file) });
    expect(old.requests).toEqual([`${old.endpoint}/loongsuite-pilot/latest/latest.json`]);
    old.requests.length = 0;
    const update = buildAutoUpdateConfig(cleared);
    expect(update.manifestUrl).toBeUndefined();
    await repairHookAssets({ ...options, ...update });
    expect(old.requests).toEqual([]);
  });

  it.runIf(installer.supported)('only clears a saved channel and its generated manifest on explicit reset', async () => {
    const ossEndpoint = 'https://mirror.example.test/bucket';
    const ossReleasePath = 'loongsuite-pilot-dev/test-alice';
    const manifestUrl = `${ossEndpoint}/${ossReleasePath}/latest/latest.json`;
    const autoUpdate = { ossEndpoint, ossReleasePath, manifestUrl, checkIntervalMs: 120_000 };
    const unchanged = await installConfig(installer, [], { autoUpdate });
    expect(unchanged.autoUpdate).toEqual(autoUpdate);
    const cleared = await installConfig(installer, [mirrorFlag, ''], unchanged);
    expect(cleared.autoUpdate).toEqual({ checkIntervalMs: 120_000 });
  });

  it.runIf(installer.supported)('preserves an independent manifest on the same host when clearing a mirror', async () => {
    const ossEndpoint = 'https://mirror.example.test/bucket';
    const manifestUrl = `${ossEndpoint}/custom/latest/latest.json`;
    const file = await installConfig(installer, [mirrorFlag, ''], {
      autoUpdate: { ossEndpoint, ossReleasePath: 'loongsuite-pilot-dev/test-alice', manifestUrl },
    });
    expect(file.autoUpdate).toEqual({ manifestUrl });
  });

  it.runIf(installer.supported)('resets the previous channel and download URLs but preserves explicit disable on reinstall', async () => {
    const autoUpdate = {
      enabled: false,
      ossEndpoint: 'https://old.example.test',
      ossReleasePath: 'loongsuite-pilot-dev/test-alice',
      manifestUrl: 'https://releases.example.test/custom/latest/latest.json',
      packageUrl: 'https://releases.example.test/custom/latest/loongsuite-pilot.tar.gz',
    };
    const mirror = 'https://mirror.example.test/bucket';
    const file = await installConfig(installer, [mirrorFlag, mirror], { autoUpdate });
    expect(file.autoUpdate).toEqual({
      enabled: false,
      ossEndpoint: mirror,
      manifestUrl: `${mirror}/loongsuite-pilot/latest/latest.json`,
    });
    const update = buildAutoUpdateConfig(file);
    expect(update.enabled).toBe(false);
    expect(update.manifestUrl).toBe(`${mirror}/loongsuite-pilot/latest/latest.json`);
    expect(update.packageUrl).toBe(`${mirror}/loongsuite-pilot/latest/loongsuite-pilot.tar.gz`);
    expect(releaseDependenciesBaseUrl(update.packageUrl, update.manifestUrl)).toBe(`${mirror}/loongsuite-pilot/deps`);
  });

  it.runIf(installer.supported)('uses the OSS mirror ahead of an explicit package URL', async () => {
    const mirror = 'http://mirror.example.test:8080/bucket';
    const explicit = 'https://different.example.test/custom/latest/loongsuite-pilot.tar.gz?versionId=override';
    const expected = readPlan(await runStartup(installer, [mirrorFlag, mirror]));
    const result = readPlan(await runStartup(installer, [mirrorFlag, mirror, packageFlag, explicit]));
    expect(result).toEqual(expected);
    expect(readPlan(await runStartup(installer, [packageFlag, explicit])).install).toBe(explicit);
  });

  it.runIf(installer.supported)('preserves the ordinary download URLs when the mirror is cleared', async () => {
    expect(readPlan(await runStartup(installer, [mirrorFlag, '']))).toEqual(
      readPlan(await runStartup(installer, [])),
    );
  });

  it.runIf(installer.supported).each([
    'ftp://mirror.example.test/bucket',
    'https://mirror.example.test/bucket?query=1',
  ])('rejects an invalid mirror before download %s', async endpoint => {
    const result = await runStartup(installer, [mirrorFlag, endpoint]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/requires an HTTP\(S\) host/);
    expect(result.stdout).not.toContain('PLAN|');
  });
});

it.runIf(hasPowerShell)('leaves existing Windows services running when prebuilt dependencies fail', async () => {
  const result = await runInstaller(installers[1], ['-PackageOssEndpoint', 'http://mirror.example.test'], source => `
function Msg($zh, $en) { Write-Host $en }
function Warn-ElevatedInstall {}
function Check-Deps {}
function Assert-SingleSlsConfig {}
function Migrate-LegacyLayout {}
function Get-InstalledVersion { "1.2.2" }
function Get-VersionFromDir { "1.2.3" }
function Invoke-ManagedNodeDownload { $true }
function Expand-Archive($Path, $DestinationPath, [switch]$Force) {
    Set-Content -LiteralPath (Join-Path $DestinationPath "package.json") -Value "{}"
}
function Ensure-NodeModules { $false }
function Disable-PilotScheduledTasksDuringDeploy { Write-Host "tasks-disabled" }
function Stop-PilotService { Write-Host "service-stopped" }
function Enable-PilotScheduledTasksAfterDeploy {}
function Remove-PilotPathQuietly($path) { Remove-Item -LiteralPath $path -Recurse -Force }
${installerSection(source, '\nfunction Download-AndExtract {', '\n# ============================================================')}
${installerSection(source, '\nfunction Cmd-Install {', '\n# ============================================================')}
Cmd-Install
`);
  expect(result.status, result.stderr || result.stdout).toBe(1);
  expect(result.stdout).toContain('No usable prebuilt node_modules');
  expect(result.stdout).not.toMatch(/tasks-disabled|service-stopped/);
});
