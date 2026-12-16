import { expect, it, vi } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { CodexTurnJournal } from '../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import * as sls from '../../src/flushers/sls-transport.js';
import { buildAgentActivityEntry } from '../../src/normalization/entry-builder.js';
import { MulticaPipeline } from '../../src/pipeline/input/multica/multica-pipeline.js';

it.each(['immediate', 'delayed'])('restores a completed task on the first journal export after restart with %s SLS ACK', async ack => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'multica-journal-'));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const route = new URL(req.url!, 'http://localhost').pathname;
    if (route === '/api/config') return void res.end(JSON.stringify({allow_signup: false, cdn_domain: '', daemon_setup_target: 'cloud'}));
    if (req.headers.authorization !== 'Bearer fixture' || req.headers['x-workspace-id'] !== 'ws') return void res.writeHead(403).end();
    requests.push(route);
    const routes: Record<string, unknown> = {
      '/api/workspaces/ws': {id: 'ws'}, '/api/autopilots/usage': {},
      '/api/agents': [{id: 'agent'}],
      '/api/issues': {issues: [{id: 'issue', title: 'Completed issue'}]},
      '/api/agent-task-snapshot': [],
      '/api/agents/agent/tasks': [{id: 'done', issue_id: 'issue', status: 'completed', attribution: {delegated_from_task_id: 'previous'}}],
      '/api/issue-statuses': {statuses: []}, '/api/projects': {projects: []}, '/api/autopilots': {autopilots: []},
    };
    res.end(JSON.stringify(routes[route] ?? []));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
  vi.stubEnv('MULTICA_TEST_TOKEN', 'fixture');
  const create = () => new MulticaPipeline({
    config: {configName: 'test', inputs: [{Type: 'input_multica', ApiBase: base, TokenEnv: 'MULTICA_TEST_TOKEN',
      WorkspaceIds: ['ws'], CollectionMode: 'on'}], flushers: [{Type: 'flusher_sls', Endpoint: 'example.invalid', Project: 'p', Logstore: 'l'}]},
    stateDir: dir, dataDir: dir, failedLogDir: dir, collectReferenceTaskTypes: true,
  });
  const journalDir = path.join(dir, 'journal');
  const event = (name: string, tick: number, extra = {}) => buildAgentActivityEntry({
    'user.id': 'test-user', 'gen_ai.agent.type': 'codex', 'gen_ai.session.id': 'session',
    'gen_ai.turn.id': 'turn', 'gen_ai.step.id': 'step', 'gen_ai.response.id': 'response',
    'gen_ai.task.id': 'done', 'agent.pilot.multica.workspace.id': 'ws',
    'event.id': 'event-' + tick, 'event.name': name, timestamp: 1700000000000 + tick,
    trace_id: 'a'.repeat(32), ...extra,
  });
  const entries = [
    event('gen_ai.model.request', 1, {'gen_ai.request.model': 'test-model'}),
    event('gen_ai.model.response', 2, {'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.output.messages': [{role: 'assistant', parts: [{type: 'text', content: 'done'}]}]}),
    event('other', 3, {'gen_ai.turn.end': true, 'agent.codex.turn_status': 'completed'}),
  ];
  const send = vi.spyOn(sls, 'postWebtracking').mockResolvedValue();
  let releaseAck: (() => void) | undefined;
  let collector = create();
  let flusher: OtlpTraceFlusher | undefined;
  try {
    expect((await collector.collectOnce()).failedSources).toBe(0);
    const expected = {name: 'Completed issue', mainTaskId: 'issue', referenceTaskIds: ['previous'], referenceTaskTypes: ['delegated_by']};
    expect(await collector.resolveTask('ws', 'done')).toEqual(expected);
    send.mockClear().mockRejectedValue(new Error('SLS unavailable'));
    expect((await collector.collectOnce()).failedSources).toBeGreaterThan(0);
    const failedBatches = send.mock.calls.map(([, rows]) => rows).filter(rows => rows[0].success !== 'false');
    await new CodexTurnJournal(journalDir).append(entries);
    await collector.stop();
    const spool = path.join(dir, (await readdir(dir)).find(name => name.endsWith('.multica-pending'))!);
    const pending = await readdir(spool);
    expect(pending.length).toBeGreaterThan(0);

    requests.length = 0;
    send.mockClear().mockResolvedValue();
    if (ack === 'delayed') {
      const blocked = new Promise<void>(resolve => { releaseAck = resolve; });
      send.mockImplementationOnce(() => blocked);
    }
    collector = create();
    const journal = new CodexTurnJournal(journalDir);
    const spans: ReadableSpan[] = [];
    flusher = new OtlpTraceFlusher({enabled: true, protocol: 'http/protobuf', serviceName: 'test', turnIdleTimeoutMs: 60_000,
      endpoints: [{name: 'test', endpoint: 'http://localhost:4318', headers: {}}]},
    undefined, () => ({export(batch, done) { spans.push(...batch); done({code: 0}); }, async shutdown() {}}),
    journal, undefined, undefined, async (workspace, id, needName) => collector.resolveTask(workspace, id, needName));
    await collector.start();
    await flusher.start();
    expect(await journal.isAcknowledged(entries[0])).toBe(true);
    expect(spans).toHaveLength(4);
    for (const span of spans) expect(span.attributes).toMatchObject({
      'gen_ai.task.id': 'done', 'gen_ai.task.name': 'Completed issue', 'gen_ai.task.main_task.id': 'issue',
      'gen_ai.task.reference_task_ids': ['previous'], 'gen_ai.task.reference_task_types': ['delegated_by'],
    });
    expect(await collector.resolveTask('ws', 'done')).toEqual(expected);
    releaseAck?.();
    await collector.stop();
    expect(send.mock.calls.map(([, rows]) => rows)).toEqual(failedBatches);
    expect(send).toHaveBeenCalledTimes(pending.length);
    expect(await readdir(spool)).toEqual([]);
    expect(requests.sort()).toEqual(['/api/agent-task-snapshot', '/api/agents', '/api/agents/agent/tasks', '/api/issues']);
  } finally {
    releaseAck?.();
    await flusher?.shutdown();
    await collector.stop();
    send.mockRestore();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, {recursive: true, force: true});
  }
});
