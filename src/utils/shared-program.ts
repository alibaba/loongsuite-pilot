import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveHome } from './fs-utils.js';

/** Answer file written by install -Scope AllUsers. `mode` is `allusers`. */
const ALLUSERS_ANSWER_FILE = 'allusers-answer.json';

/** Cache the collector was launched with. Falls back to the data dir for a private install. */
export function resolveCacheDir(dataDir: string): string {
  return resolveHome(process.env.LOONGSUITE_PILOT_CACHE_DIR || dataDir);
}

/**
 * Directory that holds `current`, `previous`, and `versions`.
 * A private install keeps them next to the data dir. A shared program keeps them in the cache.
 */
export function resolveProgramRoot(dataDir: string): string {
  return resolveCacheDir(dataDir);
}

/** Program Files directory for the shared program. */
export function nativeProgramFiles(): string | undefined {
  return process.env.ProgramW6432 || process.env.ProgramFiles;
}

/**
 * True when cacheDir is the AllUsers program: Program Files\LoongSuitePilot,
 * separate from dataDir, and the AllUsers answer has mode allusers.
 */
export function isSharedWindowsProgram(cacheDir: string, dataDir: string): boolean {
  if (process.platform !== 'win32') return false;
  const programFiles = nativeProgramFiles();
  if (!programFiles || !cacheDir || !dataDir) return false;
  const normalize = (value: string) => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase();
  if (normalize(cacheDir) === normalize(dataDir)) return false;
  if (normalize(cacheDir) !== normalize(path.join(programFiles, 'LoongSuitePilot'))) return false;
  return isAllUsersAnswer();
}

function allUsersAnswerPath(): string | undefined {
  const base = process.env.ProgramData || process.env.ALLUSERSPROFILE;
  if (!base) return undefined;
  return path.join(base, 'LoongSuitePilot', ALLUSERS_ANSWER_FILE);
}

function isAllUsersAnswer(): boolean {
  const answerPath = allUsersAnswerPath();
  if (!answerPath) return false;
  try {
    const raw = fs.readFileSync(answerPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as { mode?: string };
    return parsed.mode === 'allusers';
  } catch {
    return false;
  }
}

/** A shared program has one administrator updater. This account does not run another. */
export function expectsLocalUpdater(options: {
  cacheDir: string;
  dataDir: string;
  autoUpdateEnabled: boolean;
  tamperProtection: boolean;
}): boolean {
  if (isSharedWindowsProgram(options.cacheDir, options.dataDir)) return false;
  return options.autoUpdateEnabled || options.tamperProtection;
}
