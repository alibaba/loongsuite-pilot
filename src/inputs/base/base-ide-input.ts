import * as fs from 'node:fs/promises';
import { parseCommittedLines, parseObjectLine, readSourceChunk } from './measured-source.js';
import { CollectionMethod } from '../../types/index.js';
import type { AgentActivityEntry, CodeGenerationEvent } from '../../types/index.js';
import { SnapshotStore } from '../../checkpoints/snapshot-store.js';
import { BaseInput, type InputOptions } from './base-input.js';

export interface IdeInputOptions extends InputOptions {
  /** Path to the IDE data root (e.g. ~/Library/Application Support/Qoder). */
  dataRoot: string;
  /** Path to the snapshot store JSON file. */
  snapshotStorePath: string;
  snapshotRetentionMs?: number;
}

/**
 * Base input for IDE history-snapshot polling.
 * Periodically scans IDE local DiskKV / history files, uses SnapshotStore for dedup.
 *
 * Subclass must implement:
 *   - scanHistoryEntries(): discover raw code generation events from IDE storage
 *   - buildEntry(): convert a raw event into an AgentActivityEntry
 */
export abstract class BaseIdeInput extends BaseInput {
  readonly collectionMethod = CollectionMethod.IdeSnapshotPolling;

  protected readonly dataRoot: string;
  protected readonly snapshotStore: SnapshotStore;

  constructor(opts: IdeInputOptions) {
    super(opts);
    this.dataRoot = opts.dataRoot;
    this.snapshotStore = new SnapshotStore(
      opts.snapshotStorePath,
      opts.snapshotRetentionMs,
    );
  }

  protected override async onStart(): Promise<void> {
    await this.snapshotStore.load();
  }

  protected override async onStop(): Promise<void> {
    await this.snapshotStore.flush();
  }

  protected async collect(): Promise<AgentActivityEntry[]> {
    const sinceTs = this.snapshotStore.getSuggestedSinceTimestamp();
    const rawEvents = await this.scanHistoryEntries(sinceTs);
    const entries: AgentActivityEntry[] = [];

    for (const event of rawEvents) {
      const key = this.buildSnapshotKey(event);
      if (!this.snapshotStore.shouldProcess(key)) continue;

      this.snapshotStore.markPending(key, event.sourceTimestamp);
      try {
        const entry = await this.buildEntry(event);
        if (entry) {
          entries.push(entry);
          this.snapshotStore.markProcessed(key);
        }
      } catch (err) {
        this.logger.warn('failed to build entry', { key, error: String(err) });
      }
    }

    await this.snapshotStore.flush();
    return entries;
  }

  /** Incremental IDE tracker files can end with a complete object without a newline. */
  protected async readTrackerObjects(file: string, key: string): Promise<Iterable<Record<string, unknown>>> {
    const stat = await fs.stat(file);
    const previous = this.stateStore.get(key);
    const oldOffset = previous.lastOffset ?? 0;
    const replaced = previous.extra?.inode !== undefined && previous.extra.inode !== stat.ino;
    const offset = replaced || stat.size < oldOffset ? 0 : oldOffset;
    const runtime = this.getInputRuntimeAccumulator();
    runtime?.observeBacklog(stat.size - offset);
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (stat.size === offset) {
      if (oldOffset !== offset || replaced) this.stateStore.update(key, { lastOffset: offset,
        extra: { inode: stat.ino, incompleteVersion: null } });
      return [];
    }
    if (previous.extra?.incompleteVersion === version) return [];
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(stat.size - offset);
      const bytes = await readSourceChunk(handle, buffer, 0, buffer.length, offset, runtime);
      return parseCommittedLines(buffer.subarray(0, bytes), parseObjectLine, runtime, {
        onCommit: committed => this.stateStore.update(key, {
          lastOffset: offset + committed,
          extra: { inode: stat.ino, incompleteVersion: bytes === buffer.length && committed < bytes ? version : null },
        }),
      });
    } finally { await handle.close(); }
  }

  /**
   * Scan IDE local storage for raw code generation events since the given timestamp.
   * Override in subclass.
   */
  protected abstract scanHistoryEntries(sinceTs: number): Promise<CodeGenerationEvent[]>;

  /**
   * Convert a raw code generation event into a normalized AgentActivityEntry.
   * Return null to skip the event.
   */
  protected abstract buildEntry(event: CodeGenerationEvent): Promise<AgentActivityEntry | null>;

  protected buildSnapshotKey(event: CodeGenerationEvent): string {
    return `${event.filePath}@@${event.sourceTimestamp}@@${event.agentType}`;
  }
}
