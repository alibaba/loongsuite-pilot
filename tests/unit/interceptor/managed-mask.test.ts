import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManagedInterceptorConfig, scriptRulesOf } from '../../../src/interceptor/managed/config.js';
import { ManagedRuleEngine } from '../../../src/interceptor/managed/engine.js';
import { ManagedRegexRunner, ManagedRegexTimeoutError, ManagedRegexCancelledError } from '../../../src/interceptor/managed/regex-runner.js';
import { createInterceptorServer } from '../../../src/interceptor/daemon/server.js';
import { DaemonClient } from '../../../src/interceptor/cli/daemon-client.js';
import { emitVerdict } from '../../../src/interceptor/cli/hook.js';
import { ToolVerdictStore } from '../../../src/interceptor/tool-verdict-store.js';
import type { HookRequest } from '../../../src/interceptor/types.js';
import { loadMaskPlan } from '../../../src/mask/rule-loader.js';
import { maskString } from '../../../src/mask/string-masker.js';
import { guardrailSnapshotFromVerdict } from '../../../src/interceptor/guardrail.js';

const regex = new ManagedRegexRunner(2000);
beforeAll(() => regex.test('warm', 'warm', 5000));
afterAll(() => regex.stop());
const base = { id: 'secret', version: '1', kind: 'pattern', match: 'substring', keywords: ['secret'],
  action: 'mask', agents: ['qoder', 'openclaw', 'qwen-work-cn', 'workbuddy'], events: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'] };
const request: HookRequest = { agent: 'qoder', event: 'PostToolUse', toolName: 'read', toolInput: {},
  toolResponse: { content: [{ type: 'text', text: 'use secret then secret' }], details: { value: 'secret', count: 2 } }, raw: {} };
function engine(rules: unknown[] = [base]): ManagedRuleEngine {
  return new ManagedRuleEngine({ config: parseManagedInterceptorConfig({ interceptor: { rules } }),
    rules: [], runners: {}, regex, regexTimeoutMs: 2000, budgetMs: 10000 });
}

describe('managed masking', () => {
  it('uses the same fixed markers as collection for exact matches, leaving unrelated values alone', async () => {
    const plan = loadMaskPlan({ mode: 'all', types: [], replacementMode: 'placeholder' });
    const keys = ['sk-abcdefghijklmnopqrst', 'sk-proj-abcdefghijklmnopqrst', 'sk-abcdefghijklmnop_qrstuvwxyz'];
    const phone = '13800001234';
    const text = [...keys, phone].join(' ');
    const pattern = plan.rules.find(rule => rule.id === 'apiKey.openaiCompatible')!.pattern;
    const rules = [{ ...base, id: 'keys', match: 'regex', pattern }, { ...base, keywords: [phone] }];
    const toolResponse = { values: [null, true, 42, '', text], other: 'alice@example.com sk-abcdefghijklmnop' };
    const verdict = await engine(rules).evaluate({ ...request, toolResponse });
    expect(maskString(text, plan)).toBe('[APIKEY_MASKED] [APIKEY_MASKED] [APIKEY_MASKED] [PHONE_MASKED]');
    expect(verdict).toMatchObject({
      action: 'mask', ruleId: 'keys',
      sanitizedToolResponse: { ...toolResponse, values: [null, true, 42, '', maskString(text, plan)] },
    });
    expect(guardrailSnapshotFromVerdict(verdict)).toEqual({ action: 'mask', ruleId: 'keys', ruleVersion: '1' });
    const override = await engine([{ ...rules[0], replacement: '' }]).evaluate({ ...request, toolResponse: keys[0] });
    expect(override.sanitizedToolResponse).toBe('');
  });

  it('merges overlapping rules on the original text in either order and honors literal overrides', async () => {
    const prefix = { ...base, keywords: ['token='] };
    const whole = { ...base, id: 'whole', match: 'regex', pattern: 'token=[A-Za-z0-9]+' };
    const req = { ...request, toolInput: { file: '中文🙂' }, toolResponse: ['token=Example1234', { text: 'token=Other' }] };
    for (const rules of [[prefix, whole], [whole, prefix]]) {
      const result = await engine(rules).evaluate(req);
      expect(result.matches?.map(hit => hit.ruleId)).toEqual(rules.map(rule => rule.id));
      expect(result).toMatchObject({ action: 'mask', sanitizedToolResponse: ['[MASKED]', { text: '[MASKED]' }] });
    }
    const result = await engine([{ ...prefix, replacement: '$1' }, { ...whole, replacement: 'other' }]).evaluate(req);
    expect(result.sanitizedToolResponse).toEqual(['$1', { text: '$1' }]);
  });

  it('blocks a cross-leaf hit even when another mask would erase its prefix', async () => {
    const rules = [base, { ...base, id: 'across', match: 'regex', pattern: 'secret\\nvalue' }];
    const verdict = await engine(rules).evaluate({ ...request, toolResponse: ['secret', 'value'] });
    expect(verdict.action).toBe('block');
    expect(verdict).not.toHaveProperty('sanitizedToolResponse');
  });

  it('normalizes the earlier spelling on input and keeps its pattern-only restriction', async () => {
    const legacy = { ...base, action: 'redact' };
    const verdict = await engine([legacy]).evaluate(request);
    expect(verdict).toMatchObject({ action: 'mask', matches: [{ action: 'mask' }] });
    expect(() => engine([{ ...legacy, kind: 'script', shell: 'sh' }])).toThrow();
  });

  it('defaults replacement, supports literal replacement text and preserves structure', async () => {
    const result = await engine().evaluate(request);
    expect(result).toMatchObject({ action: 'mask', matched: true, sanitizedToolResponse: {
      content: [{ type: 'text', text: 'use [MASKED] then [MASKED]' }], details: { value: '[MASKED]', count: 2 },
    } });
    expect(JSON.stringify(request.toolResponse)).toContain('secret');
    expect(await engine([{ ...base, replacement: '$&$1' }]).evaluate(request))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: { details: { value: '$&$1' } } });
    expect(await engine([{ ...base, replacement: '' }]).evaluate(request))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: { details: { value: '' } } });
  });

  it('masks repeated regex matches and overlapping literals completely', async () => {
    expect(await engine([{ ...base, match: 'regex', pattern: 's[e]+cret' }]).evaluate(request))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: { details: { value: '[MASKED]' } } });
    expect(await engine([{ ...base, keywords: ['ab', 'abc', 'bcd'] }])
      .evaluate({ ...request, toolResponse: 'abcd ab' })).toMatchObject({ action: 'mask', sanitizedToolResponse: '[MASKED] [MASKED]' });
  });

  it('merges overlapping starts of a single regex and blocks empty or excessive ranges', async () => {
    const evaluate = (pattern: string, toolResponse: string) =>
      engine([{ ...base, match: 'regex', pattern }]).evaluate({ ...request, toolResponse });
    expect(await evaluate('(?:^| )secret=[A-Z]+(?: |$)', 'test secret=AAA secret=BBB secret=CCC'))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: 'test[MASKED]' });
    expect(await evaluate('aba', 'ababa')).toMatchObject({ action: 'mask', sanitizedToolResponse: '[MASKED]' });
    expect((await evaluate('\\b', 'ababa')).action).toBe('block');
    expect((await evaluate('aa', 'a'.repeat(100002))).action).toBe('block');
  });

  it.each([undefined, 'Static policy message'])('drops script echoes on mask while preserving policy metadata (%s)', async message => {
    const script = { ...base, kind: 'script', shell: 'sh', id: 'deny', action: 'block', message };
    const config = parseManagedInterceptorConfig({ interceptor: {
      rules: [{ ...script, id: 'audit', action: 'log' }, base, script],
    } });
    const engine = new ManagedRuleEngine({ config, regex, regexTimeoutMs: 2000,
      rules: scriptRulesOf(config).map(rule => ({ rule, shell: rule.shell, file: fileURLToPath(import.meta.url) })),
      runners: { sh: {
        stop() {},
        async run(_file, payload) {
          return { ok: true, stdout: JSON.stringify({ matched: true, reason: 'reported ' + JSON.parse(payload).prompt }) };
        },
      } },
    });
    const req = { ...request, toolResponse: 'a secret value' };
    const verdict = await engine.evaluate(req);
    expect(verdict).toMatchObject({ action: 'block', ruleId: 'deny', reason: 'Blocked by security policy',
      matches: [{ ruleId: 'audit' }, { ruleId: 'secret' }, { ruleId: 'deny' }] });
    expect(JSON.stringify(verdict)).not.toContain('a secret value');
    let stdout = '';
    emitVerdict(req, verdict.action, verdict.reason, text => { stdout += text; }, verdict.message, verdict);
    expect(stdout).toContain(message ?? 'Blocked by security policy');
    expect(stdout).not.toContain('a secret value');
    expect((await engine.evaluate({ ...request, toolResponse: 'public' })).reason).toContain('public');
  });

  it('checks every policy against the original, keeps log hits, and gives block precedence', async () => {
    const result = await engine([{ ...base, id: 'log', action: 'log' }, base,
      { ...base, id: 'block', action: 'block' }]).evaluate(request);
    expect(result.action).toBe('block');
    expect(result.ruleId).toBe('block');
    expect(result.matches?.map(hit => hit.action)).toEqual(['log', 'mask', 'block']);
    expect(result).not.toHaveProperty('sanitizedToolResponse');
  });

  it('skips mask rules before PostToolUse even when the hook carries a result', async () => {
    for (const event of ['UserPromptSubmit', 'PreToolUse'] as const) {
      const req = { ...request, event, prompt: 'secret', toolInput: { query: 'secret' } };
      expect(await engine().evaluate(req)).toEqual({ action: 'allow', matched: false, matches: [], evaluatedRules: [] });
      const verdict = await engine([base, { ...base, id: 'deny', action: 'block' }]).evaluate(req);
      expect(verdict).toMatchObject({ action: 'block', evaluatedRules: ['deny'], matches: [{ action: 'block' }] });
    }
  });

  it('matches, replaces and verifies only the original result, independent of prompt, name and arguments', async () => {
    const req = { ...request, prompt: 'secret', toolName: 'secret', toolInput: { query: 'secret' } };
    for (const toolResponse of [null, undefined]) {
      expect(await engine().evaluate({ ...req, toolResponse }))
        .toEqual({ action: 'allow', matched: false, matches: [], evaluatedRules: [] });
    }
    expect(await engine().evaluate({ ...req, toolResponse: 'safe' }))
      .toMatchObject({ action: 'allow', matched: false, matches: [] });
    expect(await engine([{ ...base, match: 'regex', pattern: '^secret$' }]).evaluate({ ...req, toolResponse: 'secret' }))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: '[MASKED]' });
    expect(await engine().evaluate({ ...req, toolResponse: 'use secret' }))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: 'use [MASKED]' });
  });

  it('blocks nonreplaceable and cross-leaf matches within the tool result', async () => {
    expect((await engine([{ ...base, keywords: ['42'] }]).evaluate({ ...request, toolResponse: 42 })).action).toBe('block');
    expect((await engine([{ ...base, match: 'regex', pattern: 'sec\\nret' }])
      .evaluate({ ...request, toolResponse: ['sec', 'ret'] })).action).toBe('block');
  });

  it('ignores only generated markers, including typed markers and custom text in nested results', async () => {
    const rule = { ...base, match: 'regex', pattern: '[A-Z]{6}' };
    const phone = { ...base, id: 'phone', keywords: ['13800001234'] };
    const drop = { ...base, id: 'drop', keywords: ['omit'], replacement: '' };
    const toolResponse = ['omit', '', true, 42, '中文🙂ABCDEF', { nested: ['13800001234', 'UVWXYZ'] }];
    expect(await engine([rule, phone, drop]).evaluate({ ...request, toolResponse })).toMatchObject({
      action: 'mask', sanitizedToolResponse: ['', '', true, 42, '中文🙂[MASKED]', { nested: ['[PHONE_MASKED]', '[MASKED]'] }],
    });
    // A marker already present in the input still participates in the first pass.
    expect(await engine([{ ...rule, replacement: '[HIDDEN]' }]).evaluate({ ...request, toolResponse: '[MASKED] ABCDEF' }))
      .toMatchObject({ action: 'mask', sanitizedToolResponse: '[[HIDDEN]] [HIDDEN]' });
  });

  it('does not hide a new hit crossing a marker boundary or created by deletion', async () => {
    const evaluate = (keywords: string[], replacement: string, toolResponse: string) =>
      engine([{ ...base, keywords, replacement }]).evaluate({ ...request, toolResponse });
    expect(await evaluate(['abc', 'zX'], 'XYZ', 'zabc')).toMatchObject({ action: 'block' });
    expect(await evaluate(['abc', 'xy'], '', 'xabcy')).toMatchObject({ action: 'block' });
    expect(await evaluate(['abc', 'secret'], '[secret]', 'abc')).toMatchObject({
      action: 'mask', sanitizedToolResponse: '[secret]',
    });
    expect(await evaluate(['abc', 'secret'], '[secret]', 'abc secret')).toMatchObject({ action: 'block' });
  });

  it('keeps OpenClaw offsets relative to the actual payload and invalidates them on content or policy changes', async () => {
    const rule = { ...base, match: 'regex', pattern: '[A-Z]{6}' };
    const e = engine([rule]);
    const original = { details: { note: 'ABCDEF' }, extra: 'skip me', content: [{ type: 'text', text: 'UVWXYZ' }] };
    const req: HookRequest = { ...request, agent: 'openclaw', sessionId: 'session', sessionKey: 'key', toolUseId: 'call',
      raw: { openclaw_hook: 'tool_result_middleware' }, toolResponse: original };
    const masked = await e.evaluate(req);
    expect(masked).toMatchObject({ action: 'mask', sanitizedToolResponse: { details: { note: '[MASKED]' } } });
    expect(masked.maskVerificationId).toBeTruthy();
    const message = { role: 'toolResult', toolCallId: 'call', toolName: 'test', timestamp: 1234,
      content: [{ type: 'text', text: '[MASKED]' }], details: { note: '[MASKED]' } };
    const verify: HookRequest = { ...req, toolUseId: undefined, toolResponse: message, maskVerificationId: masked.maskVerificationId,
      raw: { openclaw_hook: 'tool_result_persist', verify_mask: true } };
    expect(await e.evaluate(verify)).toMatchObject({ action: 'allow', matches: [] });
    expect(await e.evaluate({ ...verify, sessionKey: undefined })).toMatchObject({ action: 'allow' });
    for (const changed of [
      { maskVerificationId: undefined }, { maskVerificationId: 'forged' }, { sessionKey: 'other' }, { sessionId: 'other' },
      { toolResponse: { ...message, toolCallId: 'other' } },
    ]) expect(await e.evaluate({ ...verify, ...changed })).toMatchObject({ action: 'block' });
    expect(await e.evaluate({ ...req, sessionId: undefined, sessionKey: undefined })).not.toHaveProperty('maskVerificationId');
    const withoutKey = await e.evaluate({ ...req, sessionKey: undefined });
    const laterKey = { ...verify, maskVerificationId: withoutKey.maskVerificationId };
    expect(await e.evaluate(laterKey)).toMatchObject({ action: 'allow' });
    expect(await e.evaluate({ ...laterKey, sessionKey: 'other' })).toMatchObject({ action: 'block' });
    expect(await e.evaluate({ ...verify, toolResponse: { ...message, details: { note: 'SECRETS!' } } }))
      .toMatchObject({ action: 'block' });
    expect(await e.evaluate({ ...verify, toolResponse: { ...message, toolName: 'MASKED' } }))
      .toMatchObject({ action: 'block' });
    expect(await engine([{ ...rule, version: '2' }]).evaluate(verify)).toMatchObject({ action: 'block' });
    const expired = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try { expect(await e.evaluate(verify)).toMatchObject({ action: 'block' }); }
    finally { expired.mockRestore(); }
  });

  it.each([false, true])('isolates identical OpenClaw results with different marker spans (reverse=%s)', async reverse => {
    const e = engine([
      { ...base, id: 'all', keywords: ['alpha'], replacement: 'ABCDEF' },
      { ...base, id: 'prefix', keywords: ['bravo'], replacement: 'ABC' },
      { ...base, match: 'regex', pattern: '[A-Z]{6}' },
    ]);
    const req: HookRequest = { ...request, agent: 'openclaw', toolUseId: 'reused', raw: { openclaw_hook: 'tool_result_middleware' } };
    const output = (text: string) => ({ content: [{ type: 'text', text }] });
    const sessions = [{ sessionKey: 'A', text: 'alpha', action: 'allow' }, { sessionKey: 'B', text: 'bravoDEF', action: 'block' }];
    const ids = new Map<string, string>();
    for (const { sessionKey, text } of reverse ? sessions.reverse() : sessions) {
      const masked = await e.evaluate({ ...req, sessionKey, toolResponse: output(text) });
      expect(masked).toMatchObject({ action: 'mask', sanitizedToolResponse: output('ABCDEF'), maskVerificationId: expect.any(String) });
      ids.set(sessionKey, masked.maskVerificationId!);
    }
    expect(ids.get('A')).not.toBe(ids.get('B'));
    const verify: HookRequest = { ...req, toolUseId: undefined, raw: { openclaw_hook: 'tool_result_persist', verify_mask: true },
      toolResponse: { role: 'toolResult', toolCallId: 'reused', ...output('ABCDEF') } };
    for (const { sessionKey, action } of sessions) {
      expect(await e.evaluate({ ...verify, sessionKey, maskVerificationId: ids.get(sessionKey) })).toMatchObject({ action });
    }
    for (const sessionKey of ['B', undefined]) {
      expect(await e.evaluate({ ...verify, sessionKey, maskVerificationId: ids.get('A') })).toMatchObject({ action: 'block' });
    }
    // The same session and call can also be reused before the first result is persisted.
    const next = await e.evaluate({ ...req, sessionKey: 'A', toolResponse: output('bravoDEF') });
    expect(next.maskVerificationId).not.toBe(ids.get('A'));
    expect(await e.evaluate({ ...verify, sessionKey: 'A', maskVerificationId: ids.get('A') })).toMatchObject({ action: 'allow' });
    expect(await e.evaluate({ ...verify, sessionKey: 'A', maskVerificationId: next.maskVerificationId })).toMatchObject({ action: 'block' });
  });

  it('tracks markers inside OpenClaw text wrappers and escaped JSON array results', async () => {
    const replacement = '"HIDDEN"';
    const e = engine([{ ...base, match: 'regex', pattern: '[A-Z]{6}', replacement }]);
    for (const openclaw_hook of ['tool_result_middleware', 'tool_result_persist']) {
      const req: HookRequest = { ...request, agent: 'openclaw', toolUseId: 'call', raw: { openclaw_hook } };
      expect(await e.evaluate({ ...req, toolResponse: 'ABCDEF' })).toMatchObject({
        action: 'mask', sanitizedToolResponse: replacement,
      });
      const prefix = [null, true, 4, '', '🙂\n', { key: ['a"', false] }];
      expect(await e.evaluate({ ...req, toolResponse: [...prefix, { text: 'a\nABCDEF' }] })).toMatchObject({
        action: 'mask', sanitizedToolResponse: [...prefix, { text: 'a\n' + replacement }],
      });
      expect(await e.evaluate({ ...req, toolResponse: [{ ABCDEF: 'UVWXYZ' }] })).toMatchObject({ action: 'block' });
    }
  });

  it('blocks residual matches, reintroduced values and bounded output expansion', async () => {
    expect(await engine([{ ...base, match: 'regex', pattern: '[A-Z]{6,}', replacement: '[XABCDEF]' }])
      .evaluate({ ...request, toolResponse: 'ABCDEF' })).toMatchObject({ action: 'block' });
    expect((await engine([{ ...base, replacement: 'secret' }]).evaluate(request)).action).toBe('block');
    expect((await engine([base, { ...base, id: 'again', keywords: ['then'], replacement: 'secret' }]).evaluate(request)).action).toBe('block');
    expect((await engine([{ ...base, keywords: ['a'], replacement: 'x'.repeat(2000) }])
      .evaluate({ ...request, toolResponse: 'a'.repeat(3000) })).action).toBe('block');
    expect((await engine([{ ...base, keywords: ['a'] }])
      .evaluate({ ...request, toolResponse: 'a'.repeat(100001) })).action).toBe('block');
  });

  it.each([
    { keyword: 'toolResult', field: 'role', value: 'toolResult' },
    { keyword: 'secret', field: 'toolCallId', value: 'secret' },
    { keyword: 'secret', field: 'toolName', value: 'secret' },
  ])('blocks when persist must restore matched protocol identity: $field', async ({ keyword, field, value }) => {
    const req: HookRequest = {
      ...request, agent: 'openclaw', toolName: 'read', toolUseId: 'call',
      raw: { openclaw_hook: 'tool_result_persist' },
      toolResponse: { role: 'toolResult', toolCallId: 'call', toolName: 'read',
        content: [{ type: 'text', text: keyword }], details: { private: 'secret' }, extra: 'secret', [field]: value },
    };
    const verdict = await engine([{ ...base, keywords: [keyword] }]).evaluate(req);
    expect(verdict).toMatchObject({ action: 'block', matched: true });
    expect(verdict).not.toHaveProperty('sanitizedToolResponse');
    let stdout = '';
    emitVerdict(req, verdict.action, verdict.reason, text => { stdout += text; }, verdict.message, verdict);
    const body = JSON.parse(stdout);
    expect(body.message.role).toBe(field === 'role' ? value : 'toolResult');
    expect(body.message).not.toHaveProperty('details');
    expect(body.message).not.toHaveProperty('extra');
    expect(JSON.stringify(body.message.content)).not.toContain('secret');
  });

  it('rejects mask for scripts and HTTP and invalid replacement values', () => {
    for (const rule of [{ ...base, kind: 'script', shell: 'sh' }, { ...base, kind: 'http', url: 'https://example.com' },
      { ...base, replacement: 123 }, { ...base, replacement: 'x'.repeat(2001) }]) {
      expect(() => engine([rule])).toThrow();
    }
  });

  it.each([new ManagedRegexTimeoutError(), new ManagedRegexCancelledError()])(
    'blocks after a confirmed match when replacement fails: %s', async error => {
      const replace = vi.spyOn(regex, 'mask').mockRejectedValueOnce(error);
      try {
        expect(await engine().evaluate(request)).toMatchObject({ action: 'block', matched: true });
      } finally { replace.mockRestore(); }
    },
  );

  it('restores mask metadata through checkpoint without storing replacement content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pilot-mask-checkpoint-'));
    const file = join(dir, 'verdicts.json');
    try {
      const key = { sessionId: 's', toolUseId: 'call', phase: 'PostToolUse' as const };
      const store = new ToolVerdictStore(file);
      store.put(key, { action: 'mask', ruleId: 'secret', ruleVersion: '1' });
      await store.checkpoint();
      const restored = new ToolVerdictStore(file);
      restored.restore();
      expect(restored.getSnapshot(key)).toEqual({ action: 'mask', ruleId: 'secret', ruleVersion: '1' });
      const checkpoint = await readFile(file, 'utf8');
      expect(checkpoint).not.toContain('sanitizedToolResponse');
      expect(checkpoint).toContain('"mask"');
      await writeFile(file, checkpoint.replace('"mask"', '"redact"'));
      const legacy = new ToolVerdictStore(file);
      legacy.restore();
      expect(legacy.getSnapshot(key)).toEqual({ action: 'mask', ruleId: 'secret', ruleVersion: '1' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('passes sanitized content through real daemon/client/CLI and persists metadata only', async () => {
    const access: unknown[] = [];
    const store = new ToolVerdictStore('/unused-mask-test-checkpoint');
    const message = 'audit only';
    const server = createInterceptorServer({ port: 0, version: 'mask-test', engine: engine([{ ...base, message }]),
      writeAccessLog: entry => access.push(entry), writeToolVerdict: (key, snapshot) => store.put(key, snapshot) });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    try {
      const req = { ...request, sessionId: 'session', toolUseId: 'call' };
      const verdict = await new DaemonClient(address.port).checkHook(req);
      expect(verdict).toMatchObject({ action: 'mask', message, matches: [{ message }] });
      expect(guardrailSnapshotFromVerdict(verdict)).toEqual({ action: 'mask', ruleId: 'secret', ruleVersion: '1' });
      let stdout = '';
      emitVerdict(req, verdict.action, verdict.reason, text => { stdout += text; }, verdict.message, verdict);
      const rendered = JSON.parse(stdout);
      expect(rendered.hookSpecificOutput.updatedToolOutput).toContain('[MASKED]');
      expect(stdout).not.toContain(message);
      expect(stdout).not.toContain('secret');
      expect(store.get({ sessionId: 'session', toolUseId: 'call', phase: 'PostToolUse' })).toBe('mask');
      expect(access[0]).not.toHaveProperty('result.sanitizedToolResponse');
      expect(access[0]).toMatchObject({ result: { message, matches: [{ message }] } });
      const openClaw = { ...req, agent: 'openclaw' as const, raw: { openclaw_hook: 'tool_result_middleware' } };
      const masked = await new DaemonClient(address.port).checkHook(openClaw);
      expect(masked.maskVerificationId).toBeTruthy();
      let output = '';
      emitVerdict(openClaw, masked.action, masked.reason, text => { output += text; }, masked.message, masked);
      expect(JSON.parse(output)).toEqual({ result: masked.sanitizedToolResponse });
      await new DaemonClient(address.port).checkHook({ ...openClaw, toolUseId: undefined, maskVerificationId: masked.maskVerificationId,
        raw: { openclaw_hook: 'tool_result_persist', verify_mask: true },
        toolResponse: { role: 'toolResult', toolCallId: 'call', ...JSON.parse(output).result } });
      expect(JSON.stringify(access)).not.toContain(masked.maskVerificationId);
      expect(guardrailSnapshotFromVerdict(masked)).toEqual({ action: 'mask', ruleId: 'secret', ruleVersion: '1' });
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/hooks/qwenwork`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: 'secret' }),
      });
      expect(await response.json()).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: '[MASKED]' } });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
