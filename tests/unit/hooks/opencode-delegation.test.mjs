import { describe, expect, it } from 'vitest';
import { createDelegations, createTask } from '../../../assets/plugins/opencode/delegation.mjs';

const task = (id, prompt = 'delegated work', session = 'ses_parent') => createTask({
  'event.name': 'tool.call',
  'gen_ai.session.id': session,
  'gen_ai.turn.id': `${session}:turn`,
  'gen_ai.tool.name': 'task',
  'gen_ai.tool.call.id': id,
  trace_id: 'a'.repeat(32),
}, { prompt, subagent_type: 'general' });

describe('OpenCode native delegation association', () => {
  it('does not choose one of multiple equivalent pending deliveries', () => {
    const audit = [];
    const links = createDelegations(row => audit.push(row));
    links.offer(task('first'), 'ses_child');
    links.offer(task('second'), 'ses_child');
    expect(links.accept('ses_child', 'delegated work', 'general')).toBeUndefined();
    expect(links.accept('ses_child', 'delegated work', 'general')).toBeUndefined();
    expect(audit).toEqual([]);
  });

  it('does not attach direct inputs or stale, contradictory and self-targeting offers', () => {
    const links = createDelegations(() => {});
    const expired = task('first');
    links.offer(expired, 'ses_child', {}, 1000);
    expect(links.accept('ses_child', 'delegated work', 'general', 92_000)).toBeUndefined();
    const conflict = task('second');
    links.offer(conflict, 'ses_child');
    links.offer(conflict, 'ses_other_child');
    expect(links.accept('ses_child', 'delegated work', 'general')).toBeUndefined();
    const next = task('third');
    links.offer(next, 'ses_parent');
    expect(links.accept('ses_parent', 'delegated work', 'general')).toBeUndefined();
    links.offer(next, 'ses_child');
    expect(links.accept('ses_child', 'autonomous input', 'general')).toBeUndefined();
    expect(links.accept('ses_child', 'delegated work', 'general')).toBe(next);
    expect(links.accept('ses_child', 'delegated work', 'general')).toBeUndefined();
  });

  it('deduplicates explicit dispatch failure without treating acceptance as a result', () => {
    const audit = [];
    const links = createDelegations(row => audit.push(row));
    const failed = task('failed');
    links.complete(failed, { 'tool.result.status': 'failure' });
    links.complete(failed, { 'tool.result.status': 'failure' });
    expect(audit.map(row => row['event.name'])).toEqual(['gen_ai.agent.invoke', 'gen_ai.agent.result']);
    expect(audit[1]['gen_ai.agent.invocation.id']).toBe(audit[0]['gen_ai.agent.invocation.id']);
    const accepted = task('accepted');
    links.offer(accepted, 'ses_child');
    links.confirm(accepted);
    expect(audit).toHaveLength(3);
    expect(audit[2]['event.name']).toBe('gen_ai.agent.invoke');
    expect(audit[2]['agent.opencode.peer.session.id']).toBe('ses_child');
  });

  it('does not overwrite a bound inbox ID or attach another input after cancellation', () => {
    const audit = [];
    const links = createDelegations(row => audit.push(row));
    links.offer(task('ambiguous'), 'ses_child');
    links.bindInbox('ses_child', 'msg_one', 'delegated work');
    links.bindInbox('ses_child', 'msg_two', 'delegated work');
    expect(links.consumeInbox('ses_child', 'msg_one', true)).toBeUndefined();
    expect(links.consumeInbox('ses_child', 'msg_two', true)).toBeUndefined();
    links.offer(task('cancelled'), 'ses_child');
    links.bindInbox('ses_child', 'msg_cancelled', 'delegated work');
    links.consumeInbox('ses_child', 'msg_cancelled', false);
    links.bindInbox('ses_child', 'msg_after', 'delegated work');
    expect(links.consumeInbox('ses_child', 'msg_after', true)).toBeUndefined();
    expect(audit).toEqual([]);
  });
});
