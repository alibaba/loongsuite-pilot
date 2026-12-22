import plugin from '../../../assets/plugins/opencode/plugin.mjs';

const hooks = await plugin.server({ directory: process.env.LOONGSUITE_PILOT_DATA_DIR });
let at = Date.now() - 20_000;
const model = { modelID: 'opencode-test-model', providerID: 'openai' };
const event = (type, properties) => hooks.event({ event: { type, properties } });
const part = (sessionID, messageID, part) =>
  event('message.part.updated', { sessionID, time: (at += 10), part: { messageID, ...part } });
const input = (sessionID, agent, text) => hooks['chat.message']({ sessionID, agent }, {
  message: { agent, model }, parts: [{ type: 'text', text }],
});
const step = (sessionID, messageID) => part(sessionID, messageID, { type: 'step-start' });
const stop = (sessionID, id) => event('message.updated', {
  info: { id, role: 'assistant', sessionID, time: { completed: (at += 10) }, ...model,
    tokens: { input: 10, output: 3 } },
});
const done = async (sessionID, id, text = 'synthetic answer') => {
  await part(sessionID, id, { type: 'text', text });
  await stop(sessionID, id);
  await event('session.idle', { sessionID });
};
const tool = (sessionID, callID, name) => ({ sessionID, callID, tool: name });
const before = (sessionID, callID, name, args) => hooks['tool.execute.before'](tool(sessionID, callID, name), { args });
const after = (sessionID, callID, name, result) => hooks['tool.execute.after'](tool(sessionID, callID, name), result);
const running = (sessionID, messageID, callID, name, args, sessionId) => part(sessionID, messageID, {
  type: 'tool', tool: name, callID, state: { status: 'running', time: { start: at - 5 }, input: args,
    ...(sessionId ? { metadata: { sessionId } } : {}) },
});
const delegate = async (parent, mid, call, child, prompt, subagent = 'general') => {
  const args = { prompt, subagent_type: subagent };
  await before(parent, call, 'task', args);
  await running(parent, mid, call, 'task', args, child);
  await running(parent, mid, call, 'task', args, child); // Metadata can be replaced while running.
};
const result = (parent, call, child) => after(parent, call, 'task', {
  output: 'synthetic delivered result', metadata: { sessionId: child },
});

await input('ses_parent', 'build', 'parent work');
await step('ses_parent', 'msg_root');
await delegate('ses_parent', 'msg_root', 'shared_call', 'ses_child', 'first child work');
await delegate('ses_parent', 'msg_root', 'sibling_call', 'ses_sibling', 'parallel sibling work');
await input('ses_child', 'general', 'first child work');
await step('ses_child', 'msg_child');
await delegate('ses_child', 'msg_child', 'nested_call', 'ses_grandchild', 'nested work', 'explore');
await input('ses_grandchild', 'explore', 'nested work');
await step('ses_grandchild', 'msg_grandchild');
await done('ses_grandchild', 'msg_grandchild');
await result('ses_child', 'nested_call', 'ses_grandchild');
await stop('ses_child', 'msg_child');
await step('ses_child', 'msg_child_final');
await done('ses_child', 'msg_child_final');
await result('ses_parent', 'shared_call', 'ses_child');

await input('ses_sibling', 'general', 'parallel sibling work');
await step('ses_sibling', 'msg_sibling');
await done('ses_sibling', 'msg_sibling');
await result('ses_parent', 'sibling_call', 'ses_sibling');

for (const [id, status, afterShape, payload] of [
  ['hard_timeout', 'error', null, 'MCP error -32001: Request timed out'],
  ['server_error', 'completed', { isError: true, content: [{ type: 'text', text: 'private server result' }] }, 'server request failed'],
  ['mentions_timeout', 'completed', { isError: false, content: [{ type: 'text', text: 'timeout setting: 10' }] }, 'timeout setting: 10'],
]) {
  await before('ses_parent', id, 'probe', {});
  await running('ses_parent', 'msg_root', id, 'probe', {});
  if (afterShape) await after('ses_parent', id, 'probe', afterShape);
  await part('ses_parent', 'msg_root', {
    type: 'tool', tool: 'probe', callID: id,
    state: { status, [status === 'error' ? 'error' : 'output']: payload, time: { start: at - 15, end: at } },
  });
}
await stop('ses_parent', 'msg_root');
await step('ses_parent', 'msg_root_final');
await done('ses_parent', 'msg_root_final');

await input('ses_parent', 'build', 'reuse child session');
await step('ses_parent', 'msg_root_reuse');
await delegate('ses_parent', 'msg_root_reuse', 'shared_call', 'ses_child', 'second child work');
await input('ses_child', 'general', 'second child work');
await step('ses_child', 'msg_child_reuse');
await done('ses_child', 'msg_child_reuse');
await result('ses_parent', 'shared_call', 'ses_child');
await stop('ses_parent', 'msg_root_reuse');
await step('ses_parent', 'msg_root_reuse_final');
await done('ses_parent', 'msg_root_reuse_final');

// An independent user input (even with identical text) must not get a stale
// incoming invocation after the native task already returned.
await input('ses_child', 'general', 'second child work');
await step('ses_child', 'msg_independent');
await done('ses_child', 'msg_independent');
