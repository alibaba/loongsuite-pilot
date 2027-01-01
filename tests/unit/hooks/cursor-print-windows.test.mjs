// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const print = fileURLToPath(new URL('../../../assets/hooks/cursor/print.mjs', import.meta.url));

describe('Cursor CLI Windows launcher', () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor print-')); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function run(args, search = `"${home}"`) {
    // Exercise the Windows branch in a separate process on Unix CI too.
    const preload = process.platform === 'win32' ? [] : [
      '--import', 'data:text/javascript,' + encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'win32' })"),
    ];
    return spawnSync(process.execPath, [...preload, print, ...args], {
      cwd: home, env: { HOME: home, PATH: search, LOONGSUITE_PILOT_DATA_DIR: home },
      encoding: 'utf8', timeout: 10_000,
    });
  }

  it('rejects a broken shim without invoking a shell', () => {
    fs.writeFileSync(path.join(home, 'cursor-agent.cmd'), '@exit /b 91');
    expect(run(['prompt']).status).toBe(127);
  });

  it('launches the latest complete installation without shell expansion', () => {
    fs.writeFileSync(path.join(home, 'cursor-agent.cmd'), '@exit /b 91');
    const versions = path.join(home, 'versions');
    const active = path.join(versions, '2026.12.23-045d656');
    fs.mkdirSync(active, { recursive: true });
    fs.mkdirSync(path.join(versions, '2026.12.24-00-01-02-abcdef0'));
    const node = path.join(active, 'node.exe');
    if (process.platform === 'win32') fs.copyFileSync(process.execPath, node);
    else fs.symlinkSync(process.execPath, node);
    const older = path.join(versions, '2026.9.9-abc123');
    fs.mkdirSync(older);
    fs.writeFileSync(path.join(older, 'index.js'), 'process.exit(18)');
    fs.writeFileSync(path.join(older, 'node.exe'), '');
    fs.writeFileSync(path.join(active, 'index.js'), `
      process.stdout.write(JSON.stringify([process.env.CURSOR_INVOKED_AS, process.env.CURSOR_EMIT_MODEL_CALL_USAGE, ...process.argv.slice(2)]));
      process.exitCode = 17;
    `);
    const args = ['--resume', 'session', 'a "quoted" prompt & %PATH% | ! ^ < >', 'trailing slash\\'];
    const later = path.join(home, 'later');
    fs.mkdirSync(later);
    fs.writeFileSync(path.join(later, 'cursor-agent.exe'), '');
    const result = run(args, `"${home}";${later}`);
    expect(result.status, result.error?.message ?? result.stderr).toBe(17);
    expect(JSON.parse(result.stdout)).toEqual(['cursor-agent.cmd', '1', '--print', '--output-format', 'stream-json', ...args]);
  });
});
