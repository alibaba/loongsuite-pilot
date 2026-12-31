// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';

type Part = Record<string, JsonValue>;
const object = (v: JsonValue): v is Part => !!v && typeof v === 'object' && !Array.isArray(v);
const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

interface Call {
  id: string;
  name: string;
  args: Part;
  group: string[];
  text: string;
}

interface Store {
  calls: Map<string, Call | null>;
  results: Map<string, string | null>;
}

// A hook ID drops the newline suffix. Never join two native calls by that
// prefix alone, or infer a batch from the order in which tools finished.
async function loadCalls(root: string, session: string): Promise<Store | undefined> {
  const Database = loadDatabaseSync();
  if (!Database) return;
  const file = path.join(await fs.realpath(root), session, 'session.sqlite');
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) return;
  const db = new Database(file, { readOnly: true });
  const calls = new Map<string, Call | null>();
  const results = new Map<string, string | null>();
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const [size] = db.prepare(`SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
      WHERE EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'cursorDiskKV' AND type = 'table' AND rootpage > 0)`).all() as { bytes: number }[];
    if (!size || size.bytes > 4 * 1024 * 1024) return;
    const manifest = db.prepare(`SELECT 1 FROM ItemTable WHERE key = 'agentHost:sessionManifest'
      AND json_extract(CAST(value AS TEXT), '$.sessionId') = ? LIMIT 1`).all(session);
    if (!manifest.length) return;
    const rows = db.prepare(`SELECT CAST(value AS TEXT) AS message FROM cursorDiskKV
      WHERE key GLOB 'agentKv:blob:*' AND instr(value, '"toolCallId"') AND json_valid(CAST(value AS TEXT))
      LIMIT 257`).all() as { message: string }[];
    if (rows.length > 256) return;
    for (const { message } of rows) {
      const { role, content } = JSON.parse(message);
      if (!Array.isArray(content)) continue;
      const group: string[] = [];
      const text = content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
      for (const part of content) {
        const id = part?.toolCallId;
        if (typeof id !== 'string') continue;
        if (role === 'tool' && part.type === 'tool-result' && part.toolName === 'Read') {
          results.set(id, !results.has(id) && typeof part.result === 'string' ? part.result : null);
        }
        if (role !== 'assistant' || part.type !== 'tool-call') continue;
        const key = id.split('\n', 1)[0];
        group.push(key);
        calls.set(key, calls.has(key) ? null : { id, name: part.toolName, args: part.args, group, text });
      }
    }
  } finally {
    db.close();
  }
  return { calls, results };
}

function matches(part: Part, call: Call): boolean {
  const args = part.arguments;
  if (!object(args) || !object(call.args)) return false;
  if (call.name === 'Glob' && part.name === 'Grep' && args.pattern === '') {
    return !!args.file_path && args.file_path === call.args.target_directory;
  }
  return part.name === call.name && !!args.file_path && args.file_path === call.args.path
    && (call.name === 'Read' || (call.name === 'Grep' && args.pattern === call.args.pattern));
}

function enrich(entries: AgentActivityEntry[], store: Store, budget: number) {
  const apply: (() => void)[] = [];
  const reads = new Map<string, { summary: string; response: string }>();
  for (const entry of entries) {
    const id = entry['gen_ai.tool.call.id'];
    const summary = entry['gen_ai.tool.call.result'];
    if (entry['event.name'] === 'tool.result' && entry['gen_ai.tool.name'] === 'Read' && id
      && (!entry['tool.result.status'] || entry['tool.result.status'] === 'success')
      && summary && object(summary) && !('content' in summary) && !entry['error.type'] && !entry['error.message']) {
      const call = store.calls.get(id);
      if (call?.name !== 'Read' || !summary.file_path || call.args?.path !== summary.file_path) continue;
      const content = store.results.get(call.id);
      if (!content || Buffer.byteLength(content) > 65536) continue;
      const length = summary.content_length;
      if (content.length !== length && Buffer.byteLength(content) !== length
        && content.replace(/^ {0,5}\d{1,6}\|/gm, '').length !== length) continue;
      const result = { ...summary, content };
      const response = JSON.stringify(result);
      budget -= Buffer.byteLength(response);
      if (budget < 0) return 0;
      reads.set(id, { summary: JSON.stringify(summary), response });
      apply.push(() => { entry['gen_ai.tool.call.result'] = result; });
    }
    for (const messages of [entry['gen_ai.input.messages'], entry['gen_ai.input.messages_delta'], entry['gen_ai.output.messages']]) {
      if (!Array.isArray(messages)) continue;
      for (const message of messages) {
        if (!object(message) || !Array.isArray(message.parts)) continue;
        const parts = message.parts.filter(object);
        if (message.role === 'tool') {
          for (const part of parts) {
            if (part.type !== 'tool_call_response' || typeof part.id !== 'string') continue;
            const read = reads.get(part.id);
            if (!read || part.response !== read.summary) continue;
            budget -= Buffer.byteLength(read.response);
            if (budget < 0) return 0;
            apply.push(() => { part.response = read.response; });
          }
        }
        if (message.role !== 'assistant' || parts.some(p => p.type === 'text')) continue;
        const tools = parts.filter(p => p.type === 'tool_call');
        const first = tools[0];
        if (typeof first?.id !== 'string' || new Set(tools.map(t => t.id)).size !== tools.length) continue;
        const call = store.calls.get(first.id);
        if (!call?.text || call.group.length !== tools.length || !tools.every(p => {
          const native = typeof p.id === 'string' && store.calls.get(p.id);
          return native && native.group === call.group && matches(p, native);
        })) continue;
        const bytes = Buffer.byteLength(call.text);
        if (bytes > 16384) continue;
        budget -= bytes;
        if (budget < 0) return 0;
        const target = message.parts;
        apply.push(() => target.splice(target.indexOf(first), 0, { type: 'text', content: call.text }));
      }
    }
  }
  // Keep the tool and all copies in model context consistent.
  for (const update of apply) update();
  return budget;
}

export async function enrichDesktopMessages(entries: AgentActivityEntry[], root: string): Promise<void> {
  if (!path.isAbsolute(root)) return;
  const sessions = new Map<string, Map<string, AgentActivityEntry[]>>();
  for (const entry of entries) {
    const session = entry['gen_ai.session.id'];
    if (entry['gen_ai.agent.type'] !== 'cursor' || !SESSION.test(session) || !entry['gen_ai.turn.id']
      || entry['gen_ai.agent.scope'] === 'subagent') continue;
    if (!sessions.has(session)) sessions.set(session, new Map());
    const turns = sessions.get(session)!;
    const key = JSON.stringify([entry['gen_ai.turn.id'], entry['agent.cursor.cwd']]);
    if (!turns.has(key)) turns.set(key, []);
    turns.get(key)!.push(entry);
  }
  let budget = 1024 * 1024;
  for (const [session, turns] of [...sessions].slice(-4).reverse()) {
    const batches = [...turns.values()].reverse().filter(rows =>
      rows.some(row => row['event.name'] === 'llm.response' && Array.isArray(row['gen_ai.output.messages'])));
    if (!batches.length) continue;
    const store = await loadCalls(root, session).catch(() => undefined);
    if (!store) continue;
    for (const rows of batches) {
      budget = enrich(rows, store, budget);
      if (!budget) return;
    }
  }
}
