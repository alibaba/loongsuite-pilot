import type { AgentActivityEntry } from '../types/index.js';

/** A provider attempt is independent of the native turn's completion and ACK. */
export function isHermesAuxiliary(entry: AgentActivityEntry): boolean {
  return entry['gen_ai.agent.type'] === 'hermes'
    && entry['agent.hermes.collection'] === 'realtime-v1'
    && typeof entry['hermes.auxiliary_task'] === 'string'
    && !!entry['gen_ai.response.id'];
}
