// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { indexTools, requestCatalogs } from '../../../../src/inputs/codex-transcript/request-tools.js';

const thread = { thread_id: 'thread', turn_id: 'turn' };
const read = { type: 'function', name: 'read' };
const web = { type: 'web_search' };
const original = { type: 'namespace', name: 'fs', tools: [read] };
const replacement = { ...original, tools: [{ type: 'function', name: 'write' }] };
const add = { type: 'additional_tools', tools: [replacement] };

describe('Codex request catalogs', () => {
  it('prefers an exact declaration over a qualified child in either order', () => {
    const top = { ...read, name: 'fs.read', description: 'top level' };
    expect(indexTools([original, top]).definitions).toEqual([top]);
    expect(indexTools([top, original]).definitions).toEqual([top]);
  });

  it('keeps the grouped catalog when repeating a long prefix would exceed the byte limit', () => {
    const tools = [{ ...original, name: 'x'.repeat(512),
      tools: Array.from({ length: 512 }, (_, i) => ({ ...read, name: String(i) })) }];
    expect(indexTools(tools).definitions).toBe(tools);
  });

  it('resolves out of order and replaces a namespace without changing earlier requests', () => {
    const catalogs = requestCatalogs('thread', 'turn', [
      { ...thread, response_id: 'B', previous_response_id: 'A', input: [add, add] },
      { ...thread, response_id: 'A', tools: [original, web] },
      { ...thread, response_id: 'C', input: [add] },
      { ...thread, response_id: 'D', previous_response_id: 'B' },
    ]);
    expect(catalogs.get('A')).toEqual([original, web]);
    expect(catalogs.get('B')).toEqual([replacement, web]);
    expect(catalogs.get('C')).toEqual([replacement]);
    expect(catalogs.get('D')).toEqual([replacement, web]);
  });

  it('isolates broken chains and treats explicit tools as a new starting point', () => {
    const catalogs = requestCatalogs('thread', 'turn', [
      { ...thread, response_id: 'A', previous_response_id: 'B' },
      { ...thread, response_id: 'B', previous_response_id: 'A', input: [add] },
      { ...thread, response_id: 'C', tools: [read] },
      { ...thread, response_id: 'C', tools: [] },
      { ...thread, response_id: 'D', previous_response_id: 'C' },
      { ...thread, response_id: 'E', previous_response_id: 'missing', input: [add] },
      { ...thread, response_id: 'F', previous_response_id: 'A', tools: [] },
      { ...thread, turn_id: 'other', response_id: 'F', tools: [web] },
      { ...thread, thread_id: 'other', response_id: 'F', tools: [web] },
      { ...thread, response_id: 'G' },
    ]);
    expect([...catalogs].filter(([, tools]) => tools)).toEqual([['F', []]]);
  });

  it('rejects malformed, oversized and deeply nested tools without losing other requests', () => {
    const deep = Array.from({ length: 100 }).reduce<object>(child => ({ child }), {});
    const invalid = [{ type: 'function' }, { ...read, description: 'x'.repeat(262144) }, { ...read, parameters: deep }];
    const catalogs = requestCatalogs('thread', 'turn', [
      ...invalid.map((tool, i) => ({ ...thread, response_id: String(i), tools: [tool] })),
      { ...thread, response_id: 'ok', tools: [read] },
    ]);
    expect([...catalogs.values()]).toEqual([undefined, undefined, undefined, [read]]);
  });
});
