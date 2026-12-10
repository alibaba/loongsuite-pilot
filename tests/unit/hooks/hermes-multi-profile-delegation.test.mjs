import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const plugin = fileURLToPath(new URL('../../../assets/plugins/hermes-agent/loongsuite-pilot/__init__.py', import.meta.url));
const driver = fileURLToPath(new URL('../../fixtures/hermes-agent/multi-profile-delegation.py', import.meta.url));

it.each(['inline', 'worker', 'detached', 'legacy'])('correlates native delegation in both profiles with one factory (%s)', mode => {
  const root = mkdtempSync(join(tmpdir(), 'pilot-hermes-multi-profile-delegation-'));
  try {
    const result = spawnSync('python3', [driver, plugin, root, mode], {
      encoding: 'utf8', timeout: 18_000,
      env: { ...process.env, HOME: root, PYTHONDONTWRITEBYTECODE: '1', LOONGSUITE_PILOT_DATA_DIR: '',
        AGENT_DATA_COLLECTION_CONFIG: '', LOONGSUITE_USER_ID: '', LOONGSUITE_PILOT_USER_ID: '',
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES: '', AGENTTEAMS_WORKER_NAME: '' },
    });
    expect(result.status, result.error?.message || result.stderr || result.signal).toBe(0);
    const { profiles, rows } = JSON.parse(result.stdout);
    const invocations = [];
    for (const profile of ['default', 'support']) {
      const { parent_trace, parent_tool_span, binding, persisted, fields, rehydrated, autonomous, outside } = profiles[profile];
      expect(outside, profile).toBeNull();
      const own = rows.filter(row => row['agent.hermes.profile'] === profile);
      const invoke = own.filter(row => row['event.name'] === 'gen_ai.agent.invoke');
      const delivered = own.filter(row => row['event.name'] === 'gen_ai.agent.result');
      expect(invoke).toHaveLength(1);
      expect(delivered).toHaveLength(1);
      const invocation = invoke[0]['gen_ai.agent.invocation.id'];
      invocations.push(invocation);
      expect.soft(binding, profile).toMatchObject({ invocation_id: invocation, trace_id: parent_trace, parent_span_id: parent_tool_span });
      expect.soft(persisted, profile).toMatchObject({ invocation_id: invocation, trace_id: parent_trace, parent_span_id: parent_tool_span });
      expect.soft(fields, profile).toMatchObject({
        trace_id: parent_trace, parent_span_id: parent_tool_span, 'user.id': `sender-${profile}`,
        'gen_ai.session.id': 'child', 'gen_ai.turn.id': 'child-turn', 'gen_ai.agent.name': `hermes:${profile}`,
        'gen_ai.agent.parent.invocation.id': invocation, 'gen_ai.subagent.parent_tool_call.id': 'spawn',
      });
      expect(delivered[0]['gen_ai.agent.invocation.id']).toBe(invocation);
      expect(delivered[0]['gen_ai.agent.peer.id']).toBe('child');
      expect(delivered[0]['gen_ai.turn.id']).toBe('delivery-turn');
      expect(rehydrated).toMatchObject({ trace_id: parent_trace, parent_span_id: parent_tool_span,
        'gen_ai.agent.parent.invocation.id': invocation, 'gen_ai.turn.id': 'rehydrated-turn' });
      expect(autonomous['gen_ai.agent.parent.invocation.id']).toBeUndefined();
    }
    expect(new Set(invocations).size).toBe(2);
    expect(profiles.default.parent_trace).not.toBe(profiles.support.parent_trace);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
