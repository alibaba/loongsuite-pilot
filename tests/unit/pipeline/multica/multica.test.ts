import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServer, type Server } from 'node:http';
import { parseMulticaLog, parsePrometheus } from '../../../../src/pipeline/input/multica/parsers.js';
import { digest, envelope, snapshot } from '../../../../src/pipeline/input/multica/records.js';
import { collectApi, collectFileStat, collectLog } from '../../../../src/pipeline/input/multica/sources.js';
import { fetchBounded } from '../../../../src/pipeline/input/multica/http.js';
import { validateMulticaConfig, type MulticaInputConfig, type MulticaRecord } from '../../../../src/pipeline/input/multica/types.js';
import { MulticaPipeline } from '../../../../src/pipeline/input/multica/multica-pipeline.js';
import { PipelineManager } from '../../../../src/pipeline/pipeline-manager.js';
import { postWebtracking } from '../../../../src/flushers/sls-transport.js';

vi.mock('../../../../src/utils/logger.js', () => ({createLogger: () => ({info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn()})}));
vi.mock('../../../../src/flushers/sls-transport.js', () => ({postWebtracking: vi.fn()}));
// Activation is exercised with real endpoints in activation.test.ts; keep delivery tests focused on ACK/checkpoints.
vi.mock('../../../../src/pipeline/input/multica/activation.js', () => ({MulticaActivationGate: class {
  async evaluate() { return {enabled: true, mode: 'on', reason: 'metrics_detected', consecutiveMisses: 0, stopped: false}; }
}}));
let dir: string;
let servers: Server[];
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'multica-test-')); servers = []; vi.mocked(postWebtracking).mockReset().mockResolvedValue(); });
afterEach(async () => {
  for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  vi.unstubAllEnvs();
  await rm(dir, {recursive: true, force: true});
});
const input: MulticaInputConfig = {Type: 'input_multica'};
async function server(handler: Parameters<typeof createServer>[0]): Promise<string> {
  const s = createServer(handler); servers.push(s);
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as {port: number}).port}`;
}
function pipeline(config: MulticaInputConfig, serviceNamePrefix?: string, daemonProfile?: string, collectReferenceTaskTypes?: boolean): MulticaPipeline {
  return new MulticaPipeline({config: {configName: 'lab', inputs: [config], flushers: [{Type: 'flusher_sls', Endpoint: 'example.invalid', Project: 'p', Logstore: 'l'}]}, stateDir: dir, dataDir: dir, failedLogDir: dir, serviceNamePrefix, daemonProfile, collectReferenceTaskTypes});
}

describe('Multica task metadata for CLI traces', () => {
  it.each([false, true])('joins explicit task references with type collection = %s', async collectTypes => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture-token');
    const rows = [
      {id: 'run', issue_id: 'issue', is_leader_task: true, trigger_comment_id: 'comment',
        attribution: {delegated_from_task_id: 'origin', retry_of_task_id: 'retry', rerun_of_task_id: 'rerun'},
        parent_task_id: 'origin'},
      {id: 'rerun', issue_id: 'issue', main_task_id: 'fallback', attribution: {rerun_of_task_id: 'old'}, parent_task_id: 'parent'},
      {id: 'private', restricted: true, issue_title: 'private', parent_task_id: 'hidden',
        main_task_id: 'hidden', attribution: {delegated_from_task_id: 'hidden'}},
      {id: 'missing', issue_id: 'null', is_leader_task: true, trigger_comment_id: 'comment',
        attribution: {delegated_from_task_id: 'null', retry_of_task_id: 12, rerun_of_task_id: '   '}},
      {id: 'foreign', workspace_id: 'other', parent_task_id: 'hidden'},
      {id: 'explicit', main_task_id: 'main', attribution: {delegated_by_task_id: 'legacy'}},
    ];
    const requests: string[] = [];
    const base = await server((req, res) => {
      const route = new URL(req.url!, 'http://localhost').pathname;
      requests.push(route);
      if (route === '/api/issues/issue') return void res.writeHead(403).end();
      res.end(JSON.stringify(route === '/api/agent-task-snapshot' ? rows : []));
    });
    const cfg = {...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'};
    const collector = pipeline(cfg, undefined, undefined, collectTypes);
    await collector.collectOnce();
    requests.length = 0;
    const expected = collectTypes ? {
      mainTaskId: 'issue',
      referenceTaskIds: ['origin', 'retry', 'rerun', 'origin'],
      referenceTaskTypes: ['delegated_by', 'unspecified', 'unspecified', 'unspecified'],
    } : {mainTaskId: 'issue', referenceTaskIds: ['origin', 'retry', 'rerun']};
    expect(await collector.resolveTask('ws', 'run', false)).toEqual(expected);
    expect(requests).toEqual([]);
    expect(await collector.resolveTask('ws', 'run')).toEqual(expected);
    expect(requests).toEqual(['/api/issues/issue']);
    expect(await collector.resolveTask('ws', 'rerun')).toEqual({mainTaskId: 'issue', referenceTaskIds: ['old', 'parent']});
    expect(await collector.resolveTask('ws', 'explicit')).toEqual({mainTaskId: 'main', referenceTaskIds: ['legacy'],
      ...(collectTypes ? {referenceTaskTypes: ['delegated_by']} : {})});
    for (const id of ['private', 'missing', 'foreign']) expect(await collector.resolveTask('ws', id)).toBeUndefined();
    expect(snapshot('task_snapshot', rows[0])).toMatchObject({delegated_from_task_id: 'origin'});
    expect(snapshot('task_snapshot', rows[2])).not.toHaveProperty('delegated_from_task_id');
    await collector.stop();

    const noNames = pipeline({...cfg, CollectEntityNames: false});
    await noNames.collectOnce();
    requests.length = 0;
    expect(await noNames.resolveTask('ws', 'run')).toEqual({mainTaskId: 'issue', referenceTaskIds: ['origin', 'retry', 'rerun']});
    expect(requests).toEqual([]);
    await noNames.stop();
  });

  it('reuses misses and failed issue lookups until the next poll, without blocking other short tasks', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture-token');
    const requests: string[] = [];
    const tasks: {id: string; issue_id: string; issue_title?: string}[] = [{id: 'denied', issue_id: 'i1'}];
    const base = await server((req, res) => {
      const route = new URL(req.url!, 'http://localhost').pathname;
      requests.push(route);
      if (route === '/api/issues/i1') return void res.writeHead(403).end();
      res.end(JSON.stringify(route === '/api/agent-task-snapshot' ? tasks : []));
    });
    const collector = pipeline({...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'});
    await collector.collectOnce();
    requests.length = 0;
    for (let i = 0; i < 2; i++) {
      expect(await collector.resolveTask('ws', 'missing')).toBeUndefined();
      expect(await collector.resolveTask('ws', 'denied')).toEqual({mainTaskId: 'i1'});
    }
    expect(requests).toEqual(['/api/agent-task-snapshot', '/api/issues/i1']);
    tasks.push({id: 'short', issue_id: 'i2', issue_title: 'New task'});
    expect(await collector.resolveTask('ws', 'short')).toEqual({mainTaskId: 'i2', name: 'New task'});
    await collector.collectOnce();
    requests.length = 0;
    expect(await collector.resolveTask('ws', 'missing')).toBeUndefined();
    expect(await collector.resolveTask('ws', 'denied')).toEqual({mainTaskId: 'i1'});
    expect(requests).toEqual(['/api/agent-task-snapshot', '/api/issues/i1']);
    await collector.stop();
  });

  it.each(['same source', 'rotated token', 'new restriction'])('respects metadata boundaries on pending replay (%s)', async scenario => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'first');
    const requests: string[] = [];
    let restricted = false;
    const base = await server((req, res) => {
      const route = new URL(req.url!, 'http://localhost').pathname;
      requests.push(route);
      const routes: Record<string, unknown> = {
        '/api/agent-task-snapshot': restricted ? [{id: 'done', restricted: true}] : [],
        '/api/agents': [{id: 'agent'}],
        '/api/issues': {issues: [{id: 'issue', title: 'Review'}]},
        '/api/agents/agent/tasks': [{id: 'done', issue_id: 'issue', parent_task_id: 'previous'}],
      };
      res.end(JSON.stringify(routes[route] ?? []));
    });
    const collector = pipeline({...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'});
    const expected = {name: 'Review', mainTaskId: 'issue', referenceTaskIds: ['previous']};
    try {
      await collector.collectOnce();
      expect(collector.cachedTask('ws', 'done', true)).toEqual(expected);
      vi.mocked(postWebtracking).mockImplementation(async (_, rows) => {
        // A partial outage can leave a new access restriction alongside old pending history.
        if (scenario !== 'new restriction' || rows[0].source_name === 'api:ws:tasks:agent') throw new Error('SLS offline');
      });
      expect((await collector.collectOnce()).failedSources).toBeGreaterThan(0);
      expect(collector.cachedTask('ws', 'done', true)).toEqual(expected);
      restricted = scenario === 'new restriction';
      if (scenario === 'rotated token') vi.stubEnv('MULTICA_TEST_TOKEN', 'second');
      vi.mocked(postWebtracking).mockResolvedValue();
      requests.length = 0;
      await collector.collectOnce();
      expect(requests).not.toContain('/api/agents/agent/tasks');
      if (scenario === 'same source') {
        requests.length = 0;
        expect(await collector.resolveTask('ws', 'done')).toEqual(expected);
        expect(requests).toEqual([]);
      } else {
        expect(collector.cachedTask('ws', 'done', true)).toBeUndefined();
      }
    } finally { await collector.stop(); }
  });

  it.each([
    'token change', 'hidden agent', 'restricted task', 'foreign task', 'no titles', 'titles disabled on restart',
    'history unavailable', 'history only', 'active only', 'page limit', 'next page',
  ])(
    'uses current API visibility for cold pending replay (%s)', async scenario => {
      vi.stubEnv('MULTICA_TEST_TOKEN', 'first');
      let restarting = false;
      const requests: string[] = [];
      const base = await server((req, res) => {
        const route = new URL(req.url!, 'http://localhost').pathname;
        requests.push(route);
        const changed = req.headers.authorization === 'Bearer second';
        const denied = restarting && (scenario === 'restricted task' || scenario === 'active only');
        if (restarting && route === '/api/agents/agent/tasks') {
          if (scenario === 'history unavailable') return void res.writeHead(403).end();
          if ((scenario === 'page limit' || scenario === 'next page') && !req.url?.includes('before=next')) {
            return void res.writeHead(200, {'X-Agent-Tasks-Next-Cursor': 'next'}).end('[{"id":"other"}]');
          }
        }
        const routes: Record<string, unknown> = {
          '/api/agents': restarting && scenario === 'hidden agent' ? [] : [{id: 'agent'}],
          '/api/issues': {issues: [{id: 'issue', title: changed ? 'New account' : 'Review'}]},
          '/api/agent-task-snapshot': denied ? [{id: 'done', restricted: true}] : [],
          '/api/agents/agent/tasks': [{id: 'done', issue_id: 'issue', parent_task_id: changed ? 'new' : 'previous',
            workspace_id: restarting && scenario === 'foreign task' ? 'other' : 'ws'}],
          '/api/workspaces/ws': {id: 'ws'}, '/api/autopilots/usage': {},
          '/api/issue-statuses': {statuses: []}, '/api/projects': {projects: []}, '/api/autopilots': {autopilots: []},
        };
        res.end(JSON.stringify(routes[route] ?? []));
      });
      const cfg = {...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'};
      const first = pipeline({...cfg, CollectEntityNames: scenario !== 'no titles'});
      await first.collectOnce();
      vi.mocked(postWebtracking).mockImplementation(async (_, rows) => {
        if (scenario === 'history only' && rows[0].source_name !== 'api:ws:tasks:agent') return;
        if (scenario === 'active only' && rows[0].source_name !== 'api:ws:active_tasks') return;
        throw new Error('offline');
      });
      expect((await first.collectOnce()).failedSources).toBeGreaterThan(0);
      await first.stop();

      restarting = true;
      requests.length = 0;
      if (scenario === 'token change') vi.stubEnv('MULTICA_TEST_TOKEN', 'second');
      const noTitles = scenario === 'no titles' || scenario === 'titles disabled on restart';
      const restored = pipeline({...cfg, CollectEntityNames: !noTitles, MaxPages: scenario === 'page limit' ? 1 : 2});
      vi.mocked(postWebtracking).mockResolvedValue();
      try {
        expect((await restored.collectOnce()).failedSources).toBe(0);
        const task = await restored.resolveTask('ws', 'done');
        if (scenario === 'token change') {
          expect(task).toEqual({name: 'New account', mainTaskId: 'issue', referenceTaskIds: ['new']});
        } else if (noTitles) {
          expect(task).toEqual({mainTaskId: 'issue', referenceTaskIds: ['previous']});
          expect(requests).not.toContain('/api/issues');
        } else if (scenario === 'history only' || scenario === 'next page') {
          expect(task).toEqual({name: 'Review', mainTaskId: 'issue', referenceTaskIds: ['previous']});
        } else {
          expect(task).toBeUndefined();
          if (scenario === 'hidden agent') expect(requests).not.toContain('/api/agents/agent/tasks');
        }
        const spool = path.join(dir, (await readdir(dir)).find(name => name.endsWith('.multica-pending'))!);
        // Switching off titles also stops the workspace and project sources.
        const inactive = scenario === 'titles disabled on restart' ? ['workspace', 'projects'] : [];
        expect((await readdir(spool)).sort()).toEqual(inactive.map(name => digest('api:ws:' + name) + '.json').sort());
      } finally { await restored.stop(); }
    });

  it('keeps the previous titles readable while the next workspace snapshots are loading', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture-token');
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    let title = 'First';
    let taskRequests = 0;
    const base = await server(async (req, res) => {
      const route = new URL(req.url!, 'http://localhost').pathname;
      if (route === '/api/issues' && title === 'Second') {
        waiting = true;
        await blocked;
      }
      if (route === '/api/agent-task-snapshot') {
        taskRequests++;
        res.end(JSON.stringify([{id: 't1', issue_title: title}]));
      } else res.end('[]');
    });
    const collector = pipeline({...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'});
    await collector.collectOnce();
    title = 'Second';
    const polling = collector.collectOnce();
    try {
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(await collector.resolveTask('ws', 't1')).toEqual({name: 'First'});
      expect(taskRequests).toBe(1);
    } finally {
      release();
      await polling;
    }
    expect(await collector.resolveTask('ws', 't1')).toEqual({name: 'Second'});
    expect(taskRequests).toBe(2);
    await collector.stop();
  });

  it.each(['profile', 'env', 'file'])('drops stale metadata before polling with new %s credentials', async source => {
    const file = path.join(dir, 'credentials');
    let unblock: (() => void) | undefined;
    const base = await server((req, res) => {
      const route = source === 'profile' ? '/api/workspaces' : '/api/workspaces/ws';
      if (req.url === route && req.headers.authorization === 'Bearer second') {
        unblock = () => res.end(source === 'profile' ? '[{"id":"ws"}]' : '{"id":"ws"}');
        return;
      }
      if (req.url === '/api/workspaces') return void res.end('[{"id":"ws"}]');
      if (req.url === '/api/agent-task-snapshot' && req.headers.authorization === 'Bearer first') {
        return void res.end('[{"id":"t1","issue_title":"Old profile","issue_id":"issue"}]');
      }
      res.end('[]');
    });
    const setCredential = async (token: string) => {
      if (source === 'env') vi.stubEnv('MULTICA_TEST_TOKEN', token);
      else await writeFile(file, source === 'profile' ? JSON.stringify({server_url: base, token}) : token);
    };
    const collector = source === 'profile' ? pipeline(input, undefined, file)
      : pipeline({...input, ApiBase: base, WorkspaceIds: ['ws'],
        ...(source === 'file' ? {TokenFile: file} : {TokenEnv: 'MULTICA_TEST_TOKEN'})});
    await setCredential('first');
    await collector.collectOnce();
    expect(await collector.resolveTask('ws', 't1')).toEqual({name: 'Old profile', mainTaskId: 'issue'});
    await setCredential('second');
    const polling = collector.collectOnce();
    try {
      await vi.waitFor(() => expect(unblock).toBeDefined());
      expect(collector.cachedTask('ws', 't1', true)).toBeUndefined();
      expect(await collector.resolveTask('ws', 't1')).toBeUndefined();
    } finally {
      unblock?.();
      await polling;
      await collector.stop();
    }
  });

  it('discards a snapshot spanning two credentials and recovers on the next poll', async () => {
    const file = path.join(dir, 'token');
    await writeFile(file, 'first');
    let rotate = false;
    const base = await server(async (req, res) => {
      if (req.url?.startsWith('/api/issues?') && rotate) {
        rotate = false;
        await writeFile(file, 'second');
        return void res.end('[{"id":"i1","title":"Old issue"}]');
      }
      if (req.url === '/api/agent-task-snapshot') {
        const issue = req.headers.authorization === 'Bearer first' ? 'old' : 'i1';
        return void res.end(JSON.stringify([{id: 't1', issue_id: issue}]));
      }
      res.end('[]');
    });
    const collector = pipeline({...input, ApiBase: base, WorkspaceIds: ['ws'], TokenFile: file});
    try {
      await collector.collectOnce();
      expect(await collector.resolveTask('ws', 't1', false)).toEqual({mainTaskId: 'old'});
      rotate = true;
      await collector.collectOnce();
      expect(await collector.resolveTask('ws', 't1')).toBeUndefined();
      await collector.collectOnce();
      expect(await collector.resolveTask('ws', 't1')).toEqual({mainTaskId: 'i1'});
    } finally {
      await collector.stop();
    }
  });

  it('queries matching pipelines concurrently and ignores empty results', async () => {
    const manager = new PipelineManager({configDir: dir, stateDir: dir, failedLogDir: dir, dataDir: dir,
      pipelineConfig: {enabled: true, file: {enabled: false}, qoderApi: {enabled: false}}});
    let release!: () => void;
    const slow = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
    const first = pipeline(input);
    const second = pipeline(input);
    const third = pipeline(input);
    vi.spyOn(first, 'resolveTask').mockReturnValue(slow);
    vi.spyOn(second, 'resolveTask').mockResolvedValue(undefined);
    vi.spyOn(third, 'resolveTask').mockResolvedValueOnce({name: 'Found'}).mockResolvedValue(undefined);
    manager['pipelines'].set('slow', first).set('empty', second).set('found', third);
    try {
      const lookup = manager.resolveMulticaTask('ws', 'task');
      expect(third.resolveTask).toHaveBeenCalledWith('ws', 'task', true);
      expect(await lookup).toEqual({name: 'Found'});
    } finally { release(); }
    expect(await manager.resolveMulticaTask('ws', 'missing')).toBeUndefined();
    vi.spyOn(third, 'cachedTask').mockReturnValue({name: 'Cached'});
    expect(await manager.resolveMulticaTask('ws', 'known')).toEqual({name: 'Cached'});
    expect(first.resolveTask).not.toHaveBeenCalledWith('ws', 'known', true);
  });

  it('joins by workspace and task, reuses snapshots and refreshes for short tasks', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture-token');
    const requests: string[] = [];
    const tasks = [
      {id: 't1', kind: 'comment', issue_id: 'i1', trigger_summary: 'private comment'},
      {id: 't2', kind: 'autopilot', autopilot_run_id: 'run', trigger_summary: ' Daily check '},
      {id: 't3', kind: 'chat', trigger_summary: 'private message', thread_name: 'private message'},
      {id: 't4', restricted: true, issue_id: 'i1', issue_title: 'private issue'},
    ];
    const base = await server((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      requests.push(url.pathname);
      if (req.headers.authorization !== 'Bearer fixture-token' || req.headers['x-workspace-id'] !== 'ws') {
        res.writeHead(403).end();
        return;
      }
      const routes: Record<string, unknown> = {
        '/api/issues': {issues: [{id: 'i1', title: 'Review fix'}]},
        '/api/issues/i2': {id: 'i2', title: 'Check token=private'},
        '/api/agent-task-snapshot': tasks,
      };
      res.end(JSON.stringify(routes[url.pathname] ?? []));
    });
    const cfg = {...input, ApiBase: base, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'};
    const collector = pipeline(cfg);
    await collector.collectOnce();
    requests.length = 0;
    expect(await collector.resolveTask('ws', 't1')).toEqual({mainTaskId: 'i1', name: 'Review fix'});
    expect(await collector.resolveTask('ws', 't2')).toEqual({name: 'Daily check'});
    expect(await collector.resolveTask('ws', 't3')).toBeUndefined();
    expect(await collector.resolveTask('ws', 't4')).toBeUndefined();
    expect(await collector.resolveTask('another', 't1')).toBeUndefined();
    expect(requests).toEqual([]);
    // Refreshing a different task can withdraw access to a previously cached title.
    tasks[0].restricted = true;
    tasks.push({id: 'new', kind: 'direct', issue_id: 'i2', trigger_summary: 'ignored'});
    expect(await Promise.all([collector.resolveTask('ws', 'new'), collector.resolveTask('ws', 'new')]))
      .toEqual([{mainTaskId: 'i2', name: 'Check token=[REDACTED]'}, {mainTaskId: 'i2', name: 'Check token=[REDACTED]'}]);
    expect(await collector.resolveTask('ws', 't1')).toBeUndefined();
    expect(requests).toEqual(['/api/agent-task-snapshot', '/api/issues/i2']);
    expect(JSON.stringify(vi.mocked(postWebtracking).mock.calls)).not.toMatch(/private comment|private message|private issue|Daily check/);
    await collector.stop();
    expect(await collector.resolveTask('ws', 't1')).toBeUndefined();
    const disabled = pipeline({...cfg, CollectEntityNames: false});
    await disabled.collectOnce();
    requests.length = 0;
    expect(await disabled.resolveTask('ws', 't1')).toBeUndefined();
    expect(requests).toEqual([]);
    await disabled.stop();
  });
});

describe('Multica existing-data parsers', () => {
  it('separates native telemetry, simulated work and explicitly injected failures without interpreting prose', () => {
    const config: MulticaInputConfig = {...input, EvidenceKind: 'observed', AgentEvidence: {
      real: {Kind: 'observed', WorkloadType: 'real_llm'},
      fake: {Kind: 'fixture', WorkloadType: 'simulated_cli'},
      injected: {Kind: 'fault_injection', WorkloadType: 'fault_injection'},
    }};
    validateMulticaConfig(config);
    const record = {record_type: 'task_snapshot', status: 'failed'};
    expect(envelope(config, 'tasks', 1, {...record, agent_id: 'real'})).toMatchObject({evidence_kind: 'observed', workload_type: 'real_llm'});
    expect(envelope(config, 'tasks', 1, {...record, agent_id: 'fake'})).toMatchObject({evidence_kind: 'fixture', workload_type: 'simulated_cli'});
    expect(envelope(config, 'tasks', 1, {...record, agent_id: 'injected'})).toMatchObject({evidence_kind: 'fault_injection'});
    expect(envelope(config, 'issues', 1, {assignee_type: 'agent', assignee_id: 'fake'}).evidence_kind).toBe('fixture');
    expect(envelope(config, 'metrics', 1, {record_type: 'prometheus_sample'})).toMatchObject({evidence_kind: 'observed', workload_type: 'mixed_lab'});
    expect(() => validateMulticaConfig({...config, AgentEvidence: {bad: {Kind: 'pretend', WorkloadType: 'real_llm'}} as never})).toThrow('Invalid AgentEvidence');
  });
  it('keeps histogram buckets and safe labels without secrets or arbitrary metrics', () => {
    const rows = parsePrometheus('# HELP ignore\nmultica_http_request_seconds_bucket{route="/api/issues",le="+Inf",token="secret"} 9\ngo_goroutines 12\nother_secret 4\nprocess_cpu_seconds_total 1.25e2\n');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({metric_value: '9', le: '+Inf', route: '/api/issues'});
    expect(JSON.stringify(rows)).not.toContain('secret');
    const failures = parsePrometheus('multica_agent_task_failed_total{failure_reason="rate_limit",runtime_mode="local"} 1\nmultica_agent_task_failed_total{failure_reason="auth",runtime_mode="local"} 2');
    expect(failures[0]).toMatchObject({failure_reason: 'rate_limit', runtime_mode: 'local'});
    expect(failures[0].entity_id).not.toBe(failures[1].entity_id);
  });
  it('removes query content from metric path labels without merging distinct counter series', () => {
    const rows = parsePrometheus('multica_http_request_total{path="/api/search?q=private-message&filter=private-filter"} 1\n'
      + 'multica_http_request_total{path="/api/search?q=another-message"} 2\n'
      + 'multica_http_request_total{path="/api/issues"} 3\n');
    expect(rows).toHaveLength(3);
    expect(rows.map(row => JSON.parse(row.metric_labels).path)).toEqual(['/api/search', '/api/search', '/api/issues']);
    expect(rows[0].entity_id).not.toBe(rows[1].entity_id);
    expect(JSON.stringify(rows)).not.toMatch(/private-message|private-filter|another-message|\?q=/);
  });
  it('omits arbitrary query labels while retaining distinct raw series identities', () => {
    const rows = parsePrometheus('multica_http_request_total{query="customer-private-search",method="GET"} 1\n'
      + 'multica_http_request_total{query="another-private-search",method="GET"} 2\n');
    expect(rows).toHaveLength(2);
    expect(rows.map(row => JSON.parse(row.metric_labels))).toEqual([{method: 'GET'}, {method: 'GET'}]);
    expect(rows[0].entity_id).not.toBe(rows[1].entity_id);
    expect(JSON.stringify(rows)).not.toMatch(/customer-private-search|another-private-search|"query"/);
  });
  it('parses Kubernetes timestamp + tint duration, exports only known message templates', () => {
    const row = parseMulticaLog('2026-11-16T08:00:00.123Z \u001b[32mINF\u001b[0m http request method=POST path=/api/issues/i/comments?token=secret status=200 duration=1.25s request_id=req-1 token=secret');
    expect(row).toMatchObject({message: 'http request', source_time: '2026-11-16T08:00:00.123Z', level: 'INF', duration_ms: '1250', http_status: '200', path: '/api/issues/i/comments'});
    expect(JSON.stringify(row)).not.toContain('secret');
    expect(parseMulticaLog('INFO private user prompt=please-do-something')).toBeUndefined();
    expect(parseMulticaLog('@multica-k8s-v1\t1970-01-01T00:00:01Z INF task completed task_id=t1')).toBeUndefined();
    expect(parseMulticaLog('2026-11-16T08:00:00Z {"msg":"task failed","error":"429 rate limit","task_id":"t1"}'))
      .toMatchObject({task_id: 't1', failure_reason: 'provider_capacity_or_rate_limit'});
  });
  it('preserves phase timing and file order for local daemon logs with a time-of-day prefix', async () => {
    const file = path.join(dir, 'daemon.log');
    const phase = '23:59:59.990 INF task phase recorded component=daemon task_id=task-1 runtime_id=runtime-1 task_phase=claimed phase_elapsed_ms=0 total_elapsed_ms=0\n';
    await writeFile(file, phase);
    const first = await collectLog(input, file, {});
    expect(first.records[0]).toMatchObject({record_type: 'server_log', task_id: 'task-1', runtime_id: 'runtime-1',
      phase: 'claimed', phase_elapsed_ms: '0', total_elapsed_ms: '0', entity_id: expect.stringMatching(/^\d+:\d+:0$/)});
    expect(first.records[0]).not.toHaveProperty('source_time');

    await appendFile(file, '00:00:00.015 INF task phase recorded component=daemon task_id=task-1 runtime_id=runtime-1 task_phase=environment_ready phase_elapsed_ms=25 total_elapsed_ms=25\n');
    const second = await collectLog(input, file, first.checkpoint ?? {});
    const fileIdentity = first.records[0].entity_id.split(':').slice(0, 2).join(':');
    expect(second.records).toEqual([expect.objectContaining({phase: 'environment_ready', phase_elapsed_ms: '25',
      total_elapsed_ms: '25', entity_id: `${fileIdentity}:${Buffer.byteLength(phase)}`})]);
    expect(second.records[0]).not.toHaveProperty('source_time');
  });

  it('retains native slow event handler timings from JSON without event payloads', () => {
    const row = parseMulticaLog(JSON.stringify({
      time: '2026-06-28T08:00:00Z', level: 'WARN', msg: 'slow global event handler',
      event_type: 'comment:created', handler_index: 0, duration_ms: 82,
      payload: {body: 'private-comment'}, token: 'private-token',
    }));
    expect(row).toMatchObject({record_type: 'server_log', source_type: 'log',
      message: 'slow global event handler', source_time: '2026-06-28T08:00:00Z', level: 'WARN',
      event_type: 'comment:created', handler_index: '0', duration_ms: '82'});
    expect(JSON.stringify(row)).not.toMatch(/private-comment|private-token/);
  });
  it('retains native slow publish totals from slog text without user content', () => {
    const row = parseMulticaLog('time=2026-06-28T08:00:00Z level=WARN msg="slow event publish" event_type=comment:created total_duration_ms=154 handler_count=3 payload="private-comment" prompt="private-prompt" token=private-token');
    expect(row).toMatchObject({record_type: 'server_log', source_type: 'log',
      message: 'slow event publish', source_time: '2026-06-28T08:00:00Z', level: 'WARN',
      event_type: 'comment:created', total_duration_ms: '154', handler_count: '3'});
    expect(JSON.stringify(row)).not.toMatch(/private-comment|private-prompt|private-token/);
    // Keep the event bus total separate from an individual handler duration.
    expect(row).not.toHaveProperty('duration_ms');
  });
  it('keeps redacted task errors while dropping prompt/result and distinguishes classification from evidence', () => {
    const row = snapshot('task_snapshot', {id: 't1', status: 'failed', error: '401 credential secret expired', prompt: 'sensitive', result: {secret: 'sensitive'}, created_at: '2026-11-16T00:00:00Z', started_at: '2026-11-16T00:00:02Z', completed_at: '2026-11-16T00:00:05Z', usage: [{input_tokens: 12, output_tokens: 3, cost_usd_ticks: 10000000000}]});
    expect(row).toMatchObject({task_id: 't1', failure_reason: 'provider_auth_or_access', queue_wait_ms: '2000', run_duration_ms: '3000', cost_usd: '1', total_tokens: '15'});
    expect(JSON.stringify(row)).not.toContain('sensitive');
    expect(row.error_message).toBe('401 credential secret expired');
    expect(snapshot('task_snapshot', {id: 't2'})).not.toHaveProperty('cost_usd');
  });
  it('never passes credential-shaped raw errors through as failure codes', () => {
    for (const secret of ['sk-examplecredential', 'mat_exampletoken', 'mpt_exampletoken']) {
      const api = snapshot('task_snapshot', {id: 't', error: secret});
      const log = parseMulticaLog(JSON.stringify({msg: 'task failed', error: secret}));
      const reason = snapshot('trigger_snapshot', {id: 'r', reason_code: secret});
      expect(api.failure_reason).toBe('unclassified');
      expect(log?.failure_reason).toBe('unclassified');
      expect(JSON.stringify([api, log, reason])).not.toContain(secret);
    }
    expect(snapshot('task_snapshot', {id: 't', failure_reason: 'agent_error.provider_capacity_or_rate_limit'}).failure_reason)
      .toBe('agent_error.provider_capacity_or_rate_limit');
    expect(snapshot('trigger_snapshot', {id: 'r', reason_code: 'quota_exceeded'}).failure_reason).toBe('quota_exceeded');
  });
  it('rejects credential-bearing URLs and unreasonable bounds', () => {
    expect(() => validateMulticaConfig({...input, MetricsUrls: ['https://host/metrics?token=x']})).toThrow();
    expect(() => validateMulticaConfig({...input, IntervalSeconds: 0})).toThrow();
  });
  it('rejects read chunks that cannot fit an allowed log line and its newline', async () => {
    for (const config of [{...input, MaxLogBytes: 1024}, {...input, MaxLogBytes: 1024, MaxLineBytes: 1024}]) {
      expect(() => validateMulticaConfig(config)).toThrow('MaxLogBytes must exceed MaxLineBytes');
      expect(() => pipeline(config)).toThrow('MaxLogBytes must exceed MaxLineBytes');
      await expect(collectLog(config, path.join(dir, 'unopened.log'), {})).rejects.toThrow('invalid_log_read_bounds');
    }
    expect(() => validateMulticaConfig({...input, MaxLogBytes: 1024, MaxLineBytes: 1023})).not.toThrow();
  });
  it('maps custom issue states and separates current age from completed wait time', () => {
    expect(snapshot('issue_status_snapshot', {id: 's1', key: 'qa_approval', category: 'in_review', name: 'private name'}))
      .toMatchObject({status: 'qa_approval', status_category: 'in_review'});
    const row = envelope(input, 'tasks', Date.parse('2026-11-16T00:00:05Z'), snapshot('task_snapshot', {id: 't1', status: 'queued', created_at: '2026-11-16T00:00:00Z'}));
    expect(row.queue_age_ms).toBe('5000');
    expect(row.queue_wait_ms).toBeUndefined();
  });
});

describe('bounded source reads', () => {
  it('advances past an oversized line across chunks and a checkpoint restart', async () => {
    const file = path.join(dir, 'chunked.log');
    const content = `${'x'.repeat(2000)}\nINFO comment created issue_id=after-long-line\n`;
    await writeFile(file, content);
    const config = {...input, MaxLogBytes: 1024, MaxLineBytes: 1023};
    validateMulticaConfig(config);
    let checkpoint = {};
    const records: MulticaRecord[] = [];
    for (let round = 0; round < 4; round++) {
      const result = await collectLog(config, file, checkpoint);
      records.push(...result.records);
      const previousOffset = (checkpoint as {offset?: number}).offset ?? 0;
      expect(result.checkpoint!.offset).toBeGreaterThanOrEqual(previousOffset);
      if (previousOffset < Buffer.byteLength(content)) expect(result.checkpoint!.offset).toBeGreaterThan(previousOffset);
      // A new process restores only the persisted checkpoint, with no partial-line buffer.
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
    }
    expect(checkpoint).toMatchObject({offset: Buffer.byteLength(content), discardPartial: false});
    expect(records.filter(row => row.record_type === 'server_log')).toEqual([
      expect.objectContaining({issue_id: 'after-long-line', message: 'comment created'}),
    ]);
    expect(records.some(row => row.error_kind === 'oversized_log_line_skipped')).toBe(true);
  });
  it('uses documented header pagination and drops API content before returning', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fake-api-token');
    const cursors: string[] = [];
    const base = await server((req, res) => {
      expect(req.headers.authorization).toBe('Bearer fake-api-token');
      expect(req.headers['x-workspace-id']).toBe('w1');
      const cursor = new URL(req.url!, 'http://local').searchParams.get('before') ?? ''; cursors.push(cursor);
      if (!cursor) res.setHeader('X-Agent-Tasks-Next-Cursor', 'next-page');
      res.end(JSON.stringify([{id: cursor ? 't2' : 't1', status: 'completed', prompt: 'secret', usage: [{input_tokens: 2}]}]));
    });
    const result = await collectApi({...input, ApiBase: base, TokenEnv: 'MULTICA_TEST_TOKEN'}, {name: 'tasks', workspace: 'w1', path: '/api/agents/a/tasks?include_usage=true', recordType: 'task_snapshot', pagination: 'cursor'});
    expect(cursors).toEqual(['', 'next-page']);
    expect(result.truncated).toBe(false);
    expect(result.records.map(r => r.task_id)).toEqual(['t1', 't2']);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('reports incomplete pagination and rejects oversized responses and redirects', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fake');
    const base = await server((req, res) => {
      if (req.url === '/large') { res.end('x'.repeat(2000)); return; }
      if (req.url === '/redirect') { res.writeHead(302, {Location: '/large'}); res.end(); return; }
      res.setHeader('X-Agent-Tasks-Next-Cursor', 'more'); res.end('[{"id":"t"}]');
    });
    const cfg = {...input, ApiBase: base, TokenEnv: 'MULTICA_TEST_TOKEN', MaxPages: 1, MaxResponseBytes: 1024};
    expect((await collectApi(cfg, {name: 'tasks', workspace: 'w', path: '/tasks', recordType: 'task_snapshot', pagination: 'cursor'})).truncated).toBe(true);
    await expect(fetchBounded(`${base}/large`, cfg)).rejects.toThrow('response_too_large');
    await expect(fetchBounded(`${base}/redirect`, cfg, 'w')).rejects.toThrow('http_302');
  });
  it('stats a large file without parsing its contents and distinguishes missing', async () => {
    const file = path.join(dir, '.multica_issue.json');
    await writeFile(file, 'invalid-secret-json'.repeat(10000));
    const result = await collectFileStat(file);
    expect(result.records[0]).toMatchObject({exists: 'true', size_bytes: '190000'});
    expect(JSON.stringify(result)).not.toContain('invalid-secret');
    expect((await collectFileStat(`${file}.missing`)).records[0].exists).toBe('false');
  });
  it('uses stable usage dimensions when aggregate counts change', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fake');
    let count = 1;
    const base = await server((_req, res) => res.end(JSON.stringify([{date: '2026-11-16', agent_id: 'a1', provider: 'codex', model: 'm', input_tokens: count++}])));
    const cfg = {...input, ApiBase: base, TokenEnv: 'MULTICA_TEST_TOKEN'};
    const source = {name: 'usage', workspace: 'w', path: '/usage', recordType: 'usage_snapshot', extra: {report_type: 'usage/daily'}};
    const a = await collectApi(cfg, source); const b = await collectApi(cfg, source);
    expect(a.records[0].entity_id).toBe(b.records[0].entity_id);
    expect(a.records[0].input_tokens).not.toBe(b.records[0].input_tokens);
  });
  it('keeps each activity date as a distinct entity while its counts change', async () => {
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fake');
    let count = 1;
    const base = await server((_req, res) => res.end(JSON.stringify([
      {bucket_at: '2026-11-15T00:00:00Z', agent_id: 'a1', task_count: count++},
      {bucket_at: '2026-11-16T00:00:00Z', agent_id: 'a1', task_count: count++},
    ])));
    const cfg = {...input, ApiBase: base, TokenEnv: 'MULTICA_TEST_TOKEN'};
    const source = {name: 'agent-activity-30d', workspace: 'w', path: '/activity', recordType: 'usage_snapshot'};
    const a = await collectApi(cfg, source); const b = await collectApi(cfg, source);
    expect(a.records[0].entity_id).not.toBe(a.records[1].entity_id);
    expect(a.records.map(row => row.day)).toEqual(['2026-11-15', '2026-11-16']);
    expect(a.records.map(row => row.entity_id)).toEqual(b.records.map(row => row.entity_id));
    expect(a.records[0].task_count).not.toBe(b.records[0].task_count);
  });
  it('preserves partial lines, handles rotation and bounds oversized lines', async () => {
    const file = path.join(dir, 'server.log');
    await writeFile(file, 'INFO http request status=200 duration=2ms\nINFO comment');
    const first = await collectLog(input, file, {});
    expect(first.records).toHaveLength(1);
    await appendFile(file, ' created issue_id=i1\n');
    const second = await collectLog(input, file, first.checkpoint!);
    expect(second.records[0]).toMatchObject({message: 'comment created', issue_id: 'i1'});
    await rename(file, `${file}.1`);
    await writeFile(file, `${'x'.repeat(1200)}\nINFO http request status=500\n`);
    const rotated = await collectLog({...input, MaxLineBytes: 256}, file, second.checkpoint!);
    expect(rotated.records.some(r => r.http_status === '500')).toBe(true);
    expect(rotated.records.some(r => r.error_kind === 'log_rotation_detected')).toBe(true);
    expect(JSON.stringify(rotated.records)).not.toContain('xxx');
  });
});

describe('Multica delivery and failure isolation', () => {
  it.each([
    {prefix: 'staging', instance: 'legacy', expected: 'staging'},
    {prefix: undefined, instance: 'legacy', expected: 'legacy'},
    {prefix: undefined, instance: undefined, expected: 'multica'},
  ])('reports the resolved Multica environment and legacy instance ($expected)', async ({prefix, instance, expected}) => {
    const cfg = {...input, Instance: instance, Environment: 'region-tag', StatFiles: [path.join(dir, 'missing')]};
    await pipeline(cfg, prefix).collectOnce();
    const [, records, options] = vi.mocked(postWebtracking).mock.calls[0];
    expect(options?.source).toBe(expected);
    expect(records.map(row => row.record_type)).toEqual(['file_stat', 'collection_status']);
    for (const row of records) {
      expect(row).toMatchObject({multica_env: expected, instance: expected, environment: 'region-tag'});
    }
  });
  it('preserves the source and event ID of a pre-upgrade batch after changing environments', async () => {
    const cfg = {...input, Instance: 'original', StatFiles: [path.join(dir, 'missing')]};
    vi.mocked(postWebtracking).mockRejectedValue(new Error('offline'));
    await pipeline(cfg).collectOnce();
    const spoolDir = path.join(dir, (await readdir(dir)).find(name => name.endsWith('.multica-pending'))!);
    const [file] = await readdir(spoolDir);
    const spoolPath = path.join(spoolDir, file);
    const batch = JSON.parse(await readFile(spoolPath, 'utf8')) as {records: MulticaRecord[]};
    // Previously persisted envelopes have only the legacy instance field.
    for (const row of batch.records) delete row.multica_env;
    await writeFile(spoolPath, JSON.stringify(batch));

    vi.mocked(postWebtracking).mockClear().mockResolvedValue();
    const restarted = pipeline(cfg, 'new-environment');
    await restarted.collectOnce();
    await restarted.collectOnce();
    const [replay, fresh] = vi.mocked(postWebtracking).mock.calls;
    expect(replay[2]?.source).toBe('original');
    expect(replay[1]).toMatchObject(batch.records);
    expect(fresh[2]?.source).toBe('new-environment');
    expect(fresh[1][0]).toMatchObject({instance: 'new-environment', multica_env: 'new-environment'});
  });
  it('starts a configured Multica input through the normal PipelineManager', async () => {
    const configDir = path.join(dir, 'configs');
    await import('node:fs/promises').then(fs => fs.mkdir(configDir));
    await writeFile(path.join(configDir, 'multica.json'), JSON.stringify({configName: 'registered', inputs: [{...input, StatFiles: [path.join(dir, 'missing')]}], flushers: [{Type: 'flusher_sls', Endpoint: 'example.invalid', Project: 'p'}]}));
    const manager = new PipelineManager({configDir, stateDir: path.join(dir, 'state'), failedLogDir: path.join(dir, 'failed'), dataDir: dir, pipelineConfig: {enabled: true, file: {enabled: false}, qoderApi: {enabled: false}}});
    try {
      await manager.start();
      await vi.waitFor(() => expect(vi.mocked(postWebtracking).mock.calls.some(call => call[1].some(row => row.record_type === 'file_stat'))).toBe(true));
      expect(vi.mocked(postWebtracking).mock.calls[0][0]).toMatchObject({project: 'p', logstore: 'multica-logs'});
    } finally { await manager.stop(); }
  });
  it('starts before the first SLS ACK and drains that batch on stop', async () => {
    const file = path.join(dir, 'startup.log');
    const content = 'INFO comment created issue_id=startup\n';
    await writeFile(file, content);
    let acknowledge!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    vi.mocked(postWebtracking).mockImplementation(() => ack);
    const p = pipeline({...input, LogFiles: [file]});
    let started = false;
    const starting = p.start().then(() => { started = true; });
    try {
      await vi.waitFor(() => expect(postWebtracking).toHaveBeenCalledTimes(1));
      expect(started).toBe(true);
      const pendingName = (await readdir(dir)).find(name => name.endsWith('.multica-pending'))!;
      const stateFile = path.join(dir, pendingName.replace(/-pending$/, '.json'));
      expect(await readFile(stateFile, 'utf8').catch(() => 'absent')).toBe('absent');
      let stopped = false;
      const stopping = p.stop().then(() => { stopped = true; });
      await Promise.resolve();
      expect(stopped).toBe(false);
      acknowledge();
      await stopping;
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      expect(state[`log:${file}`].extra.checkpoint.offset).toBe(Buffer.byteLength(content));
      expect(await readdir(path.join(dir, pendingName))).toEqual([]);
    } finally { acknowledge(); await starting; await p.stop(); }
  });
  it('bounds the first snapshot wait across concurrent lookups even when collection stalls', async () => {
    vi.useFakeTimers();
    const p = pipeline({...input, ApiBase: 'http://localhost:8000', WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'});
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const collect = vi.spyOn(p, 'collectOnce').mockImplementationOnce(async () => {
      await blocked;
      throw new Error('unavailable');
    });
    try {
      await p.start();
      const lookup = p.resolveTask('ws', 'first');
      expect(lookup).toBeInstanceOf(Promise);
      await vi.advanceTimersByTimeAsync(900);
      const next = p.resolveTask('ws', 'second');
      await vi.advanceTimersByTimeAsync(100);
      expect(await Promise.all([lookup, next])).toEqual([undefined, undefined]);
      expect(p.resolveTask('ws', 'third')).toBeUndefined();
      expect(collect).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await p.stop();
      vi.useRealTimers();
    }
  });

  it('can stop before its scheduled first collection without making a request', async () => {
    const p = pipeline({...input, StatFiles: [path.join(dir, 'missing')]});
    await p.start();
    await p.stop();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(postWebtracking).not.toHaveBeenCalled();
  });
  it('handles a background cycle rejection and retries without abandoning lifecycle ownership', async () => {
    const p = pipeline({...input, IntervalSeconds: 1, StatFiles: [path.join(dir, 'missing')]});
    const collect = vi.spyOn(p, 'collectOnce').mockRejectedValueOnce(new Error('collection cycle unavailable'));
    try {
      await p.start();
      await vi.waitFor(() => expect(postWebtracking).toHaveBeenCalled(), {timeout: 2000});
      expect(collect).toHaveBeenCalledTimes(2);
    } finally { await p.stop(); }
  });
  it('replays the same sanitized event IDs after SLS failure and restart, advancing offsets only after ACK', async () => {
    const file = path.join(dir, 'server.log');
    await writeFile(file, 'INFO comment created issue_id=i1 token=secret\n');
    const cfg = {...input, LogFiles: [file], EvidenceKind: 'fixture' as const, TestCase: 'delivery-test'};
    vi.mocked(postWebtracking).mockRejectedValue(new Error('offline'));
    expect((await pipeline(cfg).collectOnce()).failedSources).toBe(1);
    expect((await readdir(dir)).filter(name => name.endsWith('.multica.json'))).toEqual([]);
    const failedRows = vi.mocked(postWebtracking).mock.calls[0][1];
    expect(vi.mocked(postWebtracking).mock.calls[0][0].endpoint).toBe('https://example.invalid');
    expect(JSON.stringify(failedRows)).not.toContain('secret');
    vi.mocked(postWebtracking).mockClear().mockResolvedValue();
    const restarted = pipeline(cfg);
    await restarted.collectOnce();
    expect(vi.mocked(postWebtracking).mock.calls[0][1]).toEqual(failedRows);
    expect(failedRows[0]).toMatchObject({evidence_kind: 'fixture', test_case: 'delivery-test'});
    const stateFile = (await readdir(dir)).find(name => name.endsWith('.multica.json'))!;
    const state = JSON.parse(await readFile(path.join(dir, stateFile), 'utf8'));
    expect(state[`log:${file}`].extra.checkpoint.offset).toBe(Buffer.byteLength('INFO comment created issue_id=i1 token=secret\n'));
    expect(await readdir(path.join(dir, stateFile.replace(/\.json$/, '-pending')))).toEqual([]);
    vi.mocked(postWebtracking).mockClear();
    await restarted.collectOnce();
    const rows = vi.mocked(postWebtracking).mock.calls.flatMap(call => call[1]);
    expect(rows.filter(r => r.record_type === 'server_log')).toHaveLength(0);
  });
  it('continues other sources after one endpoint fails and emits its coverage gap', async () => {
    const base = await server((_req, res) => {res.statusCode = 503; res.end('private error response');});
    const result = await pipeline({...input, MetricsUrls: [`${base}/metrics`], StatFiles: [path.join(dir, 'missing')]}).collectOnce();
    expect(result).toMatchObject({successfulSources: 1, failedSources: 1, collectionEnabled: true});
    const rows: MulticaRecord[] = vi.mocked(postWebtracking).mock.calls.flatMap(call => call[1]);
    expect(rows.some(row => row.error_kind === 'http_503')).toBe(true);
    expect(rows.some(row => row.record_type === 'file_stat')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('private error');
  });
});
