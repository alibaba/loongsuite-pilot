// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspacePolicy } from '../../../assets/hooks/shared/workspace-policy.mjs';
import { QoderTranscriptCollector, QODER_SCAN_BYTES } from '../../../assets/hooks/qoder/transcript-collector.mjs';
import { publishQoderWakeup, qoderWakeupRoot } from '../../../assets/hooks/qoder/hook-wakeup.mjs';
import { QoderCnTraceInput } from '../../../src/inputs/qoder-cn-trace/qoder-cn-trace-input.ts';
import { QoderTraceInput } from '../../../src/inputs/qoder-trace/qoder-trace-input.ts';
import { MockStateStore } from '../../helpers/mock-state-store.ts';
import { isAgentGatedEnabled } from '../../../src/deployment/deploy-command.ts';

let dataDir, first, second, foreign, collector, state;
const repository = '*/pay.git';
const agentId = 'qoder';
const at = ms => new Date(Date.UTC(2026, 11, 8) + ms).toISOString();

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  execFileSync('git', ['-C', cwd, ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }, stdio: 'ignore',
  });
}

function checkout(name, remote) {
  const cwd = path.join(dataDir, name);
  git(dataDir, 'init', '-q', '--template=', cwd);
  git(cwd, 'remote', 'add', 'origin', remote);
  return cwd;
}

function linkedWorktree(base, name = 'linked') {
  git(base, '-c', 'user.name=Pilot', '-c', 'user.email=pilot@example.test', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'fixture');
  const cwd = path.join(dataDir, name);
  git(base, 'worktree', 'add', '-q', '--detach', cwd);
  return cwd;
}

function fixture(sessionId, id, cwd, { product = 'cli', roots = [cwd], assistantCwd = cwd } = {}) {
  return [
    { type: 'workspace-directories', sessionId, directories: roots },
    { type: 'user', sessionId, cwd, requestSetId: id, uuid: id + '-user', timestamp: at(1), entrypoint: 'cli',
      businessIdentity: { product }, message: { role: 'user', content: 'content-' + id } },
    { type: 'assistant', sessionId, cwd: assistantCwd, timestamp: at(100),
      message: { role: 'assistant', id: id + '-response', model: 'fixture', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'fixture response' }] } },
    { type: 'last-prompt', sessionId, lastPrompt: 'not a source of repository identity' },
  ];
}

function append(file, rows) {
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function worktreeState(sessionId, original, cwd, patch = {}) {
  return { type: 'worktree-state', sessionId, worktreeSession: {
    sessionId, originalCwd: original, worktreePath: cwd, worktreeCwd: cwd, lifecycle: 'owner', hookBased: false, ...patch,
  } };
}

function worktreeCollector(excluded = [], rules = [repository]) {
  const workspace = new WorkspacePolicy(excluded, undefined, rules);
  return new QoderTranscriptCollector({
    dataDir, agentId, workspacePolicy: () => workspace, resolveTraceContext: vi.fn(),
  });
}

function observe(file, sessionId, requestId, cwd, roots, flags = {}) {
  return publishQoderWakeup({
    session_id: sessionId, transcript_path: file, hook_event_name: 'Stop',
    parent_request_set_id: requestId, cwd, workspace_dirs: roots, ...flags,
  }, { agentId, dataDir, repositoryScoped: true });
}
async function collect() {
  await collector.acknowledge(state);
  const out = await collector.collect(state);
  state = out.state;
  return out.records;
}
const prompts = records => records.flatMap(r => r['gen_ai.input.messages_delta']
  ?.flatMap(m => m.parts?.map(part => part.content) ?? []) ?? []);

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-qoder-repository-'));
  collector = worktreeCollector();
  state = {};
  first = checkout('alice/payment', 'git@scm.example.test:eng/pay.git');
  second = checkout('bob/renamed', 'https://scm.example.test/eng/pay.git');
  foreign = checkout('other', 'https://other.example.test/eng/pay.git');
});
afterEach(() => {
  collector.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('Qoder native repository scope', () => {
  it('keeps concurrent editions separate even with the same session and request IDs', async () => {
    const stateStore = new MockStateStore();
    const session = 'same-session';
    const cnRoot = checkout('cn', 'https://scm.example.test/eng/cn.git');
    const editions = [
      { id: 'qoder', type: 'qoder-cli', Input: QoderTraceInput, cwd: first, repo: 'eng/pay' },
      { id: 'qoder-cn', type: 'qoder-cn', Input: QoderCnTraceInput, cwd: cnRoot, repo: 'eng/cn' },
    ].map(({ id, type, Input, cwd, repo }) => {
      const input = new Input({ dataDir, stateStore, logDir: path.join(dataDir, 'logs', id, 'history') });
      input.setWorkspacePolicy(new WorkspacePolicy([], undefined, ['scm.example.test/eng/*']));
      const segments = vi.spyOn(input, 'readCliSegments').mockResolvedValue([]);
      const sqlite = vi.spyOn(input, 'readIdeSqliteTokens').mockResolvedValue({ rows: [] });
      const file = path.join(dataDir, id + '.jsonl');
      const rows = fixture(session, 'shared', cwd);
      rows[1].message.content = 'only-' + id;
      rows[2].message.usage = { request_id: 'reused', input_tokens: 20, output_tokens: 4 };
      append(file, rows);
      expect(publishQoderWakeup({ session_id: session, transcript_path: file, cwd, workspace_dirs: [cwd],
        hook_event_name: 'Stop', parent_request_set_id: 'shared' }, { agentId: id, dataDir, repositoryScoped: true })).toBe(true);
      return { id, type, repo, input, segments, sqlite };
    });
    try {
      const batches = await Promise.all(editions.map(({ input }) => input.collect()));
      for (const [index, { id, type, repo, input, segments, sqlite }] of editions.entries()) {
        const records = batches[index];
        expect(prompts(records.filter(r => r['event.name'] === 'llm.request'))).toEqual(['only-' + id]);
        expect(records.every(r => r['gen_ai.agent.type'] === type && r['git.repo'] === repo)).toBe(true);
        expect(records.find(r => r['event.name'] === 'llm.response')['gen_ai.usage.input_tokens']).toBe(20);
        expect(input.id).toBe(id + '-trace');
        expect(stateStore.get(input.id).extra.qoderTranscripts).toBeDefined();
        expect(segments).not.toHaveBeenCalled();
        expect(sqlite).not.toHaveBeenCalled();
      }
      expect(batches[0][0].trace_id).not.toBe(batches[1][0].trace_id);
      await stateStore.save();
      expect(await Promise.all(editions.map(({ input }) => input.collect()))).toEqual([[], []]);
    } finally {
      await Promise.all(editions.map(({ input }) => input.stop()));
    }
  });

  it('enforces scope in the CN input before legacy history, intercept content or transcript enrichment', async () => {
    const privacy = { includeRepositories: ['scm.example.test/eng/*'], excludeWorkspaces: [second] };
    expect(isAgentGatedEnabled({ privacy }, 'qoder-cn')).toBe(true);
    expect(isAgentGatedEnabled({ privacy, agents: { 'qoder-cn': { enabled: false } } }, 'qoder-cn')).toBe(false);
    const stateStore = new MockStateStore();
    const input = new QoderCnTraceInput({ dataDir, stateStore, logDir: path.join(dataDir, 'logs/qoder-cn/history') });
    input.setWorkspacePolicy(new WorkspacePolicy([second], undefined, privacy.includeRepositories));
    const legacy = vi.spyOn(input, 'readHookJsonl');
    const intercept = vi.spyOn(input, 'readCliIntercept');
    const segments = vi.spyOn(input, 'readCliSegments').mockResolvedValue([]);
    const sqlite = vi.spyOn(input, 'readIdeSqliteTokens').mockResolvedValue({ rows: [], requestModels: new Map() });
    const linked = linkedWorktree(first);
    const empty = path.join(dataDir, 'empty');
    fs.mkdirSync(empty);
    for (const [id, cwd] of Object.entries({ allowed: first, linked, excluded: second, wrong: foreign, empty,
      mismatch: first, multi: first, unscoped: first, missing: first })) {
      const file = path.join(dataDir, id + '.jsonl');
      const rows = fixture(id, id, cwd, { roots: [id === 'linked' ? first : cwd] });
      // Leave usage incomplete so an admitted session must read the fallback.
      rows[2].message.usage = { request_id: id + '-req' };
      if (id === 'linked') rows.splice(1, 0, worktreeState(id, first, cwd));
      append(file, rows);
      expect(publishQoderWakeup({
        session_id: id, transcript_path: file, hook_event_name: 'Stop', cwd,
        parent_request_set_id: id === 'mismatch' ? 'different' : id,
        workspace_dirs: id === 'missing' ? undefined : id === 'multi' ? [cwd, foreign] : [cwd],
      }, { agentId: 'qoder-cn', dataDir, repositoryScoped: id !== 'unscoped' })).toBe(true);
    }
    try {
      const records = await input.collect();
      expect([...new Set(records.map(record => record['gen_ai.session.id']))].sort()).toEqual(['allowed', 'linked']);
      expect(records.every(record => record['gen_ai.agent.type'] === 'qoder-cn' &&
        record['git.domain'] === 'scm.example.test' && record['git.repo'] === 'eng/pay')).toBe(true);
      expect(prompts(records.filter(r => r['event.name'] === 'llm.request')).sort()).toEqual(['content-allowed', 'content-linked']);
      expect(legacy).not.toHaveBeenCalled();
      expect(intercept).not.toHaveBeenCalled();
      expect(segments.mock.calls.map(([session]) => session).sort()).toEqual(['allowed', 'linked']);
      expect(sqlite).not.toHaveBeenCalled();
      await stateStore.save();
      expect(await input.collect()).toEqual([]);
      expect(JSON.stringify(stateStore.get(input.id))).not.toContain('content-');
    } finally {
      await input.stop();
    }
  });

  it('keeps group scope, exclusions and non-Git denial ahead of native content emission', async () => {
    collector.stop();
    collector = worktreeCollector([second], ['scm.example.test/eng/*']);
    const nested = checkout('nested', 'git@scm.example.test:eng/core/pay.git');
    const sibling = checkout('sibling', 'git@scm.example.test:eng-copy/pay.git');
    const loose = path.join(dataDir, 'pay');
    fs.mkdirSync(loose);
    for (const [id, cwd] of Object.entries({ first, nested, sibling, second, foreign, loose })) {
      const file = path.join(dataDir, id + '.jsonl');
      append(file, fixture(id, id, cwd));
      expect(observe(file, id, id, cwd, [cwd])).toBe(true);
    }
    const records = await collect();
    const requests = records.filter(row => row['event.name'] === 'llm.request');
    expect(prompts(requests).sort()).toEqual(['content-first', 'content-nested']);
    expect([...new Set(records.map(row => row['gen_ai.session.id']))].sort()).toEqual(['first', 'nested']);
    expect([...new Set(records.map(row => row['git.repo']))].sort()).toEqual(['eng/core/pay', 'eng/pay']);
    expect(await collect()).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('content-');
  });

  it('joins the owning Stop and normalizes SSH and HTTPS across path/product variants', async () => {
    for (const [side, cwd, product] of [['first', first, 'cli'], ['second', second, 'app']]) {
      const file = path.join(dataDir, side + '.jsonl');
      const id = side + '-turn';
      append(file, fixture(side, id, cwd, { product }));
      expect(observe(file, side, id, cwd, [cwd], { parent_business_info: { product } })).toBe(true);
    }
    const events = await collect();
    expect(prompts(events)).toEqual(expect.arrayContaining(['content-first-turn', 'content-second-turn']));
    expect(events.every(e => e['git.domain'] === 'scm.example.test' && e['git.repo'] === 'eng/pay')).toBe(true);
    expect(events.find(e => e['gen_ai.session.id'] === 'first')['gen_ai.agent.type']).toBe('qoder-cli');
    expect(events.find(e => e['gen_ai.session.id'] === 'second')['gen_ai.agent.type']).toBe('qoder-app');
  });

  it('admits same-name origins separately without merging their Git metadata', async () => {
    for (const [id, cwd] of [['local', first], ['mirror', foreign]]) {
      const file = path.join(dataDir, id + '.jsonl');
      append(file, fixture(id, id, cwd));
      expect(observe(file, id, id, cwd, [cwd])).toBe(true);
    }
    const events = await collect();
    expect(prompts(events)).toEqual(expect.arrayContaining(['content-local', 'content-mirror']));
    expect(events.find(e => e['gen_ai.session.id'] === 'local')['git.domain']).toBe('scm.example.test');
    expect(events.find(e => e['gen_ai.session.id'] === 'mirror')['git.domain']).toBe('other.example.test');
  });

  it('fails closed for missing metadata, mismatched ownership, and a second root on either witness', async () => {
    for (const [id, fixtureCwd, nativeRoots, hookCwd, hookRoots, observedRequest, assistantCwd] of [
      ['missing-cwd', undefined, [first], first, [first], 'missing-cwd', first],
      ['missing-roots', first, [first], first, undefined, 'missing-roots', first],
      ['unknown-request', first, [first], first, [first], 'stale-request', first],
      ['second-hook-root', first, [first], first, [first, foreign], 'second-hook-root', first],
      ['second-native-root', first, [first, foreign], first, [first], 'second-native-root', first],
      ['other-assistant-cwd', first, [first], first, [first], 'other-assistant-cwd', foreign],
    ]) {
      const file = path.join(dataDir, id + '.jsonl');
      append(file, fixture('session-' + id, id, fixtureCwd, { roots: nativeRoots, assistantCwd }));
      expect(observe(file, 'session-' + id, observedRequest, hookCwd, hookRoots)).toBe(true);
    }
    expect(await collect()).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('content-');
  });

  it('does not borrow the previous Stop for a new turn and can collect it after its own Stop', async () => {
    const file = path.join(dataDir, 'resume.jsonl');
    append(file, fixture('resume', 'one', first));
    expect(observe(file, 'resume', 'one', first, [first])).toBe(true);
    expect(prompts(await collect())).toContain('content-one');
    append(file, fixture('resume', 'two', second));
    expect(await collect()).toEqual([]);
    expect(observe(file, 'resume', 'two', second, [second])).toBe(true);
    expect(prompts(await collect())).toContain('content-two');
    expect(await collect()).toEqual([]);
  });

  it('admits an ordinary checkout with an agreeing, content-free Stop tail', async () => {
    const file = path.join(dataDir, 'ordinary-tail.jsonl');
    append(file, fixture('ordinary-tail', 'one', first));
    append(file, [
      { type: 'workspace-directories', sessionId: 'ordinary-tail', directories: [first] },
      { type: 'runtime-config', sessionId: 'ordinary-tail', cwd: first },
      { type: 'progress', sessionId: 'ordinary-tail', data: { hookEvent: 'Stop' } },
    ]);
    expect(observe(file, 'ordinary-tail', 'one', first, [first])).toBe(true);
    expect(prompts(await collect())).toContain('content-one');
    expect(await collect()).toEqual([]);
  });

  it('borrows the trailing control peek after the scan budget is spent, only in repository mode', async () => {
    // failureWitness and terminalWitness can only weigh a notice whose watermark sits past the
    // closure row by peeking the control tail. Repository mode deliberately exempts that peek
    // from the per-cycle scan budget (it is already capped at MAX_TRAILING_CONTROL_BYTES), so the
    // terminal fact survives a spent budget; outside repository scope the same peek is refused.
    const file = path.join(dataDir, 'trailing-budget.jsonl');
    const rows = [...fixture('trailing-budget', 'one', first).slice(0, 3),
      { type: 'last-prompt', sessionId: 'trailing-budget' },
      { type: 'runtime-config', sessionId: 'trailing-budget', cwd: first }];
    append(file, rows);
    const sealEnd = rows.slice(0, 4)
      .reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row) + '\n', 'utf8'), 0);
    const observedSize = fs.statSync(file).size;
    const source = { transcriptPath: file, sessionId: 'trailing-budget' };
    const unscoped = new QoderTranscriptCollector({ dataDir, agentId: 'qoder-cn' });
    try {
      // Each cycle re-arms the budget, so spend it the way a drained cycle leaves it.
      await collector.collect({});
      await unscoped.collect({});
      collector.remainingBytes = 0;
      unscoped.remainingBytes = 0;
      expect(await collector.trailingRows(source, sealEnd, observedSize)).toEqual([rows[4]]);
      expect(await unscoped.trailingRows(source, sealEnd, observedSize)).toBeNull();
    } finally {
      unscoped.stop();
    }
  });

  it.each(['next-cycle', 'restart', 'conflicting-tail'].flatMap(mode =>
    ['response-at-limit', 'terminal-at-chunk-start'].map(layout => [mode, layout])))
  ('checks a bounded Stop tail when the default scan budget is spent: %s / %s', async (mode, layout) => {
    const file = path.join(dataDir, 'budget.jsonl');
    const rows = fixture('budget', 'one', first);
    rows.push({ type: 'runtime-config', sessionId: 'budget', cwd: first });
    if (mode === 'conflicting-tail') rows.push({ type: 'workspace-directories', sessionId: 'budget', directories: [first, foreign] });
    const serialize = () => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    if (layout === 'terminal-at-chunk-start') {
      const prefix = rows.slice(0, 3).map(row => JSON.stringify(row)).join('\n') + '\n';
      rows[2].message.content[0].text += 'x'.repeat(QODER_SCAN_BYTES - 64 * 1024 - Buffer.byteLength(prefix));
      rows[4].padding = '';
      rows[4].padding = 'x'.repeat(QODER_SCAN_BYTES - Buffer.byteLength(serialize()));
    } else rows[2].message.content[0].text += 'x'.repeat(QODER_SCAN_BYTES - Buffer.byteLength(serialize()));
    fs.writeFileSync(file, serialize());
    expect(fs.statSync(file).size).toBe(QODER_SCAN_BYTES);
    expect(observe(file, 'budget', 'one', first, [first])).toBe(true);
    const initial = await collector.collect(state);
    state = initial.state;
    expect(initial.metrics.bytesRead).toBeLessThanOrEqual(QODER_SCAN_BYTES + 64 * 1024 + 256);
    if (layout === 'response-at-limit') {
      expect(Object.values(state)[0].activeStart).not.toBeNull();
      expect(Object.values(state)[0].committedOffset).toBeLessThan(Object.values(state)[0].activeStart);
    }
    expect(JSON.stringify(state)).not.toContain('content-one');
    if (mode === 'restart') {
      collector.stop(); collector = worktreeCollector();
      state = JSON.parse(JSON.stringify(state));
    }
    const records = [...initial.records];
    for (let cycle = 0; cycle < 4; cycle++) records.push(...await collect());
    if (mode === 'conflicting-tail') expect(records).toEqual([]);
    else {
      expect(prompts(records)).toContain('content-one');
      expect(records.filter(record => record['event.name'] === 'llm.response')).toHaveLength(1);
      expect(new Set(records.map(record => record['event.id'])).size).toBe(records.length);
    }
    expect(Object.values(state)[0].activeStart).toBeNull();
    expect(await collect()).toEqual([]);
  });

  it('shares the default scan budget across sources without dropping an admitted turn', async () => {
    for (const id of ['budget-a', 'budget-b', 'budget-c']) {
      const rows = fixture(id, id, first);
      rows.push({ type: 'runtime-config', sessionId: id, cwd: first });
      const serialize = () => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
      rows[2].message.content[0].text += 'x'.repeat(QODER_SCAN_BYTES / 2 - Buffer.byteLength(serialize()));
      const file = path.join(dataDir, id + '.jsonl');
      fs.writeFileSync(file, serialize());
      expect(observe(file, id, id, first, [first])).toBe(true);
    }
    const records = [];
    for (let cycle = 0; cycle < 5; cycle++) {
      await collector.acknowledge(state);
      const batch = await collector.collect(state); state = batch.state;
      expect(batch.metrics.bytesRead).toBeLessThanOrEqual(QODER_SCAN_BYTES + 64 * 1024 + 3 * 256);
      records.push(...batch.records);
    }
    expect(prompts(records)).toEqual(expect.arrayContaining(['content-budget-a', 'content-budget-b', 'content-budget-c']));
    expect(records.filter(record => record['event.name'] === 'llm.response')).toHaveLength(3);
    expect(new Set(records.map(record => record['event.id'])).size).toBe(records.length);
    expect(await collect()).toEqual([]);
  });

  it.each([
    ['second-root', id => ({ type: 'workspace-directories', sessionId: id, directories: [first, second] })],
    ['excluded-root', id => ({ type: 'workspace-directories', sessionId: id, directories: [first, foreign] })],
    ['changed-cwd', id => ({ type: 'runtime-config', sessionId: id, cwd: second })],
    ['changed-session', () => ({ type: 'runtime-config', sessionId: 'different-session', cwd: first })],
    ['sidechain', id => ({ type: 'runtime-config', sessionId: id, cwd: first, isSidechain: true })],
    ['new-user', id => fixture(id, 'later', first)[1]],
    ['new-assistant', id => fixture(id, 'later', first)[2]],
    ['unknown-control', id => ({ type: 'unexpected-control', sessionId: id })],
  ])('rejects an ordinary checkout with %s evidence before its owning Stop', async (id, tail) => {
    collector.stop();
    collector = worktreeCollector([foreign]);
    const file = path.join(dataDir, id + '.jsonl');
    append(file, fixture(id, id, first));
    append(file, [tail(id)]);
    expect(observe(file, id, id, first, [first])).toBe(true);
    expect(await collect()).toEqual([]);
    expect(await collect()).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('content-');
  });

  it.each(['partial', 'oversized'])('rejects an unprovable %s ordinary checkout Stop tail', async kind => {
    const file = path.join(dataDir, kind + '.jsonl');
    append(file, fixture(kind, kind, first));
    fs.appendFileSync(file, kind === 'partial' ? '{"type":"runtime-config"'
      : JSON.stringify({ type: 'runtime-config', sessionId: kind, padding: 'x'.repeat(64 * 1024) }) + '\n');
    expect(observe(file, kind, kind, first, [first])).toBe(true);
    expect(await collect()).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('content-');
  });

  it('uses the native linked-worktree binding across checkpoint restore without re-exporting old content', async () => {
    const cwd = linkedWorktree(first);
    const file = path.join(dataDir, 'native-worktree.jsonl');
    const session = 'native-worktree';
    const rows = fixture(session, 'one', cwd, { roots: [first] });
    rows.splice(1, 0, worktreeState(session, first, cwd));
    // Qoder's Stop normally observes a short control tail after last-prompt.
    rows.push({ type: 'workspace-directories', sessionId: session, directories: [first] });
    append(file, rows);
    expect(observe(file, session, 'one', cwd, [cwd])).toBe(true);
    const firstBatch = await collect();
    expect(prompts(firstBatch)).toContain('content-one');
    expect(firstBatch.every(r => r['agent.qoder.workspace_roots']?.length === 1
      && r['agent.qoder.workspace_roots'][0] === cwd && r['git.repo'] === 'eng/pay')).toBe(true);
    expect(JSON.stringify(state)).not.toContain('content-one');
    collector.stop();
    collector = worktreeCollector();
    append(file, fixture(session, 'two', cwd, { roots: [first] }));
    expect(await collect()).toEqual([]);
    expect(observe(file, session, 'two', cwd, [cwd])).toBe(true);
    const secondBatch = await collect();
    expect([...new Set(prompts(secondBatch))]).toEqual(['content-two']);
    expect(secondBatch.filter(r => r['gen_ai.turn.start'])).toHaveLength(1);
    expect(new Set(secondBatch.map(r => r['event.id'])).size).toBe(secondBatch.length);
    expect(await collect()).toEqual([]);
  });

  it('does not treat an independent checkout, invalid link, or a real second root as a launch alias', async () => {
    const linked = linkedWorktree(first);
    const copied = path.join(dataDir, 'copied-marker');
    fs.mkdirSync(copied);
    fs.copyFileSync(path.join(linked, '.git'), path.join(copied, '.git'));
    for (const [id, cwd, original, hookRoots, nativeRoots, alter] of [
      ['same-origin-not-linked', second, first, [second], [first]],
      ['invalid-admin-backlink', copied, first, [copied], [first]],
      ['wrong-primary-root', linked, second, [linked], [second]],
      ['two-hook-roots', linked, first, [linked, first], [first]],
      ['two-native-roots', linked, first, [linked], [first, linked]],
      ['no-binding', linked, first, [linked], [first], row => { row.worktreeSession = null; }],
      ['wrong-session', linked, first, [linked], [first], row => { row.worktreeSession.sessionId = 'old'; }],
      ['custom-hook', linked, first, [linked], [first], row => { row.worktreeSession.hookBased = true; }],
    ]) {
      const file = path.join(dataDir, id + '.jsonl');
      const binding = worktreeState(id, original, cwd);
      alter?.(binding);
      const rows = fixture(id, id, cwd, { roots: nativeRoots });
      rows.splice(1, 0, binding);
      append(file, rows);
      expect(observe(file, id, id, cwd, hookRoots)).toBe(true);
    }
    expect(await collect()).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('content-');
  });

  it('rejects a changed binding, execution in the launch root, or a conflicting Stop tail', async () => {
    const cwd = linkedWorktree(first);
    for (const [id, change] of [
      ['state-cleared', (rows, id) => rows.splice(3, 0, { type: 'worktree-state', sessionId: id, worktreeSession: null })],
      ['state-cleared-in-tail', (rows, id) => rows.push({ type: 'worktree-state', sessionId: id, worktreeSession: null })],
      ['launched-from-root-in-turn', rows => { rows[3].cwd = first; }],
      ['second-root-in-tail', (rows, id) => rows.push({ type: 'workspace-directories', sessionId: id, directories: [first, second] })],
    ]) {
      const file = path.join(dataDir, id + '.jsonl');
      const rows = fixture(id, id, cwd, { roots: [first] });
      rows.splice(1, 0, worktreeState(id, first, cwd));
      change(rows, id);
      append(file, rows);
      expect(observe(file, id, id, cwd, [cwd])).toBe(true);
    }
    expect(await collect()).toEqual([]);
  });

  it('still applies the workspace denylist to the launch directory of an otherwise allowed worktree', async () => {
    const cwd = linkedWorktree(first); // sibling: the path denylist cannot match via ancestry
    collector.stop();
    collector = worktreeCollector([first]);
    const id = 'locally-excluded';
    const file = path.join(dataDir, id + '.jsonl');
    const rows = fixture(id, id, cwd, { roots: [first] });
    rows.splice(1, 0, worktreeState(id, first, cwd));
    append(file, rows);
    expect(observe(file, id, id, cwd, [cwd])).toBe(true);
    expect(await collect()).toEqual([]);
  });

  it.each(['qoder', 'qoder-cn'])('keeps request text and custom attributes out of scoped %s notices', async agentId => {
    const config = path.join(dataDir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ privacy: { includeRepositories: [repository] } }));
    const transcript = path.join(dataDir, 'notice.jsonl');
    append(transcript, fixture('notice', 'request', first));
    const processor = fileURLToPath(new URL('../../../assets/hooks/qoder-hook-processor.mjs', import.meta.url));
    const env = { ...process.env, HOME: dataDir, LOONGSUITE_PILOT_DATA_DIR: dataDir,
      AGENT_DATA_COLLECTION_CONFIG: config, LOONGSUITE_PILOT_SPAN_ATTRIBUTES: '{"sample.extra":"NON_SCOPED_BODY"}' };
    const result = spawnSync(process.execPath, [processor, '--agent-id', agentId], { env, encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'notice', transcript_path: transcript,
        cwd: first, workspace_dirs: [first], parent_request_set_id: 'request', last_assistant_message: 'NON_SCOPED_BODY' }),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('{}');
    const root = qoderWakeupRoot(dataDir, agentId);
    const [dir] = fs.readdirSync(root);
    const text = fs.readFileSync(path.join(root, dir, 'source.json'), 'utf8');
    expect(text).not.toContain('NON_SCOPED_BODY');
    expect(JSON.parse(text)).toMatchObject({ requestSetId: 'request', repositoryScoped: true, workspaceRoots: [first] });
  });

  // A crashed Turn fires StopFailure instead of Stop, so it is the only terminal
  // Hook witness that repository scoping would otherwise reject and drop whole.
  describe('StopFailure witness', () => {
    function crashedTurn() {
      const file = path.join(dataDir, 'crashed.jsonl');
      append(file, fixture('crashed', 'one', first));
      return file;
    }

    it('publishes the crashed Turn as a repository witness', () => {
      const file = crashedTurn();
      expect(observe(file, 'crashed', 'one', first, [first], { hook_event_name: 'StopFailure' })).toBe(true);
      expect(observe(file, 'crashed', 'two', first, [first], { hook_event_name: 'PostToolUse' })).toBe(false);
    });

    it('exports a StopFailure-only Turn with its repository scope', async () => {
      const file = crashedTurn();
      expect(observe(file, 'crashed', 'one', first, [first], { hook_event_name: 'StopFailure' })).toBe(true);
      const events = await collect();
      expect(prompts(events)).toContain('content-one');
      expect(events.every(r => r['git.repo'] === 'eng/pay')).toBe(true);
      expect(events.some(r => r['error.type'] === 'qoder.turn_failed')).toBe(true);
      expect(await collect()).toEqual([]);
    });
  });
});
