// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enrichDesktopMessages } from '../../../src/inputs/cursor-hook/desktop-messages.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';

const Database = loadDatabaseSync();
const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const summary = { file_path: '/example', content_length: 4 };

function turn(n: number, ids = [String(n)]) {
  const parts = ids.map(id => ({ type: 'tool_call', name: 'Read', id, arguments: { file_path: summary.file_path } }));
  const response = { type: 'tool_call_response', id: String(n), response: JSON.stringify(summary) };
  const messages = [{ role: 'assistant', parts }];
  const base = { 'gen_ai.session.id': session, 'gen_ai.turn.id': String(n), 'gen_ai.agent.type': 'cursor' };
  return [
    { ...base, 'event.name': 'tool.result', 'gen_ai.tool.name': 'Read', 'gen_ai.tool.call.id': String(n),
      'gen_ai.tool.call.result': { ...summary } },
    { ...base, 'event.name': 'llm.response', 'gen_ai.output.messages': messages },
    { ...base, 'event.name': 'llm.request', 'gen_ai.input.messages': [
      ...structuredClone(messages), { role: 'tool', parts: [response] },
    ] },
  ] as AgentActivityEntry[];
}

describe.skipIf(!Database)('Cursor desktop content', () => {
  let root: string;
  let file: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-'));
    await fs.mkdir(path.join(root, session));
    file = path.join(root, session, 'session.sqlite');
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  function seed(groups: string[][], sessionId = session) {
    const db = new Database!(file);
    try {
      db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value BLOB)');
      db.prepare('INSERT INTO ItemTable VALUES (?,?)').run('agentHost:sessionManifest', JSON.stringify({ sessionId }));
      const insert = db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)');
      let i = 0;
      function add(role: string, content: unknown[]) {
        insert.run('agentKv:blob:' + i++, Buffer.from(JSON.stringify({ role, content })));
      }
      for (const ids of groups) {
        const calls = ids.map(id => ({ toolName: 'Read', toolCallId: id + '\nextra', args: { path: summary.file_path } }));
        add('assistant', [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'Checking' },
          ...calls.map(c => ({ ...c, type: 'tool-call' }))]);
        add('tool', calls.map(c => ({ ...c, type: 'tool-result', result: '1|body' })));
      }
    } finally {
      db.close();
    }
  }

  it('restores all five turns, including subsequent model context, without copying reasoning', async () => {
    const turns = [1, 2, 3, 4, 5];
    seed(turns.map(n => [String(n)]));
    const entries = turns.flatMap(n => turn(n));
    await enrichDesktopMessages(entries, root);
    expect(JSON.stringify(entries)).not.toContain('hidden');
    for (const [i, entry] of entries.entries()) {
      const json = JSON.stringify(entry);
      if (i % 3 !== 0) expect(json).toContain('Checking');
      if (i % 3 !== 1) expect(json).toContain('1|body');
    }
  });

  it('requires a complete, unique batch and an unambiguous native ID', async () => {
    seed([['1', '2'], ['3'], ['3']]);
    const entries = [...turn(1, ['1', '1']), ...turn(2), ...turn(3)];
    await enrichDesktopMessages(entries, root);
    expect(JSON.stringify(entries)).not.toContain('Checking');
    expect(entries[6]['gen_ai.tool.call.result']).toEqual(summary);
  });

  it('leaves cancelled reads and mismatched lengths alone', async () => {
    seed([['1'], ['2']]);
    const entries = [...turn(1), ...turn(2)];
    entries[0]['tool.result.status'] = 'cancelled';
    entries[3]['gen_ai.tool.call.result'] = { ...summary, content_length: 9 };
    await enrichDesktopMessages(entries, root);
    expect(JSON.stringify(entries)).not.toContain('1|body');
  });

  it('skips CLI calls and does not replace existing output text', async () => {
    seed([['1']]);
    const entries = turn(1);
    for (const entry of entries) entry['gen_ai.agent.type'] = 'cursor-cli';
    const original = structuredClone(entries);
    await enrichDesktopMessages(entries, root);
    expect(entries).toEqual(original);
    const visible = turn(1);
    await enrichDesktopMessages(visible, root);
    const enriched = structuredClone(visible);
    await enrichDesktopMessages(visible, root);
    expect(visible).toEqual(enriched);
  });

  it('rejects mismatched paths and oversized sessions', async () => {
    seed([['1']]);
    const entries = turn(1);
    entries[0]['gen_ai.tool.call.result'] = { ...summary, file_path: '/different' };
    await enrichDesktopMessages(entries, root);
    expect(JSON.stringify(entries)).not.toContain('1|body');
    const db = new Database!(file);
    try {
      db.exec("INSERT INTO cursorDiskKV VALUES ('other', zeroblob(4194304))");
    } finally {
      db.close();
    }
    const large = turn(1);
    await enrichDesktopMessages(large, root);
    expect(large).toEqual(turn(1));
  });

  it('ignores missing stores and foreign manifests', async () => {
    const entries = turn(1);
    await enrichDesktopMessages(entries, root);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    seed([['1']], 'different');
    await enrichDesktopMessages(entries, root);
    expect(entries).toEqual(turn(1));
  });
});
