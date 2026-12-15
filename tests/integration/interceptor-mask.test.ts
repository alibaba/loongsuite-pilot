import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createOpenClawInterceptor } from '../../assets/plugins/openclaw/interceptor.mjs';
import { DaemonClient } from '../../src/interceptor/cli/daemon-client.js';
import { managedScriptFileName } from '../../src/interceptor/managed/config.js';
import { startInterceptorWorker, type InterceptorWorkerService } from '../../src/interceptor/worker-service.js';

let dataDir: string;
let cli: string;
let service: InterceptorWorkerService;
let env: NodeJS.ProcessEnv;
const scope = { version: '1', agents: ['openclaw', 'qoder', 'workbuddy', 'qwen-work-cn'], events: ['PostToolUse'] };
const mask = { ...scope, id: 'mask', action: 'mask', kind: 'pattern', match: 'substring' };

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'pilot-mask-'));
  env = { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir, LOG_LEVEL: 'silent', NODE_OPTIONS: '' };
  const outdir = join(dataDir, 'versions/fixture/dist/interceptor');
  cli = join(outdir, 'cli.cjs');
  vi.stubEnv('INTERCEPTOR_CLI', undefined);
  await build({
    entryPoints: ['src/interceptor/cli.ts', 'src/interceptor/worker.ts'], outdir,
    bundle: true, platform: 'node', target: 'es2022', format: 'cjs', outExtension: { '.js': '.cjs' },
    mainFields: ['module', 'main'], define: { __PROPRIETARY_BUILD__: 'false' },
  });
  await writeFile(join(dataDir, 'current'), 'fixture\n');
  await mkdir(join(dataDir, 'configs/managed/scripts'), { recursive: true });
  // The daemon must keep serving HTTP while the plugin blocks this thread in spawnSync.
  service = await startDaemon();
});

function startDaemon() {
  return startInterceptorWorker({ dataDir, version: 'fixture', mode: 'all',
    workerUrl: pathToFileURL(join(dirname(cli), 'worker.cjs')) });
}

afterAll(async () => {
  vi.unstubAllEnvs();
  try { await service?.stop(); }
  finally { if (dataDir) await rm(dataDir, { recursive: true, force: true }); }
});

async function configure(...rules: unknown[]) {
  await writeFile(join(dataDir, 'configs/managed/interceptor.json'), JSON.stringify({ interceptor: { rules } }));
  await service.reloadManaged();
  expect(service.managedActive).toBe(true);
}

function openClaw(toolCallId: string, inspectInput?: (input: string) => void) {
  const calls: string[][] = [];
  const plugin = createOpenClawInterceptor({ resolveDataDir: () => dataDir, env,
    spawnSyncImpl: (file: string, args: string[], options: Parameters<typeof spawnSync>[2]) => {
      calls.push(args);
      inspectInput?.(String(options?.input));
      const child = spawnSync(file, args, options);
      if (child.error) throw child.error;
      if (child.status !== 0) throw new Error(`CLI exited ${child.status ?? child.signal}: ${String(child.stderr).slice(0, 500)}`);
      return child;
    },
  });
  const tool = { toolCallId, toolName: 'read' };
  const session = { sessionId: 'session-' + toolCallId };
  return {
    calls,
    middleware: (result: object | string, ctx: object = session, id = toolCallId) =>
      plugin.evaluate('tool_result_middleware', { ...tool, toolCallId: id, result }, ctx),
    persist: (result: object, ctx: object = session) => plugin.evaluate('tool_result_persist', {
      ...tool, message: { role: 'toolResult', ...tool, timestamp: 123, isError: false, ...result },
    }, ctx),
  };
}

function result(text: string, detail = 'unchanged') {
  return { content: [{ type: 'text', text }], details: { detail } };
}

it('verifies a large cached OpenClaw result once, logging only verification metadata', async () => {
  const replacement = '中'.repeat(2000);
  await configure({ ...mask, keywords: ['expand-me'], replacement });
  const original = result('expand-me '.repeat(500));
  const expected = result((replacement + ' ').repeat(500));
  const client = openClaw('expand');
  const cold = client.persist(original);
  // One copy of this message fits the daemon's 5 MiB limit, two copies do not.
  const size = Buffer.byteLength(JSON.stringify(cold.message));
  expect(size).toBeGreaterThan(2.5 * 1024 * 1024);
  expect(size).toBeLessThan(5 * 1024 * 1024);
  expect(cold.message).toMatchObject(expected);
  expect(await client.middleware(original)).toEqual({ result: expected });
  const warm = client.persist(original);
  expect(client.calls.map(args => args.includes('--verify-mask'))).toEqual([false, true]);
  expect(warm.message.content[0].text.length).toBe(expected.content[0].text.length);
  expect(warm).toEqual(cold);
  await vi.waitFor(async () => {
    const log = await readFile(join(dataDir, 'interceptor/logs/access.log'), 'utf8');
    const verification = log.trim().split('\n').map(line => JSON.parse(line))
      .find(entry => entry.sessionId === 'session-expand' && entry.input.raw?.verify_mask === true);
    expect(verification?.result.action).toBe('allow');
    expect(verification.input).toEqual({ raw: { openclaw_hook: 'tool_result_persist', verify_mask: true } });
    expect(log.includes(replacement)).toBe(false);
  });
});

it('blocks a cached result when even one verification copy exceeds the daemon limit', async () => {
  await configure({ ...mask, keywords: ['expand-me'], replacement: '中'.repeat(2000) });
  const client = openClaw('too-large');
  const original = result('expand-me '.repeat(900));
  const middleware = await client.middleware(original);
  const bytes = Buffer.byteLength(JSON.stringify(middleware.result));
  expect(bytes).toBeGreaterThan(5 * 1024 * 1024);
  expect(bytes).toBeLessThan(8 * 1024 * 1024);
  const persisted = client.persist(middleware.result);
  expect(client.calls[0]).toContain('--verify-mask');
  expect(persisted.message.content).toEqual([{ type: 'text', text: expect.stringContaining('blocked by security policy') }]);
  expect(persisted.message).not.toHaveProperty('details');
});

async function toolOutputs(text: string, fields: Record<string, unknown> = {}) {
  const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: text, ...fields });
  const outputs = ['qoder', 'workbuddy'].map(agent => JSON.parse(execFileSync(
    process.execPath, [cli, 'hook', '--agent', agent], { env, input, encoding: 'utf8', timeout: 6000 },
  )));
  const response = await fetch(`http://127.0.0.1:${service.port}/v1/hooks/qwenwork`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: input, signal: AbortSignal.timeout(6000),
  });
  return [...outputs, await response.json()].map(body => body.hookSpecificOutput.updatedToolOutput);
}

it('skips mask outside tool results while log and block still inspect the full request', async () => {
  const rule = { ...mask, events: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'], keywords: ['secret'] };
  await configure(rule, { ...rule, id: 'audit', action: 'log' },
    { ...rule, id: 'deny', action: 'block', keywords: ['denied'] });
  const daemon = new DaemonClient(service.port!);
  for (const request of [
    { event: 'UserPromptSubmit', prompt: 'secret' },
    { event: 'PreToolUse', toolInput: { query: 'secret' } },
    { event: 'PostToolUse', toolName: 'secret', toolResponse: 'safe' },
    { event: 'PostToolUse', toolInput: { query: 'secret' }, toolResponse: 'safe' },
  ] as const) {
    const verdict = await daemon.checkHook({ agent: 'qoder', raw: {}, ...request });
    expect(verdict).toMatchObject({ action: 'allow', matches: [{ action: 'log', ruleId: 'audit' }] });
  }
  const blocked = await daemon.checkHook({ agent: 'qoder', event: 'PostToolUse', raw: {},
    toolInput: { query: 'denied' }, toolResponse: 'secret' });
  expect(blocked).toMatchObject({ action: 'block', ruleId: 'deny',
    matches: [{ action: 'mask' }, { action: 'log' }, { action: 'block' }] });
});

it('masks only tool output even when the same text occurs in the name and arguments', async () => {
  const replacement = '[hidden $1 $&]';
  await configure({ ...mask, match: 'regex', pattern: '(secret)', replacement, message: 'audit only' });
  const outputs = await toolOutputs('a secret b secret', { tool_name: 'secret', tool_input: { query: 'secret' } });
  expect(outputs).toEqual(Array(3).fill(`a ${replacement} b ${replacement}`));
});

it.each([
  ['default', undefined],
  ['custom', '[HIDDEN]'],
])('accepts a %s marker matching its own pattern across hosts', async (kind, replacement) => {
  await configure({ ...mask, match: 'regex', pattern: '[A-Z]{6}', replacement });
  const marker = replacement ?? '[MASKED]';
  expect.soft(await toolOutputs('ABCDEF')).toEqual(Array(3).fill(marker));
  const client = openClaw(kind + '-marker');
  const original = result('ABCDEF', 'ABCDEF');
  const expected = result(marker, marker);
  const cold = client.persist(original);
  const { result: delivered } = await client.middleware(original);
  expect.soft(cold.message).toMatchObject(expected);
  expect.soft(delivered).toEqual(expected);
  expect(client.persist(original)).toEqual(cold);
  expect(client.persist(delivered)).toEqual(cold);
  expect(client.calls.map(args => args.includes('--verify-mask'))).toEqual([false, true, true]);
});

function configureOverlappingDeliveries() {
  return configure(
    { ...mask, id: 'full', keywords: ['alpha'], replacement: 'ABCDEF' },
    { ...mask, id: 'partial', keywords: ['bravo'], replacement: 'ABC' },
    { ...mask, match: 'regex', pattern: '[A-Z]{6}' },
  );
}

it.each([['a', 'b'], ['b', 'a']])('keeps OpenClaw markers separate for sessionKey %s then %s', async (first, second) => {
  await configureOverlappingDeliveries();
  const client = openClaw('shared');
  const delivered = result('ABCDEF');
  for (const sessionKey of [first, second]) {
    const original = result(sessionKey === 'a' ? 'alpha' : 'bravoDEF');
    expect(await client.middleware(original, { sessionKey })).toEqual({ result: delivered });
  }
  // Only session B still contains an original suffix outside the marker.
  expect.soft(client.persist(delivered, { sessionKey: 'a' }).message).toMatchObject(delivered);
  expect.soft(client.persist(delivered, { sessionKey: 'b' }).message.content[0].text).toContain('blocked by security policy');
  expect(client.calls.map(args => args.includes('--verify-mask'))).toEqual([true, true]);
});

it('rechecks ambiguous deliveries without borrowing offsets from a reused call in the same session', async () => {
  await configureOverlappingDeliveries();
  const client = openClaw('reused');
  const ctx = { sessionKey: 'only-key' };
  const earlier = await client.middleware(result('bravoDEF'), ctx);
  const latest = await client.middleware(result('alpha'), ctx);
  expect(earlier.result).toEqual(latest.result);
  expect(client.persist(earlier.result, ctx).message.content[0].text).toContain('blocked by security policy');
  // The latest original result still identifies the right invocation unambiguously.
  expect(client.persist(result('alpha'), ctx).message).toMatchObject(latest.result);
});

async function sameOutputClient() {
  await configure(
    { ...mask, id: 'partial', keywords: ['bravo'], replacement: '[MAS' },
    { ...mask, keywords: ['[MASKED]'] },
  );
  const ids: unknown[] = [];
  const client = openClaw('same-output', input => ids.push(JSON.parse(input).mask_verification_id));
  return { client, ids };
}

it.each([
  ['bravoKED]', '[MASKED]'],
  ['[MASKED]', 'bravoKED]'],
])('rechecks a delayed delivery shared by %s and %s even when it matches an original', async (first, second) => {
  const { client, ids } = await sameOutputClient();
  const { result: delivered } = await client.middleware(result(first));
  expect(delivered).toEqual(result('[MASKED]'));
  const initial = client.persist(delivered).message;
  if (first === '[MASKED]') expect(initial).toMatchObject(delivered);
  else expect(initial.content[0].text).toContain('blocked by security policy');

  expect(await client.middleware(result(second))).toEqual({ result: delivered });
  expect.soft(client.persist(delivered).message.content[0].text).toContain('blocked by security policy');
  expect(client.calls.map(args => args.includes('--verify-mask'))).toEqual([true, true]);
  expect(ids).toEqual([expect.any(String), undefined]);
});

it.each([
  { input: 'string', otherCalls: 0 },
  { input: 'structured', otherCalls: 255 },
  { input: 'structured', otherCalls: 256 },
])('rechecks a delayed $input result without a verification ID after $otherCalls other calls', async ({ input, otherCalls }) => {
  const { client, ids } = await sameOutputClient();
  const marker = { content: result('[MASKED]').content };
  const original = input === 'string' ? 'bravoKED]' : { content: result('bravoKED]').content };
  const { result: delivered } = await client.middleware(original);
  expect(delivered).toEqual(marker);
  // 255 other calls fill the origin cache. The next one evicts the first delivery.
  for (let i = 0; i < otherCalls; i++) {
    expect(await client.middleware(marker, undefined, 'other-' + i)).toEqual({ result: marker });
  }
  expect(await client.middleware(marker)).toEqual({ result: marker });
  expect.soft(client.persist(delivered).message.content[0].text).toContain('blocked by security policy');
  expect(client.calls[0]).toContain('--verify-mask');
  expect(ids).toEqual([undefined]);
});

it.each(['[A-Z]{6,}', '(?:[A-Z]){6,}'])('blocks a marker copying an overlapping suffix of %s', async pattern => {
  const replacement = '[ABCDEF]';
  await configure({ ...mask, match: 'regex', pattern, replacement });
  expect.soft(await toolOutputs('XABCDEF')).toEqual(Array(3).fill(expect.stringContaining('已拦截')));
  expect.soft(await toolOutputs('UVWXYZ')).toEqual(Array(3).fill(replacement));
  const client = openClaw('suffix');
  const blocked = await client.middleware(result('XABCDEF'));
  expect.soft(blocked.result.content[0].text).toContain('blocked by security policy');
  expect.soft(client.persist(result('XABCDEF')).message.content).toEqual(blocked.result.content);
  expect(await client.middleware(result('UVWXYZ'))).toEqual({ result: result(replacement) });
  expect(client.persist(result('UVWXYZ')).message).toMatchObject(result(replacement));
});

it('masks repeated values with 300 distinct literal overrides within the default worker budget', async () => {
  // PILOT_MASK_STRESS=1 reproduces the full 90,000-hit case without concurrent CI workloads.
  const rows = process.env.PILOT_MASK_STRESS === '1' ? 300 : 20;
  const rules = Array.from({ length: 300 }, (_, index) => {
    const id = String(index).padStart(3, '0');
    return { ...mask, id: 'row-' + id, keywords: ['demo' + id], replacement: '[Hidden' + id + ']' };
  });
  await configure(...rules);
  const toolResponse = (rules.map(rule => rule.keywords[0]).join(' ') + '\n').repeat(rows);
  const expected = (rules.map(rule => rule.replacement).join(' ') + '\n').repeat(rows);
  const daemon = new DaemonClient(service.port!);
  const before = (await service.getStatus()).diagnostics!.regex_timeout;
  const verdict = await daemon.checkHook({ agent: 'qoder', event: 'PostToolUse', raw: {}, toolResponse });
  expect((await service.getStatus()).diagnostics!.regex_timeout).toBe(before);
  expect(verdict.action).toBe('mask');
  expect(verdict.sanitizedToolResponse).toBe(expected);
});

it('still blocks a real match in the OpenClaw toolCallId when verifying a masked result', async () => {
  await configure({ ...mask, match: 'regex', pattern: '[A-Z]{6}' });
  const client = openClaw('UVWXYZ');
  const original = result('ABCDEF');
  const { result: delivered } = await client.middleware(original);
  expect(delivered).toEqual(result('[MASKED]'));
  for (const persisted of [client.persist(delivered), openClaw('UVWXYZ').persist(original)]) {
    expect(persisted.message.content).toEqual([{ type: 'text', text: expect.stringContaining('blocked by security policy') }]);
    expect(persisted.message).not.toHaveProperty('details');
  }
  expect(client.calls[0]).toContain('--verify-mask');
});

it.each([
  ['a shared separator', '(?:^| )secret=[A-Z]+(?: |$)', 'test secret=AAA secret=BBB', 'test[MASKED]'],
  ['a long run', '[A-Za-z0-9+/]{40,}={0,2}', 'demo ' + 'QUJD'.repeat(6000) + ' end', 'demo [MASKED] end'],
])('masks %s within the default regex budget in CLI and HTTP responses', async (_, pattern, input, expected) => {
  await configure({ ...mask, match: 'regex', pattern });
  const before = (await service.getStatus()).diagnostics!.regex_timeout;
  const outputs = await toolOutputs(input);
  expect.soft((await service.getStatus()).diagnostics!.regex_timeout).toBe(before);
  expect(outputs).toEqual(Array(3).fill(expected));
});

it.skipIf(process.platform === 'win32')('does not echo masked input through a later shell block', async () => {
  const block = { ...scope, id: 'echo', kind: 'script', action: 'block', shell: 'sh' as const };
  await writeFile(join(dataDir, 'configs/managed/scripts', managedScriptFileName(block)),
    `value=$(grep -o 'example-private' | head -n 1)
test -n "$value" || exit 1
printf '{"matched":true,"reason":"rule reported %s"}\\n' "$value"
`);
  await configure({ ...mask, keywords: ['example-private'] }, block);
  const client = openClaw('echo');
  const original = result('example-private', 'example-private');
  const middleware = await client.middleware(original);
  const persisted = client.persist(original);
  // A host can persist the middleware's replacement instead of the original.
  // Re-evaluating that already-safe message would overwrite the stored block.
  expect(client.persist(middleware.result)).toEqual(persisted);
  expect(client.calls).toHaveLength(0);
  await service.syncVerdicts();
  expect(service.verdictStore.getSnapshot({ sessionId: 'session-echo', toolUseId: 'echo', phase: 'PostToolUse' }))
    .toMatchObject({ action: 'block', ruleId: 'echo' });
  expect(persisted.message.content).toEqual(middleware.result.content);
  expect(openClaw('echo').persist(original)).toEqual(persisted);
  const outputs = await toolOutputs('example-private');
  for (const text of outputs) expect(text).toContain('已拦截');
  expect(JSON.stringify({ middleware, persisted, outputs })).not.toContain('example-private');
});

it('rechecks middleware when a tool call ID is reused within or across sessions', async () => {
  await configure({ ...mask, keywords: ['hide-me'] });
  const client = openClaw('reuse');
  const first = result('hide-me stale', 'stale');
  expect(await client.middleware(first)).toEqual({ result: result('[MASKED] stale', 'stale') });
  expect(client.persist(first).message).toMatchObject(result('[MASKED] stale', 'stale'));
  expect(await client.middleware(result('hide-me fresh', 'fresh'))).toEqual({ result: result('[MASKED] fresh', 'fresh') });
  for (const sessionKey of ['first', 'second']) {
    expect(await client.middleware(result('hide-me ' + sessionKey), { sessionKey }))
      .toEqual({ result: result('[MASKED] ' + sessionKey) });
  }
});

it.each(['mask', 'block'])('preserves the original %s verdict across OpenClaw persist and restart', async action => {
  const ruleId = 'policy-' + action;
  await configure({ ...mask, id: ruleId, action, keywords: ['hide-me'] });
  const keys = [];
  for (const variant of ['reordered', 'middleware-key', 'persist-key']) {
    const toolUseId = action + '-' + variant;
    const sessionId = 'session-' + toolUseId;
    const withKey = { sessionId, sessionKey: 'agent:main:' + sessionId };
    const client = openClaw(toolUseId);
    const { result: delivered } = await client.middleware({
      details: { one: 1, two: 2 }, content: [{ type: 'text', text: 'hide-me' }],
    }, variant === 'middleware-key' ? withKey : { sessionId });
    const key = { sessionId, toolUseId, phase: 'PostToolUse' as const };
    keys.push(key);
    await service.syncVerdicts();
    expect(service.verdictStore.getSnapshot(key)).toMatchObject({ action, ruleId });
    // Persist may rebuild the delivered message with the same fields in a different order.
    const message = variant === 'reordered' ? {
      content: [{ text: delivered.content[0].text, type: delivered.content[0].type }],
      details: { two: delivered.details.two, one: delivered.details.one },
    } : delivered;
    expect(message).toEqual(delivered);
    const persisted = client.persist(message, variant === 'persist-key' ? withKey : { sessionId });
    await service.syncVerdicts();
    expect.soft(service.verdictStore.getSnapshot(key), variant).toMatchObject({ action, ruleId });
    expect.soft(persisted?.message.content, variant).toEqual(delivered.content);
    if (action === 'mask') expect.soft(client.calls[0], variant).toContain('--verify-mask');
  }
  await service.stop();
  service = await startDaemon();
  for (const key of keys) expect(service.verdictStore.getSnapshot(key)).toMatchObject({ action, ruleId });
});

it('blocks instead of rewriting the OpenClaw content block discriminator', async () => {
  await configure({ ...mask, keywords: ['text'] });
  const client = openClaw('type');
  const original = result('normal text');
  const middleware = await client.middleware(original);
  const persisted = client.persist(original);
  expect(client.persist(middleware.result)).toEqual(persisted);
  expect(client.calls).toHaveLength(0);
  const cold = openClaw('type').persist(original);
  for (const output of [middleware.result, persisted.message, cold.message]) {
    expect(output.content[0].type).toBe('text');
    expect(output.content[0].text).not.toContain('normal');
  }
  await service.syncVerdicts();
  expect(service.verdictStore.get({ sessionId: 'session-type', toolUseId: 'type', phase: 'PostToolUse' })).toBe('block');
});
