import { Worker } from 'node:worker_threads';
import { createLogger } from '../../utils/logger.js';
import type { ManagedPatternRule, SubstringMatchPlan } from './config.js';

const logger = createLogger('ManagedRegexRunner');

/** A separate Worker keeps RegExp backtracking off the HTTP event loop and can be terminated on timeout. */
export const MANAGED_REGEX_TIMEOUT_MS = 200;
export const MANAGED_REGEX_SLOW_MS = 50;

export const REGEX_CACHE_MAX_ENTRIES = 128;
export const REGEX_CACHE_MAX_SOURCE_CHARS = 1024 * 1024;

export const REGEX_WORKER_SOURCE = String.raw`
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
// A greedy, unbounded run of one character class tries the same suffix
// positions in descending order from any start inside the run. Starting
// later only removes possibilities, so it cannot extend a successful match.
// Exclude lazy or bounded prefixes, leading groups and alternative branches.
function leadingRun(pattern) {
  const prefix = /^(?:\[(?:\\.|[^\\\]])+\]|\\[dDsSwW]|[\w.])(?:\+|\{[1-9]\d*,\})(?!\?)/.exec(pattern);
  if (!prefix || pattern.includes('|', prefix[0].length)) return null;
  return new RegExp(prefix[0], 'y');
}
// Both masking and verification must see overlaps. The visitor can stop
// immediately, so checking the final output never needs to collect intervals.
function someMaskMatch(pattern, text, visit) {
  if (typeof pattern === 'string') {
    const regex = new RegExp(pattern, 'g');
    const run = leadingRun(pattern);
    let match;
    while ((match = regex.exec(text))) {
      const end = regex.lastIndex;
      let next = match.index + 1;
      if (run) {
        run.lastIndex = match.index;
        // The rest of the match can still overlap the next one.
        if (run.test(text)) next = Math.min(end, run.lastIndex);
      }
      if (visit(match.index, end, next)) return true;
      // Adjacent matches can share a delimiter.
      regex.lastIndex = next;
    }
  } else {
    for (const literal of pattern) {
      let index = text.indexOf(literal);
      while (index >= 0) {
        if (visit(index, index + literal.length)) return true;
        index = text.indexOf(literal, index + 1);
      }
    }
  }
  return false;
}
// Within a skipped greedy prefix, moving the start forward only removes
// backtracking choices. All successful starts end at the same offset, so the
// shortest hit is contained in every longer hit. Probe starts in the original
// text to preserve anchors and boundaries, bounded by the longest override.
function shortestHitStart(regex, text, start, end, next, longest) {
  let low = Math.max(start + 1, end - longest);
  let high = next - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    regex.lastIndex = mid;
    if (regex.test(text)) {
      start = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return start;
}
// Return indices, never a copy of a potentially large replacement per match.
function maskRanges(patterns, text, replacements) {
  const ranges = [];
  for (const [rule, pattern] of patterns.entries()) {
    someMaskMatch(pattern, text, (start, end, next = start + 1) => {
      if (end === start || ranges.length >= 100000) throw new Error('invalid or excessive mask intervals');
      ranges.push([start, end, rule, next]);
    });
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1] || a[2] - b[2]);
  const merged = [];
  const overrides = new Set();
  let longest = 0;
  for (let i = 0; i < ranges.length;) {
    let [start, end, owner] = ranges[i++];
    // Cover the union once. The first explicit replacement in rule order wins.
    while (i < ranges.length && ranges[i][0] < end) {
      const [, until, rule] = ranges[i++];
      end = Math.max(end, until);
      if (replacements[rule] !== undefined && (replacements[owner] === undefined || rule < owner)) owner = rule;
    }
    merged.push([start, end, owner]);
    const replacement = replacements[owner];
    if (replacement) {
      overrides.add(replacement);
      longest = Math.max(longest, replacement.length);
    }
  }
  // Check only literal overrides actually used. A prefix/suffix may change how
  // the regex matches while still copying an original hit into the marker.
  if (longest) {
    const checked = new Set();
    const sticky = [];
    for (const [start, end, rule, next] of ranges) {
      let from = start;
      if (next > start + 1) {
        const regex = sticky[rule] ??= new RegExp(patterns[rule], 'y');
        from = shortestHitStart(regex, text, start, end, next, longest);
      }
      if (end - from > longest) continue;
      const original = text.slice(from, end);
      if (checked.has(original)) continue;
      checked.add(original);
      for (const replacement of overrides) {
        if (replacement.includes(original)) throw new Error('mask replacement contains an original match');
      }
    }
  }
  return merged;
}
function matchesOutsideMarkers(pattern, text, markers) {
  let marker = 0;
  return someMaskMatch(pattern, text, (start, end) => {
    if (start === end || !markers.length) return true;
    // Each literal restarts at the beginning of the text. Find the first
    // marker ending after start, reusing the current one for nearby hits.
    if (start < markers[marker] || start >= markers[marker + 1]) {
      let low = 0, high = markers.length / 2;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (markers[mid * 2 + 1] <= start) low = mid + 1;
        else high = mid;
      }
      marker = low * 2;
    }
    return marker >= markers.length || start < markers[marker] || end > markers[marker + 1];
  });
}
parentPort.on('message', (job) => {
  try {
    const started = performance.now();
    const result = job.patterns
      ? { ranges: maskRanges(job.patterns, job.text, job.replacements) }
      : { matched: job.markers
        ? matchesOutsideMarkers(job.pattern, job.text, job.markers)
        : matches(job.pattern, job.text) };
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

export type MaskInterval = [start: number, end: number, rule: number];

interface RegexReply {
  id?: number;
  matched?: boolean;
  error?: string;
  executionMs?: number;
  ranges?: MaskInterval[];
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

  /** Markers are sorted, disjoint [start, end) pairs of UTF-16 offsets in text. */
  testOutsideMarkers(
    rule: ManagedPatternRule,
    text: string,
    markers: Uint32Array,
    timeoutMs = this.timeoutMs,
  ): Promise<boolean> {
    const pattern = rule.match === 'regex' ? rule.pattern : rule.keywords;
    return this.enqueue({ pattern, text, markers }, timeoutMs).then(reply => reply.matched === true);
  }

  async mask(rules: readonly ManagedPatternRule[], text: string, timeoutMs = this.timeoutMs): Promise<MaskInterval[]> {
    const patterns = rules.map(rule => rule.match === 'regex' ? rule.pattern : rule.keywords);
    const replacements = rules.map(rule => rule.replacement);
    const { ranges } = await this.enqueue({ patterns, text, replacements }, timeoutMs);
    if (!ranges?.length) throw new Error('missing mask intervals');
    return ranges;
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
