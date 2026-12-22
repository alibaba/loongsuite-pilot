// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import type { AgentActivityEntry } from '../../types/index.js';

// Match exactly one configured loopback path. Keep existing private paths
// usable without exposing /v1/traces as an alias. Never log URLs or payloads.
const ENDPOINT = /^http:\/\/127\.0\.0\.1:(\d{4,5})((?:\/[a-f0-9]{32,64})?\/v1\/traces)$/;
const MAX_BODY = 1024 * 1024;
const MAX_CALLS = 2048;
const TTL = 5 * 60_000;
const MAX_TRACES = 512;
const TRACE = /^(?!0{32}$)[0-9a-f]{32}$/;
const SPAN = /^(?!0{16}$)[0-9a-f]{16}$/;
const id = (v: unknown): v is string => typeof v === 'string' && /^[\w.:/-]{1,256}$/.test(v);

export function nativeEndpoint(value: unknown) {
  const match = typeof value === 'string' && ENDPOINT.exec(value);
  if (!match || +match[1] < 1024 || +match[1] > 65535) return undefined;
  return { port: +match[1], path: match[2] };
}

interface Evidence {
  trace: string;
  span: string;
  response?: string;
  parent?: string;
  ttft?: number;
  expires: number;
  ambiguous?: boolean;
  claimedBy?: string;
}

function key(session: unknown, request: unknown) {
  return id(session) && id(request) ? session + '\n' + request : undefined;
}

// Decode only Claude's OTLP HTTP/JSON trace schema. Never retain general
// attributes (prompts, headers, tool data), or export a second native tree.
function decode(value: unknown) {
  const interactions = new Map<string, Evidence>();
  const calls = new Map<string, Evidence>();
  const expires = Date.now() + TTL;
  const resources = (value as { resourceSpans?: unknown })?.resourceSpans;
  if (!Array.isArray(resources)) throw new Error('Expected resourceSpans');
  for (const resource of resources) {
    if (!Array.isArray(resource?.scopeSpans)) continue;
    for (const scope of resource.scopeSpans) {
      if (!Array.isArray(scope?.spans)) continue;
      for (const s of scope.spans) {
        if ((s?.name !== 'claude_code.llm_request' && s?.name !== 'claude_code.interaction') || !Array.isArray(s.attributes)
          || typeof s.traceId !== 'string' || !TRACE.test(s.traceId)
          || typeof s.spanId !== 'string' || !SPAN.test(s.spanId)) continue;
        let session, request, response, ttft, source;
        for (const a of s.attributes) {
          if (a?.key === 'session.id') session = a.value?.stringValue;
          if (a?.key === 'query_source_safe') source = a.value?.stringValue;
          if (a?.key === 'request_id') request = a.value?.stringValue;
          if (a?.key === 'gen_ai.response.id') response = a.value?.stringValue;
          if (a?.key === 'ttft_ms') {
            const ms = a.value?.intValue;
            if (typeof ms === 'number' || (typeof ms === 'string' && /^\d{1,10}$/.test(ms))) {
              const ns = Number(ms) * 1e6;
              if (Number.isSafeInteger(ns) && ns >= 0) ttft = ns;
            }
          }
        }
        if (!id(session) || source === 'generate_session_title') continue;
        const parent = typeof s.parentSpanId === 'string' && SPAN.test(s.parentSpanId) ? s.parentSpanId : undefined;
        if (s.name === 'claude_code.interaction') {
          if (parent) interactions.set(session + '/' + s.traceId + '/' + s.spanId,
            { trace: s.traceId, span: s.spanId, parent, expires });
          continue;
        }
        const k = key(session, request);
        if (!k || (response !== undefined && !id(response))) continue;
        const prev = calls.get(k);
        // Old CLI builds also put request_id in gen_ai.response.id.
        if (prev) {
          if (prev.span !== s.spanId || prev.trace !== s.traceId || prev.response !== response) prev.ambiguous = true;
        } else calls.set(k, { trace: s.traceId, span: s.spanId, response, ttft, parent, expires });
      }
    }
  }
  return { calls, interactions };
}

export class ClaudeNativeOtlp {
  private readonly calls = new Map<string, Evidence>();
  private readonly interactions = new Map<string, Evidence>();
  private server?: Server;
  private wake?: (batch?: Map<string, Evidence>) => void;

  async start(endpoint: NonNullable<ReturnType<typeof nativeEndpoint>>): Promise<number> {
    const server = createServer({ requestTimeout: 5000, headersTimeout: 5000,
      connectionsCheckingInterval: 1000 }, (req, res) => {
      const finish = (status: number) => {
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
        res.end('{}');
      };
      // The standard route is predictable. Reject cross-origin requests and
      // requests addressed to a hostname that resolves to the loopback IP.
      if (req.method !== 'POST' || req.url !== endpoint.path || req.headers.origin !== undefined
        || req.headers.host !== '127.0.0.1:' + req.socket.localPort) return finish(404);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json' || req.headers['content-encoding']) return finish(415);
      if (Number(req.headers['content-length']) > MAX_BODY) return finish(413);
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('error', () => res.destroy());
      req.on('data', (chunk: Buffer) => {
        if (size > MAX_BODY) return;
        size += chunk.length;
        if (size > MAX_BODY) return finish(413);
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > MAX_BODY) return;
        try {
          const { calls: batch, interactions } = decode(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          this.prune();
          for (const [k, item] of interactions) if (!this.interactions.has(k)) this.interactions.set(k, item);
          for (const [k, item] of batch) {
            const old = this.calls.get(k);
            if (old) {
              if (item.ambiguous || old.trace !== item.trace || old.span !== item.span
                || old.response !== item.response) old.ambiguous = true;
            } else this.calls.set(k, item);
          }
          this.prune();
          finish(200);
          if (batch.size) this.wake?.(batch);
        } catch { finish(400); }
      });
    });
    this.server = server;
    server.maxConnections = 4;
    server.setTimeout(5000, socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(endpoint.port, '127.0.0.1', () => { server.unref(); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback address');
    return address.port;
  }

  private prune() {
    const now = Date.now();
    for (const table of [this.calls, this.interactions]) {
      for (const [k, call] of table) {
        if (table.size <= MAX_CALLS && call.expires > now) break;
        table.delete(k);
      }
    }
  }

  async stop() {
    const server = this.server;
    this.server = undefined;
    this.wake?.();
    this.calls.clear();
    this.interactions.clear();
    if (server?.listening) {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  }

  // One bounded rendezvous per poll, outside the CLI, worker and session
  // lock. With the usual polling interval the samples are already present.
  private async settle(keys: Set<string>) {
    if (!keys.size || !this.server?.listening) return;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      const timer = setTimeout(done, 1250);
      this.wake = batch => {
        if (batch) for (const k of batch.keys()) keys.delete(k);
        if (!keys.size || !this.server) done();
      };
    });
  }

  async join(entries: AgentActivityEntry[], state?: Record<string, unknown>) {
    this.prune();
    const missing = new Set<string>();
    const groups = new Map<string, AgentActivityEntry[]>();
    for (const entry of entries) {
      const trace = entry.trace_id;
      if (!trace || !TRACE.test(trace)) continue;
      let group = groups.get(trace);
      if (!group) {
        group = [];
        groups.set(trace, group);
      }
      group.push(entry);
      if (entry['event.name'] !== 'llm.request') continue;
      const k = key(entry['gen_ai.session.id'], entry['gen_ai.request.id']);
      if (k && !this.calls.has(k)) missing.add(k);
    }
    await this.settle(missing);
    this.prune();

    // The local trace is shared by a parent and delegated turns. Pin the
    // decision with the raw offsets, including misses. Late samples must
    // never move a published step to a different trace.
    const previous = state?.claudeNativeTraces;
    const pinned = new Map<string, [trace: string, interaction?: string, reserved?: boolean]>();
    // An 8 MiB read boundary may split a pair. Keep just the IDs and timing
    // of unfinished requests, never user data or a reference to a raw entry.
    const pending = new Map<string, [string, number?]>();
    const pairs = Array.isArray(state?.claudeNativePairs) ? state.claudeNativePairs : [];
    for (const pair of pairs.slice(-MAX_TRACES)) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && /^[a-f0-9]{48}$/.test(pair[0])
        && typeof pair[1] === 'string' && SPAN.test(pair[1])) {
        pending.set(pair[0], [pair[1], Number.isSafeInteger(pair[2]) && pair[2] >= 0 ? pair[2] : undefined]);
      }
    }
    for (const pair of Array.isArray(previous) ? previous.slice(-MAX_TRACES) : []) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && TRACE.test(pair[0])
        && typeof pair[1] === 'string' && TRACE.test(pair[1])) {
        const interaction = typeof pair[2] === 'string' && SPAN.test(pair[2]) ? pair[2] : undefined;
        pinned.set(pair[0], [pair[1], interaction, pair[3] === true]);
      }
    }
    for (const [local, group] of groups) {
      const matches = new Map<string, Evidence>();
      const traces = new Set<string>();
      let interaction: string | undefined;
      const prior = pinned.get(local);
      let reserved = prior?.[2] === true;
      for (const e of group) {
        if (e['agent.claude-code.trace_reserved'] === true) reserved = true;
        if (e['event.name'] !== 'llm.request' || !e.span_id) continue;
        const request = e['gen_ai.request.id'];
        const k = key(e['gen_ai.session.id'], request);
        const sample = k && this.calls.get(k);
        if (!sample || sample.ambiguous || (sample.claimedBy && sample.claimedBy !== e.span_id)
          || (sample.response && sample.response !== request && sample.response !== e['gen_ai.response.id'])) continue;
        if (!e['gen_ai.agent.parent.id']) interaction ??= sample.parent;
        sample.claimedBy = e.span_id;
        matches.set(e.span_id, sample);
        traces.add(sample.trace);
      }
      const first = group.some(e => !e['gen_ai.agent.parent.id'] && (e['gen_ai.turn.start']
        || (e['event.name'] === 'other' && e['gen_ai.input.messages_delta'] && !e['agent.claude-code.collection'])));
      // A Bash consumer needs both the reserved trace and TOOL IDs. Pin this
      // choice with the first batch even when no tool result has arrived.
      const trace = reserved ? local : prior?.[0] ?? (first && traces.size === 1 ? [...traces][0] : local);
      // A reserved Bash context can already have the native trace ID.
      // A rejected match must never contribute an interaction parent.
      interaction = (prior?.[0] === trace ? prior[1] : undefined)
        ?? (traces.size === 1 && traces.has(trace) ? interaction : undefined);
      pinned.delete(local);
      pinned.set(local, [trace, interaction, reserved]);
      for (const e of group) {
        e.trace_id = trace;
        if (trace !== local || interaction) {
          e['agent.claude-code.native_trace'] = true;
          if (interaction && e['gen_ai.turn.end'] && !e['gen_ai.agent.parent.id']) {
            const root = this.interactions.get(e['gen_ai.session.id'] + '/' + trace + '/' + interaction);
            if (root?.parent) e['agent.claude-code.upstream_parent'] = root.parent;
          }
        }
        if (!e.span_id) continue;
        const k = local + e.span_id;
        if (e['event.name'] === 'llm.request') {
          const match = matches.get(e.span_id);
          if (match?.trace === trace) {
            pending.set(k, [match.span, match.ttft]);
            e.span_id = match.span;
          } else if (reserved && match?.ttft !== undefined) {
            // Timing belongs to the matched request. Keep the local span ID
            // on both events when the gateway belongs to a different trace.
            pending.set(k, [e.span_id, match.ttft]);
          }
        } else if (e['event.name'] === 'llm.response') {
          const pair = pending.get(k);
          if (!pair) continue;
          pending.delete(k);
          e.span_id = pair[0];
          if (pair[1] !== undefined) e['gen_ai.response.time_to_first_token'] = pair[1];
        }
      }
    }
    return {
      claudeNativeTraces: [...pinned].slice(-MAX_TRACES).map(([local, ids]) => [local, ...ids]),
      claudeNativePairs: [...pending].slice(-MAX_TRACES).map(([local, ids]) => [local, ...ids]),
    };
  }
}
