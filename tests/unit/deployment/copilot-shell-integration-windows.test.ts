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
});
