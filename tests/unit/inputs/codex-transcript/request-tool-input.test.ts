// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '../../../../src/checkpoints/state-store.js';
import { CodexTranscriptInput, type CodexTranscriptInputOptions } from '../../../../src/inputs/codex-transcript/codex-transcript-input.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';

const read = { type: 'function', name: 'read' };
const search = { type: 'function', name: 'search' };
const extra = { type: 'additional_tools', role: 'developer', tools: [search] };
const turn = { thread_id: 'thread', turn_id: 'turn' };
const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const meta = row('session_meta', { id: 'thread', dynamic_tools: [read] });
const begin = row('event_msg', { type: 'task_started', turn_id: 'turn' })
  + row('turn_context', { turn_id: 'turn', model: 'test' })
  + row('event_msg', { type: 'user_message', message: 'hello' });
const start = meta + begin;
const update = (tools: unknown, thread_id = 'thread') => row('dynamic_tools_updated', { thread_id, tools });
const end = row('event_msg', { type: 'task_complete', turn_id: 'turn', last_agent_message: 'done' });

function wave(response_id: string, thread_id = 'thread') {
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  return row('event_msg', { type: 'agent_message', message: response_id })
    + row('token_usage_record', { ...turn, thread_id, response_id, usage })
    + row('event_msg', { type: 'token_count', info: { last_token_usage: usage } });
}

describe('Codex model request tools', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-catalog-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  // Reopen the input and checkpoint on every poll.
  async function poll(data: string, toolCatalog?: CodexTranscriptInputOptions['toolCatalog']) {
    const file = path.join(root, 'rollout-thread.jsonl');
    await fs.appendFile(file, data);
    const stateStore = new StateStore(path.join(root, 'state.json'));
    await stateStore.load();
    const input = new CodexTranscriptInput({ stateStore, sessionDir: root, toolCatalog,
      wakeupDir: path.join(root, 'wakeups'), spanContextDir: path.join(root, 'contexts') });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));
    try {
      await input['processFile'](file);
      await stateStore.save();
    } finally {
      await input['onStop']();
    }
    expect(entries.some(e => e['event.name'] === 'tool.call' || e['event.name'] === 'tool.result')).toBe(false);
    return entries.filter(e => e['event.name'] === 'llm.request').map(e => [
      e['gen_ai.response.id'], e['gen_ai.tool.definitions'], e['agent.codex.tool_definitions_source'],
    ]);
  }

  it('exports every namespace member without changing earlier catalogs', async () => {
    const run = { type: 'custom', name: 'run', description: 'Run', format: { type: 'text' } };
    const list = { ...read, parameters: { type: 'object' } };
    const namespace = { type: 'namespace', name: 'fs', tools: [run, list] };
    const hosted = { type: 'web_search' };
    const session = row('session_meta', { id: 'thread', dynamic_tools: [namespace, hosted] });
    const requests = () => [{ ...turn, response_id: 'B', tools: [{ ...namespace, tools: [search] }] }];
    const rows = await poll(session + begin + wave('A') + wave('B') + wave('C') + end,
      { captureMessageContent: true, requests });
    const all = [{ ...run, name: 'fs.run' }, { ...list, name: 'fs.read' }, hosted];
    expect(rows).toEqual([
      ['A', all, undefined], ['B', [{ ...search, name: 'fs.search' }], 'request'], ['C', all, undefined],
    ]);
  });

  it('keeps explicit empty tools distinct from an unresolved predecessor', async () => {
    const requests = vi.fn(() => [
      { ...turn, response_id: 'A', tools: [read] },
      { ...turn, response_id: 'B', previous_response_id: 'A', input: [extra] },
      { ...turn, response_id: 'C', previous_response_id: 'B', tools: [] },
      { ...turn, response_id: 'D', previous_response_id: 'unknown' },
    ]);
    const rows = await poll(start + wave('A') + wave('B') + wave('C') + wave('D') + end,
      { captureMessageContent: true, requests });
    expect(requests).toHaveBeenCalledWith('thread', 'turn');
    expect(rows).toEqual([
      ['A', [read], 'request'], ['B', [read, search], 'request'], ['C', [], 'request'], ['D', [read], undefined],
    ]);
  });

  it('rejects repeated response IDs across a checkpoint', async () => {
    const requests = () => [{ ...turn, response_id: 'A', tools: [search] }];
    const policy = { captureMessageContent: true, requests };
    expect(await poll(start + wave('A') + wave('A'), policy)).toEqual([['A', [read], undefined]]);
    expect(await poll(end, policy)).toEqual([['A', [read], undefined]]);
  });

  it('replays compaction before later tool declarations without storing schemas', async () => {
    const dynamic = { name: 'lookup', description: 'schema-only' };
    const compacted = row('compacted', {
      replacement_history: [], resume_metadata: { dynamic_tools: { thread_id: 'thread', tools: [dynamic] } },
    });
    const first = await poll(start + compacted + row('response_item', extra) + wave('A') + wave('B'));
    expect(first).toEqual([['A', [dynamic, search], 'rollout']]);
    expect(await fs.readFile(path.join(root, 'state.json'), 'utf8')).not.toContain('schema-only');
    const rest = await poll(update([]) + wave('C') + end);
    expect(rest).toEqual([['B', [dynamic, search], 'rollout'], ['C', [search], 'rollout']]);
  });

  it('carries declarations into a resumed turn until the input history is replaced', async () => {
    await poll(start + row('response_item', extra) + wave('A') + end);
    const resumed = (begin + wave('B') + row('compacted', { replacement_history: [] }) + wave('C') + end)
      .replaceAll('"turn"', '"resumed"');
    expect(await poll(resumed)).toEqual([['B', [read, search], 'rollout'], ['C', [read], undefined]]);
  });

  it('keeps the last valid dynamic update when a foreign thread writes next', async () => {
    await poll(meta + update([search]) + update([], 'foreign'));
    expect(await poll(begin + wave('A') + end)).toEqual([['A', [search], 'rollout']]);
  });

  it('does not treat malformed dynamic tools as an explicit empty list', async () => {
    expect(await poll(start + update('bad') + wave('A') + end)).toEqual([['A', [read], undefined]]);
  });

  it('ignores foreign thread evidence even with matching turn and response IDs', async () => {
    const requests = () => [{ ...turn, response_id: 'A', tools: [search] }];
    const rows = await poll(start + wave('A', 'foreign') + end, { captureMessageContent: true, requests });
    expect(rows).toEqual([['A', [read], undefined]]);
  });

  it('keeps collecting when an optional request source fails', async () => {
    const requests = vi.fn(() => { throw new Error('unavailable'); });
    const rows = await poll(start + wave('A') + end, { captureMessageContent: true, requests });
    expect(requests).toHaveBeenCalledOnce();
    expect(rows).toEqual([['A', [read], undefined]]);
  });

  async function legacyCheckpoint(data: string, startOffset?: number) {
    const file = path.join(root, 'rollout-thread.jsonl');
    await fs.writeFile(file, data);
    const { ino: inode, size: scanOffset } = await fs.stat(file);
    const state = new StateStore(path.join(root, 'state.json'));
    await state.load();
    const activeTurn = startOffset === undefined ? null : { turnId: 'turn', startOffset, startedAtMs: 1 };
    state.update(`codex-transcript:${file}`, {
      lastOffset: scanOffset,
      extra: { codexTranscript: { inode, scanOffset, ownerSessionMetaOffset: 0, activeTurn } },
    });
    await state.save();
  }

  it('recovers declarations before an upgraded checkpoint without replaying old turns', async () => {
    await legacyCheckpoint(meta + row('response_item', extra) + begin + wave('A') + end);
    expect(await poll('')).toEqual([]);
    const resume = (begin + wave('B') + end).replaceAll('"turn"', '"resumed"');
    expect(await poll(resume)).toEqual([['B', [read, search], 'rollout']]);
    expect(await poll(begin + wave('C') + end)).toEqual([['C', [read, search], 'rollout']]);
  });

  it('does not attach later declarations to a pending response', async () => {
    const prefix = meta + update([search]);
    await legacyCheckpoint(prefix + begin + wave('A') + update([read]), Buffer.byteLength(prefix));
    expect(await poll(wave('B') + end)).toEqual([
      ['A', [search], 'rollout'], ['B', [read], 'rollout'],
    ]);
  });

  it('skips oversized prefixes and persists the empty index', async () => {
    await legacyCheckpoint(meta + row('response_item', extra) + ' '.repeat(16 * 1024 * 1024) + '\n');
    expect(await poll(begin + wave('A') + end)).toEqual([['A', [read], undefined]]);
    const state = JSON.parse(await fs.readFile(path.join(root, 'state.json'), 'utf8'));
    const file = path.join(root, 'rollout-thread.jsonl');
    expect(state[`codex-transcript:${file}`].extra.codexTranscript.toolOffsets).toEqual({});
  });

  it.each([
    row('event_msg', { type: 'thread_rolled_back', num_turns: 1 }),
    row('compacted', { replacement_history: [] }),
    row('session_meta', { id: 'foreign' }),
    'broken\n',
  ])('does not restore stale declarations across %s', async boundary => {
    await legacyCheckpoint(meta + row('response_item', extra) + boundary);
    expect(await poll(begin + wave('B') + end)).toEqual([['B', [read], undefined]]);
  });

  it.each([{ captureMessageContent: false }, { captureMessageContent: true, captureToolDefinitions: false }])(
    'does not consult the request source with capture disabled (%j)', async policy => {
      const requests = vi.fn(() => []);
      const rows = await poll(start + row('response_item', extra) + wave('A') + end, { ...policy, requests });
      expect(rows).toEqual([['A', undefined, undefined]]);
      expect(requests).not.toHaveBeenCalled();
    });
});
