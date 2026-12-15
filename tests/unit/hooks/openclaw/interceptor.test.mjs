import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_PATH = path.resolve(__dirname, '../../../../assets/plugins/openclaw/plugin.mjs');
const INTERCEPTOR_PATH = path.resolve(__dirname, '../../../../assets/plugins/openclaw/interceptor.mjs');

let tmpDir;
let pluginLoadSequence = 0;

beforeEach(async () => {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pilot-openclaw-interceptor-'));
  process.env.LOONGSUITE_PILOT_DATA_DIR = tmpDir;
  process.env.LOONGSUITE_USER_ID = 'test-user';
});

afterEach(async () => {
  delete process.env.LOONGSUITE_PILOT_DATA_DIR;
  delete process.env.LOONGSUITE_USER_ID;
  delete process.env.INTERCEPTOR_CLI;
  vi.restoreAllMocks();
  await fs.promises.rm(tmpDir, { recursive: true, force: true });
});

async function loadPlugin() {
  const mod = await import(/* @vite-ignore */ `${PLUGIN_PATH}?interceptor=${++pluginLoadSequence}`);
  return mod.default;
}

function registerPlugin(plugin, { onOptions, api: apiExtras } = {}) {
  const handlers = {};
  const options = {};
  plugin.register({
    registrationMode: 'full',
    runtime: { version: '2026.6.10' },
    on: (name, handler, opts) => {
      handlers[name] = handler;
      if (opts) options[name] = opts;
    },
    ...apiExtras,
  });
  if (onOptions) Object.assign(onOptions, options);
  return handlers;
}

function writeRuntime(port, overrides = {}) {
  const dir = path.join(tmpDir, 'interceptor');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'runtime.json');
  fs.writeFileSync(file, `${JSON.stringify({
    service: 'loongsuite-pilot-interceptor',
    status: 'ok',
    pid: 4242,
    version: '1.0.2',
    daemon_port: port,
    packageVersion: '1.0.2',
    updatedAt: new Date().toISOString(),
    ...overrides,
  })}\n`);
  return file;
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

async function cacheClient(decide) {
  const { createOpenClawInterceptor } = await import(/* @vite-ignore */ INTERCEPTOR_PATH);
  const health = JSON.parse(fs.readFileSync(writeRuntime(18791), 'utf8'));
  process.env.INTERCEPTOR_CLI = path.join(tmpDir, 'cli.cjs');
  fs.writeFileSync(process.env.INTERCEPTOR_CLI, '');
  const spawnSyncImpl = vi.fn((_node, args) => ({
    status: 0, stdout: JSON.stringify(args.includes('--verify-mask') ? { verified: true } : { message: 'cold' }),
  }));
  const client = createOpenClawInterceptor({ resolveDataDir: () => tmpDir, spawnSyncImpl,
    fetchImpl: async (url, { body }) => ({
      status: 200, text: async () => JSON.stringify(url.endsWith('/health') ? health : await decide(JSON.parse(body))),
    }),
  });
  const tool = (toolCallId = 'reused') => ({ toolName: 'read', toolCallId });
  return {
    evaluate: client.evaluate,
    middleware: (result, ctx, id) => client.evaluate('tool_result_middleware', { ...tool(id), result }, ctx),
    persist: (payload, ctx, id) => client.evaluate('tool_result_persist',
      { ...tool(id), message: { role: 'toolResult', ...tool(id), timestamp: 123, ...payload } }, ctx),
    spawnSyncImpl,
  };
}

describe('OpenClaw interceptor client', () => {
  it('ignores unexpected masks on prompt and pre-tool hooks and still blocks a missing masked result', async () => {
    const { evaluate, middleware } = await cacheClient(() => ({ action: 'mask', evaluatedRules: ['mask'] }));
    await expect(evaluate('before_agent_run', { prompt: 'test' }, {})).resolves.toBeUndefined();
    await expect(evaluate('before_tool_call', { toolName: 'read' }, {})).resolves.toBeUndefined();
    await expect(middleware({ content: [{ type: 'text', text: 'private' }] }, {})).resolves.toEqual({
      result: { content: [{ type: 'text', text: expect.stringContaining('blocked by security policy') }] },
    });
  });

  it.each(['mask', 'block'])('recognizes reordered delivered %s results with an optional session key', async action => {
    const result = text => ({
      details: { rows: [{ a: 1, b: 2 }, { a: 3, b: 4 }] },
      content: [{ type: 'text', text }],
    });
    const { middleware, persist, spawnSyncImpl } = await cacheClient(() => action === 'mask'
      ? { action, sanitizedToolResponse: result('[MASKED]') }
      : { action, reason: 'denied' });
    const id = { sessionId: 'session' };
    const both = { ...id, sessionKey: 'one' };
    for (const [source, target] of [[both, both], [both, id], [id, both]]) {
      const { result: delivered } = await middleware(result('secret'), source);
      const content = delivered.content.map(({ type, text }) => ({ text, type }));
      const details = { rows: delivered.details.rows.map(({ a, b }) => ({ b, a })) };
      spawnSyncImpl.mockClear();
      for (const payload of [{ content: delivered.content, details: delivered.details },
        { details, content }, { content, details }]) {
        expect(persist(payload, target).message).toMatchObject(delivered);
      }
      expect(spawnSyncImpl).toHaveBeenCalledTimes(action === 'mask' ? 3 : 0);
      for (const [, args, options] of spawnSyncImpl.mock.calls) {
        expect(args).toContain('--verify-mask');
        expect(JSON.parse(options.input)).not.toHaveProperty('tool_use_id');
      }
      expect(persist({ content, details: { rows: [...details.rows].reverse() } }, target)).toEqual({ message: 'cold' });
      expect(persist(delivered, { ...target, sessionId: 'other' })).toEqual({ message: 'cold' });
      expect(persist(delivered, { ...id, sessionKey: 'two' })).toEqual({ message: 'cold' });
    }
  });

  it.each(['allow', 'mask', 'block'])('re-evaluates reordered original input after %s', async action => {
    const original = { details: { a: 'left', b: 'right' }, content: [{ type: 'text', text: 'secret' }] };
    const { middleware, persist } = await cacheClient(() => ({ action, reason: 'denied',
      sanitizedToolResponse: { ...original, content: [{ type: 'text', text: '[MASKED]' }] } }));
    const ctx = { sessionId: 's' };
    await middleware(original, ctx);
    if (action === 'allow') expect(persist(original, ctx)).toBeUndefined();
    expect(persist(original, { ...ctx, sessionKey: 'new' })).toEqual({ message: 'cold' });
    expect(persist({ content: original.content, details: original.details }, ctx)).toEqual({ message: 'cold' });
    expect(persist({ ...original, details: { b: 'right', a: 'left' } }, ctx)).toEqual({ message: 'cold' });
  });

  it('keeps block reasons isolated across session keys with identical raw results', async () => {
    const { middleware, persist } = await cacheClient(vi.fn()
      .mockResolvedValueOnce({ action: 'block', reason: 'first file denied' })
      .mockResolvedValueOnce({ action: 'block', reason: 'second file denied' }));
    const ctx = { sessionId: 's' };
    const original = { content: [{ type: 'text', text: 'no file' }] };
    const first = await middleware(original, { ...ctx, sessionKey: 'one' });
    const second = await middleware(original, { ...ctx, sessionKey: 'two' });
    expect(persist(first.result, ctx)).toEqual({ message: 'cold' });
    expect(persist(original, ctx)).toEqual({ message: 'cold' });
    expect(persist(second.result, ctx).message.content).toEqual(second.result.content);
  });

  it('only reuses the original or masked result from the same session, call and tool', async () => {
    const result = text => ({ content: [{ type: 'text', text }], details: { value: text } });
    const original = result('hide-me stale');
    const decide = vi.fn(({ toolResponse }) => ({ action: 'mask',
      sanitizedToolResponse: result(toolResponse.content[0].text.replace('hide-me', '[MASKED]')) }));
    const { middleware, persist } = await cacheClient(decide);
    const ctx = { sessionId: 's', sessionKey: 'one' };
    const first = await middleware(original, ctx);
    expect(first.result).toEqual(result('[MASKED] stale'));
    for (const payload of [original, first.result]) expect(persist(payload, ctx).message).toMatchObject(first.result);
    for (const payload of [
      result('other'), { ...original, details: { value: 'other' } }, { ...original, extra: 'other' },
      { ...original, toolCallId: 'other' }, { ...original, toolName: 'other' },
    ]) expect(persist(payload, ctx)).toEqual({ message: 'cold' });
    expect(persist(original, { ...ctx, sessionId: 'other' })).toEqual({ message: 'cold' });
    expect(persist(original, { ...ctx, sessionKey: 'other' })).toEqual({ message: 'cold' });
    const next = await middleware(result('hide-me fresh'), ctx);
    expect(next.result).toEqual(result('[MASKED] fresh'));
    expect(persist(original, ctx)).toEqual({ message: 'cold' });
    expect(persist(next.result, ctx).message).toMatchObject(next.result);
    const keyOnly = { sessionKey: 'one' };
    const keyed = await middleware(original, keyOnly);
    expect(persist(original, keyOnly).message).toMatchObject(keyed.result);
    expect(persist(original, { sessionKey: 'two' })).toEqual({ message: 'cold' });
    await middleware(original, {});
    expect(persist(original, {})).toEqual({ message: 'cold' });
    expect(decide).toHaveBeenCalledTimes(4);
  });

  describe('mask delivery ownership', () => {
    const result = text => ({ content: [{ type: 'text', text }] });
    const partial = result('bravoKED]');
    const full = result('[MASKED]');
    async function deliveries() {
      const ctx = { sessionId: 'same' };
      let seq = 0;
      const { middleware, persist, spawnSyncImpl } = await cacheClient(({ toolResponse, toolUseId }) => ({
        action: 'mask', sanitizedToolResponse: typeof toolResponse === 'string' ? '[MASKED]' : full,
        maskVerificationId: toolUseId === 'reused' ? String(++seq) : toolUseId,
      }));
      const deliver = async (payload, id) => (await middleware(payload, ctx, id)).result;
      const check = (payload, id) => {
        spawnSyncImpl.mockClear();
        persist(payload, ctx, id);
        expect(spawnSyncImpl).toHaveBeenCalledOnce();
        const [, args, options] = spawnSyncImpl.mock.calls[0];
        expect(args).toContain('--verify-mask');
        return JSON.parse(options.input);
      };
      return { deliver, check };
    }

    it.each([
      ['partial then full', [partial, full]],
      ['full then partial', [full, partial]],
      ['bare string before a structured result', ['bravoKED]', full]],
      ['bare string between structured results', [full, 'bravoKED]', full]],
    ])('rechecks ambiguous deliveries without borrowing a verification ID: %s', async (_, inputs) => {
      const { deliver, check } = await deliveries();
      const delivered = await deliver(inputs[0]);
      if (typeof inputs[0] !== 'string') expect(check(delivered).mask_verification_id).toBe('1');
      for (const input of inputs.slice(1)) expect(await deliver(input)).toEqual(delivered);
      // The delayed delivery may also equal the latest original input.
      expect(check(delivered)).not.toHaveProperty('mask_verification_id');
      if (inputs.at(-1) === partial) expect(check(partial).mask_verification_id).toBe('2');
    });

    it.each([255, 256])('does not trust a delayed delivery after %i other call IDs', async count => {
      const { deliver, check } = await deliveries();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const delivered = await deliver(partial);
      for (let i = 0; i < count; i++) await deliver(partial, 'other-' + i);
      now.mockReturnValue(2_000);
      expect(await deliver(full)).toEqual(delivered);
      expect(check(delivered)).not.toHaveProperty('mask_verification_id');
      // Both the original and the delivery for a retained call remain attributable.
      for (const payload of [partial, full]) expect(check(payload, 'other-1').mask_verification_id).toBe('other-1');
      if (count === 256) {
        // The evicted record expires before the current verdict does.
        now.mockReturnValue(30_999);
        expect(check(delivered)).not.toHaveProperty('mask_verification_id');
        now.mockReturnValue(31_000);
        expect(check(delivered).mask_verification_id).toBe('2');
      }
    });
  });

  it('does not let a late middleware response replace a newer verdict for a reused call ID', async () => {
    let finish;
    const late = new Promise(resolve => { finish = resolve; });
    const verdict = text => ({ action: 'mask', sanitizedToolResponse: { content: [{ type: 'text', text }] } });
    const decide = vi.fn().mockReturnValueOnce(late).mockReturnValueOnce(verdict('new'));
    const { middleware, persist } = await cacheClient(decide);
    const original = { content: [{ type: 'text', text: 'secret' }] };
    const ctx = { sessionId: 's' };
    const old = middleware(original, { ...ctx, sessionKey: 'key' });
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    const current = await middleware(original, ctx);
    finish(verdict('old'));
    const previous = await old;
    expect(persist(previous.result, { ...ctx, sessionKey: 'key' })).toEqual({ message: 'cold' });
    expect(persist(current.result, { ...ctx, sessionKey: 'key' }).message).toMatchObject(current.result);
    expect(persist(original, { ...ctx, sessionKey: 'key' })).toEqual({ message: 'cold' });
  });

  it('never returns or caches a masked content discriminator from middleware', async () => {
    const { middleware, persist, spawnSyncImpl } = await cacheClient(() => ({
      action: 'mask', sanitizedToolResponse: { content: [{ type: '[MASKED]', text: 'normal [MASKED]' }] },
    }));
    const original = { content: [{ type: 'text', text: 'normal text' }], details: { private: 'secret' } };
    const ctx = { sessionId: 's' };
    const decision = await middleware(original, ctx);
    expect(decision.result).toEqual({ content: [{ type: 'text', text: expect.stringContaining('blocked by security policy') }] });
    expect(persist(original, ctx).message).toEqual({ role: 'toolResult', toolName: 'read', toolCallId: 'reused',
      timestamp: 123, ...decision.result });
    expect(spawnSyncImpl).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'Masking could not safely replace the matched content; blocked by security policy' },
    { reason: '[PATTERN_BLOCKED]', matches: [{ action: 'mask' }, { action: 'block' }] },
  ])('discards the original payload after mask and block: $reason', async ({ reason, matches }) => {
    const { createOpenClawInterceptor, wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?mask-failure=${Date.now()}`);
    const text = matches ? wrapHostReason('PostToolUse', reason) : reason;
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/health'
        ? { service: 'loongsuite-pilot-interceptor', status: 'ok', pid: 4242, version: '1.0.2', daemon_port: port }
        : { action: 'block', reason, matches, evaluatedRules: ['secret'] }));
    });
    writeRuntime(port);
    const spawnSyncImpl = vi.fn();
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => tmpDir, spawnSyncImpl });
    const original = { role: 'toolResult', toolCallId: 'mask-failure', toolName: 'read', timestamp: 123, isError: false,
      content: [{ type: 'text', text: 'secret' }], details: { private: 'secret' }, extra: 'secret' };
    try {
      const middleware = await interceptor.evaluate('tool_result_middleware', {
        toolName: 'read', toolCallId: 'mask-failure', sessionId: 's', result: original,
      }, {});
      expect(middleware).toEqual({ result: { content: [{ type: 'text', text }] } });
      const persisted = interceptor.evaluate('tool_result_persist', {
        toolName: 'read', toolCallId: 'mask-failure', sessionId: 's', message: original,
      }, {}, { sync: true });
      expect(persisted.message).toEqual({ role: 'toolResult', toolCallId: 'mask-failure', toolName: 'read',
        timestamp: 123, isError: false, content: [{ type: 'text', text }] });
      expect(JSON.stringify(persisted)).not.toContain('secret');
      expect(spawnSyncImpl).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('rechecks the final persist identity with cached masked content and fails closed on errors', async () => {
    const { createOpenClawInterceptor } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?mask=${Date.now()}`);
    let count = 0;
    const maskVerificationId = '4bfdcc74-1698-4402-a2b8-7bc8f3c6c63f';
    const sanitized = { content: [{ type: 'text', text: 'value [MASKED]' }], details: { status: 'completed' } };
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/health') {
        res.end(JSON.stringify({ service: 'loongsuite-pilot-interceptor', status: 'ok', pid: 4242, version: '1.0.2', daemon_port: port }));
      } else {
        count++;
        res.end(JSON.stringify({ action: 'mask', sanitizedToolResponse: sanitized, maskVerificationId, evaluatedRules: ['secret'] }));
      }
    });
    writeRuntime(port);
    process.env.INTERCEPTOR_CLI = path.join(tmpDir, 'cli.cjs');
    fs.writeFileSync(process.env.INTERCEPTOR_CLI, '');
    const spawnSyncImpl = vi.fn().mockReturnValue({ status: 0, stdout: '{"verified":true}' });
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => tmpDir, spawnSyncImpl });
    const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/pilot-probe-events-cp2.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).find(record => record.hook === 'tool_result_persist');
    const original = { ...fixture.event.message, toolCallId: 'mask-call', toolName: 'read',
      content: [{ type: 'text', text: 'value secret' }], details: { private: 'secret' }, extra: 'secret' };
    try {
      const decision = await interceptor.evaluate('tool_result_middleware', {
        toolName: 'read', toolCallId: 'mask-call',
        result: { content: original.content, details: original.details, extra: original.extra },
      }, { sessionKey: 'ctx-only' });
      expect(decision).toEqual({ result: sanitized });
      // A host mutating its return object must not corrupt the cache.
      decision.result.content[0].text = 'mutated';
      const persist = () => interceptor.evaluate('tool_result_persist', {
        toolName: 'read', toolCallId: 'mask-call',
        message: original,
      }, { sessionKey: 'ctx-only' }, { sync: true });
      const persisted = persist();
      expect(persisted).toEqual({ message: {
        role: original.role, toolCallId: 'mask-call', toolName: 'read', timestamp: original.timestamp,
        isError: original.isError, ...sanitized,
      } });
      // OpenClaw's synchronous message hook rejects replacements without a string role.
      const accepted = persisted?.message && typeof persisted.message.role === 'string' ? persisted.message : original;
      expect(accepted).toBe(persisted.message);
      expect(JSON.stringify(persisted)).not.toContain('secret');
      expect(count).toBe(1);
      const [, args, options] = spawnSyncImpl.mock.calls[0];
      expect(args).toContain('--verify-mask');
      expect(args).not.toContain(maskVerificationId);
      const checked = JSON.parse(options.input);
      expect(checked).toMatchObject({ session_key: 'ctx-only', mask_verification_id: maskVerificationId });
      expect(checked.tool_response).not.toHaveProperty('maskVerificationId');
      expect(checked.tool_response).toEqual(persisted.message);
      expect(checked).not.toHaveProperty('tool_use_id');
      expect(options.input).not.toContain('secret');
      for (const child of [
        { status: 0, stdout: '{"verified":false}' },
        { status: 0, stdout: '' },
        { status: 0, stdout: 'invalid' },
        { status: 1, stdout: '{"verified":true}' },
        { error: new Error('timeout') },
      ]) {
        spawnSyncImpl.mockReturnValueOnce(child);
        const blocked = persist();
        expect(blocked.message.role).toBe('toolResult');
        expect(blocked.message.content[0].text).toContain('blocked by security policy');
        expect(blocked.message).not.toHaveProperty('details');
        expect(JSON.stringify(blocked)).not.toContain('secret');
      }
      spawnSyncImpl.mockImplementationOnce(() => { throw new Error('spawn failed'); });
      expect(persist().message.content[0].text).toContain('blocked by security policy');
      const log = fs.readFileSync(path.join(tmpDir, 'interceptor/logs/access.log'), 'utf8');
      expect(log).toContain('mask verification failed');
      expect(log).not.toContain(maskVerificationId);
      expect(log).not.toContain('value [MASKED]');
      for (const line of log.trim().split('\n')) expect(JSON.parse(line).input).toEqual({});
      // Even a failed child with empty stdout must not replace the cached mask with allow.
      expect(persist()).toEqual(persisted);
      fs.unlinkSync(path.join(tmpDir, 'interceptor', 'runtime.json'));
      expect(persist().message.content[0].text).toContain('blocked by security policy');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('fail-opens silently when interceptor runtime is missing', async () => {
    const { createOpenClawInterceptor } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?missing=${Date.now()}`);
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => tmpDir });
    expect(interceptor.evaluate('before_tool_call', {
      toolName: 'exec',
      params: { command: 'id' },
      toolCallId: 'call-missing',
      sessionId: 's1',
    }, {})).toBeUndefined();
    expect(fs.existsSync(path.join(tmpDir, 'interceptor', 'logs', 'access.log'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'interceptor', 'tool-verdicts.json'))).toBe(false);
  });

  it('blocks before_tool_call through the daemon and fail-opens on timeout', async () => {
    const { createOpenClawInterceptor, wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?live=${Date.now()}`);
    const { server, port } = await listen((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          service: 'loongsuite-pilot-interceptor',
          status: 'ok',
          pid: 4242,
          version: '1.0.2',
          daemon_port: port,
        }));
        return;
      }
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          action: body.toolInput?.command === 'secret' ? 'block' : 'allow',
          reason: '[APIKEY_MASKED]',
          ruleId: 'apiKey',
          evaluatedRules: ['apiKey'],
        }));
      });
    });
    writeRuntime(port);
    try {
      const interceptor = createOpenClawInterceptor({ resolveDataDir: () => tmpDir });
      await expect(interceptor.evaluate('before_tool_call', {
        toolName: 'exec',
        params: { command: 'secret' },
        toolCallId: 'c1',
      }, { sessionId: 's1' })).resolves.toEqual({
        block: true,
        blockReason: wrapHostReason('PreToolUse', '[APIKEY_MASKED]'),
      });
      await expect(interceptor.evaluate('before_agent_run', { prompt: 'hello' }, {})).resolves.toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('uses spawnSync for tool_result_persist so the handler stays synchronous', async () => {
    const { createOpenClawInterceptor, wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?sync=${Date.now()}`);
    writeRuntime(18791);
    const interceptor = createOpenClawInterceptor({
      resolveDataDir: () => tmpDir,
      spawnSyncImpl: () => ({
        status: 0,
        stdout: `${JSON.stringify({
          message: {
            toolCallId: 't1',
            content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
          },
        })}\n`,
        error: undefined,
      }),
      execPath: '/usr/bin/node',
    });
    process.env.INTERCEPTOR_CLI = path.join(tmpDir, 'cli.cjs');
    fs.writeFileSync(process.env.INTERCEPTOR_CLI, '');
    const result = interceptor.evaluate('tool_result_persist', {
      toolName: 'read',
      message: { toolCallId: 't1', content: [{ type: 'text', text: 'mysql://x' }] },
    }, {}, { sync: true });
    expect(result).toEqual({
      message: {
        toolCallId: 't1',
        content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
      },
    });
  });

  it('blocks tool_result_middleware with { result } and reuses that verdict for persist', async () => {
    const { createOpenClawInterceptor, wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?mw=${Date.now()}`);
    let evaluateCount = 0;
    const { server, port } = await listen((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          service: 'loongsuite-pilot-interceptor',
          status: 'ok',
          pid: 4242,
          version: '1.0.2',
          daemon_port: port,
        }));
        return;
      }
      evaluateCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        action: 'block',
        reason: '[DATABASEURL_MASKED]',
        ruleId: 'databaseUrl',
        evaluatedRules: ['databaseUrl'],
      }));
    });
    writeRuntime(port);
    const spawnSyncImpl = vi.fn();
    const interceptor = createOpenClawInterceptor({
      resolveDataDir: () => tmpDir,
      spawnSyncImpl,
      execPath: '/usr/bin/node',
    });
    const original = {
      content: [{ type: 'text', text: 'mysql://agent:secret@127.0.0.1:3306/pilot' }],
      details: { status: 'completed' },
    };
    try {
      await expect(interceptor.evaluate('tool_result_middleware', {
        toolName: 'read',
        toolCallId: 't1',
        result: original,
      }, { sessionId: 's1' })).resolves.toEqual({
        result: {
          ...original,
          content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
        },
      });
      expect(interceptor.evaluate('tool_result_persist', {
        toolName: 'read',
        toolCallId: 't1',
        message: { toolCallId: 't1', ...original },
      }, { sessionId: 's1' }, { sync: true })).toEqual({
        message: {
          toolCallId: 't1',
          ...original,
          content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
        },
      });
      expect(evaluateCount).toBe(1);
      expect(spawnSyncImpl).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it('prefers verdict.message on pre-tool, middleware, and the persist cache', async () => {
    const { createOpenClawInterceptor, wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?message=${Date.now()}`);
    const message = '不要在对话里粘贴 AccessKey';
    const { server, port } = await listen((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          service: 'loongsuite-pilot-interceptor',
          status: 'ok',
          pid: 4242,
          version: '1.0.2',
          daemon_port: port,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        action: 'block',
        reason: '[APIKEY_MASKED]',
        message,
        ruleId: 'apiKey',
        evaluatedRules: ['apiKey'],
      }));
    });
    writeRuntime(port);
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => tmpDir });
    const original = {
      content: [{ type: 'text', text: 'mysql://agent:secret@127.0.0.1:3306/pilot' }],
      details: { status: 'completed' },
    };
    try {
      await expect(interceptor.evaluate('before_tool_call', {
        toolName: 'exec',
        params: { command: 'secret' },
        toolCallId: 'call-msg',
        sessionId: 's1',
      }, {})).resolves.toEqual({
        block: true,
        blockReason: wrapHostReason('PreToolUse', message),
      });
      await expect(interceptor.evaluate('tool_result_middleware', {
        toolName: 'read',
        toolCallId: 't-msg',
        result: original,
      }, { sessionId: 's1' })).resolves.toEqual({
        result: {
          ...original,
          content: [{ type: 'text', text: wrapHostReason('PostToolUse', message) }],
        },
      });
      expect(interceptor.evaluate('tool_result_persist', {
        toolName: 'read',
        toolCallId: 't-msg',
        message: { toolCallId: 't-msg', ...original },
      }, { sessionId: 's1' }, { sync: true })).toEqual({
        message: {
          toolCallId: 't-msg',
          ...original,
          content: [{ type: 'text', text: wrapHostReason('PostToolUse', message) }],
        },
      });
    } finally {
      server.close();
    }
  });
});

describe('OpenClaw plugin interceptor wiring', () => {
  it('registers intercept options on modern policy hooks only', async () => {
    const onOptions = {};
    registerPlugin(await loadPlugin(), { onOptions });
    expect(onOptions.before_agent_run).toMatchObject({ priority: 1000, timeoutMs: 8_000 });
    expect(onOptions.before_tool_call).toMatchObject({ priority: 1000, timeoutMs: 8_000 });
    expect(onOptions.tool_result_persist).toBeUndefined();
    expect(onOptions.before_message_write).toBeUndefined();
    expect(onOptions.llm_input).toBeUndefined();
  });

  it('keeps collection handlers fail-open and synchronous without a runtime', async () => {
    const handlers = registerPlugin(await loadPlugin());
    expect(handlers.before_tool_call(
      { runId: 'r1', toolName: 'exec', toolCallId: 't1', params: { command: 'true' } },
      { runId: 'r1', sessionId: 's1' },
    )).toBeUndefined();
    expect(handlers.tool_result_persist(
      { toolCallId: 't1', toolName: 'exec', message: { toolCallId: 't1', content: 'ok' } },
      { sessionKey: 'agent:main:test' },
    )).toBeUndefined();
    const stamp = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
    const logFile = path.join(tmpDir, 'logs', 'openclaw', `openclaw-${stamp}.jsonl`);
    const records = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    expect(records.some(record => record['agent.openclaw.hook'] === 'before_tool_call')).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'interceptor', 'tool-verdicts.json'))).toBe(false);
  });

  it('returns an OpenClaw block decision from before_agent_run when the daemon blocks', async () => {
    const { wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?plugin=${Date.now()}`);
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/health') {
        res.end(JSON.stringify({
          service: 'loongsuite-pilot-interceptor',
          status: 'ok',
          pid: 4242,
          version: '1.0.2',
          daemon_port: port,
        }));
        return;
      }
      res.end(JSON.stringify({
        action: 'block',
        reason: '[APIKEY_MASKED]',
        ruleId: 'apiKey',
        evaluatedRules: ['apiKey'],
      }));
    });
    writeRuntime(port);
    try {
      const handlers = registerPlugin(await loadPlugin());
      await expect(handlers.before_agent_run(
        { runId: 'r1', prompt: 'sk-secret' },
        { runId: 'r1', sessionId: 's1' },
      )).resolves.toEqual({
        outcome: 'block',
        reason: '[APIKEY_MASKED]',
        message: wrapHostReason('UserPromptSubmit', '[APIKEY_MASKED]'),
      });
    } finally {
      server.close();
    }
  });

  it('registers same-turn tool-result middleware when the host API exists', async () => {
    const registerAgentToolResultMiddleware = vi.fn();
    registerPlugin(await loadPlugin(), { api: { registerAgentToolResultMiddleware } });
    expect(registerAgentToolResultMiddleware).toHaveBeenCalledTimes(1);
    expect(registerAgentToolResultMiddleware.mock.calls[0][1]).toEqual({ runtimes: ['openclaw'] });
  });

  it('does not register tool-result middleware on the legacy adapter', async () => {
    const registerAgentToolResultMiddleware = vi.fn();
    const plugin = await loadPlugin();
    plugin.register({
      registrationMode: 'full',
      runtime: { version: '2026.3.8' },
      on: () => undefined,
      registerAgentToolResultMiddleware,
    });
    expect(registerAgentToolResultMiddleware).not.toHaveBeenCalled();
  });

  it('fail-opens when middleware registration is rejected by the host', async () => {
    const plugin = await loadPlugin();
    expect(() => registerPlugin(plugin, {
      api: {
        registerAgentToolResultMiddleware: () => {
          throw new Error('only bundled plugins can register agent tool result middleware');
        },
      },
    })).not.toThrow();
  });

  it('middleware fail-opens without throwing when interceptor runtime is missing', async () => {
    const middlewares = [];
    registerPlugin(await loadPlugin(), {
      api: {
        registerAgentToolResultMiddleware: (handler) => {
          middlewares.push(handler);
        },
      },
    });
    await expect(middlewares[0]({
      toolName: 'read',
      toolCallId: 't1',
      result: { content: [{ type: 'text', text: 'ok' }] },
    }, {})).resolves.toBeUndefined();
  });

  it('returns { result } from tool-result middleware when the daemon blocks', async () => {
    const { wrapHostReason } = await import(/* @vite-ignore */ `${INTERCEPTOR_PATH}?mw-plugin=${Date.now()}`);
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/health') {
        res.end(JSON.stringify({
          service: 'loongsuite-pilot-interceptor',
          status: 'ok',
          pid: 4242,
          version: '1.0.2',
          daemon_port: port,
        }));
        return;
      }
      res.end(JSON.stringify({
        action: 'block',
        reason: '[DATABASEURL_MASKED]',
        ruleId: 'databaseUrl',
        evaluatedRules: ['databaseUrl'],
      }));
    });
    writeRuntime(port);
    const middlewares = [];
    try {
      const handlers = registerPlugin(await loadPlugin(), {
        api: {
          registerAgentToolResultMiddleware: (handler, opts) => {
            middlewares.push({ handler, opts });
          },
        },
      });
      expect(middlewares).toHaveLength(1);
      const original = {
        content: [{ type: 'text', text: 'mysql://agent:secret@127.0.0.1:3306/pilot' }],
        details: { status: 'completed' },
      };
      const decision = await middlewares[0].handler({
        toolName: 'read',
        toolCallId: 't1',
        sessionKey: 'agent:main:one',
        args: { path: '/tmp/notes' },
        result: original,
      }, {});
      expect(decision).toEqual({
        result: {
          ...original,
          content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
        },
      });
      const persist = sessionKey => handlers.tool_result_persist({
        sessionKey, toolName: 'read', toolCallId: 't1', message: { role: 'toolResult', ...decision.result },
      }, {});
      expect(persist('agent:main:one')?.message.content).toEqual(decision.result.content);
      expect(persist('agent:main:two')).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('declares the installed-plugin middleware contract', () => {
    const manifestPath = path.resolve(__dirname, '../../../../assets/plugins/openclaw/openclaw.plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(manifest.contracts.agentToolResultMiddleware).toEqual(['openclaw']);
  });
});
