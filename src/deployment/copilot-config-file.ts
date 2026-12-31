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
  /**
   * True when the file carries bytes that are not valid UTF-8 and no BOM
   * declares another encoding (e.g. a Windows-1252 `é` = 0xE9). `content` is
   * then a lossy UTF-8 decoding: callers must not write it back, because
   * re-encoding would permanently replace the original bytes.
   */
  unsupportedEncoding?: boolean;
}

/** Strict UTF-8 decoder: rejects ANSI code pages instead of substituting U+FFFD. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
function isStrictUtf8(buffer: Buffer): boolean {
  try {
    strictUtf8.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/** Human-readable reason for an encoding this module refuses to rewrite. */
export function unsupportedEncodingError(file: string): Error {
  return new Error(
    `Unsupported legacy ANSI encoding in ${file}; original file preserved and left unchanged. ` +
    'Save the file as UTF-8 (with or without BOM) or UTF-16 to let Pilot manage it.',
  );
}

function decodeCopilotFile(buffer: Buffer): { content: string; encoding: CopilotFileEncoding; unsupportedEncoding?: boolean } {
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
  if (!isStrictUtf8(buffer)) {
    return { content: buffer.toString('utf8'), encoding: 'utf8', unsupportedEncoding: true };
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
 * cycle instead of being rewritten as UTF-8 with NUL bytes. BOM-less files
 * with invalid UTF-8 bytes (legacy ANSI code pages) are flagged instead of
 * silently rewritten.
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
  const { content, encoding, unsupportedEncoding } = decodeCopilotFile(await fs.readFile(target));
  return {
    target,
    content,
    exists: true as const,
    mode: stat.mode & 0o777,
    encoding,
    ...(unsupportedEncoding ? { unsupportedEncoding: true as const } : {}),
  };
}

export async function writeCopilotFile(
  snapshot: Awaited<ReturnType<typeof readCopilotFile>>,
  content: string,
  encoding: CopilotFileEncoding = snapshot.encoding,
): Promise<void> {
  // Never write back a lossy decoding: it would replace the legacy ANSI bytes
  // (e.g. Windows-1252 `é` = 0xE9) with U+FFFD for good.
  if (snapshot.unsupportedEncoding) throw unsupportedEncodingError(snapshot.target);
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
