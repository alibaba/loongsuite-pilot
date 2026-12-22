import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHook } from '../../../src/interceptor/cli/hook.js';
import { recordQoderHookTiming } from '../../../assets/hooks/shared/hook-metrics.mjs';
import { HookMetricsSpool } from '../../../src/metrics/hook-metrics-spool.js';

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'qoder-hook-metrics-'));
  vi.stubEnv('LOONGSUITE_PILOT_DATA_DIR', dataDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Qoder hook timing', () => {
  it('counts malformed host input under unknown and excludes internal retries', () => {
    for (const extraArgs of [[], ['--retry']]) {
      const result = spawnSync(process.execPath,
        ['assets/hooks/qoder-hook-processor.mjs', '--agent-id', 'qoder', ...extraArgs],
        { input: '{', encoding: 'utf8', timeout: 5000 });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('{}\n');
    }
    expect(new HookMetricsSpool(dataDir).drain()).toMatchObject([
      { agent: 'qoder', hookEvent: 'unknown', calls: 1 },
    ]);
  });

  it.each(['qoder', 'qoder-cn', 'qoder-work', 'qoder-work-cn'])(
    'aggregates each deployed collection and interceptor command once for %s', async agent => {
      const { hook } = JSON.parse(readFileSync(`agents.d/${agent}.json`, 'utf8'));
      const processor = agent.startsWith('qoder-work') ? 'qoderwork' : 'qoder';
      const expected: string[] = [];
      for (const event of hook.events as string[]) {
        const result = spawnSync(process.execPath, [`assets/hooks/${processor}-hook-processor.mjs`, '--agent-id', agent], {
          input: JSON.stringify({ hook_event_name: event }), encoding: 'utf8', timeout: 5000,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('{}\n');
        expected.push(event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase());
      }
      for (const event of (hook.interceptor?.events ?? []) as string[]) {
        const stdout = vi.fn();
        expect(await runHook(['--agent', `${agent}-auto`], {
          readStdin: async () => JSON.stringify({ hook_event_name: event }),
          writeStdout: stdout, log: vi.fn(), writeAccessLog: vi.fn(),
          runtimePath: path.join(dataDir, 'missing-runtime'),
          resolveSurface: () => 'qodercli', resolveCnSurface: () => 'qoderclicn',
          recordQoderTiming: (id, name, duration) => recordQoderHookTiming(id, name, duration, true),
        })).toBe(0);
        expect(stdout).not.toHaveBeenCalled();
        expected.push('interceptor-' + event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase());
      }
      const spool = new HookMetricsSpool(dataDir);
      const rows = spool.drain();
      expect(rows.map(row => row.hookEvent).sort()).toEqual(expected.sort());
      for (const row of rows) {
        expect(row).toMatchObject({ agent, calls: 1, totalDurationMs: row.maxDurationMs });
        expect(row.maxDurationMs).toBeGreaterThanOrEqual(0);
      }
      expect(spool.drain()).toEqual([]);
    },
  );
});
