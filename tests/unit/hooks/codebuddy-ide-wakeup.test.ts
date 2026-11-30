import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const assets = path.join(root, 'assets', 'hooks');
const script = 'codebuddy-ide-loongsuite-pilot-hook.sh';
const writer = 'codebuddy-ide-stop-wakeup.mjs';

it.skipIf(process.platform === 'win32')('persists an atomic, content-free Craft Stop hint and rejects other layouts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-hook-'));
  try {
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'pilot data');
    const hook = path.join(data, 'hooks');
    const inbox = path.join(data, 'state', 'codebuddy-ide', 'wakeups');
    fs.mkdirSync(path.join(hook, 'shared'), { recursive: true });
    fs.copyFileSync(path.join(assets, script), path.join(hook, script));
    fs.copyFileSync(path.join(assets, writer), path.join(hook, writer));
    fs.copyFileSync(path.join(assets, 'shared', 'node-runtime.sh'), path.join(hook, 'shared', 'node-runtime.sh'));
    fs.writeFileSync(path.join(data, 'node-bin'), `${process.execPath}\n`);
    const account = 'fixture-account';
    const workspace = 'a'.repeat(32);
    const session = 'fixture-session';
    const request = 'fixture-request';
    const index = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', account, 'CodeBuddyIDE', account, 'history', workspace, session, 'index.json');
    const valid = { hook_event_name: 'Stop', agent_type: 'craft', session_id: session, generation_id: request, transcript_path: index,
      prompt: 'SECRET-PROMPT', model: 'secret-model', tool_input: 'secret-tool-args', usage: { inputTokens: 9 } };
    const run = (input: string) => execFileSync('bash', [path.join(hook, script)], {
      encoding: 'utf8', input, timeout: 3000,
      env: { HOME: home, PATH: process.env.PATH, LOONGSUITE_PILOT_DATA_DIR: path.join(tmp, 'wrong-root') },
    });
    for (const rejected of [
      { ...valid, transcript_path: index.replace('CodeBuddyIDE', 'CodeBuddyCode') },
      { ...valid, generation_id: '../unsafe' }, { ...valid, generation_id: undefined },
      { ...valid, session_id: 'wrong-session' }, { ...valid, hook_event_name: 'PostToolUse' },
    ]) expect(run(JSON.stringify(rejected))).toBe('{}\n');
    expect(run('x'.repeat(64 * 1024 + 1))).toBe('{}\n');
    expect(fs.existsSync(inbox)).toBe(false);
    expect(run(JSON.stringify(valid))).toBe('{}\n');
    expect(run(JSON.stringify(valid))).toBe('{}\n');
    const files = fs.readdirSync(inbox);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{2}\.json$/);
    const notice = path.join(inbox, files[0]);
    expect(fs.statSync(notice).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(notice, 'utf8'))).toEqual({ schema: 1, account, workspace, session, request, at: expect.any(Number) });
    const project = 'fixture-project';
    const modern = { ...valid, client: 'CodeBuddyIDE', agent_type: 'cli', hook_event_name: 'UserPromptSubmit',
      transcript_path: path.join(home, '.codebuddy', 'projects', project, `${session}.jsonl`) };
    for (const rejected of [
      { ...modern, client: 'CodeBuddyCLI' }, { ...modern, client: undefined },
      { ...modern, transcript_path: modern.transcript_path.replace(session, 'other-session') },
      { ...modern, hook_event_name: 'SubagentStop' },
    ]) expect(run(JSON.stringify(rejected))).toBe('{}\n');
    expect(fs.readdirSync(inbox)).toEqual(files);
    expect(run(JSON.stringify(modern))).toBe('{}\n');
    const rollout = fs.readdirSync(inbox).find(x => /^[a-f0-9]{32}\.json$/.test(x))!;
    expect(rollout).toBeTruthy();
    const payload = (stop: boolean) => ({ schema: 2, project, session, request, at: expect.any(Number), stop });
    expect(JSON.parse(fs.readFileSync(path.join(inbox, rollout), 'utf8'))).toEqual(payload(false));
    expect(run(JSON.stringify({ ...modern, hook_event_name: 'Stop' }))).toBe('{}\n');
    expect(fs.readdirSync(inbox).sort()).toEqual([...files, rollout].sort());
    expect(JSON.parse(fs.readFileSync(path.join(inbox, rollout), 'utf8'))).toEqual(payload(true));
    fs.unlinkSync(path.join(hook, writer));
    expect(run(JSON.stringify(valid))).toBe('{}\n');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

it.skipIf(process.platform === 'win32')('uninstalls only the current Pilot lifecycle hooks from shared CodeBuddy settings', () => {
  const installer = fs.readFileSync(path.join(root, 'deploy', 'installer-opensource.sh'), 'utf8');
  const cleanup = installer.match(/^remove_codebuddy_ide_hook_config\(\) \{\n[\s\S]*?^NODE\n\}$/m)?.[0];
  expect(cleanup).toBeTruthy();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cleanup-'));
  try {
    const data = path.join(home, "a space and 'quote");
    const own = path.join(data, 'hooks', script);
    const other = { type: 'command', command: path.join(home, 'other-install', 'hooks', script) };
    const customer = { type: 'command', command: 'customer-hook', timeout: 7 };
    const keep = { matcher: '', hooks: [customer, other] };
    const extra = { matcher: 'Read', hooks: [customer] };
    const cfg = path.join(home, '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ enabledPlugins: { fixture: true }, hooks: { Stop: [
      { ...keep, hooks: [customer, { type: 'command', command: `'${own.replace(/'/g, `'"'"'`)}'` }, other] },
      { matcher: '', hooks: [{ type: 'command', command: own }] },
    ], UserPromptSubmit: [{ ...keep, hooks: [customer, { type: 'command', command: own }, other] }],
    PreToolUse: [extra] } }), { mode: 0o640 });
    const run = () => execFileSync('bash', ['-c', `${cleanup}\nremove_codebuddy_ide_hook_config`], {
      env: { HOME: home, DATA_DIR: data, NODE_BIN: process.execPath, PATH: process.env.PATH }, timeout: 3000,
    });
    run();
    expect(JSON.parse(fs.readFileSync(cfg, 'utf8'))).toEqual({ enabledPlugins: { fixture: true },
      hooks: { Stop: [keep], UserPromptSubmit: [keep], PreToolUse: [extra] } });
    expect(fs.statSync(cfg).mode & 0o777).toBe(0o640);
    const cleaned = fs.statSync(cfg).ino;
    run();
    expect(fs.statSync(cfg).ino).toBe(cleaned);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
