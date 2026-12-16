import type { AgentActivityEntry } from '../types/index.js';

/** Keep these exact hook keys in sync with assets/hooks/shared/resource-context.mjs. */
export const TASK_SPAN_KEYS = ['gen_ai.task.id', 'gen_ai.task.name'];
export const MULTICA_WORKSPACE_FIELD = 'agent.pilot.multica.workspace.id';
export interface TaskMetadata {
  name?: string;
  mainTaskId?: string;
  referenceTaskIds?: string[];
  referenceTaskTypes?: string[];
}
export type ResolveTask = (workspace: string, id: string, needName: boolean) => Promise<TaskMetadata | undefined>;

/** Resolve once per invocation before the turn fans out to OTLP destinations.
 * Never mutate records shared with the event log or replay journal. */
export async function prepareTaskAttributes(
  records: AgentActivityEntry[],
  resolve?: ResolveTask,
): Promise<AgentActivityEntry[]> {
  if (!records.some(r => r[MULTICA_WORKSPACE_FIELD] !== undefined)) return records;
  const groups = new Map<string, { workspace: string; id: string; entries: AgentActivityEntry[] }>();
  const copies = records.map(record => {
    const workspace = record[MULTICA_WORKSPACE_FIELD];
    if (workspace === undefined) return record;
    const copy: AgentActivityEntry = { ...record };
    delete copy[MULTICA_WORKSPACE_FIELD];
    const id = copy['gen_ai.task.id'];
    if (resolve && typeof workspace === 'string' && workspace && typeof id === 'string' && id) {
      // A length prefix keeps IDs unambiguous even when either string contains delimiters.
      const key = `${workspace.length}:${workspace}${id}`;
      let group = groups.get(key);
      if (!group) {
        group = { workspace, id, entries: [] };
        groups.set(key, group);
      }
      group.entries.push(copy);
    }
    return copy;
  });
  if (resolve) await Promise.all([...groups.values()].map(async ({workspace, id, entries}) => {
    const task = await resolve(workspace, id, entries.some(r => !r['gen_ai.task.name'])).catch(() => undefined);
    if (!task) return;
    for (const entry of entries) {
      if (task.name) entry['gen_ai.task.name'] ??= task.name;
      if (task.mainTaskId) entry['gen_ai.task.main_task.id'] ??= task.mainTaskId;
      // A caller's list (including []) and its matching types form one unit.
      if (entry['gen_ai.task.reference_task_ids'] === undefined && task.referenceTaskIds) {
        entry['gen_ai.task.reference_task_ids'] = task.referenceTaskIds;
        if (task.referenceTaskTypes) entry['gen_ai.task.reference_task_types'] = task.referenceTaskTypes;
      }
    }
  }));
  return copies;
}
