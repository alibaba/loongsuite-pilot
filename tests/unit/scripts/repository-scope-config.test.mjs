import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureRepositoryScope, repositoryStartArgs } from '../../../scripts/repository-scope-config.mjs';
import { loadWorkspacePolicy } from '../../../assets/hooks/shared/workspace-privacy.mjs';

let root, config;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-start-scope-'));
  config = join(root, 'config.json');
  vi.stubEnv('LOONGSUITE_PILOT_INTERCEPTOR_MODE', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('start repository scope', () => {
  it('accepts repeatable flags and replaces only the saved allowlist', async () => {
    const original = { privacy: { excludeWorkspaces: [root], includeRepositories: ['old'] }, jsonl: { enabled: true } };
    await writeFile(config, '\uFEFF' + JSON.stringify(original));
    await configureRepositoryScope(config, ['--include-repository', 'robin', '--include-repository=loongsuite-pilot', '--include-repository=robin']);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({
      ...original, privacy: { ...original.privacy, includeRepositories: ['robin', 'loongsuite-pilot'] },
    });
    vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', config);
    vi.stubEnv('LOONGSUITE_PILOT_DATA_DIR', root);
    expect(loadWorkspacePolicy().repositoryEnabled).toBe(true);
  });

  it.each([[], ['--include-repository'], ['--include-repository='], ['--include-repository', '--help'],
    ['--include-repository', '/tmp/private'], ['--include-repository=https://example.test/team/robin']].map(args => [args]))
  ('rejects invalid input before writing: %j', args => {
    expect(() => repositoryStartArgs(args)).toThrow();
  });

  it.each(['{"privacy":', '{"privacy":[]}', '{"interceptor":{"mode":"all"}}'])('does not overwrite an incompatible config', async raw => {
    await writeFile(config, raw);
    await expect(configureRepositoryScope(config, ['--include-repository=robin'])).rejects.toThrow();
    expect(await readFile(config, 'utf8')).toBe(raw);
  });

  it.skipIf(process.platform === 'win32')('start persists before launching, and refuses an update while running', async () => {
    const source = new URL('../../../scripts/loongsuite-pilot.sh', import.meta.url);
    const script = (await readFile(source, 'utf8')).split('# ---- Dispatch ----')[0];
    const env = { HOME: root, PATH: process.env.PATH, LOONGSUITE_PILOT_DATA_DIR: root, TEST_NODE: process.execPath,
      TEST_SCRIPT: join(root, 'functions.sh'), TEST_HELPER_DIR: fileURLToPath(new URL('../../../scripts/', import.meta.url)) };
    await writeFile(env.TEST_SCRIPT, script);
    const body = [
      'source "$TEST_SCRIPT"',
      'SCRIPT_DIR="$TEST_HELPER_DIR"',
      'cleanup_legacy_monitor_processes() { :; }',
      'ensure_dirs() { :; }',
      'sync_bootstrap_scripts() { :; }',
      'resolve_node() { echo "$TEST_NODE"; }',
      'sleep() { :; }',
      'is_running() { [[ -f "$DATA_DIR/started" ]]; }',
      'autostart_install() { grep -q loongsuite-pilot "$CONFIG_FILE" || return 1; touch "$DATA_DIR/started"; echo background > "$INIT_TYPE_FILE"; }',
      'cmd_start "$@"',
    ].join('\n');
    const run = (...args) => spawnSync('bash', ['-c', body, 'test-start', ...args], { env, encoding: 'utf8' });
    expect(run('--include-repository', 'robin', '--include-repository=loongsuite-pilot').status).toBe(0);
    const saved = await readFile(config, 'utf8');
    expect(run('--include-repository=other').status).not.toBe(0);
    expect(await readFile(config, 'utf8')).toBe(saved);
  });
});
