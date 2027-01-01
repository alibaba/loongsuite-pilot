// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const print = fileURLToPath(new URL('../../../assets/hooks/cursor/print.mjs', import.meta.url));
const processor = fileURLToPath(new URL('../../../assets/hooks/cursor-hook-processor.mjs', import.meta.url));
const prompt = 'private prompt with spaces';
const session = 'session-1';
const counts = (inputTokens, outputTokens, cacheReadTokens) =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 });

describe.skipIf(process.platform === 'win32')('Cursor CLI print entry point', () => {
  let home, data, env;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-print-')));
    data = path.join(home, 'data');
    const policy = path.join(home, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({ agents: { 'cursor-cli': { captureMessageContent: false } } }));
    // The only executable on PATH is our stand-in. Never launch the installed CLI.
    env = { HOME: home, PATH: home, LOONGSUITE_PILOT_DATA_DIR: data, AGENT_DATA_COLLECTION_CONFIG: policy };
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function run(args, events, status = 0, warning = '') {
    const lines = events.map(event => event.hook_event_name ? event
      : JSON.stringify({ session_id: session, ...event }) + (event.type === 'result' ? '' : '\n'));
    fs.writeFileSync(path.join(home, 'cursor-agent'), `#!${process.execPath}
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(['--print', '--output-format', 'stream-json', ...args])});
assert.equal(process.env.CURSOR_EMIT_MODEL_CALL_USAGE, '1');
process.stderr.write(require('node:fs').readFileSync(0));
for (const item of ${JSON.stringify(lines)}) {
  if (typeof item === 'string') process.stdout.write(item);
  else execFileSync(process.execPath, [${JSON.stringify(processor)}], { input: JSON.stringify(item) });
}
process.exitCode = ${status};
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [print, ...args], {
      cwd: home, env, input: 'stdin → stderr\n', encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(status);
    expect(result.stderr).toBe('stdin → stderr\n' + warning);
    expect(result.stdout).toBe(lines.filter(line => typeof line === 'string').join(''));
  }

  const hook = (hook_event_name, fields) => ({
    hook_event_name, conversation_id: session, session_id: session, generation_id: session,
    cursor_version: '2026.12.23-045d656', workspace_roots: [home], ...fields,
  });

  function history() {
    const dir = path.join(data, 'logs/cursor/history');
    return fs.readdirSync(dir).sort().flatMap(name =>
      fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(JSON.parse));
  }

  const message = text => ({ content: [{ type: 'text', text }] });
  const catalog = { mode: 'namespace', namespace: 'cursor', tools: [{ tool: 'Read', description: 'private tool', inputSchema: { type: 'object' } }] };

  function turn(id) {
    const first = 'first-' + id, second = 'second-' + id, tool = 'tool-' + id;
    const call = { type: 'tool_call', call_id: tool, model_call_id: first };
    const discovery = { ...call, call_id: 'discover' };
    const pre = hook('preToolUse', { tool_name: 'Read', tool_use_id: tool, tool_input: { file: 'private-file' } });
    const thought = hook('afterAgentThought', { generation_id: first, text: 'private thought' });
    // CLI resume can omit sessionStart and deliver preToolUse before the thought.
    run(id === 1 ? [prompt] : ['--resume', session, prompt], [
      ...(id === 1 ? [hook('sessionStart')] : []),
      { type: 'system', subtype: 'init', cwd: home, model: 'test-model' },
      { type: 'user', message: message(prompt) },
      { type: 'assistant', model_call_id: first, message: message('private progress') },
      { ...call, subtype: 'started' },
      // A discovery in parallel with Read has no matching hook.
      ...(id === 2 ? [
        { ...discovery, subtype: 'started' },
        { ...discovery, subtype: 'completed', tool_call: {
          startedAtMs: String(Date.now()), completedAtMs: String(Date.now()),
          getMcpToolsToolCall: { args: { server: 'cursor' }, result: { success: { content: JSON.stringify(catalog) } } },
        } },
      ] : []),
      ...(id === 1 ? [thought, pre] : [pre, thought]),
      hook('postToolUse', { tool_name: 'Read', tool_use_id: tool, tool_output: 'private result' }),
      { ...call, subtype: 'completed' },
      { type: 'usage', subtype: 'model_call', model_call_id: first, usage: counts(10, id, 2) },
      { type: 'assistant', model_call_id: second, message: message('private answer') },
      { type: 'usage', subtype: 'model_call', model_call_id: second, usage: counts(20, 4, 3) },
      hook('afterAgentThought', { generation_id: second, text: 'private thought' }),
      { type: 'result', subtype: 'success', request_id: 'request-' + id, usage: counts(30, id + 4, 5) },
      hook('sessionEnd'),
    ]);
  }

  it('fills missing hook text and a parallel discovery from the same live invocation', () => {
    fs.writeFileSync(env.AGENT_DATA_COLLECTION_CONFIG, JSON.stringify({ agents: { 'cursor-cli': { captureMessageContent: true } } }));
    turn(2);
    const rows = history();
    const requests = rows.filter(r => r['event.name'] === 'llm.request');
    expect(requests[0]['gen_ai.input.messages'][0].parts[0].content).toBe(prompt);
    const responses = rows.filter(r => r['event.name'] === 'llm.response');
    expect(responses.map(r => r['gen_ai.output.messages'][0].parts.filter(p => p.type === 'text')))
      .toEqual([[{ type: 'text', content: 'private progress' }], [{ type: 'text', content: 'private answer' }]]);
    expect(rows.find(r => r['event.name'] === 'tool.result' && r['gen_ai.tool.call.id'] === 'discover'))
      .toMatchObject({ 'gen_ai.tool.name': 'GetDynamicTools', 'gen_ai.tool.call.result': catalog });
    for (const row of rows.filter(r => r['gen_ai.tool.call.id'] === 'discover')) {
      expect(row['agent.cursor.hook_event_name']).toBeUndefined();
    }
    const parts = requests[1]['gen_ai.input.messages'].flatMap(m => m.parts);
    expect(parts).toContainEqual({ type: 'tool_call_response', id: 'discover', response: JSON.stringify(catalog) });
  });

  it('keeps repeated prompts on distinct turns and counts each call once with capture off', () => {
    turn(1);
    turn(2);
    const rows = history();
    const responses = rows.filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => [row['gen_ai.usage.input_tokens'], row['gen_ai.usage.output_tokens']]))
      .toEqual([[12, 1], [23, 4], [12, 2], [23, 4]]);
    expect(responses.every(row => row['gen_ai.session.id'] === session && row['gen_ai.agent.type'] === 'cursor-cli')).toBe(true);
    expect(responses.map(row => row['gen_ai.response.id'])).toEqual(['first-1', 'second-1', 'first-2', 'second-2']);
    expect(responses.map(row => row['gen_ai.turn.id'])).toEqual(['request-1', 'request-1', 'request-2', 'request-2']);
    expect(rows.filter(row => row['event.name'] === 'tool.call')
      .map(row => [row['gen_ai.turn.id'], row['gen_ai.tool.call.id']]))
      .toEqual([['request-1', 'tool-1'], ['request-2', 'tool-2']]);
    expect(rows.filter(row => row['event.name'] === 'tool.result').map(row => row['gen_ai.tool.call.id']))
      .toEqual(['tool-1', 'tool-2']);
    for (const name of fs.readdirSync(data, { recursive: true })) {
      expect(path.basename(name)).not.toMatch(/^print-.*\.jsonl$/);
      const file = path.join(data, name);
      if (fs.statSync(file).isFile()) expect(fs.readFileSync(file, 'utf8')).not.toMatch(/private[- ]/);
    }
  });

  it('retains hook totals when the CLI omits per-call usage', () => {
    run([prompt], [
      hook('beforeSubmitPrompt', { prompt }),
      { type: 'system', subtype: 'init', cwd: home },
      { type: 'user', message: { content: prompt } },
      { type: 'result', subtype: 'success', usage: counts(30, 7, 0) },
      hook('stop', { status: 'completed' }),
      hook('afterAgentResponse', { text: 'private answer', input_tokens: 30, output_tokens: 7 }),
    ]);
    const responses = history().filter(row => row['event.name'] === 'llm.response');
    expect(responses.map(row => row['gen_ai.usage.total_tokens'])).toEqual([37]);
  });

  it('preserves a successful CLI exit when history is blocked', () => {
    const dir = path.join(data, 'logs/cursor/history');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, 'blocked');
    run([prompt], [
      hook('beforeSubmitPrompt', { prompt }),
      hook('stop', { status: 'completed' }),
      hook('afterAgentResponse', { text: 'private answer', input_tokens: 5, output_tokens: 3 }),
      { type: 'result', subtype: 'success', usage: counts(5, 3, 0) },
    ], 0, 'Pilot could not collect Cursor CLI usage.\n');
    fs.unlinkSync(dir);
    run([prompt], []);
    expect(history().filter(row => row['event.name'] === 'llm.response')).toHaveLength(1);
  });

  it('forwards output and the exit code on failure', () => {
    run([prompt], [{ type: 'system', subtype: 'init', cwd: home }], 17);
  });

  it('forwards termination and clears the interrupted run journal', async () => {
    fs.writeFileSync(path.join(home, 'cursor-agent'), `#!${process.execPath}
require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(processor)}], {
  input: JSON.stringify(${JSON.stringify(hook('sessionStart'))}),
});
process.stdout.write('ready');
setTimeout(() => process.exit(1), 3000);
`, { mode: 0o700 });
    const child = spawn(process.execPath, [print, prompt], { cwd: home, env });
    const closed = once(child, 'close');
    await once(child.stdout, 'data');
    const files = () => fs.readdirSync(path.join(data, 'state/cursor'));
    expect(files()).toHaveLength(1);
    child.kill('SIGTERM');
    expect(await closed).toEqual([null, 'SIGTERM']);
    expect(files()).toEqual([]);
  });
});
