// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import type { JsonValue } from '../../types/index.js';
import type { CodexTranscriptTool } from './codex-transcript-types.js';

type Tool = Record<string, JsonValue>;
type Request = {
  thread_id: string;
  turn_id: string;
  response_id: string;
  previous_response_id?: string;
  tools?: Tool[];
  input?: Tool[];
};

/** Optional projection from an embedder that already observes Codex requests. */
export interface CodexToolCatalogOptions {
  captureMessageContent: boolean;
  captureToolDefinitions?: boolean;
  requests?: (threadId: string, turnId: string) => readonly Request[];
}

export const MAX_REQUESTS = 512;
const MAX_TOOLS = 512;
const MAX_BYTES = 256 * 1024;
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 512 && !!value.trim();

function valid(tool: Tool, nested = false): boolean {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false;
  if (tool.type !== undefined && !id(tool.type)) return false;
  // Hosted tools such as web_search have only a type.
  if (tool.name === undefined) {
    return typeof tool.type === 'string' && !['function', 'custom', 'namespace'].includes(tool.type);
  }
  if (!id(tool.name)) return false;
  return tool.type !== 'namespace' || (!nested && Array.isArray(tool.tools)
    && tool.tools.length <= MAX_TOOLS && tool.tools.every(child => valid(child as Tool, true)));
}

// Keep exact names separate from aliases: two namespaces may expose the
// same short name, and a top-level declaration wins over either alias.
export function indexTools(tools: Tool[], capture = true) {
  // Key unnamed hosted tools by identity so they cannot match a call by name.
  const exact = new Map<string | Tool, Tool>();
  const aliases = new Map<string, string | undefined>();
  for (const tool of tools) {
    if (tool.type !== 'namespace') {
      exact.set(id(tool.name) ? tool.name : tool, tool);
      continue;
    }
    for (const child of tool.tools as Tool[]) {
      if (!id(child.name)) {
        exact.set(child, child);
        continue;
      }
      const name = tool.name + '.' + child.name;
      if (!exact.has(name)) exact.set(name, { ...child, name });
      aliases.set(child.name, aliases.has(child.name) ? undefined : name);
    }
  }
  function resolve(call: CodexTranscriptTool) {
    const name = exact.has(call.name) || call.name.includes('.') ? call.name : aliases.get(call.name);
    const match = name && exact.get(name);
    if (!match || (match.type && match.type !== (call.type ?? 'function'))) return;
    call.name = name;
    if (capture && typeof match.description === 'string') call.description = match.description;
  }
  // Repeated prefixes can push an otherwise valid catalog over the limit.
  const flat = capture && exact.size <= MAX_TOOLS && tools.some(t => t.type === 'namespace')
    ? sessionTools([...exact.values()]) : undefined;
  return { tools, resolve, definitions: flat ?? tools };
}

// Limit both traversal and nesting before recursive entry normalization.
function bounded(value: JsonValue, budget: { bytes: number }, depth = 0): boolean {
  if (depth > 48 || --budget.bytes < 0) return false;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > budget.bytes) return false;
    const json = JSON.stringify(value);
    if (json === undefined) return false;
    budget.bytes -= Buffer.byteLength(json);
    return budget.bytes >= 0;
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!Array.isArray(value)) budget.bytes -= Buffer.byteLength(key) + 3;
    if (!bounded((value as Tool)[key], budget, depth + 1)) return false;
  }
  return true;
}

// Keep the original session fallback, including legacy definitions and order.
export function sessionTools(value: unknown): JsonValue[] | undefined {
  if (Array.isArray(value) && bounded(value, { bytes: MAX_BYTES })) return value;
}

// Replace whole namespaces and leave earlier snapshots untouched.
export function mergeTools(...groups: unknown[]): Tool[] | undefined {
  if (!groups.length) return;
  const catalog = new Map<string, Tool>();
  const budget = { bytes: MAX_BYTES };
  for (const group of groups) {
    if (!Array.isArray(group) || group.length > MAX_TOOLS) return;
    for (const tool of group) {
      if (!valid(tool) || !bounded(tool, budget)) return;
      catalog.set(tool.name ?? tool.type, tool);
    }
  }
  if (catalog.size <= MAX_TOOLS) return [...catalog.values()];
}

/** A missing predecessor, duplicate ID or cycle invalidates only its chain.
 * Explicit tools (including []) start a new chain. */
export function requestCatalogs(thread: string, turn: string, rows: readonly Request[], duplicates?: Set<string>) {
  const requests = new Map<string, Request | undefined>();
  const resolved = new Map<string, Tool[] | undefined>();
  if (!Array.isArray(rows) || rows.length > MAX_REQUESTS) return resolved;
  for (const row of rows) {
    if (row?.thread_id !== thread || row.turn_id !== turn || !id(row.response_id) || duplicates?.has(row.response_id)) continue;
    requests.set(row.response_id, requests.has(row.response_id) ? undefined : row);
  }

  function resolve(response: string): Tool[] | undefined {
    if (resolved.has(response)) return resolved.get(response);
    resolved.set(response, undefined);
    const request = requests.get(response);
    if (!request) return;
    let base = request.tools;
    const inherited = base === undefined && request.previous_response_id !== undefined;
    if (inherited) {
      if (!id(request.previous_response_id)) return;
      base = resolve(request.previous_response_id);
      if (!base) return;
    }
    const input = request.input === undefined ? [] : request.input;
    if (!Array.isArray(input) || input.length > MAX_TOOLS) return;
    const additions = input.filter(item => item?.type === 'additional_tools').map(item => item.tools);
    const groups = base === undefined ? additions : [base, ...additions];
    const tools = inherited && !additions.length ? base : mergeTools(...groups);
    resolved.set(response, tools);
    return tools;
  }

  for (const response of requests.keys()) resolve(response);
  return resolved;
}
