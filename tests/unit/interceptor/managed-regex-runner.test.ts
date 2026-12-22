import type { Worker } from 'node:worker_threads';
import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPatternRule } from '../../../src/interceptor/managed/config.js';
import { ManagedRegexRunner, ManagedRegexCancelledError, ManagedRegexTimeoutError, REGEX_WORKER_SOURCE,
  REGEX_CACHE_MAX_ENTRIES, REGEX_CACHE_MAX_SOURCE_CHARS } from '../../../src/interceptor/managed/regex-runner.js';

const { terminationWarning } = vi.hoisted(() => ({ terminationWarning: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: terminationWarning }),
}));

const runners: ManagedRegexRunner[] = [];
const matchingWorker = (runner: ManagedRegexRunner) => (runner as unknown as { worker: Worker | null }).worker;
function runner(timeoutMs = 1_000): ManagedRegexRunner {
  const instance = new ManagedRegexRunner(timeoutMs);
  runners.push(instance);
  return instance;
}
function maskRule(pattern: string | string[]): ManagedPatternRule {
  return {
    id: 'run', version: '1', kind: 'pattern', agents: ['qoder'], events: ['PostToolUse'], action: 'mask',
    ...(typeof pattern === 'string' ? { match: 'regex' as const, pattern } : { match: 'substring' as const, keywords: pattern }),
  };
}
afterEach(() => {
  for (const instance of runners.splice(0)) instance.stop();
  terminationWarning.mockClear();
});

describe('managed regex matching thread', () => {
  it('emits one interval per greedy run without skipping overlaps in the suffix', async () => {
    const instance = runner();
    const mask = (pattern: string, text: string) => instance.mask([maskRule(pattern)], text);
    const run = 'QUJD'.repeat(6000);
    expect(await mask('[A-Za-z0-9+/]{40,}={0,2}', run + '== ' + run)).toEqual([
      [0, 24002, 0], [24003, 48003, 0],
    ]);
    // The second run can be the suffix of the first match and the start of another.
    expect(await mask('\\w+ \\w+', 'one two three')).toEqual([[0, 13, 0]]);
    expect(await mask('[a-z]+[0-9][a-z]+', 'ab1cd2ef')).toEqual([[0, 8, 0]]);
    expect(await mask('[^|]+', 'one|two')).toEqual([[0, 3, 0], [4, 7, 0]]);
    // Bounded, lazy and alternative branches can extend from a later start.
    for (const pattern of ['[ab]{3}', '[ab]+?ba', '[ab]+z|aba']) {
      expect(await mask(pattern, 'ababa')).toEqual([[0, 5, 0]]);
    }
  });

  it('exempts only nonempty matches within a single inserted marker at its UTF-16 offsets', async () => {
    const instance = runner();
    const text = '🙂[MASKED] rest [MASKED]';
    const markers = Uint32Array.of(2, 10, 16, 24);
    for (const pattern of ['[A-Z]+', ['[MASKED]']]) {
      expect(await instance.testOutsideMarkers(maskRule(pattern), text, markers)).toBe(false);
      expect(await instance.testOutsideMarkers(maskRule(pattern), text, markers.slice(0, 2))).toBe(true);
    }
    for (const pattern of ['🙂\\[', ['] rest'], 'rest', '\\b']) {
      expect(await instance.testOutsideMarkers(maskRule(pattern), text, markers)).toBe(true);
    }
    expect(await instance.testOutsideMarkers(maskRule('bc'), 'abcd', Uint32Array.of(0, 2, 2, 4))).toBe(true);
    expect(await instance.testOutsideMarkers(maskRule('^'), 'abc', Uint32Array.of(0, 3))).toBe(true);
    expect(await instance.testOutsideMarkers(maskRule('abc'), 'abc', new Uint32Array())).toBe(true);
    expect(await instance.testOutsideMarkers(maskRule('absent'), 'abc', new Uint32Array())).toBe(false);
  });

  it('checks overlapping suffixes and restarts marker lookup for each keyword', async () => {
    const instance = runner();
    for (const pattern of ['aba', ['aba'], ['ab', 'baba']]) {
      expect(await instance.testOutsideMarkers(maskRule(pattern), 'ababa', Uint32Array.of(0, 3))).toBe(true);
    }
    expect(await instance.testOutsideMarkers(maskRule('\\w+ \\w+'), 'one two three', Uint32Array.of(0, 7))).toBe(true);
    expect(await instance.testOutsideMarkers(maskRule(['right', 'left']), 'left right', Uint32Array.of(0, 4, 5, 10))).toBe(false);
  });

  it('checks used custom replacements for copies of any original hit, including overlaps', async () => {
    const instance = runner();
    const first = { ...maskRule('[A-Z]+'), replacement: '[HIDDEN]' };
    const second = { ...maskRule('ABCDEF'), replacement: '[XABCDEF]' };
    await expect(instance.mask([first, second], 'ABCDEF')).resolves.toEqual([[0, 6, 0]]);
    await expect(instance.mask([second, first], 'ABCDEF')).rejects.toThrow('original match');
    const other = { ...maskRule(['other']), replacement: '[XABCDEF]' };
    await expect(instance.mask([first, other], 'ABCDEF other')).rejects.toThrow('original match');
  });

  it('checks skipped greedy starts without treating shorter non-matches as originals', async () => {
    const instance = runner();
    const check = (pattern: string, text: string, replacement: string) =>
      instance.mask([{ ...maskRule(pattern), replacement }], text);
    for (const pattern of ['[A-Z]{6,}', '(?:[A-Z]){6,}']) {
      await expect(check(pattern, 'XABCDEF', '[ABCDEF]')).rejects.toThrow('original match');
      await expect(check(pattern, 'XABCDEF', '[BCDEF]')).resolves.toEqual([[0, 7, 0]]);
      await expect(check(pattern, 'UVWXYZ', '[ABCDEF]')).resolves.toEqual([[0, 6, 0]]);
    }
    // The final character comes from the suffix after greedy backtracking.
    await expect(check('[A-Z]{3,}EF', 'ABCDEF', 'BCDEF')).rejects.toThrow('original match');
    await expect(check('[A-Z]{3,}EF', 'ABCDEF', 'CDEF')).resolves.toEqual([[0, 6, 0]]);
    await expect(check('\\w+ \\w+', 'one two three', '[e two]')).rejects.toThrow('original match');
    await expect(check('\\d{3,}\\b', '12345', '[345]')).rejects.toThrow('original match');
    const run = 'X'.repeat(24000) + 'ABCDEF';
    await expect(check('[A-Z]{6,}', run, 'ABCDEF')).rejects.toThrow('original match');
    await expect(check('[A-Z]{6,}', run, 'UVWXYZ')).resolves.toEqual([[0, run.length, 0]]);
  });

  it('checks each distinct original against the overrides once, independent of row count', () => {
    const context = createContext({ performance, require: () => ({ parentPort: { on() {} } }) });
    runInContext(REGEX_WORKER_SOURCE, context);
    const comparisons = runInContext(`
      const includes = String.prototype.includes;
      let calls = 0;
      String.prototype.includes = function(...args) {
        calls++;
        return includes.apply(this, args);
      };
      const words = Array.from({ length: 30 }, (_, i) => 'word' + String(i).padStart(2, '0'));
      const ranges = maskRanges(words.map(word => [word]), (words.join(' ') + ' ').repeat(100),
        words.map((_, index) => '[Hidden' + index + ']'));
      [ranges.length, calls];
    `, context);
    expect(comparisons[0]).toBe(3000);
    expect(comparisons[1]).toBeLessThanOrEqual(30 * 30);
  });

  it('verifies dense matches without collecting intervals and stops at the first unprotected match', async () => {
    const instance = runner();
    const text = 'x'.repeat(100_001);
    const rule = maskRule(['x']);
    expect(await instance.testOutsideMarkers(rule, text, Uint32Array.of(0, text.length))).toBe(false);
    expect(await instance.testOutsideMarkers(rule, text, Uint32Array.of(0, text.length - 1))).toBe(true);
    await expect(instance.mask([rule], text)).rejects.toThrow('invalid or excessive mask intervals');
    const slowSuffix = 'x' + 'a'.repeat(32) + '!';
    expect(await instance.testOutsideMarkers(maskRule('x|(a+)+$'), slowSuffix, new Uint32Array())).toBe(true);
  });

  it('bounds the Worker cache by entries and source characters, reuses sources, and leaves oversized sources uncached', () => {
    let dispatch!: (job: unknown) => void;
    const replies: { matched: boolean }[] = [];
    const compile = vi.fn(function (source: string) { return new RegExp(source); });
    const context = createContext({ RegExp: compile, performance,
      require: () => ({ parentPort: { on: (_event: string, listener: typeof dispatch) => { dispatch = listener; },
        postMessage: (reply: { matched: boolean }) => replies.push(reply) } }) });
    runInContext(REGEX_WORKER_SOURCE, context);
    let id = 0;
    const match = (pattern: string, text = pattern) => { dispatch({ id: ++id, pattern, text }); return replies.at(-1)!.matched; };
    expect(match('first')).toBe(true);
    expect(match('first', 'miss')).toBe(false);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(match('replacement', 'first')).toBe(false);
    expect(match('replacement')).toBe(true);
    for (let index = 0; index < REGEX_CACHE_MAX_ENTRIES; index++) match(`item-${index}`);
    expect(runInContext('cache.size', context)).toBe(REGEX_CACHE_MAX_ENTRIES);
    const count = compile.mock.calls.length;
    match('first');
    expect(compile).toHaveBeenCalledTimes(count + 1);
    // Empty alternatives keep native compilation cheap while exercising source budgets.
    for (let index = 0; index < 4; index++) match('|'.repeat(REGEX_CACHE_MAX_SOURCE_CHARS / 3) + index, '');
    expect(runInContext('sourceChars', context)).toBeLessThanOrEqual(REGEX_CACHE_MAX_SOURCE_CHARS);
    expect(runInContext('cache.size', context)).toBeLessThan(REGEX_CACHE_MAX_ENTRIES);
    const oversized = '|'.repeat(REGEX_CACHE_MAX_SOURCE_CHARS + 1);
    const before = runInContext('[cache.size, sourceChars]', context);
    match(oversized, '');
    match(oversized, '');
    expect(runInContext('[cache.size, sourceChars]', context)).toEqual(before);
    expect(compile.mock.calls.filter(([source]) => source === oversized)).toHaveLength(2);
  });

  it('reuses one thread for normal, invalid and subsequent successful matches', async () => {
    const instance = runner();
    await expect(instance.test('hello', 'hello')).resolves.toBe(true);
    const worker = matchingWorker(instance)!;
    expect(worker.threadId).toBeGreaterThan(0);
    await expect(instance.test('hello', 'goodbye')).resolves.toBe(false);
    await expect(instance.test('[', 'x')).rejects.toThrow();
    await expect(instance.test('next', 'next')).resolves.toBe(true);
    expect(matchingWorker(instance)).toBe(worker);
  });

  it('returns execution timing measured inside the matching worker', async () => {
    const onExecuted = vi.fn();
    await expect(runner().test('hello', 'hello', 1_000, onExecuted)).resolves.toBe(true);
    expect(onExecuted).toHaveBeenCalledWith(expect.any(Number));
    expect(onExecuted.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
  });

  it('terminates catastrophic matches and exits each old thread before reusing a replacement', async () => {
    const instance = runner();
    for (let index = 0; index < 3; index += 1) {
      const slow = instance.test('(a+)+$', `${'a'.repeat(32)}!`, 150);
      const rejected = expect(slow).rejects.toBeInstanceOf(ManagedRegexTimeoutError);
      await vi.waitFor(() => expect(matchingWorker(instance)).not.toBeNull());
      const oldWorker = matchingWorker(instance)!;
      await rejected;
      await expect(instance.test('ok', 'ok')).resolves.toBe(true);
      expect(oldWorker.threadId).toBe(-1);
      expect(matchingWorker(instance)).not.toBe(oldWorker);
    }
  });

  it('times out a whole structured plan as one job and recovers for the next plan', async () => {
    const instance = runner();
    const text = `${'a'.repeat(32)}!`;
    const plan = { kind: 'substring' as const, steps: [
      { kind: 'regex' as const, source: 'absent' },
      { kind: 'regex' as const, source: '(a+)+$' },
      { kind: 'literal' as const, text },
    ] };
    await expect(instance.test(plan, text, 150)).rejects.toBeInstanceOf(ManagedRegexTimeoutError);
    await expect(instance.test({ kind: 'substring', steps: [{ kind: 'literal', text }] }, text)).resolves.toBe(true);
  });

  it('rejects a queued match whose deadline elapsed during a slow match', async () => {
    const instance = runner();
    const slow = expect(instance.test('(a+)+$', `${'a'.repeat(32)}!`, 150))
      .rejects.toBeInstanceOf(ManagedRegexTimeoutError);
    await expect(instance.test('abc', 'abc', 1)).rejects.toBeInstanceOf(ManagedRegexTimeoutError);
    await slow;
    await expect(instance.test('abc', 'abc')).resolves.toBe(true);
  });

  it('rejects an active match immediately on unexpected thread exit and recovers queued work', async () => {
    const instance = runner();
    await expect(instance.test('warm', 'warm')).resolves.toBe(true);
    const worker = matchingWorker(instance)!;
    const slow = instance.test('(a+)+$', `${'a'.repeat(32)}!`, 5_000);
    const failed = expect(slow).rejects.toThrow('worker exited');
    await new Promise(resolve => setTimeout(resolve, 40));
    const queued = instance.test('recovered', 'recovered');
    await worker.terminate();
    await failed;
    await expect(queued).resolves.toBe(true);
  });

  it('stops a match waiting for the previous thread to finish terminating', async () => {
    const instance = runner();
    await instance.test('warm', 'warm');
    const worker = matchingWorker(instance)!;
    const terminate = worker.terminate.bind(worker);
    let finishRetirement!: () => void;
    const retirement = new Promise<void>(resolve => { finishRetirement = resolve; });
    vi.spyOn(worker, 'terminate').mockImplementation(async () => {
      const code = await terminate();
      await retirement;
      return code;
    });
    await expect(instance.test('(a+)+$', `${'a'.repeat(32)}!`, 100))
      .rejects.toBeInstanceOf(ManagedRegexTimeoutError);
    const waiting = instance.test('waiting', 'waiting', 5_000);
    const failed = expect(waiting).rejects.toBeInstanceOf(ManagedRegexCancelledError);
    await new Promise(resolve => setTimeout(resolve, 0));
    instance.stop();
    await failed;
    finishRetirement();
    expect(matchingWorker(instance)).toBeNull();
  });

  it('stops active work, terminates the matching thread and refuses subsequent matches', async () => {
    const instance = runner();
    await instance.test('warm', 'warm');
    const worker = matchingWorker(instance)!;
    const slow = instance.test('(a+)+$', `${'a'.repeat(32)}!`, 5_000);
    const failed = expect(slow).rejects.toBeInstanceOf(ManagedRegexCancelledError);
    const queued = expect(instance.test('queued', 'queued', 5_000)).rejects.toBeInstanceOf(ManagedRegexCancelledError);
    await new Promise(resolve => setTimeout(resolve, 40));
    instance.stop();
    await failed;
    await queued;
    await vi.waitFor(() => expect(worker.threadId).toBe(-1));
    expect(matchingWorker(instance)).toBeNull();
    await expect(instance.test('a', 'a')).rejects.toBeInstanceOf(ManagedRegexCancelledError);
  });

  it('reports a failed termination once and refuses to start an overlapping matching thread', async () => {
    const instance = runner();
    await instance.test('warm', 'warm');
    const worker = matchingWorker(instance)!;
    const terminate = worker.terminate.bind(worker);
    const failure = new Error('termination denied');
    const terminateSpy = vi.spyOn(worker, 'terminate').mockRejectedValueOnce(failure);
    try {
      await expect(instance.test('(a+)+$', `${'a'.repeat(32)}!`, 100))
        .rejects.toBeInstanceOf(ManagedRegexTimeoutError);
      await expect(instance.test('next', 'next')).rejects.toThrow('termination denied');
      await expect(instance.test('again', 'again')).rejects.toThrow('termination denied');
      expect(terminateSpy).toHaveBeenCalledOnce();
      expect(matchingWorker(instance)).toBeNull();
      expect(terminationWarning).toHaveBeenCalledOnce();
      expect(terminationWarning).toHaveBeenCalledWith(
        'managed regex worker termination failed; matching will fail open until interceptor restart',
        { error: String(failure) },
      );
    } finally {
      terminateSpy.mockRestore();
      await terminate();
    }
  });
});
