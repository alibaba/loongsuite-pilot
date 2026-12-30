// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import { encodeAtomicText, writeTextFileAtomic, type TextFileEncoding } from '../utils/fs-utils.js';

/** Text encodings whose BOM we decode and re-encode verbatim on write-back. */
export type CopilotFileEncoding = TextFileEncoding;

export interface CopilotFileSnapshot {
  target: string;
  content: string;
  exists: boolean;
  mode: number;
  encoding: CopilotFileEncoding;
}

function decodeCopilotFile(buffer: Buffer): { content: string; encoding: CopilotFileEncoding } {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { content: buffer.toString('utf16le', 2), encoding: 'utf16le' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    // Swap bytes to little-endian for decoding, re-swap when encoding back.
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return { content: swapped.toString('utf16le'), encoding: 'utf16be' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    // Keep the BOM in the text: callers (JSONC edit/parse) rely on it being
    // the first character, and the write path re-encodes it as-is.
    return { content: buffer.toString('utf8'), encoding: 'utf8-bom' };
  }
  return { content: buffer.toString('utf8'), encoding: 'utf8' };
}

export function encodeCopilotFile(content: string, encoding: CopilotFileEncoding): Buffer {
  return encodeAtomicText(content, encoding);
}

/**
 * Follow existing symlinks, retain permissions and reject concurrent edits.
 * Decodes BOM-marked UTF-8/UTF-16 files so Windows PowerShell 5.1 profiles
 * (Out-File / `>` write UTF-16LE by default) survive a read-modify-write
 * cycle instead of being rewritten as UTF-8 with NUL bytes.
 */
export async function readCopilotFile(file: string): Promise<CopilotFileSnapshot> {
  let target = file;
  try {
    await fs.lstat(file);
    target = await fs.realpath(file); // Dangling links are errors, never replaced.
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // Distinguish an absent path from an existing dangling symlink.
    try { await fs.lstat(file); } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code === 'ENOENT') {
        return { target, content: '', exists: false as const, mode: 0o600, encoding: 'utf8' };
      }
      throw missing;
    }
    throw err;
  }
  const stat = await fs.stat(target);
  const { content, encoding } = decodeCopilotFile(await fs.readFile(target));
  return { target, content, exists: true as const, mode: stat.mode & 0o777, encoding };
}

export async function writeCopilotFile(
  snapshot: Awaited<ReturnType<typeof readCopilotFile>>,
  content: string,
  encoding: CopilotFileEncoding = snapshot.encoding,
): Promise<void> {
  if (snapshot.exists && snapshot.content === content && encoding === snapshot.encoding) return;
  await writeTextFileAtomic(snapshot.target, content, {
    mode: snapshot.mode,
    preserveMode: snapshot.exists,
    encoding,
    expected: snapshot.exists
      ? { exists: true, content: snapshot.content, encoding: snapshot.encoding }
      : { exists: false },
  });
}
