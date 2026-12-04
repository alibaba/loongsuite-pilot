// Exercise the actual SDK-registered extension on both sides of apply_policy.
import fs from 'node:fs';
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
let sessionId = 'pi-sdk-privacy-fixture';
let entries = [];
const context = {
  cwd: path.dirname(process.argv[2]),
  model: { id: 'sdk-fixture', provider: 'fixture' },
  sessionManager: {
    getSessionId: () => sessionId,
    getHeader: () => ({ type: 'session', id: sessionId }),
    getEntries: () => entries,
  },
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

async function parkAppend(stage) {
  const originalWrite = fs.writeFileSync;
  const release = path.join(process.argv[3], `release-${stage}`);
  let parked = false;
  fs.writeFileSync = (file, data, ...args) => {
    if (typeof file === 'number' && typeof data === 'string' && data.includes(`before-fence-${stage}`)) {
      // The raw writer has the SQLite gate and has already checked policy.
      fs.writeSync(1, 'append-parked\n');
      parked = true;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const deadline = performance.now() + 10_000;
      while (!fs.existsSync(release) && performance.now() < deadline) Atomics.wait(wait, 0, 0, 5);
      if (!fs.existsSync(release)) throw new Error('append was not released by test');
    }
    return originalWrite(file, data, ...args);
  };
  try {
    await call(stage, `before-fence-${stage}`);
    if (!parked) throw new Error('did not reach the real append');
  } finally {
    fs.writeFileSync = originalWrite;
  }
}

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
  } else if (['fresh-new', 'fresh-startup', 'startup-resume'].includes(stage)) {
    sessionId = stage;
    const old = stage === 'startup-resume';
    entries = old ? [{ type: 'message' }] : [{ type: 'model_change' }];
    await emit('session_start', { reason: stage === 'fresh-new' ? 'new' : 'startup' });
    await begin(stage);
    await emit('context', {
      messages: [...(old ? [user('pi-private-resumed-history')] : []), user(stage)],
    });
  } else if (stage === 'busy' || stage === 'drain' || stage === 'clear') {
    await parkAppend(stage);
  } else if (stage === 'after-clear') {
    await call('after-clear-call', 'pi-private-after-clear');
  } else {
    throw new Error('unknown test stage');
  }
  process.stdout.write(`${stage}\n`);
}
