import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import {
  installCopilotShellIntegration,
  needsCopilotShellIntegration,
  removeCopilotShellIntegration,
  copilotShellBlock,
  copilotShellProfiles,
  __resetCopilotShellProfileCacheForTests,
} from '../../../src/deployment/copilot-shell-integration.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawnSync: vi.fn(),
}));

const logged = vi.hoisted(() => ({
  error: [] as Array<{ msg: string; fields?: unknown }>,
  warn: [] as Array<{ msg: string; fields?: unknown }>,
}));
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    error: (msg: string, fields?: unknown) => { logged.error.push({ msg, fields }); },
    warn: (msg: string, fields?: unknown) => { logged.warn.push({ msg, fields }); },
    info: () => {},
    debug: () => {},
  }),
}));

let tempHome = '';
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => tempHome,
}));

const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;

describe('Copilot native telemetry shell activation on Windows', () => {
  let platform: ReturnType<typeof vi.spyOn>;
  let data: string;
  let redirectedDocuments: string;

  beforeEach(async () => {
    __resetCopilotShellProfileCacheForTests();
    spawnSyncMock.mockReset();
    logged.error.length = 0;
    logged.warn.length = 0;
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-win-home-'));
    data = path.join(tempHome, 'pilot data');
    // Simulate a OneDrive Known Folder Move: Documents lives under
    // %USERPROFILE%\OneDrive\Documents, not %USERPROFILE%\Documents.
    redirectedDocuments = path.join(tempHome, 'OneDrive', 'Documents');
    await fs.mkdir(redirectedDocuments, { recursive: true });
    platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  afterEach(async () => {
    platform.mockRestore();
    spawnSyncMock.mockReset();
    __resetCopilotShellProfileCacheForTests();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  function knownFolderAnswer(value: string | Error): void {
    if (value instanceof Error) {
      spawnSyncMock.mockImplementation(() => { throw value; });
      return;
    }
    spawnSyncMock.mockReturnValue({ status: 0, stdout: `${value}\r\n`, stderr: '', error: undefined });
  }

  function lastSpawnArgs(): string[] {
    const calls = spawnSyncMock.mock.calls;
    return calls[calls.length - 1]![1] as string[];
  }

  it('writes the profile block into the Documents known folder PowerShell actually loads', async () => {
    knownFolderAnswer(redirectedDocuments);
    await installCopilotShellIntegration(data);

    const profiles = copilotShellProfiles();
    expect(profiles).toEqual([
      path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(redirectedDocuments, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    ]);
    for (const profile of profiles) {
      expect(await fs.readFile(profile, 'utf8')).toContain(copilotShellBlock(data, true));
      // A brand-new Windows profile must carry a UTF-8 BOM; PowerShell 5.1
      // reads a BOM-less file as ANSI, which would corrupt a non-ASCII block.
      expect((await fs.readFile(profile)).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    }
    // The classic %USERPROFILE%\Documents location stays untouched.
    await expect(fs.access(path.join(tempHome, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')))
      .rejects.toThrow();
    expect(await needsCopilotShellIntegration(data)).toBe(false);

    // The known-folder lookup is cached: one spawn per process, not per check.
    spawnSyncMock.mockClear();
    expect(await needsCopilotShellIntegration(data)).toBe(false);
    expect(spawnSyncMock).not.toHaveBeenCalled();

    await removeCopilotShellIntegration(data);
    for (const profile of profiles) {
      expect(await fs.readFile(profile, 'utf8')).not.toContain(copilotShellBlock(data, true));
    }
    expect(await needsCopilotShellIntegration(data)).toBe(true);
  });

  it('repairs a profile whose block disappeared from the redirected Documents folder', async () => {
    knownFolderAnswer(redirectedDocuments);
    await installCopilotShellIntegration(data);
    const target = path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    await fs.writeFile(target, '# user scratch\n', 'utf8');

    expect(await needsCopilotShellIntegration(data)).toBe(true);
    await installCopilotShellIntegration(data);
    const repaired = await fs.readFile(target, 'utf8');
    expect(repaired).toContain('# user scratch');
    expect(repaired).toContain(copilotShellBlock(data, true));
    expect(await needsCopilotShellIntegration(data)).toBe(false);
  });

  it('falls back to %USERPROFILE%\\Documents when the known-folder lookup fails', async () => {
    knownFolderAnswer(new Error('powershell.exe unavailable'));

    const profiles = copilotShellProfiles();
    expect(profiles).toEqual([
      path.join(tempHome, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(tempHome, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    ]);
    await installCopilotShellIntegration(data);
    for (const profile of profiles) {
      expect(await fs.readFile(profile, 'utf8')).toContain(copilotShellBlock(data, true));
    }
    expect(await needsCopilotShellIntegration(data)).toBe(false);
  });

  it('falls back when the lookup exits non-zero or returns unusable output', async () => {
    spawnSyncMock.mockReturnValue({ status: 1, stdout: '', stderr: 'boom', error: undefined });
    expect(copilotShellProfiles()).toEqual([
      path.join(tempHome, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(tempHome, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    ]);

    __resetCopilotShellProfileCacheForTests();
    spawnSyncMock.mockReturnValue({ status: 0, stdout: 'line one\r\nline two\r\n', stderr: '', error: undefined });
    expect(copilotShellProfiles()[0]).toBe(
      path.join(tempHome, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    );
  });

  it('keeps explicit homeDir scoped to the given home instead of querying the real known folder', () => {
    // Used by tests/embedded harnesses: must never spawn powershell.exe or
    // touch the developer's real profile.
    expect(copilotShellProfiles(tempHome)).toEqual([
      path.join(tempHome, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(tempHome, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    ]);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('forces UTF-8 stdout in the known-folder lookup so non-ASCII paths survive decoding', async () => {
    // Windows PowerShell 5.1 emits redirected stdout in the console OEM code
    // page; without forcing UTF-8 a Documents path like C:\Users\张三\Documents
    // decodes to U+FFFD and install writes the profile into a garbled folder
    // that PowerShell never loads.
    const chineseDocuments = path.join(tempHome, '张三', 'OneDrive', 'Documents');
    await fs.mkdir(chineseDocuments, { recursive: true });
    knownFolderAnswer(chineseDocuments);

    expect(copilotShellProfiles()[0]).toBe(
      path.join(chineseDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    );
    const args = lastSpawnArgs();
    expect(args).toContain('[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetFolderPath(\'MyDocuments\')');
  });

  it('preserves a UTF-16LE profile and its BOM across install and remove', async () => {
    knownFolderAnswer(redirectedDocuments);
    const target = path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    await fs.mkdir(path.dirname(target), { recursive: true });
    const userContent = '# 用户自定义\nSet-Alias ll Get-ChildItem\n';
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(userContent, 'utf16le')]);
    await fs.writeFile(target, utf16le);

    await installCopilotShellIntegration(data);
    const installed = await fs.readFile(target);
    expect(installed.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    const decoded = installed.toString('utf16le', 2);
    expect(decoded.startsWith(userContent)).toBe(true);
    expect(decoded).toContain(copilotShellBlock(data, true));
    expect(await needsCopilotShellIntegration(data)).toBe(false);

    await removeCopilotShellIntegration(data);
    const restored = await fs.readFile(target);
    expect(restored).toEqual(utf16le);
  });

  it('keeps a UTF-16LE profile where the block already exists idempotent', async () => {
    knownFolderAnswer(redirectedDocuments);
    const target = path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('', 'utf16le'),
    ]));
    await installCopilotShellIntegration(data);
    const once = await fs.readFile(target);
    await installCopilotShellIntegration(data);
    expect(await fs.readFile(target)).toEqual(once);
    const decoded = once.toString('utf16le', 2);
    expect(decoded.match(/# >>>/g)).toHaveLength(1);
  });

  it('upgrades an existing ASCII-only BOM-less profile to BOM-marked UTF-8 when the data path is non-ASCII', async () => {
    // Windows PowerShell 5.1 reads a BOM-less profile as the ANSI code page:
    // writing the block for a Chinese data dir as BOM-less UTF-8 would garble
    // the exporter path there, while a utf8 read-back would report healthy.
    knownFolderAnswer(redirectedDocuments);
    const chineseData = path.join(tempHome, '张三', 'pilot data');
    const target = path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    await fs.mkdir(path.dirname(target), { recursive: true });
    const asciiUserContent = '# my profile\nSet-Alias ll Get-ChildItem\n';
    await fs.writeFile(target, Buffer.from(asciiUserContent, 'ascii'));

    expect(await needsCopilotShellIntegration(chineseData)).toBe(true);
    await installCopilotShellIntegration(chineseData);

    const installed = await fs.readFile(target);
    expect(installed.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = installed.toString('utf8');
    expect(text.startsWith(`\uFEFF${asciiUserContent}`)).toBe(true);
    expect(text).toContain(copilotShellBlock(chineseData, true));
    expect(await needsCopilotShellIntegration(chineseData)).toBe(false);

    await removeCopilotShellIntegration(chineseData);
    const restored = await fs.readFile(target);
    expect(restored.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(restored.toString('utf8')).toContain(asciiUserContent);
    expect(restored.toString('utf8')).not.toContain('# >>>');
  });

  it('leaves an existing Windows-1252 profile byte-for-byte unchanged and reports the unsupported encoding', async () => {
    knownFolderAnswer(redirectedDocuments);
    const target = path.join(redirectedDocuments, 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
    await fs.mkdir(path.dirname(target), { recursive: true });
    // `é` is 0xE9 in Windows-1252 and invalid UTF-8: decoding as utf8 would
    // produce U+FFFD and rewriting would destroy the user's bytes for good.
    const windows1252 = Buffer.concat([
      Buffer.from('# caf', 'ascii'),
      Buffer.from([0xe9]),
      Buffer.from('\r\nSet-Alias ll Get-ChildItem\r\n', 'ascii'),
    ]);
    await fs.writeFile(target, windows1252);

    expect(await needsCopilotShellIntegration(data)).toBe(true);
    await expect(installCopilotShellIntegration(data)).rejects.toThrow(/Unsupported legacy ANSI encoding/);

    expect(await fs.readFile(target)).toEqual(windows1252);
    expect(logged.error.some(e => e.msg.includes('original file preserved'))).toBe(true);
    // Still unhealthy: the deployment must not look healthy while the profile
    // was refused, so the operator sees it through the watchdog/deploy log.
    expect(await needsCopilotShellIntegration(data)).toBe(true);

    // Removing the integration must not touch the legacy file either.
    await removeCopilotShellIntegration(data);
    expect(await fs.readFile(target)).toEqual(windows1252);
  });
});
