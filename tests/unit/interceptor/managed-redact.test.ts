import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManagedInterceptorConfig } from '../../../src/interceptor/managed/config.js';
import { ManagedRuleEngine } from '../../../src/interceptor/managed/engine.js';
import { ManagedRegexRunner, ManagedRegexTimeoutError, ManagedRegexCancelledError } from '../../../src/interceptor/managed/regex-runner.js';
import { createInterceptorServer } from '../../../src/interceptor/daemon/server.js';
import { DaemonClient } from '../../../src/interceptor/cli/daemon-client.js';
import { emitVerdict } from '../../../src/interceptor/cli/hook.js';
import { ToolVerdictStore } from '../../../src/interceptor/tool-verdict-store.js';
import type { HookRequest } from '../../../src/interceptor/types.js';

const regex = new ManagedRegexRunner(2000);
beforeAll(() => regex.test('warm', 'warm', 5000));
afterAll(() => regex.stop());
const base = { id: 'secret', version: '1', kind: 'pattern', match: 'substring', keywords: ['secret'],
  action: 'redact', agents: ['qoder', 'openclaw', 'qwen-work-cn', 'workbuddy'], events: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'] };
const request: HookRequest = { agent: 'qoder', event: 'PostToolUse', toolName: 'read', toolInput: {},
  toolResponse: { content: [{ type: 'text', text: 'use secret then secret' }], details: { value: 'secret', count: 2 } }, raw: {} };
function engine(rules: unknown[] = [base]): ManagedRuleEngine {
  return new ManagedRuleEngine({ config: parseManagedInterceptorConfig({ interceptor: { rules } }),
    rules: [], runners: {}, regex, regexTimeoutMs: 2000, budgetMs: 10000 });
}

describe('managed redaction', () => {
  it('defaults replacement, supports literal replacement text and preserves structure', async () => {
    const result = await engine().evaluate(request);
    expect(result).toMatchObject({ action: 'redact', matched: true, sanitizedToolResponse: {
      content: [{ type: 'text', text: 'use [REDACTED] then [REDACTED]' }], details: { value: '[REDACTED]', count: 2 },
    } });
    expect(JSON.stringify(request.toolResponse)).toContain('secret');
    expect(await engine([{ ...base, replacement: '$&$1' }]).evaluate(request))
      .toMatchObject({ action: 'redact', sanitizedToolResponse: { details: { value: '$&$1' } } });
    expect(await engine([{ ...base, replacement: '' }]).evaluate(request))
      .toMatchObject({ action: 'redact', sanitizedToolResponse: { details: { value: '' } } });
  });

  it('redacts repeated regex matches and overlapping literals completely', async () => {
    expect(await engine([{ ...base, match: 'regex', pattern: 's[e]+cret' }]).evaluate(request))
      .toMatchObject({ action: 'redact', sanitizedToolResponse: { details: { value: '[REDACTED]' } } });
    expect(await engine([{ ...base, keywords: ['ab', 'abc', 'bcd'] }])
      .evaluate({ ...request, toolResponse: 'abcd ab' })).toMatchObject({ action: 'redact', sanitizedToolResponse: '[REDACTED] [REDACTED]' });
  });

  it('checks every policy against the original, keeps log hits, and gives block precedence', async () => {
    const result = await engine([{ ...base, id: 'log', action: 'log' }, base,
      { ...base, id: 'block', action: 'block' }]).evaluate(request);
    expect(result.action).toBe('block');
    expect(result.ruleId).toBe('block');
    expect(result.matches?.map(hit => hit.action)).toEqual(['log', 'redact', 'block']);
    expect(result).not.toHaveProperty('sanitizedToolResponse');
  });

  it('blocks unsupported hooks, nonreplaceable and cross-leaf matches', async () => {
    for (const extra of [
      { event: 'PreToolUse' as const }, { event: 'UserPromptSubmit' as const },
      { toolName: 'secret', toolResponse: 'safe' }, { toolInput: { secret: 'secret' }, toolResponse: 'safe' },
    ]) expect((await engine().evaluate({ ...request, ...extra })).action).toBe('block');
    expect((await engine([{ ...base, keywords: ['42'] }]).evaluate({ ...request, toolResponse: 42 })).action).toBe('block');
    expect((await engine([{ ...base, match: 'regex', pattern: 'sec\\nret' }])
      .evaluate({ ...request, toolResponse: ['sec', 'ret'] })).action).toBe('block');
  });

  it('blocks residual matches, reintroduced values and bounded output expansion', async () => {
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

  it('rejects redact for scripts and HTTP and invalid replacement values', () => {
    for (const rule of [{ ...base, kind: 'script', shell: 'sh' }, { ...base, kind: 'http', url: 'https://example.com' },
      { ...base, replacement: 123 }, { ...base, replacement: 'x'.repeat(2001) }]) {
      expect(() => engine([rule])).toThrow();
    }
  });

  it.each([new ManagedRegexTimeoutError(), new ManagedRegexCancelledError()])(
    'blocks after a confirmed match when replacement fails: %s', async error => {
      const replace = vi.spyOn(regex, 'redact').mockRejectedValueOnce(error);
      try {
        expect(await engine().evaluate(request)).toMatchObject({ action: 'block', matched: true });
      } finally { replace.mockRestore(); }
    },
  );

  it('restores redact metadata through checkpoint without storing replacement content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pilot-redact-checkpoint-'));
    const file = join(dir, 'verdicts.json');
    try {
      const key = { sessionId: 's', toolUseId: 'call', phase: 'PostToolUse' as const };
      const store = new ToolVerdictStore(file);
      store.put(key, { action: 'redact', ruleId: 'secret', ruleVersion: '1' });
      await store.checkpoint();
      const restored = new ToolVerdictStore(file);
      restored.restore();
      expect(restored.getSnapshot(key)).toEqual({ action: 'redact', ruleId: 'secret', ruleVersion: '1' });
      expect(await readFile(file, 'utf8')).not.toContain('sanitizedToolResponse');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('passes sanitized content through real daemon/client/CLI and persists metadata only', async () => {
    const access: unknown[] = [];
    const store = new ToolVerdictStore('/unused-redact-test-checkpoint');
    const server = createInterceptorServer({ port: 0, version: 'redact-test', engine: engine(),
      writeAccessLog: entry => access.push(entry), writeToolVerdict: (key, snapshot) => store.put(key, snapshot) });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    try {
      const req = { ...request, sessionId: 'session', toolUseId: 'call' };
      const verdict = await new DaemonClient(address.port).checkHook(req);
      let stdout = '';
      emitVerdict(req, verdict.action, verdict.reason, text => { stdout += text; }, verdict.message, verdict);
      const rendered = JSON.parse(stdout);
      expect(rendered.hookSpecificOutput.updatedToolOutput).toContain('[REDACTED]');
      expect(stdout).not.toContain('secret');
      expect(store.get({ sessionId: 'session', toolUseId: 'call', phase: 'PostToolUse' })).toBe('redact');
      expect(access[0]).not.toHaveProperty('result.sanitizedToolResponse');
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/hooks/qwenwork`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: 'secret' }),
      });
      expect(await response.json()).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: '[REDACTED]' } });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
