import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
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

it.each([200, 403])('counts rejected spans without replaying partial success when another target returns HTTP %i', async status => {
  const dir = await createTempDir();
  const warn = vi.spyOn(diag, 'warn');
  log.mockClear();
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', '');
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', '');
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
    const reply = name === 'other' ? {} : {
      partialSuccess: { rejectedSpans: name === 'partial' ? 1 : 0, errorMessage: 'private receiver text' },
    };
    res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end(ExportTraceServiceResponse.encode(reply).finish());
  });

  try {
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const address = receiver.address();
    if (!address || typeof address === 'string') throw new Error('Missing OTLP receiver address');
    const endpoints = Object.keys(batches).map(name => ({ name, endpoint: `http://127.0.0.1:${address.port}/${name}` }));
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
    await run(true);
    expect(batches).toEqual({ other: status === 403 ? [4, 4] : [4], warning: [4], partial: [4] });
    expect(JSON.stringify([log.mock.calls, warn.mock.calls])).not.toMatch(/private (receiver|span) text/);
  } finally {
    warn.mockRestore();
    vi.unstubAllEnvs();
    await new Promise(resolve => receiver.close(resolve));
    await cleanupTempDir(dir);
  }
});
