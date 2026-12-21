import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HookManager } from '../../../src/hooks/hook-manager.ts';

const processor = fileURLToPath(new URL('../../../assets/hooks/qoder-hook-processor.mjs', import.meta.url));
let dataDir;
beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-thin-hook-')); });
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function sources(agentId) {
  const root = path.join(dataDir, 'state/qoder-transcripts', agentId, 'sources');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map(name => path.join(root, name));
}

describe('Qoder thin installed entry point', () => {
  it.each(['qoder', 'qoder-cn'])('reads the installed Multica config when only the task ID is supplied (%s)', agentId => {
    const home = path.join(dataDir, 'home');
    const hooks = path.join(dataDir, 'hooks');
    fs.mkdirSync(home);
    fs.cpSync(path.dirname(processor), hooks, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ pipeline: { multica: { mode: 'on' } } }));
    const windows = process.platform === 'win32';
    const wrapper = path.join(hooks, `${agentId.replace('-', '')}-loongsuite-pilot-hook.${windows ? 'ps1' : 'sh'}`);
    const args = windows ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper] : [wrapper];
    const result = spawnSync(windows ? 'powershell.exe' : 'bash', args, {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'session', transcript_path: path.join(home, 'turn.jsonl') }),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, MULTICA_TASK_ID: 'task-a' },
      encoding: 'utf8', timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const found = sources(agentId);
    expect(found).toHaveLength(1);
    const wakeup = JSON.parse(fs.readFileSync(path.join(found[0], 'source.json'), 'utf8'));
    expect(wakeup.spanAttributes['gen_ai.task.id']).toBe('task-a');
  });

  it.each(['qoder', 'qoder-cn'])('never opens transcript content or forks retry workers (%s)', agentId => {
    const transcript = path.join(dataDir, 'large.jsonl');
    fs.writeFileSync(transcript, '');
    fs.truncateSync(transcript, 128 * 1024 * 1024);
    const preload = path.join(dataDir, 'guard.mjs');
    fs.writeFileSync(preload, `
      import fs from 'node:fs';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const read = fs.readFileSync;
      fs.readFileSync = function(file, ...args) {
        if (file === process.env.TEST_TRANSCRIPT) throw new Error('transcript body opened by Hook');
        return read.call(this, file, ...args);
      };
      cp.spawn = () => { throw new Error('child process created by Hook'); };
      syncBuiltinESMExports();
    `);
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
      const result = spawnSync(process.execPath, ['--import', preload, processor, '--agent-id', agentId], {
        input: JSON.stringify({ hook_event_name: event, session_id: 'session/../safe', transcript_path: transcript }),
        env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir, TEST_TRANSCRIPT: transcript },
        encoding: 'utf8', timeout: 3000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('{}');
    }
    const found = sources(agentId);
    expect(found).toHaveLength(1);
    const source = JSON.parse(fs.readFileSync(path.join(found[0], 'source.json'), 'utf8'));
    expect(source.sessionId).toBe('session/../safe');
    expect(source.observedSize).toBe(128 * 1024 * 1024);
    const events = fs.readdirSync(path.join(found[0], 'events')).filter(name => name.endsWith('.json'));
    expect(events).toHaveLength(4);
    expect(events.map(name => JSON.parse(fs.readFileSync(path.join(found[0], 'events', name), 'utf8')).event).sort())
      .toEqual(['PostToolUse', 'PreToolUse', 'Stop', 'UserPromptSubmit']);
  });

  it.each([
    ['main', {}, true],
    ['desktop', { parent_business_info: { product: 'app' } }, false],
    ['sidechain', { agent_id: 'child' }, false],
  ])('scopes the shared JSON attributes to the main CLI invocation (%s)', (_, extra, isMain) => {
    const task = { 'gen_ai.task.id': '103', 'gen_ai.task.name': 'a,b=c',
      'gen_ai.task.reference_task_ids': ['101', '101'], 'autowonder.tenant.id': '7' };
    const result = spawnSync(process.execPath, [processor, '--agent-id', 'qoder'], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'session',
        transcript_path: path.join(dataDir, 'turn.jsonl'), ...extra }),
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir, QODER_CONFIG_DIR: dataDir,
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify({ ...task, 'project.label': 'keep' }) },
      encoding: 'utf8', timeout: 3000,
    });
    expect(result.status, result.stderr).toBe(0);
    // A sidechain can also trigger discovery of the parent transcript.
    const source = sources('qoder')
      .map(dir => JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8')))
      .find(record => record.subagentId === extra.agent_id);
    expect(source.spanAttributes).toEqual({
      'project.label': 'keep', 'agent.pilot.invocation.span_keys': ['project.label'],
      ...(isMain ? task : {}),
    });
    expect(source.qoderConfigDir).toBe(isMain ? dataDir : undefined);
  });

  it('keeps the ordinary wakeup and task ID if UTF-8 references exceed the byte budget', () => {
    const result = spawnSync(process.execPath, [processor, '--agent-id', 'qoder'], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'session',
        transcript_path: path.join(dataDir, 'turn.jsonl') }),
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir,
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify({
          'gen_ai.task.id': '103', 'gen_ai.task.reference_task_ids': Array(32).fill('测'.repeat(200)),
          'gen_ai.task.reference_task_types': Array(32).fill('depends_on'),
        }) },
      encoding: 'utf8', timeout: 3000,
    });
    expect(result.status, result.stderr).toBe(0);
    const source = JSON.parse(fs.readFileSync(path.join(sources('qoder')[0], 'source.json'), 'utf8'));
    expect(source.spanAttributes).toEqual({ 'gen_ai.task.id': '103' });
  });

  it('coalesces duplicate wakeups at one file watermark without dropping distinct event facts', () => {
    const transcript = path.join(dataDir, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"type":"last-prompt"}\n');
    for (let index = 0; index < 8; index++) {
      const result = spawnSync(process.execPath, [processor, '--agent-id', 'qoder-cn'], {
        input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'same', transcript_path: transcript }),
        env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 3000,
      });
      expect(result.status).toBe(0);
    }
    const found = sources('qoder-cn');
    expect(found).toHaveLength(1);
    expect(fs.readdirSync(path.join(found[0], 'events')).filter(name => name.endsWith('.json'))).toHaveLength(1);
  });

  it('deploys exactly the end events whose witness the collector reads', () => {
    const definition = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../agents.d/qoder.json', import.meta.url)), 'utf8'));
    const END_EVENTS = ['Stop', 'StopFailure', 'QueryEnd', 'SessionEnd'];
    const built = HookManager.buildQoderCliHooks(dataDir).map(def => def.hookJsonPath.at(-1));
    expect(built, 'buildQoderCliHooks').toEqual(END_EVENTS);
    expect(definition.hook.events.filter(name => END_EVENTS.includes(name)), 'agents.d/qoder.json')
      .toEqual(END_EVENTS);
    // The definition channel owns the delegation pair on top of the terminal witnesses.
    expect(definition.hook.events.filter(name => !END_EVENTS.includes(name)))
      .toEqual(['SubagentStart', 'SubagentStop']);
    // A prompt-time notice makes the collector treat the closed prefix as unreadable history,
    // which is exactly how a crashed Turn with no reply ever loses its ending. The collector
    // reads no witness from it, so it stays registered only on the interceptor.
    expect(definition.hook.events).not.toContain('UserPromptSubmit');
    expect(definition.hook.interceptor.events).toContain('UserPromptSubmit');
  });

  it('keeps the owning request id and the outcome on a terminal notice', () => {
    const transcript = path.join(dataDir, 'terminal.jsonl');
    fs.writeFileSync(transcript, '{"type":"user","uuid":"u"}\n{"type":"last-prompt"}\n');
    const publish = payload => {
      const result = spawnSync(process.execPath, [processor, '--agent-id', 'qoder'], {
        input: JSON.stringify({ session_id: 'terminal-owner', transcript_path: transcript, ...payload }),
        env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 3_000,
      });
      expect(result.status, result.stderr).toBe(0);
    };
    // Stop names its request as parent_request_set_id; QueryEnd as request_set_id, and the
    // same request can end in different ways, so each outcome needs its own notice.
    publish({ hook_event_name: 'Stop', parent_request_set_id: 'request-one' });
    publish({ hook_event_name: 'QueryEnd', request_set_id: 'request-one', reason: 'abort' });
    publish({ hook_event_name: 'QueryEnd', request_set_id: 'request-one', reason: 'end_turn' });
    const directory = path.join(sources('qoder')[0], 'events');
    const notices = fs.readdirSync(directory).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')));
    expect(notices.map(notice => [notice.event, notice.requestSetId, notice.reason].join('|')).sort())
      .toEqual(['QueryEnd|request-one|abort', 'QueryEnd|request-one|end_turn', 'Stop|request-one|']);
    expect(notices.every(notice => notice.observedSize === fs.statSync(transcript).size)).toBe(true);
    publish({ hook_event_name: 'SubagentStop', agent_id: 'worker', parent_request_set_id: 'request-one' });
    const child = sources('qoder').map(dir => JSON.parse(fs.readFileSync(path.join(dir, 'source.json'), 'utf8')))
      .find(source => source.subagentId === 'worker');
    expect(child.event).toBe('SubagentStop');
    expect(child.requestSetId).toBeUndefined();
  });
});
