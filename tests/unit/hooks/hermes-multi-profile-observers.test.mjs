import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const plugin = fileURLToPath(new URL('../../../assets/plugins/hermes-agent/loongsuite-pilot/__init__.py', import.meta.url));
const driver = fileURLToPath(new URL('../../fixtures/hermes-agent/multi-profile-observers.py', import.meta.url));

describe('Hermes observers in a shared multi-profile gateway', () => {
  it.each(['inline', 'worker', 'worker-content-off'])('keeps request metadata, timing and completion in the owner (%s)', mode => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-hermes-multi-profile-'));
    try {
      const result = spawnSync('python3', [driver, plugin, root, mode], {
        encoding: 'utf8', timeout: 18_000,
        env: { ...process.env, HOME: root, PYTHONDONTWRITEBYTECODE: '1',
          LOONGSUITE_PILOT_DATA_DIR: '', AGENT_DATA_COLLECTION_CONFIG: '', AGENTTEAMS_WORKER_NAME: '' },
      });
      expect(result.status, result.error?.message || result.stderr || result.signal).toBe(0);
      const { records, callbacks } = JSON.parse(result.stdout);
      expect(callbacks).toEqual({ default: ['native-delta'], support: ['native-delta'], outside: ['native-delta'] });
      for (const [profile, ttft] of [['default', 40], ['support', 95]]) {
        const capture = profile !== 'support' || mode !== 'worker-content-off';
        const rows = records[profile];
        const requests = rows.filter(row => row['event.name'] === 'llm.request');
        const responses = rows.filter(row => row['event.name'] === 'llm.response');
        expect.soft(requests, `${profile} requests`).toHaveLength(1);
        expect.soft(requests[0]?.['gen_ai.system_instructions'], `${profile} system instructions`)
          .toEqual(capture ? [{ type: 'text', content: `system-${profile}` }] : undefined);
        expect.soft(requests[0]?.['gen_ai.tool.definitions']?.map(tool => tool.name), `${profile} tool definitions`)
          .toEqual(capture ? [`tool_${profile}`] : undefined);
        expect.soft(responses.map(row => row['gen_ai.response.time_to_first_token']), `${profile} TTFT`).toEqual([ttft]);
        expect.soft(rows.filter(row => row['gen_ai.turn.end'] === true), `${profile} terminal`).toHaveLength(1);
        expect.soft([...new Set(rows.map(row => row['agent.hermes.profile']))], `${profile} spool owner`).toEqual([profile]);
        expect.soft([...new Set(rows.map(row => row['gen_ai.agent.name']))]).toEqual([`hermes:${profile}`]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
