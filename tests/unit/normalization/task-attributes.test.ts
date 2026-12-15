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
  const resolve = vi.fn(async (workspace: string) => ({name: workspace}));
  const copies = await prepareTaskAttributes(records, resolve);
  expect(resolve.mock.calls).toEqual([['a', 'b:c', true], ['a:b', 'c', true]]);
  expect(copies.map(r => r['gen_ai.task.name'])).toEqual(['a', 'a:b', 'a']);
  expect(copies.every(r => !(MULTICA_WORKSPACE_FIELD in r))).toBe(true);
  expect(records.every(r => MULTICA_WORKSPACE_FIELD in r && !r['gen_ai.task.name'])).toBe(true);
});

it('keeps explicit main tasks and reference lists intact, even when empty or untyped', async () => {
  const records: AgentActivityEntry[] = [[], ['other'], undefined].map(ids => ({
    'event.name': 'other', 'event.id': 'event', time_unix_nano: '1', 'user.id': 'u',
    'gen_ai.session.id': 'session', 'gen_ai.agent.type': 'qoder-cli',
    [MULTICA_WORKSPACE_FIELD]: 'ws', 'gen_ai.task.id': 't', 'gen_ai.task.name': 'explicit',
    'gen_ai.task.main_task.id': 'main', 'gen_ai.task.reference_task_ids': ids,
  }));
  const resolve = vi.fn(async () => ({name: 'API', mainTaskId: 'other',
    referenceTaskIds: ['source'], referenceTaskTypes: ['delegated_by']}));
  const copies = await prepareTaskAttributes(records, resolve);
  expect(resolve.mock.calls).toEqual([['ws', 't', false]]);
  expect(copies.map(r => r['gen_ai.task.reference_task_ids'])).toEqual([[], ['other'], ['source']]);
  expect(copies.map(r => r['gen_ai.task.reference_task_types'])).toEqual([undefined, undefined, ['delegated_by']]);
  expect(copies.every(r => r['gen_ai.task.name'] === 'explicit' && r['gen_ai.task.main_task.id'] === 'main')).toBe(true);
  expect(records[2]['gen_ai.task.reference_task_ids']).toBeUndefined();
});
