import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createGrpcServer } from 'node:http2';
import { createRequire } from 'node:module';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { CodexTurnJournal } from '../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { buildTestEntry, cleanupTempDir, createTempDir } from '../helpers/fixture-builder.js';

const require = createRequire(import.meta.url);
const { diag } = require('@opentelemetry/api');
const root = require('@opentelemetry/otlp-transformer/build/src/generated/root.js');
const { ExportTraceServiceRequest, ExportTraceServiceResponse } = root.opentelemetry.proto.collector.trace.v1;
const log = vi.hoisted(() => vi.fn());
vi.mock('../../src/utils/logger.js', () => ({
  createLogger: () => ({ debug: log, info: log, warn: log, error: log }),
}));

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing OTLP receiver address');
  return `http://127.0.0.1:${address.port}`;
}

function reply(rejectedSpans?: number) {
  return ExportTraceServiceResponse.encode(rejectedSpans === undefined ? {} : {
    partialSuccess: { rejectedSpans, errorMessage: 'private receiver text' },
  }).finish();
}

it.each([200, 403])('counts HTTP and gRPC rejections without replaying partial success (HTTP %i)', async status => {
  const dir = await createTempDir();
  const warn = vi.spyOn(diag, 'warn');
  log.mockClear();
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', '');
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', '');
  vi.stubEnv('no_grpc_proxy', '127.0.0.1');
  const batches: Record<string, number[]> = { other: [], warning: [], partial: [] };
  const receiver = createServer(async (req, res) => {
    const name = req.url?.split('/')[1];
    if (!name || !batches[name]) return res.writeHead(404).end();
    const body = await buffer(req);
    const request = ExportTraceServiceRequest.decode(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
    let count = 0;
    for (const resource of request.resourceSpans) {
      for (const scope of resource.scopeSpans) count += scope.spans.length;
    }
    batches[name].push(count);
    if (name === 'other' && status === 403 && batches.other.length === 1) return res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'application/x-protobuf' });
    res.end(name === 'other' ? reply() : reply(name === 'partial' ? 1 : 0));
  });
  let grpcCalls = 0;
  const grpc = createGrpcServer(async (req, res) => {
    await buffer(req);
    grpcCalls++;
    const body = reply(2);
    const frame = Buffer.alloc(5);
    frame.writeUInt32BE(body.length, 1);
    res.writeHead(200, { 'content-type': 'application/grpc' });
    res.addTrailers({ 'grpc-status': '0' });
    res.end(Buffer.concat([frame, body]));
  });

  try {
    const http = await listen(receiver);
    const endpoints = [
      ...Object.keys(batches).map(name => ({ name, endpoint: `${http}/${name}` })),
      { name: 'grpc', endpoint: await listen(grpc), protocol: 'grpc' as const },
    ];
    const step = { 'gen_ai.agent.type': 'codex', 'gen_ai.turn.id': 'turn', 'gen_ai.step.id': 'step' };
    const entries = [
      buildTestEntry({ ...step, 'event.name': 'llm.request', 'gen_ai.request.model': 'private span text' }),
      buildTestEntry({
        ...step, 'event.name': 'llm.response', 'gen_ai.response.finish_reasons': ['stop'],
        'gen_ai.turn.end': true, 'agent.codex.turn_status': 'completed',
      }),
    ];

    async function run(restart: boolean) {
      const journal = new CodexTurnJournal(join(dir, 'journal'));
      const flusher = new OtlpTraceFlusher({
        enabled: true, protocol: 'http/protobuf', serviceName: 'test', dataDir: dir, endpoints,
      }, undefined, undefined, journal);
      try {
        if (restart) await flusher.start();
        else await flusher.sendBatch(entries);
      } finally {
        await flusher.shutdown();
      }
      expect(await journal.isAcknowledged(entries[0])).toBe(restart || status === 200);
      return flusher.getEndpointCounters();
    }

    const first = await run(false);
    expect(batches).toEqual({ other: [4], warning: [4], partial: [4] });
    expect(first.get('other')?.outSpans).toBe(status === 200 ? 4 : 0);
    expect(first.get('warning')).toMatchObject({ inSpans: 4, outSpans: 4, outFailed: 0 });
    const partial = first.get('partial')!;
    expect(partial).toMatchObject({ inSpans: 4, outSpans: 3, outFailed: 1 });
    expect(partial.outBytes).toBe(Math.round(partial.inBytes * 3 / 4));
    expect(first.get('grpc')).toMatchObject({ inSpans: 4, outSpans: 2, outFailed: 2 });
    await run(true);
    expect(grpcCalls).toBe(1);
    expect(batches).toEqual({ other: status === 403 ? [4, 4] : [4], warning: [4], partial: [4] });
    expect(JSON.stringify([log.mock.calls, warn.mock.calls])).not.toMatch(/private (receiver|span) text/);
  } finally {
    warn.mockRestore();
    vi.unstubAllEnvs();
    await Promise.all([grpc, receiver].map(server => new Promise(resolve => server.close(resolve))));
    await cleanupTempDir(dir);
  }
});
