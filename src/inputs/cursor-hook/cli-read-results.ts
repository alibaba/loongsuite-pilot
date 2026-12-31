// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';

const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MAX_STORES = 4;
const MAX_STORE_BYTES = 4 * 1024 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_ADDED_BYTES = 1024 * 1024;

type ObjectValue = Record<string, JsonValue>;
const object = (v: JsonValue | undefined): v is ObjectValue => !!v && typeof v === 'object' && !Array.isArray(v);

interface Read {
  entry: AgentActivityEntry;
  summary: ObjectValue;
  serialized: string;
  responses: ObjectValue[];
  id?: string;
  path?: string;
  content?: string;
}

// Cursor stores both binary state and JSON messages. Bound the entire scan,
// since looking at a tail cannot rule out duplicate calls earlier in the chat.
async function lookup(root: string, session: string, cwd: string, reads: Map<string, Read | null>) {
  const Database = loadDatabaseSync();
  if (!Database) return;
  const workspace = createHash('md5').update(cwd).digest('hex');
  const file = path.join(await fs.realpath(root), workspace, session, 'store.db');
  if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) return;
  const db = new Database(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    const [size] = db.prepare(`SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
      WHERE EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'blobs' AND type = 'table' AND rootpage > 0)`).all() as { bytes: number }[];
    if (!size || size.bytes > MAX_STORE_BYTES) return;
    const rows = db.prepare(`SELECT CAST(data AS TEXT) AS message FROM blobs
      WHERE instr(data, '"toolCallId"') AND json_valid(CAST(data AS TEXT)) LIMIT 257`).all() as { message: string }[];
    if (rows.length > 256) return;
    for (const { message } of rows) {
      const { role, content } = JSON.parse(message);
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (typeof part?.toolCallId !== 'string') continue;
        // Hooks discard Cursor's newline suffix. Require one original ID for both sides.
        const key = part.toolCallId.split('\n', 1)[0].trim();
        const read = reads.get(key);
        if (!read) continue;
        if (part.toolName !== 'Read' || (read.id && read.id !== part.toolCallId)) {
          reads.set(key, null);
          continue;
        }
        read.id = part.toolCallId;
        if (role === 'assistant' && part.type === 'tool-call') {
          if (read.path !== undefined || typeof part.args?.path !== 'string') reads.set(key, null);
          else read.path = part.args.path;
        }
        if (role === 'tool' && part.type === 'tool-result') {
          if (read.content !== undefined || typeof part.result !== 'string') reads.set(key, null);
          else read.content = part.result;
        }
      }
    }
  } finally {
    db.close();
  }
  // Full and delta inputs may repeat the same result many times in long turns.
  let remaining = MAX_ADDED_BYTES;
  for (const read of reads.values()) {
    if (!read || read.path !== read.summary.file_path || read.content === undefined) continue;
    const bytes = Buffer.byteLength(read.content);
    if (bytes > MAX_READ_BYTES) continue;
    // Cursor annotates selected lines in the model's copy after counting the file.
    const size = read.summary.content_length;
    if (read.content.length !== size && bytes !== size
      && read.content.replace(/^ {0,5}\d{1,6}\|/gm, '').length !== size) continue;
    const result = { ...read.summary, content: read.content };
    const added = Buffer.byteLength(JSON.stringify(result)) * (1 + read.responses.length);
    if (added > remaining) continue;
    remaining -= added;
    read.entry['gen_ai.tool.call.result'] = result;
    for (const part of read.responses) part.response = result;
  }
}

export async function enrichCliReads(entries: AgentActivityEntry[], root: string): Promise<void> {
  const sessions = new Map<string, { cwd: string; reads: Map<string, Read | null> }>();
  for (const entry of entries) {
    const session = entry['gen_ai.session.id'];
    const cwd = entry['workspace.path'];
    if (entry['gen_ai.agent.type'] !== 'cursor-cli' || !SESSION.test(session) || !entry['gen_ai.turn.id']
      || typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue;
    let batch = sessions.get(session);
    if (entry['event.name'] === 'tool.result') {
      const key = entry['gen_ai.tool.call.id'];
      const summary = entry['gen_ai.tool.call.result'];
      if (!key || entry['gen_ai.tool.name'] !== 'Read' || entry['error.type'] || entry['error.message']
        || (entry['tool.result.status'] && entry['tool.result.status'] !== 'success')
        || !object(summary) || 'content' in summary || typeof summary.file_path !== 'string'
        || !Number.isSafeInteger(summary.content_length)) continue;
      if (!batch) {
        if (sessions.size >= MAX_STORES) continue;
        batch = { cwd, reads: new Map() };
        sessions.set(session, batch);
      }
      batch.reads.set(key, batch.reads.has(key) || batch.cwd !== cwd ? null : {
        entry, summary, serialized: JSON.stringify(summary), responses: [],
      });
    }
    if (entry['event.name'] !== 'llm.request' || !batch || batch.cwd !== cwd) continue;
    for (const messages of [entry['gen_ai.input.messages'], entry['gen_ai.input.messages_delta']]) {
      if (!Array.isArray(messages)) continue;
      for (const message of messages) {
        if (!object(message) || message.role !== 'tool' || !Array.isArray(message.parts)) continue;
        for (const part of message.parts) {
          if (!object(part) || part.type !== 'tool_call_response' || typeof part.id !== 'string') continue;
          const read = batch.reads.get(part.id);
          if (!read || !entry['gen_ai.step.id'] || !read.entry['gen_ai.step.id']
            || read.entry['gen_ai.turn.id'] !== entry['gen_ai.turn.id']
            || read.entry['gen_ai.step.id'] === entry['gen_ai.step.id']) continue;
          if (part.response === '' || part.response === read.serialized) read.responses.push(part);
        }
      }
    }
  }
  for (const [session, { cwd, reads }] of sessions) {
    // Optional enrichment must never prevent the original batch from being collected.
    await lookup(root, session, cwd, reads).catch(() => {});
  }
}
