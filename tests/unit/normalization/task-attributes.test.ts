import { expect, it, vi } from 'vitest';
import { MULTICA_WORKSPACE_FIELD, prepareTaskAttributes } from '../../../src/normalization/task-attributes.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

it('groups lookups by the exact workspace and task without changing the source records', async () => {
  const record = (workspace: string, id: string): AgentActivityEntry => ({
    'event.name': 'other', 'event.id': 'event', time_unix_nano: '1', 'user.id': 'u',
    'gen_ai.session.id': 'session', 'gen_ai.agent.type': 'claude-code',
    [MULTICA_WORKSPACE_FIELD]: workspace, 'gen_ai.task.id': id,
  });
  const records = [record('a', 'b:c'), record('a:b', 'c'), record('a', 'b:c')];
  const resolve = vi.fn(async (workspace: string) => workspace);
  const copies = await prepareTaskAttributes(records, resolve);
  expect(resolve.mock.calls).toEqual([['a', 'b:c'], ['a:b', 'c']]);
  expect(copies.map(r => r['gen_ai.task.name'])).toEqual(['a', 'a:b', 'a']);
  expect(copies.every(r => !(MULTICA_WORKSPACE_FIELD in r))).toBe(true);
  expect(records.every(r => MULTICA_WORKSPACE_FIELD in r && !r['gen_ai.task.name'])).toBe(true);
});
