// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { loadDatabaseSync } from '../../utils/node-sqlite.js';

export const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MAX_STORE_BYTES = 4 * 1024 * 1024;

// Cursor stores both binary state and JSON messages. Bound the entire scan,
// since looking at a tail cannot rule out duplicate calls earlier in the chat.
export async function readToolRows(root: string, session: string, cwd: string) {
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
    return rows;
  } finally {
    db.close();
  }
}
