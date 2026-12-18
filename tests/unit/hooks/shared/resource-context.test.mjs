import { describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_RESOURCE_ENV_FIELD_MAP,
  INVOCATION_SPAN_KEYS,
  INVOCATION_SESSION_ID_FIELD,
  INVOCATION_USER_ID_FIELD,
  agentBaseFieldPatch,
  collectResourceAttributesFromEnv,
  parseSpanAttributesFromEnv,
} from '../../../../assets/hooks/shared/resource-context.mjs';
import {
  DEFAULT_RESOURCE_ENV_FIELD_MAP as PLUGIN_RESOURCE_ENV_FIELD_MAP,
  agentBaseFieldPatch as pluginAgentBaseFieldPatch,
  collectResourceAttributesFromEnv as collectPluginResourceAttributesFromEnv,
  parseSpanAttributesFromEnv as parsePluginSpanAttributesFromEnv,
} from '../../../../assets/plugins/shared/resource-context.mjs';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../../../..');

/** Extract the string entries of a `NAME = [ ... ]` array literal from a source file. */
function extractPrefixArray(relPath, constName) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const m = new RegExp(`${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(src);
  if (!m) throw new Error(`${constName} not found in ${relPath}`);
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]).sort();
}

describe('hook resource context helper', () => {
  test('collects only default fixed non-sensitive resource marker fields', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      const fields = collectResourceAttributesFromEnv({
        AGENTTEAMS_WORKER_NAME: ' worker-01 ',
        AGENTTEAMS_INSTANCE_ID: ' example-instance ',
        AGENTTEAMS_TOKEN: 'should-not-leak',
        AGENTTEAMS_TEAM_NAME: 'not-in-fixed-map',
      }, { agentId: 'test-agent' });

      expect(fields).toEqual({
        'agentteams.worker.name': 'worker-01',
        'agentteams.instance.id': 'example-instance',
      });
      expect(JSON.stringify(fields)).not.toContain('should-not-leak');
      expect(JSON.stringify(fields)).not.toContain('not-in-fixed-map');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('builds gen_ai.agent.name from worker name', () => {
    expect(agentBaseFieldPatch({
      'agentteams.worker.name': 'worker-01',
    })).toEqual({
      'gen_ai.agent.name': 'worker-01',
    });
  });

  test('hook and plugin helpers keep the same resource context contract', () => {
    expect(PLUGIN_RESOURCE_ENV_FIELD_MAP).toEqual(DEFAULT_RESOURCE_ENV_FIELD_MAP);

    const env = {
      AGENTTEAMS_WORKER_NAME: ' planner ',
      AGENTTEAMS_INSTANCE_ID: ' instance-01 ',
      AGENTTEAMS_TOKEN: 'must-not-leak',
      AGENTTEAMS_TEAM_NAME: 'not-allowlisted',
    };
    const hookAttributes = collectResourceAttributesFromEnv(env);
    const pluginAttributes = collectPluginResourceAttributesFromEnv(env);

    expect(pluginAttributes).toEqual(hookAttributes);
    expect(pluginAgentBaseFieldPatch(pluginAttributes)).toEqual(
      agentBaseFieldPatch(hookAttributes),
    );
    expect(JSON.stringify(pluginAttributes)).not.toContain('must-not-leak');
  });

  test('hook and plugin helpers both reject empty and over-long values', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const env = {
        AGENTTEAMS_WORKER_NAME: ' ',
        AGENTTEAMS_INSTANCE_ID: 'x'.repeat(513),
      };
      expect(collectResourceAttributesFromEnv(env)).toEqual({});
      expect(collectPluginResourceAttributesFromEnv(env)).toEqual({});
    } finally {
      warn.mockRestore();
    }
  });
});

describe('parseSpanAttributesFromEnv', () => {
  test('uses current task IDs and observes config replacement, removal and invalid JSON', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'multica-config-'));
    const config = path.join(dir, 'config.json');
    const attrs = (id) => parseSpanAttributesFromEnv({ AGENT_DATA_COLLECTION_CONFIG: config, MULTICA_TASK_ID: id });
    try {
      fs.writeFileSync(config, JSON.stringify({ pipeline: { multica: { mode: 'on' } } }));
      expect(attrs('first')).toEqual({ 'gen_ai.task.id': 'first' });
      expect(attrs('second')).toEqual({ 'gen_ai.task.id': 'second' });
      fs.writeFileSync(path.join(dir, 'new.json'), JSON.stringify({ pipeline: { multica: { mode: 'off' } } }));
      fs.renameSync(path.join(dir, 'new.json'), config);
      expect(attrs('third')).toEqual({});
      fs.writeFileSync(config, '{');
      expect(attrs('fourth')).toEqual({});
      fs.unlinkSync(config);
      expect(attrs('fifth')).toEqual({});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('requires Multica opt-in for the native task ID and preserves explicit attributes', () => {
    const env = { MULTICA_TASK_ID: ' task-a ', MULTICA_TOKEN: 'ignored',
      AGENT_DATA_COLLECTION_CONFIG: path.join(ROOT, 'missing-test-config.json') };
    expect(parseSpanAttributesFromEnv(env)).toEqual({});
    const on = { ...env, LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE: 'on' };
    expect(parseSpanAttributesFromEnv(on)).toEqual({ 'gen_ai.task.id': 'task-a' });
    expect(parseSpanAttributesFromEnv({ ...on, LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED: '0' })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...on, LOONGSUITE_PILOT_PIPELINE_MULTICA_ENABLED: ' FALSE ' })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...on, LOONGSUITE_PILOT_PIPELINE_ENABLED: 'false' })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...on, MULTICA_TASK_ID: ' ' })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...on, MULTICA_TASK_ID: 'x'.repeat(513) })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...on, LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'multica.task.id=manual' }))
      .toEqual({ 'gen_ai.task.id': 'manual' });
  });

  test('binds task names and workspace lookups to the originating invocation only', () => {
    const env = { MULTICA_TASK_ID: 'task-a', MULTICA_TASK_NAME: '  Review, test  ',
      MULTICA_WORKSPACE_ID: 'ws-1', LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE: 'on' };
    expect(parseSpanAttributesFromEnv(env)).toEqual({ 'gen_ai.task.id': 'task-a', 'gen_ai.task.name': 'Review, test',
      'agent.pilot.multica.workspace.id': 'ws-1' });
    expect(parseSpanAttributesFromEnv({ ...env, LOONGSUITE_PILOT_SPAN_ATTRIBUTES:
      'gen_ai.task.id=task-a,gen_ai.task.name=Custom' })).toEqual({
      'gen_ai.task.id': 'task-a', 'gen_ai.task.name': 'Custom', 'agent.pilot.multica.workspace.id': 'ws-1',
    });
    expect(parseSpanAttributesFromEnv({ ...env, LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE: 'off' })).toEqual({});
    expect(parseSpanAttributesFromEnv({ ...env, MULTICA_TASK_ID: '' })).toEqual({});
    for (const name of [' ', 'x'.repeat(513)]) {
      expect(parseSpanAttributesFromEnv({ ...env, MULTICA_TASK_NAME: name })).toEqual({
        'gen_ai.task.id': 'task-a', 'agent.pilot.multica.workspace.id': 'ws-1',
      });
    }
    expect(parseSpanAttributesFromEnv({ ...env, LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'gen_ai.task.id=other' }))
      .toEqual({ 'gen_ai.task.id': 'other' });
    expect(parseSpanAttributesFromEnv({ ...env, LOONGSUITE_PILOT_SPAN_ATTRIBUTES:
      'gen_ai.task.id=manual,gen_ai.task.name=Manual title,gen_ai.task.other=ignored' }))
      .toEqual({ 'gen_ai.task.id': 'manual', 'gen_ai.task.name': 'Manual title' });
  });

  test('JSON preserves strings, identities and ordered task links through the shared policy', () => {
    const task = {
      'gen_ai.task.id': '103', 'gen_ai.task.name': '验证,CLI=任务',
      'gen_ai.task.main_task.id': '100',
      'gen_ai.task.reference_task_ids': ['101', '101'],
      'gen_ai.task.reference_task_types': ['delegated_by', 'depends_on'],
      'autowonder.tenant.id': '7', 'autowonder.task.type': 'workitem',
    };
    const env = { LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify({
      ...task, 'gen_ai.user.id': 'staff', 'gen_ai.session.id': 'session',
      'gen_ai.other': 'blocked', 'project.label': 'a,b=c', 'x.token': 'secret',
      'x.object': { nested: true }, 'x.array': ['bad', 1], 'x.big': 'x'.repeat(513),
      ['__proto__']: 'ignored', 'constructor': 'ignored',
    }) };
    expect(parseSpanAttributesFromEnv(env, { allowInvocationIdentity: true })).toEqual({
      ...task, 'project.label': 'a,b=c', [INVOCATION_SPAN_KEYS]: ['project.label'],
      [INVOCATION_USER_ID_FIELD]: 'staff', [INVOCATION_SESSION_ID_FIELD]: 'session',
    });
    expect(parseSpanAttributesFromEnv(env, { allowTaskAttributes: false })).toEqual({ 'project.label': 'a,b=c', [INVOCATION_SPAN_KEYS]: ['project.label'] });
  });

  test('never splits malformed or oversized JSON into KV fragments or inherits unrelated references', () => {
    for (const raw of [' {bad,foo=bar', '["a,b=c,"]', JSON.stringify({ x: 'v', y: 'z'.repeat(65536) })]) {
      expect(parseSpanAttributesFromEnv({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: raw })).toEqual({});
    }
    expect(parseSpanAttributesFromEnv({
      LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify({ 'gen_ai.task.reference_task_ids': ['invalid'] }),
      MULTICA_TASK_ID: 'another', LOONGSUITE_PILOT_MULTICA_COLLECTION_MODE: 'on',
    })).toEqual({ 'gen_ai.task.id': 'another' });
  });

  test('parses key=value pairs and trims', () => {
    const attrs = parseSpanAttributesFromEnv({
      LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'multica.issue.id=AGE-992, multica.user.id = staff ',
    });
    expect(attrs).toEqual({
      [INVOCATION_SPAN_KEYS]: ['multica.issue.id', 'multica.user.id'],
      'multica.issue.id': 'AGE-992',
      'multica.user.id': 'staff',
    });
  });

  test('returns empty for missing or empty env', () => {
    expect(parseSpanAttributesFromEnv({})).toEqual({});
    expect(parseSpanAttributesFromEnv({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: '' })).toEqual({});
  });

  test('keeps structural fields out of hook and plugin records before merging caller labels', () => {
    const fields = {
      trace_id: 'ignored', span_id: 'ignored', parent_span_id: 'ignored', resourceAttributes: 'ignored',
      attributes: 'ignored', workspace_roots: 'ignored', 'tool.result.status': 'ignored',
      sessionId: 'ignored', agentType: 'ignored', actionType: 'ignored',
      'error.type': 'ignored', 'host.name': 'ignored', 'service.name': 'ignored', 'custom.label': 'kept',
    };
    const legacy = Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(',');
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      for (const parse of [parseSpanAttributesFromEnv, parsePluginSpanAttributesFromEnv]) {
        for (const raw of [JSON.stringify(fields), legacy]) {
          expect(parse({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: raw }))
            .toEqual({ 'custom.label': 'kept', [INVOCATION_SPAN_KEYS]: ['custom.label'] });
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('drops reserved-prefix keys', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const attrs = parseSpanAttributesFromEnv({
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES:
          'gen_ai.foo=x,git.repo=y,user.id=z,agent.thing=w,multica.ok=keep',
      });
      expect(attrs).toEqual({ 'multica.ok': 'keep', [INVOCATION_SPAN_KEYS]: ['multica.ok'] });
    } finally {
      warn.mockRestore();
    }
  });

  test('accepts only the two managed identity keys when explicitly enabled', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const attrs = parseSpanAttributesFromEnv({
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES: [
          'gen_ai.session.id=customer-session',
          'gen_ai.user.id=customer-user',
          'gen_ai.agent.name=must-stay-reserved',
          'user.id=must-stay-reserved',
          'multica.issue.id=AGE-287',
        ].join(','),
      }, { allowInvocationIdentity: true });

      expect(attrs).toEqual({
        [INVOCATION_SESSION_ID_FIELD]: 'customer-session',
        [INVOCATION_USER_ID_FIELD]: 'customer-user',
        [INVOCATION_SPAN_KEYS]: ['multica.issue.id'],
        'multica.issue.id': 'AGE-287',
      });
      expect(JSON.stringify(attrs)).not.toContain('must-stay-reserved');
    } finally {
      warn.mockRestore();
    }
  });

  test('can opt into user identity without allowing a session override', () => {
    const env = { LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'gen_ai.user.id=u1,gen_ai.session.id=s1,user.id=u2' };
    for (const parse of [parseSpanAttributesFromEnv, parsePluginSpanAttributesFromEnv]) {
      expect(parse(env, { allowInvocationUserId: true })).toEqual({ [INVOCATION_USER_ID_FIELD]: 'u1' });
    }
  });

  test('keeps managed identity keys reserved without explicit opt-in', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(parseSpanAttributesFromEnv({
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES:
          'gen_ai.session.id=customer-session,gen_ai.user.id=customer-user',
      })).toEqual({});
    } finally {
      warn.mockRestore();
    }
  });

  test('drops sensitive names, over-long values, and malformed pairs', () => {
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const long = 'v'.repeat(513);
      const attrs = parseSpanAttributesFromEnv({
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES:
          `multica.token=secret,multica.big=${long},noequalssign,=novalue,multica.ok=keep`,
      });
      expect(attrs).toEqual({ 'multica.ok': 'keep', [INVOCATION_SPAN_KEYS]: ['multica.ok'] });
    } finally {
      warn.mockRestore();
    }
  });

  test('honors a custom envName', () => {
    const attrs = parseSpanAttributesFromEnv(
      { CUSTOM_ENV: 'multica.issue.id=AGE-1' },
      { envName: 'CUSTOM_ENV' },
    );
    expect(attrs).toEqual({ 'multica.issue.id': 'AGE-1', [INVOCATION_SPAN_KEYS]: ['multica.issue.id'] });
  });
});

describe('reserved-prefix list stays in sync across copies', () => {
  // The reserved-prefix list is intentionally duplicated in three places
  // (shared hook util, standalone plugins, and the TS normalizer).
  // This guards against silent drift between them.
  test('hook and plugin helpers match the collector’s reserved prefixes', () => {
    const canonical = extractPrefixArray('src/normalization/global-attributes.ts', 'RESERVED_PREFIXES');
    const sharedHook = extractPrefixArray('assets/hooks/shared/resource-context.mjs', 'SPAN_ATTR_RESERVED_PREFIXES');
    const plugin = extractPrefixArray('assets/plugins/shared/resource-context.mjs', 'SPAN_ATTR_RESERVED_PREFIXES');

    expect(canonical.length).toBeGreaterThan(0);
    expect(sharedHook).toEqual(canonical);
    expect(plugin).toEqual(canonical);
  });
});

test('accepts JSON string attributes across both installed producer trees', () => {
  const attributes = {
    'agentcore.task_name': 'name, with = a comma',
    'agentcore.subtask_depends_on': JSON.stringify(Array.from({ length: 100 }, (_, i) => 'dependency-' + i)),
    'custom.second': 'value',
  };
  const env = { LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify({ ...attributes,
    'gen_ai.request.model': 'not-allowed', 'db.password': 'not-allowed', 'custom.numeric': 123
  }) };
  const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    for (const parse of [parseSpanAttributesFromEnv, parsePluginSpanAttributesFromEnv]) {
      expect(parse(env)).toEqual({ ...attributes, [INVOCATION_SPAN_KEYS]: Object.keys(attributes) });
      expect(parse({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: '{bad' })).toEqual({});
      expect(parse({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: 'custom.second=legacy' }))
        .toEqual({ 'custom.second': 'legacy', [INVOCATION_SPAN_KEYS]: ['custom.second'] });
    }
  } finally {
    warn.mockRestore();
  }
});

test('encodes string lists once, preserves literal commas and rejects unsupported array values', () => {
  for (const parse of [parseSpanAttributesFromEnv, parsePluginSpanAttributesFromEnv]) {
    const env = (fields) => ({ LOONGSUITE_PILOT_SPAN_ATTRIBUTES: JSON.stringify(fields) });
    const deps = Array.from({ length: 90 }, (_, index) => 'item-' + index);
    expect(parse(env({
      'example.labels': ['a,b', 'b=c', '星'],
      'agentcore.subtask_depends_on': deps,
      'example.invalid': ['a', 3],
      'example.nested': [['a']],
      'example.large': ['x'.repeat(512)],
      'agentcore.task_id': ['not-an-id'],
      'gen_ai.user.id': ['not-an-identity'],
      'example.pass': '  literal, text  ',
    }), { allowInvocationIdentity: true })).toEqual({
      [INVOCATION_SPAN_KEYS]: ['example.labels', 'agentcore.subtask_depends_on', 'example.pass'],
      'example.labels': '["a,b","b=c","星"]',
      'agentcore.subtask_depends_on': JSON.stringify(deps),
      'example.pass': '  literal, text  ',
    });
    expect(parse(env({ 'agentcore.subtask_depends_on': [] }))).toEqual({ 'agentcore.subtask_depends_on': '[]', [INVOCATION_SPAN_KEYS]: ['agentcore.subtask_depends_on'] });
    expect(parse(env({ 'agentcore.subtask_depends_on': ['x'.repeat(16384)], 'agentcore.task_id': 'T' })))
      .toEqual({ 'agentcore.task_id': 'T', [INVOCATION_SPAN_KEYS]: ['agentcore.task_id'] });
    expect(parse(env({ 'example.long': 'x'.repeat(65536) }))).toEqual({});
  }
});
