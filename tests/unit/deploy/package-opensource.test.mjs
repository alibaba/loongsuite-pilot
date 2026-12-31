import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, it, onTestFinished } from 'vitest';

it.runIf(process.platform === 'darwin')('omits AppleDouble files and extended attributes from the release tarball', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pilot-package-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['deploy', 'dist', 'assets', 'scripts', 'compat']) mkdirSync(join(cwd, dir));
  const script = 'deploy/package-opensource.sh';
  copyFileSync(script, join(cwd, script));
  writeFileSync(join(cwd, 'package.json'), '{"version":"1.0.0"}');
  writeFileSync(join(cwd, 'dist/index.js'), 'example');
  execFileSync('/usr/bin/xattr', ['-w', 'org.loongsuite.test', 'value', 'dist/index.js'], { cwd });

  execFileSync('bash', [script, '--skip-build'], { cwd });
  // macOS tar can hide AppleDouble entries when listing an archive.
  const tar = gunzipSync(readFileSync(join(cwd, 'loongsuite-pilot.tar.gz'))).toString('latin1');
  expect(tar).toContain('loongsuite-pilot/dist/index.js');
  expect(tar).not.toContain('._index.js');
  expect(tar).not.toContain('LIBARCHIVE.xattr.');
});
