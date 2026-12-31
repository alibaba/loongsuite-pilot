// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addSessionContext } from '../../../src/inputs/cursor-hook/published-tools.js';
import { applyAgentContentPolicy } from '../../../src/normalization/agent-content-policy.js';
import { CURSOR_SESSION_TOOLS, type AgentActivityEntry } from '../../../src/types/index.js';
import { loadDatabaseSync } from '../../../src/utils/node-sqlite.js';

const Database = loadDatabaseSync();
const session = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const cwd = '/workspace';
const block = `<dynamic_tool_namespaces>
<namespace name="left" tools="lookup" source="mcp" />
<namespace name="right" tools="lookup" namespaceUseInstructions="private" source="mcp" />
<namespace name="offline" source="mcp" />
<namespace name="cursor" tools="WebSearch" source="cursor" />
</dynamic_tool_namespaces>`;
const catalog = (text = block) => ({
  role: 'user', content: 'secret' + text + 'secret', providerOptions: { cursor: {
    userInfoCursorCatalogSpan: { start: 6, end: 6 + text.length },
    userInfoPublishedCursorTools: [{ name: 'WebSearch', namespace: 'cursor' }],
  } },
});
const request = (agent = 'cursor-cli', id = 'turn') => ({
  'event.name': 'llm.request', 'gen_ai.agent.type': agent, 'gen_ai.session.id': session,
  'gen_ai.turn.id': id, 'workspace.path': cwd, 'gen_ai.input.messages': [{ role: 'user', parts: [] }],
}) as AgentActivityEntry;
const call = { type: 'tool-call', toolCallId: 'call\nextra', toolName: 'Read' };

describe.skipIf(!Database)('Cursor session tool namespaces', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-catalog-')); });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  async function seed(messages: unknown[], desktop = false) {
    const dir = path.join(root, desktop ? '' : createHash('md5').update(cwd).digest('hex'), session);
    await fs.mkdir(dir, { recursive: true });
    const db = new Database!(path.join(dir, desktop ? 'session.sqlite' : 'store.db'));
    try {
      if (desktop) {
        db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value BLOB)');
        db.prepare('INSERT INTO ItemTable VALUES (?,?)').run('agentHost:sessionManifest', JSON.stringify({ sessionId: session }));
      } else db.exec('CREATE TABLE blobs(id TEXT PRIMARY KEY, data BLOB)');
      const insert = db.prepare('INSERT INTO ' + (desktop ? 'cursorDiskKV' : 'blobs') + ' VALUES (?,?)');
      messages.forEach((m, i) => insert.run('agentKv:blob:' + i, Buffer.from(JSON.stringify(m))));
    } finally {
      db.close();
    }
  }

  it.each(['cursor', 'cursor-cli'])('preserves qualified names once per %s turn', async agent => {
    const entries = Array.from({ length: 5 }, (_, i) => request(agent, 'turn' + i));
    await seed([catalog(), ...entries.map(e => ({ role: 'user', providerOptions: { cursor: {
      requestId: e['gen_ai.turn.id'],
    } } }))], agent === 'cursor');
    const next = structuredClone(entries[4]);
    await addSessionContext([...entries, next], { [agent]: { root, tools: true } });
    for (const entry of entries) {
      expect(entry['gen_ai.tool.definitions']).toEqual(['WebSearch', 'left.lookup', 'right.lookup']
        .map(name => ({ name, type: 'function' })));
      expect(entry[CURSOR_SESSION_TOOLS]).toBe(true);
      expect(JSON.stringify(entry)).not.toContain('agent.cursor.tool_definitions_');
      const filtered = applyAgentContentPolicy(entry, { [agent]: { captureMessageContent: true, captureToolDefinitions: false } });
      expect(filtered['gen_ai.tool.definitions']).toBeUndefined();
    }
    expect(next['gen_ai.tool.definitions']).toBeUndefined();
  });

  it('matches transcript turns by an unambiguous native call ID and name', async () => {
    await seed([catalog(), { role: 'assistant', content: [call, ...['a', 'b'].map(id =>
      ({ ...call, toolCallId: 'duplicate\n' + id }))] }]);
    for (const [id, name] of [['call', 'Read'], ['duplicate', 'Read'], ['call', 'Grep'], ['unknown', 'Read']]) {
      const entry = request('cursor-cli', 'call');
      await addSessionContext([entry, { ...entry, 'event.name': 'tool.call', 'gen_ai.tool.name': name,
        'gen_ai.tool.call.id': id }], { 'cursor-cli': { root, tools: true } });
      expect(!!entry['gen_ai.tool.definitions']).toBe(id === 'call' && name === 'Read');
    }
  });

  it.each([block.replace('WebSearch', 'Other'), block.replace('left', 'right'),
    block.replace('<namespace', '</dynamic_tool_namespaces>\n<namespace'), block.replace('left', 'changed')])
  ('ignores invalid or conflicting snapshots %#', async text => {
    await seed([catalog(), catalog(text), { role: 'user', providerOptions: { cursor: { requestId: 'turn' } } }]);
    const entry = request();
    await addSessionContext([entry], { 'cursor-cli': { root, tools: true } });
    expect(entry['gen_ai.tool.definitions']).toBeUndefined();
  });

  it('uses only a matching, client-marked system prompt independently of tool capture', async () => {
    const cursor = { systemPromptFingerprint: { content: 'v1' } };
    await seed([catalog(), { role: 'system', content: 'instructions', providerOptions: { cursor } },
      { role: 'user', providerOptions: { cursor: { requestId: 'turn' } } }]);
    const entry = request();
    const other = request('cursor-cli', 'another');
    await addSessionContext([entry, other], { 'cursor-cli': { root, system: true } });
    expect(entry['gen_ai.system_instructions']).toEqual([{ type: 'text', content: 'instructions' }]);
    expect(entry['gen_ai.tool.definitions']).toBeUndefined();
    expect(other['gen_ai.system_instructions']).toBeUndefined();
    const tools = request();
    await addSessionContext([tools], { 'cursor-cli': { root, tools: true } });
    expect(tools['gen_ai.system_instructions']).toBeUndefined();
    expect(tools['gen_ai.tool.definitions']).toHaveLength(3);
  });

  it('keeps the catalog when the system prompt changes within a session', async () => {
    const prompts = ['before', 'after'].map(content => ({
      role: 'system', content, providerOptions: { cursor: { systemPromptFingerprint: { content } } },
    }));
    await seed([...prompts, catalog(), { role: 'user', providerOptions: { cursor: { requestId: 'turn' } } }]);
    const entry = request();
    await addSessionContext([entry], { 'cursor-cli': { root, tools: true, system: true } });
    expect(entry['gen_ai.system_instructions']).toBeUndefined();
    expect(entry['gen_ai.tool.definitions']).toHaveLength(3);
  });

  it('leaves explicit, disabled and content-free requests alone', async () => {
    await seed([catalog(), { role: 'user', providerOptions: { cursor: { requestId: 'turn' } } }]);
    for (const entry of [{ ...request(), 'gen_ai.tool.definitions': [] }, { ...request(), 'gen_ai.input.messages': undefined },
      { ...request(), 'workspace.path': '/different' }]) {
      const before = structuredClone(entry);
      await addSessionContext([entry], { 'cursor-cli': { root, tools: true } });
      expect(entry).toEqual(before);
    }
    const entry = request();
    await addSessionContext([entry], {});
    expect(entry).toEqual(request());
  });
});
