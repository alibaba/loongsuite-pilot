// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CursorHookInput } from '../../../src/inputs/cursor-hook/cursor-hook-input.js';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { getTodayDateString } from '../../../src/utils/fs-utils.js';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';

const Database = loadDatabaseSync();
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const call = { toolCallId: 'call-1\nfc_1', toolName: 'Read', type: 'tool-call' };
const result = { ...call, type: 'tool-result', result: 'old' };
const response = (value: unknown) => [{ role: 'tool', parts: [{ type: 'tool_call_response', id: 'call-1', response: value }] }];

describe.skipIf(!Database)('Cursor CLI Read content', () => {
  let root: string;
  let dbPath: string;
  let summary: { file_path: string; content_length: number };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-read-'));
    vi.stubEnv('XDG_CONFIG_HOME', root);
    const workspace = createHash('md5').update(root).digest('hex');
    dbPath = path.join(root, 'cursor', 'chats', workspace, id, 'store.db');
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    summary = { file_path: path.join(root, 'sample.txt'), content_length: 3 };
    await fs.writeFile(summary.file_path, 'new');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  function store(...results: object[]) {
    if (!Database) throw new Error('node:sqlite required');
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE blobs(id TEXT PRIMARY KEY, data BLOB)');
      const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)');
      insert.run('binary', Buffer.from([0, 255]));
      insert.run('call', Buffer.from(JSON.stringify({ role: 'assistant', content: [{ ...call, args: { path: summary.file_path } }] })));
      insert.run('result', Buffer.from(JSON.stringify({ role: 'tool', content: results })));
    } finally { db.close(); }
  }

  async function collect(captureCliContent = true, agent = 'cursor-cli') {
    const filename = `cursor-${getTodayDateString()}.jsonl`;
    const stateStore = new StateStore(path.join(root, 'state.json'));
    stateStore.update('cursor-hook', { lastFile: filename, lastOffset: 0 });
    const input = new CursorHookInput({ logDir: root, stateStore, captureCliContent });
    const base = { 'gen_ai.agent.type': agent, 'gen_ai.session.id': id, 'gen_ai.turn.id': 't',
      'gen_ai.step.id': 's1', 'agent.cursor-cli.cwd': root };
    const request = { ...base, 'event.name': 'llm.request', 'gen_ai.input.messages': response(''),
      'gen_ai.input.messages_delta': response(JSON.stringify(summary)) };
    const records = [
      request,
      { ...base, 'event.name': 'tool.result', 'gen_ai.tool.name': 'Read',
        'gen_ai.tool.call.id': 'call-1', 'gen_ai.tool.call.result': summary },
      { ...request, 'gen_ai.step.id': 's2' },
      { ...request, 'gen_ai.step.id': 's3', 'gen_ai.turn.id': 'other' },
    ];
    await fs.writeFile(path.join(root, filename), records.map((r, i) => JSON.stringify({ ...r, 'event.id': String(i) })).join('\n') + '\n');
    return input['collect']();
  }

  it('uses the stored result only in the tool and later requests of the same turn', async () => {
    store(result);
    const [first, tool, next, other] = await collect();
    const full = { ...summary, content: 'old' };
    expect(first['gen_ai.input.messages']).toEqual(response(''));
    expect(tool['gen_ai.tool.call.result']).toEqual(full);
    expect(next['gen_ai.input.messages']).toEqual(response(full));
    expect(next['gen_ai.input.messages_delta']).toEqual(response(full));
    expect(other['gen_ai.input.messages']).toEqual(response(''));
  });

  it('retains line annotations present only in the model response', async () => {
    const content = 'a\n     2|b';
    store({ ...result, result: content });
    const [, tool, next] = await collect();
    expect(tool['gen_ai.tool.call.result']).toEqual({ ...summary, content });
    expect(next['gen_ai.input.messages']).toEqual(response({ ...summary, content }));
  });

  it.each([
    [result, { ...result, result: 'bad' }],
    [result, { ...result, toolCallId: 'call-1\nfc_2' }],
    [{ ...result, result: 'too long' }],
    [{ ...result, toolCallId: 'call-1\nfc_2' }],
    [{ ...result, toolName: 'Shell' }],
    [result, { ...result, toolName: 'Shell' }],
  ])('keeps the summary for ambiguous or mismatched evidence %#', async (...results) => {
    store(...results);
    const [, tool, next] = await collect();
    expect(tool['gen_ai.tool.call.result']).toEqual(summary);
    expect(next['gen_ai.input.messages']).toEqual(response(''));
  });

  it('ignores a foreign file and a missing store', async () => {
    expect((await collect())[1]['gen_ai.tool.call.result']).toEqual(summary);
    store(result);
    summary.file_path += '.other';
    expect((await collect())[1]['gen_ai.tool.call.result']).toEqual(summary);
  });

  it('skips oversized reads', async () => {
    summary.content_length = 65537;
    store({ ...result, result: 'x'.repeat(summary.content_length) });
    expect((await collect())[1]['gen_ai.tool.call.result']).toEqual(summary);
  });

  it('does not enrich IDE events or disabled captures', async () => {
    store(result);
    expect((await collect(true, 'cursor'))[1]['gen_ai.tool.call.result']).toEqual(summary);
    expect((await collect(false))[1]['gen_ai.tool.call.result']).toEqual(summary);
  });
});
