import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { InputState } from '../../types/index.js';

// Keep active cursors and small conversations readable. Large ledgers often
// contain identical prefixes copied to hundreds of different conversations.
// Share storage only: each conversation keeps its own exact ordered ledger.
const PAGE_ROWS = 256;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
export const MIN_HISTORY_KEYS = 64;
const fields = [
  'usageIdentitiesBySource', 'usageIdentityRefs', 'emittedUsageKeys',
  'emittedResponseIds', 'emittedPrimaryStepIdxs', 'pendingPlanners',
] as const;
type Field = typeof fields[number];
type Pages = Record<string, string>;
export interface HistoryCursor {
  historyRefs?: Partial<Record<Field, string[]>>;
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

// A literal NUL never occurs in JSON text. Only substitute safe native IDs,
// so reconstructing even a string containing that ID is lossless.
function portableId(id: string): boolean {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
}

function isMapping(field: Field): boolean {
  return field === 'usageIdentitiesBySource' || field === 'usageIdentityRefs';
}

export function packHistory<T extends HistoryCursor & { emittedUsageKeys: string[] }>(
  id: string, cursor: T, pages: Pages,
): T & HistoryCursor {
  if (cursor.historyRefs || !Array.isArray(cursor.emittedUsageKeys) || cursor.emittedUsageKeys.length < MIN_HISTORY_KEYS) return cursor;
  const refs: NonNullable<HistoryCursor['historyRefs']> = {};
  const packed = { ...cursor, historyRefs: refs };
  const record: Partial<Record<Field, unknown>> = packed;
  for (const field of fields) {
    const value = record[field];
    if (!value || typeof value !== 'object') continue;
    if (isMapping(field) ? Array.isArray(value) : !Array.isArray(value)) continue;
    const rows: unknown[] = Array.isArray(value) ? value : Object.entries(value);
    const hashes: string[] = [];
    let pageSize = PAGE_ROWS;
    for (let i = 0; i < rows.length;) {
      const json = JSON.stringify(rows.slice(i, i + pageSize));
      if (Buffer.byteLength(json) > MAX_PAGE_BYTES) {
        // Older files can repeat thousands of aliases in a single row.
        if (pageSize === 1) return cursor;
        pageSize /= 2;
        continue;
      }
      const text = portableId(id) ? json.replaceAll(id, '\0') : json;
      const hash = digest(text);
      pages[hash] ??= deflateRawSync(text, { level: 1 }).toString('base64');
      hashes.push(hash);
      i += pageSize;
    }
    refs[field] = hashes;
    delete record[field];
  }
  packed.emittedUsageKeys = [];
  return packed;
}

export function unpackHistory<T extends HistoryCursor>(id: string, cursor: T, pages: Pages): T {
  if (!cursor.historyRefs) return cursor;
  const restored = { ...cursor };
  delete restored.historyRefs;
  for (const field of fields) {
    const refs = cursor.historyRefs[field];
    if (!refs) continue;
    const rows = refs.flatMap(hash => {
      const encoded = pages[hash];
      if (typeof encoded !== 'string') throw new Error('Missing Antigravity checkpoint page');
      const text = inflateRawSync(Buffer.from(encoded, 'base64'), { maxOutputLength: MAX_PAGE_BYTES }).toString();
      if (digest(text) !== hash) throw new Error('Invalid Antigravity checkpoint page');
      return JSON.parse(portableId(id) ? text.replaceAll('\0', id) : text);
    });
    (restored as Record<string, unknown>)[field] = isMapping(field) ? Object.fromEntries(rows) : rows;
  }
  return restored;
}

export function referencedPages(sessions: Record<string, HistoryCursor>, pages: Pages): Pages {
  const live: Pages = {};
  for (const cursor of Object.values(sessions)) {
    if (!cursor || typeof cursor !== 'object') continue;
    for (const refs of Object.values(cursor.historyRefs ?? {})) {
      for (const hash of refs) if (Object.hasOwn(pages, hash)) live[hash] = pages[hash]!;
    }
  }
  return live;
}

/** Compact v1 before StateStore clones a potentially near-limit legacy file. */
export function migrateAntigravityHistory(states: Record<string, InputState>): boolean {
  let changed = false;
  for (const name of ['antigravity', 'antigravity-cli']) {
    const cp = states[name]?.extra?.antigravityCheckpoint as {
      schema?: number; sessions?: Record<string, HistoryCursor & { emittedUsageKeys: string[] }>; historyPages?: Pages;
    } | undefined;
    if (cp?.schema !== 1 || !cp.sessions || typeof cp.sessions !== 'object') continue;
    const pages: Pages = {};
    for (const [id, cursor] of Object.entries(cp.sessions)) {
      if (!cursor || typeof cursor !== 'object') continue;
      cp.sessions[id] = packHistory(id, cursor, pages);
    }
    if (Object.keys(pages).length) {
      cp.historyPages = referencedPages(cp.sessions, pages);
      cp.schema = 2;
      changed = true;
    }
  }
  return changed;
}
