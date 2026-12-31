import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@loongsuite/otel-util-genai', () => ({
  convertEventLogToTrace: vi.fn(() => ({ traceIds: [], spanCount: 0, warnings: [] })),
  ExtendedTelemetryHandler: vi.fn().mockImplementation(() => ({})),
}));

const exportFn = vi.fn((_s: unknown, cb: (r: { code: number }) => void) => cb({ code: 0 }));
const shutdownFn = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../../src/flushers/otlp-trace-exporter.js', () => ({
  OTLPTraceExporter: vi.fn().mockImplementation((opts: { url: string }) => {
    (exportFn as any).__url = opts.url;
    return { export: exportFn, shutdown: shutdownFn, __url: opts.url };
  }),
}));

import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { OTLPTraceExporter } from '../../../../src/flushers/otlp-trace-exporter.js';

describe('OtlpTraceFlusher - endpoint normalization', () => {
  beforeEach(() => {
    vi.mocked(OTLPTraceExporter).mockClear();
    exportFn.mockClear();
  });

  it('uses the service address for gRPC and the trace path for HTTP in the same flusher', async () => {
    const factory = vi.fn(() => ({ export: exportFn, shutdown: shutdownFn }));
    const endpoint = 'https://collector.example.org:443';
    const flusher = new OtlpTraceFlusher({
      enabled: true, protocol: 'grpc', serviceName: 'test',
      endpoints: [
        { name: 'grpc', endpoint },
        { name: 'http', endpoint, protocol: 'http/protobuf' },
      ],
    }, undefined, factory);

    await flusher.exportSpansForAgent('codex', []);
    await flusher.shutdown();
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'grpc', url: endpoint }));
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({
      protocol: 'http/protobuf', url: endpoint + '/v1/traces',
    }));
  });

  it('appends /v1/traces when not present', async () => {
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'primary', endpoint: 'https://example.com/apm/trace/opentelemetry', headers: { 'x-key': 'val' } }],
      protocol: 'http/protobuf',
      serviceName: 'test',
    });

    // Use test seam to bypass converter — triggers exporter creation
    await flusher.exportSpansForAgent('claude-code', []);
    await flusher.shutdown();

    expect(OTLPTraceExporter).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/apm/trace/opentelemetry/v1/traces',
      }),
    );
  });

  it('does not double-append if already ends with /v1/traces', async () => {
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'primary', endpoint: 'https://example.com/v1/traces', headers: { 'x-key': 'val' } }],
      protocol: 'http/protobuf',
      serviceName: 'test',
    });

    await flusher.exportSpansForAgent('codex', []);
    await flusher.shutdown();

    expect(OTLPTraceExporter).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/v1/traces',
      }),
    );
  });

  it('strips trailing slash before appending', async () => {
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'primary', endpoint: 'https://example.com/otlp/', headers: { 'x-key': 'val' } }],
      protocol: 'http/protobuf',
      serviceName: 'test',
    });

    await flusher.exportSpansForAgent('codex', []);
    await flusher.shutdown();

    expect(OTLPTraceExporter).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/otlp/v1/traces',
      }),
    );
  });
});
