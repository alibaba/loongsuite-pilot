import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexTurnJournal, codexTurnJournalGroupKey } from '../../../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../../../src/flushers/otlp-trace-flusher.js';
import type { AgentActivityEntry } from '../../../../src/types/index.js';
import { readJournal } from '../../../helpers/codex-journal.js';

const quotaLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/utils/logger.js', async importOriginal => {
  const logger = await importOriginal<typeof import('../../../../src/utils/logger.js')>();
  return { ...logger, createLogger: (name: string) => name === 'CodexTurnJournal'
    ? { ...logger.createLogger(name), error: quotaLog } : logger.createLogger(name) };
});
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof fs>() }));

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
  it('aggregates quota logs without swallowing the errors needed by waiting producers', async () => {
    const journal = new CodexTurnJournal(await directory(), 100, 1);
    quotaLog.mockClear();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const rejected = () => expect(journal.append([row('a')])).rejects
      .toMatchObject({ name: 'CodexTurnJournalCapacityError' });
    await rejected();
    await rejected();
    await rejected();
    expect(quotaLog).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_060_000);
    await rejected();
    expect(quotaLog).toHaveBeenLastCalledWith(expect.stringContaining('disk budget exceeded'), { suppressed: 2 });
  });

  it('waits through small releases without touching the directory or re-encoding a parked batch', async () => {
    const dir = await directory();
    const first = row('a', 'a', 'codex', 1200);
    const tiny = row('b', 'b');
    const next = row('c', 'c', 'codex', 900);
    const journal = new CodexTurnJournal(dir, 100, bytes(first) + bytes(tiny));
    await journal.append([first, tiny]);
    const mkdir = vi.spyOn(fs, 'mkdir');
    const chmod = vi.spyOn(fs, 'chmod');
    const serialize = vi.fn(() => ({ ...next, toJSON: undefined }));
    Object.defineProperty(next, 'toJSON', { value: serialize });
    const blocked = await journal.append([next]).catch(error => error);
    expect(mkdir).not.toHaveBeenCalled();
    expect(chmod).not.toHaveBeenCalled();
    await journal.acknowledge([tiny]);
    expect(blocked.capacityChanged.aborted).toBe(true);
    const retry = blocked.retrySignal();
    expect(retry.aborted).toBe(false);
    await journal.acknowledge([first]);
    expect(retry.aborted).toBe(true);
    expect(blocked.retrySignal()).toBeUndefined();
    expect(serialize).toHaveBeenCalledTimes(1);
    await journal.append([next]);
    expect((await readJournal(journal)).flat()).toEqual([next]);
  });

  it('rechecks a partly acknowledged batch even if its original size still exceeds quota', async () => {
    const first = row('a', 'a', 'codex', 900);
    const other = row('b', 'b');
    const journal = new CodexTurnJournal(await directory(), 100, bytes(first));
    await journal.append([first]);
    const blocked = await journal.append([first, other]).catch(error => error);
    await journal.acknowledge([first]);
    expect(blocked.retrySignal()).toBeUndefined();
    await journal.append([first, other]);
    expect((await readJournal(journal)).flat()).toEqual([other]);
  });

  it('previews admission without reserving bytes or bypassing the real append check', async () => {
    const dir = await directory();
    const prefix = row('prefix', 'old', 'codex', 4000);
    const end = { ...row('end'), 'gen_ai.turn.end': true } as AgentActivityEntry;
    const journal = new CodexTurnJournal(dir, 100, bytes(prefix) + bytes(end));
    await journal.append([prefix]);
    const blocked = await journal.append([prefix]).catch(error => error);
    expect(blocked.canAppend([prefix])).toBe(false);
    expect(blocked.canAppend([end])).toBe(true);
    expect(blocked.canAppend([end])).toBe(true);
    expect((await readJournal(journal)).flat()).toEqual([prefix]);
    const other = row('a', 'new');
    await journal.append([other]);
    expect(blocked.canAppend([end])).toBe(false);
    await expect(journal.append([end])).rejects.toMatchObject({ name: 'CodexTurnJournalCapacityError' });
    await journal.acknowledge([other]);
    expect(blocked.canAppend([end])).toBe(true);
    await journal.append([end]);
    expect((await readJournal(journal)).flat()).toEqual([prefix, end]);
  });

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
    expect(rejected.retrySignal()).toBeUndefined();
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
      const failure = await flusher.sendBatch([rejected as AgentActivityEntry]).catch(error => error);
      expect(failure).toMatchObject(quota);
      expect(failure.cause.canAppend([rejected])).toBe(false);
      expect(failure.cause.canAppend([terminal])).toBe(true);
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

  // Keep real entries, group keys and ACKs. Inflate only the size reported
  // by the directory inventory so the default thresholds run in ordinary CI.
  async function inherited(files: Array<[AgentActivityEntry, number]>) {
    const dir = await directory();
    const padding = new Map<string, number>();
    for (const [entry, mib] of files) {
      const file = path.join(dir, 'codex-turn-' + codexTurnJournalGroupKey(entry) + '.jsonl');
      await fs.writeFile(file, JSON.stringify(entry) + '\n');
      padding.set(file, mib * 1024 * 1024 - bytes(entry));
    }
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async file => {
      const stat = await lstat(file);
      stat.size += padding.get(String(file)) ?? 0;
      return stat;
    });
    const open = () => new CodexTurnJournal(dir, 100,
      ['codex', 'hermes', 'openclaw', 'antigravity', 'antigravity-cli', 'trae-agent']);
    return { dir, open };
  }

  it.each([520, 528, 529, 568, 569])('admits another agent and a terminal over %i MiB of old Codex data', async mib => {
    const prefix = row('old');
    const { open, dir } = await inherited([[prefix, mib]]);
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    await journal.append([row('other', 'live', 'antigravity')]);
    await journal.append([row('end')], () => true);
    const original = await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8');
    const credit = JSON.parse(original)[codexTurnJournalGroupKey(prefix)]?.size ?? 0;
    expect(credit).toBe((mib - 520) * 1024 * 1024);
    const restarted = open();
    await restarted.planRecovery();
    await readJournal(restarted);
    await expect(restarted.append([row('next', 'fresh')])).rejects.toThrow('disk budget exceeded');
    expect(await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8')).toBe(original);
    await restarted.acknowledge([prefix]);
    await restarted.append([row('next', 'fresh')]);
  });

  it('keeps ordinary private use and valid close-out bytes charged after restart', async () => {
    const { open, dir } = await inherited([[row('old'), 520], [row('ag', 'ag', 'antigravity'), 8]]);
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    await expect(journal.append([row('fresh', 'new')])).rejects.toThrow('disk budget exceeded');
    expect(await fs.readdir(dir)).not.toContain('legacy-bytes-v1.json');
    await journal.append([row('end')], () => true);
    for (let i = 0; i < 2; i++) {
      const next = open();
      await next.planRecovery();
      await readJournal(next);
      await expect(next.append([row('fresh', 'new')])).rejects.toThrow('disk budget exceeded');
      expect(JSON.parse(await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8'))).toEqual({});
    }
  });

  it('wakes a parked input when a second file from the same producer proves an overage', async () => {
    const a = row('a', 'a'), b = row('b', 'b');
    const { open } = await inherited([[a, 300], [b, 240]]);
    const journal = open();
    await journal.planRecovery();
    const load = async (entry: AgentActivityEntry) => {
      for await (const rows of journal.load(codexTurnJournalGroupKey(entry))) expect(rows).toEqual([entry]);
    };
    await load(a);
    const live = row('live', 'ag', 'antigravity');
    const blocked = await journal.append([live]).catch(error => error);
    expect(blocked.capacityChanged.aborted).toBe(false);
    await load(b);
    expect(blocked.capacityChanged.aborted).toBe(true);
    await journal.append([live]);
    await journal.append([row('end', 'b')], () => true);
  });

  it('publishes only the shared excess after a failed mixed-owner migration can be retried', async () => {
    const { open, dir } = await inherited([[row('old'), 300], [row('ag', 'ag', 'antigravity'), 240]]);
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    const live = row('live', 'live', 'hermes');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(journal.append([live])).rejects.toThrow('full');
    expect(await fs.readdir(dir)).toHaveLength(2);
    await journal.append([live]);
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8'));
    const credit = Object.values<{ size: number }>(saved).reduce((sum, p) => sum + p.size, 0);
    expect(credit).toBe((540 - 512 - 2 * 8) * 1024 * 1024);
    await expect(journal.append([row('fresh', 'new')])).rejects.toThrow('disk budget exceeded');
    await journal.append([row('end')], () => true);
  });

  it('recovers native continuations across a saturated upgrade without touching missing rollouts', async () => {
    const MiB = 1024 * 1024;
    const turn = (n: number, name = 'prefix') => ({
      ...row(name, 't' + n), 'agent.codex.transcript_turn_id': 't' + n,
    });
    const old = Array.from({ length: 18 }, (_, i) => turn(i));
    const sizes = [160.7, 150.89, 95.93, 44.13, 0.21].map(n => Math.round(n * MiB));
    const rest = 545226643 - sizes.reduce((a, b) => a + b);
    for (let i = 0; i < 13; i++) sizes.push(Math.floor(rest / 13) + Number(i < rest % 13));
    const other = row('ag', 'ag', 'antigravity');
    const { open, dir } = await inherited([...old.map((r, i): [AgentActivityEntry, number] =>
      [r, sizes[i] / MiB]), [other, 817327 / MiB]]);
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    const continuation = { ...turn(0, 'suffix'), pad: '' };
    continuation.pad = 'x'.repeat(818811 - bytes(continuation));
    const migration = path.join(dir, 'legacy-bytes-v1.json');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    await expect(journal.append([continuation])).rejects.toThrow('disk full');
    await expect(fs.stat(migration)).rejects.toMatchObject({ code: 'ENOENT' });
    await journal.append([continuation]);
    const saved = await fs.readFile(migration, 'utf8');
    // No inherited bytes are exempt. Only existing close-out space was used.
    expect(JSON.parse(saved)).toEqual({});
    const next = open();
    await next.planRecovery();
    expect((await readJournal(next)).flat()).toContainEqual(continuation);
    expect(await fs.readFile(migration, 'utf8')).toBe(saved);
    const fresh = turn(99);
    await next.append([fresh]);
    await next.acknowledge([fresh]);
    for (const r of old.slice(0, 5)) {
      await next.append([{ ...r, 'event.id': 'terminal', 'gen_ai.turn.end': true,
        'agent.codex.turn_status': 'completed' }], () => true);
      await next.acknowledge([r]);
    }
    const retained = (await readJournal(next)).flat();
    expect(retained).toHaveLength(14);
    expect(retained).toEqual(expect.arrayContaining([other, ...old.slice(5)]));
  });

  it('wakes a waiting native turn after a large inherited file is classified', async () => {
    const tiny = row('tiny', 'tiny');
    const large = row('large', 'large');
    const { open } = await inherited([[tiny, 1 / 1024], [large, 528 - 1 / 1024]]);
    const journal = open();
    await journal.planRecovery();
    for await (const group of journal.load(codexTurnJournalGroupKey(tiny))) expect(group).toEqual([tiny]);
    const native = { ...row('fresh', 'new', 'codex', 8192), 'agent.codex.transcript_turn_id': 'new' };
    const blocked = await journal.append([native]).catch(error => error);
    expect(blocked.capacityChanged.aborted).toBe(false);
    await readJournal(journal);
    expect(blocked.capacityChanged.aborted).toBe(true);
    await journal.append([native]);
    expect((await readJournal(journal)).flat()).toHaveLength(3);
  });

  it('preserves live and terminal space when history exhausts its part of the existing margin', async () => {
    const MiB = 1024 * 1024;
    const native = (id: string, turn: string, length: number) => ({
      ...row(id, turn, 'codex', length), 'agent.codex.transcript_turn_id': turn,
    });
    const { open, dir } = await inherited([[native('initial', 'old', 0), 520]]);
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    await journal.append([native('a', 'old', 4 * MiB - 512)]);
    await expect(journal.append([native('b', 'old', 1024)])).rejects.toThrow('disk budget exceeded');
    await journal.append([native('new', 'fresh', 2 * MiB - 512)]);
    await expect(journal.append([native('excess', 'fresh', 1024)])).rejects.toThrow('disk budget exceeded');
    await journal.append([native('end', 'fresh', 512)], () => true);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'legacy-bytes-v1.json'), 'utf8'))).toEqual({});
    const restarted = open();
    await restarted.planRecovery();
    await readJournal(restarted);
    await expect(restarted.append([native('more', 'newer', 1024)])).rejects.toThrow('disk budget exceeded');
  });

  it('keeps an explicit cap strict for inherited files even with verified owners', async () => {
    const { open, dir } = await inherited([[row('old'), 529]]);
    vi.stubEnv('LOONGSUITE_CODEX_PENDING_MAX_BYTES', String(512 * 1024 * 1024));
    const journal = open();
    await journal.planRecovery();
    await readJournal(journal);
    const native = { ...row('next', 'fresh'), 'agent.codex.transcript_turn_id': 'fresh' };
    await expect(journal.append([native])).rejects.toThrow('disk budget exceeded');
    await expect(journal.append([row('end')], () => true)).rejects.toThrow('disk budget exceeded');
    expect(await fs.readdir(dir)).not.toContain('legacy-bytes-v1.json');
  });
});
