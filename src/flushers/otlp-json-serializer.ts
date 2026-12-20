import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import {
  createTraceState,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Attributes,
  type AttributeValue,
  type SpanContext,
  type SpanStatus,
} from '@opentelemetry/api';
import { Resource } from '@opentelemetry/resources';

const TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const SPAN_ID_RE = /^[0-9a-f]{16}$/i;
const NANO_SECONDS_PER_SECOND = 1_000_000_000n;

type JsonRecord = Record<string, unknown>;

interface ReplayEvent {
  name: string;
  time: [number, number];
  attributes: Attributes;
  droppedAttributesCount: number;
}

interface ReplayLink {
  context: SpanContext;
  attributes: Attributes;
  droppedAttributesCount: number;
}

interface ReplayInstrumentationLibrary {
  name: string;
  version?: string;
  schemaUrl?: string;
}

/**
 * Serialize ReadableSpan[] into an array of JSON strings (one per span).
 * Each string is a JSON object representing a simplified span for debug/failed-log purposes.
 * Uses the span's public API to extract attributes, events, links, etc.
 */
export function createReadableSpanToOtlpSpanJsonArray(spans: ReadableSpan[]): string[] {
  return spans.map((span) => {
    const context = span.spanContext();
    const traceState = context.traceState?.serialize();
    const instrumentationLibrary = readInstrumentationLibrary(span);
    const obj: JsonRecord = {
      traceId: context.traceId,
      spanId: context.spanId,
      ...(typeof context.traceFlags === 'number' ? { traceFlags: context.traceFlags } : {}),
      ...(traceState ? { traceState } : {}),
      parentSpanId: span.parentSpanId,
      name: span.name,
      kind: span.kind,
      startTimeUnixNano: hrTimeToNano(span.startTime),
      endTimeUnixNano: hrTimeToNano(span.endTime),
      attributes: span.attributes,
      status: span.status,
      droppedAttributesCount: span.droppedAttributesCount ?? 0,
      droppedEventsCount: span.droppedEventsCount ?? 0,
      droppedLinksCount: span.droppedLinksCount ?? 0,
      ...(span.events?.length ? {
        events: span.events.map(event => ({
          name: event.name,
          timeUnixNano: hrTimeToNano(event.time),
          attributes: event.attributes,
          droppedAttributesCount: event.droppedAttributesCount,
        })),
      } : {}),
      ...(span.links?.length ? {
        links: span.links.map((link) => {
          const linkTraceState = link.context.traceState?.serialize();
          return {
            traceId: link.context.traceId,
            spanId: link.context.spanId,
            ...(linkTraceState ? { traceState: linkTraceState } : {}),
            attributes: link.attributes,
            droppedAttributesCount: link.droppedAttributesCount,
          };
        }),
      } : {}),
      resource: span.resource?.attributes,
      ...(instrumentationLibrary ? { instrumentationLibrary } : {}),
    };
    return JSON.stringify(obj);
  });
}

/**
 * Reconstruct a ReadableSpan from a persisted failed-log record.
 *
 * The failed-log JSONL is written by createReadableSpanToOtlpSpanJsonArray and
 * adds an `_error` field. Replay consumes that format through the normal OTLP
 * exporter path, so every field the OTLP transformer touches must be present
 * and valid. Malformed or unsafe records return undefined and stay on disk.
 */
export function parseOtlpSpanJsonRecord(
  raw: string,
  resourceCache?: Map<string, Resource>,
): ReadableSpan | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const traceIdRaw = parsed.traceId;
  const spanIdRaw = parsed.spanId;
  if (typeof traceIdRaw !== 'string' || !TRACE_ID_RE.test(traceIdRaw)) return undefined;
  if (typeof spanIdRaw !== 'string' || !SPAN_ID_RE.test(spanIdRaw)) return undefined;
  const traceId = traceIdRaw.toLowerCase();
  const spanId = spanIdRaw.toLowerCase();
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;

  if (typeof parsed.name !== 'string' || parsed.name.length === 0) return undefined;
  const startTime = parseUnixNano(parsed.startTimeUnixNano);
  const endTime = parseUnixNano(parsed.endTimeUnixNano);
  if (!startTime || !endTime) return undefined;

  const traceFlags = typeof parsed.traceFlags === 'number'
    && Number.isInteger(parsed.traceFlags)
    && parsed.traceFlags >= 0
    && parsed.traceFlags <= 255
    ? parsed.traceFlags
    : TraceFlags.SAMPLED;
  const traceState = parseTraceState(parsed.traceState);
  const context: SpanContext = {
    traceId,
    spanId,
    traceFlags,
    ...(traceState ? { traceState } : {}),
  };

  const parentSpanId = typeof parsed.parentSpanId === 'string' && SPAN_ID_RE.test(parsed.parentSpanId)
    ? parsed.parentSpanId.toLowerCase()
    : undefined;
  const kind = typeof parsed.kind === 'number'
    && Number.isInteger(parsed.kind)
    && parsed.kind >= SpanKind.INTERNAL
    && parsed.kind <= SpanKind.CONSUMER
    ? parsed.kind
    : SpanKind.INTERNAL;
  const status = parseStatus(parsed.status);
  const attributes = sanitizeAttributes(parsed.attributes);
  const events = parseEvents(parsed.events);
  const links = parseLinks(parsed.links);
  const resource = resolveReplayResource(sanitizeAttributes(parsed.resource), resourceCache);
  const instrumentationLibrary = parseInstrumentationLibrary(
    parsed.instrumentationLibrary ?? parsed.instrumentationScope,
  );
  const duration = subtractHrTime(endTime, startTime);

  const span = {
    name: parsed.name,
    kind,
    parentSpanId,
    startTime,
    endTime,
    attributes,
    events,
    links,
    status,
    resource,
    duration,
    ended: true,
    droppedAttributesCount: nonNegativeInt(parsed.droppedAttributesCount),
    droppedEventsCount: nonNegativeInt(parsed.droppedEventsCount),
    droppedLinksCount: nonNegativeInt(parsed.droppedLinksCount),
    instrumentationLibrary,
    instrumentationScope: instrumentationLibrary,
    spanContext: () => context,
  };
  return span as unknown as ReadableSpan;
}

/**
 * Reuse one Resource instance per attribute set within a replay batch so the
 * OTLP transformer groups spans into a single resourceSpans entry.
 */
function resolveReplayResource(attributes: Attributes, cache?: Map<string, Resource>): Resource {
  if (!cache) return new Resource(attributes);
  const key = JSON.stringify(Object.keys(attributes).sort().map(k => [k, attributes[k]]));
  let resource = cache.get(key);
  if (!resource) {
    resource = new Resource(attributes);
    cache.set(key, resource);
  }
  return resource;
}

function readInstrumentationLibrary(span: ReadableSpan): ReplayInstrumentationLibrary | undefined {
  const candidate = (span as unknown as {
    instrumentationLibrary?: { name?: unknown; version?: unknown; schemaUrl?: unknown };
    instrumentationScope?: { name?: unknown; version?: unknown; schemaUrl?: unknown };
  }).instrumentationLibrary ?? (span as unknown as {
    instrumentationScope?: { name?: unknown; version?: unknown; schemaUrl?: unknown };
  }).instrumentationScope;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const name = typeof candidate.name === 'string' && candidate.name ? candidate.name : 'loongsuite-pilot';
  const version = typeof candidate.version === 'string' && candidate.version ? candidate.version : undefined;
  const schemaUrl = typeof candidate.schemaUrl === 'string' && candidate.schemaUrl ? candidate.schemaUrl : undefined;
  return {
    name,
    ...(version ? { version } : {}),
    ...(schemaUrl ? { schemaUrl } : {}),
  };
}

function parseInstrumentationLibrary(value: unknown): ReplayInstrumentationLibrary {
  if (!isRecord(value)) return { name: 'loongsuite-pilot' };
  const name = typeof value.name === 'string' && value.name ? value.name : 'loongsuite-pilot';
  const version = typeof value.version === 'string' && value.version ? value.version : undefined;
  const schemaUrl = typeof value.schemaUrl === 'string' && value.schemaUrl ? value.schemaUrl : undefined;
  return {
    name,
    ...(version ? { version } : {}),
    ...(schemaUrl ? { schemaUrl } : {}),
  };
}

function parseStatus(value: unknown): SpanStatus {
  if (!isRecord(value)) return { code: SpanStatusCode.UNSET };
  const code = typeof value.code === 'number'
    && (value.code === SpanStatusCode.UNSET || value.code === SpanStatusCode.OK || value.code === SpanStatusCode.ERROR)
    ? value.code
    : SpanStatusCode.UNSET;
  const message = typeof value.message === 'string' && value.message.length > 0 ? value.message : undefined;
  return {
    code,
    ...(message ? { message } : {}),
  };
}

function parseEvents(value: unknown): ReplayEvent[] {
  if (!Array.isArray(value)) return [];
  const events: ReplayEvent[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name.length === 0) continue;
    const time = parseUnixNano(raw.timeUnixNano);
    if (!time) continue;
    events.push({
      name: raw.name,
      time,
      attributes: sanitizeAttributes(raw.attributes),
      droppedAttributesCount: nonNegativeInt(raw.droppedAttributesCount),
    });
  }
  return events;
}

function parseLinks(value: unknown): ReplayLink[] {
  if (!Array.isArray(value)) return [];
  const links: ReplayLink[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    if (typeof raw.traceId !== 'string' || !TRACE_ID_RE.test(raw.traceId)) continue;
    if (typeof raw.spanId !== 'string' || !SPAN_ID_RE.test(raw.spanId)) continue;
    const traceId = raw.traceId.toLowerCase();
    const spanId = raw.spanId.toLowerCase();
    if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) continue;
    const traceState = parseTraceState(raw.traceState);
    links.push({
      context: {
        traceId,
        spanId,
        traceFlags: TraceFlags.SAMPLED,
        ...(traceState ? { traceState } : {}),
      },
      attributes: sanitizeAttributes(raw.attributes),
      droppedAttributesCount: nonNegativeInt(raw.droppedAttributesCount),
    });
  }
  return links;
}

function parseTraceState(value: unknown): SpanContext['traceState'] {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  try {
    return createTraceState(value);
  } catch {
    return undefined;
  }
}

function sanitizeAttributes(value: unknown): Attributes {
  if (!isRecord(value)) return {};
  const attributes: Attributes = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || typeof raw === 'boolean') {
      attributes[key] = raw;
      continue;
    }
    if (typeof raw === 'number') {
      if (Number.isFinite(raw)) attributes[key] = raw;
      continue;
    }
    if (Array.isArray(raw) && raw.every(item =>
      typeof item === 'string' || typeof item === 'boolean'
      || (typeof item === 'number' && Number.isFinite(item)))) {
      attributes[key] = raw as AttributeValue;
    }
  }
  return attributes;
}

function parseUnixNano(value: unknown): [number, number] | undefined {
  if (typeof value === 'string') {
    if (!/^\d{1,30}$/.test(value)) return undefined;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
  } else {
    return undefined;
  }
  try {
    const nanoseconds = BigInt(value);
    const seconds = nanoseconds / NANO_SECONDS_PER_SECOND;
    const nanos = nanoseconds % NANO_SECONDS_PER_SECOND;
    if (seconds > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return [Number(seconds), Number(nanos)];
  } catch {
    return undefined;
  }
}

function subtractHrTime(end: [number, number], start: [number, number]): [number, number] {
  let seconds = end[0] - start[0];
  let nanos = end[1] - start[1];
  if (nanos < 0) {
    seconds -= 1;
    nanos += 1_000_000_000;
  }
  if (seconds < 0) return [0, 0];
  return [seconds, nanos];
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), 2_147_483_647);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hrTimeToNano(hrTime: [number, number]): string {
  const [seconds, nanos] = hrTime;
  return `${BigInt(seconds) * NANO_SECONDS_PER_SECOND + BigInt(nanos)}`;
}
