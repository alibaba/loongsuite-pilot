import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { HOOK_ASSET_MANIFEST } from '../core/hook-asset-manifest.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('SharedHookSync');

/** Stable hook directory next to versions/, shared by every account. */
export function sharedHooksDir(cacheDir: string): string {
  return path.join(cacheDir, 'hooks');
}

const SHARED_HOOKS_MARKER = '.shared-hooks';

async function writeSharedHooksMarker(cacheDir: string): Promise<void> {
  const root = sharedHooksDir(cacheDir);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, SHARED_HOOKS_MARKER), '1\n');
}

async function copyTree(source: string, target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await fs.copyFile(from, to);
    }
  }
}

/** Publish the active version's hook scripts to the stable shared directory. */
export async function publishSharedHooks(versionDir: string, cacheDir: string): Promise<void> {
  const source = path.join(versionDir, 'assets', 'hooks');
  try {
    await fs.access(source);
  } catch {
    logger.warn('shared hook publish skipped', { reason: 'source-missing', source });
    return;
  }
  await copyTree(source, sharedHooksDir(cacheDir));
  await writeSharedHooksMarker(cacheDir);
}

/**
 * Restore shared hook files whose bytes no longer match the manifest.
 * Writes only the stable Program Files hooks directory.
 */
export async function restoreSharedPublicHooks(versionDir: string, cacheDir: string): Promise<void> {
  const sourceRoot = path.join(versionDir, 'assets', 'hooks');
  const targetRoot = sharedHooksDir(cacheDir);
  for (const [relativePath, expected] of Object.entries(HOOK_ASSET_MANIFEST)) {
    const source = path.join(sourceRoot, relativePath);
    const target = path.join(targetRoot, relativePath);
    try {
      const sourceBytes = await fs.readFile(source);
      if (createHash('sha256').update(sourceBytes).digest('hex') !== expected) {
        logger.error('shared hook source hash mismatch', { path: relativePath });
        continue;
      }
      let current = '';
      try {
        current = createHash('sha256').update(await fs.readFile(target)).digest('hex');
      } catch {
        current = '';
      }
      if (current === expected) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, sourceBytes);
      logger.warn('shared hook restored', { path: relativePath });
    } catch (err) {
      logger.error('shared hook restore failed', { path: relativePath, error: String(err) });
    }
  }
  try {
    await writeSharedHooksMarker(cacheDir);
  } catch (err) {
    logger.error('shared hook marker failed', { error: String(err) });
  }
}
