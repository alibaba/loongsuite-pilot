import { isDeepStrictEqual } from 'node:util';

// Checkpoints are JSON. Never interpret a field name (including a file path)
// as a dotted path, or follow an inherited property while replaying a change.
type Fields = Record<string, unknown>;
export type Edit = ['set', string[], unknown] | ['delete', string[]] | ['tail', string[], number, unknown[]];

function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** A bounded edit list. Fall back to an ordinary snapshot for a large replacement. */
export function changes(before: Fields, after: Fields): Edit[] | undefined {
  const edits: Edit[] = [];
  function visit(a: unknown, b: unknown, path: string[]): void {
    if (edits.length > 4096 || isDeepStrictEqual(a, b)) return;
    if (path.length < 32 && object(a) && object(b)) {
      for (const key of Object.keys(a)) {
        if (edits.length > 4096) return;
        // structuredClone retains undefined fields that JSON never persisted.
        if (a[key] !== undefined && (!Object.hasOwn(b, key) || b[key] === undefined)) {
          edits.push(['delete', [...path, key]]);
        }
      }
      for (const key of Object.keys(b)) {
        if (edits.length > 4096) return;
        if (b[key] !== undefined) visit(Object.hasOwn(a, key) ? a[key] : undefined, b[key], [...path, key]);
      }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      // Codex adds messages to a long active turn. Keep its common prefix.
      let i = 0;
      while (i < a.length && i < b.length && isDeepStrictEqual(a[i], b[i])) i++;
      edits.push(['tail', path, i, b.slice(i)]);
    } else {
      edits.push(['set', path, b]);
    }
  }
  visit(before, after, []);
  return edits.length > 4096 ? undefined : edits;
}

export function replay(state: Fields, edits: Edit[]): void {
  if (!Array.isArray(edits)) throw new Error('Invalid checkpoint edits');
  for (const edit of edits) {
    if (!Array.isArray(edit)) throw new Error('Invalid checkpoint edit');
    const [op, path, value, tail] = edit;
    if (!Array.isArray(path) || !path.length || path.some(key => typeof key !== 'string')) {
      throw new Error('Invalid checkpoint path');
    }
    let target = state;
    for (const key of path.slice(0, -1)) {
      const child = Object.hasOwn(target, key) && target[key];
      if (!object(child)) throw new Error('Missing checkpoint parent');
      target = child;
    }
    const key = path[path.length - 1];
    if (op === 'delete' && edit.length === 2) {
      delete target[key];
    } else if (op === 'set' && edit.length === 3) {
      Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
    } else if (op === 'tail' && edit.length === 4 && Array.isArray(tail)) {
      const list = Object.hasOwn(target, key) && target[key];
      if (!Array.isArray(list) || !Number.isSafeInteger(value) || value < 0 || value > list.length) {
        throw new Error('Invalid checkpoint array prefix');
      }
      list.length = value;
      for (const item of tail) list.push(item);
    } else {
      throw new Error('Invalid checkpoint edit');
    }
  }
}
