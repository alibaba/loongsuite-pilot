// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.ts';
import { BaseHookInput } from '../../../src/inputs/base/base-hook-input.ts';
import { CursorHookInput } from '../../../src/inputs/cursor-hook/cursor-hook-input.ts';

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

  function finish(id, stream, setup = '', run = execFileSync) {
    return run(process.execPath, ['--input-type=module', '-e',
      `import fs from 'node:fs/promises';
       import { finishPrintRun } from '${processor.href}';
       ${setup}
       await finishPrintRun(${JSON.stringify(stream)});`], {
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: root, AGENT_DATA_COLLECTION_CONFIG: policy,
        LOONGSUITE_CURSOR_PRINT_ID: id.repeat(32) },
      stdio: 'pipe',
    });
  }

  function writeTurn(id, prompt = 'secret prompt') {
    const file = path.join(journal, `print-${id.repeat(32)}.jsonl`);
    const events = [
      { hook_event: 'beforeSubmitPrompt', prompt },
      { hook_event: 'stop', status: 'completed' },
      { hook_event: 'afterAgentResponse', text: 'secret answer', input_tokens: 10, output_tokens: 2 },
    ].map((e, i) => JSON.stringify({
      ...e, conversation_id: 'session', session_id: 'session', generation_id: 'generation',
      cwd: root, cursor_version: version, _journal_ts: new Date(Date.now() + i).toISOString(),
    })).join('\n') + '\n';
    fs.writeFileSync(file, events);
    return file;
  }

  const stream = () => ({
    sessionId: 'session', requestId: 'request', cwd: root,
    calls: [{ id: 'call', toolIds: [], usage: { 'gen_ai.usage.input_tokens': 7 } }],
  });

  function historyRows() {
    const content = fs.readdirSync(history).map(name => fs.readFileSync(path.join(history, name), 'utf8')).join('');
    return content.trim().split('\n').map(JSON.parse);
  }

  function responses(rows = historyRows()) {
    return rows.filter(r => r['event.name'] === 'llm.response');
  }

  it.each([true, false])('retries a failed history write once with current policy (per-call: %s)', perCall => {
    const file = writeTurn('a');
    const events = fs.readFileSync(file, 'utf8');
    expect(() => finish('a', perCall ? stream() : undefined)).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(events);

    fs.unlinkSync(history);
    fs.writeFileSync(policy, JSON.stringify({ agents: { 'cursor-cli': { captureMessageContent: false } } }));
    const active = writeTurn('b');
    const untouched = fs.readFileSync(active, 'utf8');
    finish('c');
    finish('d');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(active, 'utf8')).toBe(untouched);
    const rows = historyRows();
    expect(JSON.stringify(rows)).not.toContain('secret');
    const replies = responses(rows);
    expect(replies.map(r => r['gen_ai.usage.input_tokens'])).toEqual([perCall ? 7 : 10]);
    if (perCall) expect(replies[0]['gen_ai.response.id']).toBe('call');
  });

  it('recovers an idle journal after both history and retry writes run out of space', () => {
    fs.unlinkSync(history);
    const file = writeTurn('a');
    expect(() => finish('a', undefined, `
      let blocked;
      fs.mkdir = dir => { blocked = dir; throw new Error('ENOSPC'); };
      fs.writeFile = file => { throw new Error('ENOSPC ' + blocked + ' ' + file); };
    `)).toThrow(/ENOSPC .*history .*\.retry/);
    expect(fs.existsSync(file + '.retry')).toBe(false);
    const live = path.join(journal, `print-${process.pid}-${'b'.repeat(32)}.jsonl`);
    fs.renameSync(writeTurn('b'), live);
    const idle = new Date(Date.now() - 20 * 60_000);
    for (const name of [live, file]) fs.utimesSync(name, idle, idle);
    finish('c');
    finish('d');
    expect(responses()).toHaveLength(1);
    expect(fs.readdirSync(journal)).toEqual([path.basename(live)]);
  });

  it('preserves per-call usage if updating a retry marker runs out of space', () => {
    const file = writeTurn('a');
    expect(() => finish('a', stream())).toThrow();
    fs.unlinkSync(history);
    finish('b', undefined, `
      const write = fs.writeFile;
      fs.writeFile = async (file, data) => {
        await write(file, data.slice(0, 8));
        throw new Error('ENOSPC');
      };
    `);
    expect(fs.existsSync(file)).toBe(true);
    fs.writeFileSync(file + '.retry.tmp', '{'); // Interrupted temporary write.
    finish('c');
    expect(responses().map(r => r['gen_ai.response.id'])).toEqual(['call']);
    expect(fs.readdirSync(journal)).toEqual([]);
  });

  it.each(['journal', 'marker'])('does not replay a committed turn when %s removal fails', target => {
    const file = writeTurn('a');
    expect(() => finish('a', stream())).toThrow();
    fs.unlinkSync(history);
    const blocked = target === 'journal' ? file : file + '.retry';
    finish('b', undefined, `
      const remove = fs.rm;
      fs.rm = (name, options) => {
        if (name === ${JSON.stringify(blocked)}) throw new Error('file busy');
        return remove(name, options);
      };
    `);
    expect(responses()).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(target === 'journal');
    expect(fs.existsSync(file + '.retry')).toBe(true);
    finish('c');
    expect(responses().map(r => r['gen_ai.response.id'])).toEqual(['call']);
    expect(fs.readdirSync(journal)).toEqual([]);
  });

  it.each([
    ['part of a UTF-8 character in the first row', 'bytes.indexOf("测") + 1', 0],
    ['one complete row', 'bytes.indexOf("\\n") + 1', 0],
    ['the entire batch', 'bytes.length', 3],
  ])('recovers each row once when an append fails after writing %s', (_, cut, kept) => {
    fs.unlinkSync(history);
    writeTurn('a');
    finish('a');
    const earlier = historyRows();
    writeTurn('b', 'x'.repeat(64 * 1024) + '测试');
    expect(() => finish('b', stream(), `
      const append = fs.appendFile;
      fs.appendFile = async (file, data) => {
        const bytes = Buffer.from(data);
        const end = ${cut};
        if (!end) throw new Error('Missing cut point');
        await append(file, bytes.subarray(0, end));
        throw new Error('ENOSPC');
      };
    `)).toThrow(/ENOSPC/);

    const committed = historyRows();
    expect(committed.slice(0, earlier.length)).toEqual(earlier);
    expect(committed).toHaveLength(earlier.length + kept);
    finish('c');
    finish('d');
    const rows = historyRows();
    expect(rows.slice(0, committed.length)).toEqual(committed);
    const recovered = rows.slice(earlier.length);
    expect(recovered.map(r => r['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(recovered.at(-1)['gen_ai.response.id']).toBe('call');
    expect(fs.readdirSync(journal)).toEqual([]);
  });

  function interruptAppend(cut, failRollback = false) {
    const file = writeTurn('a');
    expect(() => finish('a', stream(), `
      const append = fs.appendFile;
      fs.appendFile = async (file, bytes) => {
        await append(file, bytes.subarray(0, ${cut}));
        if (!${failRollback}) process.exit(9);
        fs.open = () => { throw new Error('rollback blocked'); };
        throw new Error('ENOSPC');
      };
    `)).toThrow(failRollback ? /rollback blocked/ : /Command failed/);
    const { name } = JSON.parse(fs.readFileSync(file + '.retry', 'utf8'));
    return path.join(history, name);
  }

  // Reopen the persisted checkpoint on every poll, as a restarted daemon would.
  async function poll() {
    const stateStore = new StateStore(path.join(root, 'checkpoint.json'));
    await stateStore.load();
    const input = new CursorHookInput({ stateStore, logDir: history });
    const entries = [];
    input.on('entries', batch => entries.push(...batch));
    input.on('collect-error', error => { throw error; });
    await input.start();
    await input.stop();
    return { entries, offset: stateStore.get(input.id).lastOffset };
  }

  async function seedHistory(cold = false) {
    fs.unlinkSync(history);
    if (!cold) await poll();
    writeTurn('e');
    finish('e', { ...stream(), requestId: 'earlier' });
    return fs.statSync(path.join(history, fs.readdirSync(history)[0])).size;
  }

  async function expectTurn(id) {
    const { entries } = await poll();
    expect(entries.map(e => e['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(entries.map(e => e['gen_ai.turn.id'])).toEqual([id, id, id]);
  }

  it.each([false, true])('keeps pending rows out of the checkpoint across restarts (first poll: %s)', async cold => {
    const size = await seedHistory(cold);
    if (!cold) await expectTurn('earlier');
    interruptAppend('bytes.indexOf(10) + 1');
    expect(await poll()).toEqual({ entries: [], offset: size });

    // Stop between the rollback and replay to expose any offset reset.
    const hooks = new URL('./cursor/', processor);
    finish('b', undefined, `
      import { withAssemblyLock } from '${hooks.href}assembly-lock.mjs';
      import { recoverInterruptedAppend } from '${hooks.href}print-recovery.mjs';
      await withAssemblyLock(recoverInterruptedAppend);
      process.exit(0);
    `);
    expect(await poll()).toEqual({ entries: [], offset: size });
    finish('c');
    await expectTurn('request');
    expect((await poll()).entries).toEqual([]);
  });

  it('includes a retry that finishes while the first checkpoint is being sampled', async () => {
    await seedHistory(true);
    interruptAppend('bytes.indexOf(10) + 1');
    const stat = vi.spyOn(BaseHookInput.prototype, 'statLogFile').mockImplementationOnce(async file => {
      const snapshot = fs.statSync(file);
      finish('b');
      return snapshot;
    });
    try {
      await expectTurn('request');
      expect((await poll()).entries).toEqual([]);
    } finally {
      stat.mockRestore();
    }
  });

  it('reads the committed prefix while a live writer is paused between rows', async () => {
    await seedHistory();
    writeTurn('a');
    const writer = finish('a', stream(), `
      const append = fs.appendFile;
      fs.appendFile = async (file, bytes) => {
        const cut = bytes.indexOf(10) + 1;
        await append(file, bytes.subarray(0, cut));
        process.stdout.write('paused');
        await new Promise(resolve => process.stdin.resume().once('end', resolve));
        await append(file, bytes.subarray(cut));
      };
    `, spawn);
    const closed = once(writer, 'close');
    try {
      await once(writer.stdout, 'data');
      await expectTurn('earlier');
    } finally {
      writer.stdin.end();
      await closed;
    }
    expect(writer.exitCode).toBe(0);
    await expectTurn('request');
    expect((await poll()).entries).toEqual([]);
  });

  it.each([
    ['exit inside a row', '8', false],
    ['exit between rows', 'bytes.indexOf(10) + 1', false],
    ['failed rollback', '8', true],
  ])('recovers an interrupted append after %s under the current policy', (_, cut, failed) => {
    fs.unlinkSync(history);
    const log = interruptAppend(cut, failed);
    expect(fs.statSync(log).size).toBeGreaterThan(0);
    fs.writeFileSync(policy, JSON.stringify({ agents: { 'cursor-cli': { captureMessageContent: false } } }));
    finish('b');
    finish('c');
    const rows = historyRows();
    expect(rows.map(r => r['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
    expect(rows.at(-1)['gen_ai.response.id']).toBe('call');
    expect(JSON.stringify(rows)).not.toContain('secret');
    expect(fs.readdirSync(journal)).toEqual([]);
  });

  it('repairs the tail before an interactive session writes ahead of the retry', () => {
    fs.unlinkSync(history);
    interruptAppend('8');
    for (const hook_event_name of ['beforeSubmitPrompt', 'stop']) {
      execFileSync(process.execPath, [fileURLToPath(processor)], {
        env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: root, AGENT_DATA_COLLECTION_CONFIG: policy,
          LOONGSUITE_CURSOR_PRINT_ID: '' },
        input: JSON.stringify({ hook_event_name, conversation_id: 'interactive', cursor_version: '2.1.0',
          generation_id: 'another-turn', workspace_roots: [root], prompt: 'other prompt', status: 'completed' }),
      });
    }
    const interactive = historyRows();
    expect(interactive[0]['gen_ai.session.id']).toBe('interactive');
    finish('b');
    const rows = historyRows();
    expect(rows.slice(0, interactive.length)).toEqual(interactive);
    expect(rows.slice(interactive.length).map(r => r['event.name'])).toEqual(['other', 'llm.request', 'llm.response']);
  });

  it.each(['replacement file', 'different tail'])('preserves another writer’s data (%s)', change => {
    fs.unlinkSync(history);
    const log = interruptAppend('bytes.indexOf(10) + 1');
    if (change === 'replacement file') {
      // Same bytes at the same offset, but a different file identity.
      fs.renameSync(log, path.join(root, 'previous'));
      fs.copyFileSync(path.join(root, 'previous'), log);
    } else {
      fs.writeFileSync(log, '{"other":true}\n');
    }
    const first = historyRows()[0];
    finish('b');
    expect(historyRows()[0]).toEqual(first);
    expect(responses()).toHaveLength(1);
  });

  it('leaves a shorter, unrelated tail intact when the append fails', () => {
    fs.unlinkSync(history);
    writeTurn('a');
    expect(() => finish('a', stream(), `
      const append = fs.appendFile;
      fs.appendFile = async file => {
        await append(file, '{"other":true}\\n');
        throw new Error('ENOSPC');
      };
    `)).toThrow(/ENOSPC/);
    finish('b');
    const rows = historyRows();
    expect(rows[0]).toEqual({ other: true });
    expect(responses(rows)).toHaveLength(1);
  });

  it('retries a failed append even if another turn has since occupied its byte range', () => {
    fs.unlinkSync(history);
    const file = writeTurn('a');
    expect(() => finish('a', stream(), `
      fs.appendFile = () => { throw new Error('ENOSPC'); };
    `)).toThrow(/ENOSPC/);
    const { name, end } = JSON.parse(fs.readFileSync(file + '.retry', 'utf8'));
    fs.writeFileSync(path.join(history, name), JSON.stringify({ text: 'x'.repeat(end) }) + '\n');
    finish('b');
    expect(responses().map(r => r['gen_ai.response.id'])).toEqual(['call']);
  });

  it('recognizes an append even if the retry process dies before cleanup', () => {
    writeTurn('a');
    expect(() => finish('a', stream())).toThrow();
    fs.unlinkSync(history);
    expect(() => finish('b', undefined, `
      const append = fs.appendFile;
      fs.appendFile = async (...args) => { await append(...args); process.exit(9); };
    `)).toThrow();
    expect(responses()).toHaveLength(1);
    finish('c');
    expect(responses().map(r => r['gen_ai.response.id'])).toEqual(['call']);
    expect(fs.readdirSync(journal)).toEqual([]);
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
