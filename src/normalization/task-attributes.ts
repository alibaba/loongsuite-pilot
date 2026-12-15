import type { AgentActivityEntry } from '../types/index.js';

/** Keep these exact hook keys in sync with assets/hooks/shared/resource-context.mjs. */
export const TASK_SPAN_KEYS = ['gen_ai.task.id', 'gen_ai.task.name'];
export const MULTICA_WORKSPACE_FIELD = 'agent.pilot.multica.workspace.id';
export type ResolveTaskName = (workspace: string, id: string) => Promise<string | undefined>;

/** Resolve once per invocation before the turn fans out to OTLP destinations.
 * Never mutate records shared with the event log or replay journal. */
export async function prepareTaskAttributes(
  records: AgentActivityEntry[],
  resolve?: ResolveTaskName,
): Promise<AgentActivityEntry[]> {
  if (!records.some(r => r[MULTICA_WORKSPACE_FIELD] !== undefined)) return records;
  const groups = new Map<string, { name: Promise<string | undefined>; entries: AgentActivityEntry[] }>();
  const copies = records.map(record => {
    if (record[MULTICA_WORKSPACE_FIELD] === undefined) return record;
    const workspace = record[MULTICA_WORKSPACE_FIELD];
    const copy: AgentActivityEntry = { ...record };
    delete copy[MULTICA_WORKSPACE_FIELD];
    const id = copy['gen_ai.task.id'];
    if (resolve && typeof workspace === 'string' && typeof id === 'string' && !copy['gen_ai.task.name']) {
      // A length prefix keeps IDs unambiguous even when either string contains delimiters.
      const key = `${workspace.length}:${workspace}${id}`;
      let group = groups.get(key);
      if (!group) {
        group = { name: resolve(workspace, id).catch(() => undefined), entries: [] };
        groups.set(key, group);
      }
      group.entries.push(copy);
    }
    return copy;
  });
  for (const group of groups.values()) {
    const name = await group.name;
    if (name) for (const copy of group.entries) copy['gen_ai.task.name'] = name;
  }
  return copies;
}
