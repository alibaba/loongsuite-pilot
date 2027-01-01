import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveHome } from '../utils/fs-utils.js';
import { createLogger } from '../utils/logger.js';
import { readCopilotFile, unsupportedEncodingError, writeCopilotFile } from './copilot-config-file.js';

const logger = createLogger('CopilotShellIntegration');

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
  const errors: string[] = [];
  for (const profile of profiles(homeDir)) {
    try {
      await installProfile(profile, dataDir, isWin);
    } catch (err) {
      logger.error('copilot shell profile not updated; original file preserved', {
        profile,
        error: String(err),
      });
      errors.push(String(err));
    }
  }
  if (errors.length) {
    throw new Error(errors.length === 1 ? errors[0]! : errors.join('; '));
  }
}

async function installProfile(profile: string, dataDir: string, isWin: boolean): Promise<void> {
  const snapshot = await readCopilotFile(profile);
  // A BOM-less legacy ANSI profile (e.g. Windows-1252) cannot be decoded
  // losslessly. Leave it byte-for-byte untouched and report the unsupported
  // encoding instead of rewriting it with U+FFFD replacements.
  if (snapshot.unsupportedEncoding) throw unsupportedEncodingError(profile);
  const next = snapshot.content.replace(blockPattern, '\n').replace(/\n*$/, '\n') + copilotShellBlock(dataDir, isWin);
  // Windows PowerShell 5.1 reads a BOM-less file using the active ANSI code
  // page, so a block that contains a non-ASCII data dir (e.g. a Chinese user
  // name) would be garbled there and never set the exporter path -- while
  // needs() reading the same bytes as UTF-8 would report healthy. A brand-new
  // profile and an existing ASCII-only (or valid UTF-8) BOM-less profile are
  // therefore written with a UTF-8 BOM. Existing UTF-16LE / UTF-16BE /
  // BOM-marked UTF-8 files keep the encoding they already had.
  const encoding = isWin && snapshot.encoding === 'utf8' ? 'utf8-bom' : snapshot.encoding;
  await writeCopilotFile(snapshot, next, encoding);
}

export async function needsCopilotShellIntegration(dataDir: string, homeDir?: string): Promise<boolean> {
  try {
    await fs.access(path.join(dataDir, 'state', 'copilot', 'otel-enabled'));
    for (const profile of profiles(homeDir)) {
      // BOM-aware: a UTF-16LE Windows PowerShell profile would otherwise
      // decode as utf8 here and read as never containing the block.
      const snapshot = await readCopilotFile(profile).catch(() => undefined);
      if (!snapshot) return true;
      // A lossy decoding can never prove the block is present and loadable;
      // report unhealthy so the unsupported encoding stays visible instead of
      // being masked as a healthy deployment.
      if (snapshot.unsupportedEncoding) return true;
      const block = copilotShellBlock(dataDir, process.platform === 'win32');
      if (!snapshot.content.includes(block)) return true;
      // A BOM-less profile is read by Windows PowerShell 5.1 as the ANSI code
      // page: a block containing a non-ASCII data dir would be garbled there
      // even though this utf8 read finds the exact text. Report unhealthy so
      // install() upgrades the profile to BOM-marked UTF-8.
      if (process.platform === 'win32' && snapshot.encoding === 'utf8' && /[^\x00-\x7f]/.test(block)) {
        return true;
      }
    }
    return false;
  } catch { return true; }
}

export async function removeCopilotShellIntegration(dataDir: string, homeDir?: string): Promise<void> {
  await fs.rm(path.join(dataDir, 'state', 'copilot', 'otel-enabled'), { force: true });
  for (const profile of profiles(homeDir)) {
    try {
      const snapshot = await readCopilotFile(profile);
      if (!snapshot.exists) continue;
      // The block was never injected into an unsupported-encoding file, so
      // there is nothing to strip: leave those bytes untouched.
      if (snapshot.unsupportedEncoding) {
        logger.warn('copilot shell profile left unchanged (unsupported legacy encoding)', { profile });
        continue;
      }
      await writeCopilotFile(snapshot, snapshot.content.replace(blockPattern, '\n'));
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
