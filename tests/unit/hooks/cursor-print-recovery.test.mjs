// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const processor = new URL('../../../assets/hooks/cursor-hook-processor.mjs', import.meta.url);
const version = '2026.12.23-045d656';

describe('Cursor print history recovery', () => {
  let root, history, journal, policy;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-recovery-'));
    history = path.join(root, 'logs/cursor/history');
    journal = path.join(root, 'state/cursor');
    policy = path.join(root, 'config.json');
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.mkdirSync(journal, { recursive: true });
    fs.writeFileSync(history, 'blocked');
    fs.writeFileSync(policy, '{}');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function finish(id, stream) {
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { finishPrintRun } from '${processor.href}'; await finishPrintRun(${JSON.stringify(stream)});`], {
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: root, AGENT_DATA_COLLECTION_CONFIG: policy,
        LOONGSUITE_CURSOR_PRINT_ID: id.repeat(32) },
      stdio: 'pipe',
    });
  }

  function writeTurn(id) {
    const file = path.join(journal, `print-${id.repeat(32)}.jsonl`);
    const events = [
      { hook_event: 'beforeSubmitPrompt', prompt: 'secret prompt' },
      { hook_event: 'stop', status: 'completed' },
      { hook_event: 'afterAgentResponse', text: 'secret answer', input_tokens: 10, output_tokens: 2 },
    ].map((e, i) => JSON.stringify({
      ...e, conversation_id: 'session', session_id: 'session', generation_id: 'generation',
      cwd: root, cursor_version: version, _journal_ts: new Date(Date.now() + i).toISOString(),
    })).join('\n') + '\n';
    fs.writeFileSync(file, events);
    return file;
  }

  it.each([true, false])('retries a failed history write once with current policy (per-call: %s)', perCall => {
    const file = writeTurn('a');
    const events = fs.readFileSync(file, 'utf8');
    const stream = perCall ? {
      sessionId: 'session', requestId: 'request', cwd: root,
      calls: [{ id: 'call', toolIds: [], usage: { 'gen_ai.usage.input_tokens': 7 } }],
    } : undefined;
    expect(() => finish('a', stream)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(events);

    fs.unlinkSync(history);
    fs.writeFileSync(policy, JSON.stringify({ agents: { 'cursor-cli': { captureMessageContent: false } } }));
    const active = writeTurn('b');
    const untouched = fs.readFileSync(active, 'utf8');
    finish('c');
    finish('d');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(active, 'utf8')).toBe(untouched);
    const content = fs.readdirSync(history).map(name => fs.readFileSync(path.join(history, name), 'utf8')).join('');
    expect(content).not.toContain('secret');
    const responses = content.trim().split('\n').map(JSON.parse).filter(r => r['event.name'] === 'llm.response');
    expect(responses.map(r => r['gen_ai.usage.input_tokens'])).toEqual([perCall ? 7 : 10]);
    if (perCall) expect(responses[0]['gen_ai.response.id']).toBe('call');
  });

  it('discards a failed turn after one day without writing history', () => {
    writeTurn('a');
    expect(() => finish('a')).toThrow();
    for (const file of fs.readdirSync(journal)) fs.utimesSync(path.join(journal, file), 0, 0);
    fs.unlinkSync(history);
    finish('b');
    expect(fs.existsSync(history)).toBe(false);
    expect(fs.readdirSync(journal)).toEqual([]);
  });

  it('limits each recovery pass and keeps turns that fail again', () => {
    const files = [...'abcde'].map(id => {
      const file = writeTurn(id);
      expect(() => finish(id)).toThrow();
      return file;
    });
    fs.unlinkSync(history);
    finish('1');
    expect(files.filter(file => fs.existsSync(file))).toHaveLength(1);
    finish('2');
    expect(files.some(file => fs.existsSync(file))).toBe(false);
    expect(fs.readdirSync(journal)).toEqual([]);
  });
});
