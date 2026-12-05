import * as fs from 'node:fs/promises';
import type { InputRuntimeAccumulator } from './input-runtime-metrics.js';

type Runtime = InputRuntimeAccumulator | null | undefined;

export async function readSourceFile(file: string, runtime: Runtime): Promise<string> {
  const start = runtime?.now();
  const data = await fs.readFile(file);
  if (runtime && start !== undefined) runtime.observeRead(data.length, data.length, runtime.now() - start);
  return data.toString('utf8');
}

export async function readSourceChunk(handle: fs.FileHandle, buffer: Buffer, offset: number,
  length: number, position: number, runtime: Runtime): Promise<number> {
  const start = runtime?.now();
  const { bytesRead } = await handle.read(buffer, offset, length, position);
  if (runtime && start !== undefined) runtime.observeRead(bytesRead, length, runtime.now() - start);
  return bytesRead;
}

export function parseObjectLine(line: string, parsed: () => void): Record<string, unknown> | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  parsed();
  return value as Record<string, unknown>;
}

/** The parser signals a valid source object even when its event gets filtered. */
export function* parseCommittedLines<T>(data: Buffer, parse: (line: string, parsed: () => void) => T | null,
  runtime: Runtime, options: { onCommit?: (bytes: number) => void; onInvalid?: () => void } = {}): Generator<T> {
  const batch = { bytes: data.length, records: 0, maxRecordBytes: 0, parseSuccessRecords: 0, parseFailedRecords: 0 };
  let valid = false;
  const parsed = () => { valid = true; };
  for (let start = 0; start < data.length;) {
    const lf = data.indexOf(10, start);
    const end = lf < 0 ? data.length : lf + 1;
    const line = data.toString('utf8', start, lf < 0 ? end : lf);
    const size = end - start;
    start = end;
    if (!line.trim()) {
      if (lf < 0) batch.bytes -= size;
      continue;
    }
    valid = false;
    const value = parse(line, parsed);
    if (lf < 0 && !valid) {
      // A writer can append the remainder. A valid final object is accepted for legacy trackers.
      batch.bytes -= size;
      break;
    }
    batch.records++;
    batch.maxRecordBytes = Math.max(batch.maxRecordBytes, size);
    if (valid) batch.parseSuccessRecords++;
    else options.onInvalid?.();
    if (value !== null) yield value;
  }
  batch.parseFailedRecords = batch.records - batch.parseSuccessRecords;
  options.onCommit?.(batch.bytes);
  runtime?.observeCommittedBatch(batch);
}
