import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalizeOpenClawHook,
  openClawBlockResult,
  parseOpenClawHookRequest,
  renderOpenClawBlock,
} from '../../../src/interceptor/adapters/openclaw.js';
import { wrapHostReason } from '../../../src/interceptor/adapters/reason.js';
import { emitVerdict, runHook } from '../../../src/interceptor/cli/hook.js';
import { ManagedRuleEngine } from '../../../src/interceptor/managed/engine.js';
import { ManagedRegexRunner } from '../../../src/interceptor/managed/regex-runner.js';
import type { HookRequest } from '../../../src/interceptor/types.js';
import { MASK_INCOMPLETE_BLOCK_REASON } from '../../../assets/plugins/openclaw/mask-result.mjs';

function baseRequest(overrides: Partial<HookRequest> = {}): HookRequest {
  return {
    agent: 'openclaw',
    event: 'UserPromptSubmit',
    prompt: 'secret',
    raw: {},
    ...overrides,
  };
}

describe('OpenClaw adapter', () => {
  it.each([
    ['text', { type: 'text', text: 'normal text' }],
    ['signature', { type: 'text', text: 'normal', textSignature: 'signature' }],
    ['png', { type: 'image', mimeType: 'image/png', data: 'YWJj' }],
    ['YWJj', { type: 'image', mimeType: 'image/png', data: 'YWJj' }],
  ] as const)('blocks a match on content protocol field %s for middleware and cold persist', async (keyword, block) => {
    const regex = new ManagedRegexRunner(2000);
    try {
      const engine = new ManagedRuleEngine({ config: { rules: [{
        kind: 'pattern', id: 'protocol', version: '1', match: 'substring', keywords: [keyword],
        action: 'mask', agents: ['openclaw'], events: ['PostToolUse'],
      }] }, rules: [], runners: {}, regex, regexTimeoutMs: 2000 });
      for (const hook of ['tool_result_middleware', 'tool_result_persist']) {
        const request = baseRequest({ event: 'PostToolUse', raw: { openclaw_hook: hook },
          toolResponse: { role: 'toolResult', toolCallId: 'call', content: [block], details: { value: 'secret' } } });
        const verdict = await engine.evaluate(request);
        expect(verdict).toMatchObject({ action: 'block', reason: MASK_INCOMPLETE_BLOCK_REASON });
        let stdout = '';
        emitVerdict(request, verdict.action, verdict.reason, text => { stdout += text; }, verdict.message, verdict);
        const content = [{ type: 'text', text: MASK_INCOMPLETE_BLOCK_REASON }];
        expect(JSON.parse(stdout)).toEqual(hook === 'tool_result_middleware' ? { result: { content } }
          : { message: { role: 'toolResult', toolCallId: 'call', content } });
      }
    } finally { regex.stop(); }
  });

  it.each(['tool_result_middleware', 'tool_result_persist'])('does not restore masked fields on a later block in %s', hook => {
    const request = baseRequest({ event: 'PostToolUse', raw: { openclaw_hook: hook },
      toolResponse: { role: 'toolResult', toolCallId: 'call', details: { value: 'secret' }, extra: 'secret' } });
    const block = { matched: true, ruleId: 'block', ruleVersion: '1', reason: '[PATTERN_BLOCKED]', action: 'block' } as const;
    let stdout = '';
    emitVerdict(request, 'block', block.reason, text => { stdout += text; }, 'denied', {
      action: 'block', evaluatedRules: ['mask', 'block'], matches: [{ ...block, ruleId: 'mask', action: 'mask' }, block],
    });
    const output = JSON.parse(stdout);
    const content = [{ type: 'text', text: wrapHostReason('PostToolUse', 'denied') }];
    expect(output).toEqual(hook === 'tool_result_middleware' ? { result: { content } }
      : { message: { role: 'toolResult', toolCallId: 'call', content } });
  });

  it('only explicitly verifies clean cached messages and checks the persisted role in the engine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openclaw-mask-check-'));
    const runtimePath = join(dir, 'runtime.json');
    const health = { service: 'loongsuite-pilot-interceptor', status: 'ok', pid: 123, version: '1', daemon_port: 18791 } as const;
    const regex = new ManagedRegexRunner(2000);
    try {
      writeFileSync(runtimePath, JSON.stringify(health));
      const engine = new ManagedRuleEngine({ config: { rules: [{
        kind: 'pattern', id: 'role', version: '1', match: 'substring', keywords: ['toolResult'],
        action: 'mask', agents: ['openclaw'], events: ['PostToolUse'],
      }] }, rules: [], runners: {}, regex, regexTimeoutMs: 2000 });
      for (const [role, failed, verified] of [['toolResult', false, false], ['other', false, true], ['other', true, false]] as const) {
        let stdout = '';
        await runHook(['--agent', 'openclaw', '--verify-mask'], {
          runtimePath, writeStdout: text => { stdout += text; }, log() {},
          readStdin: async () => JSON.stringify({ openclaw_hook: 'tool_result_persist', session_key: 'ctx', mask_verification_id: 'receipt',
            tool_response: { role, toolCallId: 'call', content: [{ type: 'text', text: '[MASKED]' }] } }),
          createClient: () => ({ health: async () => health, checkHook: async req => {
            expect(req.toolUseId).toBeUndefined();
            expect(req).toMatchObject({ sessionKey: 'ctx', maskVerificationId: 'receipt' });
            expect(req.raw).toEqual({ openclaw_hook: 'tool_result_persist', verify_mask: true });
            return failed ? { action: 'allow', failOpen: true, evaluatedRules: [] } : engine.evaluate(req);
          } }),
        });
        expect(JSON.parse(stdout)).toEqual({ verified });
      }
    } finally {
      regex.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps native OpenClaw hook names onto interceptor events', () => {
    expect(canonicalizeOpenClawHook('before_agent_run')).toBe('UserPromptSubmit');
    expect(canonicalizeOpenClawHook('before_tool_call')).toBe('PreToolUse');
    expect(canonicalizeOpenClawHook('tool_result_middleware')).toBe('PostToolUse');
    expect(canonicalizeOpenClawHook('tool_result_persist')).toBe('PostToolUse');
    expect(canonicalizeOpenClawHook('Stop')).toBeNull();
  });

  it('parses native OpenClaw prompt and tool payloads', () => {
    expect(parseOpenClawHookRequest({
      openclaw_hook: 'before_agent_run',
      prompt: 'export KEY=sk-test',
      sessionId: 's1',
      cwd: '/tmp/proj',
    })).toMatchObject({
      agent: 'openclaw',
      event: 'UserPromptSubmit',
      prompt: 'export KEY=sk-test',
      sessionId: 's1',
      cwd: '/tmp/proj',
    });

    expect(parseOpenClawHookRequest({
      hook: 'before_tool_call',
      toolName: 'exec',
      params: { command: 'id' },
      toolCallId: 'call_1',
    })).toMatchObject({
      event: 'PreToolUse',
      toolName: 'exec',
      toolInput: { command: 'id' },
      toolUseId: 'call_1',
    });
  });

  it('keeps the persisted tool message as PostToolUse toolResponse', () => {
    const message = { toolCallId: 't1', content: [{ type: 'text', text: 'secret' }] };
    expect(parseOpenClawHookRequest({
      openclaw_hook: 'tool_result_persist',
      toolName: 'read',
      message,
    })?.toolResponse).toEqual(message);
  });

  it('renders before_agent_run as outcome=block with an internal reason and user message', () => {
    const rendered = JSON.parse(renderOpenClawBlock(baseRequest(), '[APIKEY_MASKED]'));
    expect(rendered).toEqual({
      outcome: 'block',
      reason: '[APIKEY_MASKED]',
      message: wrapHostReason('UserPromptSubmit', '[APIKEY_MASKED]'),
    });
  });

  it('renders before_tool_call as block + blockReason', () => {
    expect(openClawBlockResult(baseRequest({ event: 'PreToolUse' }), '[APIKEY_MASKED]')).toEqual({
      block: true,
      blockReason: wrapHostReason('PreToolUse', '[APIKEY_MASKED]'),
    });
  });

  it('renders tool_result_persist by replacing message content', () => {
    const result = openClawBlockResult(baseRequest({
      event: 'PostToolUse',
      toolResponse: { toolCallId: 't1', content: [{ type: 'text', text: 'mysql://user:pass@127.0.0.1/db' }] },
    }), '[DATABASEURL_MASKED]');
    expect(result).toEqual({
      message: {
        toolCallId: 't1',
        content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
      },
    });
  });

  it('renders tool_result_middleware as result for the same-turn model path', () => {
    const original = {
      content: [{ type: 'text', text: 'mysql://user:pass@127.0.0.1/db' }],
      details: { status: 'completed' },
    };
    const result = openClawBlockResult(baseRequest({
      event: 'PostToolUse',
      toolResponse: original,
      raw: { openclaw_hook: 'tool_result_middleware' },
    }), '[DATABASEURL_MASKED]');
    expect(result).toEqual({
      result: {
        ...original,
        content: [{ type: 'text', text: wrapHostReason('PostToolUse', '[DATABASEURL_MASKED]') }],
      },
    });
  });
});
