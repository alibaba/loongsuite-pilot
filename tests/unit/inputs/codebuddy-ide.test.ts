import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { WorkspacePolicy } from '../../../src/core/workspace-policy.js';
import { ClientType, type AgentActivityEntry } from '../../../src/types/index.js';
import { CodeBuddyIdeInput } from '../../../src/inputs/codebuddy-ide/codebuddy-input.js';
import { buildCodeBuddyEvents } from '../../../src/inputs/codebuddy-ide/codebuddy-events.js';
import { parseEvidence, parseMessage, parseTurns, workspaceHash } from '../../../src/inputs/codebuddy-ide/codebuddy-source.js';
import { at, childFile, childReq, childRows, jsonl, rootReq, rootRows, rootSession } from '../../fixtures/codebuddy-rollout.js';

const EPOCH = Date.parse('2026-06-01T09:30:00.000Z');
const REQUEST = 'native-request';
const SESSION = 'native-session';

function logTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function message(id: string, role: 'user' | 'assistant' | 'tool', offset: number, content: unknown[], extra: object = {}, request = REQUEST) {
  return { id, role, createdAt: new Date(EPOCH + offset).toISOString(), message: JSON.stringify({ role, content }),
    extra: JSON.stringify({ requestId: request, traceId: 'native-reporter-trace', modelId: 'synthetic-flash', ...extra }) };
}

function request(id: string, startedAt: number, messages: string[], state = 'complete', usage?: object) {
  return { id, type: 'craft', state, startedAt, messages, usage };
}

describe('CodeBuddy IDE source contracts', () => {
  it('pairs parallel tools by ID and obtains measured usage, finish and timing for each model wave', () => {
    const user = message('user', 'user', 2, [{ type: 'text', text: 'INJECTED_CONTEXT' }], {
      sourceContentBlocks: [{ type: 'text', text: 'Read both fixtures' }, { type: 'text', text: 'HIDDEN', _meta: { displayAsContext: true } }],
    });
    const first = message('wave-one', 'assistant', 850, [
      { type: 'reasoning', text: 'Gather the two inputs' },
      { type: 'tool-call', toolCallId: 'call-A', toolName: 'read_file', args: { line: 1, path: 'a.txt' } },
      { type: 'tool-call', toolCallId: 'call-B', toolName: 'read_file', args: { line: 9, path: 'b.txt' } },
    ]);
    const calls = message('tool-result', 'tool', 870, [
      { type: 'tool-result', toolCallId: 'call-B', toolName: 'read_file', result: { status: 'error', detail: 'missing fixture' }, isError: true },
      { type: 'tool-result', toolCallId: 'call-A', toolName: 'read_file', result: { content: ['line 1'], success: true } },
    ]);
    const second = message('wave-two', 'assistant', 1200, [{ type: 'text', text: 'A was read; B was missing.' }],
      { responseId: 'provider-response', lastStepInputTokens: 17, lastStepOutputTokens: 5 });
    const raw = [user, first, calls, second];
    const turn = parseTurns({ requests: [request(REQUEST, EPOCH, raw.map(m => m.id), 'complete', { inputTokens: 5000 })] })![0];
    const payload = raw.map(m => parseMessage(m, m.id, turn.id)!);
    const lines: string[] = [];
    const log = (at: number, body: string) => lines.push(`[${logTime(EPOCH + at)}] [Info] ${body}`);
    const step = (at: number, phase: string, ordinal: number, id: string, usage = '', owner = REQUEST) =>
      log(at, `[BaseAgent:craft] [${owner}]  notifyStep${phase}, step: ${ordinal}, requestId: ${owner}, messageId: ${id}${usage}`);
    log(0, `[HistoryStorage] getTranscriptPath called, initialized=true, workspaceId=/tmp/real, uid=synthetic, conversationId=${SESSION}`);
    step(10, 'Start', 1, first.id);
    log(230, `[AgentMessageReporter] Message started (messageId: ${first.id}), role: assistant`);
    log(500, '[ToolCallReporter] [native-reporter-trace]  [ToolCallReporter] onStartExecution: call-A, read_file, executionType=full');
    log(509, '[ToolCallReporter] [native-reporter-trace]  [ToolCallReporter] onStartExecution: call-B, read_file, executionType=full');
    log(727, '[ToolCallReporter] [wrong-turn]  [ToolCallReporter] onEndExecution: call-B, read_file');
    log(720, '[ToolCallReporter] [native-reporter-trace]  [ToolCallReporter] onEndExecution: call-B, read_file');
    log(730, '[ToolCallReporter] [native-reporter-trace]  [ToolCallReporter] onEndExecution: call-A, read_file');
    step(851, 'End', 1, first.id, ', usage: {"inputTokens":13,"outputTokens":4,"cacheTokens":0}, isMaxTokenLimit: false');
    step(852, 'End', 1, first.id, ', usage: {"inputTokens":760,"outputTokens":67}', 'other-request');
    step(860, 'Start', 2, second.id);
    log(1020, `[AgentMessageReporter] Message started (messageId: ${second.id}), role: assistant`);
    log(1180, `[BaseAgent:craft]  streamText onStepFinish, finishReason: stop, msgId: ${second.id}`);
    const companion = logTime(EPOCH + 1180).replaceAll('/', '-')
      + ` [info] [BaseAgent:craft] [${REQUEST}] notifyStepEnd, step: 2, requestId: ${REQUEST}, messageId: ${second.id}, usage: {"inputTokens":17,"outputTokens":5,"cacheTokens":7,"cachedWriteTokens":0}`;
    const evidence = parseEvidence([lines.join('\n'), companion], workspaceHash('/tmp/real'), SESSION, turn, payload);
    const events = buildCodeBuddyEvents(SESSION, 'scope', turn, payload, evidence, EPOCH + 3000);
    const reads = events.filter(row => row['event.name'] === 'tool.result');
    expect(reads.map(e => [e['gen_ai.tool.call.id'], e['tool.result.status'], e['gen_ai.tool.call.duration']])).toEqual([
      ['call-A', 'success', 230], ['call-B', 'failure', 211],
    ]);
    expect(reads[1]['error.type']).toBe('codebuddy.tool_failed');
    expect(events[0]['workspace.path']).toBe('/tmp/real');
    expect(events[0]['gen_ai.input.messages_delta']).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'Read both fixtures' }] }]);
    expect(events[1]['gen_ai.response.time_to_first_token']).toBe(220_000_000);
    const waves = events.filter(e => e['event.name'] === 'llm.response');
    expect(waves.map(e => [e['gen_ai.request.id'], e['gen_ai.usage.input_tokens'], e['gen_ai.usage.cache_read.input_tokens'], e['gen_ai.response.finish_reasons']])).toEqual([
      [first.id, 13, 0, ['tool_call']], [second.id, 17, 7, ['stop']],
    ]);
    expect(waves[1]['gen_ai.response.id']).toBe('provider-response');
    expect(events.at(-1)).toMatchObject({ 'event.name': 'other', 'gen_ai.turn.end': true });
    expect(JSON.stringify(events)).not.toMatch(/INJECTED_CONTEXT|HIDDEN|wrong-turn|"gen_ai\.usage\.input_tokens":760/);
    const ids = events.map(e => e['event.id']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(buildCodeBuddyEvents(SESSION, 'scope', turn, payload, evidence, EPOCH + 4000).map(e => e['event.id'])).toEqual(ids);
  });

  it('does not invent per-step usage, provider finish or an orphan tool without matching native evidence', () => {
    const a = message('first', 'assistant', 2, [{ type: 'tool-call', toolCallId: 'unpaired', toolName: 'read_file' }]);
    const b = message('last', 'assistant', 3, [{ type: 'text', text: 'partial answer' }], { lastStepOutputTokens: 2 });
    const turn = parseTurns({ requests: [request(REQUEST, EPOCH, [a.id, b.id], 'cancelled', { inputTokens: 99, outputTokens: 10 })] })![0];
    const payload = [a, b].map(m => parseMessage(m, m.id, turn.id)!);
    const evidence = parseEvidence([], workspaceHash('/tmp/other'), SESSION, turn, payload);
    const events = buildCodeBuddyEvents(SESSION, 'scope', turn, payload, evidence, EPOCH + 4000);
    expect(events.filter(e => e['event.name'].startsWith('tool.'))).toHaveLength(0);
    expect(events.filter(e => e['event.name'] === 'llm.response').map(e => [e['gen_ai.usage.input_tokens'], e['gen_ai.usage.output_tokens'], e['gen_ai.response.finish_reasons']])).toEqual([
      [undefined, undefined, ['tool_call']], [undefined, 2, undefined],
    ]);
    expect(events.at(-1)?.['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    expect(parseMessage(a, a.id, 'not-this-request')).toBeUndefined();
    expect(parseTurns({ requests: [request('invalid', EPOCH, ['../elsewhere']), request('running', EPOCH, [a.id], 'running')] })).toEqual([]);
  });

  it('records native failed model attempts when the terminal index contains only the user message', () => {
    const u = message('user', 'user', 2, [], { sourceContentBlocks: [{ type: 'text', text: 'fixture prompt' }] });
    const turn = parseTurns({ requests: [request(REQUEST, EPOCH, [u.id], 'complete', { inputTokens: 0, outputTokens: 0 })] })![0];
    const messages = [parseMessage(u, u.id, turn.id)!];
    const line = (at: number, text: string) => `[${logTime(EPOCH + at)}] [Info] ${text}`;
    const logs = [
      line(10, `[BaseAgent:craft] [${REQUEST}]  notifyStepStart, step: 1, requestId: ${REQUEST}, messageId: first-attempt`),
      line(100, `[BaseAgent:craft] [${REQUEST}]  notifyStepError, step: 1, error: NO_EXPORT_RAW_ERROR, messageId: first-attempt`),
      line(101, `[BaseAgent:craft] [${REQUEST}]  notifyStepError, step: 1, error: unpaired, messageId: no-attempt`),
      line(2100, `[BaseAgent:craft] [${REQUEST}]  notifyStepStart, step: 2, requestId: ${REQUEST}, messageId: retry`),
      line(2400, `[BaseAgent:craft] [${REQUEST}]  notifyStepError, step: 2, error: NO_EXPORT_RAW_ERROR, messageId: retry`),
      line(2405, `[AgentReporter] [fixture]  onAgentEnd: agent=craft mode=craft conversationId=${SESSION} requestId=${REQUEST} error=true`),
    ];
    const evidence = parseEvidence([logs.join('\n')], workspaceHash('/tmp/fixture'), SESSION, turn, messages, EPOCH + 2450);
    const events = buildCodeBuddyEvents(SESSION, 'scope', turn, messages, evidence, EPOCH + 5000);
    expect(events.map(e => e['event.name'])).toEqual(['llm.request', 'llm.response', 'llm.request', 'llm.response', 'other']);
    expect(events.filter(e => e['event.name'] === 'llm.response').map(e => [e['gen_ai.request.id'], e['error.type']])).toEqual([
      ['first-attempt', 'codebuddy.model_failed'], ['retry', 'codebuddy.model_failed'],
    ]);
    expect(events.at(-1)).toMatchObject({ 'gen_ai.turn.end': true, 'gen_ai.response.finish_reasons': ['error'], 'error.type': 'codebuddy.request_failed' });
    expect(JSON.stringify(events)).not.toMatch(/NO_EXPORT_RAW_ERROR|gen_ai\.usage|gen_ai\.output\.messages/);
  });

  it('marks a persisted streamed cancellation without reporting placeholder zero usage', () => {
    const a = message('partial', 'assistant', 1004, [{ type: 'reasoning', text: 'partially streamed' }], {
      isCancelled: true, lastStepInputTokens: 0, lastStepOutputTokens: 0, lastStepCachedInputTokens: 0,
    });
    const turn = parseTurns({ requests: [request(REQUEST, EPOCH, [a.id], 'complete', { inputTokens: 0, outputTokens: 0 })] })![0];
    const payload = [parseMessage(a, a.id, REQUEST)!];
    const evidence = parseEvidence([], workspaceHash('/tmp/fixture'), SESSION, turn, payload);
    evidence.terminal = { state: 'error', at: EPOCH + 1004 };
    const events = buildCodeBuddyEvents(SESSION, 'scope', turn, payload, evidence, EPOCH + 5000);
    expect(events[1]).toMatchObject({ 'gen_ai.response.finish_reasons': ['cancelled'], 'error.type': 'codebuddy.model_cancelled' });
    expect(events[2]).toMatchObject({ 'gen_ai.turn.end': true, 'gen_ai.response.finish_reasons': ['cancelled'] });
    expect(events[1]['gen_ai.usage.input_tokens']).toBeUndefined();
    expect(JSON.stringify(events[1])).toContain('partially streamed');
  });
});

class TestInput extends CodeBuddyIdeInput {
  constructor(opts: ConstructorParameters<typeof CodeBuddyIdeInput>[0]) {
    super({ allowUnattributedHistory: () => true, ...opts });
  }
  read() { return this.collect(); }
  ack() { this.onEntriesQueued(); }
  close() { return this.onStop(); }
  tick() { this.onPoll(); }
}

describe('CodeBuddy IDE collector checkpoint', () => {
  it.each([
    [ClientType.CodeBuddyIde, 'cn', 'cancelled'],
    [ClientType.CodeBuddyIdeIntl, 'intl', 'error'],
  ] as const)('%s (%s) keeps a user-only Craft %s once across restart', async (client, edition, outcome) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(EPOCH);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-cb-terminal-')));
    const paths = { data: path.join(root, 'Data'), logs: path.join(root, 'Logs'), workspaces: path.join(root, 'workspaces') };
    const account = 'fixture-account';
    const workspace = workspaceHash('/tmp/fixture-workspace');
    const session = path.join(paths.data, account, 'CodeBuddyIDE', account, 'history', workspace, SESSION);
    const hookEventDir = path.join(root, 'wakeups');
    const stateFile = path.join(root, 'state.json');
    const stateStore = new StateStore(stateFile);
    const opts = { paths, hookEventDir, client, allowUnattributedHistory: () => false };
    const input = new TestInput({ stateStore, ...opts });
    let restarted: TestInput | undefined;
    const startedAt = EPOCH + 100;
    const endedAt = EPOCH + 400;
    const seen = (store: StateStore) => Object.values((store.get(client).extra?.codeBuddyIde as { seen: Record<string, number> }).seen);
    const ended = (requestId: string) => outcome === 'cancelled'
      ? `[BaseAgent:craft] [${requestId}] notifyAgentCancel, error: stopped by user`
      : `[AgentReporter] [fixture] onAgentEnd: agent=craft mode=craft conversationId=${SESSION} requestId=${requestId} error=true`;
    try {
      const messages = path.join(session, 'messages');
      const day = path.join(paths.logs, logTime(startedAt).slice(0, 10).replaceAll('/', '-'));
      await fs.mkdir(messages, { recursive: true });
      await fs.mkdir(day, { recursive: true });
      await fs.mkdir(hookEventDir);
      expect(await input.read()).toEqual([]); // establish the collection floor
      const index = path.join(session, 'index.json');
      const log = path.join(day, `fixture__${workspace}.log`);
      await fs.writeFile(index, JSON.stringify({ requests: [request(REQUEST, startedAt, ['prompt'], outcome)] }));
      await fs.utimes(index, (EPOCH + 500) / 1000, (EPOCH + 500) / 1000);
      await fs.writeFile(path.join(messages, 'prompt.json'), JSON.stringify(message('prompt', 'user', 102, [], {
        sourceContentBlocks: [{ type: 'text', text: 'stop before the provider starts' }],
      })));
      const noticeAt = startedAt + 5;
      await fs.writeFile(path.join(hookEventDir, `${'a'.repeat(32)}.json`), JSON.stringify({
        schema: 3, edition, account, workspace, session: SESSION, request: REQUEST, at: noticeAt,
      }));
      // This fixture polls without a watcher. Make the directory change visible
      // even when mkdir and the slot write land in the same filesystem tick.
      await fs.utimes(hookEventDir, noticeAt / 1000, noticeAt / 1000);
      await fs.writeFile(log, `[${logTime(endedAt - 10)}] [Info] ${ended('unrelated-request')}\n`);
      clock.mockReturnValue(EPOCH + 40_000);
      input.tick();
      expect(await input.read()).toEqual([]);
      expect(seen(stateStore)).toEqual([]);
      // Diagnostics can be buffered past the index. Keep retrying this pointer.
      await fs.appendFile(log, `[${logTime(endedAt)}] [Info] ${ended(REQUEST)}\n`);
      clock.mockReturnValue(EPOCH + 42_000);
      const rows = await input.read();
      expect(rows).toMatchObject([
        { 'event.name': 'other', 'gen_ai.agent.type': client, 'gen_ai.turn.id': REQUEST, 'gen_ai.turn.start': true,
          time_unix_nano: String(BigInt(startedAt) * 1_000_000n),
          'gen_ai.input.messages_delta': [{ role: 'user', parts: [{ type: 'text', content: 'stop before the provider starts' }] }] },
        { 'event.name': 'other', 'gen_ai.agent.type': client, 'gen_ai.turn.id': REQUEST, 'gen_ai.turn.end': true,
          time_unix_nano: String(BigInt(endedAt) * 1_000_000n), 'gen_ai.response.finish_reasons': [outcome] },
      ]);
      expect(rows[1]['error.type']).toBe(outcome === 'error' ? 'codebuddy.request_failed' : undefined);
      expect(JSON.stringify(rows)).not.toMatch(/gen_ai\.usage\.|gen_ai\.request\.model/);
      expect(seen(stateStore)).toEqual([]);
      input.ack();
      expect(seen(stateStore)).toEqual([startedAt]);
      await stateStore.save();
      await input.close();
      const reloaded = new StateStore(stateFile);
      await reloaded.load();
      restarted = new TestInput({ stateStore: reloaded, ...opts });
      expect(await restarted.read()).toEqual([]);
      expect(seen(reloaded)).toEqual([startedAt]);
    } finally {
      await input.close();
      await restarted?.close();
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects old or foreign notes in a mixed installation before reading from the shared rollout directory', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at - 20);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-cb-editions-')));
    const paths = { data: path.join(root, 'Data'), logs: path.join(root, 'Logs'), workspaces: path.join(root, 'workspaces'), rollouts: path.join(root, 'projects') };
    const project = 'shared-project.v2';
    const folder = path.join(paths.rollouts, project);
    const stateStore = new StateStore(path.join(root, 'state.json'));
    const cnDir = path.join(root, 'cn');
    const intlDir = path.join(root, 'intl');
    let cnOnly = false;
    const cn = new TestInput({ stateStore, paths, hookEventDir: cnDir, allowUnattributedHistory: () => cnOnly });
    const intl = new TestInput({ stateStore, paths, hookEventDir: intlDir, client: ClientType.CodeBuddyIdeIntl });
    const write = (dir: string, slot: string, variant: object) => fs.writeFile(path.join(dir, `${slot.repeat(32)}.json`),
      JSON.stringify({ project, session: rootSession, request: rootReq, at: at + 10, stop: true, ...variant }));
    try {
      await fs.mkdir(cnDir);
      await fs.mkdir(intlDir);
      await fs.mkdir(folder, { recursive: true });
      await cn.read();
      await intl.read();
      clock.mockReturnValue(at + 10_000); // sidecar grace elapsed
      await fs.writeFile(path.join(folder, `${rootSession}.jsonl`), jsonl(rootRows));
      await write(cnDir, 'a', { schema: 2 });
      await write(cnDir, 'b', { schema: 3, edition: 'intl' }); // same filename/source, wrong owner
      await write(intlDir, 'a', { schema: 3, edition: 'cn' });
      await write(intlDir, 'b', { schema: 3, edition: 'intl' });
      cn.tick();
      intl.tick();
      expect(await cn.read()).toEqual([]);
      const events = await intl.read();
      expect(events).toHaveLength(7);
      expect(new Set(events.map(e => e['gen_ai.agent.type']))).toEqual(new Set([ClientType.CodeBuddyIdeIntl]));
      expect(events.filter(e => e['gen_ai.turn.end'])).toHaveLength(1);
      intl.ack();
      expect(await intl.read()).toEqual([]);
      cnOnly = true; // uninstalling the other App leaves its native history behind
      expect((stateStore.get(ClientType.CodeBuddyIde).extra?.codeBuddyIde as { sharedProfile?: boolean }).sharedProfile).toBe(true);
      await write(cnDir, 'c', { schema: 2 });
      cn.tick();
      expect(await cn.read()).toEqual([]);
      expect(Object.keys((stateStore.get(ClientType.CodeBuddyIde).extra?.codeBuddyIde as { seen: object }).seen)).toHaveLength(0);
      expect(Object.keys((stateStore.get(ClientType.CodeBuddyIdeIntl).extra?.codeBuddyIde as { seen: object }).seen)).toHaveLength(1);
    } finally {
      await cn.close();
      await intl.close();
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('recovers a modern prompt-only notice across restart, waits for a late child and skips unhooked transcripts', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at - 20);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-cb-rollout-')));
    const paths = { data: path.join(root, 'Data'), logs: path.join(root, 'Logs'), workspaces: path.join(root, 'workspaces'), rollouts: path.join(root, 'projects') };
    const projectId = 'known-project.v2';
    const project = path.join(paths.rollouts, projectId);
    const dir = path.join(project, rootSession, 'subagents');
    const noticeDir = path.join(root, 'wakeups');
    const stateFile = path.join(root, 'state.json');
    const noticeFile = path.join(noticeDir, `${'a'.repeat(32)}.json`);
    const rootFile = path.join(project, `${rootSession}.jsonl`);
    const s = new StateStore(stateFile);
    const options = { paths, hookEventDir: noticeDir, pollIntervalMs: 30_000 };
    const first = new TestInput({ ...options, stateStore: s });
    let next: TestInput | undefined;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.mkdir(noticeDir, { recursive: true });
      await first.read(); // establish the collection floor
      clock.mockReturnValue(at + 200);
      await fs.writeFile(noticeFile, JSON.stringify({ schema: 2, project: projectId, session: rootSession, request: rootReq, at: at + 2, stop: false }));
      await fs.writeFile(rootFile, jsonl(rootRows.slice(0, -1)));
      await fs.writeFile(path.join(project, 'unhooked-cli.jsonl'), jsonl(rootRows));
      expect(await first.read()).toEqual([]);
      await first.close();
      await s.save();
      await fs.writeFile(rootFile, jsonl(rootRows));
      clock.mockReturnValue(at + 1200);
      const s2 = new StateStore(stateFile);
      await s2.load();
      next = new TestInput({ ...options, stateStore: s2 });
      expect(await next.read()).toEqual([]); // root ended; attached child still flushing
      await fs.writeFile(path.join(dir, `${childFile}.jsonl`), jsonl(childRows));
      clock.mockReturnValue(at + 2500);
      const events = await next.read();
      const ends = events.filter(e => e['gen_ai.turn.end']).map(e => e['gen_ai.turn.id']);
      expect(ends).toEqual([childReq, rootReq]);
      expect(new Set(events.map(e => e.trace_id)).size).toBe(1);
      next.ack();
      expect(await next.read()).toEqual([]);
      await next.close();
      next = new TestInput({ ...options, stateStore: s2 });
      expect(await next.read()).toEqual([]); // even reopening durable notice cannot duplicate
    } finally {
      await first.close();
      await next?.close();
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([ClientType.CodeBuddyIde, ClientType.CodeBuddyIdeIntl] as const)(
    '%s waits for its exact request and does not replay it after restart', async (client) => {
    const intl = client === ClientType.CodeBuddyIdeIntl;
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-cb-wakeup-')));
    const paths = { data: path.join(root, 'Data'), logs: path.join(root, 'Logs'), workspaces: path.join(root, 'workspaces') };
    const account = 'fixture-account';
    const workspace = workspaceHash('/tmp/fixture-workspace');
    const session = path.join(paths.data, account, 'CodeBuddyIDE', account, 'history', workspace, SESSION);
    const index = path.join(session, 'index.json');
    const hookEventDir = path.join(root, 'wakeups');
    const stateFile = path.join(root, 'state.json');
    const stateStore = new StateStore(stateFile);
    const opts = { paths, hookEventDir, pollIntervalMs: 30_000, client };
    const input = new TestInput({ stateStore, ...opts });
    const observed: AgentActivityEntry[] = [];
    const cycles = vi.fn();
    input.on('entries', (batch: AgentActivityEntry[]) => observed.push(...batch));
    input.on('input-runtime-delta', cycles);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(EPOCH);
    let restarted: TestInput | undefined;
    const target = request('hooked', EPOCH + 100, ['hooked-answer']);
    const unseen = request('silent', EPOCH + 200, ['silent-answer'], 'cancelled');
    const writeIndex = async (state: string) => {
      await fs.writeFile(index, JSON.stringify({ requests: [unseen, { ...target, state }] }));
      await fs.utimes(index, (EPOCH + 500) / 1000, (EPOCH + 500) / 1000);
    };
    const wake = async (slot: string) => {
      const tmp = path.join(hookEventDir, '.test-tmp');
      const route = intl ? { schema: 3, edition: 'intl' } : { schema: 1 };
      await fs.writeFile(tmp, JSON.stringify({ ...route, account, workspace, session: SESSION, request: target.id, at: Date.now() }));
      await fs.rename(tmp, path.join(hookEventDir, slot));
    };
    try {
      const messages = path.join(session, 'messages');
      await fs.mkdir(messages, { recursive: true });
      await input.start();
      clock.mockReturnValue(EPOCH + 3000);
      await writeIndex('running');
      const before = cycles.mock.calls.length;
      const slot = intl ? `${'a'.repeat(32)}.json` : 'ab.json';
      await wake(slot);
      await vi.waitFor(() => expect(cycles.mock.calls.length).toBeGreaterThan(before));
      expect(observed).toEqual([]);

      const day = path.join(paths.logs, logTime(EPOCH).slice(0, 10).replaceAll('/', '-'));
      await fs.mkdir(day, { recursive: true });
      await fs.writeFile(path.join(day, `fixture__${workspace}.log`), [
        `[${logTime(EPOCH + 110)}] [Info] [BaseAgent:craft] [${target.id}] notifyStepStart, step: 1, requestId: ${target.id}, messageId: hooked-answer`,
        `[${logTime(EPOCH + 340)}] [Info] [BaseAgent:craft] [${target.id}] notifyStepEnd, step: 1, requestId: ${target.id}, messageId: hooked-answer, usage: {"inputTokens":17,"outputTokens":5}`,
        `[${logTime(EPOCH + 350)}] [Info] [AgentReporter] [fixture] onAgentEnd: agent=craft mode=craft conversationId=${SESSION} requestId=${target.id} error=false`,
      ].join('\n') + '\n');
      await fs.writeFile(path.join(messages, 'hooked-answer.json'), JSON.stringify(message('hooked-answer', 'assistant', 230, [{ type: 'text', text: 'hooked reply' }], {}, target.id)));
      await fs.writeFile(path.join(messages, 'silent-answer.json'), JSON.stringify(message('silent-answer', 'assistant', 270, [{ type: 'text', text: 'partial' }], { isCancelled: true }, unseen.id)));
      await writeIndex('complete');
      clock.mockReturnValue(EPOCH + 5000);
      // No second notice. The first Stop hit a running snapshot and must retry
      // before the scheduled history sweep, without collecting the other turn.
      await vi.waitFor(() => expect(observed.some(row => row['gen_ai.turn.end'])).toBe(true), { timeout: 3000 });
      expect([...new Set(observed.map(e => e['gen_ai.turn.id']))]).toEqual([target.id]);
      expect(observed.find(e => e['event.name'] === 'llm.response')?.['gen_ai.usage.output_tokens']).toBe(5);
      expect(observed.every(e => e['gen_ai.agent.type'] === client)).toBe(true);

      const since = cycles.mock.calls.length;
      await wake(slot);
      clock.mockReturnValue(EPOCH + 40_000);
      input.tick();
      const expected = intl ? [target.id] : [target.id, unseen.id];
      await vi.waitFor(() => expect(cycles.mock.calls.length).toBeGreaterThan(since));
      await vi.waitFor(() => expect(observed.filter(row => row['gen_ai.turn.end']).map(e => e['gen_ai.turn.id'])).toEqual(expected));
      if (!intl) expect(observed.find(e => e['gen_ai.turn.end'] && e['gen_ai.turn.id'] === unseen.id)?.['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
      await input.stop();
      const saved = new StateStore(stateFile);
      await saved.load();
      restarted = new TestInput({ stateStore: saved, ...opts });
      restarted.on('entries', (batch: AgentActivityEntry[]) => observed.push(...batch));
      await restarted.start();
      expect(observed.filter(row => row['gen_ai.turn.end']).map(e => e['gen_ai.turn.id'])).toEqual(expected);
    } finally {
      await input.stop();
      await restarted?.stop();
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not import old history; retries partial files and collects new turns once across restart', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(EPOCH);
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-cb-')));
    const workspace = path.join(root, 'workspace');
    const paths = { data: path.join(root, 'Data'), logs: path.join(root, 'Logs'), workspaces: path.join(root, 'workspaceStorage') };
    const session = path.join(paths.data, 'fixture-account', 'CodeBuddyIDE', 'fixture-account', 'history', workspaceHash(workspace), SESSION);
    const index = path.join(session, 'index.json');
    const stateFile = path.join(root, 'state.json');
    const store = new StateStore(stateFile);
    const input = new TestInput({ stateStore: store, paths });
    let restarted: TestInput | undefined;
    const writeIndex = async (requests: unknown[], updatedAt: number) => {
      await fs.writeFile(index, JSON.stringify({ requests }));
      await fs.utimes(index, updatedAt / 1000, updatedAt / 1000);
    };
    const drain = async (collector: TestInput) => {
      for (let i = 0; i < 5; i++) {
        const entries = await collector.read();
        if (entries.length) return entries;
      }
      return [];
    };
    try {
      await fs.mkdir(path.join(session, 'messages'), { recursive: true });
      const wsMeta = path.join(paths.workspaces, 'ide-workspace');
      await fs.mkdir(wsMeta, { recursive: true });
      await fs.writeFile(path.join(wsMeta, 'workspace.json'), JSON.stringify({ folder: `file://${workspace}` }));
      const past = request('past', EPOCH - 5000, ['not-even-read']);
      await writeIndex([past], EPOCH - 2000);
      expect(await drain(input)).toEqual([]);
      await store.save();
      clock.mockReturnValue(EPOCH + 10000);
      const t1 = request('first-live', EPOCH + 10, ['prompt', 'reply']);
      const t2 = request('late', EPOCH + 2000, ['late-reply']);
      await writeIndex([past, t1, t2], EPOCH + 5000);
      await fs.writeFile(path.join(session, 'messages', 'prompt.json'), JSON.stringify(message('prompt', 'user', 12, [], {
        sourceContentBlocks: [{ type: 'text', text: 'test prompt' }],
      }, t1.id)));
      await fs.writeFile(path.join(session, 'messages', 'reply.json'), '{');
      expect(await drain(input)).toEqual([]);
      expect(Object.keys((store.get('codebuddy-ide').extra?.codeBuddyIde as { seen: object }).seen)).toHaveLength(0);
      await fs.writeFile(path.join(session, 'messages', 'reply.json'), JSON.stringify(message('reply', 'assistant', 100, [{ type: 'text', text: 'test reply' }], {}, t1.id)));
      // The index is stable but diagnostics can still be buffered. A turn
      // without diagnostics must not be permanently delivered during the grace.
      expect(await drain(input)).toEqual([]);
      clock.mockReturnValue(EPOCH + 50000);
      expect((await drain(input)).map(e => e['gen_ai.turn.id'])).toEqual([t1.id, t1.id, t1.id]);
      input.ack();
      await store.save();
      await input.close();
      await fs.writeFile(path.join(session, 'messages', 'late-reply.json'), JSON.stringify(message('late-reply', 'assistant', 2200, [{ type: 'text', text: 'new request' }], {}, t2.id)));
      const reloadedStore = new StateStore(stateFile);
      await reloadedStore.load();
      restarted = new TestInput({ stateStore: reloadedStore, paths });
      expect((await drain(restarted)).map(e => e['gen_ai.turn.id'])).toEqual([t2.id, t2.id, t2.id]);
      restarted.ack();
      expect(await drain(restarted)).toEqual([]);

      restarted.setWorkspacePolicy(new WorkspacePolicy([workspace]));
      const t3 = request('excluded', EPOCH + 3000, ['excluded-reply']);
      await writeIndex([past, t1, t2, t3], EPOCH + 6000);
      expect(await drain(restarted)).toEqual([]);
      expect(Object.keys((reloadedStore.get('codebuddy-ide').extra?.codeBuddyIde as { seen: object }).seen)).toHaveLength(3);
    } finally {
      await input.close();
      await restarted?.close();
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
