import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readInstalledGitCommit, readInstalledVersion } from '../../../src/utils/fs-utils.js';
import { expectsLocalUpdater, isSharedWindowsProgram, nativeProgramFiles, resolveProgramRoot } from '../../../src/utils/shared-program.js';

describe('shared Windows program', () => {
  const previousCache = process.env.LOONGSUITE_PILOT_CACHE_DIR;

  afterEach(() => {
    if (previousCache === undefined) delete process.env.LOONGSUITE_PILOT_CACHE_DIR;
    else process.env.LOONGSUITE_PILOT_CACHE_DIR = previousCache;
  });

  it('keeps a private install on its own updater', () => {
    const dir = 'C:\\Users\\alice\\.loongsuite-pilot';
    expect(isSharedWindowsProgram(dir, dir)).toBe(false);
    expect(expectsLocalUpdater({
      cacheDir: dir,
      dataDir: dir,
      autoUpdateEnabled: false,
      tamperProtection: true,
    })).toBe(true);
  });

  it('does not expect a per-account updater for the shared program', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-program-files-'));
    const previous = process.env.ProgramFiles;
    const previousNative = process.env.ProgramW6432;
    const previousProgramData = process.env.ProgramData;
    const programFiles = path.join(root, 'Program Files');
    const cache = path.join(programFiles, 'LoongSuitePilot');
    process.env.ProgramFiles = path.join(root, 'Program Files (x86)');
    process.env.ProgramW6432 = programFiles;
    process.env.ProgramData = root;
    try {
      const data = path.join(root, 'Users', 'alice', '.loongsuite-pilot');
      fs.mkdirSync(cache, { recursive: true });
      if (process.platform !== 'win32') {
        expect(isSharedWindowsProgram(cache, data)).toBe(false);
        return;
      }
      expect(nativeProgramFiles()).toBe(programFiles);
      expect(isSharedWindowsProgram(cache, data)).toBe(false);
      const answerDir = path.join(root, 'LoongSuitePilot');
      fs.mkdirSync(answerDir, { recursive: true });
      const answer = path.join(answerDir, 'allusers-answer.json');
      fs.writeFileSync(answer, '{"schema":1,"mode":"private"}\n');
      expect(isSharedWindowsProgram(cache, data)).toBe(false);
      fs.writeFileSync(answer, '{"schema":1,"mode":"allusers"}\n');
      expect(isSharedWindowsProgram(cache, data)).toBe(true);
      expect(isSharedWindowsProgram(cache, cache)).toBe(false);
      expect(expectsLocalUpdater({
        cacheDir: cache,
        dataDir: data,
        autoUpdateEnabled: true,
        tamperProtection: true,
      })).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = previous;
      if (previousNative === undefined) delete process.env.ProgramW6432;
      else process.env.ProgramW6432 = previousNative;
      if (previousProgramData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previousProgramData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads current from the cache when the account directory has none', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-data-'));
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-cache-'));
    try {
      delete process.env.LOONGSUITE_PILOT_CACHE_DIR;
      expect(resolveProgramRoot(dataDir)).toBe(dataDir);

      const versionName = '1.2.3_abc';
      const versionDir = path.join(cacheDir, 'versions', versionName);
      fs.mkdirSync(versionDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'current'), versionName);
      fs.writeFileSync(path.join(versionDir, 'VERSION'), 'version=1.2.3\ngit_commit=deadbeef\n');
      process.env.LOONGSUITE_PILOT_CACHE_DIR = cacheDir;

      expect(resolveProgramRoot(dataDir)).toBe(cacheDir);
      expect(readInstalledVersion(dataDir)).toBe('1.2.3');
      expect(readInstalledGitCommit(dataDir)).toBe('deadbeef');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
