// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspacePolicy } from '../../../assets/hooks/shared/workspace-policy.mjs';
import { QoderTranscriptCollector } from '../../../assets/hooks/qoder/transcript-collector.mjs';
import { publishQoderWakeup, qoderWakeupRoot } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

let dataDir, first, second, foreign, collector, state;
const repository = 'pay';
const agentId = 'qoder';
const at = ms => new Date(Date.UTC(2026, 11, 8) + ms).toISOString();

function checkout(name, remote) {
  const cwd = path.join(dataDir, name);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const git = (...args) => execFileSync('git', args, {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }, stdio: 'ignore',
  });
  git('init', '-q', '--template=', cwd);
  git('-C', cwd, 'remote', 'add', 'origin', remote);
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
  const workspace = new WorkspacePolicy([], undefined, [repository]);
  collector = new QoderTranscriptCollector({
    dataDir, agentId, workspacePolicy: () => workspace, resolveTraceContext: vi.fn(),
  });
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

  it('never projects request text or custom attributes into the restricted Hook notices', async () => {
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
});
