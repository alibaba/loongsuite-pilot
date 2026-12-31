// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createPrintUsage } from './print-usage.mjs';

// Bypass the Windows .cmd shim so prompts never pass through a shell.
function cursorCommand() {
  if (process.platform !== 'win32') return ['cursor-agent'];
  for (const entry of (process.env.PATH ?? '').split(';')) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, 'cursor-agent.exe');
    if (fs.existsSync(exe)) return [exe];
    if (!fs.existsSync(path.join(dir, 'cursor-agent.cmd'))) continue;

    const versions = path.join(dir, 'versions');
    let releases;
    try { releases = fs.readdirSync(versions); } catch { break; }
    const version = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i;
    for (const release of releases.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
      if (!version.test(release)) continue;
      const node = path.join(versions, release, 'node.exe');
      const main = path.join(versions, release, 'index.js');
      if (fs.existsSync(node) && fs.existsSync(main)) return [node, main];
    }
    break;
  }
  console.error('Could not find a runnable cursor-agent on PATH.');
  process.exit(127);
}

// Only this invocation and its hooks share a journal. Forward the original
// bytes with backpressure, independently of best-effort usage collection.
process.env.LOONGSUITE_CURSOR_PRINT_ID = `${process.pid}-${randomBytes(16).toString('hex')}`;
const [command, ...prefix] = cursorCommand();
const env = { ...process.env, CURSOR_EMIT_MODEL_CALL_USAGE: '1' };
if (prefix.length) env.CURSOR_INVOKED_AS = 'cursor-agent.cmd';
const child = spawn(command, [...prefix, '--print', '--output-format', 'stream-json', ...process.argv.slice(2)], {
  env,
  stdio: ['inherit', 'pipe', 'inherit'],
});
const decoder = new StringDecoder();
let usage = createPrintUsage();
let tail = '';
function observe(text) {
  if (!usage) return;
  try {
    const lines = (tail + text).split('\n');
    tail = lines.pop();
    for (const line of lines) if (line.trim()) usage.observe(JSON.parse(line));
    if (tail.length > 1024 * 1024) usage = undefined;
  } catch { usage = undefined; }
}

child.stdout.on('data', chunk => observe(decoder.write(chunk)));
child.stdout.pipe(process.stdout, { end: false });
const forward = signal => child.kill(signal);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, forward);
process.stdout.on('error', () => child.kill());
child.on('error', error => {
  console.error(error.message);
  process.exitCode = error.code === 'ENOENT' ? 127 : 1;
});
child.on('close', async (code, signal) => {
  if (code !== null) process.exitCode ??= code;
  observe(decoder.end() + '\n');
  try {
    const { finishPrintRun } = await import('../cursor-hook-processor.mjs');
    await finishPrintRun(code === 0 ? usage?.finish() : undefined, usage?.content);
  } catch {
    console.error('Pilot could not collect Cursor CLI usage.');
  }
  if (signal) {
    process.off(signal, forward);
    process.kill(process.pid, signal);
  }
});
