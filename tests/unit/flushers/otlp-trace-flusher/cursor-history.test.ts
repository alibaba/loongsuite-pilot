import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { WorkspacePolicy } from '../../../../src/core/workspace-policy.js';
import { CursorHookInput } from '../../../../src/inputs/cursor-hook/cursor-hook-input.js';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { fileIdentity } from '../../../../src/utils/file-identity.js';
import { describe, expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import { CursorHistory } from '../../../../src/flushers/cursor-history.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

const message = (role: string, content: string) => ({ role, parts: [{ type: 'text', content }] });
const call = { role: 'assistant', parts: [{ type: 'tool_call', id: 'read', name: 'Read', arguments: {} }] };
const result = { role: 'tool', parts: [{ type: 'tool_call_response', id: 'read', response: 'file' }] };

function turn(id: number, extra = {}): AgentActivityEntry[] {
  const user = message('user', 'question-' + id);
  const records: AgentActivityEntry[] = [];
  const append = (name: AgentActivityEntry['event.name'], fields: Partial<AgentActivityEntry>) => records.push({
    'user.id': 'user', 'event.name': name, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.session.id': 'session',
    'gen_ai.turn.id': 'turn-' + id, 'event.id': id + '-' + records.length, trace_id: String(id).padStart(32, '0'),
    time_unix_nano: String(1700000000000 + id * 1000 + records.length) + '000000', ...fields, ...extra,
  });
  append('other', { 'gen_ai.input.messages_delta': [user] });
  for (const step of [1, 2]) {
    const common = { 'gen_ai.step.id': 'step-' + step, 'gen_ai.response.id': id + '-' + step };
    append('llm.request', { ...common, 'gen_ai.request.model': 'test',
      'gen_ai.input.messages_delta': step === 1 ? [user] : [call, result],
      'gen_ai.input.messages': step === 1 ? [user] : [user, call, result] });
    append('llm.response', { ...common, 'gen_ai.response.model': 'test',
      'gen_ai.response.finish_reasons': [step === 1 ? 'tool_calls' : 'stop'],
      'gen_ai.output.messages': step === 1 ? [call] : [message('assistant', 'answer-' + id)] });
  }
  return records;
}

describe('Cursor turn history', () => {
  it.each(['cursor-cli', 'cursor'])('extends only %s LLM inputs', async agent => {
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({ enabled: true, protocol: 'http/protobuf', serviceName: 'test',
      endpoints: [{ name: 'test', endpoint: 'http://localhost:4318' }] }, undefined,
      () => ({ export(batch, callback) { spans.push(...batch); callback({ code: 0 }); }, shutdown: async () => {} }));
    const second = turn(2, { 'gen_ai.agent.type': agent });
    try {
      await flusher.sendBatch(turn(1, { 'gen_ai.agent.type': agent }));
      await flusher.sendBatch(second);
    } finally {
      await flusher.shutdown();
    }
    const inputs = (kind: string) => spans.filter(s => s.spanContext().traceId === second[0].trace_id
      && s.attributes['gen_ai.span.kind'] === kind).map(s => JSON.parse(String(s.attributes['gen_ai.input.messages'])));
    const current = message('user', 'question-2');
    const history = [message('user', 'question-1'), call, result, message('assistant', 'answer-1')];
    expect(inputs('LLM')).toEqual([[...history, current], [...history, current, call, result]]);
    expect(inputs('AGENT')).toEqual([[current]]);
    expect(second[1]['gen_ai.input.messages']).toEqual([current]);
  });

  it('uses completed transcript turns without retaining reasoning or subagent input', () => {
    const history = new CursorHistory();
    const first = turn(1);
    first[4]['gen_ai.turn.end'] = true;
    delete first[4]['gen_ai.response.finish_reasons'];
    const thought = message('assistant', 'hidden');
    thought.parts[0].type = 'reasoning';
    first[3]['gen_ai.input.messages'] = [message('user', 'first'), thought, call, result];
    first[4]['gen_ai.output.messages'] = [{ role: 'assistant', parts: [...thought.parts, ...message('assistant', 'done').parts] }];
    const child = turn(1, { 'gen_ai.agent.scope': 'subagent' });
    history.prepare([...first, ...child]);
    const next = history.prepare([...turn(2), ...child]);
    expect(next[1]['gen_ai.input.messages']).toEqual([
      message('user', 'first'), call, result, message('assistant', 'done'), message('user', 'question-2'),
    ]);
    expect(next.slice(-child.length)).toEqual(child);
  });

  it('keeps an aborted IDE reply out of the next request', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-abort-'));
    const logDir = path.join(home, 'logs/cursor/history');
    const stateStore = new StateStore(path.join(home, 'state.json'));
    class Input extends CursorHookInput { poll() { return this.collect(); } }
    const input = new Input({ logDir, stateStore });
    const history = new CursorHistory();
    const env = { ...process.env, HOME: home, USERPROFILE: home, LOONGSUITE_PILOT_DATA_DIR: home,
      AGENT_DATA_COLLECTION_CONFIG: path.join(home, 'config.json') };
    const transcript = path.join(home, 'session.jsonl');
    async function collect(generation_id: string, status: string) {
      const send = (hook_event_name: string, fields: object) => execFileSync(process.execPath,
        ['assets/hooks/cursor-hook-processor.mjs'], { env, input: JSON.stringify({
          hook_event_name, conversation_id: 'session', generation_id, cursor_version: '2.0.0', ...fields,
        }) });
      send('beforeSubmitPrompt', { prompt: generation_id });
      send('afterAgentResponse', { text: generation_id + ' answer' });
      const rows = [{ role: 'user', message: { content: [{ type: 'text', text: generation_id }] } },
        { role: 'assistant', message: { content: [{ type: 'text', text: generation_id + ' answer' }] } }];
      await fs.writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      send('stop', { status, transcript_path: transcript });
      return history.prepare(await input.poll());
    }
    try {
      await fs.writeFile(env.AGENT_DATA_COLLECTION_CONFIG, JSON.stringify({ agents: { cursor: { captureMessageContent: true } } }));
      await input.poll();
      const partial = await collect('partial', 'aborted');
      expect(partial.at(-1)).toMatchObject({
        'agent.cursor.stop_status': 'aborted', 'gen_ai.output.messages': [message('assistant', 'partial answer')],
      });
      const next = await collect('next', 'completed');
      expect(next[1]['gen_ai.input.messages']).toEqual([message('user', 'next')]);
      const last = await collect('last', 'completed');
      expect(last[1]['gen_ai.input.messages']).toEqual([
        message('user', 'next'), message('assistant', 'next answer'), message('user', 'last'),
      ]);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('isolates sessions, workspaces, private and out-of-order turns', () => {
    const history = new CursorHistory();
    history.prepare(turn(2));
    const mixed = turn(3);
    mixed[3]['gen_ai.session.id'] = 'foreign';
    for (const rows of [turn(1), turn(2), mixed, turn(3, { 'gen_ai.session.id': 'another' }),
      turn(4, { 'workspace.path': '/other' }), turn(4, { 'gen_ai.agent.type': 'cursor' }), turn(5, { 'gen_ai.input.messages': undefined })]) {
      expect(history.prepare(rows)).toEqual(rows);
    }
    expect(history.prepare(turn(6))).toEqual(turn(6));
  });

  it('keeps whole recent exchanges only', () => {
    const history = new CursorHistory();
    for (let i = 1; i <= 17; i++) history.prepare(turn(i));
    const messages = history.prepare(turn(18))[1]['gen_ai.input.messages'];
    expect(messages).toHaveLength(65);
    expect(Array.isArray(messages) && messages[0]).toEqual(message('user', 'question-2'));
    const large = history.prepare(turn(19, { 'gen_ai.input.messages': [message('user', 'x'.repeat(65536))] }));
    expect(large[1]['gen_ai.input.messages']).toHaveLength(65);
    expect(history.prepare(turn(20))).toEqual(turn(20));
  });

  it.each(['cursor', 'cursor-cli'])('restores only committed %s turns without persisting messages', async agent => {
    const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-history-'));
    const statePath = path.join(logDir, 'state.json');
    const name = 'cursor-2026-03-24.jsonl';
    const file = path.join(logDir, name);
    const rows = (id: number) => turn(id, { 'gen_ai.agent.type': agent, 'workspace.path': logDir });
    const lines = (id: number) => rows(id).map(row => JSON.stringify(row) + '\n').join('');
    try {
      await fs.writeFile(file, lines(1) + lines(2));
      const stat = await fs.stat(file);
      const store = new StateStore(statePath);
      store.set('cursor-hook', { lastFile: name, lastOffset: stat.size, extra: {
        hookLogDir: logDir, hookLogOffsets: { [name]: stat.size, 'cursor-2026-03-23.jsonl': 25 }, hookLogIdentities: { [name]: fileIdentity(stat) },
      } });
      const first = new CursorHistory(store);
      first.prepare(rows(2)); // Turn 1 predates collection.
      await store.save();
      expect(await fs.readFile(statePath, 'utf8')).not.toContain('question-2');
      await fs.appendFile(file, lines(3));
      const restored = new StateStore(statePath);
      await restored.load();
      const input = new CursorHookInput({ stateStore: restored, logDir });
      const read = (ids: Set<string>) => input.readHistory(ids);
      const again = new CursorHistory(restored, read);
      const before = structuredClone(restored.get('cursor-hook'));
      await again.restore();
      expect(restored.get('cursor-hook')).toEqual(before);
      expect(again.prepare(rows(3))[1]['gen_ai.input.messages']).toEqual([
        message('user', 'question-2'), call, result, message('assistant', 'answer-2'), message('user', 'question-3'),
      ]);
      const changed = new CursorHistory(restored, read, 'different-target');
      await changed.restore();
      expect(changed.prepare(rows(3))).toEqual(rows(3));
      input.setWorkspacePolicy(new WorkspacePolicy([logDir]));
      expect(await read(new Set(['turn-2']))).toEqual([]);
      input.setWorkspacePolicy(new WorkspacePolicy());
      const masked = new CursorHistory(restored, async ids => (await read(ids)).map(row => ({
        ...row, 'gen_ai.input.messages': [message('user', 'masked')],
      })));
      await masked.restore();
      expect(masked.prepare(rows(3))).toEqual(rows(3));
      // A later opt-in must not expose previously excluded tool names.
      const disabled = new CursorHistory(store, undefined, '', {
        [agent]: { captureMessageContent: true, captureToolDefinitions: false },
      });
      disabled.prepare(rows(2));
      await store.save();
      const enabled = new CursorHistory(store, read);
      await enabled.restore();
      expect(enabled.prepare(rows(3))).toEqual(rows(3));
      await fs.rename(file, file + '.old');
      await fs.writeFile(file, lines(1) + lines(2));
      const replaced = new CursorHistory(restored, read);
      await replaced.restore();
      expect(replaced.prepare(rows(3))).toEqual(rows(3));
    } finally {
      await fs.rm(logDir, { recursive: true, force: true });
    }
  });
});
