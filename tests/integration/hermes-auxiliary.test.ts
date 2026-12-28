import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { CodexTurnJournal } from '../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { HermesLogInput } from '../../src/inputs/hermes-log/hermes-log-input.js';
import { CorrelationStore } from '../../src/core/upstream-link/correlation-store.js';
import { TraceLinker } from '../../src/core/upstream-link/trace-linker.js';
import { TurnBoundaryProcessor } from '../../src/normalization/turn-boundary-processor.js';
import { contentHash } from '../../src/utils/content-hash.js';
import { MockStateStore } from '../helpers/mock-state-store.js';

const startTurn = String.raw`
import importlib.util, json, pathlib, sys, time, types
spec = importlib.util.spec_from_file_location('pilot', sys.stdin.read())
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
hooks = {}
p.register(types.SimpleNamespace(register_hook=lambda name, cb: hooks.update({name: cb})))
base = dict(session_id='s', turn_id='t', provider='custom', model='test-model')
main = dict(base, api_request_id='main', api_call_count=1)
hooks['pre_llm_call'](**base, user_message='hello')
`;
const completeTurn = String.raw`
hooks['pre_api_request'](**main)
time.sleep(0.005)
hooks['post_api_request'](**main, finish_reason='stop', usage=dict(prompt_tokens=10,output_tokens=2),
    response=dict(assistant_message=dict(role='assistant', content='answer')))
hooks['post_llm_call'](**base, assistant_response='answer')
`;
const driver = startTurn + completeTurn + String.raw`
aux = dict(base, api_request_id='aux-a', aux_task='title_generation',
    request_messages=[dict(role='user',content='summarize')])
hooks['pre_auxiliary_call'](**aux, retry_count=0)
time.sleep(0.005)
hooks['post_auxiliary_call'](**aux, retry_count=0, error_type='ValueError', error='not exported')
hooks['pre_auxiliary_call'](**aux, retry_count=1)
time.sleep(0.005)
hooks['post_auxiliary_call'](**aux, retry_count=1, finish_reason='stop', response_model='test-model',
    usage=dict(prompt_tokens=3,output_tokens=4), response=dict(assistant_message=dict(role='assistant', content='title')))
stream = dict(aux, api_request_id='aux-stream', aux_task='compression', session_id='', turn_id='', streaming=True)
hooks['pre_auxiliary_call'](**stream)
hooks['post_auxiliary_call'](**stream)
`;

class Input extends HermesLogInput {
  read() { return this.collect(); }
}

it('links early parallel MoA, in-turn compression and the main model across separate batches and journal replay', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-moa-'));
  const spans: ReadableSpan[] = [];
  const flusher = new OtlpTraceFlusher({
    enabled: true, protocol: 'http/protobuf', serviceName: 'hermes-test',
    endpoints: [{ name: 'test', endpoint: 'http://localhost:4318' }],
  }, undefined, () => ({
    export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, async shutdown() {},
  }), new CodexTurnJournal(root, 100, ['hermes']));
  try {
    const fixture = startTurn + String.raw`
def attempt(task, key):
    return dict(base, aux_task=task, api_request_id=key, started_at=time.time(),
                request_messages=[dict(role='user',content='private input')])
def finish(call):
    hooks['post_auxiliary_call'](**call, ended_at=time.time(), finish_reason='stop',
        response_model='served', usage=dict(prompt_tokens=3,output_tokens=4),
        response=dict(assistant_message=dict(role='assistant', content='private output')))
a = attempt('moa_reference','first')
hooks['pre_auxiliary_call'](**a)
b = attempt('moa_reference','lost')
time.sleep(.005)
finish(b)
finish(a)
for task in ['moa_aggregator', 'compression']:
    c = attempt(task,task)
    hooks['pre_auxiliary_call'](**c)
    time.sleep(.005)
    finish(c)
` + completeTurn
    const run = spawnSync('python3', ['-c', fixture], {
      input: path.resolve('assets/plugins/hermes-agent/loongsuite-pilot/__init__.py'), cwd: root, encoding: 'utf8',
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: root, PYTHONDONTWRITEBYTECODE: '1' },
    });
    expect(run.status, run.stderr || String(run.signal)).toBe(0);
    const input = new Input({ sessionDir: path.join(root, 'logs/hermes-agent'), stateStore: new MockStateStore() as any });
    const rows = await input.read();
    expect(rows).toHaveLength(12);
    const traceId = 'c'.repeat(32);
    await fs.writeFile(path.join(root, 's.jsonl'), JSON.stringify({
      type: 'turn', contentHash: contentHash('hello'), traceparent: '00-' + traceId + '-' + 'd'.repeat(16) + '-01',
    }) + '\n');
    const linker = new TraceLinker(new CorrelationStore(root));
    const boundary = new TurnBoundaryProcessor();
    for (const row of rows) {
      await linker.stamp([row]);
      boundary.enrich([row]);
      await flusher.sendBatch([row]);
    }
    await flusher.sendBatch(rows);
    expect(rows.filter(r => r['gen_ai.turn.start'])).toHaveLength(1);
    expect(rows.filter(r => r['gen_ai.turn.end'])).toHaveLength(1);
    expect(spans).toHaveLength(8);
    expect(spans.every(s => s.spanContext().traceId === traceId)).toBe(true);
    const main = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT')!;
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.parentSpanId).toBe('d'.repeat(16));
    const aux = spans.filter(s => s.attributes['hermes.auxiliary_task']);
    expect(aux).toHaveLength(4);
    expect(aux.find(s => s.attributes['hermes.auxiliary_recovered'])?.attributes['gen_ai.request.id']).toBe('lost');
    for (const span of aux) {
      const parent = span.attributes['hermes.auxiliary_task'] === 'compression' ? main : entry;
      expect(span.parentSpanId).toBe(parent.spanContext().spanId);
      expect(span.attributes['gen_ai.usage.total_tokens']).toBe(7);
    }
    expect(main.attributes['gen_ai.usage.input_tokens']).toBe(13);
    expect(main.attributes['gen_ai.usage.output_tokens']).toBe(6);
    expect(main.attributes['gen_ai.usage.total_tokens']).toBe(19);
    expect(main.attributes['gen_ai.output.messages']).not.toContain('private');
  } finally {
    await flusher.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])('exports only the auxiliary LLM after the main ACK and restart, upstream=%s', async upstream => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-aux-'));
  const spans: ReadableSpan[] = [];
  const create = () => new OtlpTraceFlusher({
    enabled: true, protocol: 'http/protobuf', serviceName: 'hermes-test',
    endpoints: [{ name: 'test', endpoint: 'http://localhost:4318' }],
  }, undefined, () => ({
    export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, async shutdown() {},
  }), new CodexTurnJournal(root, 100, ['hermes']));
  let otlp = create();
  try {
    const run = spawnSync('python3', ['-c', driver], {
      input: path.resolve('assets/plugins/hermes-agent/loongsuite-pilot/__init__.py'), cwd: root, encoding: 'utf8',
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: root, PYTHONDONTWRITEBYTECODE: '1' },
    });
    expect(run.status, run.stderr || String(run.signal)).toBe(0);
    const input = new Input({ sessionDir: path.join(root, 'logs/hermes-agent'), stateStore: new MockStateStore() as any });
    const all = await input.read();
    expect(all).toHaveLength(10);
    const rows = all.slice(0, 8), stream = all.slice(8);
    const native = rows.slice(0, 4), aux = rows.slice(4);
    const traceId = upstream ? 'a'.repeat(32) : native[0].trace_id;
    if (upstream) {
      await fs.writeFile(path.join(root, 's.jsonl'), JSON.stringify({
        type: 'turn', contentHash: contentHash('hello'), traceparent: '00-' + traceId + '-' + 'b'.repeat(16) + '-01',
      }) + '\n');
      const linker = new TraceLinker(new CorrelationStore(root));
      await linker.stamp(native);
      await linker.stamp(aux);
    }
    new TurnBoundaryProcessor().enrich(aux);
    expect(aux.some(r => r['gen_ai.turn.start'] || r['gen_ai.turn.end'])).toBe(false);
    await otlp.sendBatch(native);
    expect(spans).toHaveLength(4);
    const entry = spans.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(entry.spanContext().spanId).toBe(native[0].span_id);
    expect(entry.parentSpanId).toBe(upstream ? 'b'.repeat(16) : undefined);
    await otlp.sendBatch(aux.slice(0, 3));
    expect(spans).toHaveLength(5);
    await otlp.shutdown();
    otlp = create();
    await otlp.start();
    await otlp.sendBatch([aux[3]]);
    await otlp.sendBatch(rows);
    expect(spans).toHaveLength(6);
    expect(spans.every(s => s.spanContext().traceId === traceId)).toBe(true);
    const [failed, title] = spans.slice(4);
    expect(failed.status.code).toBe(2);
    expect(failed.attributes['error.type']).toBe('ValueError');
    expect(failed.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(title.attributes).toMatchObject({
      'gen_ai.span.kind': 'LLM', 'hermes.auxiliary_task': 'title_generation', 'hermes.retry_count': 1,
      'gen_ai.usage.input_tokens': 3, 'gen_ai.usage.output_tokens': 4, 'gen_ai.request.id': 'aux-a',
    });
    expect([failed.parentSpanId, title.parentSpanId]).toEqual([native[0].span_id, native[0].span_id]);
    expect(title.spanContext().spanId).toBe(aux[2].span_id);
    const agent = spans.find(s => s.attributes['gen_ai.span.kind'] === 'AGENT')!;
    expect(agent.attributes['gen_ai.usage.input_tokens']).toBe(10);
    expect(agent.attributes['gen_ai.output.messages']).not.toContain('title');
    // An unscoped stream has neither a parent turn nor final response metadata.
    await otlp.sendBatch(stream);
    const separate = spans.slice(6);
    const standalone = separate.find(s => s.attributes['gen_ai.span.kind'] === 'ENTRY')!;
    expect(standalone.parentSpanId).toBeUndefined();
    expect(standalone.spanContext().traceId).toBe(stream[0].trace_id);
    expect(standalone.spanContext().traceId).not.toBe(traceId);
    const llms = separate.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
    expect(llms).toHaveLength(1);
    expect(llms[0].attributes).toMatchObject({ 'hermes.streaming': true, 'hermes.auxiliary_task': 'compression' });
    expect(llms[0].attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(llms[0].attributes['gen_ai.response.model']).toBeUndefined();
    expect(llms[0].attributes['gen_ai.response.finish_reasons']).toBeUndefined();
  } finally {
    await otlp.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});
