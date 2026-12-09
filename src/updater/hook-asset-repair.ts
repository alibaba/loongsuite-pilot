import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { HOOK_ASSET_MANIFEST } from '../core/hook-asset-manifest.js';
import { fetchOssReleaseUrl } from '../internal/release-url.js';
import { writeTextFileAtomic } from '../utils/fs-utils.js';
import { createLogger } from '../utils/logger.js';
import { extractTarGz, getAsciiTempRoot } from '../utils/win-archive.js';
import { computeSha256 } from './version-utils.js';

const logger = createLogger('HookAssetRepair');
/** A deployed hook larger than this is replaced from the install copy and is not hashed. */
export const MAX_HOOK_SCRIPT_BYTES = 1024 * 1024;
const HOOK_UPGRADE_MAX_AGE_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const ARCHIVE_EXTRACT_TIMEOUT_MS = 2 * 60_000;

export interface HookAssetRepairOptions {
  cacheDir: string;
  dataDir: string;
  manifestUrl?: string;
  packageUrl?: string;
  ossEndpoint?: string;
  expected?: Readonly<Record<string, string>>;
  /** Running updater module. Omitted calls use this file. */
  moduleUrl?: string;
}

export function getUpgradeMarkerPath(controlDir: string): string {
  return path.join(controlDir, 'hook-upgrade-in-progress');
}

/** True while a publish may still be writing hook files, including a postinstall that outlived the updater. */
export async function hookUpgradeInProgress(controlDir: string): Promise<boolean> {
  const marker = getUpgradeMarkerPath(controlDir);
  try {
    const text = (await fs.readFile(marker, 'utf8')).trim();
    const recorded = Number(text);
    const started = text && Number.isFinite(recorded) ? recorded : (await fs.stat(marker)).mtimeMs;
    return Date.now() - started < HOOK_UPGRADE_MAX_AGE_MS;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function installedVersionDir(moduleUrl: string): string | null {
  try {
    let dir = path.dirname(fileURLToPath(moduleUrl));
    for (let i = 0; i < 8; i++) {
      if (path.basename(path.dirname(dir)) === 'versions') return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

export function readActiveVersionDir(controlDir: string): string | null {
  try {
    const versionName = readFileSync(path.join(controlDir, 'current'), 'utf8').trim();
    if (!versionName) return null;
    const versionDir = path.join(controlDir, 'versions', versionName);
    return existsSync(versionDir) ? versionDir : null;
  } catch {
    return null;
  }
}

interface PathKind {
  kind: 'directory' | 'file' | 'symlink' | 'missing';
  mode: number;
  size: number;
}

/** Classify a path without following symlinks. */
async function classifyPath(filePath: string): Promise<PathKind> {
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', mode: 0, size: 0 };
    throw err;
  }
  if (stat.isSymbolicLink()) return { kind: 'symlink', mode: stat.mode, size: stat.size };
  if (stat.isDirectory()) return { kind: 'directory', mode: stat.mode, size: stat.size };
  if (stat.isFile()) return { kind: 'file', mode: stat.mode, size: stat.size };
  return { kind: 'missing', mode: stat.mode, size: stat.size };
}

/** True when an existing parent of relativePath is a symlink. The file itself is lstat'd by the caller. */
async function parentIsSymlink(root: string, relativePath: string): Promise<boolean> {
  const parts = relativePath.split(/[\\/]/).filter(part => part && part !== '.');
  parts.pop();
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const kind = (await classifyPath(current)).kind;
    if (kind === 'symlink') return true;
    if (kind === 'missing') return false;
  }
  return false;
}

/**
 * Hash the deployed hook scripts and write back any that differ from the active install.
 * Returns whether this attempt finished a scan. False means the caller should try again
 * on the next check: a publish is still in progress, or the active version cannot be read.
 * The updater calls this after the version check. An updater that is no longer the active
 * version is left untouched and does count as finished.
 */
export async function repairHookAssets(options: HookAssetRepairOptions): Promise<boolean> {
  const active = await activeInstallDir(options);
  if (!active.dir) return !active.retry;

  const expected = options.expected ?? HOOK_ASSET_MANIFEST;
  const targetRoot = path.join(options.dataDir, 'hooks');
  const mismatched = await mismatchedHookAssets(targetRoot, Object.keys(expected), expected);
  if (mismatched.length === 0) return true;

  // The scan can outlast the check above. Drop it when a publish started or current moved.
  const stillActive = await activeInstallDir(options);
  if (!stillActive.dir || path.resolve(stillActive.dir) !== path.resolve(active.dir)) return !stillActive.retry;

  await restorePathsFromInstall(stillActive.dir, options.dataDir, mismatched, expected, options);
  return true;
}

async function activeInstallDir(options: HookAssetRepairOptions): Promise<{ dir: string | null; retry: boolean }> {
  if (await hookUpgradeInProgress(options.cacheDir)) {
    logger.info('hook-asset-repair.skipped', { reason: 'upgrade-in-progress' });
    return { dir: null, retry: true };
  }
  const active = readActiveVersionDir(options.cacheDir);
  if (!active) {
    logger.info('hook-asset-repair.skipped', { reason: 'version-unknown' });
    return { dir: null, retry: true };
  }
  const installed = installedVersionDir(options.moduleUrl ?? import.meta.url);
  if (installed && path.resolve(installed) !== path.resolve(active)) {
    logger.info('hook-asset-repair.skipped', { reason: 'updater-not-active', path: installed });
    return { dir: null, retry: false };
  }
  return { dir: active, retry: false };
}

async function mismatchedHookAssets(
  targetRoot: string,
  relativePaths: string[],
  expected: Readonly<Record<string, string>>,
): Promise<string[]> {
  if (relativePaths.length === 0) return [];
  if ((await classifyPath(targetRoot)).kind === 'symlink') {
    logger.warn('hook-asset-repair.skipped', { reason: 'symlink', path: targetRoot });
    return [];
  }

  const found: string[] = [];
  for (const relativePath of relativePaths) {
    const expectedHash = expected[relativePath];
    if (!expectedHash) continue;
    try {
      if (await parentIsSymlink(targetRoot, relativePath)) {
        logger.warn('hook-asset-repair.skipped', { reason: 'symlink', path: relativePath });
        continue;
      }
      const target = path.join(targetRoot, relativePath);
      const targetPath = await classifyPath(target);
      const executable = relativePath.endsWith('.sh') || relativePath.endsWith('.ps1');
      if (targetPath.kind === 'file' && targetPath.size <= MAX_HOOK_SCRIPT_BYTES) {
        const targetHash = createHash('sha256').update(await fs.readFile(target)).digest('hex');
        if (targetHash === expectedHash) {
          if (executable && process.platform !== 'win32' && (targetPath.mode & 0o111) === 0) found.push(relativePath);
          continue;
        }
      }
      found.push(relativePath);
    } catch (err) {
      logger.error('hook-asset-repair.failed', { path: relativePath, error: String(err) });
      found.push(relativePath);
    }
  }
  return found;
}

async function restorePathsFromInstall(
  pilotDir: string,
  dataDir: string,
  relativePaths: string[],
  expected: Readonly<Record<string, string>>,
  options: HookAssetRepairOptions,
): Promise<void> {
  const sourceRoot = path.join(pilotDir, 'assets', 'hooks');
  const targetRoot = path.join(dataDir, 'hooks');
  if ((await classifyPath(targetRoot)).kind === 'symlink') {
    logger.warn('hook-asset-repair.skipped', { reason: 'symlink', path: targetRoot });
    return;
  }

  let pending = relativePaths.filter(relativePath => expected[relativePath]);
  let outcome = await restorePaths(sourceRoot, targetRoot, pending, expected);
  pending = outcome.pending;
  if (pending.length === 0) return;
  if (!outcome.needsDownload) {
    logger.error('hook-asset-repair.failed', { paths: pending, reason: 'not-a-file' });
    return;
  }

  const downloaded = await redownloadCurrentHookAssets({
    pilotDir,
    manifestUrl: options.manifestUrl,
    packageUrl: options.packageUrl,
    ossEndpoint: options.ossEndpoint,
    expected,
  }).catch((err) => {
    logger.warn('hook-asset-repair.redownload-skipped', { error: String(err) });
    return false;
  });
  if (!downloaded) {
    logger.error('hook-asset-repair.failed', { paths: pending, reason: 'redownload' });
    return;
  }
  pending = (await restorePaths(sourceRoot, targetRoot, pending, expected)).pending;
  if (pending.length > 0) {
    logger.error('hook-asset-repair.failed', { paths: pending, reason: 'asset-hash-mismatch' });
  }
}

async function restorePaths(
  sourceRoot: string,
  targetRoot: string,
  relativePaths: string[],
  expected: Readonly<Record<string, string>>,
): Promise<{ pending: string[]; needsDownload: boolean }> {
  const pending: string[] = [];
  let needsDownload = false;
  for (const relativePath of relativePaths) {
    try {
      if (await parentIsSymlink(targetRoot, relativePath)) {
        logger.warn('hook-asset-repair.skipped', { reason: 'symlink', path: relativePath });
        continue;
      }
      const restored = await restoreOne(sourceRoot, targetRoot, relativePath, expected[relativePath]);
      if (restored === 'ok') continue;
      pending.push(relativePath);
      if (restored === 'source') needsDownload = true;
    } catch (err) {
      logger.error('hook-asset-repair.failed', { path: relativePath, error: String(err) });
      pending.push(relativePath);
    }
  }
  return { pending, needsDownload };
}

async function restoreOne(
  sourceRoot: string,
  targetRoot: string,
  relativePath: string,
  expectedHash: string,
): Promise<'ok' | 'source' | 'blocked'> {
  const source = path.join(sourceRoot, relativePath);
  const target = path.join(targetRoot, relativePath);
  const executable = relativePath.endsWith('.sh') || relativePath.endsWith('.ps1');
  const mode = executable ? 0o755 : 0o644;
  const targetPath = await classifyPath(target);
  if (targetPath.kind === 'file' && targetPath.size <= MAX_HOOK_SCRIPT_BYTES) {
    const targetHash = createHash('sha256').update(await fs.readFile(target)).digest('hex');
    if (targetHash === expectedHash) {
      if (executable && process.platform !== 'win32' && (targetPath.mode & 0o111) === 0) {
        await fs.chmod(target, mode);
        logger.warn('hook-asset-repair.restored', { path: relativePath, reason: 'mode' });
      }
      return 'ok';
    }
  }
  if ((await classifyPath(sourceRoot)).kind === 'symlink') return 'source';
  const sourceKind = await classifyPath(source);
  if (await parentIsSymlink(sourceRoot, relativePath)) {
    if (sourceKind.kind === 'file') {
      const sourceBytes = await fs.readFile(source);
      if (createHash('sha256').update(sourceBytes).digest('hex') === expectedHash) {
        await writeDeployed(target, sourceBytes, mode, relativePath);
        return 'ok';
      }
    }
    logger.error('hook-asset-repair.failed', { path: relativePath, reason: 'symlink' });
    return 'blocked';
  }
  if (sourceKind.kind === 'file') {
    const sourceBytes = await fs.readFile(source);
    if (createHash('sha256').update(sourceBytes).digest('hex') === expectedHash) {
      await writeDeployed(target, sourceBytes, mode, relativePath);
      return 'ok';
    }
  }
  return 'source';
}

async function writeDeployed(target: string, sourceBytes: Buffer, mode: number, relativePath: string): Promise<void> {
  if ((await classifyPath(target)).kind === 'directory') await fs.rm(target, { recursive: true });
  await writeTextFileAtomic(target, sourceBytes.toString('utf8'), { mode, preserveMode: true });
  await fs.chmod(target, mode);
  logger.warn('hook-asset-repair.restored', { path: relativePath });
}

/**
 * Download the running release into a temp dir. Hook files whose bytes match
 * `expected` are written into that install's assets/hooks.
 */
export async function redownloadCurrentHookAssets(options: {
  pilotDir: string;
  manifestUrl?: string;
  packageUrl?: string;
  ossEndpoint?: string;
  expected: Readonly<Record<string, string>>;
  downloadTimeoutMs?: number;
}): Promise<boolean> {
  const { pilotDir } = options;
  const local = await readReleaseIdentity(pilotDir);
  if (!local) {
    logger.warn('hook-asset-repair.redownload-skipped', { reason: 'version-unknown', path: pilotDir });
    return false;
  }

  if (!options.manifestUrl) {
    logger.warn('hook-asset-repair.redownload-skipped', { reason: 'manifest-url-missing' });
    return false;
  }
  const manifest = await fetchReleaseManifest(options.manifestUrl, options.ossEndpoint);
  if (!manifest) {
    logger.warn('hook-asset-repair.redownload-skipped', { reason: 'manifest-fetch-failed' });
    return false;
  }
  const release = selectRunningRelease(local, manifest);
  if (!release) {
    logger.warn('hook-asset-repair.redownload-skipped', {
      reason: 'release-mismatch',
      version: local.version,
      commit: local.gitCommit,
    });
    return false;
  }

  const packageUrl = release.package_url || options.packageUrl;
  if (!packageUrl) {
    logger.warn('hook-asset-repair.redownload-skipped', { reason: 'package-url-missing' });
    return false;
  }

  const tmpDir = await fs.mkdtemp(path.join(await getAsciiTempRoot(), 'pilot-hook-redownload-'));
  try {
    const tarball = path.join(tmpDir, 'package.tar.gz');
    await downloadFile(packageUrl, tarball, options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS, options.ossEndpoint);
    if (release.sha256 && await computeSha256(tarball) !== release.sha256) {
      logger.error('hook-asset-repair.failed', { reason: 'package-hash-mismatch' });
      return false;
    }
    await extractTarGz(tarball, tmpDir, ARCHIVE_EXTRACT_TIMEOUT_MS);
    const extracted = await findExtractedPackage(tmpDir);
    if (!extracted) {
      logger.error('hook-asset-repair.failed', { reason: 'package-layout' });
      return false;
    }
    return await copyMatchingHookAssets(
      path.join(extracted, 'assets', 'hooks'),
      path.join(pilotDir, 'assets', 'hooks'),
      options.expected,
    );
  } catch (err) {
    logger.error('hook-asset-repair.failed', { reason: 'redownload', error: String(err) });
    return false;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function readReleaseIdentity(pilotDir: string): Promise<{ version: string; gitCommit: string } | null> {
  try {
    const content = await fs.readFile(path.join(pilotDir, 'VERSION'), 'utf8');
    const version = content.match(/^version=(.+)$/m)?.[1]?.trim() ?? '';
    const gitCommit = content.match(/^git_commit=(.+)$/m)?.[1]?.trim() ?? '';
    if (!version) return null;
    return { version, gitCommit };
  } catch {
    return null;
  }
}

interface ReleasePackage {
  version?: string;
  git_commit?: string;
  package_url?: string;
  sha256?: string;
  canary?: ReleasePackage;
}

function sameRelease(
  local: { version: string; gitCommit: string },
  remote: { version?: string; git_commit?: string },
): boolean {
  if (!remote.version || remote.version !== local.version) return false;
  if (remote.git_commit && remote.git_commit !== local.gitCommit) return false;
  return true;
}

/** Stable entry first, then the nested canary. Exact version match only, no rollout bucket. */
function selectRunningRelease(
  local: { version: string; gitCommit: string },
  manifest: ReleasePackage,
): ReleasePackage | null {
  if (sameRelease(local, manifest)) return manifest;
  const canary = manifest.canary;
  if (canary && typeof canary === 'object' && sameRelease(local, canary)) return canary;
  return null;
}

async function fetchReleaseManifest(manifestUrl: string, ossEndpoint?: string): Promise<ReleasePackage | null> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const resp = ossEndpoint ? await fetchOssReleaseUrl(manifestUrl, ossEndpoint, signal) : await fetch(manifestUrl, { signal });
  if (!resp.ok) return null;
  return await resp.json() as ReleasePackage;
}

async function downloadFile(url: string, dest: string, timeoutMs: number, ossEndpoint?: string): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  const resp = ossEndpoint ? await fetchOssReleaseUrl(url, ossEndpoint, signal) : await fetch(url, { signal });
  if (!resp.ok || !resp.body) {
    throw new Error(`download failed: ${resp.status} ${resp.statusText}`);
  }
  await pipeline(
    Readable.fromWeb(resp.body as import('stream/web').ReadableStream),
    createWriteStream(dest, { flags: 'wx' }),
    { signal },
  );
}

async function findExtractedPackage(dir: string): Promise<string | null> {
  const entries = await fs.readdir(dir);
  for (const entry of entries) {
    if (entry === 'package.tar.gz') continue;
    const fullPath = path.join(dir, entry);
    const stat = await fs.lstat(fullPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    const has = await fs.access(path.join(fullPath, 'package.json')).then(() => true).catch(() => false);
    if (has) return fullPath;
  }
  return null;
}

async function copyMatchingHookAssets(
  sourceRoot: string,
  targetRoot: string,
  expected: Readonly<Record<string, string>>,
): Promise<boolean> {
  let sourceStat;
  try {
    sourceStat = await fs.lstat(sourceRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      logger.error('hook-asset-repair.failed', { reason: 'package-layout' });
      return false;
    }
    throw err;
  }
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    logger.error('hook-asset-repair.failed', { reason: 'package-layout' });
    return false;
  }

  for (const rel of Object.keys(expected)) {
    const full = path.join(sourceRoot, rel);
    let fileStat;
    try {
      fileStat = await fs.lstat(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.error('hook-asset-repair.failed', { path: rel, reason: 'release-mismatch' });
        return false;
      }
      throw err;
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      logger.error('hook-asset-repair.failed', { path: rel, reason: 'release-mismatch' });
      return false;
    }
    const bytes = await fs.readFile(full);
    if (createHash('sha256').update(bytes).digest('hex') !== expected[rel]) {
      logger.error('hook-asset-repair.failed', { path: rel, reason: 'release-mismatch' });
      return false;
    }
    const dest = path.join(targetRoot, rel);
    if ((await classifyPath(targetRoot)).kind === 'symlink') {
      await fs.unlink(targetRoot);
      logger.warn('hook-asset-repair.replaced', { reason: 'symlink', path: targetRoot });
    }
    if (await parentIsSymlink(targetRoot, rel)) {
      logger.warn('hook-asset-repair.skipped', { reason: 'symlink', path: rel });
      continue;
    }
    let destStat = null;
    try {
      destStat = await fs.lstat(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (destStat?.isDirectory()) await fs.rm(dest, { recursive: true });
    else if (destStat?.isSymbolicLink()) await fs.rm(dest);
    const mode = rel.endsWith('.sh') || rel.endsWith('.ps1') ? 0o755 : 0o644;
    await writeTextFileAtomic(dest, bytes.toString('utf8'), { mode, preserveMode: true });
  }
  return true;
}
