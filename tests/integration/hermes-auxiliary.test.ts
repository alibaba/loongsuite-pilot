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

const driver = String.raw`
import importlib.util, json, pathlib, sys, time, types
spec = importlib.util.spec_from_file_location('pilot', sys.stdin.read())
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
hooks = {}
p.register(types.SimpleNamespace(register_hook=lambda name, cb: hooks.update({name: cb})))
base = dict(session_id='s', turn_id='t', provider='custom', model='test-model')
main = dict(base, api_request_id='main', api_call_count=1)
hooks['pre_llm_call'](**base, user_message='hello')
hooks['pre_api_request'](**main)
time.sleep(0.005)
hooks['post_api_request'](**main, finish_reason='stop', usage=dict(prompt_tokens=10,output_tokens=2),
    response=dict(assistant_message=dict(role='assistant', content='answer')))
hooks['post_llm_call'](**base, assistant_response='answer')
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
