import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { sessionIdFromTranscriptPath } from './codex-transcript-extractor.js';

export type RolloutProbe = (source: string) => Promise<'present' | 'missing' | 'unknown'>;

export function sourceHash(session: string): string {
  return createHash('sha256').update(session).digest('hex');
}

// A directory listing alone cannot establish absence. Dynamic roots are
// bounded and may omit idle files. Only a known default-tree cursor with
// an accessible parent and an exact missing filename can start the timer.
export function createRolloutProbe(
  root: string,
  files: ReadonlyArray<{ filePath: string }>,
  owners: ReadonlyMap<string, { threadId?: string } | null | undefined>,
  keys: () => string[],
  hasCheckpoint: (key: string) => boolean,
): RolloutProbe {
  let paths: Map<string, string | null> | undefined;
  return async source => {
    if (!paths) {
      paths = new Map();
      const prefix = 'codex-transcript:';
      for (const key of keys()) {
        if (!key.startsWith(prefix)) continue;
        const file = key.slice(prefix.length);
        const relative = path.relative(root, file);
        if (relative.startsWith('..') || path.isAbsolute(relative) || !hasCheckpoint(key)) continue;
        const session = sessionIdFromTranscriptPath(file);
        if (!/^[a-f0-9]{8}-[a-f0-9-]{27,}$/i.test(session)) continue;
        const hash = sourceHash(session);
        paths.set(hash, paths.has(hash) ? null : file);
      }
      for (const { filePath } of files) {
        paths.set(sourceHash(sessionIdFromTranscriptPath(filePath)), null);
        const owner = owners.get(filePath)?.threadId;
        if (owner) paths.set(sourceHash(owner), null);
      }
    }
    const file = paths.get(source);
    if (!file) return file === null ? 'present' : 'unknown';
    try {
      await fs.access(path.dirname(file), constants.R_OK | constants.X_OK);
      for (const candidate of [file, path.join(path.dirname(root), 'archived_sessions', path.basename(file))]) {
        try { await fs.lstat(candidate); return 'present'; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown'; }
      }
      return 'missing';
    } catch { return 'unknown'; }
  };
}
