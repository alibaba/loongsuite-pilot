import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse } from 'protobufjs';
import { loadConfig, buildOtlpTraceConfig, type SlsSingleConfig } from '../../../../src/core/config-loader.js';
import { PipelineManager } from '../../../../src/pipeline/pipeline-manager.js';
import { WorkspacePolicy } from '../../../../src/core/workspace-policy.js';

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return {...os, hostname: vi.fn(os.hostname)};
});

const logger = vi.hoisted(() => ({info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn()}));
vi.mock('../../../../src/utils/logger.js', () => ({createLogger: () => logger}));

// Decode the actual protobuf sent by the production transport, rather than
// replacing the sender with a mock that could hide an incorrect auth route.
const logGroupType = parse(`
  syntax = "proto2";
  message Content { required string key = 1; required string value = 2; }
  message Log { required uint32 time = 1; repeated Content contents = 2; }
  message LogGroup {
    repeated Log logs = 1;
    optional string topic = 3;
    optional string source = 4;
    repeated Content tags = 6;
  }
`).root.lookupType('LogGroup');

interface ReceivedRequest {url: string; headers: IncomingHttpHeaders; body: Buffer}
function records(requests: ReceivedRequest[]): Record<string, string>[] {
  return requests.flatMap(request => {
    const group = logGroupType.toObject(logGroupType.decode(request.body)) as {
      logs?: Array<{contents?: Array<{key: string; value: string}>}>;
    };
    return (group.logs ?? []).map(log => Object.fromEntries((log.contents ?? []).map(row => [row.key, row.value])));
  });
}

let directory: string;
let configDir: string;
let stateDir: string;
let serverLog: string;
let server: Server;
let endpoint: string;
let metricRequests: number;
let writes: ReceivedRequest[];
let sendStatus: number;
let tasks: Record<string, unknown>[];
let manager: PipelineManager | undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  // Keep workstation configuration and environment credentials out of the test.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('LOONGSUITE_') || key === 'AGENT_DATA_COLLECTION_CONFIG') vi.stubEnv(key, undefined);
  }
  directory = await mkdtemp(path.join(os.tmpdir(), 'multica-installed-config-'));
  configDir = path.join(directory, 'configs', 'local');
  stateDir = path.join(directory, 'state', 'pipeline');
  serverLog = path.join(directory, 'backend.log');
  await mkdir(configDir, {recursive: true});
  await writeFile(serverLog, 'INFO comment created issue_id=installed-config-event\n');
  vi.stubEnv('AGENT_DATA_COLLECTION_CONFIG', path.join(directory, 'config.json'));
  vi.stubEnv('LOONGSUITE_PILOT_DATA_DIR', directory);
  metricRequests = 0;
  writes = [];
  sendStatus = 200;
  tasks = [];
  server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      metricRequests++;
      res.setHeader('Content-Type', 'text/plain');
      res.end('# TYPE multica_task_total counter\nmultica_task_total 3\n');
      return;
    }
    if (req.method === 'GET') {
      const pathname = new URL(req.url!, 'http://localhost').pathname;
      const response = pathname === '/api/agents' ? [{id: 'agent-a'}]
        : pathname === '/api/agents/agent-a/tasks' || pathname === '/api/agent-task-snapshot' ? tasks
        : pathname === '/api/issues' ? {issues: []}
        : pathname === '/api/issue-statuses' ? {statuses: []}
        : pathname === '/api/autopilots' ? {autopilots: []}
        : pathname === '/api/autopilots/usage' ? {} : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(response));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    writes.push({url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks)});
    res.statusCode = sendStatus;
    res.end(sendStatus === 200 ? '{}' : '{"error":"unauthorized"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await manager?.stop();
  manager = undefined;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(directory, {recursive: true, force: true});
  vi.unstubAllEnvs();
  vi.mocked(hostname).mockReset();
});

async function installConfig(apiKey = 'test-installer-api-key', collectionMode?: 'on' | 'off', slsOverrides: Partial<SlsSingleConfig> = {}) {
  // This is the config.json shape written by installer.sh --sls-* / --cms-*.
  // Enabling the pipeline and supplying its source is a separate opt-in step.
  await writeFile(path.join(directory, 'config.json'), JSON.stringify({
    dataDir: directory,
    collectLog: true,
    collectTrace: true,
    serviceNamePrefix: 'ai-coding-agent',
    sls: {endpoint, project: 'agentloop-installer-target', logstore: 'agent-event', mode: 'apiKey', apiKey, ...slsOverrides},
    cms: {
      endpoint: 'https://proj-xtrace-unrelated.cn-hangzhou.log.aliyuncs.com/apm/trace/opentelemetry',
      licenseKey: 'test-cms-license-key',
      workspace: 'default-cms-test',
    },
    pipeline: {enabled: true},
  }));
  await writeFile(path.join(configDir, 'multica.json'), JSON.stringify({
    configName: 'multica',
    inputs: [{
      Type: 'input_multica',
      ...(collectionMode ? {CollectionMode: collectionMode} : {}),
      MetricsUrls: [`${endpoint}/metrics`],
      LogFiles: [serverLog],
      Instance: 'multica-installer-test',
    }],
    flushers: [{Type: 'flusher_sls'}],
  }));
  return loadConfig();
}

async function collectInstalledConfig(collectorStateDir = stateDir) {
  const config = await loadConfig();
  logger.info.mockClear();
  manager = new PipelineManager({
    configDir, stateDir: collectorStateDir, failedLogDir: path.join(directory, 'failed'), dataDir: directory,
    pipelineConfig: config.pipeline, sls: config.flushers.sls,
    workspacePolicy: new WorkspacePolicy([], undefined, config.privacy?.includeRepositories),
  });
  await manager.start();
  // Pipeline startup schedules collection in the background so it cannot
  // block Pilot readiness. Wait for this cycle before stopping the manager.
  await vi.waitFor(() => {
    expect(logger.info.mock.calls.some(([message, state]) => message === 'collection cycle complete'
      || (message === 'Multica collection activation' && state.enabled === false))).toBe(true);
  }, {timeout: 5_000});
  await manager.stop();
  manager = undefined;
}

describe('Multica inherits installer SLS configuration', () => {
  it.each([false, true])('collects discovered metrics with the Multica switch (repository scope: %s)', async scoped => {
    await installConfig();
    await rm(path.join(configDir, 'multica.json'));
    const file = path.join(directory, 'config.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.pipeline = {multica: {mode: 'on'}};
    if (scoped) config.privacy = {includeRepositories: []};
    await writeFile(file, JSON.stringify(config));
    vi.stubEnv('METRICS_ADDR', new URL(endpoint).host);
    vi.stubEnv('PORT', new URL(endpoint).port);
    const profiles: string[] = [];
    const fetchOriginal = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
      const url = new URL(String(input));
      if (url.origin !== 'http://127.0.0.1:6060') return fetchOriginal(input, options);
      profiles.push(url.pathname);
      return Promise.resolve(new Response('', {status: 404}));
    });
    try {
      await collectInstalledConfig();
      expect(records(writes).some(row => row.record_type === 'prometheus_sample')).toBe(true);
      expect(profiles).toEqual(scoped ? [] : ['/debug/pprof/profile', '/debug/pprof/allocs']);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not collect files or replay unrestricted batches when enabling repository scope', async () => {
    await installConfig('test-key', 'on');
    const source = path.join(configDir, 'multica.json');
    const pipeline = JSON.parse(await readFile(source, 'utf8'));
    Object.assign(pipeline.inputs[0], {ApiBase: endpoint, WorkspaceIds: ['ws'], TokenEnv: 'MULTICA_TEST_TOKEN'});
    await writeFile(source, JSON.stringify(pipeline));
    vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture');
    tasks = [{id: 'old-task', stderr: 'before-scope'}];
    sendStatus = 401;
    await collectInstalledConfig();
    expect(JSON.stringify(records(writes))).toContain('installed-config-event');
    expect(JSON.stringify(records(writes))).toContain('before-scope');
    writes = [];
    tasks = [{id: 'new-task'}];
    sendStatus = 200;
    const file = path.join(directory, 'config.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.privacy = {includeRepositories: ['git.example.org/*']};
    await writeFile(file, JSON.stringify(config));
    await collectInstalledConfig();
    const delivered = records(writes);
    expect(delivered.some(row => row.record_type === 'prometheus_sample')).toBe(true);
    expect(delivered.some(row => row.task_id === 'new-task')).toBe(true);
    expect(JSON.stringify(delivered)).not.toContain('before-scope');
    expect(delivered.some(row => row.source_name.startsWith('log:'))).toBe(false);
  });

  it('distinguishes two local scrape targets in delivered records while keeping task snapshots workspace scoped', async () => {
    await installConfig('test-key', 'on');
    const inputFile = path.join(configDir, 'multica.json');
    const pipeline = JSON.parse(await readFile(inputFile, 'utf8'));
    Object.assign(pipeline.inputs[0], {ApiBase: endpoint, WorkspaceIds: ['workspace-a'], TokenEnv: 'MULTICA_REPLICA_TEST_TOKEN'});
    await writeFile(inputFile, JSON.stringify(pipeline));
    vi.stubEnv('MULTICA_REPLICA_TEST_TOKEN', 'test-token');
    tasks = [{id: 'shared-task', status: 'running'}];
    for (const pod of ['backend-a', 'backend-b']) {
      vi.mocked(hostname).mockReturnValue('shared-custom-hostname');
      vi.stubEnv('POD_NAME', pod);
      vi.stubEnv('POD_UID', '');
      vi.stubEnv('POD_IP', '');
      await collectInstalledConfig(path.join(stateDir, pod));
    }
    const delivered = records(writes);
    expect(new Set(delivered.map(row => row.multica_env))).toEqual(new Set(['ai-coding-agent']));
    const samples = delivered.filter(row => row.metric_name === 'multica_task_total');
    expect(samples.map(row => [row.instance, row.pod_name, row.pod_uid, row.pod_ip])).toEqual([
      ['ai-coding-agent', 'backend-a', undefined, undefined],
      ['ai-coding-agent', 'backend-b', undefined, undefined],
    ]);
    const taskRows = delivered.filter(row => row.task_id === 'shared-task');
    expect(new Set(taskRows.map(row => row.collector_pod_name))).toEqual(new Set(['backend-a', 'backend-b']));
    expect(taskRows.every(row => !row.pod_name && row.workspace_id === 'workspace-a')).toBe(true);
  });

  it.each(['', '\n', '\r\n'])('redacts complete private tails before pending storage and real HTTP delivery (%j)', async separator => {
    await installConfig('test-installer-api-key', 'on');
    const error = `execution failed prompt="PRIVATE_FIRST${separator}PRIVATE_SECOND"`;
    const stderr = `command failed body="PRIVATE_STDERR_FIRST${separator}PRIVATE_STDERR_SECOND"`;
    await writeFile(serverLog, JSON.stringify({msg: 'task failed', task_id: 'log-task', error, stderr}) + '\n');
    tasks = [{id: 'api-task', status: 'failed', error, stderr}];
    vi.stubEnv('MULTICA_DIAGNOSTIC_TEST_TOKEN', 'test-multica-api-token');
    const inputFile = path.join(configDir, 'multica.json');
    const pipeline = JSON.parse(await readFile(inputFile, 'utf8'));
    Object.assign(pipeline.inputs[0], {ApiBase: endpoint, WorkspaceIds: ['workspace-a'], TokenEnv: 'MULTICA_DIAGNOSTIC_TEST_TOKEN'});
    await writeFile(inputFile, JSON.stringify(pipeline));
    // Keep batches durable after the controlled HTTP server receives them.
    sendStatus = 401;
    await collectInstalledConfig();
    const sent = records(writes);
    for (const [type, task_id] of [['server_log', 'log-task'], ['task_snapshot', 'api-task']]) {
      expect(sent).toContainEqual(expect.objectContaining({record_type: type, task_id,
        error_message: 'execution failed prompt=[REDACTED]', stderr: 'command failed body=[REDACTED]'}));
    }
    for (const request of writes) {
      expect(request.headers['content-type']).toBe('application/x-protobuf');
      expect(request.body.toString('utf8')).not.toContain('PRIVATE_');
    }
    const pendingName = (await readdir(stateDir)).find(name => name.endsWith('.multica-pending'))!;
    const pendingDir = path.join(stateDir, pendingName);
    const pending = (await Promise.all((await readdir(pendingDir)).map(file => readFile(path.join(pendingDir, file), 'utf8')))).join('\n');
    expect(pending).toContain('execution failed prompt=[REDACTED]');
    expect(pending).toContain('command failed body=[REDACTED]');
    expect(pending).not.toContain('PRIVATE_');
  });
  it('uses the installed project and API key for multica-logs, independently of Agent and CMS destinations', async () => {
    const config = await installConfig('test-installer-api-key', 'on');
    expect(config.flushers.sls?.endpoints[0]).toMatchObject({
      endpoint, project: 'agentloop-installer-target', logstore: 'agent-event',
      mode: 'apiKey', apiKey: 'test-installer-api-key',
    });
    expect(buildOtlpTraceConfig(config)?.endpoints[0]).toMatchObject({
      endpoint: 'https://proj-xtrace-unrelated.cn-hangzhou.log.aliyuncs.com/apm/trace/opentelemetry',
    });
    await collectInstalledConfig();
    expect(metricRequests).toBeGreaterThan(0);
    expect(writes.length).toBeGreaterThan(0);
    for (const request of writes) {
      expect(request.url).toBe('/logstores/multica-logs/shards/lb');
      expect(request.headers.host).toBe(`agentloop-installer-target.${new URL(endpoint).host}`);
      expect(request.headers.authorization).toBe('Bearer test-installer-api-key');
      expect(request.headers['content-type']).toBe('application/x-protobuf');
    }
    expect(records(writes)).toEqual(expect.arrayContaining([
      expect.objectContaining({record_type: 'server_log', issue_id: 'installed-config-event'}),
      expect.objectContaining({record_type: 'prometheus_sample', metric_name: 'multica_task_total', metric_value: '3'}),
    ]));
    const persistedConfig = JSON.parse(await readFile(path.join(directory, 'config.json'), 'utf8'));
    expect(persistedConfig.sls.logstore).toBe('agent-event');
    expect(JSON.stringify(records(writes))).not.toContain('test-installer-api-key');
    expect(JSON.stringify(records(writes))).not.toContain('test-cms-license-key');
  });

  it('keeps Multica off even with complete installed SLS credentials and pipeline enabled', async () => {
    const config = await installConfig();
    expect(config.pipeline.multica?.mode).toBe('off');
    await collectInstalledConfig();
    expect(metricRequests).toBe(0);
    expect(writes).toHaveLength(0);
    expect(await readdir(stateDir)).toEqual([]);
  });

  it.each(['apiKey', 'webtracking'] as const)('sends inherited %s output to the CNAME gateway', async mode => {
    const apiKey = mode === 'apiKey' ? 'test-gateway-key' : undefined;
    await installConfig(apiKey, 'on', {mode, apiKey, isCname: true});
    await collectInstalledConfig();
    expect(writes.length).toBeGreaterThan(0);
    for (const request of writes) {
      expect(request.headers.host).toBe(new URL(endpoint).host);
      expect(request.headers['x-log-project']).toBe('agentloop-installer-target');
      expect(request.url).toBe(mode === 'apiKey'
        ? '/logstores/multica-logs/shards/lb'
        : '/logstores/multica-logs/track');
      expect(request.headers.authorization).toBe(apiKey ? `Bearer ${apiKey}` : undefined);
    }
  });

  it('retains unacknowledged data and retries with a rotated installed key without persisting credentials', async () => {
    await installConfig('test-expired-api-key', 'on');
    sendStatus = 401;
    await collectInstalledConfig();
    const attemptedLog = records(writes).find(row => row.record_type === 'server_log');
    expect(attemptedLog?.issue_id).toBe('installed-config-event');
    const names = await readdir(stateDir);
    expect(names.filter(name => name.endsWith('.multica.json'))).toEqual([]);
    const pendingDir = path.join(stateDir, names.find(name => name.endsWith('.multica-pending'))!);
    const pendingFiles = await readdir(pendingDir);
    expect(pendingFiles.length).toBeGreaterThan(0);
    const pending = (await Promise.all(pendingFiles.map(file => readFile(path.join(pendingDir, file), 'utf8')))).join('\n');
    expect(pending).toContain(attemptedLog!.event_id);
    expect(pending).not.toContain('test-expired-api-key');
    expect(pending).not.toContain('test-cms-license-key');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('test-expired-api-key');

    // The same target must retain the batch/event ID across credential rotation.
    await appendFile(serverLog, 'INFO comment created issue_id=after-rotation\n');
    await installConfig('test-rotated-api-key', 'on');
    sendStatus = 200;
    writes = [];
    await collectInstalledConfig();
    expect(writes.every(request => request.headers.authorization === 'Bearer test-rotated-api-key')).toBe(true);
    expect(records(writes).filter(row => row.record_type === 'server_log')).toEqual([attemptedLog]);
    expect(await readdir(pendingDir)).toEqual([]);
    expect((await readdir(stateDir)).some(name => name.endsWith('.multica.json'))).toBe(true);

    writes = [];
    await collectInstalledConfig();
    expect(records(writes).filter(row => row.record_type === 'server_log').map(row => row.issue_id)).toEqual(['after-rotation']);
    const stateFile = (await readdir(stateDir)).find(name => name.endsWith('.multica.json'))!;
    const state = await readFile(path.join(stateDir, stateFile), 'utf8');
    expect(state).not.toContain('test-expired-api-key');
    expect(state).not.toContain('test-rotated-api-key');
  });
});
