import { buildSync } from 'esbuild';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostRedactBody } from '../../../src/interceptor/adapters/redact.js';
import { fitsRedactTransport, INTERCEPTOR_CLI_STDOUT_MAX_BYTES, REDACT_TRANSPORT_BLOCK_REASON } from '../../../assets/plugins/openclaw/redact-result.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'pilot-redact-native-'));
const cli = join(directory, 'cli.cjs');
beforeAll(() => {
  buildSync({ entryPoints: [join(root, 'tests/fixtures/interceptor/redact-cli.ts')], outfile: cli,
    platform: 'node', target: 'es2022', format: 'cjs', bundle: true, packages: 'external',
    banner: { js: "process.env.LOG_LEVEL = 'silent';" } });
});
afterAll(() => { rmSync(directory, { recursive: true, force: true }); });

function hostAccept(original: Record<string, unknown>, replacement: Record<string, unknown> | undefined) {
  // The native synchronous OpenClaw hook rejects replacement messages without a role.
  return replacement && typeof replacement.role === 'string' ? replacement : original;
}

function nativeClient(create: (overrides: Record<string, unknown>) => any, dataDir: string) {
  // Use the installed layout: a native-imported plugin may not see Vitest's env stub.
  const installed = join(dataDir, 'versions', 'fixture', 'dist', 'interceptor');
  mkdirSync(installed, { recursive: true });
  copyFileSync(cli, join(installed, 'cli.cjs'));
  writeFileSync(join(dataDir, 'current'), 'fixture\n');
  let diagnostic = 'native CLI was not launched';
  const interceptor = create({ resolveDataDir: () => dataDir,
    execPath: process.execPath, env: { ...process.env, NODE_PATH: join(root, 'node_modules') },
    // Observe the real child status; stdout always comes from the native process.
    spawnSyncImpl: (...args: Parameters<typeof spawnSync>) => {
      const child = spawnSync(...args);
      diagnostic = JSON.stringify({ status: child.status, signal: child.signal,
        error: child.error?.message, stderr: String(child.stderr ?? '').slice(0, 2000),
        stdoutBytes: Buffer.byteLength(String(child.stdout ?? ''), 'utf8') });
      return child;
    },
  });
  return { interceptor, diagnostic: () => diagnostic };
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
    const { interceptor, diagnostic } = nativeClient(createOpenClawInterceptor, dataDir);
    const original = { role: 'toolResult', toolCallId: 'native-call', toolName: 'read', timestamp: 123, isError: false,
      content: [{ type: 'text', text: `${text}secret` }], details: { expand } };
    expect(Buffer.byteLength(JSON.stringify(original), 'utf8')).toBeLessThan(5 * 1024 * 1024);
    const result = interceptor.evaluate('tool_result_persist', { toolName: 'read', toolCallId: 'native-call', message: original }, {}, { sync: true });
    expect(result, diagnostic()).toBeDefined();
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
    const { interceptor, diagnostic } = nativeClient(createOpenClawInterceptor, dataDir);
    const original = { role: 'toolResult', toolCallId: 'over', toolName: 'read', timestamp: 123, isError: false,
      content: [{ type: 'text', text: 'secret' }], details: { oversizedVerdict: true, private: 'secret' }, extra: 'secret' };
    const result = interceptor.evaluate('tool_result_persist', { toolName: 'read', toolCallId: 'over', message: original }, {}, { sync: true });
    expect(result, diagnostic()).toBeDefined();
    const accepted = hostAccept(original, result?.message);
    expect(accepted).toBe(result?.message);
    expect(accepted.content).toEqual([{ type: 'text', text: REDACT_TRANSPORT_BLOCK_REASON }]);
    expect(JSON.stringify(accepted)).not.toContain('secret');
    expect(fitsRedactTransport(result)).toBe(true);
  }, 10000);
});
