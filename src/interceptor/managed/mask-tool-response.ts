import { loadMaskPlan } from '../../mask/rule-loader.js';
import { collectMaskRanges } from '../../mask/string-masker.js';
import { collectHookText } from '../rules/hook-text.js';
import type { HookRequest } from '../types.js';
import type { ManagedPatternRule } from './config.js';
import type { MaskInterval } from './regex-runner.js';

const placeholders = loadMaskPlan({ mode: 'all', types: [], replacementMode: 'placeholder' });
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;

/** Project sorted offsets from collectHookText back onto the original string leaves. */
export function maskToolResponse(
  request: HookRequest,
  rules: readonly ManagedPatternRule[],
  ranges: readonly MaskInterval[],
): unknown {
  const prefix = collectHookText({ ...request, toolResponse: undefined });
  let offset = prefix.length ? prefix.length + 1 : 0;
  let next = 0;
  let remaining = MAX_OUTPUT_CHARS;

  function visit(value: unknown, depth = 0): unknown {
    if (depth > 32) throw new Error('mask depth limit');
    if (Array.isArray(value)) return value.map(child => visit(child, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, visit(child, depth + 1)]));
    if (value == null || value === '') return value;

    const base = offset;
    offset += String(value).length + 1; // collectHookText joins non-empty leaves with a newline.
    if (typeof value !== 'string') return value;
    const chunks: string[] = [];
    let cursor = 0;
    let markers: Map<string, string> | undefined;
    while (next < ranges.length && ranges[next][0] < base + value.length) {
      let [start, end, owner] = ranges[next++];
      // Cover the union, even when an earlier rule removed a later rule's prefix.
      // The first explicit replacement in configuration order wins a conflict.
      while (next < ranges.length && ranges[next][0] < end) {
        const [, until, rule] = ranges[next++];
        end = Math.max(end, until);
        if (rules[rule].replacement !== undefined && (rules[owner].replacement === undefined || rule < owner)) {
          owner = rule;
        }
      }
      if (start < base || end > base + value.length) throw new Error('match outside a tool result string');
      start -= base;
      end -= base;
      let replacement = rules[owner].replacement;
      if (replacement === undefined) {
        // Only classify policy matches. Never reveal a preview or mask unrelated content.
        markers ??= new Map(collectMaskRanges(value, placeholders)
          .map(range => [`${range.start}:${range.end}`, range.replacement]));
        replacement = markers.get(`${start}:${end}`) ?? '[MASKED]';
      }
      remaining -= start - cursor + replacement.length;
      if (remaining < 0) throw new Error('mask output limit');
      chunks.push(value.slice(cursor, start), replacement);
      cursor = end;
    }
    remaining -= value.length - cursor;
    if (remaining < 0) throw new Error('mask output limit');
    if (!chunks.length) return value;
    chunks.push(value.slice(cursor));
    return chunks.join('');
  }

  const masked = visit(request.toolResponse);
  if (next !== ranges.length || JSON.stringify(masked).length > MAX_OUTPUT_CHARS) {
    throw new Error('incomplete or oversized mask result');
  }
  return masked;
}
