import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';

test.each(['claude-code', 'qwen-code-cli'])('%s finds Multica config in its installed data directory', (agent) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multica-installed-'));
  try {
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'custom pilot');
    const hooks = path.join(dataDir, 'hooks');
    fs.mkdirSync(home);
    fs.cpSync(new URL('../../assets/hooks/', import.meta.url), hooks, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ pipeline: { multica: { mode: 'on' } } }));
    const off = path.join(root, 'off.json');
    fs.writeFileSync(off, JSON.stringify({ pipeline: { multica: { mode: 'off' } } }));

    const windows = process.platform === 'win32';
    const wrapper = path.join(hooks, `${agent}-loongsuite-pilot-hook.${windows ? 'ps1' : 'sh'}`);
    const args = windows ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper] : [wrapper];
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, MULTICA_TASK_ID: 'native-task', MULTICA_TASK_NAME: 'Daily check',
    };
    const messages = agent === 'claude-code'
      ? [{ role: 'user', content: 'hello' }, { role: 'assistant', id: 'msg', content: [{ type: 'text', text: 'hi' }] }]
      : [{ role: 'user', parts: [{ text: 'hello' }] }, { role: 'model', parts: [{ text: 'hi' }] }];
    for (const session of ['installed', 'explicit-off']) {
      const transcript = path.join(root, `${session}.jsonl`);
      fs.writeFileSync(transcript, messages.map((message, i) => JSON.stringify({
        uuid: `msg-${i}`, sessionId: session, timestamp: `2026-01-01T00:00:0${i}Z`,
        type: i === 0 ? 'user' : 'assistant', message,
      })).join('\n') + '\n');
      const result = spawnSync(windows ? 'powershell.exe' : 'bash', [...args, 'stop'], {
        env: session === 'installed' ? env : { ...env, AGENT_DATA_COLLECTION_CONFIG: off },
        input: JSON.stringify({ session_id: session, transcript_path: transcript, stop_reason: 'end_turn' }),
        encoding: 'utf8', timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const logs = path.join(dataDir, 'logs', agent);
      const events = fs.readdirSync(logs).filter(name => name.endsWith('.jsonl'))
        .flatMap(name => fs.readFileSync(path.join(logs, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      const response = events.find(e => e['event.name'] === 'llm.response' && e['gen_ai.session.id'] === session);
      expect(response).toBeDefined();
      expect(response['gen_ai.task.id']).toBe(session === 'installed' ? 'native-task' : undefined);
      expect(response['gen_ai.task.name']).toBe(session === 'installed' ? 'Daily check' : undefined);
      expect(response['multica.task.id']).toBeUndefined();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
