// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CURSOR_DATA_DIR, CURSOR_JOURNAL_DIR, CURSOR_JOURNAL_FILE } from './event-journal.mjs';

const TTL_MS = 24 * 60 * 60 * 1000;
const HISTORY = path.join(CURSOR_DATA_DIR, 'logs', 'cursor', 'history');
const PENDING = path.join(CURSOR_JOURNAL_DIR, 'history.pending');
const EXCLUSIVE = { mode: 0o600, flag: 'wx' };

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function ownerIsAlive(pid) {
  if (!pid) return false;
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// Match src/utils/file-identity.ts. Linux can report ctime as birthtime.
function fileIdentity({ dev, ino, birthtimeMs }) {
  const id = `${dev}:${ino}`;
  return process.platform === 'darwin' || process.platform === 'win32' ? `${id}:${birthtimeMs}` : id;
}

function validRange({ name, start, end }) {
  return typeof name === 'string' && /^cursor-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)
    && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start;
}

// Only one append can be in flight under the assembly lock. Keep its exact
// bytes until it finishes: reassembly changes event IDs and may redact content.
export async function appendPrintHistory(file, stream, history, content) {
  const bytes = Buffer.from(content);
  const target = await fs.open(history, 'a');
  try {
    const stat = await target.stat();
    const start = stat.size;
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const marker = {
      name: path.basename(history), start, end: start + bytes.length - 1, hash, identity: fileIdentity(stat),
    };
    await stageAppend(file, stream, marker, bytes);
    try {
      await fs.appendFile(target, bytes);
    } catch (error) {
      await rollbackPartialAppend(marker, bytes);
      await fs.unlink(PENDING);
      throw error;
    }
    await fs.unlink(PENDING);
  } finally {
    await target.close();
  }
}

async function stageAppend(file, stream, marker, bytes) {
  const tmp = file + '.retry.tmp';
  try {
    // A second ENOSPC must not truncate a previous retry's per-call usage.
    await fs.writeFile(tmp, JSON.stringify({ stream, ...marker }), EXCLUSIVE);
    await fs.rename(tmp, file + '.retry');
    await fs.writeFile(tmp, [JSON.stringify(marker) + '\n', bytes], EXCLUSIVE);
    await fs.rename(tmp, PENDING);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

// Repair before another writer appends, independent of the retry budget and
// journal lifetime. Only the journal can be replayed under the current policy.
export async function recoverInterruptedAppend() {
  if (!(await statIfPresent(PENDING))?.isFile()) return;
  const data = await fs.readFile(PENDING);
  const split = data.indexOf('\n');
  const marker = parseMarker(data.toString('utf8', 0, split));
  const bytes = data.subarray(split + 1);
  if (validRange(marker) && marker.end - marker.start + 1 === bytes.length
    && crypto.createHash('sha256').update(bytes).digest('hex') === marker.hash) {
    await rollbackPartialAppend(marker, bytes);
  }
  await fs.unlink(PENDING);
}

async function rollbackPartialAppend({ name, start, end, identity }, bytes) {
  const history = path.join(HISTORY, name);
  const info = await statIfPresent(history);
  if (!info?.isFile() || info.size <= start || info.size > end) return;
  const handle = await fs.open(history, 'r+');
  try {
    if (fileIdentity(await handle.stat()) !== identity) return;
    let offset = 0;
    for await (const chunk of handle.createReadStream({ start, autoClose: false })) {
      if (!chunk.equals(bytes.subarray(offset, offset + chunk.length))) return;
      offset += chunk.length;
    }
    if (start + offset === info.size && (await handle.stat()).size === info.size) await handle.truncate(start);
  } finally {
    await handle.close();
  }
}

async function committed(marker) {
  if (!validRange(marker)) return false;
  const { name, start, end, hash } = marker;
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

function parseMarker(text) {
  let saved;
  try { saved = JSON.parse(text); } catch { return {}; } // ENOSPC can leave a partial marker.
  // Older markers contain only the usage stream.
  return saved?.name ? saved : { stream: saved };
}

export async function retryPrintRuns(now, graceMs, flush) {
  await recoverInterruptedAppend();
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
        const saved = marker ? parseMarker(await fs.readFile(file + '.retry', 'utf8')) : {};
        if (!saved.name || !await committed(saved)) await flush(file, saved.stream);
      }
      await retirePrint(file);
    } catch { /* Keep the files for the next print invocation. */ }
    if (attempted.size === 4) break;
  }
}
