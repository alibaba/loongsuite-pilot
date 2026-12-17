import { isUriPart } from '../../multimodal/rewrite.js';
import type { JsonValue } from '../../types/index.js';

/** Recognize the desktop CUA tool, not arbitrary JavaScript or MCP tools. */
export function isCodexCuaTool(name: string, namespace: unknown): boolean {
  if (name === 'js') {
    return namespace === 'mcp__cua_repl' || namespace === 'mcp__cua_repl__'
      || namespace === 'cua_repl' || namespace === 'cua_repl__';
  }
  return (namespace === undefined || namespace === '')
    && (name === 'mcp__cua_repl__js' || name === 'cua_repl__js');
}

/** Project the tool result without changing the original model-facing response. */
export function codexCuaToolResult(output: JsonValue, hasMcpCompletion: boolean): JsonValue {
  if (!Array.isArray(output)) {
    if (output !== null && typeof output === 'object') return output;
    if (typeof output === 'string') return { content: output ? [{ type: 'text', content: output }] : [] };
    return { value: output };
  }
  // Codex inserts this standalone display header before MCP content. Timing
  // already has structured fields on the TOOL span. Only remove the first
  // exact header on a matched native call, never matching text further in
  // the response, and do not read or expose the private native result.
  const first = asRecord(output[0]);
  const content = hasMcpCompletion && first?.type === 'text' && typeof first.content === 'string'
    && /^Wall time: \d+\.\d{4} seconds\nOutput:$/.test(first.content) ? output.slice(1) : output;
  return {
    content: content.map(part => isUriPart(part) && part.modality === 'image'
      ? { type: 'computer_screenshot' }
      : part),
  };
}

export interface CodexCuaCompletion {
  status: 'success' | 'failure';
  errorType?: 'tool_error' | 'mcp_call_failed';
  durationMs?: number;
  replDurationMs?: number;
  surface?: 'browser' | 'desktop';
  backend?: 'iab' | 'chrome';
  browserCommands?: string[];
  browserCommandsTruncated?: true;
}

const MAX_BROWSER_COMMANDS = 16;

/** Project only bounded metadata from the app-persisted McpToolCall. */
export function readCodexCuaCompletion(value: unknown):
  { callId: string; completion: CodexCuaCompletion } | undefined {
  const item = asRecord(value);
  if (item?.type !== 'McpToolCall' || item.server !== 'cua_repl' || item.tool !== 'js'
    || typeof item.id !== 'string' || item.id.length === 0
    || (item.status !== 'completed' && item.status !== 'failed')) return undefined;

  const result = asRecord(item.result);
  const errorType = result?.isError === true ? 'tool_error'
    : item.status === 'failed' || asRecord(item.error) ? 'mcp_call_failed' : undefined;
  const completion: CodexCuaCompletion = { status: errorType ? 'failure' : 'success', errorType };

  const duration = asRecord(item.duration);
  const seconds = duration?.secs, nanos = duration?.nanos;
  if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0
    && typeof nanos === 'number' && Number.isInteger(nanos) && nanos >= 0 && nanos < 1_000_000_000) {
    const ms = seconds * 1000 + nanos / 1_000_000;
    if (ms > 0 && ms <= Number.MAX_SAFE_INTEGER) completion.durationMs = ms;
  }

  const meta = asRecord(result?._meta);
  const replDurationMs = meta?.['codex/nodeReplExecutionDurationMs'];
  if (typeof replDurationMs === 'number' && Number.isSafeInteger(replDurationMs) && replDurationMs >= 0) {
    completion.replDurationMs = replDurationMs;
  }
  const surface = asRecord(meta?.['codex/toolSurface']);
  if (surface?.kind === 'computerUse') completion.surface = 'desktop';
  if (surface?.kind === 'browserUse') {
    completion.surface = 'browser';
    if (surface.backend === 'iab' || surface.backend === 'chrome') completion.backend = surface.backend;
    const authority = asRecord(meta?.['openai/browser_authority']);
    if (authority?.version === 1 && Array.isArray(authority.records)) {
      const commands: string[] = [];
      for (const raw of authority.records.slice(0, MAX_BROWSER_COMMANDS)) {
        const entry = asRecord(raw);
        const name = entry?.command_name;
        if (name !== 'navigate_tab_url' && name !== 'tab_ax_get_state' && name !== 'tab_ax_action') continue;
        commands.push(entry?.outcome === 'success' ? `${name}:success` : name);
      }
      if (commands.length > 0) completion.browserCommands = commands;
      if (authority.truncated === true || authority.records.length > MAX_BROWSER_COMMANDS) {
        completion.browserCommandsTruncated = true;
      }
    }
  }
  return { callId: item.id, completion };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
