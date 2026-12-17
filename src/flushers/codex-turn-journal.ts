import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { AgentActivityEntry } from '../types/index.js';
import { deliveryFile, TraceDelivery } from './trace-delivery.js';
import { JournalRecovery } from './journal-recovery.js';
import { createLogger } from '../utils/logger.js';
import { resolveAgentSystem } from '../normalization/agent-system-map.js';

const MAX_ACKNOWLEDGED_TURNS = 10_000;
export const CODEX_PENDING_MAX_BYTES = 512 * 1024 * 1024;
const logger = createLogger('CodexTurnJournal');
function pendingBudget(): number {
  const raw = process.env.LOONGSUITE_CODEX_PENDING_MAX_BYTES;
  if (raw === undefined) return CODEX_PENDING_MAX_BYTES;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('LOONGSUITE_CODEX_PENDING_MAX_BYTES must be a positive safe integer');
  return value;
}

export function codexTurnJournalGroupKey(entry: AgentActivityEntry): string {
  if (entry['gen_ai.agent.type'] === 'openclaw'
    && entry['agent.openclaw.collection'] === 'cron-lifecycle-v1') {
    // The cron producer assigns a fresh turn UUID for every observed task.
    // Native sender identity may arrive after its first metadata record; it
    // must not split one pending execution into differently ordered files.
    return createHash('sha256').update(JSON.stringify([
      'openclaw-cron-v1', entry['gen_ai.session.id'], entry['gen_ai.turn.id'],
    ])).digest('hex');
  }
  if (resolveAgentSystem(entry['gen_ai.agent.type']) === 'antigravity') {
    // Match the flusher's native session and turn scope across identity changes.
    return createHash('sha256').update(JSON.stringify([
      entry['gen_ai.agent.type'], entry['gen_ai.session.id'], entry['gen_ai.turn.id'],
    ])).digest('hex');
  }
  const identity = [
    entry['user.id'], entry['gen_ai.session.id'], entry['gen_ai.turn.id'],
  ];
  // Preserve existing Codex files/ACKs while separating other native Agents.
  if (entry['gen_ai.agent.type'] !== 'codex') identity.unshift(entry['gen_ai.agent.type']);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function hasJournalIdentity(value: unknown): value is AgentActivityEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as AgentActivityEntry;
  return typeof entry['user.id'] === 'string'
    && ['gen_ai.session.id', 'gen_ai.turn.id', 'event.id'].every(
      key => typeof entry[key] === 'string' && entry[key]!.length > 0,
    );
}

export function isJournaledCodexEntry(value: unknown): value is AgentActivityEntry {
  return hasJournalIdentity(value) && value['gen_ai.agent.type'] === 'codex';
}

/** Pending native turns and bounded export acknowledgements. The legacy class,
 * directory and Codex keys remain compatible with already installed versions. */
export class CodexTurnJournal {
  private pending: Promise<void> = Promise.resolve();
  private readonly initialized = new Set<string>();
  private acknowledgements?: Promise<Map<string, number>>;
  private readonly agentTypes: Set<string>;
  private readonly maxPendingBytes: number;
  private readonly recovery: JournalRecovery;
  private readonly defaultLimit?: number;
  private usage?: { bytes: number; oldest: number };

  /** Production keeps 10,000 ACKs; a smaller bound exercises the same eviction policy in tests. */
  constructor(
    private readonly dir: string,
    private readonly acknowledgementLimit = MAX_ACKNOWLEDGED_TURNS,
    agentTypesOrMaxPendingBytes: readonly string[] | number = ['codex'],
    maxPendingBytes?: number,
  ) {
    this.recovery = new JournalRecovery(dir);
    if (typeof agentTypesOrMaxPendingBytes !== 'number' && maxPendingBytes === undefined &&
      process.env.LOONGSUITE_CODEX_PENDING_MAX_BYTES === undefined) {
      this.defaultLimit = CODEX_PENDING_MAX_BYTES;
    }
    // Preserve main's numeric third argument and the delegated-journal agent
    // list API. A fourth argument bounds the combined multi-Agent journal.
    const agentTypes = typeof agentTypesOrMaxPendingBytes === 'number' ? ['codex'] : agentTypesOrMaxPendingBytes;
    this.agentTypes = new Set(agentTypes);
    this.maxPendingBytes = typeof agentTypesOrMaxPendingBytes === 'number'
      ? agentTypesOrMaxPendingBytes : (maxPendingBytes ?? pendingBudget());
    if (!Number.isSafeInteger(acknowledgementLimit) || acknowledgementLimit < 1) {
      throw new RangeError('acknowledgementLimit must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.maxPendingBytes) || this.maxPendingBytes < 1) {
      throw new RangeError('maxPendingBytes must be a positive safe integer');
    }
  }

  async planRecovery(): Promise<string[] | undefined> {
    await this.pending;
    await this.loadAcknowledgements();
    const plan = await this.recovery.plan(this.defaultLimit);
    this.usage = undefined;
    return plan;
  }

  delivery(key: string, records: AgentActivityEntry[]): Promise<TraceDelivery> {
    return TraceDelivery.open(this.dir, key, records);
  }

  acceptsAgent(agent: string): boolean { return this.agentTypes.has(agent); }

  accepts(value: unknown): value is AgentActivityEntry {
    return hasJournalIdentity(value) && this.acceptsAgent(String(value['gen_ai.agent.type']))
      && value['event.name'] !== 'gen_ai.agent.invoke' && value['event.name'] !== 'gen_ai.agent.result';
  }

  append(entries: AgentActivityEntry[]): Promise<void> {
    return this.enqueue(async () => {
      const acknowledged = await this.loadAcknowledgements();
      const groups = new Map<string, AgentActivityEntry[]>();
      for (const entry of entries.filter(entry => this.accepts(entry))) {
        const key = codexTurnJournalGroupKey(entry);
        if (acknowledged.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(entry);
      }
      if (!groups.size) return;
      await this.ensureDir();
      // Preflight the entire batch without retaining a second copy of every
      // group's payload; a large recovery batch can contain many turns.
      let addedBytes = 0;
      for (const group of groups.values()) {
        for (const entry of group) addedBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      }
      const usage = await this.pendingUsage();
      if (usage.bytes + addedBytes > this.maxPendingBytes) {
        const error = new Error(`Codex pending journal disk budget exceeded (pending=${usage.bytes}, incoming=${addedBytes}, limit=${this.maxPendingBytes}); retaining journal and source checkpoints`);
        error.name = 'CodexTurnJournalCapacityError';
        logger.error(error.message);
        throw error;
      }
      if (Date.now() - usage.oldest > 7 * 86400_000) {
        logger.warn('Codex pending journal backlog exceeds seven days; retaining pending events', { bytes: usage.bytes });
      }
      for (const [key, group] of groups) {
        const file = this.file(key);
        if (!this.initialized.has(key)) {
          // A crash may leave an incomplete final write; do not join a new JSON line to it.
          const length = await completeLength(file);
          if (length !== undefined) {
            const stat = await fs.stat(file);
            usage.bytes -= Math.min(stat.size - length, this.recovery.charged(key, stat));
            await fs.truncate(file, length);
          }
          this.initialized.add(key);
        }
        try {
          const data = group.map(entry => JSON.stringify(entry)).join('\n') + '\n';
          await fs.appendFile(file, data, { mode: 0o600 });
          usage.bytes += Buffer.byteLength(data);
          await fs.chmod(file, 0o600);
        } catch (error) {
          // An interrupted append may have partially written its payload.
          this.usage = undefined;
          this.initialized.delete(key);
          throw error;
        }
      }
    });
  }

  /** Compatibility reader for callers that need a complete turn (conversion). */
  async *load(key?: string): AsyncGenerator<AgentActivityEntry[]> {
    let group: AgentActivityEntry[] = [];
    for await (const batch of this.loadBatches(key)) {
      group.push(...batch.entries);
      if (batch.last) {
        if (group.length) yield group;
        group = [];
      }
    }
  }

  /** Stream a retained turn without materializing its JSON text or all events. */
  async *loadBatches(key?: string): AsyncGenerator<{ key: string; entries: AgentActivityEntry[]; last: boolean }> {
    await this.pending;
    const acknowledged = await this.loadAcknowledgements();
    if (key !== undefined && !/^[a-f0-9]{64}$/.test(key)) return;
    const files = key ? await fs.lstat(this.file(key)).then(stat => [{
      name: path.basename(this.file(key)), isFile: () => stat.isFile(),
    }]).catch(error => { if (error.code === 'ENOENT') return []; throw error; })
      : await fs.readdir(this.dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      const match = /^codex-turn-([a-f0-9]{64})\.jsonl$/.exec(file.name);
      if (!file.isFile() || !match || acknowledged.has(match[1])) continue;
      const filename = path.join(this.dir, file.name);
      const length = await completeLength(filename);
      if (!length) continue;
      const stream = createReadStream(filename, { end: length - 1, encoding: 'utf8' });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const seen = new Set<string>();
      let batch: AgentActivityEntry[] = [];
      let bytes = 0;
      try {
        for await (const line of lines) {
          let entry: unknown;
          try { entry = JSON.parse(line); } catch { continue; }
          if (!this.accepts(entry) || codexTurnJournalGroupKey(entry) !== match[1]
            || seen.has(entry['event.id'])) continue;
          seen.add(entry['event.id']);
          const size = Buffer.byteLength(line);
          if (batch.length && bytes + size > 1024 * 1024) {
            yield { key: match[1], entries: batch, last: false };
            batch = []; bytes = 0;
          }
          batch.push(entry); bytes += size;
        }
        // An unreadable or unsupported group is not a workspace rejection.
        // Never synthesize an empty final batch that would authorize deletion.
        if (batch.length) yield { key: match[1], entries: batch, last: true };
      } finally { lines.close(); stream.destroy(); }
    }
  }

  async isAcknowledged(entry: AgentActivityEntry): Promise<boolean> {
    await this.pending;
    return this.accepts(entry) && (await this.loadAcknowledgements()).has(codexTurnJournalGroupKey(entry));
  }

  acknowledge(entries: AgentActivityEntry[]): Promise<void> {
    return this.enqueue(async () => {
      const acknowledged = await this.loadAcknowledgements();
      const keys = [...new Set(entries.filter(entry => this.accepts(entry)).map(codexTurnJournalGroupKey))];
      if (!keys.length) return;
      await this.ensureDir();
      for (const key of keys) {
        if (!acknowledged.has(key)) {
          const temporary = path.join(this.dir, `.codex-done-${randomUUID()}.tmp`);
          await fs.writeFile(temporary, JSON.stringify({ version: 1, key }), { mode: 0o600 });
          await fs.rename(temporary, this.doneFile(key));
          acknowledged.set(key, Date.now());
        }
        // The durable acknowledgement must exist before deleting pending content.
        await this.unlinkTurn(key);
      }
      await this.trimAcknowledgements(acknowledged);
    });
  }

  remove(entriesOrKey: AgentActivityEntry[] | string): Promise<void> {
    return this.enqueue(async () => {
      const keys = typeof entriesOrKey === 'string' ? [entriesOrKey]
        : [...new Set(entriesOrKey.filter(entry => this.accepts(entry)).map(codexTurnJournalGroupKey))];
      for (const key of keys) {
        if (!/^[a-f0-9]{64}$/.test(key)) continue;
        await this.unlinkTurn(key);
      }
    });
  }

  private async unlinkTurn(key: string): Promise<void> {
    // During a drain an ACK followed by a live append must not rescan thousands
    // of unrelated files. Only release charged bytes, never the legacy prefix.
    const file = this.file(key);
    try {
      const size = this.usage ? this.recovery.charged(key, await fs.lstat(file)) : 0;
      await fs.unlink(file);
      if (this.usage) {
        this.usage.bytes -= size;
        if (this.usage.bytes <= 0) this.usage = { bytes: 0, oldest: Date.now() };
      }
    } catch (error) {
      this.usage = undefined;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.initialized.delete(key);
    await fs.rm(deliveryFile(this.dir, key), { force: true });
  }

  private file(key: string): string { return path.join(this.dir, `codex-turn-${key}.jsonl`); }
  private async pendingUsage(): Promise<{ bytes: number; oldest: number }> {
    if (this.usage) return this.usage;
    const usage = { bytes: 0, oldest: Date.now() };
    for (const name of await fs.readdir(this.dir)) {
      const match = /^codex-turn-([a-f0-9]{64})\.jsonl$/.exec(name);
      if (!match) continue;
      const stat = await fs.lstat(path.join(this.dir, name));
      if (!stat.isFile()) continue;
      usage.bytes += this.recovery.charged(match[1], stat);
      usage.oldest = Math.min(usage.oldest, stat.mtimeMs);
    }
    return this.usage = usage;
  }
  private doneFile(key: string): string { return path.join(this.dir, `codex-done-${key}.json`); }
  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700);
  }

  private loadAcknowledgements(): Promise<Map<string, number>> {
    return this.acknowledgements ??= (async () => {
      const acknowledged = new Map<string, number>();
      const files = await fs.readdir(this.dir, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const names = new Set(files.map(file => file.name));
      for (const file of files) {
        const match = /^codex-done-([a-f0-9]{64})\.json$/.exec(file.name);
        if (!file.isFile() || !match) continue;
        const fullPath = path.join(this.dir, file.name);
        const raw = await fs.readFile(fullPath, 'utf8');
        let metadata;
        try { metadata = JSON.parse(raw); } catch { continue; }
        if (metadata?.version === 1 && metadata.key === match[1]) {
          acknowledged.set(match[1], (await fs.stat(fullPath)).mtimeMs);
          // Recover a crash after publishing the ACK but before unlinking its
          // payload, even when the ACK cache is below its eviction threshold.
          const receipt = deliveryFile(this.dir, match[1]);
          if (names.has(path.basename(receipt))) await fs.rm(receipt, { force: true });
          if (names.has(path.basename(this.file(match[1])))) {
            await fs.unlink(this.file(match[1])).catch(error => { if (error.code !== 'ENOENT') throw error; });
          }
        }
      }
      await this.trimAcknowledgements(acknowledged);
      return acknowledged;
    })();
  }

  private async trimAcknowledgements(acknowledged: Map<string, number>): Promise<void> {
    const excess = acknowledged.size - this.acknowledgementLimit;
    if (excess <= 0) return;
    for (const [key] of [...acknowledged].sort((a, b) => a[1] - b[1]).slice(0, excess)) {
      // A crash may leave pending content behind the ACK; remove it before forgetting the ACK.
      await fs.unlink(this.file(key)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      this.initialized.delete(key);
      await fs.unlink(this.doneFile(key)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      acknowledged.delete(key);
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.pending.then(work);
    this.pending = next.catch(() => {});
    return next;
  }
}

/** Locate the last committed newline using bounded reads, including crash repair. */
async function completeLength(file: string): Promise<number | undefined> {
  const handle = await fs.open(file, 'r').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    let end = (await handle.stat()).size;
    const chunk = Buffer.alloc(64 * 1024);
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const { bytesRead } = await handle.read(chunk, 0, end - start, start);
      const newline = chunk.subarray(0, bytesRead).lastIndexOf(10);
      if (newline >= 0) return start + newline + 1;
      end = start;
    }
    return 0;
  } finally { await handle.close(); }
}
