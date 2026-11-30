import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { codeBuddyEditionFromParents, saveCodeBuddyWakeup } from '../../../assets/hooks/codebuddy-ide-stop-wakeup.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const assets = path.join(root, 'assets', 'hooks');
const script = 'codebuddy-ide-loongsuite-pilot-hook.sh';
const writer = 'codebuddy-ide-stop-wakeup.mjs';

it('uses the actual parent chain to distinguish the two IDEs, not executable text elsewhere in ps', () => {
  const snapshot = [
    '5 1 /Applications/CodeBuddy CN.app/Contents/MacOS/Electron',
    '15 1 /Applications/CodeBuddy.app/Contents/MacOS/Electron',
    '16 15 /Applications/CodeBuddy.app/Contents/Frameworks/CodeBuddy Helper (Plugin).app/Contents/MacOS/CodeBuddy Helper (Plugin)',
    '17 16 /bin/zsh',
    '21 5 /bin/bash',
    '31 1 /usr/local/bin/codebuddy',
    '32 1 /Applications/CodeBuddy CN.app/Contents/Resources/app/some-script',
    '33 33 /bin/zsh',
  ].join('\n');
  expect(codeBuddyEditionFromParents(snapshot, 17)).toBe('intl');
  expect(codeBuddyEditionFromParents(snapshot, 21)).toBe('cn');
  for (const pid of [31, 32, 33, 999]) expect(codeBuddyEditionFromParents(snapshot, pid)).toBeUndefined();
});

it.skipIf(process.platform === 'win32')('writes one content-free hint per edition and request and excludes CLI, disabled routes and unidentified callers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-hook-'));
  try {
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'pilot data');
    const hook = path.join(data, 'hooks');
    const inbox = path.join(data, 'state', 'codebuddy-ide', 'wakeups');
    const intl = path.join(data, 'state', 'codebuddy-ide-intl', 'wakeups');
    fs.mkdirSync(path.join(hook, 'shared'), { recursive: true });
    fs.copyFileSync(path.join(assets, script), path.join(hook, script));
    fs.copyFileSync(path.join(assets, writer), path.join(hook, writer));
    fs.copyFileSync(path.join(assets, 'shared', 'node-runtime.sh'), path.join(hook, 'shared', 'node-runtime.sh'));
    fs.writeFileSync(path.join(data, 'node-bin'), `${process.execPath}\n`);
    fs.mkdirSync(path.dirname(inbox), { recursive: true });
    const policy = path.join(path.dirname(inbox), 'routes.json');
    fs.writeFileSync(policy, JSON.stringify({ schema: 1, cn: true, intl: true }));
    const account = 'fixture-account';
    const workspace = 'a'.repeat(32);
    const session = 'fixture-session';
    const request = 'fixture-request';
    const index = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', account, 'CodeBuddyIDE', account, 'history', workspace, session, 'index.json');
    const valid = { hook_event_name: 'Stop', agent_type: 'craft', session_id: session, generation_id: request, transcript_path: index,
      prompt: 'SECRET-PROMPT', model: 'secret-model', tool_input: 'secret-tool-args', usage: { inputTokens: 9 } };
    const save = (payload: object, edition: 'cn' | 'intl') => saveCodeBuddyWakeup(payload, { root: data, home, edition });
    const run = (input: string) => execFileSync('bash', [path.join(hook, script)], {
      encoding: 'utf8', input, timeout: 3000,
      env: { HOME: home, PATH: process.env.PATH, LOONGSUITE_PILOT_DATA_DIR: path.join(tmp, 'wrong-root') },
    });
    for (const rejected of [
      { ...valid, transcript_path: index.replace('CodeBuddyIDE', 'CodeBuddyCode') },
      { ...valid, generation_id: '../unsafe' }, { ...valid, generation_id: undefined },
      { ...valid, session_id: 'wrong-session' }, { ...valid, hook_event_name: 'PostToolUse' },
    ]) expect(save(rejected, 'cn')).toBe(false);
    const oversized = path.join(tmp, 'oversized');
    fs.writeFileSync(oversized, 'x'.repeat(64 * 1024 + 1));
    const stdin = fs.openSync(oversized, 'r');
    try {
      expect(execFileSync('bash', [path.join(hook, script)], {
        encoding: 'utf8', stdio: [stdin, 'pipe', 'pipe'], timeout: 3000,
        env: { HOME: home, PATH: process.env.PATH },
      })).toBe('{}\n');
    } finally { fs.closeSync(stdin); }
    expect(run(JSON.stringify(valid))).toBe('{}\n'); // no actual IDE parent
    expect(fs.existsSync(inbox)).toBe(false);
    expect(save(valid, 'cn')).toBe(true);
    expect(save({ ...valid, hook_event_name: 'UserPromptSubmit' }, 'cn')).toBe(true);
    expect(save({ ...valid, client: 'CodeBuddyIDE', hook_event_name: 'UserPromptSubmit' }, 'intl')).toBe(true);
    const files = fs.readdirSync(inbox);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{32}\.json$/);
    const notice = path.join(inbox, files[0]);
    expect(fs.statSync(notice).mode & 0o777).toBe(0o600);
    const legacy = { schema: 3, account, workspace, session, request, at: expect.any(Number) };
    expect(JSON.parse(fs.readFileSync(notice, 'utf8'))).toEqual({ ...legacy, edition: 'cn' });
    expect(JSON.parse(fs.readFileSync(path.join(intl, files[0]), 'utf8'))).toEqual({ ...legacy, edition: 'intl' });
    const project = 'fixture-project.v2';
    const modern = { ...valid, client: 'CodeBuddyIDE', agent_type: 'cli', hook_event_name: 'UserPromptSubmit',
      transcript_path: path.join(home, '.codebuddy', 'projects', project, `${session}.jsonl`) };
    for (const rejected of [
      { ...modern, client: 'CodeBuddyCLI' }, { ...modern, client: undefined },
      { ...modern, transcript_path: modern.transcript_path.replace(session, 'other-session') },
      { ...modern, transcript_path: modern.transcript_path.replace(project, 'outer/nested.project') },
      { ...modern, transcript_path: modern.transcript_path.replace(project, '..') },
      { ...modern, hook_event_name: 'SubagentStop' },
    ]) expect(save(rejected, 'intl')).toBe(false);
    expect(fs.readdirSync(inbox)).toEqual(files);
    fs.writeFileSync(policy, JSON.stringify({ schema: 1, cn: false, intl: true }));
    expect(save(modern, 'cn')).toBe(false);
    expect(save(modern, 'intl')).toBe(true);
    const rollout = fs.readdirSync(intl).find(x => !files.includes(x))!;
    expect(rollout).toBeTruthy();
    const payload = (stop: boolean) => ({ schema: 3, edition: 'intl', project, session, request, at: expect.any(Number), stop });
    expect(JSON.parse(fs.readFileSync(path.join(intl, rollout), 'utf8'))).toEqual(payload(false));
    expect(save({ ...modern, hook_event_name: 'Stop' }, 'intl')).toBe(true);
    expect(fs.readdirSync(intl).sort()).toEqual([...files, rollout].sort());
    expect(JSON.parse(fs.readFileSync(path.join(intl, rollout), 'utf8'))).toEqual(payload(true));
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
