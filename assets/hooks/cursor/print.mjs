// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { createPrintUsage } from './print-usage.mjs';

// Only this invocation and its hooks share a journal. Forward the original
// bytes with backpressure, independently of best-effort usage collection.
process.env.LOONGSUITE_CURSOR_PRINT_ID = randomBytes(16).toString('hex');
const child = spawn('cursor-agent', ['--print', '--output-format', 'stream-json', ...process.argv.slice(2)], {
  env: { ...process.env, CURSOR_EMIT_MODEL_CALL_USAGE: '1' },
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
    await finishPrintRun(code === 0 ? usage?.finish() : undefined);
  } catch {
    console.error('Pilot could not collect Cursor CLI usage.');
  }
  if (signal) {
    process.off(signal, forward);
    process.kill(process.pid, signal);
  }
});
