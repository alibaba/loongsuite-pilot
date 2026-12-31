// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentActivityEntry } from '../../types/index.js';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const NAME = /^[\w.-]{1,128}$/;
const OPEN = '<dynamic_tool_namespaces>\n';
const CLOSE = '</dynamic_tool_namespaces>';

// Only accept complete, client-indexed blocks. Never collect the surrounding
// workspace instructions or interpret examples in ordinary user messages.
function namesFromContext(text: string, start: number, end: number, published: unknown) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length
    || end <= start || end - start > 256 * 1024 || !Array.isArray(published)) return;
  const block = text.slice(start, end);
  if (!block.startsWith(OPEN) || !block.endsWith(CLOSE)) return;
  const line = /<namespace name="([\w.-]{1,128})"(?: tools="([\w., -]+)")?(?: namespaceUseInstructions="[^"]*")? source="(mcp|cursor)" \/>\n/y;
  const builtins = new Set<string>();
  const names = new Set<string>();
  line.lastIndex = OPEN.length;
  while (line.lastIndex < block.length - CLOSE.length) {
    const match = line.exec(block);
    if (!match) return;
    const [, namespace, tools, source] = match;
    if ((source === 'cursor') !== (namespace === 'cursor')) return;
    if (!tools) continue;
    for (const name of tools.split(', ')) {
      if (!NAME.test(name)) return;
      const key = source === 'cursor' ? name : namespace + '.' + name;
      if (names.has(key) || names.size >= 1024) return;
      if (source === 'cursor') builtins.add(name);
      names.add(key);
    }
  }
  if (published.length !== builtins.size || !published.every(t => t?.namespace === 'cursor' && builtins.delete(t.name))) return;
  if (names.size) return [...names].sort();
}

async function readCatalog(root: string, session: string, cwd: string, cli: boolean) {
  const Database = loadDatabaseSync();
  if (!Database) return;
  const base = await fs.realpath(root);
  const file = cli ? path.join(base, createHash('md5').update(cwd).digest('hex'), session, 'store.db')
    : path.join(base, session, 'session.sqlite');
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) return;
  const db = new Database(file, { readOnly: true });
  const requests = new Set<string>();
  const calls = new Map<string, string | null>();
  let catalog: string[] | undefined;
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const table = cli ? 'blobs' : 'cursorDiskKV';
    const [size] = db.prepare(`SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
      WHERE EXISTS (SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table' AND rootpage > 0)`).all(table) as { bytes: number }[];
    if (!size || size.bytes > 4 * 1024 * 1024) return;
    if (!cli && !db.prepare(`SELECT 1 FROM ItemTable WHERE key = 'agentHost:sessionManifest'
      AND json_extract(CAST(value AS TEXT), '$.sessionId') = ? LIMIT 1`).all(session).length) return;
    const data = cli ? 'data' : 'value';
    const rows = db.prepare(`SELECT CAST(${data} AS TEXT) AS message FROM ${table}
      WHERE ${cli ? '' : "key GLOB 'agentKv:blob:*' AND "}json_valid(CAST(${data} AS TEXT))
      AND (instr(${data}, '"userInfoCursorCatalogSpan"') OR instr(${data}, '"requestId"')
        OR instr(${data}, '"tool-call"')) LIMIT 257`).all() as { message: string }[];
    if (rows.length > 256) return;
    for (const { message } of rows) {
      const row = JSON.parse(message);
      if (row?.role === 'assistant' && Array.isArray(row.content)) {
        for (const part of row.content) {
          if (part?.type !== 'tool-call' || typeof part.toolCallId !== 'string') continue;
          const id = part.toolCallId.split('\n', 1)[0];
          calls.set(id, calls.has(id) ? null : part.toolName);
        }
      }
      if (row?.role !== 'user') continue;
      const meta = row.providerOptions?.cursor;
      if (typeof meta?.requestId === 'string') requests.add(meta.requestId);
      const span = meta?.userInfoCursorCatalogSpan;
      if (!span || typeof row.content !== 'string') continue;
      const names = namesFromContext(row.content, span.start, span.end, meta.userInfoPublishedCursorTools);
      if (!names || (catalog && JSON.stringify(names) !== JSON.stringify(catalog))) return;
      catalog = names;
    }
  } finally {
    db.close();
  }
  if (!catalog) return;
  const definitions = catalog.map(name => ({ type: 'function', name }));
  return { requests, calls, definitions, bytes: Buffer.byteLength(JSON.stringify(definitions)) };
}

export async function addPublishedTools(entries: AgentActivityEntry[], roots: Record<string, string | undefined>) {
  const turns = new Map<string, AgentActivityEntry[]>();
  for (const row of entries) {
    const agent = row['gen_ai.agent.type'];
    const session = row['gen_ai.session.id'];
    const id = row['gen_ai.turn.id'];
    if ((agent !== 'cursor' && agent !== 'cursor-cli') || !roots[agent] || !id || !UUID.test(session)) continue;
    const key = JSON.stringify([agent, session, id]);
    if (!turns.has(key)) turns.set(key, []);
    turns.get(key)!.push(row);
  }
  const stores = new Map<string, Awaited<ReturnType<typeof readCatalog>>>();
  let remaining = 1024 * 1024;
  for (const turn of [...turns.values()].reverse()) {
    const request = turn.find(row => row['event.name'] === 'llm.request');
    if (!request || turn.some(r => r['gen_ai.tool.definitions'] != null || r['gen_ai.agent.scope'] === 'subagent')) continue;
    const messages = request['gen_ai.input.messages'] ?? request['gen_ai.input.messages_delta'];
    if (!Array.isArray(messages) || !messages.length) continue;
    const agent = request['gen_ai.agent.type'];
    const root = roots[agent]!;
    const cwd = request['workspace.path'] ?? request['agent.' + agent + '.cwd'];
    if (!path.isAbsolute(root) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue;
    if (turn.some(r => r['user.id'] !== request['user.id'] ||
      (r['workspace.path'] ?? r['agent.' + agent + '.cwd'] ?? cwd) !== cwd)) continue;
    const session = request['gen_ai.session.id'];
    const key = JSON.stringify([agent, session, cwd]);
    if (!stores.has(key)) {
      if (stores.size >= 4) continue;
      stores.set(key, await readCatalog(root, session, cwd, agent === 'cursor-cli').catch(() => undefined));
    }
    const evidence = stores.get(key);
    if (!evidence || (!evidence.requests.has(request['gen_ai.turn.id']!) && !turn.some(row =>
      row['event.name'] === 'tool.call' && row['gen_ai.tool.call.id'] && row['gen_ai.tool.name']
      && evidence.calls.get(row['gen_ai.tool.call.id']) === row['gen_ai.tool.name']))) continue;
    remaining -= evidence.bytes;
    if (remaining < 0) return;
    request['gen_ai.tool.definitions'] = evidence.definitions;
    request['agent.cursor.tool_definitions_source'] = 'session_namespaces';
    request['agent.cursor.tool_definitions_complete'] = false;
  }
}
