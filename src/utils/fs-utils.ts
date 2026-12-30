import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

/**
 * Returns whether `path` exists and is a regular file.
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    const st = await fsp.stat(path);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Returns whether `path` exists and is a directory.
 */
export async function directoryExists(path: string): Promise<boolean> {
  try {
    const st = await fsp.stat(path);
    return st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Reads and parses JSON from a file. Returns `null` on missing file or parse errors.
 * Strict configuration callers only accept an object and ignore ENOENT, not
 * invalid JSON or permission errors.
 *
 * A leading UTF-8 BOM is stripped before parsing. `JSON.parse` rejects it, and
 * because this function swallows parse errors a BOM would silently degrade to
 * "file absent" — i.e. deployment state or config reverting to defaults rather
 * than failing loudly. Windows produces BOMs routinely: PowerShell 5.1's
 * `Set-Content -Encoding UTF8` always writes one (there is no utf8NoBOM before
 * PowerShell 6), and so does Notepad. Both touch files we read here
 * (`deployed-agents.json`, `config.json`).
 */
export async function readJsonFile<T>(path: string, strict = false): Promise<T | null> {
  try {
    const text = await fsp.readFile(path, 'utf8');
    const value = JSON.parse(text.replace(/^\uFEFF/, '')) as T;
    if (strict && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error('expected a JSON object');
    return value;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // JSON syntax errors in new Node versions may include the file contents.
      throw new Error('Pilot configuration could not be read as a JSON object');
    }
    return null;
  }
}

export type TextFileEncoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be';

export type ExpectedFileState =
  | { exists: false }
  | { exists: true; content: string; encoding?: TextFileEncoding };

export interface AtomicTextWriteOptions {
  /**
   * Optional optimistic concurrency guard. The write is rejected when the
   * target no longer matches the content observed by the caller.
   */
  expected?: ExpectedFileState;
  /**
   * Optional one-time backup path. Existing backups are never overwritten.
   * Only applies when the expected target already exists.
   */
  backupPath?: string;
  /** Optional permissions for the newly-created temporary file. */
  mode?: number;
  /** Retain an existing user file's exact mode, without applying umask again. */
  preserveMode?: boolean;
  /**
   * Text encoding for the written bytes. Defaults to utf8. The BOM-marked
   * variants exist for Windows PowerShell profiles, which are routinely
   * UTF-16LE and must keep their encoding on write-back.
   */
  encoding?: TextFileEncoding;
}

export function decodeAtomicText(buffer: Buffer, encoding: TextFileEncoding = 'utf8'): string {
  if (encoding === 'utf16le') return buffer.length >= 2 ? buffer.toString('utf16le', 2) : '';
  if (encoding === 'utf16be') {
    const swapped = Buffer.from(buffer.subarray(buffer.length >= 2 ? 2 : 0));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buffer.toString('utf8');
}

export function encodeAtomicText(text: string, encoding: TextFileEncoding = 'utf8'): Buffer {
  if (encoding === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  if (encoding === 'utf16be') {
    const body = Buffer.from(text, 'utf16le');
    body.swap16();
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
  }
  if (encoding === 'utf8-bom') {
    // The BOM may already be part of the text when a caller preserves it in
    // the decoded content; never emit two.
    const body = text.startsWith('\uFEFF') ? text : `\uFEFF${text}`;
    return Buffer.from(body, 'utf8');
  }
  return Buffer.from(text, 'utf8');
}

async function assertExpectedFileState(
  path: string,
  expected: ExpectedFileState,
): Promise<void> {
  let current: string | null;
  try {
    const raw = await fsp.readFile(path);
    current = expected.exists && expected.encoding ? decodeAtomicText(raw, expected.encoding) : raw.toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    current = null;
  }

  const matches = expected.exists
    ? current === expected.content
    : current === null;
  if (!matches) {
    throw new Error(`file changed before write: ${path}`);
  }
}

/**
 * Writes text atomically (write-to-tmp + rename) and ensures the parent
 * directory exists. Errors are propagated to the caller.
 */
export async function writeTextFileAtomic(
  path: string,
  text: string,
  options: AtomicTextWriteOptions = {},
): Promise<void> {
  const dir = nodePath.dirname(path);
  await ensureDir(dir);

  if (options.expected) {
    await assertExpectedFileState(path, options.expected);
  }

  if (options.backupPath && options.expected?.exists) {
    try {
      await fsp.copyFile(path, options.backupPath, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  const tmp = atomicTmpPath(path);
  try {
    await fsp.writeFile(tmp, encodeAtomicText(text, options.encoding), { mode: options.mode });
    if (options.preserveMode && options.mode !== undefined) await fsp.chmod(tmp, options.mode);
    // Re-check after preparing the temporary file. This narrows the remaining
    // race to the final compare-and-rename window.
    if (options.expected) {
      await assertExpectedFileState(path, options.expected);
    }
    await fsp.rename(tmp, path);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // Directory may vanish between ensureDir and write/rename (e.g. concurrent cleanup).
    // Retry once after re-creating the directory.
    if (code === 'ENOENT') {
      await fsp.unlink(tmp).catch(() => {});
      await ensureDir(dir);
      const tmp2 = atomicTmpPath(path);
      try {
        await fsp.writeFile(tmp2, encodeAtomicText(text, options.encoding), { mode: options.mode });
        if (options.preserveMode && options.mode !== undefined) await fsp.chmod(tmp2, options.mode);
        if (options.expected) {
          await assertExpectedFileState(path, options.expected);
        }
        await fsp.rename(tmp2, path);
      } catch (retryErr) {
        await fsp.unlink(tmp2).catch(() => {});
        throw retryErr;
      }
    } else if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      // On Windows, rename can fail when the target is briefly locked by
      // antivirus/indexer or concurrent I/O. Retry once after a short delay.
      // If the error came from writeFile (tmp doesn't exist), skip the retry.
      const tmpExists = await fsp.stat(tmp).then(() => true, () => false);
      if (!tmpExists) throw err;
      await new Promise(r => setTimeout(r, 50));
      try {
        if (options.expected) {
          await assertExpectedFileState(path, options.expected);
        }
        await fsp.rename(tmp, path);
      } catch {
        await fsp.unlink(tmp).catch(() => {});
        throw err;
      }
    } else {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  }
}

/**
 * Writes pretty-printed JSON atomically. This remains the strict-JSON writer;
 * JSONC callers must preserve and edit the original text instead.
 */
export async function writeJsonFile(
  path: string,
  data: unknown
): Promise<void> {
  await writeTextFileAtomic(path, `${JSON.stringify(data, null, 2)}\n`);
}

function atomicTmpPath(path: string): string {
  return `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
}

/**
 * Removes stale `.tmp` files left behind by interrupted atomic writes (e.g. process
 * killed mid-rename). Call once at startup for directories that use writeJsonFile.
 *
 * Cleanup is **age-based**, not pid-based: a fresh `.tmp` (any pid) may belong to a
 * concurrent live process — e.g. two daemon instances overlapping during a restart.
 * Deleting it would break that process's `rename(tmp, path)` with ENOENT, failing
 * the collection cycle. Only remove tmp files older than `maxAgeMs` (a tmp that old
 * is definitely not mid-rename, since rename is instantaneous).
 */
export async function cleanStaleTmpFiles(dir: string, maxAgeMs = 60_000): Promise<void> {
  const now = Date.now();
  try {
    const entries = await fsp.readdir(dir);
    for (const f of entries) {
      if (!/\.(\d+)\.\d+(?:\.[^.]+)?\.tmp$/.test(f)) continue;
      const full = nodePath.join(dir, f);
      try {
        const st = await fsp.stat(full);
        if (now - st.mtimeMs < maxAgeMs) continue;
        await fsp.unlink(full).catch(() => {});
      } catch {}
    }
  } catch {}
}

/**
 * Appends a line (with trailing newline) to a file, creating parent dirs as needed.
 */
export async function appendLine(path: string, line: string): Promise<void> {
  try {
    await ensureDir(nodePath.dirname(path));
    await fsp.appendFile(
      path,
      line.endsWith('\n') ? line : `${line}\n`,
      'utf8'
    );
  } catch {}
}

/**
 * Recursively creates a directory if it does not exist.
 */
export async function ensureDir(path: string): Promise<void> {
  if (!path || path === '.' || path === nodePath.parse(path).root) {
    return;
  }
  try {
    await fsp.mkdir(path, { recursive: true });
  } catch {}
}

/**
 * Expands a leading `~` to the user home directory.
 */
export interface HomeResolutionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: () => string;
  /** Leave path segments for filesystem resolution, including symlink parents. */
  preservePathSegments?: boolean;
}

export function resolveHome(filepath: string, options: HomeResolutionOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const systemHome = options.homedir ?? os.homedir;
  const home = () => env === process.env && platform === process.platform
    ? systemHome()
    : (platform === 'win32' ? env.USERPROFILE : env.HOME) || systemHome();
  if (filepath === '~') {
    return home();
  }
  if (filepath.startsWith('~/') || filepath.startsWith(`~${paths.sep}`)) {
    return options.preservePathSegments ? home() + filepath.slice(1) : paths.join(home(), filepath.slice(2));
  }
  return filepath;
}

/**
 * Reads the installed package version from the dataDir's `current` pointer,
 * falling back to the local package.json, then to 'unknown'.
 */
export function readInstalledVersion(dataDir: string): string {
  try {
    const currentFile = nodePath.join(dataDir, 'current');
    const name = fs.readFileSync(currentFile, 'utf-8').trim();
    const versionFile = nodePath.join(dataDir, 'versions', name, 'VERSION');
    const content = fs.readFileSync(versionFile, 'utf-8');
    const match = content.match(/^version=(.+)$/m);
    if (match) return match[1];
  } catch { /* ignore */ }
  try {
    const localPkg = nodePath.join(nodePath.dirname(new URL(import.meta.url).pathname), '..', '..', 'package.json');
    const raw = fs.readFileSync(localPkg, 'utf-8');
    return JSON.parse(raw).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Local calendar date as `YYYY-MM-DD`.
 */
export function getTodayDateString(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
