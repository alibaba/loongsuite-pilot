import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry, OtlpTraceProtocol } from '../types/index.js';

// Stop caching partial batches if unstable IDs keep changing during an outage.
// A whole-target receipt can always be written once every batch succeeds.
const MAX_BATCH_RECEIPTS = 4096;

export function deliveryFile(dir: string, key: string): string {
  return join(dir, 'codex-delivered-' + key + '.log');
}

// Never persist names, URLs, headers, payloads or raw SDK errors. A changed
// route must not inherit a receipt just because its display name was reused.
export function targetId(url: string, headers: Record<string, string>, service: string): string {
  const canonical = Object.keys(headers).sort().map(key => [key.toLowerCase(), headers[key]]);
  return createHash('sha256').update(JSON.stringify([url, canonical, service])).digest('hex');
}

/** A receipt covers one successful batch of one immutable turn at one target.
 * The original JSONL remains the source of truth until the final turn ACK.
 * Append rather than rewrite on each batch. A torn line can only cause retry.
 */
export class TraceDelivery {
  private readonly confirmed = new Set<string>();
  private writes = Promise.resolve();
  private readonly partial = new Map<string, { index: number; failed: boolean }>();

  private constructor(private readonly file: string | undefined, private readonly source: string) {}

  static memory(): TraceDelivery {
    return new TraceDelivery(undefined, '');
  }

  // A growing source cannot use a hash of the whole turn or a batch index.
  // Stable trace/span IDs allow a restart, new suffix or changed batch limit
  // to skip exactly the leaves already accepted by this destination.
  private spanKey(target: string, span: ReadableSpan): string {
    const { traceId, spanId } = span.spanContext();
    return createHash('sha256').update('span:').update(target).update(traceId).update(spanId).digest('hex');
  }

  pending(target: string, span: ReadableSpan): boolean {
    return !this.confirmed.has(this.spanKey(target, span));
  }

  async confirm(target: string, spans: ReadableSpan[]): Promise<void> {
    await this.recordMany(spans.map(span => this.spanKey(target, span)));
  }

  static async open(dir: string, key: string, records: AgentActivityEntry[], source?: string): Promise<TraceDelivery> {
    if (!source) {
      const hash = createHash('sha256');
      for (const record of records) hash.update(JSON.stringify(record)).update('\n');
      source = hash.digest('hex');
    }
    const file = deliveryFile(dir, key);
    const receipts = new TraceDelivery(file, source);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(err => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (handle) {
      try {
        for await (const line of handle.readLines()) {
          if (/^[a-f0-9]{64}$/.test(line)) receipts.confirmed.add(line);
        }
      } finally { await handle.close(); }
    }
    return receipts;
  }

  private turn(target: string): string {
    return createHash('sha256').update(this.source).update(target).digest('hex');
  }

  // A converter is allowed to generate new span IDs on replay. Once all
  // batches succeed, the stable identity is the source turn + destination.
  async complete(target: string): Promise<void> {
    const progress = this.partial.get(target);
    if (progress && !progress.failed) await this.record(this.turn(target));
  }

  async deliver(target: string, batch: ReadableSpan[], send: () => Promise<boolean>, whole = false): Promise<boolean> {
    const turn = this.turn(target);
    if (this.confirmed.has(turn)) return true;
    if (whole) {
      if (!await send()) return false;
      await this.record(turn);
      return true;
    }
    let progress = this.partial.get(target);
    if (!progress) this.partial.set(target, progress = { index: 0, failed: false });
    const hash = createHash('sha256').update(turn).update(String(progress.index++));
    for (const span of batch) {
      const { traceId, spanId } = span.spanContext();
      hash.update(traceId).update(spanId);
    }
    const id = hash.digest('hex');
    if (this.confirmed.has(id)) return true;
    // A throw, a rejected export or a failed receipt write must all leave the
    // target incomplete. Batches of the same target are sent sequentially.
    const previous = progress.failed;
    progress.failed = true;
    if (!await send()) return false;
    if (this.confirmed.size < MAX_BATCH_RECEIPTS) await this.record(id);
    progress.failed = previous;
    return true;
  }

  private async record(id: string): Promise<void> {
    await this.recordMany([id]);
  }

  private async recordMany(ids: string[]): Promise<void> {
    const file = this.file;
    if (!file) {
      for (const id of ids) this.confirmed.add(id);
      return;
    }
    const write = this.writes.then(async () => {
      const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND |
        constants.O_NOFOLLOW, 0o600);
      try {
        // Match the journal's append + close contract. A power loss can cost
        // a receipt (and cause a retry), but never acknowledges pending data.
        // Per-batch fsync would also stall healthy multi-target turns.
        await handle.writeFile('\n' + ids.join('\n') + '\n');
      } finally { await handle.close(); }
      for (const id of ids) this.confirmed.add(id);
    });
    this.writes = write.catch(() => {});
    await write;
  }
}

// OTLP/HTTP retryable response codes. Network errors without an HTTP status
// remain eligible for backoff. Do not infer a rejection from free-form text.
export function retryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

// OTLP/gRPC retryable codes without a server RetryInfo hint.
// https://opentelemetry.io/docs/specs/otlp/#failures
export function retryableGrpcStatus(status: number): boolean {
  return [1, 4, 10, 11, 14, 15].includes(status);
}

export function exportFailure(code: number, error?: Error, protocol: OtlpTraceProtocol = 'http/protobuf') {
  const cause = error?.cause;
  const raw = (error as { code?: unknown })?.code ?? (cause as { code?: unknown })?.code;
  if (protocol === 'grpc' && typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 16) {
    return { code, grpcStatus: raw, message: 'gRPC ' + raw };
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599) {
    return { code, httpStatus: raw, message: 'HTTP ' + raw };
  }
  if (typeof raw === 'string' && /^(?:E[A-Z0-9_]{2,28}|UND_ERR_[A-Z_]{2,32}|ERR_TLS_[A-Z_]{2,40})$/.test(raw)) {
    return { code, networkCode: raw, message: raw };
  }
  const status = error?.message?.match(/^(?:HTTP )?([45]\d\d)\b/)?.[1];
  return { code, message: status ? 'HTTP ' + status : /timeout|timed out/i.test(error?.message ?? '')
    ? 'request timeout' : 'export failed' };
}
