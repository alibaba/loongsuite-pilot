import { describe, expect, it } from 'vitest';
import { buildCanonicalHookEntry } from '../../../../src/inputs/base/canonical-hook-record.js';
import { INVOCATION_ATTRIBUTES_FIELD, INVOCATION_MESSAGE_ID_FIELD } from '../../../../assets/hooks/shared/invocation-attributes.mjs';

describe('canonical producer invocation snapshot', () => {
  it('does not expose the carrier and projects it only when the adapter opts in', () => {
    const record = {
      'event.name': 'other', 'gen_ai.agent.type': 'fixture', 'user.id': 'native',
      [INVOCATION_ATTRIBUTES_FIELD]: { 'memory.user_id': ' tenant:user,甲 ', 'memory.attempt': 1, 'memory.enabled': false },
      'memory.user_id': 'legacy',
    };
    expect(buildCanonicalHookEntry(record, 'fixture')).not.toHaveProperty('memory.attempt');
    const entry = buildCanonicalHookEntry(record, 'fixture', undefined, {
      preserveInvocationAttributes: true, preserveSafeCustomTopLevelFields: true,
    });
    expect(entry).toMatchObject({ 'user.id': 'native', 'memory.user_id': ' tenant:user,甲 ',
      'memory.attempt': 1, 'memory.enabled': false });
    expect(entry).not.toHaveProperty(INVOCATION_ATTRIBUTES_FIELD);
  });

  it('applies a real user message capsule before unmarked legacy defaults', () => {
    const attr = { 'memory.user_id': 'native-user', 'memory.enabled': false };
    const id = '4d9268e2-0daf-4e3e-acf5-d67df601a9a7~pilot-v1~' +
      Buffer.from(JSON.stringify(attr)).toString('base64url');
    const record = {
      'event.name': 'other', 'gen_ai.agent.type': 'qoder-cli', 'user.id': 'managed-user',
      'memory.user_id': 'ambient-default', 'memory.other': 'unrelated',
      [INVOCATION_MESSAGE_ID_FIELD]: id,
    };
    const entry = buildCanonicalHookEntry(record, 'qoder-cli', undefined, {
      preserveNativeMessageInvocationAttributes: true, preserveSafeCustomTopLevelFields: true,
    });
    expect(entry).toMatchObject({ ...attr, 'user.id': 'managed-user', 'memory.other': 'unrelated' });
    expect(JSON.stringify(entry)).not.toContain('~pilot-v1~');
  });
});
