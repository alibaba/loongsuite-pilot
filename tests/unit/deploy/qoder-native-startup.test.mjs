import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HookWatchdog } from '../../../src/core/hook-watchdog.ts';

const installer = await fs.readFile(new URL('../../../deploy/installer-opensource.sh', import.meta.url), 'utf8');
const directories = [];
const extractFunction = name => {
  const start = installer.indexOf(`${name}() {`);
  const end = installer.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error(`Installer function missing: ${name}`);
  return installer.slice(start, end + 3);
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

describe('Qoder native startup installation', () => {
  it.each([
    ['qodercli', 'qodercli-rc'],
    ['qoderclicn', 'qoderclicn-rc'],
  ])('migrates %s without depending on the preload asset and preserves user configuration', async (command, targetId) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-qoder-native-install-'));
    directories.push(directory);
    const bin = path.join(directory, 'bin');
    const dataDir = path.join(directory, 'pilot');
    await fs.mkdir(bin);
    await fs.mkdir(path.join(dataDir, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(bin, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.writeFile(path.join(dataDir, 'hooks/qodercli-runtime-wrapper.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const rc = path.join(directory, '.bashrc');
    const legacyBlock = [
      'export BUN_OPTIONS="--preload=/third-party.mjs"',
      `export NOTE='# loongsuite-pilot BEGIN ${command}-intercept'`,
      `# loongsuite-pilot BEGIN ${command}-intercept`,
      `${command}() { BUN_OPTIONS="--preload=/old/pilot.mjs" command ${command} "$@"; }`,
      `# loongsuite-pilot END ${command}-intercept`,
      'alias custom=echo',
      '',
    ].join('\n');
    const bashProfile = path.join(directory, '.bash_profile');
    const damagedRc = path.join(directory, '.zshrc');
    const damagedBlock = legacyBlock.replace(`# loongsuite-pilot END ${command}-intercept\n`, '');
    await fs.writeFile(rc, legacyBlock);
    await fs.writeFile(bashProfile, legacyBlock);
    await fs.writeFile(damagedRc, damagedBlock);
    const script = [
      'set -e',
      'msg() { :; }',
      ...['_sed_inplace', '_qoder_rc_blocks_complete', '_qoder_rc_block_is_current', '_configure_qoder_rc',
        `remove_${command}_token_intercept`, `inject_${command}_token_intercept`].map(extractFunction),
      `inject_${command}_token_intercept`,
      `inject_${command}_token_intercept`,
    ].join('\n');
    const environment = { ...process.env, HOME: directory, SHELL: '/bin/bash', PATH: `${bin}:${process.env.PATH}`, DATA_DIR: dataDir };
    const result = spawnSync('bash', ['-c', script], { env: { ...environment, ALL_AGENTS: '1' }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const definition = HookWatchdog.interceptRcBlockDefs().find(entry => entry.id === targetId);
    for (const file of [rc, bashProfile]) {
      const content = await fs.readFile(file, 'utf8');
      expect(content).toContain(definition.blockFn(path.join(dataDir, 'hooks/qodercli-runtime-wrapper.sh')).trim());
      expect(content).not.toContain('EXPOSE_TOKEN_USAGE');
      expect(content).not.toContain('/old/pilot.mjs');
      expect(content).toContain('--preload=/third-party.mjs');
      expect(content).toContain(`export NOTE='# loongsuite-pilot BEGIN ${command}-intercept'`);
      expect(content).toContain('alias custom=echo');
      expect(content.split('\n').filter(line => line === `# loongsuite-pilot BEGIN ${command}-intercept`)).toHaveLength(1);
    }
    expect(await fs.readFile(damagedRc, 'utf8')).toBe(damagedBlock);

    const otherAgent = command === 'qodercli' ? 'qoder-cn' : 'qoder';
    const disabled = spawnSync('bash', ['-c', script], {
      env: { ...environment, ALL_AGENTS: '0', SELECTED_AGENTS: otherAgent },
      encoding: 'utf8',
    });
    expect(disabled.status, disabled.stderr).toBe(0);
    for (const file of [rc, bashProfile]) {
      const remaining = await fs.readFile(file, 'utf8');
      expect(remaining).not.toMatch(/^# loongsuite-pilot BEGIN /m);
      expect(remaining).toContain('--preload=/third-party.mjs');
      expect(remaining).toContain('alias custom=echo');
    }
    expect(await fs.readFile(damagedRc, 'utf8')).toBe(damagedBlock);
  });
});
