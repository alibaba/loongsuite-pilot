import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { acquireSingleInstanceLock } from '../../../src/utils/single-instance-lock.js';

const script = (name: string) => readFileSync(name, 'utf8');
const dirs: string[] = [];
let bundle: Uint8Array;
beforeAll(async () => {
  const result = await build({
    entryPoints: ['src/checkpoint-export-cli.ts'], platform: 'node',
    bundle: true, format: 'cjs', write: false,
  });
  bundle = result.outputFiles[0].contents;
});
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pilot rollback '));
  dirs.push(root);
  const data = join(root, 'custom data');
  const file = join(data, 'logs', 'input-state.json');
  const helper = join(root, 'versions', 'new', 'dist', 'checkpoint-export.cjs');
  mkdirSync(join(root, 'versions', 'new', 'dist'), { recursive: true });
  mkdirSync(join(root, 'versions', 'old'));
  writeFileSync(helper, bundle);
  writeFileSync(join(root, 'current'), 'new\n');
  writeFileSync(join(root, 'previous'), 'old\n');
  const store = new StateStore(file, { incremental: true });
  store.set('inactive', { extra: { padding: 'X'.repeat(100_000) } });
  store.setOffset('codex', 1);
  await store.save();
  store.setOffset('codex', 2);
  await store.save();
  const legacy = async () => {
    const reader = new StateStore(file);
    await reader.load();
    return reader.getOffset('codex');
  };
  return { root, data, file, helper, legacy };
}

describe('checkpoint downgrade', () => {
  it('exports without node_modules and refuses to race a live collector', async () => {
    const { data, helper, legacy } = await fixture();
    const run = () => spawnSync(process.execPath, [helper, data], { encoding: 'utf8' });
    const { lock } = acquireSingleInstanceLock(join(data, 'collector.lock'));
    expect(lock).toBeTruthy();
    try {
      expect(run().status).not.toBe(0);
      expect(await legacy()).toBe(1);
    } finally {
      lock?.release();
    }
    expect(run().status).toBe(0);
    expect(await legacy()).toBe(2);
    expect(run().status).toBe(0);
  });

  it.skipIf(process.platform === 'win32').each([
    { edition: 'opensource', corrupt: false, updater: false, success: true },
    { edition: 'opensource', corrupt: true, updater: false, success: false },
    { edition: 'proprietary', corrupt: false, updater: true, success: true },
    { edition: 'proprietary', corrupt: false, updater: false, success: false },
  ])('exports before switching Unix versions ($edition, corrupt=$corrupt, updater=$updater)', async ({
    edition, corrupt, updater, success,
  }) => {
    const { root, data, file, legacy } = await fixture();
    const target = join(root, 'versions', 'old');
    mkdirSync(join(target, 'scripts'));
    mkdirSync(join(target, 'dist'));
    mkdirSync(join(root, 'bin'));
    const bootstrap = join(root, 'bin', 'updater-daemon.js');
    writeFileSync(bootstrap, 'previous');
    writeFileSync(join(target, 'dist', 'cli-probe.cjs'), `process.stdout.write('${edition}')`);
    for (const name of ['collector-daemon.js', 'loongsuite-pilot.sh', ...(updater ? ['updater-daemon.js'] : [])]) {
      writeFileSync(join(target, 'scripts', name), 'target');
    }
    const cli = script('scripts/loongsuite-pilot.sh');
    const fn = (name: string) => {
      const begin = cli.indexOf('\n' + name + '() {');
      expect(begin).toBeGreaterThan(0);
      return cli.slice(begin, cli.indexOf('\n}', begin) + 2);
    };
    if (corrupt) writeFileSync(file + '.changes', 'bad record\n');
    const result = spawnSync('bash', ['-c', `
      set -eu
      CACHE_DIR="$1"; DATA_DIR="$2"; LOG_DIR="$2/logs"; VERSIONS_DIR="$1/versions"
      CURRENT_FILE="$1/current"; PREVIOUS_FILE="$1/previous"; PACKAGE_DIR="$1/package"
      PID_FILE="$2/pid"; UPDATER_PID_FILE="$2/updater"; INIT_TYPE_FILE="$2/init"
      resolve_node() { echo "$NODE"; }
      cleanup_legacy_monitor_processes() { :; }
      autostart_remove() { :; }
      is_running() { return 1; }
      stop_pid_file() { :; }
      stop_installed_collector_processes() { :; }
      stop_installed_updater_processes() { :; }
      find_current_user_processes() { :; }
      BOOTSTRAP_DIR="$1/bin"; LOONGSUITE_PILOT_BIN="$1/bin/cli"
      ${fn('sync_installed_scripts_from_version')}
      ${fn('build_edition')}
      ${fn('is_opensource_build')}
      cleanup_hermes_for_rollback() { :; }
      cmd_start() { :; }
      ${fn('resolve_current_version')}
      ${fn('cmd_stop')}
      ${fn('cmd_rollback')}
      cmd_rollback
    `, 'rollback', root, data], { env: { ...process.env, NODE: process.execPath }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(success ? 0 : 1);
    expect(script(join(root, 'current')).trim()).toBe(success ? 'old' : 'new');
    expect(script(join(root, 'previous')).trim()).toBe(success ? 'new' : 'old');
    expect(await legacy()).toBe(corrupt ? 1 : 2);
    if (success) {
      expect(script(join(root, 'bin', 'collector-daemon.js'))).toBe('target');
      expect(existsSync(bootstrap)).toBe(updater);
      if (updater) expect(script(bootstrap)).toBe('target');
    }
  });

  it('keeps the outgoing reader available through Windows rollback and both installer entry points', () => {
    const win = script('scripts/loongsuite-pilot.ps1');
    expect(win.slice(win.indexOf('function Cmd-Stop {'), win.indexOf('function Cmd-Restart {')))
      .toMatch(/Stop-OrphanProcesses[\s\S]*checkpoint-export\.cjs[\s\S]*LASTEXITCODE -ne 0/);
    expect(win.slice(win.indexOf('function Cmd-Rollback {')))
      .toMatch(/Disable-ScheduledTask[\s\S]*Cmd-Stop -ForRollback[\s\S]*Set-Content -Path \$CURRENT_FILE/);
    expect(script('deploy/installer-opensource.ps1').match(/Stop-PilotService\s+Export-PilotCheckpoint/g)).toHaveLength(2);
    expect(script('deploy/installer-opensource.sh').match(/stop_pilot_for_deploy\s+export_pilot_checkpoint/g)).toHaveLength(2);
  });
});
