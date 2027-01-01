import type { InputRuntimeAccumulator } from '../base/input-runtime-metrics.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mimeFromMediaPath, normalizeLocalMediaPath } from '../../multimodal/resolve.js';
import { MAX_MULTIMODAL_PARTS, MAX_MULTIMODAL_PATH_CHARS } from '../../multimodal/types.js';
import { resolveHome } from '../../utils/fs-utils.js';
import { queryReadonly, queryReadonlyPaged, SQLITE_SYNC_PAGE } from '../../utils/node-sqlite.js';
import {
  readSqliteTokensFromCandidates, type AttachedImageLookup, type SqliteTokenResult,
} from '../qoder-trace/sqlite-token-reader.js';

/** Path tail shared by the standalone-app layouts, appended to an app-support dir name. */
const DB_PATH_SEGMENTS = ['SharedClientCache', 'cache', 'db', 'local.db'] as const;

export async function readSqliteTokensForSession(sessionId: string, runtime?: InputRuntimeAccumulator | null): Promise<SqliteTokenResult> {
  // Qoder CN records the selected model in chat_record.extra, including Auto,
  // and writes the assistant-side model separately in chat_message.model_info.
  return readSqliteTokensFromCandidates(sessionId, resolveQoderCnDbPaths(), () => true, runtime);
}

function localImages(raw: string | null): string[] {
  if (!raw) return [];
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items)) return [];
  const paths = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string' || item.length > MAX_MULTIMODAL_PATH_CHARS || !path.isAbsolute(item)) continue;
    const file = normalizeLocalMediaPath(item);
    if (file && mimeFromMediaPath(file)?.startsWith('image/')) paths.add(file);
    if (paths.size >= MAX_MULTIMODAL_PARTS) break;
  }
  return [...paths];
}

interface CnImageLookup extends AttachedImageLookup {
  firstAssistantMs?: number;
}

interface CnRequestClock {
  id: string;
  startMs: number;
  firstAssistantMs: number | null;
}

/** Resolve message IDs independently of token_info, including non-billable tool steps. */
export async function readCnAssistantOwners(
  sessionId: string, messageIds: string[], runtime?: InputRuntimeAccumulator | null,
) {
  type Assistant = { id: string; requestId: string; at: number };
  const owners = new Map<string, Assistant | null>();
  const ids = [...new Set(messageIds)];
  if (!ids.length) return owners;
  for (const file of resolveQoderCnDbPaths()) {
    for (let offset = 0; offset < ids.length; offset += SQLITE_SYNC_PAGE) {
      const batch = ids.slice(offset, offset + SQLITE_SYNC_PAGE);
      try {
        const rows = await queryReadonly<Assistant>(file,
          `SELECT id, request_id AS requestId, gmt_create AS at FROM chat_message
           WHERE session_id = ? AND role = 'assistant' AND id IN (${batch.map(() => '?').join(',')})`,
          [sessionId, ...batch], runtime);
        for (const row of rows) owners.set(row.id, owners.has(row.id) ? null : row);
      } catch {
        // No message identity can be established from this database.
        break;
      }
    }
  }
  return owners;
}

/** Check image presence and assistant progress without reading message content. */
export async function readCnImagePromptClock(
  sessionId: string, requestId: string, runtime?: InputRuntimeAccumulator | null,
) {
  type PromptClock = CnRequestClock & { assistantCount: number };
  let match: PromptClock | undefined;
  for (const file of resolveQoderCnDbPaths()) {
    try {
      const rows = await queryReadonly<PromptClock>(file, `
        SELECT cm.request_id AS id, min(cm.gmt_create) FILTER (WHERE cm.role = 'user') AS startMs,
          count(*) FILTER (WHERE cm.role = 'assistant') AS assistantCount,
          min(cm.gmt_create) FILTER (WHERE cm.role = 'assistant') AS firstAssistantMs
        FROM chat_message cm JOIN chat_record cr USING(session_id, request_id)
        WHERE cm.session_id = ? AND cm.request_id = ? AND cm.role IN ('user', 'assistant')
          AND json_valid(cr.extra) AND json_array_length(cr.extra, '$.attachedImagePaths') > 0
        GROUP BY cm.request_id HAVING count(*) FILTER (WHERE cm.role = 'user') = 1`,
        [sessionId, requestId], runtime);
      if (rows.length) {
        if (match) return;
        match = rows[0];
      }
    } catch {
      continue;
    }
  }
  return match;
}

/** Include text requests and requests without usage. Both can disprove an image match. */
export async function readCnIdeRequestClocks(
  sessionId: string, fromMs: number, toMs: number, runtime?: InputRuntimeAccumulator | null,
): Promise<CnRequestClock[]> {
  const clocks: CnRequestClock[] = [];
  const sql = `
    WITH requests AS (
      SELECT request_id AS id,
        min(gmt_create) FILTER (WHERE role = 'user') AS startMs,
        min(gmt_create) FILTER (WHERE role = 'assistant') AS firstAssistantMs
      FROM chat_message
      WHERE session_id = ? AND role IN ('user', 'assistant') AND request_id <> ''
      GROUP BY request_id
      HAVING count(*) FILTER (WHERE role = 'user') = 1
    )
    SELECT id, startMs, firstAssistantMs FROM requests
    WHERE typeof(startMs) = 'integer' AND (startMs BETWEEN ? AND ? OR firstAssistantMs BETWEEN ? AND ?)
      AND (? = 0 OR startMs > ? OR (startMs = ? AND id > ?))
    ORDER BY startMs, id`;
  for (const file of resolveQoderCnDbPaths()) {
    try {
      const rows = await queryReadonlyPaged<CnRequestClock>(file, sql,
        ({ continued, sort, id }) => [sessionId, fromMs, toMs, fromMs, toMs, continued, sort, sort, id],
        row => ({ sort: row.startMs, id: row.id }), runtime);
      for (const row of rows) {
        if (typeof row.id === 'string' && Number.isSafeInteger(row.startMs)
          && (row.firstAssistantMs === null || Number.isSafeInteger(row.firstAssistantMs))) clocks.push(row);
      }
    } catch {
      // A busy or older CN database must not block text collection.
      continue;
    }
  }
  return clocks;
}

/** CN IDE stores both pasted and attached images here. Never fall back to context URLs or file mentions. */
export async function readCnAttachedImagePathsForRequestIds(
  sessionId: string,
  requestIds: readonly string[],
  runtime?: InputRuntimeAccumulator | null,
): Promise<Map<string, CnImageLookup>> {
  const result = new Map<string, CnImageLookup>();
  const ids = [...new Set(requestIds.filter(id => id.trim()))];
  if (!sessionId.trim() || !ids.length) return result;

  for (const file of resolveQoderCnDbPaths()) {
    for (let offset = 0; offset < ids.length; offset += SQLITE_SYNC_PAGE) {
      const batch = ids.slice(offset, offset + SQLITE_SYNC_PAGE);
      // chat_record can precede the user message. Read only the image array and
      // the native clocks, never the rest of the context or conversation content.
      const sql = `
        SELECT cr.request_id, CASE WHEN count(*) FILTER (WHERE cm.role = 'user') <= 1 AND json_valid(cr.extra)
          THEN cr.extra -> '$.attachedImagePaths' END AS images,
          min(cm.gmt_create) FILTER (WHERE cm.role = 'user') AS start_ms,
          min(cm.gmt_create) FILTER (WHERE cm.role = 'assistant') AS assistant_ms
        FROM chat_record cr LEFT JOIN chat_message cm
          ON cm.session_id = cr.session_id AND cm.request_id = cr.request_id AND cm.role IN ('user', 'assistant')
        WHERE cr.session_id = ? AND cr.request_id IN (${batch.map(() => '?').join(',')})
        GROUP BY cr.request_id`;
      let rows: Array<{ request_id: string; images: string | null; start_ms: number | null; assistant_ms: number | null }>;
      try {
        rows = await queryReadonly(file, sql, [sessionId, ...batch], runtime);
      } catch {
        // A missing table or busy client must not block text collection or the other CN layouts.
        break;
      }
      for (const { request_id: id, images, start_ms: startMs, assistant_ms: assistantMs } of rows) {
        // Fail closed on conflicting databases and malformed user clocks.
        if (result.has(id) || (startMs !== null && !Number.isSafeInteger(startMs))) {
          result.set(id, { paths: [] });
        } else {
          result.set(id, { paths: localImages(images), startMs: startMs ?? undefined, firstAssistantMs: assistantMs ?? undefined });
        }
      }
    }
  }
  return result;
}

/**
 * Qoder CN ships more than one data layout, and both share the same `~/.qoder-cn`
 * config directory:
 *
 *   IDE plugin host  ~/.qoder-cn/shared_client/cache/db/local.db
 *   standalone app   <app-support>/QoderCN/SharedClientCache/cache/db/local.db
 *
 * Config-dir presence therefore says nothing about where the DB lives, so probe every
 * accessible candidate and let `session_id` decide ownership: a candidate that does not
 * contain the session simply returns zero rows and we move on. Session ids are per-session
 * UUIDs, so a wrong candidate can never mis-attribute data.
 *
 * `<app-support>/Qoder/SharedClientCache/...` is deliberately NOT a candidate: that is the
 * international Qoder desktop DB. No CN build has been observed using it, and it can be
 * hundreds of MB — opening it on every enrichment would cost real IO for no benefit.
 *
 * DO NOT use the matched path to derive or rewrite `gen_ai.agent.type`. Identity comes only
 * from hook deploy location -> hook script agent id -> the hook record. `qoder-trace` does
 * relabel qoder -> qoder-idea via `isIdeaDbPath()`, which tests
 * `includes('.qoder/shared_client')`; `.qoder-cn/shared_client` escapes that test purely
 * because the substring is `-cn/` rather than `/`. That is a coincidence, not a guarantee.
 * Copying that pattern here, or loosening the test, would mislabel every Qoder CN user.
 */
export function resolveQoderCnDbPaths(): string[] {
  const appSupportRoot = process.platform === 'darwin'
    ? resolveHome('~/Library/Application Support')
    : process.platform === 'win32'
      ? (process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'))
      : resolveHome('~/.config');

  // Ordered by observed hit rate.
  const candidates = [
    path.join(os.homedir(), '.qoder-cn', 'shared_client', 'cache', 'db', 'local.db'),
    path.join(appSupportRoot, 'QoderCN', ...DB_PATH_SEGMENTS),
    path.join(appSupportRoot, 'Qoder CN', ...DB_PATH_SEGMENTS),
  ];

  const available: string[] = [];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate);
      available.push(candidate);
    } catch {
      continue;
    }
  }
  return available;
}

