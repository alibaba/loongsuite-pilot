import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { ExportResult } from '@opentelemetry/core';
import { OTLPExporterBase, type OTLPExporterNodeConfigBase } from '@opentelemetry/otlp-exporter-base';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

export type TraceExportResult = ExportResult & { rejectedSpans?: number };

// The SDK's HTTP transport lazily requires its Node helpers.
const { convertLegacyHttpOptions, createOtlpHttpExportDelegate }: typeof import('@opentelemetry/otlp-exporter-base/node-http') =
  createRequire(import.meta.url)('@opentelemetry/otlp-exporter-base/node-http');

// The SDK drops partial success before calling back. Keep the count local to
// each export, even when requests to the same receiver overlap.
const responses = new AsyncLocalStorage<{ rejectedSpans: number }>();

export class OTLPTraceExporter extends OTLPExporterBase<ReadableSpan[]> {
  constructor(config: OTLPExporterNodeConfigBase) {
    const options = convertLegacyHttpOptions(config, 'TRACES', 'v1/traces', {
      'User-Agent': 'loongsuite-pilot',
      'Content-Type': 'application/x-protobuf',
    });
    super(createOtlpHttpExportDelegate(options, {
      serializeRequest: ProtobufTraceSerializer.serializeRequest,
      deserializeResponse(data) {
        const response = responses.getStore();
        if (!response || !data.length) return;
        try {
          const { partialSuccess } = ProtobufTraceSerializer.deserializeResponse(data);
          response.rejectedSpans = Number(partialSuccess?.rejectedSpans ?? 0);
        } catch {
          // Preserve SDK success for malformed 2xx replies without logging the body.
        }
      },
    }));
  }

  override export(spans: ReadableSpan[], done: (result: TraceExportResult) => void): void {
    const response = { rejectedSpans: 0 };
    responses.run(response, () => super.export(spans, result => done({ ...result, ...response })));
  }
}
