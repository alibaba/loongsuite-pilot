import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { buildTestEntry, cleanupTempDir, createTempDir } from '../helpers/fixture-builder.js';

async function tlsOptions(dir: string) {
  // Trust only this temporary certificate for the OTLP trace client.
  await writeFile(join(dir, 'openssl.cnf'), [
    '[req]', 'prompt=no', 'distinguished_name=dn', 'x509_extensions=ext',
    '[dn]', 'CN=localhost', '[ext]', 'subjectAltName=DNS:localhost',
  ].join('\n'));
  execFileSync('openssl', [
    'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-config', 'openssl.cnf', '-keyout', 'key.pem', '-out', 'cert.pem',
  ], { cwd: dir, stdio: 'pipe' });
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE', join(dir, 'cert.pem'));
  return { key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) };
}

async function listen(server: Server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP receiver');
  return `${host}:${address.port}`;
}

describe('OTLP trace export over gRPC and HTTP', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await createTempDir();
    vi.stubEnv('no_grpc_proxy', 'localhost,127.0.0.1');
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', '');
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', '');
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_INSECURE', 'true');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTempDir(dir);
  });

  it.each([
    { tls: false, compression: 'gzip', status: '0', captureMessageContent: true },
    { tls: true, compression: 'none', status: '0', captureMessageContent: false },
    { tls: false, compression: 'none', status: '7', captureMessageContent: false },
  ] as const)('exports matching spans over HTTP and gRPC (TLS=$tls, $compression, status=$status)',
    async ({ tls, compression, status, captureMessageContent }) => {
      const httpRequests: { path?: string; body: Buffer }[] = [];
      const grpcRequests: { headers: http2.IncomingHttpHeaders; body: Buffer }[] = [];
      const receiver = http.createServer(async (req, res) => {
        httpRequests.push({ path: req.url, body: await buffer(req) });
        res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
      });
      const grpc = tls ? http2.createSecureServer(await tlsOptions(dir)) : http2.createServer();
      grpc.on('request', async (req, res) => {
        grpcRequests.push({ headers: req.headers, body: await buffer(req) });
        res.writeHead(200, { 'content-type': 'application/grpc' });
        res.addTrailers({ 'grpc-status': status });
        if (status === '0') res.write(Buffer.alloc(5)); // Empty ExportTraceServiceResponse.
        res.end();
      });

      try {
        const flusher = new OtlpTraceFlusher({
          enabled: true, serviceName: 'pilot', dataDir: dir, protocol: 'grpc', captureMessageContent,
          endpoints: [
            { name: 'grpc', endpoint: `${tls ? 'HTTPS' : 'http'}://${await listen(grpc, 'localhost')}`,
              headers: { 'X-Test': 'metadata' }, compression },
            { name: 'http', endpoint: `http://${await listen(receiver)}`, protocol: 'http/protobuf', compression: 'none' },
          ],
        });
        const step = { 'gen_ai.turn.id': 'turn', 'gen_ai.step.id': 'step' };
        try {
          await flusher.sendBatch([
            buildTestEntry({
              ...step, 'event.name': 'llm.request', 'gen_ai.request.model': 'wire-test',
              'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: 'private-prompt' }] }],
            }),
            buildTestEntry({ ...step, 'event.name': 'llm.response', 'gen_ai.response.finish_reasons': ['stop'] }),
          ]);
        } finally {
          await flusher.shutdown();
        }

        expect(httpRequests).toHaveLength(1);
        expect(httpRequests[0].path).toBe('/v1/traces');
        expect(httpRequests[0].body.includes('wire-test')).toBe(true);
        expect(httpRequests[0].body.includes('private-prompt')).toBe(captureMessageContent);
        expect(grpcRequests).toHaveLength(1);
        const { headers, body } = grpcRequests[0];
        expect(headers[':path']).toBe('/opentelemetry.proto.collector.trace.v1.TraceService/Export');
        expect(headers['x-test']).toBe('metadata');
        expect(headers['grpc-encoding'] ?? 'identity').toBe(compression === 'gzip' ? 'gzip' : 'identity');
        // One unary gRPC frame: compression flag, 4-byte length and protobuf message.
        expect(body[0]).toBe(compression === 'gzip' ? 1 : 0);
        expect(body.readUInt32BE(1)).toBe(body.length - 5);
        const payload = body.subarray(5);
        expect(compression === 'gzip' ? gunzipSync(payload) : payload).toEqual(httpRequests[0].body);

        const counters = flusher.getEndpointCounters();
        const accepted = counters.get('http')!.outSpans;
        expect(accepted).toBeGreaterThan(0);
        expect(counters.get('grpc')).toMatchObject(status === '0'
          ? { outSpans: accepted, outFailed: 0 } : { outSpans: 0, outFailed: accepted });
        if (status !== '0') {
          const failed = join(dir, 'logs', 'otlp-failed');
          const files = await readdir(failed);
          expect(files).toHaveLength(1);
          expect(files[0]).toContain('__grpc-');
          const saved = await readFile(join(failed, files[0]), 'utf8');
          expect(saved.trim().split('\n')).toHaveLength(accepted);
          expect(JSON.parse(saved.split('\n')[0])._error).toMatchObject({ grpcStatus: 7, message: 'gRPC 7' });
          expect(saved).not.toContain('private-prompt');
        }
      } finally {
        await Promise.all([grpc, receiver].map(server => new Promise(resolve => server.close(resolve))));
      }
    });
});
