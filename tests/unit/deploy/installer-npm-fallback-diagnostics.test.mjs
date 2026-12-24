/**
 * The npm fallback must not answer "why did the install fail?" with the path to
 * the log that holds the answer.
 *
 * Symptom this pins (issue #465): `run_npm install ... 2>&1 | tail -1` kept only
 * npm's final line, which is `npm ERR! /home/<user>/.npm/_logs/<ts>-debug-0.log`.
 * The actionable cause (`gyp ERR! stack Error: not found: make`) lived inside
 * that file, and the caller then reported the whole failure as
 * "hook script deployment failed" even though no hook step had run.
 *
 * Rule: keep the full npm output under the data dir, print the log path plus the
 * actionable lines, classify the common causes, and let the caller name the
 * stage that actually failed.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const sh = readFileSync(resolve('deploy', 'installer-opensource.sh'), 'utf8');
const ps1 = readFileSync(resolve('deploy', 'installer-opensource.ps1'), 'utf8');

const SECTION = '\n# ============================================================';
const powershell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const hasPowerShell = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']).status === 0;

/** Body of `name() { ... }` up to the next top-level section header. */
function shFn(name) {
  const start = sh.indexOf(`${name}() {`);
  expect(start, `${name} not found`).toBeGreaterThan(-1);
  const end = sh.indexOf(SECTION, start + 1);
  return end > start ? sh.slice(start, end) : sh.slice(start);
}

/** Body of `function Print-NpmFallbackHint { ... }` up to the next section header. */
function psHintFn() {
  const start = ps1.indexOf('function Print-NpmFallbackHint {');
  expect(start, 'Print-NpmFallbackHint not found').toBeGreaterThan(-1);
  const end = ps1.indexOf(SECTION, start + 1);
  return end > start ? ps1.slice(start, end) : ps1.slice(start);
}

/** Run the real Bash hint classifier against a synthetic npm log. */
function hintForBashLog(logText) {
  const dir = mkdtempSync(resolve(tmpdir(), 'pilot-npm-hint-'));
  try {
    const logPath = resolve(dir, 'npm.log');
    writeFileSync(logPath, logText);
    const script = [
      'msg() { printf "%s\\n" "$2"; }',
      shFn('print_npm_fallback_hint').replace(/\r\n?/g, '\n'),
      'print_npm_fallback_hint "$1"',
    ].join('\n');
    const result = spawnSync('bash', ['-c', script, 'installer-test', logPath], { encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run the real PowerShell hint classifier against a synthetic npm log. */
function hintForPowerShellLog(logText) {
  const dir = mkdtempSync(resolve(tmpdir(), 'pilot-npm-hint-ps-'));
  try {
    const logPath = resolve(dir, 'npm.log');
    const scriptPath = resolve(dir, 'hint.ps1');
    writeFileSync(logPath, logText);
    // Windows PowerShell 5.1 decodes a BOM-less file as ANSI, which mangles the
    // Chinese Msg strings and can swallow the closing quotes. Keep the BOM.
    writeFileSync(scriptPath, '\ufeff' + [
      'function Msg { param($zh, $en) Write-Output $en }',
      psHintFn().replace(/\r\n?/g, '\n'),
      'Print-NpmFallbackHint -LogPath $env:PILOT_TEST_NPM_LOG',
    ].join('\n'));
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      encoding: 'utf8',
      env: { ...process.env, PILOT_TEST_NPM_LOG: logPath },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Review feedback on #506: an npm error log routinely contains the registry
// URL (HTTP responses, tarball URLs, cache paths). The hostname alone says
// nothing about connectivity, so only transport-level errors may select the
// "unreachable or timing out" hint.
const REGISTRY_URL_LOGS = {
  'HTTP 403': [
    'npm error code E403',
    'npm error 403 Forbidden - GET https://registry.npmjs.org/example',
  ].join('\n'),
  'ENOSPC with a tarball URL': [
    'npm error code ENOSPC',
    "npm error nospc ENOSPC: no space left on device, open '/home/dev/.npm/_cacache/tmp/abc'",
    'npm error tarball https://registry.npmjs.org/sqlite3/-/sqlite3-5.1.7.tgz',
  ].join('\n'),
};
const ETIMEDOUT_LOG = [
  'npm error code ETIMEDOUT',
  'npm error network request to https://registry.npmjs.org/sqlite3/-/sqlite3-5.1.7.tgz failed, reason: connect ETIMEDOUT 104.16.0.35:443',
].join('\n');

describe('installer npm fallback keeps the real error (issue #465)', () => {
  it('captures the whole npm output instead of the last line', () => {
    const body = shFn('deploy_package');

    expect(body).not.toMatch(/--no-optional 2>&1 \| tail -1/);
    expect(body).toContain('npm_log="$(npm_fallback_log_path)"');
    expect(body).toContain('run_npm install --production --no-optional) >"$npm_log" 2>&1');
    expect(body).toContain('report_npm_fallback_diagnostics "$npm_log"');
  });

  it('writes the npm log under the data directory', () => {
    const logPath = shFn('npm_fallback_log_path');

    expect(logPath).toContain('local log_dir="$DATA_DIR/logs"');
    expect(logPath).toContain('install-npm-%s.log');
    // An unwritable data dir must not cost the install its only diagnosis.
    expect(logPath).toContain('${TMPDIR:-/tmp}');
  });

  it('prints the log path plus an ERR-filtered excerpt', () => {
    const report = shFn('report_npm_fallback_diagnostics');

    expect(report).toContain('Full npm output');
    expect(report).toContain('npm (ERR|WARN)!|npm (error|warn)|gyp (ERR|WARN)!|ERR!');
    expect(report).toContain('tail -n 30');
    // No ERR-matching line means the filter found nothing usable; the raw tail is
    // then better than silence.
    expect(report).toContain('Last 30 lines of output');
    expect(report).toContain('print_npm_fallback_hint');
  });

  it('classifies the common failures from the issue', () => {
    const hint = shFn('print_npm_fallback_hint');

    expect(hint).toContain('not found: (make|g\\+\\+|gcc|c\\+\\+|cc1plus)');
    expect(hint).toContain('No module named');
    expect(hint).toContain('distutils');
    expect(hint).toContain('Python\\.h');
    expect(hint).toContain('ETIMEDOUT');
    expect(hint).toContain('EACCES');
    expect(hint).toContain('ENOSPC');
  });

  it('does not select the network hint from a registry hostname in either helper', () => {
    for (const [name, hint] of [['bash', shFn('print_npm_fallback_hint')], ['PowerShell', psHintFn()]]) {
      expect(hint, name).not.toContain('registry\\.npmjs\\.org');
      expect(hint, name).toContain('ETIMEDOUT');
    }
  });

  it('does not blame an unreachable registry for an HTTP 403 or ENOSPC log that mentions the registry URL', () => {
    for (const [name, log] of Object.entries(REGISTRY_URL_LOGS)) {
      expect(hintForBashLog(log), `bash ${name}`).not.toMatch(/unreachable or timing out/i);
      if (hasPowerShell) {
        expect(hintForPowerShellLog(log), `PowerShell ${name}`).not.toMatch(/unreachable or timing out/i);
      }
    }
  });

  it('still classifies the real cause (ENOSPC / ETIMEDOUT), not a URL seen in the log', () => {
    expect(hintForBashLog(REGISTRY_URL_LOGS['ENOSPC with a tarball URL'])).toMatch(/out of disk space/i);
    expect(hintForBashLog(ETIMEDOUT_LOG)).toMatch(/unreachable or timing out/i);
    if (hasPowerShell) {
      expect(hintForPowerShellLog(REGISTRY_URL_LOGS['ENOSPC with a tarball URL'])).toMatch(/out of disk space/i);
      expect(hintForPowerShellLog(ETIMEDOUT_LOG)).toMatch(/unreachable or timing out/i);
    }
  });

  it('names the failing stage instead of blaming hooks', () => {
    const body = shFn('deploy_package');
    const npmFailAt = body.indexOf('Dependency installation failed');

    expect(npmFailAt).toBeGreaterThan(-1);
    expect(body.slice(0, npmFailAt)).toContain('DEPLOY_FAILED_STAGE="dependencies"');
    // Both postinstall outcomes (exit code and partial asset trees) are hook failures.
    expect(body.match(/DEPLOY_FAILED_STAGE="hooks"/g)?.length).toBe(2);
    expect(body).toContain('DEPLOY_FAILED_STAGE="files"');

    const label = shFn('deploy_failure_label');
    expect(label).toContain('dependencies)');
    expect(label).toContain('hooks)');
    expect(label).toContain('files)');
  });

  it('reports the real stage from install and upgrade', () => {
    const install = shFn('cmd_install');
    expect(install).toContain('deploy_failure_label');
    expect(install).toContain('${deploy_reason_zh}');
    expect(install).toContain('${deploy_reason_en}');
    expect(install.toLowerCase()).not.toContain('aborted: hook script deployment failed');

    const upgrade = shFn('cmd_upgrade');
    expect(upgrade).toContain('deploy_failure_label');
    expect(upgrade).toContain('${deploy_reason_en}');
    expect(upgrade).not.toContain('deploy/dependency error');
  });

  it('keeps npm output on disk in the Windows installer too', () => {
    const start = ps1.indexOf('function Deploy-Package {');
    expect(start).toBeGreaterThan(-1);
    const end = ps1.indexOf(SECTION, start + 1);
    const body = ps1.slice(start, end);

    expect(body).not.toMatch(/Select-Object -Last 1/);
    expect(body).toContain('install-npm-');
    expect(body).toContain('Full npm output');
    expect(body).toContain('Print-NpmFallbackHint');

    const hint = psHintFn();
    expect(hint).toContain('Build Tools');
    expect(hint).toContain('distutils');
    expect(hint).toContain('EAI_AGAIN');
  });
});
