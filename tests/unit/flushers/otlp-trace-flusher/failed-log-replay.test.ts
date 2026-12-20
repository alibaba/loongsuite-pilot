import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import * as path from 'node:path';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { cleanupTempDir, createTempDir } from '../../../helpers/fixture-builder.js';
import {
  OtlpTraceFlusher,
  type OtlpExporterFactory,
} from '../../../../src/flushers/otlp-trace-flusher.js';
import { createReadableSpanToOtlpSpanJsonArray } from '../../../../src/flushers/otlp-json-serializer.js';

type ExportBehavior = 'success' | 'fail' | 'reject';

function makeSpan(options: {
  traceId?: string;
  name?: string;
  agentType?: string;
  payload?: string;
} = {}) {
  const traceId = options.traceId ?? 'a'.repeat(32);
  return {
    spanContext: () => ({
      traceId,
      spanId: traceId.slice(0, 16),
      traceFlags: 1,
    }),
    parentSpanId: undefined,
    name: options.name ?? 'replayed-span',
    kind: 0,
    startTime: [1000, 0] as [number, number],
    endTime: [1001, 0] as [number, number],
    attributes: {
      'gen_ai.agent.type': options.agentType ?? 'claude-code',
      ...(options.payload ? { 'gen_ai.input.messages': options.payload } : {}),
    },
    status: { code: 0 },
    resource: {
      attributes: {
        'service.name': `test-pilot-${options.agentType ?? 'claude-code'}`,
        'gen_ai.agent.type': options.agentType ?? 'claude-code',
      },
    },
    events: [],
    links: [],
    duration: [1, 0] as [number, number],
    ended: true,
    instrumentationLibrary: { name: 'test', version: '1.0.0' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

function failedLogLine(span: ReturnType<typeof makeSpan>, errorMessage = 'HTTP 503'): string {
  const [line] = createReadableSpanToOtlpSpanJsonArray([span as any]);
  const record = JSON.parse(line);
  record._error = { code: 2, message: errorMessage };
  return JSON.stringify(record);
}

function failedFileName(
  agentType: string,
  endpointName: string,
  date = '2026-12-19',
  serviceName = 'test-pilot',
): string {
  const safeEndpoint = endpointName.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${serviceName}-${agentType}__${safeEndpoint}-${date}.jsonl`;
}

describe('OtlpTraceFlusher failed-log replay', () => {
  let dataDir: string;
  let failedDir: string;

  beforeEach(async () => {
    dataDir = await createTempDir('otlp-failed-replay-');
    failedDir = path.join(dataDir, 'logs', 'otlp-failed');
    await fs.mkdir(failedDir, { recursive: true });
  });

  afterEach(async () => {
    await cleanupTempDir(dataDir);
  });

  function buildFlusher(options: {
    config?: Record<string, unknown>;
    endpoints?: Array<{ name: string; endpoint: string }>;
    behavior?: (context: { name: string; url: string; spans: ReadableSpan[]; call: number }) => ExportBehavior;
  } = {}) {
    const calls: Array<{ name: string; url: string; spans: ReadableSpan[] }> = [];
    let call = 0;
    const behavior = options.behavior ?? (() => 'success' as const);
    const factory: OtlpExporterFactory = ({ url, name }) => ({
      export(spans, callback) {
        calls.push({ name, url, spans });
        const action = behavior({ name, url, spans, call: call++ });
        if (action === 'success') {
          callback({ code: ExportResultCode.SUCCESS });
        } else if (action === 'reject') {
          callback({ code: ExportResultCode.FAILED, error: Object.assign(new Error('HTTP 400 bad request'), { code: 400 }) });
        } else {
          callback({ code: ExportResultCode.FAILED, error: new Error('HTTP 503 service unavailable') });
        }
      },
      shutdown: async () => undefined,
    });
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: options.endpoints ?? [{ name: 'primary', endpoint: 'http://primary:4318' }],
      protocol: 'http/protobuf',
      serviceName: 'test-pilot',
      dataDir,
      replayFailedLogs: true,
      replayFailedIntervalMs: 0,
      ...options.config,
    }, undefined, factory);
    return { flusher, calls };
  }

  it('does not replay failed logs unless otlpTrace.replay is enabled', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher({ config: { replayFailedLogs: false } });

    await flusher.start();
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(calls).toHaveLength(0);
    await expect(fs.readFile(file, 'utf8')).resolves.toContain('replayed-span');
    await flusher.shutdown();
  });

  it('replays persisted spans, deletes delivered lines, and reuses endpoint routing', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    const spans = [
      makeSpan({ traceId: '1'.repeat(32), name: 'first-span' }),
      makeSpan({ traceId: '2'.repeat(32), name: 'second-span' }),
    ];
    await fs.writeFile(file, spans.map(span => `${failedLogLine(span)}\n`).join(''));
    const { flusher, calls } = buildFlusher();

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe('primary');
    expect(calls[0].spans).toHaveLength(2);
    expect(calls[0].spans.map(span => span.name)).toEqual(['first-span', 'second-span']);
    expect(calls[0].spans[0].spanContext().traceId).toBe('1'.repeat(32));
    expect(summary).toMatchObject({
      filesScanned: 1,
      filesReplayed: 1,
      filesPartial: 0,
      linesReplayed: 2,
      linesFailed: 0,
      linesMalformed: 0,
    });
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const counters = flusher.getEndpointCounters().get('primary');
    expect(counters?.outSpans).toBe(2);
    expect(counters?.inSpans).toBe(0);
    await flusher.shutdown();
  });

  it('keeps failed records when the backend is still unavailable and does not duplicate failed logs', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    const content = Array.from({ length: 2 }, (_, index) =>
      `${failedLogLine(makeSpan({ traceId: `${index + 1}`.repeat(32) }))}\n`).join('');
    await fs.writeFile(file, content);
    const { flusher, calls } = buildFlusher({ behavior: () => 'fail' });

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(summary.linesReplayed).toBe(0);
    expect(summary.linesFailed).toBe(2);
    expect(summary.filesReplayed).toBe(0);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe(content);
    const entries = await fs.readdir(failedDir);
    expect(entries).toEqual([path.basename(file)]);
    await flusher.shutdown();
  });

  it('replays only to the backend encoded in the failed-log filename', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'secondary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher({
      endpoints: [
        { name: 'primary', endpoint: 'http://primary:4318' },
        { name: 'secondary', endpoint: 'http://secondary:4318' },
      ],
    });

    const summary = await flusher.replayFailedLogs();

    expect(calls.map(call => call.name)).toEqual(['secondary']);
    expect(summary.filesReplayed).toBe(1);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await flusher.shutdown();
  });

  it('removes replayed lines while leaving malformed lines on disk', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    const valid = failedLogLine(makeSpan({ name: 'valid-span' }));
    await fs.writeFile(file, `${valid}\n{not-json\n`);
    const { flusher, calls } = buildFlusher();

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(calls[0].spans).toHaveLength(1);
    expect(summary).toMatchObject({
      filesReplayed: 0,
      filesPartial: 1,
      linesReplayed: 1,
      linesMalformed: 1,
    });
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('{not-json\n');

    const secondSummary = await flusher.replayFailedLogs();
    expect(calls).toHaveLength(1);
    expect(secondSummary.linesReplayed).toBe(0);
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('{not-json\n');
    await flusher.shutdown();
  });

  it('preserves records appended to the same file while an export is in flight', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    const originalLine = failedLogLine(makeSpan({ traceId: 'a'.repeat(32), name: 'original' }));
    const appendedLine = failedLogLine(makeSpan({ traceId: 'b'.repeat(32), name: 'appended' }));
    await fs.writeFile(file, `${originalLine}\n`);
    const { flusher, calls } = buildFlusher({
      behavior: () => {
        appendFileSync(file, `${appendedLine}\n`);
        return 'success';
      },
    });

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(calls[0].spans[0].name).toBe('original');
    expect(summary.linesReplayed).toBe(1);
    expect(summary.filesPartial).toBe(1);
    const remaining = await fs.readFile(file, 'utf8');
    expect(remaining.split('\n').filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(remaining).name).toBe('appended');
    await flusher.shutdown();
  });

  it('splits large replays into bounded batches and drains the file', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    const lines = Array.from({ length: 5 }, (_, index) =>
      failedLogLine(makeSpan({
        traceId: `${index + 1}`.repeat(32),
        payload: 'x'.repeat(600),
      })));
    await fs.writeFile(file, lines.map(line => `${line}\n`).join(''));
    const { flusher, calls } = buildFlusher({ config: { maxExportBatchBytes: 1024 } });

    const summary = await flusher.replayFailedLogs();

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.reduce((count, call) => count + call.spans.length, 0)).toBe(5);
    expect(summary.linesReplayed).toBe(5);
    expect(summary.filesReplayed).toBe(1);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await flusher.shutdown();
  });

  it('stops replaying a rejected backend for the rest of the cycle', async () => {
    const first = path.join(failedDir, failedFileName('claude-code', 'primary', '2026-12-18'));
    const second = path.join(failedDir, failedFileName('claude-code', 'primary', '2026-12-19'));
    await fs.writeFile(first, `${failedLogLine(makeSpan({ traceId: '1'.repeat(32) }))}\n`);
    await fs.writeFile(second, `${failedLogLine(makeSpan({ traceId: '2'.repeat(32) }))}\n`);
    await fs.utimes(first, new Date('2026-12-18T00:00:00Z'), new Date('2026-12-18T00:00:00Z'));
    await fs.utimes(second, new Date('2026-12-19T00:00:00Z'), new Date('2026-12-19T00:00:00Z'));
    const { flusher, calls } = buildFlusher({ behavior: () => 'reject' });

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(summary.linesFailed).toBe(1);
    await expect(fs.lstat(first)).resolves.toBeDefined();
    await expect(fs.lstat(second)).resolves.toBeDefined();
    await flusher.shutdown();
  });

  it('supports legacy undated files and rotated segments', async () => {
    const legacy = path.join(failedDir, 'test-pilot-claude-code__primary.jsonl');
    const rotated = path.join(failedDir, 'test-pilot-claude-code__primary.part-0123456789abcdef0123456789abcdef-2026-12-18.jsonl');
    await fs.writeFile(legacy, `${failedLogLine(makeSpan({ traceId: '3'.repeat(32), name: 'legacy' }))}\n`);
    await fs.writeFile(rotated, `${failedLogLine(makeSpan({ traceId: '4'.repeat(32), name: 'rotated' }))}\n`);
    const { flusher, calls } = buildFlusher();

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(2);
    expect(summary.filesReplayed).toBe(2);
    expect(summary.linesReplayed).toBe(2);
    await expect(fs.readdir(failedDir)).resolves.toEqual([]);
    await flusher.shutdown();
  });

  it('replays asynchronously on start when enabled and clears the timer on shutdown', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher({ config: { replayFailedIntervalMs: 60000 } });

    await flusher.start();
    for (let i = 0; i < 100 && calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(calls).toHaveLength(1);
    expect((flusher as any).failedLogReplayTimer).toBeDefined();
    await flusher.shutdown();
    expect((flusher as any).failedLogReplayTimer).toBeUndefined();
  });

  it('maps sanitized endpoint filenames back to the configured backend', async () => {
    const endpointName = 'team/primary';
    const file = path.join(failedDir, failedFileName('claude-code', endpointName));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher({
      endpoints: [{ name: endpointName, endpoint: 'http://team-primary:4318' }],
    });

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe(endpointName);
    expect(summary.filesReplayed).toBe(1);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await flusher.shutdown();
  });

  it('falls back to the filename agent type when a record has no gen_ai.agent.type', async () => {
    const file = path.join(failedDir, failedFileName('codex', 'primary'));
    const record = JSON.parse(failedLogLine(makeSpan()));
    delete record.attributes['gen_ai.agent.type'];
    delete record.resource['gen_ai.agent.type'];
    await fs.writeFile(file, `${JSON.stringify(record)}\n`);
    const { flusher, calls } = buildFlusher();

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(1);
    expect(summary.linesReplayed).toBe(1);
    expect(summary.filesReplayed).toBe(1);
    await flusher.shutdown();
  });

  it('replays once on start without a periodic timer when replayIntervalMs is 0', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher();

    await flusher.start();
    for (let i = 0; i < 100 && calls.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(calls).toHaveLength(1);
    expect((flusher as any).failedLogReplayTimer).toBeUndefined();
    await flusher.shutdown();
  });

  it('skips files whose backend names sanitize to the same failed-log token', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'arm_otlp'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    const { flusher, calls } = buildFlusher({
      endpoints: [
        { name: 'arm otlp', endpoint: 'http://arm-a:4318' },
        { name: 'arm_otlp', endpoint: 'http://arm-b:4318' },
      ],
    });

    const summary = await flusher.replayFailedLogs();

    expect(calls).toHaveLength(0);
    expect(summary.filesScanned).toBe(0);
    await expect(fs.lstat(file)).resolves.toBeDefined();
    await flusher.shutdown();
  });

  it('replays when maxExportBatchBytes is non-positive instead of silently skipping', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan({ traceId: '1'.repeat(32) }))}\n${failedLogLine(makeSpan({ traceId: '2'.repeat(32) }))}\n`);
    const { flusher, calls } = buildFlusher({ config: { maxExportBatchBytes: 0 } });

    const summary = await flusher.replayFailedLogs();

    expect(calls.flatMap(call => call.spans)).toHaveLength(2);
    expect(summary.linesReplayed).toBe(2);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await flusher.shutdown();
  });

  it('resolves replay interval defaults, clamps positive values, and treats non-positive as startup-only', async () => {
    const make = (replayFailedIntervalMs?: number) => new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'primary', endpoint: 'http://primary:4318' }],
      protocol: 'http/protobuf',
      serviceName: 'test-pilot',
      dataDir,
      replayFailedLogs: true,
      ...(replayFailedIntervalMs === undefined ? {} : { replayFailedIntervalMs }),
    });
    const cases: Array<[number | undefined, number]> = [
      [undefined, 300000],
      [5, 10000],
      [60000, 60000],
      [0, 0],
      [-1, 0],
      [Number.NaN, 0],
    ];
    for (const [input, expected] of cases) {
      const flusher = make(input);
      expect((flusher as any).replayFailedIntervalMs).toBe(expected);
      await flusher.shutdown();
    }
  });

  it('waits for an in-flight replay before completing shutdown', async () => {
    const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
    await fs.writeFile(file, `${failedLogLine(makeSpan())}\n`);
    let release!: () => void;
    let exportStarted!: () => void;
    const started = new Promise<void>((resolve) => { exportStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const factory: OtlpExporterFactory = () => ({
      export(_spans, callback) {
        exportStarted();
        void gate.then(() => callback({ code: ExportResultCode.SUCCESS }));
      },
      shutdown: async () => undefined,
    });
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      endpoints: [{ name: 'primary', endpoint: 'http://primary:4318' }],
      protocol: 'http/protobuf',
      serviceName: 'test-pilot',
      dataDir,
      replayFailedLogs: true,
      replayFailedIntervalMs: 0,
    }, undefined, factory);

    const replay = flusher.replayFailedLogs();
    await started;
    let shutdownCompleted = false;
    const shutdown = flusher.shutdown().then(() => { shutdownCompleted = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(shutdownCompleted).toBe(false);
    release();
    await shutdown;
    const summary = await replay;
    expect(summary.linesReplayed).toBe(1);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not stop replaying other backends when a failed-log file cannot be read',
    async () => {
      const unreadable = path.join(failedDir, failedFileName('claude-code', 'primary'));
      const readable = path.join(failedDir, failedFileName('claude-code', 'secondary'));
      await fs.writeFile(unreadable, `${failedLogLine(makeSpan())}\n`);
      await fs.writeFile(readable, `${failedLogLine(makeSpan({ traceId: 'e'.repeat(32) }))}\n`);
      await fs.chmod(unreadable, 0o000);
      const { flusher, calls } = buildFlusher({
        endpoints: [
          { name: 'primary', endpoint: 'http://primary:4318' },
          { name: 'secondary', endpoint: 'http://secondary:4318' },
        ],
      });
      try {
        const summary = await flusher.replayFailedLogs();
        expect(calls.map(call => call.name)).toEqual(['secondary']);
        expect(summary.filesReplayed).toBe(1);
      } finally {
        await fs.chmod(unreadable, 0o600).catch(() => undefined);
        await flusher.shutdown();
      }
      await expect(fs.lstat(unreadable)).resolves.toBeDefined();
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps lines on disk and survives when the rewrite cannot create a temporary file',
    async () => {
      const file = path.join(failedDir, failedFileName('claude-code', 'primary'));
      const line = failedLogLine(makeSpan());
      await fs.writeFile(file, `${line}\n`);
      const { flusher, calls } = buildFlusher();
      try {
        await fs.chmod(failedDir, 0o500);
        const summary = await flusher.replayFailedLogs();
        expect(calls).toHaveLength(1);
        expect(summary.linesReplayed).toBe(0);
        expect(summary.filesPartial).toBe(1);
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(`${line}\n`);
        expect((await fs.readdir(failedDir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      } finally {
        await fs.chmod(failedDir, 0o700);
      }
      const retry = await flusher.replayFailedLogs();
      expect(retry.linesReplayed).toBe(1);
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      await flusher.shutdown();
    },
  );

  it('skips unrecognized files and returns an empty summary when the directory is absent', async () => {
    const unknown = path.join(failedDir, 'unrelated-file.jsonl');
    await fs.writeFile(unknown, 'ignored\n');
    const { flusher, calls } = buildFlusher();

    const summary = await flusher.replayFailedLogs();
    expect(calls).toHaveLength(0);
    expect(summary.filesScanned).toBe(0);
    await expect(fs.readFile(unknown, 'utf8')).resolves.toBe('ignored\n');

    await fs.rm(failedDir, { recursive: true, force: true });
    const empty = await flusher.replayFailedLogs();
    expect(empty).toEqual({
      filesScanned: 0,
      filesReplayed: 0,
      filesPartial: 0,
      linesReplayed: 0,
      linesFailed: 0,
      linesMalformed: 0,
      bytesReplayed: 0,
    });
    await flusher.shutdown();
  });
});
