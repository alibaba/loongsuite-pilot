import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MultiFlusher } from '../../../src/flushers/multi-flusher.js';
import { MockFlusher } from '../../helpers/mock-flusher.js';
import { buildTestEntry } from '../../helpers/fixture-builder.js';

const logError = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: logError,
  }),
}));

describe('MultiFlusher', () => {
  let f1: MockFlusher;
  let f2: MockFlusher;
  let multi: MultiFlusher;

  beforeEach(() => {
    f1 = new MockFlusher('f1');
    f2 = new MockFlusher('f2');
    multi = new MultiFlusher([f1, f2]);
  });

  describe('sendBatch — parallel dispatch and fault isolation (T022)', () => {
    it('does not cache acceptance across separate dispatch lifetimes', async () => {
      const entries = [buildTestEntry()];
      const deliver = multi.createBatchDelivery(entries);
      await deliver(); await deliver();
      await multi.createBatchDelivery(entries)();
      expect(f1.batchCalls).toHaveLength(2);
      expect(f2.batchCalls).toHaveLength(2);
    });

    it('prioritizes terminal durability failures over a different target quota', async () => {
      const fatal = Object.assign(new Error('terminal'), { name: 'CodexOutputDurabilityError' });
      const quota = Object.assign(new Error('full', {
        cause: Object.assign(new Error('capacity'), { name: 'CodexTurnJournalCapacityError' }),
      }), { name: 'CodexTurnJournalError' });
      f1.shouldFail = true; f1.failureError = quota;
      f2.shouldFail = true; f2.failureError = fatal;
      logError.mockClear();
      await expect(multi.createBatchDelivery([buildTestEntry()])()).rejects.toBe(fatal);
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith('flusher sendBatch failed', expect.objectContaining({ flusher: 'f2' }));
    });
    it('forwards existing byte measurements unchanged and reads optional snapshots', async () => {
      const send = vi.spyOn(f1, 'sendBatch');
      const entries = [buildTestEntry()];
      const sizes = [123];
      await multi.sendBatch(entries, sizes);
      expect(send).toHaveBeenCalledWith(entries, sizes);
      expect(multi.getTraceRuntimeSnapshot()).toEqual([]);
    });
    it('forwards an input cancellation signal to every destination', async () => {
      const send = vi.spyOn(f1, 'sendBatch');
      const controller = new AbortController();
      const entries = [buildTestEntry()];
      await multi.sendBatch(entries, undefined, controller.signal);
      expect(send).toHaveBeenCalledWith(entries, undefined, controller.signal);
    });

    it('dispatches to all child flushers in parallel', async () => {
      const entries = [buildTestEntry(), buildTestEntry()];
      await multi.sendBatch(entries);

      expect(f1.batchCalls).toHaveLength(1);
      expect(f1.batchCalls[0]).toHaveLength(2);
      expect(f2.batchCalls).toHaveLength(1);
      expect(f2.batchCalls[0]).toHaveLength(2);
    });

    it('isolates failure — one fails, others still succeed', async () => {
      f1.shouldFail = true;
      const entries = [buildTestEntry()];
      await multi.sendBatch(entries);

      expect(f2.batchCalls).toHaveLength(1);
    });

    it('does not throw when one child fails', async () => {
      f2.shouldFail = true;
      await expect(multi.sendBatch([buildTestEntry()])).resolves.toBeUndefined();
    });
  });

  describe('send — single entry dispatch', () => {
    it('dispatches single entry to all flushers', async () => {
      const entry = buildTestEntry();
      await multi.send(entry);

      expect(f1.sendCalls).toHaveLength(1);
      expect(f2.sendCalls).toHaveLength(1);
    });
  });

  it.each([
    ['send', 'CodexTurnJournalError'], ['sendBatch', 'CodexTurnJournalError'],
    ['send', 'CodexOutputDurabilityError'], ['sendBatch', 'CodexOutputDurabilityError'],
  ] as const)('propagates %s %s after all outputs settle', async (method, name) => {
    const failure = Object.assign(new Error('durable output failed'), { name });
    vi.spyOn(f1, method).mockRejectedValue(failure);
    const entry = buildTestEntry();
    const sending = method === 'send' ? multi.send(entry) : multi.sendBatch([entry]);
    await expect(sending).rejects.toBe(failure);
    expect(method === 'send' ? f2.sendCalls : f2.batchCalls).toHaveLength(1);
  });

  describe('sendRaw forwarding (T023)', () => {
    it('forwards sendRaw to all child flushers', async () => {
      await multi.sendRaw('topic-x', { data: 'payload' });

      expect(f1.rawCalls).toHaveLength(1);
      expect(f1.rawCalls[0]).toEqual({ topic: 'topic-x', payload: { data: 'payload' } });
      expect(f2.rawCalls).toHaveLength(1);
    });

    it('isolates sendRaw failure', async () => {
      f1.shouldFail = true;
      await multi.sendRaw('topic', { x: 1 });
      expect(f2.rawCalls).toHaveLength(1);
    });
  });

  describe('shutdown (T024)', () => {
    it('shuts down all child flushers', async () => {
      await multi.shutdown();

      expect(f1.shutdownCount).toBe(1);
      expect(f2.shutdownCount).toBe(1);
    });

    it('isolates shutdown failure', async () => {
      f1.shouldFail = true;
      await multi.shutdown();
      expect(f2.shutdownCount).toBe(1);
    });
  });

  describe('flush', () => {
    it('flushes all child flushers', async () => {
      await multi.flush();
      expect(f1.flushCount).toBe(1);
      expect(f2.flushCount).toBe(1);
    });
  });
});
