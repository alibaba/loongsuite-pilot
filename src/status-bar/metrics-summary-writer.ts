import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AgentActivityEntry, StatusBarConfig } from '../types/index.js';
import { getTodayDateString, writeTextFileAtomic } from '../utils/fs-utils.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('MetricsSummaryWriter');
const STARTUP_DELAY_MS = 5_000;
const RETENTION_DAYS = 30;
const MAX_SUMMARY_BYTES = 24 * 1024;
const MAX_DAILY_SESSIONS = 4_096;
const MAX_SESSION_ID_LENGTH = 256;
const SESSION_BITMAP_BYTES = 4_096;
const SESSION_BUCKETS = SESSION_BITMAP_BYTES * 8;
const BUDGET_WINDOW_MS = 1_000;
const BUDGET_MS = 5;
const BUDGET_CHECK_EVERY = 16;

const emptyCounts = {
  totalTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalSessions: 0,
  totalRequests: 0,
  totalToolCalls: 0,
  totalEvents: 0,
};

type UsageCounts = typeof emptyCounts;
const countKeys = Object.keys(emptyCounts) as Array<keyof UsageCounts>;

export class MetricsSummaryWriter {
  private readonly summaryPath: string;
  private readonly days = new Map<string, UsageCounts>();
  private readonly sessions = new Set<string>();
  private readonly sessionBitmap = Buffer.alloc(SESSION_BITMAP_BYTES);
  private sessionDay = '';
  private occupiedSessionBuckets = 0;
  private sessionBaseline = 0;
  private summaryDay = '';
  private dirty = true;
  private restored = false;
  private budgetWindow = -1;
  private budgetRemaining = BUDGET_MS;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private refreshPromise?: Promise<void>;
  private stopped = false;

  constructor(
    dataDir: string,
    private readonly config: StatusBarConfig,
    private readonly packageVersion: string,
  ) {
    this.summaryPath = join(dataDir, 'logs', 'metrics-summary.json');
  }

  start(): void {
    this.stopped = false;
    this.startupTimer = setTimeout(() => {
      void this.refresh();
      this.intervalTimer = setInterval(() => void this.refresh(), this.config.metricsSummaryIntervalMs);
    }, STARTUP_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.startupTimer);
    clearInterval(this.intervalTimer);
    await this.refreshPromise;
    await this.flushSummary();
  }

  observeEntries(entries: readonly AgentActivityEntry[]): void {
    if (this.stopped || entries.length === 0) return;

    const started = performance.now();
    const window = Math.floor(started / BUDGET_WINDOW_MS);
    if (window !== this.budgetWindow) {
      this.budgetWindow = window;
      this.budgetRemaining = BUDGET_MS;
    }
    if (this.budgetRemaining <= 0) return;

    const deadline = started + this.budgetRemaining;
    try {
      const today = getTodayDateString();
      if (this.sessionDay !== today) {
        this.setSessionDay(today);
        this.keepRecentDays(daysEndingAt(today));
      }
      const counts = this.countsForDay(today);
      this.dirty = true;

      // Charge all batches against the same budget. Checking in small groups
      // bounds the work past the deadline without reading the clock per event.
      for (let i = 0; i < entries.length; i++) {
        if (i % BUDGET_CHECK_EVERY === 0 && performance.now() >= deadline) break;
        this.countEntry(entries[i], counts);
      }
    } finally {
      this.budgetRemaining -= performance.now() - started;
    }
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    return this.flushSummary();
  }

  private flushSummary(): Promise<void> {
    this.refreshPromise ??= this.writeSummary()
      .catch(error => {
        this.dirty = true;
        logger.warn('metrics summary write failed', { error: String(error) });
      })
      .finally(() => { this.refreshPromise = undefined; });
    return this.refreshPromise;
  }

  private countsForDay(day: string): UsageCounts {
    let counts = this.days.get(day);
    if (!counts) {
      counts = { ...emptyCounts };
      this.days.set(day, counts);
    }
    return counts;
  }

  private keepRecentDays(dates: readonly string[]): void {
    for (const day of this.days.keys()) {
      if (day < dates[0] || day > dates[dates.length - 1]) this.days.delete(day);
    }
  }

  private setSessionDay(day: string): void {
    if (this.sessionDay === day) return;
    this.sessionDay = day;
    this.sessions.clear();
    this.sessionBitmap.fill(0);
    this.occupiedSessionBuckets = 0;
    this.sessionBaseline = this.days.get(day)?.totalSessions ?? 0;
  }

  private countSession(session: string, counts: UsageCounts): void {
    if (counts.totalSessions >= MAX_DAILY_SESSIONS || this.sessions.size >= MAX_DAILY_SESSIONS
      || this.sessions.has(session)) return;
    this.sessions.add(session);

    const bucket = createHash('sha256').update(this.sessionDay).update(session).digest().readUInt32LE() % SESSION_BUCKETS;
    const index = bucket >>> 3;
    const bit = 1 << (bucket & 7);
    if (!(this.sessionBitmap[index] & bit)) {
      this.sessionBitmap[index] |= bit;
      this.occupiedSessionBuckets++;
      counts.totalSessions = this.sessionTotal();
    }
  }

  private sessionTotal(): number {
    return this.sessionBaseline + Math.min(
      Math.max(0, MAX_DAILY_SESSIONS - this.sessionBaseline),
      estimateSessions(this.occupiedSessionBuckets),
    );
  }

  private countEntry(entry: AgentActivityEntry, counts: UsageCounts): void {
    counts.totalEvents++;
    const session = entry['gen_ai.session.id'];
    if (typeof session === 'string' && session.length > 0 && session.length <= MAX_SESSION_ID_LENGTH) {
      this.countSession(session, counts);
    }

    switch (entry['event.name']) {
      case 'llm.request':
      case 'gen_ai.model.request':
        counts.totalRequests++;
        break;
      case 'tool.call':
      case 'gen_ai.tool.call':
        counts.totalToolCalls++;
        break;
      case 'llm.response':
      case 'gen_ai.model.response': {
        const input = asCount(entry['gen_ai.usage.input_tokens']);
        const output = asCount(entry['gen_ai.usage.output_tokens']);
        counts.inputTokens += input;
        counts.outputTokens += output;
        counts.cacheReadTokens += asCount(entry['gen_ai.usage.cache_read.input_tokens']);
        counts.cacheCreationTokens += asCount(entry['gen_ai.usage.cache_creation.input_tokens']);
        // Cache read and creation are already included in the input count.
        counts.totalTokens += asCount(entry['gen_ai.usage.total_tokens']) || input + output;
        break;
      }
    }
  }

  private async writeSummary(): Promise<void> {
    if (!this.restored) {
      await this.restore();
      this.restored = true;
    }

    const today = getTodayDateString();
    if (!this.dirty && this.summaryDay === today) return;

    const dates = daysEndingAt(today);
    this.keepRecentDays(dates);
    const summary = {
      version: 1,
      generatedAt: new Date().toISOString(),
      packageVersion: this.packageVersion,
      ranges: {
        today: this.range([today]),
        sevenDays: this.range(dates.slice(-7)),
        thirtyDays: this.range(dates),
      },
      dailyTokens: dates.map(day => ({ day, value: this.days.get(day)?.totalTokens ?? 0 })),
      dailySessions: dates.map(day => ({ day, value: this.days.get(day)?.totalSessions ?? 0 })),
      // Restore the counters directly from this single file on the next start.
      dailyUsage: Object.fromEntries(this.days),
      // Keep only the active day's approximate distinct-count bitmap.
      sessionSketch: this.sessionDay === today && this.occupiedSessionBuckets > 0
        ? { day: today, bits: this.sessionBitmap.toString('base64') }
        : undefined,
    };

    // Serialize before the first write await. Events arriving while the write
    // is pending mark the next snapshot dirty.
    const json = JSON.stringify(summary);
    this.dirty = false;
    await writeTextFileAtomic(this.summaryPath, json, { mode: 0o600 });
    this.summaryDay = today;
  }

  private async restore(): Promise<void> {
    try {
      const file = await open(this.summaryPath, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_SUMMARY_BYTES) return;
        const buffer = Buffer.alloc(MAX_SUMMARY_BYTES + 1);
        const { bytesRead } = await file.read(buffer);
        if (bytesRead > MAX_SUMMARY_BYTES) return;
        const snapshot = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as {
          dailyUsage?: Record<string, Partial<UsageCounts>>;
          sessionSketch?: { day?: string; bits?: string };
        } | null;
        const today = getTodayDateString();
        for (const day of daysEndingAt(today)) {
          const saved = snapshot?.dailyUsage?.[day];
          if (!saved || typeof saved !== 'object') continue;
          const counts = this.countsForDay(day);
          if (day === today) {
            const bits = snapshot?.sessionSketch?.day === day ? snapshot.sessionSketch.bits : undefined;
            this.restoreSessions(day, asCount(saved.totalSessions), bits);
          }
          for (const key of countKeys) {
            if (day !== today || key !== 'totalSessions') counts[key] += asCount(saved[key]);
          }
        }
      } finally {
        await file.close();
      }
    } catch {
      // A fresh install or an unreadable snapshot starts with current events.
    }
  }

  private restoreSessions(day: string, savedTotal: number, bits: unknown): void {
    this.setSessionDay(day);
    let savedOccupied = 0;
    if (typeof bits === 'string' && bits.length === Math.ceil(SESSION_BITMAP_BYTES / 3) * 4) {
      const saved = Buffer.from(bits, 'base64');
      if (saved.length === SESSION_BITMAP_BYTES) {
        this.occupiedSessionBuckets = 0;
        for (let i = 0; i < saved.length; i++) {
          savedOccupied += countSetBits(saved[i]);
          this.sessionBitmap[i] |= saved[i];
          this.occupiedSessionBuckets += countSetBits(this.sessionBitmap[i]);
        }
      }
    }
    // Preserve totals from older snapshots without a bitmap. New snapshots
    // merge the bitmaps so a session observed before restore is counted once.
    this.sessionBaseline += Math.max(0, savedTotal - estimateSessions(savedOccupied));
    this.countsForDay(day).totalSessions = this.sessionTotal();
  }

  private range(dates: readonly string[]) {
    const counts = { ...emptyCounts };
    for (const day of dates) {
      const daily = this.days.get(day);
      if (daily) for (const key of countKeys) counts[key] += daily[key];
    }
    // Preserve the shape read by existing menu bar, dashboard and CLI clients.
    return { ...counts, modelShares: [], agentShares: [], providerShares: [], repoShares: [] };
  }
}

function estimateSessions(occupied: number): number {
  return Math.round(-SESSION_BUCKETS * Math.log1p(-occupied / SESSION_BUCKETS));
}

function countSetBits(byte: number): number {
  let count = 0;
  for (; byte !== 0; byte &= byte - 1) count++;
  return count;
}

function asCount(value: unknown): number {
  // Canonical entries use numbers. Some adapters provide numeric strings.
  const numeric = typeof value === 'string' && value.length <= 16 ? Number(value) : value;
  return typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

function daysEndingAt(today: string): string[] {
  const date = new Date(today + 'T00:00:00');
  const days: string[] = [];
  for (let i = 0; i < RETENTION_DAYS; i++) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    days.push(`${year}-${month}-${day}`);
    date.setDate(date.getDate() - 1);
  }
  return days.reverse();
}
