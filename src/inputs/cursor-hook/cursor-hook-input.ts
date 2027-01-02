import { resolveGrokHome } from '../../deployment/env-agent-dirs.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { matchesFileIdentity } from '../../utils/file-identity.js';
import { producerReadFlags } from '../../utils/producer-log-dir.js';
import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry, JsonValue } from '../../types/index.js';
import { addSessionContext, type SessionSource } from './published-tools.js';
import { BaseHookInput, type HookInputOptions } from '../base/base-hook-input.js';
import { enrichCanonicalEntryWithGit } from '../../normalization/enrich-git-context.js';
import { getTodayDateString, resolveHome, directoryExists } from '../../utils/fs-utils.js';
import { buildCanonicalHookEntry } from '../base/canonical-hook-record.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';

const CLI_VERSION_PATTERN = /^\d{4}\.\d{2}\.\d{2}/;

function inferCursorVariant(record: Record<string, unknown>): ClientType.Cursor | ClientType.CursorCli {
  const explicitType = record['gen_ai.agent.type'];
  if (explicitType === 'cursor-cli') return ClientType.CursorCli;
  const version = record['agent.cursor.cursor_version'] ?? record['cursor_version'];
  if (typeof version === 'string' && CLI_VERSION_PATTERN.test(version)) return ClientType.CursorCli;
  return ClientType.Cursor;
}

function getStringValue(data: Record<string, unknown>, key: string): string | undefined {
  const val = data[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

export class CursorHookInput extends BaseHookInput {
  readonly id = 'cursor-hook';
  readonly agentType = ClientType.Cursor;
  private lastAgentVersion = '';
  private readonly sources: Record<string, SessionSource> = {};

  getAgentVersion(): string {
    return this.lastAgentVersion;
  }

  constructor(opts?: Partial<HookInputOptions> & {
    captureCatalog?: { desktop: boolean; cli: boolean };
    captureCliSystem?: boolean;
    stateStore: HookInputOptions['stateStore'];
  }) {
    super({
      stateStore: opts!.stateStore,
      logDir: opts?.logDir ?? resolveHome('~/.loongsuite-pilot/logs/cursor/history'),
      logPrefix: opts?.logPrefix ?? 'cursor',
      pollIntervalMs: opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    });
    if (opts?.captureCatalog?.desktop) {
      this.sources.cursor = { root: path.join(resolveHome(resolveGrokHome()), 'agent-host-daemon', 'sessions'), tools: true };
    }
    if (opts?.captureCatalog?.cli || opts?.captureCliSystem) {
      const xdg = process.env.XDG_CONFIG_HOME;
      const root = xdg && path.isAbsolute(xdg)
        ? path.join(xdg, 'cursor', 'chats') : resolveHome('~/.cursor/chats');
      this.sources['cursor-cli'] = { root, tools: opts.captureCatalog?.cli, system: opts.captureCliSystem };
    }
  }

  /** Read only committed hook rows. Never emit events or move the input cursor. */
  async readHistory(ids: Set<string>): Promise<AgentActivityEntry[]> {
    const state = this.stateStore.getPersistedState(this.id);
    const extra = state?.extra;
    if (!state?.lastFile || extra?.hookLogDir !== path.resolve(this.logDir)) return [];
    const offsets = extra.hookLogOffsets as Record<string, number>;
    const identities = extra.hookLogIdentities as Record<string, string>;
    const entries: AgentActivityEntry[] = [];
    let budget = 4 * 1024 * 1024;
    const files = Object.keys(offsets).filter(f => this.isHookLogFile(f)).sort().slice(-2);
    for (const name of files.reverse()) {
      const end = offsets[name];
      if (!budget || !Number.isSafeInteger(end) || end <= 0) continue;
      const file = await fs.open(path.join(this.logDir, name), producerReadFlags()).catch(() => undefined);
      if (!file) break;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size < end || !matchesFileIdentity(identities[name], stat)) continue;
        const chunk = Buffer.allocUnsafe(Math.min(budget, end));
        const start = end - chunk.length;
        budget -= chunk.length;
        if ((await file.read(chunk, 0, chunk.length, start)).bytesRead !== chunk.length) continue;
        const lines = chunk.toString().split('\n');
        const batch: AgentActivityEntry[] = [];
        for (const line of lines.slice(start ? 1 : 0, -1)) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (!ids.has(row?.['gen_ai.turn.id']) || !['llm.request', 'llm.response', 'tool.result'].includes(row['event.name'])) continue;
          if (!this.workspacePolicy.allows(row, this.agentType)) continue;
          const entry = await this.transformRecord(row, true);
          if (entry) batch.push(entry);
        }
        entries.unshift(...batch);
      } finally {
        await file.close();
      }
    }
    await this.prepareHookBatch?.(entries, state);
    return entries;
  }

  static async checkAvailability(): Promise<boolean> {
    return directoryExists(resolveHome('~/.loongsuite-pilot/logs/cursor/history'));
  }
  static getWatchPaths(): string[] {
    return [resolveHome('~/.loongsuite-pilot/logs/cursor/history')];
  }
  protected async transformRecord(
    record: Record<string, unknown>, restoring = false,
  ): Promise<AgentActivityEntry | null> {
    const ver = record['agent.cursor.cursor_version'];
    if (!restoring && typeof ver === 'string' && ver) this.lastAgentVersion = ver;

    const payload = getPayload(record);
    const hookEvent = getHookEvent(record, payload);
    const canonicalEntry = buildCanonicalHookEntry(
      record,
      ClientType.Cursor,
      buildAttributes(record, payload, hookEvent),
    );
    if (!canonicalEntry) return null;

    const variant = inferCursorVariant(record);
    if (variant === ClientType.CursorCli) {
      canonicalEntry['gen_ai.agent.type'] = ClientType.CursorCli;
    }
    if (hookEvent.toLowerCase() === 'stop') {
      stripTokenFields(canonicalEntry);
    }
    const gitNamespace = variant === ClientType.CursorCli ? 'cursor-cli' : 'cursor';
    await enrichCanonicalEntryWithGit(canonicalEntry, record, gitNamespace);
    return canonicalEntry;
  }

  /**
   * First-run guard: when the daemon starts with no prior offset state
   * (fresh start or offset reset), skip all existing history and only
   * read newly appended records. This prevents replaying historical
   * turns from the JSONL file, which would produce duplicate traces.
   */
  protected override async collect(): Promise<AgentActivityEntry[]> {
    const state = this.getState();
    const today = getTodayDateString();
    const logFileName = `${this.logPrefix}-${today}.jsonl`;

    if (!state.lastFile) {
      const logFile = path.join(this.logDir, logFileName);
      try {
        const stat = await fs.stat(logFile);
        if (stat.size > 0) {
          this.setState({ lastFile: logFileName, lastOffset: stat.size });
          this.logger.info('first-run guard: skipping existing history', {
            file: logFileName,
            skippedBytes: stat.size,
          });
        } else {
          // Empty file — mark guard as done, nothing to skip
          this.setState({ lastFile: logFileName, lastOffset: 0 });
        }
      } catch {
        // File doesn't exist yet — still mark guard as done so the next poll
        // uses normal base-class collection (offset 0) instead of re-entering
        // the guard and potentially skipping a freshly written record.
        this.setState({ lastFile: logFileName, lastOffset: 0 });
      }
    }

    const entries = await super.collect();
    if (entries.length) await addSessionContext(entries, this.sources);
    return entries;
  }
}

function getPayload(record: Record<string, unknown>): Record<string, unknown> {
  if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
    return record.data as Record<string, unknown>;
  }
  return record;
}

function getHookEvent(record: Record<string, unknown>, payload: Record<string, unknown>): string {
  return getStringValue(record, 'hookEvent')
    ?? getStringValue(payload, 'hook_event_name')
    ?? getStringValue(payload, 'hookEventName')
    ?? getStringValue(payload, 'hookEvent')
    ?? getStringValue(record, 'agent.cursor.hook_event_name')
    ?? 'unknown';
}

function buildAttributes(
  record: Record<string, unknown>,
  payload: Record<string, unknown>,
  hookEvent: string,
): { [key: string]: JsonValue } {
  return toJsonObject({
    'cursor.hook_event_name': hookEvent,
    user_email: payload.user_email,
    cursor_version: payload.cursor_version,
    workspace_roots: payload.workspace_roots,
    transcript_path: payload.transcript_path,
    cwd: payload.cwd,
    command: payload.command,
    sandbox: payload.sandbox,
    composer_mode: payload.composer_mode,
    attachments: payload.attachments,
    status: payload.status,
    loop_count: payload.loop_count,
  });
}

const TOKEN_COST_KEYS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_creation.input_tokens',
  'gen_ai.usage.total_tokens',
  'gen_ai.usage.input_cost',
  'gen_ai.usage.output_cost',
  'gen_ai.usage.cache_read.input_cost',
  'gen_ai.usage.cache_creation.input_cost',
  'gen_ai.usage.total_cost',
] as const;

function stripTokenFields(entry: AgentActivityEntry): void {
  for (const key of TOKEN_COST_KEYS) {
    delete (entry as Record<string, unknown>)[key];
  }
}

function toJsonObject(value: Record<string, unknown>): { [key: string]: JsonValue } {
  const out: { [key: string]: JsonValue } = {};
  for (const [key, raw] of Object.entries(value)) {
    const json = toJsonValue(raw);
    if (json !== undefined) out[key] = json;
  }
  return out;
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map(item => toJsonValue(item))
      .filter((item): item is JsonValue => item !== undefined);
  }
  if (typeof value === 'object') return toJsonObject(value as Record<string, unknown>);
  return String(value);
}
