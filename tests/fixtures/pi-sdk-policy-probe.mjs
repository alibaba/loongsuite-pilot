// Exercise the actual SDK-registered extension on both sides of apply_policy.
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const fixedClock = Date.now();
Date.now = () => fixedClock;
const { default: install } = await import(pathToFileURL(process.argv[2]));
const handlers = new Map();
install({
  on: (name, handler) => handlers.set(name, handler),
  getActiveTools: () => [],
  getAllTools: () => [],
});
const context = {
  cwd: path.dirname(process.argv[2]),
  model: { id: 'sdk-fixture', provider: 'fixture' },
  sessionManager: { getSessionId: () => 'pi-sdk-privacy-fixture' },
};
const emit = async (name, payload) => handlers.get(name)(payload, context);
const begin = async prompt => {
  await emit('before_agent_start', { prompt });
  await emit('turn_start', { turnIndex: 0, timestamp: fixedClock });
};
const user = content => ({ role: 'user', content });
const call = (id, body) => emit('tool_execution_start', {
  toolCallId: id, toolName: 'read', args: { path: body },
});

for await (const stage of readline.createInterface({ input: process.stdin })) {
  if (stage === 'warm') {
    await emit('session_start', { reason: 'start' });
    await begin('capture-before');
    await emit('context', { messages: [user('capture-before')] });
  } else if (stage === 'off') {
    await call('after-revoke', 'pi-private-argument');
    await emit('tool_execution_end', {
      toolCallId: 'after-revoke', toolName: 'read', result: 'pi-private-result',
    });
    await emit('message_end', { message: {
      role: 'assistant', content: 'pi-private-assistant', usage: { input: 5, output: 7 },
    } });
  } else if (stage === 'on') {
    await begin('fresh-after-reenable');
    await emit('context', {
      messages: [user('pi-private-prompt'), { role: 'assistant', content: 'pi-private-assistant' },
        user('fresh-after-reenable')],
    });
  } else if (stage === 'unseen-blackout') {
    await call('after-unseen-blackout', 'pi-private-unseen-blackout');
  } else {
    throw new Error('unknown test stage');
  }
  process.stdout.write(`${stage}\n`);
}
