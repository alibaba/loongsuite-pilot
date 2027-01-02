import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { ExportResult } from '@opentelemetry/core';
import { OTLPExporterBase, type OTLPExporterNodeConfigBase } from '@opentelemetry/otlp-exporter-base';
import type { OTLPGRPCExporterConfigNode } from '@opentelemetry/otlp-grpc-exporter-base';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

export type TraceExportResult = ExportResult & { rejectedSpans?: number };
type Config =
  | (OTLPExporterNodeConfigBase & { protocol: 'http/protobuf' })
  | (OTLPGRPCExporterConfigNode & { protocol: 'grpc' });
const require = createRequire(import.meta.url);

// Both SDK transports drop partial success before calling back. Keep the
// count local to each export, including concurrent calls to one receiver.
const responses = new AsyncLocalStorage<{ rejectedSpans: number }>();
const serializer = {
  serializeRequest: ProtobufTraceSerializer.serializeRequest,
  deserializeResponse(data: Uint8Array) {
    const response = responses.getStore();
    if (!response || !data.length) return;
    try {
      const { partialSuccess } = ProtobufTraceSerializer.deserializeResponse(data);
      response.rejectedSpans = Number(partialSuccess?.rejectedSpans ?? 0);
    } catch {
      // Preserve SDK success without logging a malformed reply or receiver text.
    }
  },
};

function delegate(config: Config) {
  if (config.protocol === 'grpc') {
    const { convertLegacyOtlpGrpcOptions, createOtlpGrpcExportDelegate }: typeof import('@opentelemetry/otlp-grpc-exporter-base') =
      require('@opentelemetry/otlp-grpc-exporter-base');
    return createOtlpGrpcExportDelegate(convertLegacyOtlpGrpcOptions(config, 'TRACES'), serializer,
      'TraceExportService', '/opentelemetry.proto.collector.trace.v1.TraceService/Export');
  }
  const { convertLegacyHttpOptions, createOtlpHttpExportDelegate }: typeof import('@opentelemetry/otlp-exporter-base/node-http') =
    require('@opentelemetry/otlp-exporter-base/node-http');
  const options = convertLegacyHttpOptions(config, 'TRACES', 'v1/traces', {
    'User-Agent': 'loongsuite-pilot',
    'Content-Type': 'application/x-protobuf',
  });
  return createOtlpHttpExportDelegate(options, serializer);
}

export class OTLPTraceExporter extends OTLPExporterBase<ReadableSpan[]> {
  constructor(config: Config) {
    super(delegate(config));
  }

  override export(spans: ReadableSpan[], done: (result: TraceExportResult) => void): void {
    const response = { rejectedSpans: 0 };
    responses.run(response, () => super.export(spans, result => done({ ...result, ...response })));
  }
}
