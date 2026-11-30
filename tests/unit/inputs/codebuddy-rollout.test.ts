import { expect, it } from 'vitest';
import { parseCodeBuddyRollout } from '../../../src/inputs/codebuddy-ide/codebuddy-rollout-source.js';
import { buildCodeBuddyEvents } from '../../../src/inputs/codebuddy-ide/codebuddy-events.js';
import { answer, at, call, childReq, childRows, end, jsonl, llm, result, rootReq, rootRows, rootSession, user } from '../../fixtures/codebuddy-rollout.js';

it('uses the exact terminal, folds duplicated per-call usage by native model step and matches parallel tool results', () => {
  const rows = [user(), call('a', 'Read', at + 100), call('b', 'Read', at + 110),
    { ...result('b', 'Read', at + 79), status: 'incomplete', providerData: { ...llm('step-1', 11, 3), toolResult: { error: 'fixture missing' } } },
    { ...result('a', 'Read', at + 260), output: { type: 'text', text: 'file content\n<system-reminder>DO NOT EXPORT</system-reminder>' },
      providerData: { ...llm('step-1', 11, 3), toolResult: { content: 'file content' } } },
    answer('ans', at + 390)];
  expect(parseCodeBuddyRollout(jsonl(rows), rootReq, rootSession)).toBeUndefined();
  expect(parseCodeBuddyRollout(jsonl([...rows.slice(0, 4), ...rows.slice(5), end()]), rootReq, rootSession)).toBeUndefined();
  const a = parseCodeBuddyRollout(jsonl([...rows, end(), user('another', rootSession, at + 900)]), rootReq, rootSession)!;
  const e = buildCodeBuddyEvents(a.session, 'fixture', a.turn, a.messages, a.evidence, at + 1000);
  expect(e.filter(r => r['event.name'] === 'llm.response').map(r => r['gen_ai.usage.input_tokens'])).toEqual([11, 17]);
  expect(e.filter(r => r['event.name'] === 'tool.result').map(r => [r['gen_ai.tool.call.id'], r['tool.result.status']])).toEqual([['a', 'success'], ['b', 'failure']]);
  expect(e.filter(r => r['gen_ai.tool.call.id'] === 'b').map(r => [r.time_unix_nano, r['gen_ai.tool.call.duration']]))
    .toEqual(Array.from({ length: 2 }, () => [String(BigInt(at + 79) * 1_000_000n), undefined]));
  expect(e[0]['gen_ai.request.model']).toBe('test-request-model');
  expect(e[1]['gen_ai.response.model']).toBe('test-response-model');
  expect(JSON.stringify(e)).toContain('root probe prompt');
  expect(JSON.stringify(e)).toContain('file content');
  expect(JSON.stringify(e)).not.toContain('DO NOT EXPORT');
  expect(e.every(r => r['gen_ai.response.time_to_first_token'] === undefined)).toBe(true);
});

it('keeps cancellation before a provider record without turning the synthetic runtime marker into model output', () => {
  const c = parseCodeBuddyRollout(jsonl([user(), { ...answer('marker', at + 20, llm('not-a-step', 0, 0), 'do not emit'),
    providerData: { conversationRequestId: rootReq, skipRun: true }, status: 'incomplete' }, end(rootReq, at + 25, 'cancelled')]), rootReq, rootSession)!;
  const rows = buildCodeBuddyEvents(c.session, 'fixture', c.turn, c.messages, c.evidence, at + 50, true);
  expect(rows.map(e => [e['event.name'], e['gen_ai.turn.start'], e['gen_ai.turn.end']])).toEqual([['other', true, undefined], ['other', undefined, true]]);
  expect(rows[1]['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
  expect(JSON.stringify(rows)).not.toMatch(/do not emit|usage|not-a-step/);
});

it('authenticates the actual child file, root and model terminal rather than matching a nearby Agent name', () => {
  const root = parseCodeBuddyRollout(jsonl(rootRows), rootReq, rootSession)!;
  const child = root.delegations[0];
  expect(parseCodeBuddyRollout(jsonl(childRows), childReq, undefined, child, 'wrong-root')).toBeUndefined();
  expect(parseCodeBuddyRollout(jsonl(childRows.slice(0, -1)), childReq, undefined, child, rootReq)).toBeUndefined();
  expect(parseCodeBuddyRollout(jsonl(childRows), childReq, undefined, child, rootReq)?.session).not.toBe(rootSession);
  const received = structuredClone(rootRows[2]) as typeof import('../../fixtures/codebuddy-rollout.js').attachedCallResult;
  received.providerData.toolResult.subAgent.descriptor.mode = 'background';
  expect(parseCodeBuddyRollout(jsonl([rootRows[0], rootRows[1], received, ...rootRows.slice(3)]), rootReq, rootSession)?.delegations).toEqual([]);
});
