import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeReleaseOssEndpoint } from '../../../src/internal/release-url.js';

const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const hasPowerShell = spawnSync(powershell, ['-NoProfile', '-Command', 'exit 0']).status === 0;
const installers = [
  { file: 'installer-opensource.sh', shell: true, supported: process.platform !== 'win32' },
  { file: 'installer-opensource.ps1', shell: false, supported: hasPowerShell },
];

async function runStartup(installer: { file: string; shell: boolean }, args: string[]) {
  const source = (await readFile(path.join('deploy', installer.file), 'utf8')).replace(/^\uFEFF/, '');
  const end = source.indexOf('\n# Language detection');
  expect(end).toBeGreaterThan(0);
  const directory = await mkdtemp(path.join(tmpdir(), 'pilot-package-oss-'));
  try {
    const script = path.join(directory, installer.file);
    const report = installer.shell
      ? `printf 'PLAN|%s|%s|%s|%s\\n' "$PACKAGE_URL" "$NODE_DEPS_BASE" "$NODE_MODULES_BASE" "$UPDATE_OSS_ENDPOINT"`
      : `Write-Output "PLAN|$PackageUrl|$script:NODE_DEPS_BASE|$script:NODE_MODULES_BASE|$PackageOssEndpoint"`;
    await writeFile(script, `${installer.shell ? '' : '\uFEFF'}${source.slice(0, end)}\n${report}\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, USERPROFILE: directory };
    for (const name of ['CHANNEL', 'DEFAULT_CHANNEL', 'PACKAGE_URL']) {
      delete env[`LOONGSUITE_PILOT_${name}`];
    }
    env.LOONGSUITE_PILOT_NODE_DEPS_URL = 'https://obsolete.example.test/runtime';
    env.LOONGSUITE_PILOT_NODE_MODULES_URL = 'https://obsolete.example.test/modules';
    const prefix = installer.shell ? [] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
    return spawnSync(installer.shell ? 'bash' : powershell, [...prefix, script, 'install', ...args], {
      encoding: 'utf8',
      env,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function readPlan(result: Awaited<ReturnType<typeof runStartup>>) {
  expect(result.status, result.stderr).toBe(0);
  const plan = result.stdout.split(/\r?\n/).find(line => line.startsWith('PLAN|'));
  expect(plan).toBeDefined();
  const [, install, node, modules, mirror] = plan!.split('|');
  return { install, node, modules, mirror };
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

  it.runIf(installer.supported)('preserves an explicit package override and uses mirror dependencies', async () => {
    const endpoint = 'http://mirror.example.test:8080/bucket';
    const explicit = 'https://mirror.example.test:8080/bucket/custom/latest/loongsuite-pilot.tar.gz?versionId=override';
    const plan = readPlan(await runStartup(installer, [mirrorFlag, endpoint, packageFlag, explicit]));
    expect(plan).toMatchObject({
      install: explicit,
      mirror: endpoint,
      modules: `${endpoint}/custom/deps/node-modules`,
    });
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
