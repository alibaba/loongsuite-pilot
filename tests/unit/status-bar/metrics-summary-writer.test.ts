import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDir, cleanupTempDir } from '../../helpers/fixture-builder.js';
import { buildAgentActivityEntry } from '../../../src/normalization/entry-builder.js';
import { MetricsSummaryWriter } from '../../../src/status-bar/metrics-summary-writer.js';

vi.mock('node:perf_hooks', () => ({ performance: { now: vi.fn() } }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});
vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

const config = { enabled: false, metricsSummaryIntervalMs: 60_000, runtimeRefreshIntervalMs: 30_000 };

describe('MetricsSummaryWriter', () => {
  let dataDir: string;
  let summaryPath: string;
  let writer: MetricsSummaryWriter;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 2, 12));
    vi.mocked(performance.now).mockReset().mockReturnValue(0);
    dataDir = await createTempDir('metrics-summary-test-');
    summaryPath = join(dataDir, 'logs', 'metrics-summary.json');
    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
  });

  afterEach(async () => {
    await writer.stop();
    vi.useRealTimers();
    await cleanupTempDir(dataDir);
  });

  async function readSummary() {
    return JSON.parse(await fs.readFile(summaryPath, 'utf8'));
  }

  it('writes only aggregate counts from collected entries when JSONL is absent', async () => {
    writer.observeEntries([
      buildAgentActivityEntry({ 'event.name': 'llm.request', 'session.id': 'local-only-id' }),
      buildAgentActivityEntry({
        'event.name': 'llm.response',
        'session.id': 'local-only-id',
        'agent.type': 'local-only-agent',
        'request.model': 'local-only-model',
        'input.messages': 'local-only-content',
        'workspace.path': '/local-only-directory',
        'git.repo': 'local-only-repo',
        'usage.input_tokens': 800,
        'usage.output_tokens': 200,
        'usage.cache_read_tokens': 400,
        'usage.cache_write_tokens': 100,
      }),
      buildAgentActivityEntry({
        'event.name': 'tool.call',
        'session.id': 'local-only-id',
        'tool.arguments': 'local-only-arguments',
      }),
    ]);

    await writer.refresh();

    const text = await fs.readFile(summaryPath, 'utf8');
    expect(text).not.toContain('local-only');
    expect((await fs.readdir(join(dataDir, 'logs')))).toEqual(['metrics-summary.json']);
    expect(await readSummary()).toMatchObject({
      version: 1,
      packageVersion: '1.21.0-test',
      ranges: {
        today: {
          totalTokens: 1000, inputTokens: 800, outputTokens: 200, cacheReadTokens: 400, cacheCreationTokens: 100,
          totalSessions: 1, totalRequests: 1, totalToolCalls: 1, totalEvents: 3, repoShares: [],
        },
        sevenDays: { totalTokens: 1000 },
        thirtyDays: { totalTokens: 1000 },
      },
    });
    if (process.platform !== 'win32') expect((await fs.stat(summaryPath)).mode & 0o777).toBe(0o600);
  });

  it('charges every batch against one budget and resumes in the next window', async () => {
    vi.mocked(performance.now).mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(6);
    const entry = buildAgentActivityEntry({ 'event.name': 'llm.request' });
    writer.observeEntries(Array.from({ length: 100_000 }, () => entry));
    writer.observeEntries([entry]);

    vi.mocked(performance.now).mockReturnValue(1_000);
    writer.observeEntries([entry]);
    await writer.refresh();

    expect((await readSummary()).ranges.today.totalRequests).toBe(17);
  });

  it('persists events recorded after the last periodic refresh on normal stop', async () => {
    const request = buildAgentActivityEntry({ 'event.name': 'llm.request' });
    writer.observeEntries([request]);
    await writer.refresh();
    writer.observeEntries([request]);

    await writer.stop();

    expect((await readSummary()).ranges.today.totalRequests).toBe(2);
  });

  it('deduplicates sessions across same-day restarts, including events seen before restoring', async () => {
    const repeated = buildAgentActivityEntry({ 'event.name': 'llm.request', 'session.id': 'private-repeated-session' });
    const newSession = buildAgentActivityEntry({ 'event.name': 'llm.request', 'session.id': 'private-new-session' });
    writer.observeEntries([repeated]);
    await writer.stop();

    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
    writer.observeEntries([repeated, newSession]);
    await writer.refresh();
    writer.observeEntries([repeated]);
    await writer.stop();

    const text = await fs.readFile(summaryPath, 'utf8');
    expect(text).not.toContain('private-');
    expect(JSON.parse(text).ranges.today).toMatchObject({ totalRequests: 4, totalSessions: 2 });

    vi.setSystemTime(new Date(2026, 11, 3, 12));
    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
    writer.observeEntries([repeated]);
    await writer.refresh();
    const nextDay = await readSummary();
    expect(nextDay.sessionSketch.day).toBe('2026-12-03');
    expect(nextDay.ranges.today.totalSessions).toBe(1);
    expect(nextDay.ranges.sevenDays.totalSessions).toBe(3);
  });

  it.each([false, true])('merges the previous day on first restore after midnight (new day observed: %s)', async observedNextDay => {
    vi.setSystemTime(new Date(2026, 11, 2, 23, 59, 58));
    const request = buildAgentActivityEntry({ 'event.name': 'llm.request', 'session.id': 'active-session' });
    writer.observeEntries([request]);
    await writer.stop();

    vi.setSystemTime(new Date(2026, 11, 2, 23, 59, 59));
    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
    writer.observeEntries([request]);
    vi.setSystemTime(new Date(2026, 11, 3, 0, 0, 1));
    if (observedNextDay) writer.observeEntries([request]);
    await writer.refresh();

    const summary = await readSummary();
    expect(summary.dailyUsage['2026-12-02']).toMatchObject({ totalSessions: 1, totalRequests: 2 });
    expect(summary.ranges.today.totalSessions).toBe(observedNextDay ? 1 : 0);
  });

  it('keeps the previous snapshot and pending counts when a restore read fails temporarily', async () => {
    const request = buildAgentActivityEntry({ 'event.name': 'llm.request', 'session.id': 'active-session' });
    writer.observeEntries([request, request, request]);
    await writer.stop();
    const saved = await fs.readFile(summaryPath, 'utf8');

    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
    writer.observeEntries([request]);
    vi.mocked(fs.open).mockRejectedValueOnce(Object.assign(new Error('temporary read failure'), { code: 'EIO' }));
    await writer.refresh();
    expect(await fs.readFile(summaryPath, 'utf8')).toBe(saved);

    await writer.refresh();
    expect((await readSummary()).ranges.today).toMatchObject({ totalRequests: 4, totalSessions: 1 });
  });

  it('restores saved totals, keeps new in-memory counts and expires days outside the window', async () => {
    const response = buildAgentActivityEntry({ 'event.name': 'llm.response', 'usage.total_tokens': 50 });
    for (let offset = 30; offset >= 0; offset--) {
      vi.setSystemTime(new Date(2026, 11, 2 - offset, 12));
      writer.observeEntries([response]);
    }
    await writer.refresh();

    writer = new MetricsSummaryWriter(dataDir, config, '1.21.0-test');
    writer.observeEntries([response]);
    await writer.refresh();
    const restored = await readSummary();
    expect(Object.keys(restored.dailyUsage)).toHaveLength(30);
    expect(restored.ranges.today.totalTokens).toBe(100);
    expect(restored.ranges.thirtyDays.totalTokens).toBe(1_550);
    expect((await fs.stat(summaryPath)).size).toBeLessThan(10 * 1024);

    vi.setSystemTime(new Date(2026, 11, 3, 12));
    await writer.refresh();
    const rolled = await readSummary();
    expect(rolled.ranges.today.totalTokens).toBe(0);
    expect(rolled.ranges.thirtyDays.totalTokens).toBe(1_500);
  });

  it('starts at the cutover when an old JSONL-derived summary exists', async () => {
    await fs.mkdir(join(dataDir, 'logs', 'output'), { recursive: true });
    await fs.writeFile(summaryPath, JSON.stringify({ version: 1, ranges: { today: { totalTokens: 100 } } }));
    const legacyLog = join(dataDir, 'logs', 'output', 'claude-code-2026-12-02.jsonl');
    await fs.writeFile(legacyLog, '{"event.name":"llm.response","gen_ai.usage.total_tokens":"100"}\n');
    writer.observeEntries([buildAgentActivityEntry({ 'event.name': 'llm.response', 'usage.total_tokens': 50 })]);
    await writer.refresh();
    expect((await readSummary()).ranges.today.totalTokens).toBe(50);
    expect(await fs.stat(legacyLog)).toBeDefined();
  });

  it('recovers from an unavailable summary destination on a later flush', async () => {
    await fs.mkdir(summaryPath, { recursive: true });
    writer.observeEntries([buildAgentActivityEntry({ 'event.name': 'llm.request' })]);
    await expect(writer.refresh()).resolves.toBeUndefined();
    await fs.rmdir(summaryPath);
    await writer.refresh();
    expect((await readSummary()).ranges.today.totalRequests).toBe(1);
  });
});
