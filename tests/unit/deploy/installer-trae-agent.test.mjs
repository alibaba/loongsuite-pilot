import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let root, bin, cache;
const definition = 'agents.d/trae-agent.json';
const adapter = 'assets/collectors/trae-agent';
const executable = process.platform === 'win32' ? 'trae-cli.exe' : 'trae-cli';

async function stage(name) {
  const dir = path.join(cache, 'versions', name);
  await mkdir(path.join(dir, 'agents.d'), { recursive: true });
  await writeFile(path.join(dir, 'VERSION'), 'version=test');
  await cp(definition, path.join(dir, definition));
  await cp(adapter, path.join(dir, adapter), { recursive: true });
  return dir;
}
function select(dir, searchPath) {
  execFileSync(process.execPath, ['scripts/select-trae-agent.mjs', dir, cache], {
    env: { ...process.env, PATH: searchPath, HOME: root, USERPROFILE: root },
  });
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'trae-select-'));
  cache = path.join(root, 'pilot');
  bin = path.join(root, 'virtual environment');
  await mkdir(bin);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('omits the definition and collector even when an old trajectory directory exists', async () => {
  await mkdir(path.join(root, '.trae-agent', 'trajectories'), { recursive: true });
  const dir = await stage('absent');
  select(dir, bin);
  expect(existsSync(path.join(dir, definition))).toBe(false);
  expect(existsSync(path.join(dir, adapter))).toBe(false);
});

it('keeps a discoverable CLI across service PATH changes and drops it after uninstall', async () => {
  const cli = path.join(bin, executable);
  await writeFile(cli, '');
  await chmod(cli, 0o755);
  const first = await stage('first');
  select(first, bin);
  expect(JSON.parse(await readFile(path.join(first, definition), 'utf8')).detection.paths).toEqual([cli]);
  await writeFile(path.join(cache, 'current'), 'first\n');
  const next = await stage('next');
  select(next, '');
  expect(existsSync(path.join(next, adapter, 'trajectory-converter.mjs'))).toBe(true);
  await rm(cli);
  const last = await stage('last');
  select(last, '');
  expect(existsSync(path.join(last, definition))).toBe(false);
});
