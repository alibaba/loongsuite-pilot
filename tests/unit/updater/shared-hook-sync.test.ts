import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sample = 'echo ok\n';

vi.mock('../../../src/core/hook-asset-manifest.js', async () => {
  const { createHash } = await import('node:crypto');
  return {
    HOOK_ASSET_MANIFEST: {
      'sample.sh': createHash('sha256').update('echo ok\n').digest('hex'),
    },
  };
});

import { publishSharedHooks, restoreSharedPublicHooks, sharedHooksDir } from '../../../src/updater/shared-hook-sync.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-shared-hooks-'));
  dirs.push(dir);
  return dir;
}

describe('shared hook sync', () => {
  it('publishes the version hook tree and restores a changed public file', async () => {
    const root = await tempDir();
    const versionDir = path.join(root, 'versions', '1');
    const cacheDir = path.join(root, 'cache');
    await fs.mkdir(path.join(versionDir, 'assets', 'hooks'), { recursive: true });
    await fs.writeFile(path.join(versionDir, 'assets', 'hooks', 'sample.sh'), sample);
    await publishSharedHooks(versionDir, cacheDir);
    const published = path.join(sharedHooksDir(cacheDir), 'sample.sh');
    expect(await fs.readFile(published, 'utf8')).toBe(sample);
    expect(await fs.readFile(path.join(sharedHooksDir(cacheDir), '.shared-hooks'), 'utf8')).toBe('1\n');
    await fs.writeFile(published, 'echo tampered\n');
    await restoreSharedPublicHooks(versionDir, cacheDir);
    expect(await fs.readFile(published, 'utf8')).toBe(sample);
  });
});
