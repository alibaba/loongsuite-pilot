// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCursorRecordsFromTranscript } from '../../../assets/hooks/cursor/transcript-assembler.mjs';
import { recoverCliDiscovery } from '../../../src/inputs/cursor-hook/cli-discovery.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';

const Database = loadDatabaseSync();
const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const cwd = path.resolve('/workspace');
const step = 'turn:s2';
const args = { namespace: 'cursor' };
const readArgs = { path: path.join(cwd, 'example.txt') };
const discovery = { type: 'tool-call', toolCallId: 'lookup\nextra', toolName: 'GetDynamicTools', args };
const read = { type: 'tool-call', toolCallId: 'read\nextra', toolName: 'Read', args: readArgs };
const result = { mode: 'namespace', namespace: 'cursor', tools: [
  { tool: 'WebSearch', description: 'Search the web', inputSchema: { type: 'object' } },
] };
const answer = { ...discovery, type: 'tool-result', result: JSON.stringify(result) };
const parse = (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value;

function turn() {
  const base = { 'gen_ai.agent.type': 'cursor-cli', 'gen_ai.session.id': session, 'gen_ai.turn.id': 'turn',
    'gen_ai.step.id': step, 'workspace.path': cwd, 'user.id': 'user', time_unix_nano: '1000000000' };
  const parts = [
    { type: 'tool_call', id: step + ':t1', name: 'GetDynamicTools', arguments: args },
    { type: 'tool_call', id: 'read', name: 'Read', arguments: readArgs },
  ];
  const assistant = { role: 'assistant', parts };
  const delta = [assistant, { role: 'tool', parts: [{ type: 'tool_call_response', id: 'read', response: 'text' }] }];
  return [
    ...parts.map(p => ({ ...base, 'event.name': 'tool.call', 'event.id': p.id,
      'gen_ai.tool.name': p.name, 'gen_ai.tool.call.id': p.id, 'gen_ai.tool.call.arguments': p.arguments })),
    { ...base, 'event.name': 'tool.result', 'event.id': 'done', 'gen_ai.tool.name': 'Read',
      'gen_ai.tool.call.id': 'read', 'gen_ai.tool.call.result': 'text' },
    { ...base, 'event.name': 'llm.response', 'event.id': 'response', 'gen_ai.output.messages': [assistant] },
    { ...base, 'event.name': 'llm.request', 'event.id': 'next', 'gen_ai.step.id': 'turn:s3',
      'gen_ai.input.messages': structuredClone([{ role: 'user', parts: [] }, ...delta]),
      'gen_ai.input.messages_delta': structuredClone(delta) },
  ] as AgentActivityEntry[];
}

describe.skipIf(!Database)('Cursor CLI discovery', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-discovery-')); });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  async function seed(calls = [discovery, read], results = [answer]) {
    const dir = path.join(root, createHash('md5').update(cwd).digest('hex'), session);
    await fs.mkdir(dir, { recursive: true });
    const db = new Database!(path.join(dir, 'store.db'));
    try {
      db.exec('CREATE TABLE blobs(id TEXT PRIMARY KEY, data BLOB)');
      const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)');
      insert.run('result', Buffer.from(JSON.stringify({ role: 'tool', content: results })));
      insert.run('calls', Buffer.from(JSON.stringify({ role: 'assistant', content: calls })));
    } finally { db.close(); }
  }

  it('keeps the Read callback when an earlier discovery has no hooks', async () => {
    await seed();
    const file = path.join(root, 'transcript.jsonl');
    const calls = [discovery, read].map(p => ({ type: 'tool_use', name: p.toolName, input: p.args }));
    await fs.writeFile(file, [
      { role: 'user', message: { content: [{ type: 'text', text: 'inspect' }] } },
      { role: 'assistant', message: { content: calls } },
      { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
      { type: 'turn_ended', status: 'success' },
    ].map(row => JSON.stringify(row)).join('\n'));
    const base = { conversation_id: session, generation_id: 'turn', cwd };
    const hook = { ...base, tool_name: 'Read', tool_use_id: 'read' };
    const rows = buildCursorRecordsFromTranscript(file, [
      { ...base, hook_event: 'beforeSubmitPrompt' },
      { ...hook, hook_event: 'preToolUse', tool_input: JSON.stringify(readArgs) },
      { ...hook, hook_event: 'postToolUse', tool_output: 'text' },
    ], { variant: 'cursor-cli' }) as AgentActivityEntry[];
    const history = structuredClone(rows.filter(row => row['event.name'] !== 'tool.call'));
    await recoverCliDiscovery(rows, root);
    expect(rows.filter(row => row['event.name'] === 'tool.call')).toMatchObject([
      { 'gen_ai.tool.call.id': 'lookup', 'gen_ai.tool.name': 'GetDynamicTools' },
      { 'gen_ai.tool.call.id': 'read', 'gen_ai.tool.name': 'Read', 'gen_ai.tool.call.arguments': readArgs },
    ]);
    const next = (batch: AgentActivityEntry[]) => batch.findLast(row => row['event.name'] === 'llm.request')!;
    expect(next(rows)['gen_ai.input.messages']).toMatchObject([
      {}, { parts: [{ id: 'lookup' }, { id: 'read' }] },
      { parts: [{ id: 'lookup', response: result }] }, { parts: [{ id: 'read' }] },
    ]);
    const unmatched = history.map(r => r['event.name'] === 'tool.result' ? { ...r, 'gen_ai.tool.call.id': 'other' } : r);
    const original = structuredClone(unmatched);
    await recoverCliDiscovery(unmatched, root);
    expect(unmatched).toEqual(original);

    await recoverCliDiscovery(history, root);
    expect(next(history)).toEqual(next(rows));
    expect(history.filter(r => r['event.name'] === 'tool.result')).toHaveLength(1);
  });

  it('ignores a failed discovery from another step', async () => {
    await seed(undefined, [answer, { ...answer, toolCallId: 'old', result: '' }]);
    const rows = turn();
    await recoverCliDiscovery(rows, root);
    expect(rows[0]['gen_ai.tool.call.id']).toBe('lookup');
  });

  it('preserves sibling order and drops unrelated result metadata', async () => {
    const payload = { ...result, extra: 'private', tools: [{ ...result.tools[0], env: 'private' }] };
    await seed(undefined, [{ ...answer, result: JSON.stringify(payload) }]);
    const rows = turn();
    for (const row of rows) {
      for (const key of ['gen_ai.output.messages', 'gen_ai.input.messages', 'gen_ai.input.messages_delta']) {
        const messages = row[key] as { role: string; parts: unknown[] }[] | undefined;
        messages?.find(m => m.role === 'assistant')?.parts.reverse();
      }
    }
    await recoverCliDiscovery(rows, root);
    const delta = rows.at(-1)!['gen_ai.input.messages_delta'];
    expect(delta).toMatchObject([{}, { parts: [{ id: 'read' }] }, { parts: [{ id: 'lookup' }] }]);
    expect(JSON.stringify(rows)).not.toContain('private');
  });

  it('rejects reordered inputs, mismatched steps and unrelated peers', async () => {
    await seed();
    for (const mutation of ['order', 'step', 'peer']) {
      const rows = turn();
      if (mutation === 'order') rows.reverse();
      if (mutation === 'step') rows[3]['gen_ai.step.id'] = 'other';
      if (mutation === 'peer') rows[1]['gen_ai.tool.call.id'] = 'other';
      const before = structuredClone(rows);
      await recoverCliDiscovery(rows, root);
      expect(rows).toEqual(before);
    }
  });

  it('links the original call, result and both copies of the next input', async () => {
    await seed();
    const rows = turn();
    await recoverCliDiscovery(rows, root);
    const [call] = rows;
    const response = rows.find(r => r['event.name'] === 'llm.response')!;
    const next = rows.find(r => r['event.name'] === 'llm.request')!;
    expect(call['gen_ai.tool.call.id']).toBe('lookup');
    expect(response['gen_ai.output.messages']).toMatchObject([{ parts: [{ id: 'lookup' }, { id: 'read' }] }]);
    const found = rows.filter(r => r['event.name'] === 'tool.result' && r['gen_ai.tool.name'] === 'GetDynamicTools');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ 'gen_ai.tool.call.id': 'lookup', 'gen_ai.step.id': step });
    expect(parse(found[0]['gen_ai.tool.call.result'])).toEqual(result);
    expect(found[0]).not.toHaveProperty(['agent.cursor.result_source']);
    for (const field of ['gen_ai.input.messages', 'gen_ai.input.messages_delta']) {
      const messages = next[field] as { role: string; parts: { id: string; response: unknown }[] }[];
      expect(messages.find(m => m.role === 'assistant')?.parts.map(p => p.id)).toEqual(['lookup', 'read']);
      const replies = messages.filter(m => m.role === 'tool').flatMap(m => m.parts);
      expect(replies).toHaveLength(2);
      expect(parse(replies.find(p => p.id === 'lookup')?.response)).toEqual(result);
      expect(replies.find(p => p.id === 'read')?.response).toBe('text');
    }
  });

  it.each([
    { calls: [discovery, { ...read, toolCallId: 'foreign' }] },
    { calls: [discovery, read, { ...discovery, toolCallId: 'other' }] },
    { results: [{ ...answer, toolCallId: 'lookup\nother' }] },
    { results: [answer, answer] },
    { results: [{ ...answer, result: JSON.stringify({ ...result, namespace: 'other' }) }] },
  ])('leaves ambiguous or unmatched calls unchanged %#', async ({ calls, results }) => {
    await seed(calls, results);
    const rows = turn();
    await recoverCliDiscovery(rows, root);
    expect(rows).toEqual(turn());
  });

  it('preserves an existing hook result', async () => {
    await seed();
    const rows = turn();
    rows.splice(2, 0, { ...rows[0], 'event.id': 'existing', 'event.name': 'tool.result', 'gen_ai.tool.call.result': 'hook' });
    const before = structuredClone(rows);
    await recoverCliDiscovery(rows, root);
    expect(rows).toEqual(before);
  });
});
