import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexTurnJournal, codexTurnJournalGroupKey } from '../../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../../src/flushers/otlp-trace-flusher.js';
import { deliveryFile } from '../../../src/flushers/trace-delivery.js';
import { CodexTranscriptInput } from '../../../src/inputs/codex-transcript/codex-transcript-input.js';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import type { AgentActivityEntry } from '../../../src/types/index.js';

const session = '00000000-1111-2222-3333-444444444444';
const prefix = { 'event.id': 'prefix', 'event.name': 'llm.request', 'user.id': 'test',
  'gen_ai.session.id': session, 'gen_ai.turn.id': session + ':t', 'gen_ai.agent.type': 'codex',
  'agent.codex.transcript_turn_id': 't' } as AgentActivityEntry;
const end = { ...prefix, 'event.id': 'end', 'event.name': 'other',
  'agent.codex.turn_status': 'completed', 'gen_ai.turn.end': true } as AgentActivityEntry;
const key = codexTurnJournalGroupKey(prefix);
const start = Date.now();
const day = (n: number) => vi.spyOn(Date, 'now').mockReturnValue(start + n * 86_400_000);
const absent = async () => 'missing' as const;
let root: string, file: string;
let journal: CodexTurnJournal;
const outputs: OtlpTraceFlusher[] = [];
function output() {
  const f = new OtlpTraceFlusher({ enabled: true, serviceName: 'test', protocol: 'http/protobuf',
    endpoints: [{ endpoint: 'http://unused:4318', headers: {} }] }, undefined, undefined, journal);
  outputs.push(f);
  return f;
}

beforeEach(async () => {
  day(0);
  root = await fs.mkdtemp(join(tmpdir(), 'codex-orphan-'));
  file = join(root, 'codex-turn-' + key + '.jsonl');
  journal = new CodexTurnJournal(root);
  await journal.append([prefix]);
});

afterEach(async () => {
  for (const f of outputs.splice(0)) await f.shutdown();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('requires a known missing source, persists isolation across restarts and expires without forging an ACK', async () => {
  const content = await fs.readFile(file, 'utf8');
  const sessionDir = join(root, 'sessions');
  await fs.mkdir(sessionDir);
  const source = join(sessionDir, 'rollout-2026-01-01T00-00-00-' + session + '.jsonl');
  const state = new StateStore(join(root, 'state.json'));
  state.update('codex-transcript', { extra: { isBaselineInit: true } });
  state.update('codex-transcript:' + source, { extra: { codexTranscript: {
    inode: 3, scanOffset: 100, ownerSessionMetaOffset: 0, pendingTerminal: null, activeTurn: null,
  } } });
  await state.save();
  let f = output();
  const input = new CodexTranscriptInput({ stateStore: state, sessionDir, wakeupDir: join(root, 'wakeups'),
    spanContextDir: join(root, 'spans'), maintainRollouts: probe => f.maintainCodexRollouts(probe) });
  const poll = async (n: number) => {
    day(n);
    await (input as any).collect();
    await (input as any).retentionTask;
  };
  await f.start();
  await poll(0);
  await poll(3 - 1 / 24);
  expect(f.getTraceRuntimeSnapshot()[0].pending_records).toBe(1);
  await poll(3);
  expect(f.getTraceRuntimeSnapshot()[0]).toMatchObject({ pending_records: 0, codex_quarantined_turns: 1,
    codex_quarantined_bytes: Buffer.byteLength(content) });
  expect(await fs.readFile(file, 'utf8')).toBe(content);
  const manifest = await fs.readFile(join(root, 'codex-orphans-v1.json'), 'utf8');
  expect(manifest).not.toContain(session);
  expect(manifest).not.toContain(root);
  await f.shutdown();
  outputs.pop();
  journal = new CodexTurnJournal(root);
  f = output();
  await f.start();
  expect(f.getTraceRuntimeSnapshot()[0]).toMatchObject({ pending_records: 0, codex_quarantined_turns: 1 });
  await poll(7 - 1 / 24);
  expect(await fs.readFile(file, 'utf8')).toBe(content);
  await poll(7);
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await journal.isAcknowledged(prefix)).toBe(false);
  expect(f.getTraceRuntimeSnapshot()[0]).toMatchObject({ codex_quarantined_turns: 0,
    codex_evicted_turns_total: 1, codex_evicted_bytes_total: Buffer.byteLength(content),
    codex_eviction_reason: 'rollout_missing' });
});

it('rehydrates the original prefix for a late terminal, even after restarting in isolation', async () => {
  await journal.maintainRollouts(absent);
  day(3);
  await journal.maintainRollouts(absent);
  journal = new CodexTurnJournal(root);
  const f = output();
  const convert = vi.spyOn(f as any, 'convertAndExport').mockResolvedValue(true);
  await f.start();
  await f.sendBatch([prefix, end]);
  await f.flush();
  expect(convert).toHaveBeenCalledTimes(1);
  expect(convert.mock.calls[0][1].map((r: AgentActivityEntry) => r['event.id'])).toEqual(['prefix', 'end']);
  expect(await journal.isAcknowledged(prefix)).toBe(true);
  expect(journal.retentionSnapshot()).toBeUndefined();
});

it.each(['unknown', 'present'] as const)('resets the missing clock if a probe is %s', async status => {
  await journal.maintainRollouts(absent);
  day(3);
  await journal.maintainRollouts(absent);
  expect(journal.isIsolated(key)).toBe(true);
  day(6);
  await journal.maintainRollouts(async () => status);
  day(8);
  await journal.maintainRollouts(absent);
  expect(journal.isIsolated(key)).toBe(false);
  expect(await fs.stat(file)).toBeDefined();
});

it.each(['receipt', 'terminal', 'torn', 'changed', 'disabled', 'short'] as const)(
  'protects retained content from expiry with %s', async reason => {
    if (reason === 'disabled' || reason === 'short') {
      vi.stubEnv('LOONGSUITE_CODEX_ORPHAN_RETENTION_DAYS', reason === 'disabled' ? '0' : '6');
      journal = new CodexTurnJournal(root);
      await output().start();
    }
    if (reason === 'torn') await fs.appendFile(file, '{"partial":');
    if (reason === 'receipt') await fs.writeFile(deliveryFile(root, key), 'receipt');
    if (reason === 'terminal') await journal.append([end]);
    await journal.maintainRollouts(absent);
    day(3);
    await journal.maintainRollouts(absent);
    if (reason === 'changed') await fs.appendFile(file, JSON.stringify(prefix) + '\n');
    day(40);
    await journal.maintainRollouts(absent);
    expect(await fs.stat(file)).toBeDefined();
    expect(await journal.isAcknowledged(prefix)).toBe(false);
    expect(journal.retentionSnapshot()?.codex_evicted_turns_total ?? 0).toBe(0);
  });

it.each([7, 30])('honors a configured %i-day deadline from the first confirmed absence', async days => {
  vi.stubEnv('LOONGSUITE_CODEX_ORPHAN_RETENTION_DAYS', String(days));
  journal = new CodexTurnJournal(root);
  await output().start();
  await journal.maintainRollouts(absent);
  day(3);
  await journal.maintainRollouts(absent);
  expect(journal.isIsolated(key)).toBe(true);
  day(days - 1);
  await journal.maintainRollouts(absent);
  expect(await fs.stat(file)).toBeDefined();
  day(days);
  await journal.maintainRollouts(absent);
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('wakes quota waiters only on physical removal and respects a hard limit during isolation', async () => {
  journal = new CodexTurnJournal(root, 100, (await fs.stat(file)).size);
  const f = output();
  await f.start();
  await journal.maintainRollouts(absent);
  const fresh = { ...prefix, 'gen_ai.turn.id': 'new:t', 'gen_ai.session.id': 'new' };
  const blocked = await journal.append([fresh]).catch(error => error);
  expect(blocked.capacityChanged.aborted).toBe(false);
  day(3);
  await journal.maintainRollouts(absent);
  expect(blocked.capacityChanged.aborted).toBe(false);
  await expect(journal.append([fresh])).rejects.toThrow('disk budget exceeded');
  day(7);
  await journal.maintainRollouts(absent);
  expect(blocked.capacityChanged.aborted).toBe(true);
  await journal.append([fresh]);
});

it('keeps a journal when the original rollout returns during final verification', async () => {
  await journal.maintainRollouts(absent);
  day(3);
  await journal.maintainRollouts(absent);
  day(7);
  let calls = 0;
  await journal.maintainRollouts(async () => ++calls === 1 ? 'missing' : 'present');
  expect(calls).toBe(2);
  expect(await fs.stat(file)).toBeDefined();
  expect(await journal.isAcknowledged(prefix)).toBe(false);
});
