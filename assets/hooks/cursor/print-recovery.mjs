// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CURSOR_DATA_DIR, CURSOR_JOURNAL_DIR, CURSOR_JOURNAL_FILE } from './event-journal.mjs';

const TTL_MS = 24 * 60 * 60 * 1000;
const HISTORY = path.join(CURSOR_DATA_DIR, 'logs', 'cursor', 'history');

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function ownerIsAlive(pid) {
  if (!pid) return false;
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// The assembly lock serializes history appends. Remember just the byte range
// and digest so a crash after append never requires scanning the day's log.
export async function appendPrintHistory(file, stream, history, content) {
  const bytes = Buffer.from(content);
  const start = (await statIfPresent(history))?.size ?? 0;
  const end = start + bytes.length - 1;
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const marker = { stream, name: path.basename(history), start, end, hash };
  // A second ENOSPC must not truncate a previous retry's per-call usage.
  const tmp = file + '.retry.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(marker), { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file + '.retry');
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }

  try {
    await fs.appendFile(history, bytes);
  } catch (error) {
    await rollbackPartialAppend(history, start, bytes);
    throw error;
  }
}

// Verify the tail before releasing the assembly lock. By the next retry
// another turn may occupy this range, or the capture policy may have changed.
async function rollbackPartialAppend(history, start, bytes) {
  const info = await statIfPresent(history);
  if (!info?.isFile() || info.size <= start || info.size >= start + bytes.length) return;
  const handle = await fs.open(history, 'r+');
  try {
    let offset = 0;
    for await (const chunk of handle.createReadStream({ start, autoClose: false })) {
      if (!chunk.equals(bytes.subarray(offset, offset + chunk.length))) return;
      offset += chunk.length;
    }
    if (start + offset === info.size) await handle.truncate(start);
  } finally {
    await handle.close();
  }
}

async function committed({ name, start, end, hash }) {
  if (!/^cursor-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return false;
  const history = path.join(HISTORY, name);
  const info = await statIfPresent(history);
  if (!info?.isFile() || info.size <= end) return false;
  const digest = crypto.createHash('sha256');
  for await (const chunk of createReadStream(history, { start, end })) digest.update(chunk);
  return digest.digest('hex') === hash;
}

export async function retirePrint(file) {
  // Remove the journal first. A leftover marker alone cannot replay a turn.
  await fs.rm(file, { force: true });
  await fs.rm(file + '.retry', { force: true });
}

async function readMarker(marker) {
  const text = await fs.readFile(marker, 'utf8');
  let saved;
  try { saved = JSON.parse(text); } catch { return {}; } // ENOSPC can leave a partial marker.
  // Older markers contain only the usage stream.
  return saved?.name ? saved : { stream: saved };
}

export async function retryPrintRuns(now, graceMs, flush) {
  const attempted = new Set();
  for await (const entry of await fs.opendir(CURSOR_JOURNAL_DIR)) {
    const match = /^(print-(?:(\d+)-)?[a-f0-9]{32}\.jsonl)(?:\.retry)?$/.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const [, name, pid] = match;
    const file = path.join(CURSOR_JOURNAL_DIR, name);
    if (file === CURSOR_JOURNAL_FILE || attempted.has(file) || ownerIsAlive(pid)) continue;
    try {
      const journal = await statIfPresent(file);
      const marker = await statIfPresent(file + '.retry');
      if ((marker && !marker.isFile()) || (journal && !journal.isFile())) continue;
      if (!marker && (!journal || now - journal.mtimeMs < graceMs)) continue;

      attempted.add(file);
      // A writer can die between creating the temporary marker and renaming it.
      await fs.rm(file + '.retry.tmp', { force: true });
      if (journal && now - journal.mtimeMs < TTL_MS) {
        const saved = marker ? await readMarker(file + '.retry') : {};
        if (!saved.name || !await committed(saved)) await flush(file, saved.stream);
      }
      await retirePrint(file);
    } catch { /* Keep the files for the next print invocation. */ }
    if (attempted.size === 4) break;
  }
}
