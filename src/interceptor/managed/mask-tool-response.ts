import { loadMaskPlan } from '../../mask/rule-loader.js';
import { collectMaskRanges } from '../../mask/string-masker.js';
import type { ManagedPatternRule } from './config.js';
import type { MaskInterval } from './regex-runner.js';

const placeholders = loadMaskPlan({ mode: 'all', types: [], replacementMode: 'placeholder' });
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;

/** Pairs of UTF-16 offsets in the flattened, sanitized output. */
export interface MaskedToolResponse {
  value: unknown;
  markers: Uint32Array;
  /** In a persisted OpenClaw message only content and details follow the restored identity. */
  payload?: { markers: Uint32Array; length: number };
}

/** Project sorted offsets from collectToolResponseText back onto the original string leaves. */
export function maskToolResponse(
  toolResponse: unknown,
  rules: readonly ManagedPatternRule[],
  ranges: readonly MaskInterval[],
  openClaw = false,
): MaskedToolResponse {
  let offset = 0;
  let outputOffset = 0;
  // OpenClaw wraps a bare array as JSON in a text block. Account for its
  // delimiters and escaping while visiting the corresponding source leaves.
  const asJson = openClaw && Array.isArray(toolResponse);
  const width = (part: string) => asJson ? JSON.stringify(part).length - 2 : part.length;
  const inserted: number[] = [];
  const sections = new Map<string, { base: number; length: number; start: number; end: number }>();
  let next = 0;
  let remaining = MAX_OUTPUT_CHARS;

  function visit(value: unknown, depth = 0): unknown {
    if (depth > 32) throw new Error('mask depth limit');
    if (Array.isArray(value)) {
      if (asJson) outputOffset++;
      const result = value.map((child, index) => {
        if (asJson && index) outputOffset++;
        return visit(child, depth + 1);
      });
      if (asJson) outputOffset++;
      return result;
    }
    if (value && typeof value === 'object') {
      if (asJson) outputOffset++;
      const result = Object.fromEntries(Object.entries(value).map(([key, child], index) => {
        if (asJson) outputOffset += JSON.stringify(key).length + (index ? 2 : 1);
        if (!openClaw || depth !== 0 || !(key === 'details' || (key === 'content' && Array.isArray(child)))) {
          return [key, visit(child, depth + 1)];
        }
        const base = outputOffset;
        const start = inserted.length;
        const result = visit(child, depth + 1);
        sections.set(key, { base, length: outputOffset - base, start, end: inserted.length });
        return [key, result];
      }));
      if (asJson) outputOffset++;
      return result;
    }
    if (value == null || value === '') {
      if (asJson) outputOffset += JSON.stringify(value).length;
      return value;
    }

    const base = offset;
    offset += String(value).length + 1; // collectToolResponseText joins non-empty leaves with a newline.
    if (typeof value !== 'string') {
      outputOffset += asJson ? JSON.stringify(value).length : String(value).length + 1;
      return value;
    }
    if (asJson) outputOffset++;
    const chunks: string[] = [];
    let cursor = 0;
    let markers: Map<string, string> | undefined;
    while (next < ranges.length && ranges[next][0] < base + value.length) {
      const [from, until, owner] = ranges[next++];
      const start = from - base;
      const end = until - base;
      if (start < 0 || end > value.length) throw new Error('match outside a tool result string');
      let replacement = rules[owner].replacement;
      if (replacement === undefined) {
        // Only classify policy matches. Never reveal a preview or mask unrelated content.
        markers ??= new Map(collectMaskRanges(value, placeholders)
          .map(range => [`${range.start}:${range.end}`, range.replacement]));
        replacement = markers.get(`${start}:${end}`) ?? '[MASKED]';
      }
      remaining -= start - cursor + replacement.length;
      if (remaining < 0) throw new Error('mask output limit');
      const before = value.slice(cursor, start);
      outputOffset += width(before);
      const endOfMarker = outputOffset + width(replacement);
      if (replacement) inserted.push(outputOffset, endOfMarker);
      outputOffset = endOfMarker;
      chunks.push(before, replacement);
      cursor = end;
    }
    remaining -= value.length - cursor;
    if (remaining < 0) throw new Error('mask output limit');
    const tail = value.slice(cursor);
    const output = chunks.length ? chunks.concat(tail).join('') : tail;
    outputOffset += width(tail) + (asJson || output ? 1 : 0);
    return output;
  }

  const masked = visit(toolResponse);
  const jsonLength = JSON.stringify(masked).length;
  if (next !== ranges.length || jsonLength > MAX_OUTPUT_CHARS || (asJson && outputOffset !== jsonLength)) {
    throw new Error('incomplete or oversized mask result');
  }
  const markers = new Uint32Array(inserted);
  if (!openClaw) return { value: masked, markers };
  if (typeof masked === 'string' || asJson) {
    const prefix = masked ? 'text\n' : 'text';
    const wrapped = markers.map(index => index + prefix.length);
    const length = prefix.length + (typeof masked === 'string' ? masked.length : jsonLength);
    return { value: masked, markers: wrapped, payload: { markers: wrapped, length } };
  }
  const payload: number[] = [];
  let length = 0;
  for (const key of ['content', 'details']) {
    const section = sections.get(key);
    if (!section) continue;
    for (let i = section.start; i < section.end; i++) payload.push(length + inserted[i] - section.base);
    length += section.length;
  }
  return { value: masked, markers, payload: { markers: new Uint32Array(payload), length: Math.max(0, length - 1) } };
}
