import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveHome } from '../utils/fs-utils.js';
import { readCopilotFile, writeCopilotFile } from './copilot-config-file.js';

const BEGIN = '# >>> loongsuite-pilot copilot otel >>>';
const END = '# <<< loongsuite-pilot copilot otel <<<';
const blockPattern = /\n?# >>> loongsuite-pilot copilot otel >>>[\s\S]*?# <<< loongsuite-pilot copilot otel <<<\n?/g;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function copilotShellBlock(dataDir: string, powershell = false): string {
  const dir = path.join(dataDir, 'state', 'copilot', 'otel');
  const marker = path.join(dataDir, 'state', 'copilot', 'otel-enabled');
  if (powershell) return `${BEGIN}
if ((Test-Path -LiteralPath ${psQuote(marker)}) -and -not $env:COPILOT_OTEL_FILE_EXPORTER_PATH -and -not $env:OTEL_EXPORTER_OTLP_ENDPOINT -and -not $env:COPILOT_OTEL_EXPORTER_TYPE -and -not $env:COPILOT_OTEL_ENABLED) {
  try {
    $pilotCopilotOtelDir = ${psQuote(dir)}
    [void][System.IO.Directory]::CreateDirectory($pilotCopilotOtelDir)
    $env:COPILOT_OTEL_FILE_EXPORTER_PATH = Join-Path $pilotCopilotOtelDir ("copilot-" + [guid]::NewGuid().ToString() + ".jsonl")
  } catch { }
}
${END}
`;
  return `${BEGIN}
if [ -f ${quote(marker)} ] && [ -z "\${COPILOT_OTEL_FILE_EXPORTER_PATH+x}" ] && [ -z "\${OTEL_EXPORTER_OTLP_ENDPOINT+x}" ] && [ -z "\${COPILOT_OTEL_EXPORTER_TYPE+x}" ] && [ -z "\${COPILOT_OTEL_ENABLED+x}" ]; then
  if (umask 077; mkdir -p ${quote(dir)}); then
    export COPILOT_OTEL_FILE_EXPORTER_PATH=${quote(dir)}/copilot-$(date -u +%Y%m%dT%H%M%S)-$$.jsonl
  fi
fi
${END}
`;
}

/**
 * Resolve the Documents folder that PowerShell derives `$PROFILE` from.
 * `[Environment]::GetFolderPath('MyDocuments')` returns the shell known folder,
 * which OneDrive Known Folder Move or folder redirection may relocate to e.g.
 * `%USERPROFILE%\OneDrive\Documents`. Writing the managed block to a hardcoded
 * `%USERPROFILE%\Documents` path would leave new terminals unaware of it, and
 * `needsCopilotShellIntegration()` would keep reading that same path and report
 * healthy, so the watchdog would never repair it.
 *
 * The lookup spawns powershell.exe, so the result is cached for the process
 * lifetime (the known folder does not change while the collector runs) and a
 * failed lookup is cached too, to keep watchdog health checks from spawning a
 * shell on every tick. Returns undefined on failure so callers fall back to the
 * classic `%USERPROFILE%\Documents` path.
 */
let documentsDirResolved = false;
let documentsDir: string | undefined;

function resolveWindowsDocumentsDir(): string | undefined {
  if (documentsDirResolved) return documentsDir;
  documentsDirResolved = true;
  documentsDir = undefined;
  try {
    const result = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle', 'Hidden',
      // Windows PowerShell 5.1 writes redirected stdout in the console OEM
      // code page (cp936 on zh-CN, cp437 on en-US), not UTF-8, while this spawn
      // decodes as utf8. A non-ASCII Documents path (Chinese user name, a
      // localized OneDrive folder) would then decode to U+FFFD and still pass
      // the single-line guard below, writing the profile into a garbled folder
      // PowerShell never loads while needs() reports healthy on the same garbled
      // path. Force the child to emit UTF-8 so both sides agree on the encoding.
      '-Command', "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetFolderPath('MyDocuments')",
    ], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
    if (result.error || result.status !== 0) return documentsDir;
    // PowerShell can emit a trailing newline; a multi-line answer is garbage.
    const output = (result.stdout ?? '').trim();
    if (output && !/[\r\n]/.test(output)) documentsDir = output;
  } catch {
    documentsDir = undefined;
  }
  return documentsDir;
}

/** Test-only: forget the cached known-folder lookup between cases. */
export function __resetCopilotShellProfileCacheForTests(): void {
  documentsDirResolved = false;
  documentsDir = undefined;
}

function profiles(homeDir?: string): string[] {
  if (process.platform !== 'win32') {
    const home = homeDir ?? resolveHome('~');
    return ['~/.bashrc', '~/.zshrc'].map(p => path.join(home, p.slice(2)));
  }
  // An explicit homeDir denotes a synthetic/redirected home (tests, embedded
  // harnesses): keep Documents nested under it instead of querying the real
  // user's known folder. Production callers omit it and get the known folder.
  if (homeDir) {
    return [
      path.join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    ];
  }
  const home = resolveHome('~');
  const documents = resolveWindowsDocumentsDir() ?? path.join(home, 'Documents');
  return [
    path.join(documents, 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    path.join(documents, 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
  ];
}

/** Profile paths written by install/needs/remove — exposed for diagnostics and tests. */
export function copilotShellProfiles(homeDir?: string): string[] {
  return profiles(homeDir);
}
export async function installCopilotShellIntegration(dataDir: string, homeDir?: string): Promise<void> {
  // Windows support: write the marker and inject the PowerShell-profile block
  // so terminal (PowerShell) Copilot sessions export native OTel to the pilot
  // data dir. GUI-launched VS Code sessions won't see the env var unless VS
  // Code is started from an integrated/external PowerShell that has it.
  const isWin = process.platform === 'win32';
  const dir = path.join(dataDir, 'state', 'copilot');
  await fs.mkdir(path.join(dir, 'otel'), { recursive: true, mode: isWin ? undefined : 0o700 });
  await fs.writeFile(path.join(dir, 'otel-enabled'), '', isWin ? undefined : { mode: 0o600 });
  for (const profile of profiles(homeDir)) {
    const snapshot = await readCopilotFile(profile);
    const next = snapshot.content.replace(blockPattern, '\n').replace(/\n*$/, '\n') + copilotShellBlock(dataDir, isWin);
    // A brand-new Windows profile must carry a UTF-8 BOM: Windows PowerShell
    // 5.1 reads a BOM-less file as the ANSI code page, so a block containing a
    // non-ASCII data dir (e.g. a Chinese user name) would be misinterpreted and
    // never set the exporter path. Existing files keep whatever encoding they
    // already had (UTF-16LE from Out-File/`>`, UTF-8 with/without BOM).
    const encoding = isWin && !snapshot.exists ? 'utf8-bom' : snapshot.encoding;
    await writeCopilotFile(snapshot, next, encoding);
  }
}
export async function needsCopilotShellIntegration(dataDir: string, homeDir?: string): Promise<boolean> {
  try {
    await fs.access(path.join(dataDir, 'state', 'copilot', 'otel-enabled'));
    for (const profile of profiles(homeDir)) {
      // BOM-aware: a UTF-16LE Windows PowerShell profile would otherwise
      // decode as utf8 here and read as never containing the block.
      const snapshot = await readCopilotFile(profile).catch(() => ({ exists: false as const, content: '' }));
      if (!snapshot.content.includes(copilotShellBlock(dataDir, process.platform === 'win32'))) return true;
    }
    return false;
  } catch { return true; }
}
export async function removeCopilotShellIntegration(dataDir: string, homeDir?: string): Promise<void> {
  await fs.rm(path.join(dataDir, 'state', 'copilot', 'otel-enabled'), { force: true });
  for (const profile of profiles(homeDir)) {
    try {
      const snapshot = await readCopilotFile(profile);
      if (snapshot.exists) await writeCopilotFile(snapshot, snapshot.content.replace(blockPattern, '\n'));
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
