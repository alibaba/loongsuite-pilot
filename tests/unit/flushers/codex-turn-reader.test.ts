// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexTurnJournal, codexTurnJournalGroupKey } from '../../../src/flushers/codex-turn-journal.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const payload = 'gen_ai.tool.call.result';
const event: AgentActivityEntry = {
  'event.id': 'one', 'event.name': 'tool.result', 'user.id': 'owner',
  'gen_ai.agent.type': 'codex', 'gen_ai.session.id': 'session', 'gen_ai.turn.id': 'turn',
  [payload]: { text: 'private' },
} as AgentActivityEntry;
const key = codexTurnJournalGroupKey(event);
let root: string;
let journal: CodexTurnJournal;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-reader-'));
  file = join(root, 'codex-turn-' + key + '.jsonl');
  journal = new CodexTurnJournal(root);
  await journal.append([event]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('restores only approved fields after masking, including mixed UTF-8 and a repeated ID', async () => {
  const second = { ...event, 'event.id': 'two', [payload]: { text: 'second' } };
  await journal.append([{ ...event, [payload]: { text: 'later 副本' } }, second]);
  const prepare = (entries: AgentActivityEntry[]) => entries.map(r =>
    r['event.id'] === 'one' ? { ...r, [payload]: { text: 'masked' } } : r);
  const reader = journal.turnReader(key, false, prepare);
  try {
    const plan = [];
    for await (const batch of journal.loadBatches(key, reader)) {
      for (const r of prepare(batch.entries)) plan.push(reader.project(r, JSON.stringify(r)));
    }
    expect(plan).toHaveLength(2);
    expect(plan[0][payload]).toBeUndefined();
    expect(await reader.restore(plan.reverse())).toEqual(prepare([second, event]));
    expect(JSON.stringify(await reader.restore(plan))).not.toContain('private');
    expect(JSON.stringify(await reader.restore([{ 'event.id': 'one' }]))).not.toContain('masked');
  } finally { await reader.close(); }
});

it.each(['truncate', 'replace'])('rejects changed payloads before acknowledging (%s)', async mode => {
  const reader = journal.turnReader(key, false);
  try {
    for await (const batch of journal.loadBatches(key, reader)) {
      const plan = reader.project(batch.entries[0], JSON.stringify(batch.entries[0]));
      const data = await readFile(file, 'utf8');
      await writeFile(file, mode === 'truncate' ? data.slice(0, 12) : data.replace('private', 'changed'));
      await expect(reader.restore([plan])).rejects.toThrow(/journal/);
    }
    expect(await journal.isAcknowledged(event)).toBe(false);
  } finally { await reader.close(); }
});

it('falls back before converting a CRLF journal or mixed legacy and standard aliases', async () => {
  await writeFile(file, (await readFile(file, 'utf8')).replace('\n', '\r\n'));
  const legacy = journal.turnReader(key, false);
  for await (const batch of journal.loadBatches(key, legacy)) expect(batch.entries).toEqual([event]);
  expect(legacy.canReplay()).toBe(false);
  const mixed = journal.turnReader(key, false);
  mixed.locate('one', 0, 1);
  mixed.project(event, JSON.stringify(event));
  mixed.locate('two', 1, 1);
  const standard = { ...event, 'event.id': 'two', 'event.name': 'gen_ai.tool.result' } as AgentActivityEntry;
  mixed.project(standard, JSON.stringify(standard));
  expect(mixed.canReplay()).toBe(false);
});
