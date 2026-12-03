import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry } from '../../types/index.js';
import { BaseHookInput, type HookInputOptions } from '../base/base-hook-input.js';
import { resolveHome, directoryExists } from '../../utils/fs-utils.js';
import { transformHookRecord } from '../base/hook-record-transform.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import { prepareRootTriggerLogDir } from '../../utils/producer-log-dir.js';
import {
  projectNativeRequestInvocationAttributes,
  readNativeIdInvocationAttributes,
} from '../../../assets/hooks/shared/invocation-attributes.mjs';

const DEFAULT_PILOT_DATA_DIR = '~/.loongsuite-pilot';
const NON_CANONICAL_HOOKS = new Set(['session_start', 'session_end', 'before_model_resolve']);

export type OpenClawPluginInputOptions =
  Omit<Partial<HookInputOptions>, 'stateStore'>
  & Pick<HookInputOptions, 'stateStore'>
  & { dataDir?: string };

export function resolveOpenClawPluginLogDir(dataDir?: string): string {
  const resolvedDataDir = resolveHome(
    dataDir || process.env.LOONGSUITE_PILOT_DATA_DIR || DEFAULT_PILOT_DATA_DIR,
  );
  return path.join(resolvedDataDir, 'logs', 'openclaw');
}

export async function ensureOpenClawPluginLogDir(logDir: string): Promise<void> {
  if (prepareRootTriggerLogDir(logDir)) return;
  await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(logDir, 0o700);
}

/**
 * Tails the private JSONL event stream written by the injected OpenClaw plugin
 * and transforms each canonical hook record for the shared Pilot pipeline.
 */
export class OpenClawPluginInput extends BaseHookInput {
  readonly id = 'openclaw-plugin-log';
  readonly agentType = ClientType.OpenClaw;

  constructor(opts: OpenClawPluginInputOptions) {
    if (!opts?.stateStore) {
      throw new TypeError('OpenClawPluginInput requires a stateStore');
    }
    super({
      stateStore: opts.stateStore,
      logDir: opts.logDir ?? resolveOpenClawPluginLogDir(opts.dataDir),
      logPrefix: opts?.logPrefix ?? 'openclaw',
      pollIntervalMs: opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    });
  }

  static async checkAvailability(dataDir?: string): Promise<boolean> {
    return directoryExists(resolveOpenClawPluginLogDir(dataDir));
  }

  static getWatchPaths(dataDir?: string): string[] {
    return [resolveOpenClawPluginLogDir(dataDir)];
  }

  protected override async onStart(): Promise<void> {
    await ensureOpenClawPluginLogDir(this.logDir);
  }

  protected override isHookLogFile(fileName: string): boolean {
    return super.isHookLogFile(fileName)
      || (this.logPrefix === 'openclaw' && /^openclaw-\d{4}-\d{2}-\d{2}-uid\d+(?:\.segment-\d{12}-[a-f0-9]{32})?\.jsonl$/.test(fileName));
  }

  protected override isTodayHookLogFile(fileName: string, today: string): boolean {
    return super.isTodayHookLogFile(fileName, today)
      || (this.logPrefix === 'openclaw' && this.isHookLogFile(fileName) && fileName.startsWith(`openclaw-${today}-uid`));
  }

  protected async transformRecord(
    record: Record<string, unknown>,
  ): Promise<AgentActivityEntry | null> {
    const hook = record['agent.openclaw.hook'];

    // Session lifecycle hooks are control-plane signals. before_model_resolve
    // is also redundant with before_agent_run, the canonical turn-input source.
    // Forwarding its content-stripped placeholder can start/export a local turn
    // before upstream context is available, especially across collect batches.
    // Keep the original plugin log, but omit these from the canonical pipeline.
    if (typeof hook === 'string' && NON_CANONICAL_HOOKS.has(hook)) {
      return null;
    }

    // The native Gateway agent RPC uses its idempotencyKey as the runId.
    // Read only that identity, not arbitrary fields or text in the record.
    const nativeRunId = record['agent.openclaw.run_id'] ?? record['gen_ai.turn.id'];
    if (typeof nativeRunId !== 'string') return transformHookRecord(record, ClientType.OpenClaw, 'openclaw');
    const capsule = readNativeIdInvocationAttributes(nativeRunId);
    if (!capsule) return transformHookRecord(record, ClientType.OpenClaw, 'openclaw');

    const reportRecord = { ...record };
    // The raw ID stays in the native source. Keep related step/response/call IDs
    // joined, without leaking a second, unmasked copy of the attribute payload.
    for (const [key, value] of Object.entries(reportRecord)) {
      if (typeof value !== 'string' || !/(?:[._])id$/.test(key)) continue;
      if (value === nativeRunId || value.startsWith(nativeRunId + ':')) {
        reportRecord[key] = capsule.id + value.slice(nativeRunId.length);
      }
    }
    for (const key of Object.keys(capsule.attributes ?? {})) delete reportRecord[key];

    const entry = await transformHookRecord(reportRecord, ClientType.OpenClaw, 'openclaw');
    if (entry) projectNativeRequestInvocationAttributes(entry, capsule.attributes);
    return entry;
  }
}
