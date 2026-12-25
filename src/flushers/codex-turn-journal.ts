import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { AgentActivityEntry } from '../types/index.js';
import { CodexTurnReader } from './codex-turn-reader.js';
import { deliveryFile, TraceDelivery } from './trace-delivery.js';
import { CodexOrphanRetention } from './codex-orphan-retention.js';
import type { RolloutProbe } from '../inputs/codex-transcript/rollout-probe.js';
import { JournalRecovery } from './journal-recovery.js';
import { createLogger } from '../utils/logger.js';
import { resolveAgentSystem } from '../normalization/agent-system-map.js';
import { isHermesAuxiliary } from '../normalization/hermes-auxiliary.js';

interface JournalBatch {
  groups: Map<string, AgentActivityEntry[]>;
  incoming: Map<string, number>;
  addedBytes: number;
}

// Only needed above the ordinary limit. A waiting error may outlive the
// delivery, so keep keys and byte counts here, never entries or messages.
interface CloseOut {
  keys: string[];
  terminals: string[];
  nativeCodex: boolean;
}

const MAX_ACKNOWLEDGED_TURNS = 10_000;
export const CODEX_PENDING_MAX_BYTES = 512 * 1024 * 1024;
// Default installations can already have a full shared journal at upgrade.
// Protect a small working set per producer, plus one shared close-out margin.
// Explicit byte limits always remain hard caps.
const RESERVE_BYTES = 8 * 1024 * 1024;
interface PendingBudget { sharedBytes: number; reserveBytes: number }

const logger = createLogger('CodexTurnJournal');
function pendingBudget(): PendingBudget {
  const raw = process.env.LOONGSUITE_CODEX_PENDING_MAX_BYTES;
  if (raw === undefined) return { sharedBytes: CODEX_PENDING_MAX_BYTES, reserveBytes: RESERVE_BYTES };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('LOONGSUITE_CODEX_PENDING_MAX_BYTES must be a positive safe integer');
  return { sharedBytes: value, reserveBytes: 0 };
}

export function codexTurnJournalGroupKey(entry: AgentActivityEntry): string {
  if (isHermesAuxiliary(entry)) {
    return createHash('sha256').update(JSON.stringify([
      'hermes-aux', entry['user.id'], entry['gen_ai.session.id'], entry['gen_ai.turn.id'], entry['gen_ai.response.id'],
    ])).digest('hex');
  }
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

function isIncompleteNative(entry: AgentActivityEntry): boolean {
  const turn = entry['agent.codex.transcript_turn_id'];
  return entry['gen_ai.agent.type'] === 'codex' && typeof turn === 'string' && turn.length > 0
    && entry['gen_ai.turn.id'] === entry['gen_ai.session.id'] + ':' + turn
    && entry['gen_ai.turn.end'] !== true && !entry['agent.codex.turn_status'];
}

/** Pending native turns and bounded export acknowledgements. The legacy class,
 * directory and Codex keys remain compatible with already installed versions. */
export class CodexTurnJournal {
  private pending: Promise<void> = Promise.resolve();
  private readonly initialized = new Set<string>();
  private acknowledgements?: Promise<Map<string, number>>;
  private readonly agentTypes: Set<string>;
  // Learn ownership from verified replay records, never from untrusted filenames.
  private readonly owners = new Map<string, string>();
  private readonly reserveBytes: number;
  // Deferred recovery can identify a file after the first capacity check.
  private readonly unclassified = new Map<string, number>();
  private readonly bytesByAgent = new Map<string, number>();
  private readonly maxPendingBytes: number;
  private readonly recovery: JournalRecovery;
  private readonly orphans: CodexOrphanRetention;
  private readonly defaultLimit?: number;
  private usage?: { bytes: number; oldest: number };
  // Shared by the batches blocked on this generation of the disk budget.
  // The signal stays aborted if an ACK wins the race with the caller's catch.
  private capacityChange?: AbortController;
  private nextQuotaLogAt = 0;
  private suppressedQuotaLogs = 0;

  /** Production keeps 10,000 ACKs; a smaller bound exercises the same eviction policy in tests. */
  constructor(
    private readonly dir: string,
    private readonly acknowledgementLimit = MAX_ACKNOWLEDGED_TURNS,
    agentTypesOrMaxPendingBytes: readonly string[] | number = ['codex'],
    maxPendingBytes?: number | PendingBudget,
  ) {
    this.recovery = new JournalRecovery(dir);
    this.orphans = new CodexOrphanRetention(dir);
    // Both legacy numeric constructor forms specify a strict combined limit.
    const budget = typeof agentTypesOrMaxPendingBytes === 'number'
      ? agentTypesOrMaxPendingBytes : (maxPendingBytes ?? pendingBudget());
    this.agentTypes = new Set(typeof agentTypesOrMaxPendingBytes === 'number' ? ['codex'] : agentTypesOrMaxPendingBytes);
    this.maxPendingBytes = typeof budget === 'number' ? budget : budget.sharedBytes;
    this.reserveBytes = typeof budget === 'number' ? 0 : budget.reserveBytes;
    if (!Number.isSafeInteger(acknowledgementLimit) || acknowledgementLimit < 1) {
      throw new RangeError('acknowledgementLimit must be a positive safe integer');
    }
    if (!Number.isSafeInteger(this.maxPendingBytes) || this.maxPendingBytes < 1) {
      throw new RangeError('maxPendingBytes must be a positive safe integer');
    }
    const maximum = this.maxPendingBytes + (this.agentTypes.size + 1) * this.reserveBytes;
    if (!Number.isSafeInteger(this.reserveBytes) || this.reserveBytes < 0 || !Number.isSafeInteger(maximum)) {
      throw new RangeError('Invalid trace journal reserve');
    }
    // Never turn valid reserve usage into a new migration allowance on restart.
    if (typeof agentTypesOrMaxPendingBytes !== 'number' && maxPendingBytes === undefined &&
      process.env.LOONGSUITE_CODEX_PENDING_MAX_BYTES === undefined) this.defaultLimit = maximum;
  }

  async planRecovery(): Promise<string[] | undefined> {
    await this.pending;
    await this.loadAcknowledgements();
    const plan = await this.recovery.plan(this.defaultLimit,
      this.defaultLimit === undefined ? undefined : this.maxPendingBytes + this.reserveBytes);
    this.usage = undefined;
    for (const key of await this.orphans.restore()) this.owners.set(key, 'codex');
    return plan?.filter(key => !this.orphans.isolated(key));
  }

  retentionSnapshot() { return this.orphans.snapshot(); }

  maintenanceDue(): boolean { return this.orphans.due(); }

  isIsolated(key: string): boolean { return this.orphans.isolated(key); }

  async maintainRollouts(probe: RolloutProbe): Promise<void> {
    await this.orphans.check(probe, async (key, unchanged) => {
      // A saved marker alone is never authority to delete a payload. Validate
      // every record outside the write queue, then recheck inside the queue.
      const filename = this.file(key);
      const length = await completeLength(filename);
      if (!length || length !== (await fs.lstat(filename)).size) return false;
      const stream = createReadStream(filename, { encoding: 'utf8', end: length - 1 });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          let entry: unknown;
          try { entry = JSON.parse(line); } catch { return false; }
          if (!isJournaledCodexEntry(entry) || codexTurnJournalGroupKey(entry) !== key
            || !isIncompleteNative(entry) || !this.orphans.matches(key, entry['gen_ai.session.id']!)) return false;
        }
      } finally { lines.close(); stream.destroy(); }
      let expired = false;
      await this.enqueue(async () => {
        if (!await unchanged()) return;
        await this.unlinkTurn(key);
        expired = true;
      });
      return expired;
    });
  }

  turnReader(key: string, multiTarget: boolean, prepare?: (entries: AgentActivityEntry[]) => AgentActivityEntry[]): CodexTurnReader {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Codex journal key');
    return new CodexTurnReader(this.file(key), multiTarget, prepare);
  }

  delivery(key: string, records: AgentActivityEntry[], source?: string): Promise<TraceDelivery> {
    return TraceDelivery.open(this.dir, key, records, source);
  }

  acceptsAgent(agent: string): boolean { return this.agentTypes.has(agent); }

  accepts(value: unknown): value is AgentActivityEntry {
    return hasJournalIdentity(value) && this.acceptsAgent(String(value['gen_ai.agent.type']))
      && (value['gen_ai.agent.type'] !== 'claude-code' || value['agent.claude-code.collection'] === 'transcript-v1')
      && value['event.name'] !== 'gen_ai.agent.invoke' && value['event.name'] !== 'gen_ai.agent.result';
  }

  private measureBatch(entries: AgentActivityEntry[], acknowledged: Map<string, number>): JournalBatch {
    const groups = new Map<string, AgentActivityEntry[]>();
    for (const entry of entries.filter(entry => this.accepts(entry))) {
      const key = codexTurnJournalGroupKey(entry);
      if (acknowledged.has(key)) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(entry);
    }
    // Preflight the entire batch without retaining a second copy of every
    // group's payload; a large recovery batch can contain many turns.
    let addedBytes = 0;
    const incoming = new Map<string, number>();
    for (const group of groups.values()) {
      let bytes = 0;
      for (const entry of group) bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      const agent = group[0]['gen_ai.agent.type'];
      incoming.set(agent, (incoming.get(agent) ?? 0) + bytes);
      addedBytes += bytes;
    }
    return { groups, incoming, addedBytes };
  }

  private limits(
    pending: number, { groups, incoming, addedBytes }: JournalBatch,
    isTerminal?: (entry: AgentActivityEntry) => boolean,
  ) {
    const ordinary = pending + addedBytes <= this.maxPendingBytes ? this.maxPendingBytes
      : this.admissionLimit(pending, incoming);
    if (pending + addedBytes <= ordinary) return { ordinary, limit: ordinary };
    const keys = [...groups.keys()];
    const closeOut: CloseOut = {
      keys,
      terminals: this.reserveBytes && isTerminal ? keys.filter(key => groups.get(key)!.some(isTerminal)) : [],
      nativeCodex: this.defaultLimit !== undefined && incoming.size === 1 && incoming.has('codex')
        && keys.every(key => groups.get(key)!.every(e => typeof e['agent.codex.transcript_turn_id'] === 'string'
          && e['agent.codex.transcript_turn_id'])),
    };
    return { ordinary, limit: this.admissionLimit(pending, incoming, closeOut), closeOut };
  }

  // Advisory only. Never reserve space, update recovery markers or retain the
  // rejected batch. append serializes and checks the actual delivery again.
  private capacityProbe(acknowledged: Map<string, number>, isTerminal?: (entry: AgentActivityEntry) => boolean) {
    return (entries: AgentActivityEntry[]) => {
      if (!this.usage) return false;
      const batch = this.measureBatch(entries, acknowledged);
      return !batch.groups.size || this.usage.bytes + batch.addedBytes <=
        this.limits(this.usage.bytes, batch, isTerminal).limit;
    };
  }

  // Recheck the same reserve rules against current ownership and usage.
  // An ACK may have removed part of this batch, requiring actual dedup.
  private retryProbe(addedBytes: number, incoming: Map<string, number>, closeOut: CloseOut,
    acknowledged: Map<string, number>) {
    return (): AbortSignal | undefined => {
      if (!this.usage || closeOut.keys.some(key => acknowledged.has(key))) return;
      const { bytes } = this.usage;
      if (bytes + addedBytes <= this.admissionLimit(bytes, incoming, closeOut)) return;
      return (this.capacityChange ??= new AbortController()).signal;
    };
  }

  append(entries: AgentActivityEntry[], isTerminal?: (entry: AgentActivityEntry) => boolean): Promise<void> {
    return this.enqueue(async () => {
      const acknowledged = await this.loadAcknowledgements();
      const batch = this.measureBatch(entries, acknowledged);
      const { groups, addedBytes } = batch;
      if (!groups.size) return;
      // A cold directory must exist for the initial inventory. Once cached,
      // a rejected batch needs no mkdir/chmod, even after a small release.
      const cold = !this.usage;
      if (cold) await this.ensureDir();
      const usage = await this.pendingUsage();
      if (this.recovery.checkingOwners) await this.restoreCloseOut(usage);
      const { ordinary, limit, closeOut } = this.limits(usage.bytes, batch, isTerminal);
      if (usage.bytes + addedBytes > limit) {
        const error = new Error(`Codex pending journal disk budget exceeded (pending=${usage.bytes}, incoming=${addedBytes}, limit=${limit}); retaining journal and source checkpoints`);
        error.name = 'CodexTurnJournalCapacityError';
        const now = Date.now();
        if (now >= this.nextQuotaLogAt) {
          logger.error(error.message, { suppressed: this.suppressedQuotaLogs });
          this.suppressedQuotaLogs = 0;
          this.nextQuotaLogAt = now + 60_000;
        } else {
          this.suppressedQuotaLogs++;
        }
        this.capacityChange ??= new AbortController();
        throw Object.assign(error, {
          capacityChanged: this.capacityChange.signal,
          retrySignal: closeOut && this.retryProbe(addedBytes, batch.incoming, closeOut, acknowledged),
          canAppend: this.capacityProbe(acknowledged, isTerminal),
        });
      }
      if (!cold) await this.ensureDir();
      if (this.defaultLimit !== undefined && usage.bytes + addedBytes > ordinary) {
        await this.recovery.markCloseOut();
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
            if (stat.size > length) {
              const removed = Math.min(stat.size - length, this.recovery.charged(key, stat));
              await this.recovery.limitPrefix(key, stat, length);
              await fs.truncate(file, length);
              usage.bytes -= removed;
              const owner = this.owners.get(key);
              if (owner) this.bytesByAgent.set(owner, (this.bytesByAgent.get(owner) ?? 0) - removed);
              else this.unclassified.set(key, (this.unclassified.get(key) ?? 0) - removed);
            }
          }
          this.initialized.add(key);
        }
        try {
          const data = group.map(entry => JSON.stringify(entry)).join('\n') + '\n';
          await fs.appendFile(file, data, { mode: 0o600 });
          const bytes = Buffer.byteLength(data);
          const owner = group[0]['gen_ai.agent.type'];
          this.rememberOwner(key, owner);
          if (owner === 'codex') {
            this.orphans.forget(key);
            if (group.every(isIncompleteNative)) this.orphans.track(key, group[0]['gen_ai.session.id']!);
          }
          this.bytesByAgent.set(owner, (this.bytesByAgent.get(owner) ?? 0) + bytes);
          usage.bytes += bytes;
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
  async *loadBatches(key?: string, reader?: CodexTurnReader): AsyncGenerator<{ key: string; entries: AgentActivityEntry[]; last: boolean }> {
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
      if (!key && this.orphans.isolated(match[1])) continue;
      const filename = path.join(this.dir, file.name);
      const length = await completeLength(filename);
      if (!length) continue;
      const stream = createReadStream(filename, { end: length - 1, encoding: 'utf8' });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const seen = new Set<string>();
      let incomplete = true;
      let offset = 0;
      let batch: AgentActivityEntry[] = [];
      let bytes = 0;
      try {
        for await (const line of lines) {
          const start = offset;
          if (reader) offset += Buffer.byteLength(line) + 1;
          let entry: unknown;
          try { entry = JSON.parse(line); } catch { incomplete = false; continue; }
          if (!this.accepts(entry) || codexTurnJournalGroupKey(entry) !== match[1]) {
            incomplete = false;
            continue;
          }
          incomplete &&= isIncompleteNative(entry);
          if (seen.has(entry['event.id'])) continue;
          if (!seen.size) this.rememberOwner(match[1], entry['gen_ai.agent.type']);
          seen.add(entry['event.id']);
          const size = reader ? offset - start - 1 : Buffer.byteLength(line);
          reader?.locate(entry['event.id'], start, size);
          if (batch.length && bytes + size > 1024 * 1024) {
            yield { key: match[1], entries: batch, last: false };
            batch = []; bytes = 0;
          }
          batch.push(entry); bytes += size;
        }
        // Legacy CRLF or invalid UTF-8 cannot use these LF byte offsets.
        if (reader && offset !== length) reader.compatible = false;
        // An unreadable or unsupported group is not a workspace rejection.
        // Never synthesize an empty final batch that would authorize deletion.
        if (incomplete && batch.length) this.orphans.track(match[1], batch[0]['gen_ai.session.id']!);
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

  private rememberOwner(key: string, owner: string): void {
    this.owners.set(key, owner);
    const size = this.unclassified.get(key);
    if (size === undefined) return;
    this.unclassified.delete(key);
    const previous = this.bytesByAgent.get(owner) ?? 0;
    this.bytesByAgent.set(owner, previous + size);
    if (size > 0 && (previous < this.reserveBytes || this.inheritedOverage())) this.notifyCapacityChange();
  }

  private async restoreCloseOut(usage: { bytes: number }): Promise<void> {
    if (!this.inheritedOverage()) {
      if (!this.unclassified.size) this.recovery.finishClassification();
      return;
    }
    const credits = await this.recovery.restoreCloseOut(this.owners, this.maxPendingBytes, this.reserveBytes);
    if (!credits) return;
    // Update the same cached accounting used by ACKs. No second directory scan.
    for (const [owner, bytes] of credits) {
      this.bytesByAgent.set(owner, this.bytesByAgent.get(owner)! - bytes);
      usage.bytes -= bytes;
    }
    this.notifyCapacityChange();
  }

  private inheritedOverage(): boolean {
    if (!this.recovery.checkingOwners) return false;
    let shared = 0;
    for (const bytes of this.bytesByAgent.values()) shared += Math.max(0, bytes - this.reserveBytes);
    return shared > this.maxPendingBytes;
  }

  private notifyCapacityChange(): void {
    this.capacityChange?.abort();
    this.capacityChange = undefined;
  }

  private async unlinkTurn(key: string): Promise<void> {
    // During a drain an ACK followed by a live append must not rescan thousands
    // of unrelated files. Only release charged bytes, never the legacy prefix.
    const file = this.file(key);
    try {
      const size = this.usage ? this.recovery.charged(key, await fs.lstat(file)) : 0;
      await fs.unlink(file);
      if (this.usage) {
        const owner = this.owners.get(key);
        if (owner) this.bytesByAgent.set(owner, (this.bytesByAgent.get(owner) ?? 0) - size);
        this.usage.bytes -= size;
        if (this.usage.bytes <= 0) this.usage = { bytes: 0, oldest: Date.now() };
      }
      // A failed append can invalidate usage while another input waits. In
      // that case zero is unknown and the waiter must recheck the budget.
      if (!this.usage || size > 0) this.notifyCapacityChange();
    } catch (error) {
      this.usage = undefined;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.notifyCapacityChange();
    }
    this.owners.delete(key);
    this.recovery.forget(key);
    this.orphans.forget(key);
    this.unclassified.delete(key);
    this.initialized.delete(key);
    await fs.rm(deliveryFile(this.dir, key), { force: true });
  }

  private file(key: string): string { return path.join(this.dir, `codex-turn-${key}.jsonl`); }
  private async pendingUsage(): Promise<{ bytes: number; oldest: number }> {
    if (this.usage) return this.usage;
    const usage = { bytes: 0, oldest: Date.now() };
    this.bytesByAgent.clear();
    this.unclassified.clear();
    for (const name of await fs.readdir(this.dir)) {
      const match = /^codex-turn-([a-f0-9]{64})\.jsonl$/.exec(name);
      if (!match) continue;
      const stat = await fs.lstat(path.join(this.dir, name));
      if (!stat.isFile()) continue;
      // Unknown or unreadable prefixes consume shared space, never a reserve.
      const size = this.recovery.charged(match[1], stat);
      const owner = this.owners.get(match[1]);
      if (owner) this.bytesByAgent.set(owner, (this.bytesByAgent.get(owner) ?? 0) + size);
      else if (size) this.unclassified.set(match[1], size);
      usage.bytes += size;
      usage.oldest = Math.min(usage.oldest, stat.mtimeMs);
    }
    return this.usage = usage;
  }

  private admissionLimit(
    pending: number, incoming: Map<string, number>, closeOut?: CloseOut,
  ): number {
    if (!this.reserveBytes) return this.maxPendingBytes;
    // Each agent pays its first few MiB from its own allowance. A saturated
    // shared pool (even during close-out) cannot consume another agent's share.
    let shared = pending;
    let available = 0;
    for (const agent of this.agentTypes) {
      const used = Math.min(this.reserveBytes, this.bytesByAgent.get(agent) ?? 0);
      shared -= used;
      available += Math.min(this.reserveBytes - used, incoming.get(agent) ?? 0);
    }
    if (shared > this.maxPendingBytes + this.reserveBytes) return this.maxPendingBytes;
    // Reuse the existing 8 MiB margin. The limits are cumulative, never
    // additive. Preserve at least 2 MiB for closing turns under pressure.
    if (closeOut?.terminals.some(key => this.owners.has(key))) {
      return pending + available + this.maxPendingBytes + this.reserveBytes - shared;
    }
    // A long rollout may require ordinary writes before its terminal.
    // Old prefixes stop at 4 MiB. New turns can use the next 2 MiB.
    const margin = closeOut?.nativeCodex
      ? this.reserveBytes * (closeOut.keys.some(key => this.recovery.existedAtStart(key)) ? 0.5 : 0.75) : 0;
    return pending + available + Math.max(0, this.maxPendingBytes + margin - shared);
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
      this.owners.delete(key);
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
