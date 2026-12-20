import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { SpanKind, SpanStatusCode, createTraceState } from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';
import { cleanupTempDir, createTempDir } from '../../../helpers/fixture-builder.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { createReadableSpanToOtlpSpanJsonArray } from '../../../../src/flushers/otlp-json-serializer.js';

const require = createRequire(import.meta.url);
const otlpRoot = require('@opentelemetry/otlp-transformer/build/src/generated/root.js');
const ExportTraceServiceRequest =
  otlpRoot.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;

interface CapturedRequest {
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function makeSpan(options: { traceId: string; spanId: string; name: string; rich?: boolean }) {
  const rich = options.rich === true;
  return {
    spanContext: () => ({
      traceId: options.traceId,
      spanId: options.spanId,
      traceFlags: 1,
      ...(rich ? { traceState: createTraceState('vendor=value') } : {}),
    }),
    parentSpanId: rich ? 'c'.repeat(16) : undefined,
    name: options.name,
    kind: rich ? SpanKind.CLIENT : SpanKind.INTERNAL,
    startTime: [1000, 123] as [number, number],
    endTime: [1001, 456] as [number, number],
    attributes: rich
      ? {
          'gen_ai.agent.type': 'claude-code',
          'gen_ai.request.model': 'test-model',
          'gen_ai.retry.count': 2,
          'gen_ai.cached': true,
          'gen_ai.tags': ['a', 'b'],
        }
      : { 'gen_ai.agent.type': 'claude-code' },
    status: rich
      ? { code: SpanStatusCode.ERROR, message: 'upstream failed' }
      : { code: SpanStatusCode.UNSET },
    resource: new Resource({
      'service.name': 'test-pilot-claude-code',
      'gen_ai.agent.type': 'claude-code',
      'host.name': 'replay-host',
    }),
    events: rich
      ? [{
          name: 'exception',
          time: [1000, 500] as [number, number],
          attributes: { 'exception.type': 'TypeError' },
          droppedAttributesCount: 1,
        }]
      : [],
    links: rich
      ? [{
          context: {
            traceId: 'd'.repeat(32),
            spanId: 'e'.repeat(16),
            traceFlags: 1,
            traceState: createTraceState('vendor=link'),
          },
          attributes: { 'link.kind': 'upstream' },
          droppedAttributesCount: 2,
        }]
      : [],
    duration: [1, 333] as [number, number],
    ended: true,
    instrumentationLibrary: { name: 'test-instrumentation', version: '1.2.3' },
    droppedAttributesCount: rich ? 3 : 0,
    droppedEventsCount: rich ? 4 : 0,
    droppedLinksCount: rich ? 5 : 0,
  };
}

function attributeMap(attributes: Array<{ key?: string | null; value?: Record<string, unknown> }> | undefined) {
  const map: Record<string, Record<string, unknown>> = {};
  for (const attribute of attributes ?? []) {
    if (attribute.key) map[attribute.key] = attribute.value ?? {};
  }
  return map;
}

describe('OtlpTraceFlusher failed-log replay with the real OTLP exporter', () => {
  let dataDir: string;
  let failedDir: string;
  let server: http.Server | undefined;
  let flusher: OtlpTraceFlusher | undefined;

  beforeEach(async () => {
    dataDir = await createTempDir('otlp-failed-replay-otlp-');
    failedDir = path.join(dataDir, 'logs', 'otlp-failed');
    await fs.mkdir(failedDir, { recursive: true });
  });

  afterEach(async () => {
    await flusher?.shutdown().catch(() => undefined);
    flusher = undefined;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await cleanupTempDir(dataDir);
  });

  it('replays persisted records as valid OTLP protobuf using the configured headers and endpoint', async () => {
    const requests: CapturedRequest[] = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const spans = [
      makeSpan({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'rich-span', rich: true }),
      makeSpan({ traceId: '2'.repeat(32), spanId: '3'.repeat(16), name: 'plain-span' }),
    ];
    const fileName = 'test-pilot-claude-code__primary-2026-12-20.jsonl';
    const filePath = path.join(failedDir, fileName);
    const lines = spans.map((span) => {
      const [line] = createReadableSpanToOtlpSpanJsonArray([span as any]);
      const record = JSON.parse(line);
      record._error = { code: 2, message: 'HTTP 503' };
      return JSON.stringify(record);
    });
    await fs.writeFile(filePath, `${lines.join('\n')}\n`);

    flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{
        name: 'primary',
        endpoint: `http://127.0.0.1:${port}`,
        headers: { 'x-replay-test': 'ok' },
        compression: 'none',
      }],
      protocol: 'http/protobuf',
      serviceName: 'test-pilot',
      dataDir,
      replayFailedLogs: true,
      replayFailedIntervalMs: 0,
    });

    const summary = await flusher.replayFailedLogs();

    expect(summary).toMatchObject({
      filesScanned: 1,
      filesReplayed: 1,
      filesPartial: 0,
      linesReplayed: 2,
      linesFailed: 0,
      linesMalformed: 0,
    });
    await expect(fs.readdir(failedDir)).resolves.toEqual([]);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('/v1/traces');
    expect(requests[0].headers['x-replay-test']).toBe('ok');
    expect(String(requests[0].headers['content-type'])).toContain('application/x-protobuf');

    const decoded = ExportTraceServiceRequest.decode(requests[0].body);
    const message = ExportTraceServiceRequest.toObject(decoded, { longs: String, bytes: String });
    const resourceSpans: any[] = message.resourceSpans ?? [];
    expect(resourceSpans).toHaveLength(1);
    expect(resourceSpans[0].scopeSpans).toHaveLength(1);
    expect(resourceSpans[0].scopeSpans[0].spans).toHaveLength(2);

    const replayedSpans = resourceSpans.flatMap((resourceSpan) =>
      (resourceSpan.scopeSpans ?? []).flatMap((scopeSpan: any) =>
        (scopeSpan.spans ?? []).map((span: any) => ({
          resource: attributeMap(resourceSpan.resource?.attributes),
          scope: scopeSpan.scope,
          span,
        }))));
    expect(replayedSpans.map(({ span }) => span.name).sort()).toEqual(['plain-span', 'rich-span']);

    for (const { resource, scope } of replayedSpans) {
      expect(resource['service.name']?.stringValue).toBe('test-pilot-claude-code');
      expect(resource['gen_ai.agent.type']?.stringValue).toBe('claude-code');
      expect(resource['host.name']?.stringValue).toBe('replay-host');
      expect(scope).toMatchObject({ name: 'test-instrumentation', version: '1.2.3' });
    }

    const rich = replayedSpans.find(({ span }) => span.name === 'rich-span')!.span;
    expect(Buffer.from(rich.traceId, 'base64').toString('hex')).toBe('a'.repeat(32));
    expect(Buffer.from(rich.spanId, 'base64').toString('hex')).toBe('b'.repeat(16));
    expect(Buffer.from(rich.parentSpanId, 'base64').toString('hex')).toBe('c'.repeat(16));
    expect(rich.kind).toBe(SpanKind.CLIENT + 1);
    expect(rich.traceState).toBe('vendor=value');
    expect(rich.startTimeUnixNano).toBe('1000000000123');
    expect(rich.endTimeUnixNano).toBe('1001000000456');
    expect(rich.status).toMatchObject({ code: SpanStatusCode.ERROR, message: 'upstream failed' });
    expect(rich.droppedAttributesCount).toBe(3);
    expect(rich.droppedEventsCount).toBe(4);
    expect(rich.droppedLinksCount).toBe(5);

    const attributes = attributeMap(rich.attributes);
    expect(attributes['gen_ai.agent.type']?.stringValue).toBe('claude-code');
    expect(attributes['gen_ai.request.model']?.stringValue).toBe('test-model');
    expect(attributes['gen_ai.retry.count']?.intValue).toBe('2');
    expect(attributes['gen_ai.cached']?.boolValue).toBe(true);
    expect(attributes['gen_ai.tags']?.arrayValue).toEqual({
      values: [{ stringValue: 'a' }, { stringValue: 'b' }],
    });

    expect(rich.events).toHaveLength(1);
    expect(rich.events[0]).toMatchObject({
      name: 'exception',
      timeUnixNano: '1000000000500',
      droppedAttributesCount: 1,
    });
    expect(attributeMap(rich.events[0].attributes)['exception.type']?.stringValue).toBe('TypeError');

    expect(rich.links).toHaveLength(1);
    expect(Buffer.from(rich.links[0].traceId, 'base64').toString('hex')).toBe('d'.repeat(32));
    expect(Buffer.from(rich.links[0].spanId, 'base64').toString('hex')).toBe('e'.repeat(16));
    expect(rich.links[0].traceState).toBe('vendor=link');
    expect(attributeMap(rich.links[0].attributes)['link.kind']?.stringValue).toBe('upstream');
    expect(rich.links[0].droppedAttributesCount).toBe(2);

    const plain = replayedSpans.find(({ span }) => span.name === 'plain-span')!.span;
    expect(Buffer.from(plain.traceId, 'base64').toString('hex')).toBe('2'.repeat(32));
    expect(Buffer.from(plain.spanId, 'base64').toString('hex')).toBe('3'.repeat(16));
    expect(plain.kind).toBe(SpanKind.INTERNAL + 1);
    expect(plain.events ?? []).toEqual([]);
    expect(plain.links ?? []).toEqual([]);
  });
});
