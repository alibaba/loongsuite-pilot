import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import opencode from '../../../assets/plugins/opencode/index.js';
import { createInterceptorServer } from '../../../src/interceptor/daemon/server.ts';
import { parseManagedInterceptorConfig } from '../../../src/interceptor/managed/config.ts';
import { ManagedRuleEngine } from '../../../src/interceptor/managed/engine.ts';
import { ManagedRegexRunner } from '../../../src/interceptor/managed/regex-runner.ts';

const agentIds = ['opencode', 'hermes-agent'];
function rule(event, action, keyword, agents = agentIds) {
  return {
    id: keyword.replaceAll(' ', '-'), kind: 'pattern', version: '1', match: 'substring', keywords: [keyword],
    agents, events: [event], action, message: 'policy denied',
    ...(action === 'mask' ? { replacement: 'filtered' } : {}),
  };
}

let dir, runtime, server, regex, options, audit;
function publish(overrides = {}) {
  writeFileSync(runtime, JSON.stringify({
    service: 'loongsuite-pilot-interceptor', status: 'ok', version: options.version,
    pid: process.pid, daemon_port: options.port, ...overrides,
  }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pilot-native-policy-'));
  vi.stubEnv('LOONGSUITE_PILOT_DATA_DIR', dir);
  mkdirSync(join(dir, 'interceptor'));
  runtime = join(dir, 'interceptor', 'runtime.json');
  audit = [];
  regex = new ManagedRegexRunner(2000);
  const config = parseManagedInterceptorConfig({ interceptor: { rules: [
    rule('UserPromptSubmit', 'block', 'private prompt'),
    rule('PreToolUse', 'log', 'preview'),
    rule('PreToolUse', 'block', 'restricted'),
    rule('PreToolUse', 'block', 'hermes-only', ['hermes-agent']),
    rule('PostToolUse', 'mask', 'secret'),
    rule('PostToolUse', 'block', 'withhold'),
  ] } });
  options = {
    port: 0, version: 'fixture', engine: new ManagedRuleEngine({ config, regex, rules: [], runners: {} }),
    writeAccessLog: entry => audit.push(entry), writeToolVerdict: vi.fn(), writePromptVerdict: vi.fn(),
  };
  server = createInterceptorServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  options.port = server.address().port;
  publish();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await regex.stop();
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  rmSync(dir, { force: true, recursive: true });
});

describe('OpenCode plugin interception', () => {
  const input = { sessionID: 's', callID: 'c', tool: 'shell' };

  it('V1 keeps explicit blocks outside the observer and replaces every shell result copy', async () => {
    const hooks = await opencode.server({ directory: dir });
    await expect(hooks['chat.message'](input, { parts: [{ type: 'text', text: 'private prompt' }] }))
      .rejects.toThrow('policy denied');
    await hooks['tool.execute.before'](input, { args: { command: 'preview hermes-only' } });
    expect(audit.at(-1).result).toMatchObject({ action: 'allow', matched: true });
    await expect(hooks['tool.execute.before'](input, { args: { command: 'preview restricted' } }))
      .rejects.toThrow('policy denied');
    expect(audit.at(-1)).toMatchObject({ agent: 'opencode', sessionId: 's', toolUseId: 'c' });
    const out = { title: 'shell', output: 'a secret', metadata: { exit: 0, output: 'a secret' } };
    await hooks['tool.execute.after'](input, out);
    expect(out).toEqual({ title: 'shell', output: 'a filtered', metadata: { exit: 0, output: 'a filtered' } });
    const blocked = { output: 'withhold secret', title: 'secret', metadata: { output: 'secret' }, attachments: [{ url: 'secret' }] };
    await hooks['tool.execute.after'](input, blocked);
    expect(blocked.output).toBe('policy denied');
    expect(JSON.stringify(blocked)).not.toContain('secret');
    expect(options.writeToolVerdict).not.toHaveBeenCalled();
    expect(options.writePromptVerdict).not.toHaveBeenCalled();
    await hooks.dispose();
  });

  it('V2 waits for decisions, protects errors and disposes native registrations', async () => {
    const hooks = new Map();
    const api = { hook(name, fn) { hooks.set(name, fn); return { dispose: () => hooks.delete(name) }; } };
    const stop = await opencode.setup({
      location: { directory: dir }, session: api, tool: api, event: { async *subscribe() {} },
    });
    try {
      await expect(hooks.get('prompt')({ sessionID: 's', prompt: { text: 'private prompt' } })).rejects.toThrow();
      const tool = { sessionID: 's', tool: 'shell', id: 'c', input: { command: 'restricted' } };
      await expect(hooks.get('execute.before')(tool)).rejects.toThrow('policy denied');
      const result = { ...tool, result: { output: { data: 'secret' }, content: [{ type: 'text', text: 'secret' }] } };
      await hooks.get('execute.after')(result);
      expect(result.result).toEqual({ output: { data: 'filtered' }, content: [{ type: 'text', text: 'filtered' }] });
      const failure = { ...tool, error: { _tag: 'Tool.Error', message: 'withhold' } };
      await hooks.get('execute.after')(failure);
      expect(failure.error).toEqual({ _tag: 'Tool.Error', message: 'policy denied' });
      expect(audit.at(-1)).toMatchObject({ agent: 'opencode', event: 'PostToolUse', toolUseId: 'c' });
      const unsafe = { ...tool, result: { content: [{ type: 'secret', text: 'original' }] } };
      await hooks.get('execute.after')(unsafe);
      expect(unsafe.result.content).toEqual([{ type: 'text', text: 'Tool result withheld by security policy' }]);
    } finally { stop(); }
    expect(hooks.size).toBe(0);
  });

  it('fails open before a verdict, but never delivers the original after an unusable mask', async () => {
    const hooks = await opencode.server({ directory: dir });
    const invoke = () => hooks['tool.execute.before'](input, { args: { command: 'restricted' } });
    publish({ pid: process.pid + 1 });
    await invoke();
    rmSync(runtime);
    await invoke();
    expect(audit).toHaveLength(0);
    publish();
    await expect(invoke()).rejects.toThrow('policy denied');
    options.engine = { evaluate: async () => ({ action: 'mask', evaluatedRules: [] }) };
    const output = { output: 'secret', metadata: { text: 'secret' } };
    await hooks['tool.execute.after'](input, output);
    expect(JSON.stringify(output)).not.toContain('secret');
    options.engine = { evaluate: async () => ({
      action: 'mask', evaluatedRules: [], sanitizedToolResponse: { output: '界'.repeat(3 * 1024 * 1024) },
    }) };
    const large = { output: 'secret' };
    await hooks['tool.execute.after'](input, large);
    expect(large.output).toContain('exceeds the transport limit');
    expect(audit.at(-1).result.action).toBe('block');
    await hooks.dispose();
  });
});

it('Hermes returns native decisions outside the state lock and only transforms the final result', async () => {
  const file = fileURLToPath(new URL('../../../assets/plugins/hermes-agent/loongsuite-pilot/__init__.py', import.meta.url));
  const driver = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("pilot", sys.stdin.read())
plugin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plugin)
class Context:
    hooks = {}
    def register_hook(self, name, fn):
        self.hooks[name] = fn
ctx = Context()
plugin.register(ctx)
original = plugin._policy_request
locks = []
def check(*args):
    locks.append(plugin._STATE_LOCK._is_owned())
    return original(*args)
plugin._policy_request = check
tool = dict(tool_name="terminal", tool_call_id="c", session_id="s", args={"command": "hermes-only"})
hooks = ctx.hooks
prompt = hooks["pre_llm_call"](session_id="s", user_message="private prompt")
pre = hooks["pre_tool_call"](**tool)
transform = hooks["transform_tool_result"]
mask = transform(**tool, result="a secret")
blocked = transform(**tool, result="withhold")
unchanged = transform(**tool, result="ordinary")
post = hooks["post_tool_call"](**tool, result=mask)
plugin._policy_request = lambda *args: (_ for _ in ()).throw(TimeoutError())
offline = hooks["pre_tool_call"](**tool)
print(json.dumps([prompt, pre, mask, blocked, unchanged, post, offline, any(locks)]))
`;
  const run = promisify(execFile)('python3', ['-B', '-c', driver], {
    cwd: dir, env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dir }, timeout: 10000,
  });
  run.child.stdin.end(file);
  const { stdout } = await run;
  const block = { action: 'block', message: 'policy denied' };
  expect(JSON.parse(stdout)).toEqual([block, block, 'a filtered', 'policy denied', null, null, null, false]);
  expect(audit.map(a => a.agent)).toEqual(Array(5).fill('hermes-agent'));
  expect(audit.map(a => a.event)).toEqual(['UserPromptSubmit', 'PreToolUse', ...Array(3).fill('PostToolUse')]);
  expect(options.writeToolVerdict).not.toHaveBeenCalled();
}, 15000);
