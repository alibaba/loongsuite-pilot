// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { CursorHookInput } from '../../../src/inputs/cursor-hook/cursor-hook-input.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const id = '01234567-89ab-cdef-0123-456789abcdef';
const workspaceRoot = '/tmp/test-project';
const hash = createHash('md5').update(workspaceRoot).digest('hex');
const row = (role: string, text: string) => JSON.stringify({ role, message: { content: [{ type: 'text', text }] } }) + '\n';
const pair = row('user', 'prompt') + row('assistant', 'answer');
const end = '{"type":"turn_ended","status":"success"}\n';
const now = 1800000000000;

class Input extends CursorHookInput {
  poll() { return this.collect(); }
  hook(record: AgentActivityEntry) { return this.transformRecord(record); }
}

describe('Cursor CLI transcript fallback', () => {
  let cursorDir: string;
  let file: string;
  let marker: string;
  let stateStore: StateStore;
  const input = (agents = {}) => new Input({ stateStore, logDir: path.join(cursorDir, 'history'),
    transcripts: { workspaceRoot, agents, cursorDir } });
  async function write(text: string, ms = 0) {
    await fs.writeFile(file, text);
    await fs.utimes(file, (now + ms) / 1000, (now + ms) / 1000);
  }
  beforeEach(async () => {
    vi.stubEnv('XDG_CONFIG_HOME', '');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now - 1000);
    cursorDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-cli-')));
    stateStore = new StateStore(path.join(cursorDir, 'state.json'));
    file = path.join(cursorDir, 'projects', 'tmp-test-project', 'agent-transcripts', id, id + '.jsonl');
    marker = path.join(cursorDir, 'chats', hash, id, 'store.db');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, '');
    input();
    vi.setSystemTime(now + 60000);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await fs.rm(cursorDir, { recursive: true, force: true });
  });

  it('skips old, open and failed turns, then recovers a complete turn after truncation', async () => {
    const source = input();
    for (const [i, text] of [pair + end, pair.repeat(100), pair + end.trim(), pair + end.replace('success', 'error')].entries()) {
      await write(text, i === 0 ? -2000 : i);
      expect(await source.poll()).toEqual([]);
    }
    await write(pair + end, 10);
    expect(await source.poll()).toHaveLength(3);
  });

  it('locates the CLI database under XDG_CONFIG_HOME while transcripts stay under .cursor', async () => {
    vi.stubEnv('XDG_CONFIG_HOME', cursorDir);
    await fs.mkdir(path.join(cursorDir, 'cursor'));
    await fs.rename(path.join(cursorDir, 'chats'), path.join(cursorDir, 'cursor/chats'));
    await write(pair + end);
    expect(await input().poll()).toHaveLength(3);
  });

  it('requires the workspace chat marker and refuses transcript symlinks', async () => {
    await write(pair + end);
    await fs.unlink(marker);
    expect(await input().poll()).toEqual([]);
    await fs.writeFile(marker, '');
    await fs.rename(file, file + '.old');
    await fs.symlink(file + '.old', file);
    expect(await input().poll()).toEqual([]);
  });

  it('skips a huge row and resumes without replay when Cursor replaces the terminal line', async () => {
    const prefix = row('user', 'x'.repeat(9 * 1024 * 1024)) + end;
    await write(prefix + pair + end);
    const first = await input().poll();
    expect(first).toHaveLength(3);
    await stateStore.save();
    stateStore = new StateStore(path.join(cursorDir, 'state.json'));
    await stateStore.load();
    expect(await input().poll()).toEqual([]);
    await write(prefix + pair + pair + end, 1000);
    const second = await input().poll();
    expect(second).toHaveLength(3);
    expect(second[0].trace_id).not.toBe(first[0].trace_id);
    expect(second[0]['gen_ai.session.id']).toBe(id);
  });

  it('inherits the shared capture policy unless CLI explicitly overrides it', async () => {
    await write(pair + end);
    const cursor = { captureMessageContent: false };
    const hidden = await input({ cursor }).poll();
    expect(hidden).toHaveLength(3);
    expect(JSON.stringify(hidden)).not.toContain('"prompt"');
    await write(pair + pair + end, 1000);
    const visible = await input({ cursor, 'cursor-cli': { captureMessageContent: true } }).poll();
    expect(JSON.stringify(visible)).toContain('"prompt"');
  });

  function transcriptId(offset: number) {
    const hash = createHash('sha256').update(file + '\0' + offset).digest('hex').slice(0, 24);
    return id + ':transcript:' + hash;
  }

  it('uses the same turn identity as sessionEnd recovery and allows a fast resume', async () => {
    const source = input();
    const turn = transcriptId(0);
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': turn,
      'event.name': 'other', 'event.id': 'first', time_unix_nano: String(now) + '000000' } as AgentActivityEntry;
    expect(await source.hook(hook)).not.toBeNull();
    await write(pair + end, 200);
    expect(await source.poll()).toEqual([]);
    await write(pair + pair + end, 500);
    expect(await source.poll()).toHaveLength(3);
  });

  it('recovers a quick resume before the first poll even with the same prompt and answer', async () => {
    const source = input();
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': id,
      'event.name': 'llm.response', 'event.id': 'a', time_unix_nano: String(now) + '000000' } as AgentActivityEntry;
    await write(pair + end);
    expect(await source.hook(hook)).not.toBeNull();
    await write(pair + pair + end, 3000);
    await stateStore.save();
    stateStore = new StateStore(path.join(cursorDir, 'state.json'));
    await stateStore.load();
    expect(await input().poll()).toHaveLength(3);
    expect(await input().poll()).toEqual([]);
  });

  it.each(['second', 'prompt'])('recovers a resume written before the previous hook drains (%s)', async prompt => {
    const source = input();
    await write(pair + pair.replace('prompt', prompt) + end, 3000);
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': id,
      'event.name': 'other', 'event.id': 'a', time_unix_nano: String(now) + '000000',
      'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'prompt' }] }],
    } as AgentActivityEntry;
    await source.hook(hook);
    await source.hook({ ...hook, 'event.name': 'llm.response', 'event.id': 'b' });
    const recovered = await source.poll();
    expect(recovered).toHaveLength(3);
    expect(recovered[0]['gen_ai.turn.id']).toBe(transcriptId(Buffer.byteLength(pair)));
    expect(JSON.stringify(recovered[0])).toContain(prompt);
    await stateStore.save();
    stateStore = new StateStore(path.join(cursorDir, 'state.json'));
    await stateStore.load();
    expect(await input().poll()).toEqual([]);
  });

  it('deduplicates the exact resumed turn pinned by the hook and keeps its ID private', async () => {
    const source = input();
    await write(pair + pair + end, 3000);
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': id,
      'event.name': 'other', 'event.id': 'resume', time_unix_nano: String(now) + '000000',
      _cursorTranscriptTurn: transcriptId(Buffer.byteLength(pair)),
    } as AgentActivityEntry;
    const entry = await source.hook(hook);
    expect(entry).not.toBeNull();
    expect(entry).not.toHaveProperty('_cursorTranscriptTurn');
    await source.hook({ ...hook, _cursorTranscriptTurn: transcriptId(0), time_unix_nano: String(now - 1) + '000000' });
    expect(await source.poll()).toEqual([]);
    await write(pair + pair + pair + end, 6000);
    expect(await source.poll()).toHaveLength(3);
    expect(await source.poll()).toEqual([]);
  });

  it('uses the Stop boundary without message content or a pinned ID', async () => {
    const source = input({ cursor: { captureMessageContent: false } });
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': id,
      'event.name': 'other', 'event.id': 'start', time_unix_nano: String(now) + '000000',
      _cursorTranscriptUntil: now + 2000,
    } as AgentActivityEntry;
    await write(pair + pair + end, 1000);
    expect(await source.hook(hook)).not.toHaveProperty('_cursorTranscriptUntil');
    expect(await source.poll()).toEqual([]);
    await write(pair + pair + pair + end, 3000);
    await source.hook(hook);
    // A response can arrive after Stop and after the next resume has finished.
    await source.hook({ ...hook, 'event.name': 'llm.response', 'event.id': 'late',
      time_unix_nano: String(now + 4000) + '000000', _cursorTranscriptUntil: undefined });
    expect(await source.poll()).toHaveLength(3);
  });

  it.each(['', pair, pair + end.slice(0, 6)])('prefers a hook written before the terminal line (%#)', async text => {
    const source = input();
    await write(text);
    const hook = { 'gen_ai.session.id': id, 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.turn.id': id,
      'event.name': 'other', 'event.id': 'first', time_unix_nano: String(now) + '000000' } as AgentActivityEntry;
    expect(await source.hook(hook)).not.toBeNull();
    await write(pair + end, 23);
    expect(await source.poll()).toEqual([]);
    await write(pair + pair + end, 5000);
    const recovered = await source.poll();
    expect(recovered).toHaveLength(3);
    expect(await source.hook({ ...hook, time_unix_nano: String(now + 4000) + '000000' })).toBeNull();
    expect(await source.hook({ ...hook, time_unix_nano: String(now + 6000) + '000000' })).not.toBeNull();
  });
});
