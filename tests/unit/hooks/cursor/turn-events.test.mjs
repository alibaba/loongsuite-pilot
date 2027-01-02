import { expect, it } from 'vitest';
import { selectTurnEvents } from '../../../../assets/hooks/cursor/turn-events.mjs';
function event(hook_event, generation_id, seconds) {
  return { hook_event, generation_id, conversation_id: 'session', _journal_ts: `2026-11-23T08:00:0${seconds}.000Z` };
}
it('retains a different generation that arrives before its prompt and includes thought aliases', () => {
  const prompt = event('beforeSubmitPrompt', 'old', 0);
  const thought = event('afterAgentThought', 'old-0-abcd', 1);
  const nextTool = event('preToolUse', 'new', 2);
  const stop = event('stop', 'old', 3);
  const snapshot = [prompt, thought, nextTool, stop];
  expect(selectTurnEvents(snapshot, stop)).toEqual([prompt, thought, stop]);
  const nextPrompt = event('beforeSubmitPrompt', 'new', 4);
  const nextStop = event('stop', 'new', 5);
  expect(selectTurnEvents([...snapshot, nextPrompt, nextStop], nextStop)).toEqual([nextTool, nextPrompt, nextStop]);
});
it('uses prompt boundaries when generation IDs are absent', () => {
  const oldPrompt = event('beforeSubmitPrompt', undefined, 0);
  const oldStop = event('stop', undefined, 1);
  const newPrompt = event('beforeSubmitPrompt', undefined, 2);
  const newStop = event('stop', undefined, 3);
  const snapshot = [oldPrompt, oldStop, newPrompt, newStop];
  expect(selectTurnEvents(snapshot, oldStop)).toEqual([oldPrompt, oldStop]);
  expect(selectTurnEvents(snapshot, newStop)).toEqual([newPrompt, newStop]);
});

it('bounds conversation-scoped desktop tools to the matching prompt and stop', () => {
  const prompt = event('beforeSubmitPrompt', 'turn', 1);
  const call = { ...event('preToolUse', 'session', 2), tool_use_id: 'read' };
  const result = { ...event('postToolUse', 'session', 3), tool_use_id: 'read' };
  const stop = event('stop', 'turn', 4);
  const snapshot = [event('preToolUse', 'session', 0), prompt, call, result, stop,
    event('postToolUseFailure', 'session', 5), event('beforeSubmitPrompt', 'next', 6)];
  expect(selectTurnEvents(snapshot, stop)).toEqual([prompt, call, result, stop]);
});

it.each(['postToolUse', 'postToolUseFailure'])('pairs a late desktop %s with the original call', hook => {
  const prompt = event('beforeSubmitPrompt', 'old', 1);
  const call = { ...event('preToolUse', 'session', 2), tool_use_id: 'read' };
  const next = event('beforeSubmitPrompt', 'new', 3);
  const result = { ...event(hook, 'session', 4), tool_use_id: 'read' };
  const stop = event('stop', 'old', 5);
  const end = event('stop', 'new', 6);
  const events = [prompt, call, next, result, stop, end];
  expect(selectTurnEvents(events, stop)).toEqual([prompt, call, result, stop]);
  expect(selectTurnEvents(events, end)).toEqual([next, end]);
  expect(selectTurnEvents([next, result, end], end)).toEqual([next, end]);
});
