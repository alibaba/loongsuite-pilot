import { buildSync } from 'esbuild';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hostRedactBody } from '../../../src/interceptor/adapters/redact.js';
import { fitsRedactTransport, INTERCEPTOR_CLI_STDOUT_MAX_BYTES, REDACT_TRANSPORT_BLOCK_REASON } from '../../../assets/plugins/openclaw/redact-result.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'pilot-redact-native-'));
const cli = join(directory, 'cli.cjs');
beforeAll(() => {
  buildSync({ entryPoints: [join(root, 'tests/fixtures/interceptor/redact-cli.ts')], outfile: cli,
    platform: 'node', target: 'es2022', format: 'cjs', bundle: true, packages: 'external',
    banner: { js: "process.env.LOG_LEVEL = 'silent';" } });
  vi.stubEnv('INTERCEPTOR_CLI', cli);
});
afterAll(() => { vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

function hostAccept(original: Record<string, unknown>, replacement: Record<string, unknown> | undefined) {
  // The native synchronous OpenClaw hook rejects replacement messages without a role.
  return replacement && typeof replacement.role === 'string' ? replacement : original;
}

describe('redact host transport', () => {
  it('uses the current persisted envelope and never restores original payload or foreign identity', () => {
    const fixture = readFileSync(join(root, 'tests/unit/hooks/openclaw/fixtures/pilot-probe-events-cp2.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).find(row => row.hook === 'tool_result_persist');
    const original = { ...fixture.event.message, details: { private: 'secret' }, extra: 'secret' };
    const result = hostRedactBody({ agent: 'openclaw', event: 'PostToolUse', toolResponse: original,
      toolName: original.toolName, toolUseId: original.toolCallId, raw: { openclaw_hook: 'tool_result_persist' } },
    { action: 'redact', evaluatedRules: [], sanitizedToolResponse: {
      role: 'untrusted', toolName: 'other-tool', toolCallId: 'other-call', timestamp: 0, isError: true,
      content: [{ type: 'text', text: '[REDACTED]' }],
    } });
    expect(result).toEqual({ message: {
      role: original.role, toolName: original.toolName, toolCallId: original.toolCallId,
      timestamp: original.timestamp, isError: original.isError, content: [{ type: 'text', text: '[REDACTED]' }],
    } });
    const accepted = hostAccept(original, result?.message as Record<string, unknown>);
    expect(accepted).toBe(result?.message);
    expect(JSON.stringify(accepted)).not.toContain('secret');
  });

  it.each([
    ['ASCII', 'x'.repeat(1200000), false],
    ['UTF-8', '中'.repeat(600000), false],
    ['JSON escapes', '\u0000'.repeat(250000), false],
    ['replacement expansion', 'secret '.repeat(600), true],
  ])('transfers a large %s result through an actual cold-cache spawnSync', async (_label, text, expand) => {
    const pluginPath = join(root, 'assets/plugins/openclaw/interceptor.mjs');
    const { createOpenClawInterceptor } = await import(/* @vite-ignore */ pluginPath);
    const dataDir = join(directory, String(_label).replace(/[^a-z]/gi, ''));
    mkdirSync(join(dataDir, 'interceptor'), { recursive: true });
    writeFileSync(join(dataDir, 'interceptor/runtime.json'), JSON.stringify({ service: 'loongsuite-pilot-interceptor',
      status: 'ok', pid: 123, version: 'fixture', daemon_port: 12345 }));
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => dataDir,
      execPath: process.execPath, env: { ...process.env, NODE_PATH: join(root, 'node_modules') } });
    const original = { role: 'toolResult', toolCallId: 'native-call', toolName: 'read', timestamp: 123, isError: false,
      content: [{ type: 'text', text: `${text}secret` }], details: { expand } };
    expect(Buffer.byteLength(JSON.stringify(original), 'utf8')).toBeLessThan(5 * 1024 * 1024);
    const result = interceptor.evaluate('tool_result_persist', { toolName: 'read', toolCallId: 'native-call', message: original }, {}, { sync: true });
    const accepted = hostAccept(original, result?.message);
    expect(accepted).toBe(result?.message);
    const replacement = expand ? 'R'.repeat(2000) : '[REDACTED]';
    expect(accepted.content).toEqual([{ type: 'text', text: `${text}secret`.replaceAll('secret', replacement) }]);
    expect(fitsRedactTransport(result)).toBe(true);
    expect(existsSync(join(dataDir, 'interceptor/logs/access.log'))).toBe(false);
  }, 10000);

  it('replaces an over-budget serialized UTF-8 verdict with a compact blocked result', async () => {
    expect(fitsRedactTransport({ text: '\u0000'.repeat(1500000) })).toBe(false);
    expect(INTERCEPTOR_CLI_STDOUT_MAX_BYTES).toBe(8 * 1024 * 1024);
    const { createOpenClawInterceptor } = await import(/* @vite-ignore */ join(root, 'assets/plugins/openclaw/interceptor.mjs'));
    const dataDir = join(directory, 'over-limit');
    mkdirSync(join(dataDir, 'interceptor'), { recursive: true });
    writeFileSync(join(dataDir, 'interceptor/runtime.json'), JSON.stringify({ service: 'loongsuite-pilot-interceptor',
      status: 'ok', pid: 123, version: 'fixture', daemon_port: 12345 }));
    const interceptor = createOpenClawInterceptor({ resolveDataDir: () => dataDir,
      execPath: process.execPath, env: { ...process.env, NODE_PATH: join(root, 'node_modules') } });
    const original = { role: 'toolResult', toolCallId: 'over', toolName: 'read', timestamp: 123, isError: false,
      content: [{ type: 'text', text: 'secret' }], details: { oversizedVerdict: true, private: 'secret' }, extra: 'secret' };
    const result = interceptor.evaluate('tool_result_persist', { toolName: 'read', toolCallId: 'over', message: original }, {}, { sync: true });
    const accepted = hostAccept(original, result?.message);
    expect(accepted).toBe(result?.message);
    expect(accepted.content).toEqual([{ type: 'text', text: REDACT_TRANSPORT_BLOCK_REASON }]);
    expect(JSON.stringify(accepted)).not.toContain('secret');
    expect(fitsRedactTransport(result)).toBe(true);
  }, 10000);
});
