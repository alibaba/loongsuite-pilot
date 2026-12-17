import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexTurnJournal, codexTurnJournalGroupKey } from '../../../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import { readJournal } from '../../../helpers/codex-journal.js';

const agents = ['codex', 'antigravity'];
const quota = { name: 'CodexTurnJournalError', cause: { name: 'CodexTurnJournalCapacityError' } };
const roots: string[] = [];
const flushers: OtlpTraceFlusher[] = [];
const bytes = (r: AgentActivityEntry) => Buffer.byteLength(JSON.stringify(r)) + 1;

function row(id: string, turn = 'old', agent = 'codex', length = 0): AgentActivityEntry {
  return { 'event.id': id, 'event.name': 'llm.request', 'user.id': 'user',
    'gen_ai.session.id': 'session', 'gen_ai.turn.id': turn, 'gen_ai.agent.type': agent,
    'gen_ai.input.messages': 'x'.repeat(length) } as AgentActivityEntry;
}

async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-journal-quota-'));
  roots.push(dir);
  return dir;
}

function create(dir: string, sharedBytes: number, reserveBytes: number) {
  const journal = new CodexTurnJournal(dir, 100, agents, { sharedBytes, reserveBytes });
  const flusher = new OtlpTraceFlusher({ enabled: true, serviceName: 'test', protocol: 'http/protobuf',
    endpoints: [{ endpoint: 'http://unused:4318', headers: {} }] }, undefined, undefined, journal);
  flushers.push(flusher);
  const convert = vi.spyOn(flusher as any, 'convertAndExport').mockResolvedValue(true);
  return { journal, flusher, convert };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const f of flushers.splice(0)) await f.shutdown();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('pending trace journal capacity', () => {
  it('wakes a blocked producer when delayed replay attributes shared bytes to another agent', async () => {
    const dir = await directory();
    const old = row('a', 'cold', 'codex', 3000);
    const next = row('b', 'next', 'antigravity');
    await new CodexTurnJournal(dir).append([old]);
    // The old file starts unclassified. Block on a batch larger than the
    // remaining agent reserve, but small enough after the old owner is known.
    const batch = [next, row('c', 'next', 'antigravity', 250)];
    const reserveBytes = bytes(batch[1]);
    const journal = new CodexTurnJournal(dir, 100, agents, {
      sharedBytes: bytes(old) - reserveBytes + bytes(next), reserveBytes,
    });
    const rejected = await journal.append(batch).catch(e => e);
    expect(rejected).toMatchObject({ name: 'CodexTurnJournalCapacityError' });
    expect(await readJournal(journal)).toEqual([[old]]);
    expect(rejected.capacityChanged.aborted).toBe(true);
    await journal.append(batch);
    await expect(journal.append([next])).rejects.toMatchObject({ name: 'CodexTurnJournalCapacityError' });
  });

  it('resumes both producers on a full legacy journal without assuming any old turn ends', async () => {
    const dir = await directory();
    const cold = row('cold', 'old', 'codex', 9000);
    const ag = row('active', 'ag', 'antigravity');
    const shared = bytes(cold) + bytes(ag);
    const reserve = 1000;
    await new CodexTurnJournal(dir, 100, agents, shared).append([cold, ag]);
    const next = [row('a', 'next', 'codex', 500), row('b', 'ag', 'antigravity', 500)];
    const { flusher, convert } = create(dir, shared, reserve);
    await Promise.all(next.map(r => flusher.sendBatch([r])));
    expect(convert).not.toHaveBeenCalled();
    await flusher.shutdown();
    flushers.pop();
    const restart = create(dir, shared, reserve);
    await restart.flusher.start();
    expect((await readJournal(restart.journal)).flat()).toEqual(expect.arrayContaining([cold, ag, ...next]));
    await expect(restart.flusher.sendBatch([row('c', 'next', 'codex', 1000)])).rejects.toMatchObject(quota);
    expect(restart.convert).not.toHaveBeenCalled();
    // An old reader still sees all four records.
    expect((await readJournal(new CodexTurnJournal(dir, 100, agents, shared))).flat()).toHaveLength(4);
  });

  it.each(['completed', 'interrupted'])('reserves room for a real Codex %s after ordinary capacity runs out', async status => {
    const dir = await directory();
    const prefix = row('prefix', 'old', 'codex', 4000);
    const reserve = 1000;
    const { journal, flusher, convert } = create(dir, bytes(prefix) - reserve, reserve);
    await flusher.sendBatch([prefix]);
    const marker = { ...row('end'), 'event.name': 'other', 'gen_ai.turn.end': true } as AgentActivityEntry;
    const terminal = { ...marker, 'agent.codex.turn_status': status } as AgentActivityEntry;
    for (const rejected of [marker, { ...terminal, 'gen_ai.turn.id': 'fresh' },
      { ...row('stop'), 'gen_ai.response.finish_reasons': ['stop'] }]) {
      await expect(flusher.sendBatch([rejected as AgentActivityEntry])).rejects.toMatchObject(quota);
    }
    await expect(flusher.sendBatch([terminal, row('oversize', 'fresh', 'codex', reserve)])).rejects.toMatchObject(quota);
    expect((await readJournal(journal)).flat()).toEqual([prefix]);
    const next = row('start', 'fresh');
    await flusher.sendBatch([terminal, next]);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert.mock.calls[0][1].map((r: AgentActivityEntry) => r['event.id'])).toEqual(['prefix', 'end']);
    expect(await journal.isAcknowledged(prefix)).toBe(true);
    expect((await readJournal(journal)).flat()).toEqual([next]);
  });

  it('does not lend space reserved for another producer, even during failed export and restart', async () => {
    const dir = await directory();
    const first = row('p', 'old', 'codex', 5000);
    const end = { ...row('end'), 'event.name': 'other', 'gen_ai.turn.end': true,
      'agent.codex.turn_status': 'completed' } as AgentActivityEntry;
    const reserve = bytes(end);
    const shared = bytes(first) - reserve;
    const { journal, flusher, convert } = create(dir, shared, reserve);
    convert.mockResolvedValue(false);
    await flusher.sendBatch([first]);
    await flusher.sendBatch([end]);
    expect(await journal.isAcknowledged(first)).toBe(false);
    const a = row('one', 'a', 'antigravity');
    const b = row('two', 'b', 'antigravity');
    const results = await Promise.allSettled([flusher.sendBatch([a]), flusher.sendBatch([b])]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await readJournal(journal)).flat()).toHaveLength(3);
    await flusher.shutdown();
    flushers.pop();
    const retry = create(dir, shared, reserve);
    await retry.flusher.start();
    expect(await retry.journal.isAcknowledged(first)).toBe(true);
    expect((await readJournal(retry.journal)).flat()).toHaveLength(1);
  });

  it('keeps an already oversized journal intact and never grants fresh credit per restart', async () => {
    const dir = await directory();
    const legacy = row('oversized', 'old', 'codex', 10_000);
    await new CodexTurnJournal(dir).append([legacy]);
    const { flusher, journal } = create(dir, 1000, 500);
    await expect(flusher.sendBatch([row('new', 'next', 'antigravity')])).rejects.toMatchObject(quota);
    expect((await readJournal(journal)).flat()).toEqual([legacy]);
    await journal.remove([legacy]);
    await flusher.sendBatch([row('new')]);
    expect((await readJournal(journal)).flat()).toEqual([row('new')]);
  });

  it('rejects a whole mixed batch when only one producer has space', async () => {
    const dir = await directory();
    const first = row('first', 'old', 'codex', 2000);
    const { journal, flusher } = create(dir, bytes(first) - 512, 512);
    await flusher.sendBatch([first]);
    const other = row('other', 'ag', 'antigravity');
    await expect(flusher.sendBatch([other, row('overflow')])).rejects.toMatchObject(quota);
    expect((await readJournal(journal)).flat()).toEqual([first]);
    await flusher.sendBatch([other]);
    expect((await readJournal(journal)).flat()).toHaveLength(2);
  });

  it('lets Antigravity finish an existing turn without treating a tool call as completion', async () => {
    const dir = await directory();
    const first = row('ag', 'open', 'antigravity', 2000);
    const { flusher, convert, journal } = create(dir, bytes(first) - 512, 512);
    await flusher.sendBatch([first]);
    const response = { ...row('response', 'open', 'antigravity'), 'event.name': 'llm.response',
      'gen_ai.response.finish_reasons': ['tool_call'] } as AgentActivityEntry;
    await expect(flusher.sendBatch([response])).rejects.toMatchObject(quota);
    expect(convert).not.toHaveBeenCalled();
    await flusher.sendBatch([{ ...response, 'gen_ai.response.finish_reasons': ['stop'] }]);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(await journal.isAcknowledged(first)).toBe(true);
  });

  it('retains a configured hard limit even for terminal batches and after restart', async () => {
    const dir = await directory();
    const first = row('first');
    vi.stubEnv('LOONGSUITE_CODEX_PENDING_MAX_BYTES', String(bytes(first)));
    await new CodexTurnJournal(dir, 100, agents).append([first]);
    const j = new CodexTurnJournal(dir, 100, agents);
    await readJournal(j);
    await expect(j.append([row('terminal')], () => true)).rejects.toMatchObject({ name: 'CodexTurnJournalCapacityError' });
    await j.remove(codexTurnJournalGroupKey(first));
    await j.append([first]);
  });
});
