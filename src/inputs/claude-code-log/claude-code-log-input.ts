import { Worker } from 'node:worker_threads';
import { readdir, readFile, stat, lstat } from 'node:fs/promises';
import path from 'node:path';
import { ClientType } from '../../types/index.js';
import { ClaudeNativeOtlp, nativeEndpoint } from './native-otlp.js';
import type { AgentActivityEntry, InputState } from '../../types/index.js';
import { BaseHookInput, type HookInputOptions } from '../base/base-hook-input.js';
import { resolveHome, directoryExists } from '../../utils/fs-utils.js';
import { transformHookRecord } from '../base/hook-record-transform.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';

const IDLE_WORKER_MS = 30_000;
const DRAIN_TIMEOUT_MS = 20_000;

interface ClaudeCodeLogOptions extends Partial<HookInputOptions> {
  stateStore: HookInputOptions['stateStore'];
  dataDir?: string;
  nativeOtlpEndpoint?: string;
}

export class ClaudeCodeLogInput extends BaseHookInput {
  readonly id = 'claude-code-log';
  readonly agentType = ClientType.ClaudeCliHook;

  constructor(opts: ClaudeCodeLogOptions) {
    super({
      stateStore: opts.stateStore,
      logDir: opts.logDir ?? path.join(opts.dataDir ?? resolveHome('~/.loongsuite-pilot'), 'logs', 'claude-code'),
      logPrefix: opts.logPrefix ?? 'claude-code',
      pollIntervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    });
    this.endpoint = nativeEndpoint(opts.nativeOtlpEndpoint);
    if (opts.nativeOtlpEndpoint && !this.endpoint) this.logger.warn('Invalid Claude native OTLP loopback endpoint');
    this.dataDir = opts.dataDir ?? resolveHome('~/.loongsuite-pilot');
  }

  private readonly endpoint: ReturnType<typeof nativeEndpoint>;
  private native?: ClaudeNativeOtlp;
  get nativeEnabled(): boolean { return !!this.endpoint; }

  protected override async onStart(): Promise<void> {
    await super.onStart();
    if (!this.endpoint) return;
    const native = new ClaudeNativeOtlp();
    try {
      await native.start(this.endpoint);
      this.native = native;
    } catch {
      await native.stop();
      this.logger.warn('Claude native OTLP unavailable, continuing with transcript collection');
    }
  }

  protected override async prepareHookBatch(entries: AgentActivityEntry[], state: InputState) {
    if (!this.native) return {};
    return this.native.join(entries, state.extra);
  }

  private readonly dataDir: string;
  private nextDrainWarningAt = 0;

  static pendingStopsDir(dataDir: string): string {
    return path.join(dataDir, 'state', 'claude-code', 'pending-stops');
  }

  static async checkAvailability(): Promise<boolean> {
    for (const dir of ClaudeCodeLogInput.getWatchPaths()) {
      if (await directoryExists(dir)) return true;
    }
    return false;
  }

  static getWatchPaths(): string[] {
    const dataDir = resolveHome('~/.loongsuite-pilot');
    return [path.join(dataDir, 'logs', 'claude-code'), ClaudeCodeLogInput.pendingStopsDir(dataDir)];
  }

  // One serial worker per active input. Isolate synchronous JSON parsing from
  // collector timers without starting another Node process for every append.
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private readonly locators = new Map<string, {
    version: string; transcriptPath: string; stamp?: string; checkedAt: number; completionPath?: string;
  }>();

  private async releaseWorker(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) await worker.terminate();
  }

  protected override async onStop(): Promise<void> {
    await this.native?.stop();
    this.native = undefined;
    this.locators.clear();
    await this.releaseWorker();
  }

  private async drain(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker ??= new Worker(path.join(this.dataDir, 'hooks', 'claude-code-hook-processor.mjs'), {
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: this.dataDir },
      workerData: { claudeDrain: true }, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('Claude drain timeout')), DRAIN_TIMEOUT_MS);
        const exited = () => finish(new Error('Claude drain worker exited'));
        const reply = (ok: boolean) => finish(ok ? undefined : new Error('Claude drain failed'));
        function finish(error?: Error) {
          clearTimeout(timer);
          worker.off('exit', exited).off('error', finish).off('message', reply);
          if (error) reject(error);
          else resolve();
        }
        worker.once('exit', exited).once('error', finish).once('message', reply);
        worker.postMessage('drain');
      });
      this.idle = setTimeout(() => { void this.releaseWorker(); }, IDLE_WORKER_MS);
      this.idle.unref();
    } catch (error) {
      await this.releaseWorker();
      throw error;
    }
  }

  // An idle poll never opens the transcript or rewrites a checkpoint. Include
  // ctime in the identity so restoring mtime cannot conceal a same-size change.
  private async hasChanges(names: string[]): Promise<boolean> {
    if (names.some(name => name.endsWith('.json'))) return true;
    const active = new Set(names.filter(name => /^[a-f0-9]{32}\.active$/.test(name)));
    for (const key of this.locators.keys()) if (!active.has(key)) this.locators.delete(key);
    for (const name of active) {
      try {
        const file = path.join(ClaudeCodeLogInput.pendingStopsDir(this.dataDir), name);
        const info = await lstat(file);
        if (!info.isFile() || info.size > 65536) continue;
        const version = [info.ino, info.ctimeMs, info.size].join('/');
        let prompt = this.locators.get(name);
        if (prompt?.version !== version) {
          const { transcriptPath, stamp, checkedAt, observedAt, child } = JSON.parse(await readFile(file, 'utf8'));
          if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) continue;
          prompt = { version, transcriptPath, stamp, checkedAt: checkedAt ?? observedAt,
            completionPath: child ? transcriptPath.replace(/\.jsonl$/, '.meta.json') : undefined };
          if (this.locators.size < 512 || this.locators.has(name)) this.locators.set(name, prompt);
        }
        if (Date.now() - prompt.checkedAt > 86_400_000) return true;
        const source = await stat(prompt.transcriptPath);
        if (!source.isFile()) continue;
        const meta = prompt.completionPath ? await stat(prompt.completionPath).catch(() => undefined) : undefined;
        if (prompt.stamp !== [source.ino, source.size, source.mtimeMs, source.ctimeMs, meta?.ctimeMs].join('/')) return true;
      } catch { /* Transcript not created yet or simultaneous Stop. */ }
    }
    return false;
  }

  protected override async collect(): Promise<AgentActivityEntry[]> {
    try {
      const stops = await readdir(ClaudeCodeLogInput.pendingStopsDir(this.dataDir));
      if (await this.hasChanges(stops)) await this.drain();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && Date.now() >= this.nextDrainWarningAt) {
        this.nextDrainWarningAt = Date.now() + 60_000;
        this.logger.warn('Claude Code pending Stop processing failed', {
          code: (error as NodeJS.ErrnoException).code,
        });
      }
    }
    return super.collect();
  }

  protected async transformRecord(
    record: Record<string, unknown>,
  ): Promise<AgentActivityEntry | null> {
    return transformHookRecord(record, ClientType.ClaudeCliHook, 'claude-code');
  }
}
