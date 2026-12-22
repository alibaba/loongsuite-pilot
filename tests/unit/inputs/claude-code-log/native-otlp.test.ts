// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ClaudeNativeOtlp, nativeEndpoint } from '../../../../src/inputs/claude-code-log/native-otlp.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

const local = 'ab'.repeat(16);
const trace = 'cd'.repeat(16);
const upstream = '23'.repeat(8);
const interaction = '12'.repeat(8);
const llm = '34'.repeat(8);
const capability = '/' + 'de'.repeat(16) + '/v1/traces';
function sample(request = 'r1', response = 'm1', spanId = llm, source = 'sdk') {
  return {
    traceId: trace, spanId, parentSpanId: interaction, name: 'claude_code.llm_request',
    attributes: [
      { key: 'session.id', value: { stringValue: 'session' } },
      { key: 'query_source_safe', value: { stringValue: source } },
      { key: 'request_id', value: { stringValue: request } },
      { key: 'gen_ai.response.id', value: { stringValue: response } },
      { key: 'ttft_ms', value: { intValue: '321' } },
      { key: 'prompt', value: { stringValue: 'NEVER_EXPORT_THIS' } },
    ],
  };
}
function pair(n = 1): AgentActivityEntry[] {
  return ['llm.request', 'llm.response'].map((name, i) => ({
    'event.name': name, 'gen_ai.session.id': 'session', 'gen_ai.turn.id': 'turn',
    'gen_ai.turn.start': n === 1 && i === 0, 'gen_ai.turn.end': i === 1,
    'gen_ai.response.id': 'm' + n, 'gen_ai.request.id': i === 0 ? 'r' + n : undefined,
    span_id: String(n).padStart(16, '0'), trace_id: local,
  } as AgentActivityEntry));
}

describe('Claude native companion OTLP', () => {
  let receiver: ClaudeNativeOtlp;
  let endpoint: string;
  async function startReceiver(path = capability) {
    receiver = new ClaudeNativeOtlp();
    const port = await receiver.start({ port: 0, path });
    endpoint = 'http://127.0.0.1:' + port + path;
  }
  beforeEach(() => startReceiver());
  afterEach(async () => receiver.stop());

  const send = (body: string, url = endpoint) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  async function post(...spans: unknown[]) {
    const res = await send(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }));
    expect(res.status).toBe(200);
    await res.text();
  }

  test('the standard endpoint accepts Claude spans without exposing a second route', async () => {
    const route = nativeEndpoint('http://127.0.0.1:15796/v1/traces');
    expect(route).toEqual({ port: 15796, path: '/v1/traces' });
    await receiver.stop();
    await startReceiver(route!.path);
    await post(sample());
    const records = pair();
    await receiver.join(records);
    expect(records[1]).toMatchObject({
      trace_id: trace, span_id: llm, 'gen_ai.response.time_to_first_token': 321_000_000,
    });
    expect((await send('{}', endpoint.replace('/v1/traces', capability))).status).toBe(404);
    const web = await fetch(endpoint, { method: 'POST', headers: {
      'content-type': 'application/json', origin: 'https://example.org',
    }, body: '{"resourceSpans":[]}' });
    expect(web.status).toBe(404);
    const otherHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(endpoint, { method: 'POST', headers: {
        'content-type': 'application/json', host: 'example.org:' + new URL(endpoint).port,
      } }, res => { resolve(res.statusCode); res.resume(); });
      req.on('error', reject);
      req.end('{"resourceSpans":[]}');
    });
    expect(otherHost).toBe(404);
  });

  test('rejects non-local endpoints, wrong paths and invalid or oversized bodies', async () => {
    for (const bad of [undefined, endpoint.replace('127.0.0.1', '0.0.0.0'),
      'http://127.0.0.1:1023/v1/traces', 'http://127.0.0.1:99999' + capability,
      ...['//v1/traces', '/short/v1/traces', '/v1/traces/', '/v1/traces?token=1', '/v1/logs']
        .map(path => 'http://127.0.0.1:15796' + path)]) {
      expect(nativeEndpoint(bad)).toBeUndefined();
    }
    expect((await send('{}', endpoint.replace(capability, '/v1/traces'))).status).toBe(404);
    expect((await send('{}', endpoint + 'x')).status).toBe(404);
    expect((await send('broken')).status).toBe(400);
    // Send only headers. Writing the entire rejected body races the early
    // 413 response and can fail with EPIPE on a fast loopback interface.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(endpoint, { method: 'POST', headers: {
        'content-type': 'application/json', 'content-length': 1024 * 1024 + 1,
      } }, res => {
        resolve(res.statusCode);
        res.resume();
        req.destroy();
      });
      req.on('error', reject);
      req.flushHeaders();
    });
    expect(status).toBe(413);
    await post(null, {}, sample());
    await receiver.stop();
    await expect(send('{}')).rejects.toThrow();
  });

  test.each(['r1', 'm1'])('joins native response %s once, even when delivered after the transcript', async response => {
    const records = pair();
    const pending = receiver.join(records);
    const native = sample('r1', response);
    await post(native, native, sample('r1', 'm1', upstream, 'generate_session_title'),
      { ...native, name: 'claude_code.interaction', spanId: interaction, parentSpanId: upstream });
    const extra = await pending;
    expect(records.map(e => [e.trace_id, e.span_id])).toEqual([[trace, llm], [trace, llm]]);
    expect(records[1]['gen_ai.response.time_to_first_token']).toBe(321_000_000);
    expect(records[1]['agent.claude-code.upstream_parent']).toBe(upstream);
    expect(JSON.stringify({ records, extra })).not.toContain('NEVER_EXPORT_THIS');
    await post(native);
    const replay = pair();
    await receiver.join(replay, extra);
    expect(replay).toEqual(records);
  });

  test('preserves the trace and a split pair through restart and delegated batches', async () => {
    await post(sample());
    const [request, response] = pair();
    const extra = JSON.parse(JSON.stringify(await receiver.join([request])));
    await receiver.stop();
    // The persisted pair is independent of the receiver address. Another
    // process may have acquired the old ephemeral port after shutdown.
    await startReceiver();
    const next = await receiver.join([response], extra);
    expect(response.span_id).toBe(llm);
    expect(response.trace_id).toBe(trace);
    expect(next.claudeNativePairs).toHaveLength(0);
    const child = pair(2);
    for (const e of child) {
      e['gen_ai.agent.parent.id'] = 'session';
      e['gen_ai.turn.id'] = 'child';
      e.parent_span_id = interaction;
    }
    await post(sample('r2', 'm2', upstream));
    await receiver.join(child, next);
    expect(child.map(e => [e.span_id, e.trace_id, e.parent_span_id]))
      .toEqual([[upstream, trace, interaction], [upstream, trace, interaction]]);
  });

  test('does not accept invalid IDs and releases a pending batch on shutdown', async () => {
    await post(sample(), sample('r1', 'm1', upstream), sample('r2', 'wrong'), sample('r3', 'm3', '0'.repeat(16)));
    const records = [...pair(), ...pair(2), ...pair(3)];
    const waiting = receiver.join(records);
    await receiver.stop();
    await waiting;
    expect(records).toEqual([...pair(), ...pair(2), ...pair(3)]);
  });

  test('pins a fallback across later samples, without matching only by session or model', async () => {
    await post(sample('r1', 'unrelated'));
    const entries = pair();
    const state = await receiver.join(entries);
    expect(entries).toEqual(pair());
    await post(sample('r2', 'm2'));
    const next = pair(2);
    await receiver.join(next, state);
    expect(next).toEqual(pair(2));
  });

  test('skips foreign sessions and conflicting provider IDs', async () => {
    const other = sample();
    other.attributes[0].value.stringValue = 'other-session';
    await post(other, sample('r1', 'wrong-id'));
    const records = pair();
    await receiver.join(records);
    expect(records).toEqual(pair());
  });

  test('does not wait per request when the producer is absent', async () => {
    const records = Array.from({ length: 200 }, (_, i) => pair(i + 1)).flat();
    await receiver.join(records);
    expect(records[0].trace_id).toBe(local);
    expect(records[399].trace_id).toBe(local);
  }, 4000);

  test('a reserved turn keeps only matched timing across a split response and restart', async () => {
    const [request, response] = pair();
    const original = request.span_id;
    request['agent.claude-code.trace_reserved'] = true;
    const call = sample();
    await post(call, { ...call, name: 'claude_code.interaction', spanId: interaction, parentSpanId: upstream });
    const checkpoint = JSON.parse(JSON.stringify(await receiver.join([request])));
    expect(request).toMatchObject({ trace_id: local, span_id: original });
    await receiver.stop();
    await startReceiver();
    const later = pair(2);
    await post(sample('r2', 'wrong-response'));
    await receiver.join([response, ...later], checkpoint);
    expect(response).toMatchObject({ trace_id: local, span_id: original, 'gen_ai.response.time_to_first_token': 321_000_000 });
    expect(response['agent.claude-code.native_trace']).toBeUndefined();
    expect(response['agent.claude-code.upstream_parent']).toBeUndefined();
    expect(later).toEqual(pair(2));
  });

  test('keeps native identity when tool propagation reserved the same trace first', async () => {
    const entries = pair();
    for (const e of entries) e.trace_id = trace;
    entries[0]['agent.claude-code.trace_reserved'] = true;
    await post(sample());
    await receiver.join(entries);
    expect(entries[0]['agent.claude-code.native_trace']).toBe(true);
    expect(entries[1].span_id).toBe(llm);
  });

  test('expires evidence and bounds the cache independently of history size', async () => {
    await post(...Array.from({ length: 2100 }, (_, i) => sample('r' + i, 'm' + i)));
    const calls = receiver['calls'];
    expect(calls.size).toBeLessThanOrEqual(2048);
    expect(calls.has('session\nr1')).toBe(false);
    for (const call of calls.values()) call.expires = 0;
    await receiver.join([]);
    expect(calls.size).toBe(0);
  });

  test('same request ID from two different attempts is not a match', async () => {
    await post(sample(), sample('r1', 'm1', upstream));
    const records = pair();
    await receiver.join(records);
    expect(records).toEqual(pair());
  });
});
