import { describe, expect, it } from 'vitest';
import {
  INVOCATION_ATTRIBUTES_FIELD,
  opaqueIdentityWithEmbeddedRequestId,
  parseInvocationAttributes,
  projectInvocationAttributes,
  readNativeIdInvocationAttributes,
} from '../../../../assets/hooks/shared/invocation-attributes.mjs';

describe('native invocation attributes', () => {
  it('snapshots JSON scalars with exact values and accepts explicit absence', () => {
    const source = { 'memory.user_id': ' 用户,甲=1 ', 'business.attempt': 2, 'business.enabled': false };
    const snapshot = parseInvocationAttributes(source);
    source['memory.user_id'] = 'changed';
    expect(snapshot).toEqual({ 'memory.user_id': ' 用户,甲=1 ', 'business.attempt': 2, 'business.enabled': false });
    expect(parseInvocationAttributes({})).toEqual({});
  });

  it.each([
    [], null, { 'tool.name': 'override' }, { 'User.Id': 'override' }, { 'service.name': 'override' },
    { 'gen_ai.session.id': 'override' }, { parent_span_id: 'override' }, { 'billing.apiKey': 'blocked' },
    { 'tags.password': 'blocked' }, { [INVOCATION_ATTRIBUTES_FIELD]: 'not a field' },
    JSON.parse('{"__proto__":"blocked"}'), { constructor: 'blocked' }, { 'memory.a': ['not scalar'] },
    { 'memory.a': NaN }, { 'memory.a': 2 ** 53 }, { 'memory.a': 'a'.repeat(513) },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['a'+i, 1])),
    Object.fromEntries(Array.from({ length: 24 }, (_, i) => ['a'+i, '中'.repeat(511)])),
  ].map(input => ({ input })))('rejects inadmissible map $input', ({ input }) => {
    expect(() => parseInvocationAttributes(input)).toThrow();
  });

  it('drops the entire malformed group and cannot overwrite a native field', () => {
    const event = { 'agentcore.task_id': 'native' };
    projectInvocationAttributes(event, { 'agentcore.task_id': 'changed', 'memory.enabled': false });
    projectInvocationAttributes(event, { 'memory.a': 'valid', 'trace_id': 'invalid' });
    expect(JSON.parse(JSON.stringify(event))).toEqual({ 'agentcore.task_id': 'native', 'memory.enabled': false });
  });
});

describe('versioned native request ID', () => {
  const prefix = 'b25cc1b3-264a-4433-a2e8-e5be447eebfe';
  const id = payload => prefix + '~pilot-v1~' + Buffer.from(JSON.stringify(payload)).toString('base64url');

  it('accepts a bounded typed object without conflating distinct native IDs', () => {
    const a = { 'memory.user_id': 'tenant:甲,1', 'app.tries': 2, 'app.enabled': false };
    const first = readNativeIdInvocationAttributes(id(a));
    expect(first).toMatchObject({ id: expect.stringMatching(/^pilot-[0-9a-f]{64}$/), attributes: a });
    expect(readNativeIdInvocationAttributes(id(a))).toEqual(first);
    expect(readNativeIdInvocationAttributes(id({ ...a, 'app.enabled': true })).id).not.toBe(first.id);
    expect(readNativeIdInvocationAttributes(prefix)).toBeUndefined();
    expect(readNativeIdInvocationAttributes('message:' + id(a))).toBeUndefined();
  });

  it.each([
    ['opencode-message', 'msg_0123456789abAB12CD34EF56GH', 'mimo-message'],
    ['mimo-message', 'msg_g0123456789abcdef0123456789', 'opencode-message'],
  ])('decodes only the verified %s base ID syntax', (format, nativeId, otherFormat) => {
    const attributes = { 'memory.user_id': 'tenant:a', 'app.cached': false };
    const value = nativeId + '~pilot-v1~' + Buffer.from(JSON.stringify(attributes)).toString('base64url');
    expect(readNativeIdInvocationAttributes(value, format)?.attributes).toEqual(attributes);
    expect(readNativeIdInvocationAttributes(value, otherFormat)).toBeUndefined();
    expect(readNativeIdInvocationAttributes(value)).toBeUndefined();
    expect(readNativeIdInvocationAttributes(value, 'constructor')).toBeUndefined();
  });

  it('uses the same alias for a derived identity and its parent reference', () => {
    const a = 'hermes-session:' + id({ 'memory.user_id': 'tenant:a' }) + ':00000000';
    const b = 'hermes-session:' + id({ 'memory.user_id': 'tenant:b' }) + ':00000000';
    expect(opaqueIdentityWithEmbeddedRequestId(a)).toMatch(/^pilot-[0-9a-f]{64}$/);
    expect(opaqueIdentityWithEmbeddedRequestId(a)).not.toBe(opaqueIdentityWithEmbeddedRequestId(b));
    expect(opaqueIdentityWithEmbeddedRequestId('session:' + prefix)).toBe('session:' + prefix);
    expect(opaqueIdentityWithEmbeddedRequestId('session:not-an-id~pilot-v1~e30')).toBe('session:not-an-id~pilot-v1~e30');
  });

  it.each([
    id(null), id({ 'memory.user_id': 'valid', 'trace_id': 'cannot override' }),
    prefix + '~pilot-v1~' + 'a'.repeat(2049), prefix + '~pilot-v1~_w',
    prefix + '~pilot-v1~e30=', prefix + '~pilot-v1~e31',
  ])('ignores malformed values while still making the ID opaque', value => {
    expect(readNativeIdInvocationAttributes(value)).toEqual({ id: expect.stringMatching(/^pilot-[0-9a-f]{64}$/) });
  });
});
