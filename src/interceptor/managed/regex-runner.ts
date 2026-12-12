import { Worker } from 'node:worker_threads';
import { createLogger } from '../../utils/logger.js';
import type { SubstringMatchPlan } from './config.js';

const logger = createLogger('ManagedRegexRunner');

/** A separate Worker keeps RegExp backtracking off the HTTP event loop and can be terminated on timeout. */
export const MANAGED_REGEX_TIMEOUT_MS = 200;
export const MANAGED_REGEX_SLOW_MS = 50;

export const REGEX_CACHE_MAX_ENTRIES = 128;
export const REGEX_CACHE_MAX_SOURCE_CHARS = 1024 * 1024;

export const REGEX_WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const cache = new Map();
let sourceChars = 0;
function compiled(pattern) {
  let regex = cache.get(pattern);
  if (regex) {
    cache.delete(pattern);
    cache.set(pattern, regex);
    return regex;
  }
  regex = new RegExp(pattern);
  if (pattern.length > ${REGEX_CACHE_MAX_SOURCE_CHARS}) return regex;
  while (cache.size >= ${REGEX_CACHE_MAX_ENTRIES} || sourceChars + pattern.length > ${REGEX_CACHE_MAX_SOURCE_CHARS}) {
    const oldest = cache.keys().next().value;
    sourceChars -= oldest.length;
    cache.delete(oldest);
  }
  cache.set(pattern, regex);
  sourceChars += pattern.length;
  return regex;
}
function matches(pattern, text) {
  if (typeof pattern === 'string') return compiled(pattern).test(text);
  // The whole plan is one job: every step shares the caller's one timer.
  for (const step of pattern.steps) {
    if (step.kind === 'literal' ? text.includes(step.text) : compiled(step.source).test(text)) return true;
  }
  return false;
}
function replaceText(pattern, text, replacement) {
  // Collect intervals against the original string so overlapping literals are
  // fully covered, and replacements are never scanned again within this rule.
  const intervals = [];
  const add = (start, end) => {
    if (--intervalBudget < 0) throw new Error('redaction match limit exceeded');
    intervals.push([start, end]);
  };
  if (typeof pattern === 'string') {
    const regex = new RegExp(pattern, 'g');
    let match;
    while ((match = regex.exec(text))) {
      add(match.index, match.index + match[0].length);
      if (match[0].length === 0) regex.lastIndex += 1;
    }
  } else {
    for (const literal of pattern) {
      let from = 0;
      while (from <= text.length) {
        const index = text.indexOf(literal, from);
        if (index < 0) break;
        add(index, index + literal.length);
        from = index + 1;
      }
    }
  }
  intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const interval of intervals) {
    const previous = merged[merged.length - 1];
    if (previous && interval[0] < previous[1]) previous[1] = Math.max(previous[1], interval[1]);
    else merged.push(interval);
  }
  let output = '', offset = 0;
  const append = value => {
    if (value.length > charBudget) throw new Error('redaction output limit exceeded');
    charBudget -= value.length;
    output += value;
  };
  for (const [start, end] of merged) {
    append(text.slice(offset, start));
    append(replacement);
    offset = end;
  }
  append(text.slice(offset));
  return output;
}
let intervalBudget = 0, charBudget = 0;
function redact(pattern, value, replacement, depth = 0) {
  if (depth > 32) throw new Error('redaction content exceeds maximum depth');
  if (typeof value === 'string') return replaceText(pattern, value, replacement);
  if (Array.isArray(value)) return value.map(child => redact(pattern, child, replacement, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, redact(pattern, child, replacement, depth + 1)]));
  return value;
}
parentPort.on('message', (job) => {
  try {
    const started = performance.now();
    intervalBudget = 100000;
    charBudget = 2 * 1024 * 1024;
    const result = job.redact
      ? { redacted: redact(job.pattern, job.value, job.replacement) }
      : { matched: matches(job.pattern, job.text) };
    if (job.redact && JSON.stringify(result).length > 2 * 1024 * 1024) throw new Error('redaction output limit exceeded');
    parentPort.postMessage({ id: job.id, ...result, executionMs: performance.now() - started });
  } catch (err) {
    parentPort.postMessage({ id: job.id, error: err instanceof Error ? err.message : String(err) });
  }
});
`;

export class ManagedRegexTimeoutError extends Error {
  constructor() {
    super('managed regex timed out');
    this.name = 'ManagedRegexTimeoutError';
  }
}

/** Normal shutdown cancels matching work without reporting a worker fault. */
export class ManagedRegexCancelledError extends Error {
  constructor() {
    super('managed regex runner stopped');
    this.name = 'ManagedRegexCancelledError';
  }
}

interface RegexReply {
  id?: number;
  matched?: boolean;
  error?: string;
  executionMs?: number;
  redacted?: unknown;
}

/** One reused matching thread, owned and timed by the interceptor Worker. */
export class ManagedRegexRunner {
  private worker: Worker | null = null;
  private pending: { worker: Worker | null; reject: (error: Error) => void } | null = null;
  private retiring: Promise<void> = Promise.resolve();
  private seq = 0;
  private stopped = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly timeoutMs = MANAGED_REGEX_TIMEOUT_MS) {}

  test(pattern: string | SubstringMatchPlan, text: string, timeoutMs = this.timeoutMs, onExecuted?: (executionMs: number) => void): Promise<boolean> {
    return this.enqueue({ pattern, text }, timeoutMs, onExecuted).then(reply => reply.matched === true);
  }

  redact(pattern: string | readonly string[], value: unknown, replacement: string, timeoutMs = this.timeoutMs): Promise<unknown> {
    return this.enqueue({ pattern, value, replacement, redact: true }, timeoutMs).then(reply => reply.redacted);
  }

  private enqueue(job: Record<string, unknown>, timeoutMs: number, onExecuted?: (executionMs: number) => void): Promise<RegexReply> {
    if (this.stopped) return Promise.reject(new ManagedRegexCancelledError());
    // Queue and replacement-thread startup time both count against the request.
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const run = this.tail.then(() => {
      if (this.stopped) return Promise.reject(new ManagedRegexCancelledError());
      const remaining = deadline - Date.now();
      if (remaining <= 0) return Promise.reject(new ManagedRegexTimeoutError());
      return this.runOne(job, remaining, onExecuted);
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  stop(): void {
    this.stopped = true;
    this.pending?.reject(new ManagedRegexCancelledError());
    if (this.worker) this.retire(this.worker);
  }

  private runOne(job: Record<string, unknown>, timeoutMs: number, onExecuted?: (executionMs: number) => void): Promise<RegexReply> {
    return new Promise((resolve, reject) => {
      let worker: Worker | null = null;
      let settled = false;
      const id = ++this.seq;
      const finish = (error?: Error, reply?: RegexReply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker?.off('message', onMessage);
        if (this.pending === pending) this.pending = null;
        if (error) reject(error); else resolve(reply!);
      };
      const onMessage = (reply: RegexReply) => {
        if (reply.id !== id) return;
        if (typeof reply.executionMs === 'number') {
          try { onExecuted?.(reply.executionMs); } catch { /* Monitoring cannot change a match. */ }
        }
        finish(reply.error ? new Error(reply.error) : undefined, reply);
      };
      const timer = setTimeout(() => {
        finish(new ManagedRegexTimeoutError());
        if (worker) this.retire(worker);
      }, Math.max(1, timeoutMs));

      const pending = { worker: null as Worker | null, reject: (error: Error) => finish(error) };
      this.pending = pending;
      void this.ensure(() => settled).then(current => {
        if (!current || settled) return;
        worker = current;
        pending.worker = worker;
        worker.on('message', onMessage);
        // Adding a message listener refs the port, so unref only afterwards.
        worker.unref();
        try { worker.postMessage({ id, ...job }); }
        catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
          this.retire(worker);
        }
      }).catch(error => finish(error instanceof Error ? error : new Error(String(error))));
    });
  }

  private async ensure(cancelled: () => boolean): Promise<Worker | null> {
    // Await exit before creating a replacement, even when the previous request
    // has already failed open. Repeated timeouts cannot accumulate threads.
    await this.retiring;
    if (cancelled() || this.stopped) return null;
    if (this.worker) return this.worker;
    const worker = new Worker(REGEX_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      env: {},
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on('error', error => {
      if (this.pending?.worker === worker) this.pending.reject(error);
      this.retire(worker);
    });
    worker.on('exit', code => {
      if (this.worker === worker) this.worker = null;
      if (this.pending?.worker === worker) {
        this.pending.reject(new Error(`managed regex worker exited with ${code}`));
      }
    });
    this.worker = worker;
    worker.unref();
    return worker;
  }

  private retire(worker: Worker): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.retiring = worker.terminate().then(() => undefined);
    // A failed termination must not permit a second matching thread to start.
    void this.retiring.catch(error => {
      logger.warn('managed regex worker termination failed; matching will fail open until interceptor restart', {
        error: String(error),
      });
    });
  }
}
