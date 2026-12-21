import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../../deploy/installer-opensource.sh', import.meta.url), 'utf8');
const prelude = script.slice(0, script.indexOf('# Validate current user'));
const config = script.slice(script.indexOf('validate_repository_package() {'), script.indexOf('install_loongsuite_pilot_command() {'));

function run(args, old, supported = true, action = 'install') {
  const home = mkdtempSync(join(tmpdir(), 'pilot-repository-installer-'));
  try {
    const cfg = join(home, 'config.json');
    if (old !== undefined) writeFileSync(cfg, typeof old === 'string' ? old : JSON.stringify(old));
    if (supported) {
      const hooks = join(home, 'assets/hooks/shared');
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, 'repository-allowlist.mjs'), supported === 'legacy'
        ? 'export function validateIncludedRepositories(rules) { if (rules.some(r => r.includes("/"))) throw Error("short names only"); }'
        : readFileSync(new URL('../../../assets/hooks/shared/repository-allowlist.mjs', import.meta.url)));
    }
    const fixture = `${prelude}
msg() { :; }
ioreg() { :; }
NODE_BIN="$PILOT_TEST_NODE"
PROBE_RESULT='[]'
INSTALL_SRC="$HOME"
${config}
validate_repository_package
write_config
`;
    const result = spawnSync('bash', ['-c', fixture, 'test-installer', action, '--data-dir', home, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PILOT_TEST_NODE: process.execPath, LOONGSUITE_PILOT_INTERCEPTOR_MODE: '' },
    });
    expect(result.error).toBeUndefined();
    const raw = existsSync(cfg) ? readFileSync(cfg, 'utf8') : undefined;
    return { ...result, raw };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('installer repository scope', () => {
  it('passes wildcard rules literally and keeps exclusions across a scoped reinstall', () => {
    const rules = ['*.example.test/*', 'scm.test/eng/*', 'git.test/*', '*/pay.git', 'git.test/team/repo', 'pilot'];
    const old = { privacy: { includeRepositories: ['old'], excludeWorkspaces: ['/private'] } };
    for (const value of [JSON.stringify(rules), rules.join(',')]) {
      const got = run(['--include-repositories', value], old);
      expect(got.status, got.stderr).toBe(0);
      expect(JSON.parse(got.raw).privacy).toEqual({ ...old.privacy, includeRepositories: rules });
    }
  });

  it('uses the selected package to validate requested and retained rules before writing', () => {
    const old = { privacy: { includeRepositories: ['scm.test/eng/*'] } };
    for (const got of [run(['--include-repositories=scm.test/*'], old, 'legacy'),
      run([], old, 'legacy', 'upgrade'), run(['--include-repositories=scm.test/*/pay'], old)]) {
      expect(got.status).toBe(1);
      expect(got.raw).toBe(JSON.stringify(old));
    }
    expect(run(['--include-repositories=pay'], old, 'legacy').status).toBe(0);
  });

  it('replaces only the allowlist and deduplicates the repeated options', () => {
    const old = { privacy: { excludeWorkspaces: ['/private'], includeRepositories: ['old'] }, other: 1 };
    const got = run(['--include-repository', 'robin', '--include-repository=loongsuite-pilot', '--include-repository', 'robin'], old);
    expect(got.status, got.stderr).toBe(0);
    expect(JSON.parse(got.raw)).toMatchObject({
      privacy: { excludeWorkspaces: ['/private'], includeRepositories: ['robin', 'loongsuite-pilot'] },
      other: 1,
    });
  });

  it('leaves the stored list unchanged when the option is omitted', () => {
    const old = { privacy: { includeRepositories: [] } };
    const got = run([], old);
    expect(got.status, got.stderr).toBe(0);
    expect(JSON.parse(got.raw)).toMatchObject(old);
  });

  it.each([
    ['--include-repositories', '["robin","loongsuite-pilot"]'],
    ['--include-repositories= [ "robin" , "loongsuite-pilot" ] '],
    ['--include-repositories', 'robin, loongsuite-pilot'],
    ['--include-repository=robin,loongsuite-pilot'],
  ])('accepts a single list argument: %j', (...args) => {
    const got = run(args);
    expect(got.status, got.stderr).toBe(0);
    expect(JSON.parse(got.raw).privacy.includeRepositories).toEqual(['robin', 'loongsuite-pilot']);
  });

  it('enables deny-all for an explicit empty JSON list', () => {
    const got = run(['--include-repositories', '[]'], { privacy: { includeRepositories: ['old'] } });
    expect(got.status, got.stderr).toBe(0);
    expect(JSON.parse(got.raw).privacy.includeRepositories).toEqual([]);
    expect(run(['--include-repositories', '[]'], undefined, false).status).toBe(1);
  });

  it('validates the list size and repository name length before installation', () => {
    for (const value of ['name'.repeat(129), Array.from({ length: 257 }, () => 'repo').join(',')]) {
      const got = run(['--include-repositories', value]);
      expect(got.status).toBe(1);
      expect(got.raw).toBeUndefined();
    }
  });

  it.each([
    ['--include-repository'],
    ['--include-repository', '--all-agents'],
    ['--include-repository=/tmp/repo'],
    ['--include-repository=owner/repo'],
    ['--include-repository=.'],
    ['--include-repositories'],
    ['--include-repositories', '--all-agents'],
    ['--include-repositories='],
    ['--include-repositories=robin,'],
    ['--include-repositories=robin,,pilot'],
    ['--include-repositories=["robin",]'],
    ['--include-repositories=[robin]'],
    ['--include-repositories=["robin"'],
    ['--include-repositories=["robin",null]'],
    ['--include-repositories=["robin",["pilot"]]'],
    ['--include-repositories=["robin","owner/repo"]'],
    ['--include-repositories=["$(exit 9)"]'],
  ].map(args => [args]))('rejects invalid options: %j', args => {
    const got = run(args);
    expect(got.status).toBe(1);
    expect(got.raw).toBeUndefined();
  });

  it('refuses an old runtime for a requested or existing allowlist', () => {
    const old = { privacy: { includeRepositories: ['old'] } };
    for (const got of [run(['--include-repository=robin'], old, false), run([], old, false)]) {
      expect(got.status).toBe(1);
      expect(got.stderr).toContain('selected Pilot package does not support');
      expect(got.raw).toBe(JSON.stringify(old));
    }
  });

  it('leaves invalid configuration and incompatible interception unchanged', () => {
    const old = { interceptor: { mode: 'all' } };
    for (const before of ['{broken', JSON.stringify(old)]) {
      const got = run(['--include-repository=robin'], before);
      expect(got.status).toBe(1);
      expect(got.raw).toBe(before);
    }
  });

  it('does not silently consume the install-only option during upgrade', () => {
    const got = run(['--include-repositories=[]'], undefined, true, 'upgrade');
    expect(got.status).toBe(1);
    expect(got.stderr).toContain('supported with install');
  });
});
