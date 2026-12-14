// SPDX-License-Identifier: Apache-2.0
// A dedicated JSON envelope keeps commas, unicode and repeated references intact.
// Optional name and types are opt-ins at the producer, never inferred from a prompt.
const valid = value => typeof value === 'string' && value.length <= 512 && !!value.trim();
const ID = 'gen_ai.task.id';
const NAME = 'gen_ai.task.name';
const MAIN = 'gen_ai.task.main_task.id';
const REFS = 'gen_ai.task.reference_task_ids';
const TYPES = 'gen_ai.task.reference_task_types';

export function taskAttributes(fields) {
  if (!valid(fields?.[ID])) return {};
  const result = { [ID]: fields[ID] };
  for (const key of [NAME, MAIN, 'autowonder.tenant.id', 'autowonder.task.type']) {
    if (valid(fields[key])) result[key] = fields[key];
  }
  const ids = fields[REFS];
  const types = fields[TYPES];
  if (Array.isArray(ids) && ids.length <= 128 && ids.every(valid)) {
    result[REFS] = ids;
    if (ids.length && Array.isArray(types) && types.length === ids.length &&
        types.every(value => value === '' || valid(value)) && types.some(valid)) {
      result[TYPES] = types;
    }
  }
  return result;
}

export function parseTaskContext(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 16384) return {};
  try {
    return taskAttributes(JSON.parse(raw));
  } catch {
    return {};
  }
}
