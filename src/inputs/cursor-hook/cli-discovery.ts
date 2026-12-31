// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';

const NAME = 'GetDynamicTools';
const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Part = Record<string, JsonValue>;
const object = (v: JsonValue | undefined): v is Part => !!v && typeof v === 'object' && !Array.isArray(v);
const parts = (v: JsonValue) => object(v) && Array.isArray(v.parts) ? v.parts.filter(object) : [];
const localId = (id: string) => id.split('\n', 1)[0];

// The transcript has no IDs. Require a unique sibling from the very same
// assistant message, then join the discovery result by its full native ID.
async function lookup(root: string, session: string, cwd: string, siblings: Map<string, string>) {
  const Database = loadDatabaseSync();
  if (!Database) return;
  const dir = createHash('md5').update(cwd).digest('hex');
  const file = path.join(await fs.realpath(root), dir, session, 'store.db');
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) return;
  const db = new Database(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const [size] = db.prepare(`SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
      WHERE EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'blobs' AND type = 'table' AND rootpage > 0)`).all() as { bytes: number }[];
    if (!size || size.bytes > 4 * 1024 * 1024) return;
    const rows = db.prepare(`SELECT CAST(data AS TEXT) AS message FROM blobs
      WHERE instr(data, '"toolCallId"') AND json_valid(CAST(data AS TEXT)) LIMIT 257`).all() as { message: string }[];
    if (rows.length > 256) return;
    const ids = new Set<string>();
    const results = new Map<string, string | null>();
    let fullId: string | undefined;
    for (const { message } of rows) {
      const { role, content } = JSON.parse(message);
      if (!Array.isArray(content)) continue;
      const group = new Map<string, string>();
      let candidate: string | null | undefined;
      for (const p of content) {
        if (typeof p?.toolCallId !== 'string') continue;
        const id = localId(p.toolCallId);
        if (role === 'assistant' && p.type === 'tool-call') {
          if (!id || ids.has(id)) return;
          ids.add(id);
          if (p.toolName !== NAME) group.set(id, p.toolName);
          else candidate = candidate === undefined && p.args?.namespace === 'cursor' ? p.toolCallId : null;
        } else if (role === 'tool' && p.type === 'tool-result' && p.toolName === NAME) {
          const valid = !results.has(p.toolCallId) && !p.isError && typeof p.result === 'string';
          results.set(p.toolCallId, valid ? p.result : null);
        }
      }
      if (candidate && group.size === siblings.size && [...siblings].every(([id, name]) => group.get(id) === name)) {
        fullId = candidate;
      }
    }
    const text = fullId && results.get(fullId);
    if (!fullId || !text || Buffer.byteLength(text) > 65536) return;
    const id = localId(fullId);
    if (!/^[\w.:-]{1,256}$/.test(id)) return;
    const { mode, namespace, namespaceDescription, tools } = JSON.parse(text);
    if (mode !== 'namespace' || namespace !== 'cursor' || !Array.isArray(tools) || !tools.length) return;
    const definitions = [];
    for (const { tool, description, inputSchema } of tools) {
      if (typeof tool !== 'string' || !/^[\w.-]{1,128}$/.test(tool) || typeof description !== 'string' || !object(inputSchema)) return;
      definitions.push({ tool, description, inputSchema });
    }
    const result: Part = { mode, namespace, tools: definitions };
    if (typeof namespaceDescription === 'string') result.namespaceDescription = namespaceDescription;
    return { id, result };
  } finally {
    db.close();
  }
}

async function recover(turn: AgentActivityEntry[], root: string, output: AgentActivityEntry, placeholder: string) {
  const session = output['gen_ai.session.id'];
  const cwd = output['workspace.path'] ?? output['agent.cursor-cli.cwd'];
  const step = output['gen_ai.step.id'];
  if (!SESSION.test(session) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return;

  // Restored history retains results and LLM messages, but omits tool.call rows.
  const calls = turn.filter(r => r['gen_ai.step.id'] === step && r['event.name'] === 'tool.call');
  const call = calls.find(r => r['gen_ai.tool.call.id'] === placeholder);
  const peerEvent = call ? 'tool.call' : 'tool.result';
  if (calls.length) {
    const args = call?.['gen_ai.tool.call.arguments'];
    if (call?.['gen_ai.tool.name'] !== NAME || !object(args) || args.namespace !== 'cursor') return;
  }
  const siblings = new Map<string, string>();
  const updates: { part: Part; messages?: JsonValue[]; index: number }[] = [];
  for (const row of turn) {
    if (row['user.id'] !== output['user.id'] || (row['workspace.path'] ?? row['agent.cursor-cli.cwd']) !== cwd || row['gen_ai.agent.scope'] === 'subagent') return;
    const id = row['gen_ai.tool.call.id'];
    const name = row['gen_ai.tool.name'];
    if (row !== call && id === placeholder) return;
    if (row['gen_ai.step.id'] === step && row !== call && row['event.name'] === peerEvent) {
      if (!id || !name || name === NAME || siblings.has(id)) return;
      siblings.set(id, name);
    }
  }
  if (!siblings.size) return;
  for (const row of turn) {
    for (const key of ['gen_ai.output.messages', 'gen_ai.input.messages', 'gen_ai.input.messages_delta']) {
      const messages = row[key];
      if (!Array.isArray(messages)) continue;
      let found = false;
      for (const [index, m] of messages.entries()) {
        for (const part of parts(m)) {
          if (part.id !== placeholder) continue;
          if (found || part.type !== 'tool_call' || part.name !== NAME || !object(part.arguments)
            || part.arguments.namespace !== 'cursor' || !object(m) || m.role !== 'assistant') return;
          const isOutput = key === 'gen_ai.output.messages';
          if (isOutput ? updates.length || row !== output
            : !updates.length || row['event.name'] !== 'llm.request' || row['gen_ai.step.id'] === step) return;
          const peers = parts(m).filter(p => p.type === 'tool_call');
          const pending = new Map(siblings);
          for (const peer of peers) {
            if (peer === part) continue;
            if (typeof peer.id !== 'string' || pending.get(peer.id) !== peer.name || !pending.delete(peer.id)) return;
          }
          if (pending.size) return;
          let after = index;
          for (const prior of peers.slice(0, peers.indexOf(part))) {
            if (parts(messages[after + 1]).some(p => p.type === 'tool_call_response' && p.id === prior.id)) after++;
          }
          found = true;
          updates.push({ part, messages: isOutput ? undefined : messages, index: after });
        }
      }
    }
  }
  if (updates.length < 2) return;
  const native = await lookup(root, session, cwd, siblings);
  if (!native || turn.some(r => r['gen_ai.tool.call.id'] === native.id)) return;
  const { id, result } = native;
  if (Buffer.byteLength(JSON.stringify(result)) * updates.length > 1024 * 1024) return;
  for (const { part, messages, index } of updates) {
    part.id = id;
    messages?.splice(index + 1, 0, { role: 'tool', parts: [{ type: 'tool_call_response', id, response: result }] });
  }
  if (!call) return;
  call['gen_ai.tool.call.id'] = id;
  const response: AgentActivityEntry = {
    ...call, 'event.id': call['event.id'] + ':result', 'event.name': 'tool.result',
    'gen_ai.tool.call.result': result, 'agent.cursor.result_source': 'session_store',
  };
  delete response['gen_ai.tool.call.arguments'];
  delete response['agent.cursor.hook_event_name'];
  return { call, response };
}

export async function recoverCliDiscovery(entries: AgentActivityEntry[], root: string) {
  let budget = 4;
  for (const output of entries) {
    if (output['gen_ai.agent.type'] !== 'cursor-cli' || output['event.name'] !== 'llm.response'
      || !output['gen_ai.turn.id'] || !output['gen_ai.step.id']) continue;
    const messages = output['gen_ai.output.messages'];
    if (!Array.isArray(messages) || messages.length !== 1) continue;
    const part = parts(messages[0]).find(p => p.type === 'tool_call' && p.name === NAME);
    if (!part || !object(part.arguments) || part.arguments.namespace !== 'cursor') continue;
    const prefix = output['gen_ai.step.id'] + ':t';
    if (typeof part.id !== 'string' || !part.id.startsWith(prefix) || !/^\d+$/.test(part.id.slice(prefix.length))) continue;
    if (budget-- === 0) break;
    const turn = entries.filter(r => r['gen_ai.session.id'] === output['gen_ai.session.id']
      && r['gen_ai.turn.id'] === output['gen_ai.turn.id'] && r['gen_ai.agent.type'] === 'cursor-cli');
    const result = await recover(turn, root, output, part.id).catch(() => undefined);
    if (result) entries.splice(entries.indexOf(result.call) + 1, 0, result.response);
  }
}
