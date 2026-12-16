import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isProcessAlive } from '../utils/pid-utils.js';

export async function isInstallationInProgress(cacheDir: string, ownMarker?: string): Promise<boolean> {
  try {
    const markers = await fs.readdir(path.join(cacheDir, 'installation-in-progress'));
    return markers.some(marker => {
      if (marker === ownMarker || !/^[1-9][0-9]*$/.test(marker)) return false;
      const ownerPid = Number(marker);
      return ownerPid <= 0x7fff_ffff && isProcessAlive(ownerPid);
    });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
