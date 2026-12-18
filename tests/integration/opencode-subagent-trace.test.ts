import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { transformHookRecord } from '../../src/inputs/base/hook-record-transform.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { applyInvocationIdentity } from '../../src/normalization/invocation-identity.js';
import { ClientType, type AgentActivityEntry } from '../../src/types/index.js';

const eventName = (entry: AgentActivityEntry) => entry['event.name'];
const kind = (span: ReadableSpan) => span.attributes['gen_ai.span.kind'];
const fixture = fileURLToPath(new URL('../fixtures/opencode/delegated-process.mjs', import.meta.url));

describe('OpenCode V1 native task and tool outcome through OTLP', () => {
  it.each([true, false])('keeps delegation and tool outcome across batches (capture content: %s)', async (captureMessageContent) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-delegation-'));
    const spans: ReadableSpan[] = [];
    const exporter = new OtlpTraceFlusher({
      enabled: true, endpoints: [{ endpoint: 'http://localhost:4318/v1/traces', headers: {} }],
      protocol: 'http/protobuf', serviceName: 'opencode-delegation-test', captureMessageContent, dataDir: root,
    }, undefined, () => ({
      export(batch, callback) { spans.push(...batch); callback({ code: ExportResultCode.SUCCESS }); },
      shutdown: async () => {},
    }));
    try {
      writeFileSync(path.join(root, 'config.json'), JSON.stringify({ agents: { opencode: { captureMessageContent } } }));
      execFileSync(process.execPath, [fixture], {
        env: {
          PATH: process.env.PATH, HOME: root, USERPROFILE: root, LOONGSUITE_PILOT_DATA_DIR: root,
          AGENT_DATA_COLLECTION_CONFIG: path.join(root, 'config.json'),
          LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'gen_ai.session.id=business-parent',
        },
      });
      const spool = path.join(root, 'logs', 'opencode');
      const raw = readdirSync(spool).filter(n => n.endsWith('.jsonl')).flatMap(n =>
        readFileSync(path.join(spool, n), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      const records = (await Promise.all(raw.map(record => transformHookRecord(record, ClientType.OpenCode, 'opencode'))))
        .filter((entry): entry is AgentActivityEntry => entry !== null);
      expect(records).toHaveLength(raw.length);
      const invokes = records.filter(r => eventName(r) === 'gen_ai.agent.invoke');
      const results = records.filter(r => eventName(r) === 'gen_ai.agent.result');
      expect(invokes).toHaveLength(4); // parent, sibling, nested, reuse
      expect(results).toHaveLength(4);
      const invocations = invokes.map(r => r['gen_ai.agent.invocation.id']);
      expect(new Set(invocations).size).toBe(4);
      expect(results.map(r => r['gen_ai.agent.invocation.id']).sort()).toEqual([...invocations].sort());
      expect(new Set(records.map(r => r['event.id'])).size).toBe(records.length);
      if (!captureMessageContent) {
        expect(JSON.stringify(raw)).not.toMatch(/first child work|private server result|synthetic delivered result|server request failed/);
      }
      const nested = invokes.find(r => r['gen_ai.tool.call.id'] === 'nested_call')!;
      expect(nested['gen_ai.agent.parent.invocation.id']).toBe(invocations[0]);
      expect(nested['gen_ai.agent.invocation.id']).not.toBe(invocations[0]);
      for (const entry of records) applyInvocationIdentity(entry, '', '');
      // Child can export before the parent reserves its TOOL in the SDK.
      // Replay each emitted prefix once more to exercise the late-event guard.
      for (const record of records) await exporter.sendBatch([record]);
      const count = spans.length;
      await exporter.sendBatch(records);
      expect(spans).toHaveLength(count);
      const children = spans.filter(s => kind(s) === 'AGENT' && s.attributes['gen_ai.agent.scope'] === 'subagent');
      const tasks = spans.filter(s => kind(s) === 'TOOL' && s.attributes['gen_ai.tool.name'] === 'task');
      expect(children).toHaveLength(4);
      expect(tasks).toHaveLength(4);
      expect(spans.filter(s => kind(s) === 'ENTRY')).toHaveLength(3);
      for (const invoke of invokes) {
        const parent = tasks.find(s => s.spanContext().spanId === invoke.span_id)!;
        const child = children.find(s => s.parentSpanId === parent.spanContext().spanId)!;
        expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
        expect(child.attributes['gen_ai.session.id']).toBe(invoke['agent.opencode.peer.session.id']);
        expect(child.attributes['gen_ai.agent.parent.invocation.id']).toBe(invoke['gen_ai.agent.invocation.id']);
        expect(child.attributes['gen_ai.turn.id']).not.toBe(invoke['gen_ai.turn.id']);
      }
      const independent = spans.find(s => kind(s) === 'AGENT' &&
        s.attributes['gen_ai.session.id'] === 'business-parent' && s.attributes['gen_ai.turn.id']?.toString().startsWith('ses_child:'))!;
      expect(independent.attributes['gen_ai.agent.parent.invocation.id']).toBeUndefined();
      expect(spans.find(s => kind(s) === 'AGENT' &&
        s.attributes['gen_ai.turn.id']?.toString().startsWith('ses_parent:') &&
        s.spanContext().traceId === tasks[0].spanContext().traceId)?.attributes['gen_ai.usage.input_tokens']).toBe(20);
      for (const [id, error] of [['hard_timeout', 'McpTimeout'], ['server_error', 'McpToolError'], ['mentions_timeout', undefined]]) {
        const entry = records.filter(r => eventName(r) === 'tool.result' && r['gen_ai.tool.call.id'] === id);
        expect(entry).toHaveLength(1);
        expect(entry[0]['tool.result.status']).toBe(error ? 'failure' : 'success');
        const span = spans.find(s => s.attributes['gen_ai.tool.call.id'] === id)!;
        expect(span.status.code).toBe(error ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
        expect(span.attributes['error.type']).toBe(error);
        expect(span.attributes['tool.result.status']).toBe(error ? 'failure' : 'success');
        if (!captureMessageContent) expect(span.attributes['gen_ai.tool.call.result']).toBeUndefined();
      }
    } finally {
      await exporter.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
