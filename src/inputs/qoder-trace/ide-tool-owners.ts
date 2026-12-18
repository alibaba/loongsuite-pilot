// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import { queryReadonly } from '../../utils/node-sqlite.js';
import { isIdeaDbPath, resolveAllQoderDbPaths } from './sqlite-token-reader.js';
import { resolveQoderCnDbPaths } from '../qoder-cn-trace/sqlite-token-reader.js';

const MAX_MESSAGES = 512;
const MAX_TOOL_BYTES = 4 * 1024 * 1024;

interface Message {
  role: string;
  id: string;
  tool: string | null;
  model: string | null;
}

type Owner = { id: string; model?: string };

/**
 * Use the native insertion order, including assistants without token_info.
 * Never join two tools just because their timestamps are close. Older IDE
 * prompts have no requestSetId. Approval can delay the first assistant block,
 * so also consider the prompt clock. Require one request across both windows
 * and still require the transcript's tool IDs to match.
 */
export async function readIdeToolOwners(
  edition: 'qoder' | 'qoder-cn', session: string, request: string | undefined,
  first: number, prompt: number, runtime?: InputRuntimeAccumulator | null,
): Promise<Map<string, Owner> | undefined> {
  if (!Number.isSafeInteger(first)) return;
  const files = edition === 'qoder-cn' ? resolveQoderCnDbPaths() : resolveAllQoderDbPaths().filter(file => !isIdeaDbPath(file));
  for (const file of files) {
    try {
      let key = request;
      if (!key) {
        const candidates = await queryReadonly<{ request_id: string }>(file,
          `SELECT DISTINCT request_id FROM chat_message
           WHERE session_id=? AND ((role='assistant' AND gmt_create BETWEEN ? AND ?)
              OR (role='user' AND gmt_create BETWEEN ? AND ?)) LIMIT 2`,
          [session, first - 5000, first + 5000,
            Number.isSafeInteger(prompt) ? prompt - 5 : null, Number.isSafeInteger(prompt) ? prompt + 5 : null], runtime);
        if (!candidates.length) continue;
        if (candidates.length !== 1) return;
        key = candidates[0].request_id;
      }
      if (typeof key !== 'string' || !key || key.length > 512) return;
      // Budget the whole request before decoding JSON. Materialize only row
      // references and lengths, never the tool results or assistant content.
      const rows = await queryReadonly<Message>(file,
        `WITH inventory AS MATERIALIZED (
           SELECT rowid AS seq, CASE WHEN role='tool' THEN length(CAST(tool_result AS BLOB)) ELSE 0 END AS bytes
           FROM chat_message WHERE session_id=? AND request_id=? ORDER BY rowid LIMIT ?
         )
         SELECT cm.role, cm.id,
           CASE WHEN cm.role='assistant' AND length(CAST(cm.model_info AS BLOB)) <= 16384 AND json_valid(cm.model_info)
             THEN json_extract(cm.model_info, '$.model_key') END AS model,
           CASE WHEN cm.role='tool' AND json_valid(cm.tool_result)
             THEN json_extract(cm.tool_result, '$.toolCallId') END AS tool
         FROM inventory JOIN chat_message cm ON cm.rowid=inventory.seq
         WHERE (SELECT sum(bytes) FROM inventory) <= ? ORDER BY inventory.seq`,
        [session, key, MAX_MESSAGES + 1, MAX_TOOL_BYTES], runtime);
      if (!rows.length) continue;
      if (rows.length > MAX_MESSAGES) return;
      const owners = new Map<string, Owner>();
      let assistant: Owner | undefined;
      for (const row of rows) {
        if (row.role === 'assistant') {
          if (!row.id) return;
          assistant = { id: row.id, model: row.model ?? undefined };
        } else if (row.role === 'tool') {
          if (!assistant || typeof row.tool !== 'string' || !row.tool || row.tool.length > 512 || owners.has(row.tool)) return;
          owners.set(row.tool, assistant);
        } else assistant = undefined;
      }
      return owners;
    } catch {
      // The table or tool_result column can be missing on older clients.
      // Preserve transcript boundaries and let the normal usage reader retry.
    }
  }
}
