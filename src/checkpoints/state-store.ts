import { isDeepStrictEqual } from 'node:util';
import { InputState } from '../types/index.js';
import { readJsonFile, writeJsonFile } from '../utils/fs-utils.js';
import { CheckpointJournal } from './checkpoint-journal.js';

/** Serializable representation of the in-memory map. */
type StateFileShape = Record<string, InputState>;

function cloneState(s: InputState): InputState {
  return {
    ...s,
    ...(s.extra && typeof s.extra === 'object' ? { extra: { ...s.extra } } : {}),
  };
}

// A rollout owns one file cursor and participates in the shared delegation
// state. A blocked file must not freeze every other file under the same input.
type OutputScope = string | { root: string; file: string };

function covers(scope: OutputScope, id: string): boolean {
  return typeof scope === 'string'
    ? id === scope || id.startsWith(scope + ':')
    : id === scope.root || id === scope.file;
}

export class StateStore {
  private readonly states: Map<string, InputState> = new Map();
  private readonly filePath: string;
  private readonly journal?: CheckpointJournal;
  private revision = 0;
  private persistedRevision = 0;
  private readonly inputRevisions = new Map<string, number>();
  private readonly extraRevisions = new Map<string, Map<string, number>>();
  private savePromise: Promise<void> | null = null;
  private readonly saveHolds = new Set<Promise<void>>();
  private saveFailure: { error: unknown } | null = null;
  private durableStates: StateFileShape = {};
  private rewriteOnSave = false;
  private readonly scopedHolds = new Map<OutputScope, Set<Promise<void>>>();
  private readonly scopedFailures = new Map<OutputScope, unknown>();

  // Only files that changed shared facts need to commit with the root.
  // Ordinary quota waits must not prevent a sibling from saving those facts.
  private readonly sharedWriters = new Map<string, { root: string; revision: number }>();

  linkSharedChange(root: string, file: string): void {
    this.sharedWriters.set(file, { root, revision: this.revision });
  }

  // A sibling can keep our checkpoint off disk, but must not stop us
  // reading the terminal that could free space for its pending delivery.
  isOutputBlocked(id: string): boolean {
    for (const scope of this.scopedHolds.keys()) if (covers(scope, id)) return true;
    return this.hasSaveFailure(id);
  }

  private scopeFor(id: string): OutputScope | undefined {
    return [...this.scopedHolds.keys(), ...this.scopedFailures.keys()]
      .find(scope => {
        if (typeof scope === 'string') return covers(scope, id);
        if (scope.file === id) return true;
        return this.sharedWriters.has(scope.file) &&
          (scope.root === id || this.sharedWriters.get(id)?.root === scope.root);
      });
  }

  hasSaveFailure(id: string): boolean {
    return this.saveFailed || [...this.scopedFailures.keys()].some(scope => covers(scope, id));
  }

  constructor(filePath: string, options: { incremental?: boolean } = {}) {
    if (options.incremental) this.journal = new CheckpointJournal(filePath);
    this.filePath = filePath;
  }

  async load(migrate?: (states: StateFileShape) => boolean): Promise<void> {
    const data = await readJsonFile<StateFileShape | null>(this.filePath);
    await this.journal?.recover(data);
    // A lossless encoding migration must run before cloning large legacy data.
    // Persist through the regular atomic save path, respecting output holds.
    this.rewriteOnSave = !!(data && migrate?.(data));
    this.states.clear();
    this.sharedWriters.clear();
    this.durableStates = structuredClone(data ?? {});
    this.inputRevisions.clear();
    this.extraRevisions.clear();
    if (!data || typeof data !== 'object' || data === null) {
      this.revision = 0;
      this.persistedRevision = 0;
      return;
    }
    for (const [id, st] of Object.entries(data)) {
      if (st && typeof st === 'object') {
        this.states.set(id, cloneState(st as InputState));
      }
    }
    this.revision = this.rewriteOnSave ? 1 : 0;
    this.persistedRevision = 0;
  }

  get waitingForOutput(): boolean { return this.saveHolds.size > 0 || this.scopedHolds.size > 0; }

  get saveFailed(): boolean { return this.saveFailure !== null; }

  /** A settled save promise may have failed; only written revisions are durable. */
  isPersisted(inputId: string, extraKey?: string): boolean {
    const revision = extraKey === undefined ? this.inputRevisions.get(inputId)
      : this.extraRevisions.get(inputId)?.get(extraKey);
    return !this.saveFailure && !this.scopeFor(inputId) && (revision ?? 0) <= this.persistedRevision;
  }

  private trackExtraRevision(inputId: string, previous: InputState, next: InputState): void {
    const before = previous.extra ?? {};
    const after = next.extra ?? {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[key] === after[key]) continue;
      let revisions = this.extraRevisions.get(inputId);
      if (!revisions) { revisions = new Map(); this.extraRevisions.set(inputId, revisions); }
      revisions.set(key, this.revision);
    }
  }

  /** Do not checkpoint source progress before its output has been durably accepted. */
  holdSaveUntil(promise: Promise<void>, inputId?: OutputScope): void {
    if (inputId) {
      let holds = this.scopedHolds.get(inputId);
      if (!holds) { holds = new Set(); this.scopedHolds.set(inputId, holds); }
      holds.add(promise);
      const settled = (error?: unknown) => {
        if (error !== undefined) this.scopedFailures.set(inputId, error);
        holds!.delete(promise);
        if (!holds!.size) this.scopedHolds.delete(inputId);
        // An ACK must cause a new save even if the held changes were omitted
        // from a concurrent save made by another input.
        this.revision++;
        const keys = typeof inputId === 'string'
          ? new Set([...this.states.keys(), ...this.inputRevisions.keys()]) : new Set([inputId.file]);
        if (typeof inputId !== 'string' && this.sharedWriters.has(inputId.file) && !this.scopeFor(inputId.root)) {
          keys.add(inputId.root);
          // Revisit siblings omitted from an earlier save with this root.
          for (const [file, writer] of this.sharedWriters) {
            if (writer.root === inputId.root) keys.add(file);
          }
        }
        for (const id of keys) {
          if (typeof inputId === 'string' && !covers(inputId, id)) continue;
          this.inputRevisions.set(id, this.revision);
          const revisions = this.extraRevisions.get(id);
          if (revisions) for (const key of revisions.keys()) revisions.set(key, this.revision);
        }
      };
      void promise.then(() => settled(), error => settled(error));
      return;
    }
    this.saveHolds.add(promise);
    // Keep one failure until restart without retaining every settled promise.
    // Later saves must not advance offsets that recovery still needs to replay.
    void promise.then(
      () => { this.saveHolds.delete(promise); },
      error => {
        this.saveFailure ??= { error };
        this.saveHolds.delete(promise);
      },
    );
  }

  save(): Promise<void> {
    if (this.saveFailure) return Promise.reject(this.saveFailure.error);
    if (this.persistedRevision === this.revision && this.saveHolds.size === 0) {
      return Promise.resolve();
    }

    if (!this.savePromise) {
      this.savePromise = Promise.resolve().then(() => this.flushPendingRevisions());
    }

    return this.savePromise;
  }

  get(inputId: string): InputState {
    return this.states.get(inputId) ?? {};
  }

  /** Return only the last state successfully written to disk, never a held cursor. */
  getPersistedState(inputId: string): InputState | undefined {
    const state = this.durableStates[inputId];
    return state ? structuredClone(state) : undefined;
  }

  set(inputId: string, state: InputState): void {
    const previous = this.get(inputId);
    this.states.set(inputId, cloneState(state));
    this.revision++;
    this.inputRevisions.set(inputId, this.revision);
    this.trackExtraRevision(inputId, previous, state);
  }

  update(inputId: string, partial: Partial<InputState>): void {
    const current = { ...this.get(inputId) };
    const merged = { ...current, ...partial };
    if (partial.extra && current.extra && typeof current.extra === 'object' && typeof partial.extra === 'object') {
      merged.extra = { ...current.extra, ...partial.extra };
    }
    this.states.set(inputId, cloneState(merged));
    this.revision++;
    this.inputRevisions.set(inputId, this.revision);
    this.trackExtraRevision(inputId, current, merged);
  }

  delete(inputId: string): boolean {
    const previous = this.get(inputId);
    const deleted = this.states.delete(inputId);
    if (deleted) {
      this.revision++;
      this.inputRevisions.set(inputId, this.revision);
      this.trackExtraRevision(inputId, previous, {});
    }
    return deleted;
  }

  keys(): string[] {
    return Array.from(this.states.keys());
  }

  getOffset(inputId: string): number {
    return this.get(inputId).lastOffset ?? 0;
  }

  setOffset(inputId: string, offset: number): void {
    this.update(inputId, { lastOffset: offset });
  }

  getRowId(inputId: string): number {
    return this.get(inputId).lastRowId ?? 0;
  }

  setRowId(inputId: string, rowId: number): void {
    this.update(inputId, { lastRowId: rowId });
  }

  /** After producers stop, export only the acknowledged, successfully saved state. */
  async compact(): Promise<void> {
    await this.savePromise;
    await this.journal?.compact(this.durableStates);
  }

  private async flushPendingRevisions(): Promise<void> {
    try {
      while (true) {
        if (this.saveFailure) throw this.saveFailure.error;
        if (this.saveHolds.size > 0) {
          await Promise.all([...this.saveHolds]);
          continue;
        }
        if (this.persistedRevision >= this.revision) return;
        const targetRevision = this.revision;
        // Durable snapshots never alias live cursors. Share unchanged subtrees
        // so equality and journal diff can skip them by identity. A scoped ACK
        // gives deferred changes a fresh revision, including pending deletes.
        const out = { ...this.durableStates };
        for (const [id, revision] of this.inputRevisions) {
          if (revision <= this.persistedRevision || this.scopeFor(id)) continue;
          const state = this.states.get(id);
          if (!state) {
            delete out[id];
            continue;
          }
          Object.defineProperty(out, id, {
            value: structuredClone(state), enumerable: true, configurable: true, writable: true,
          });
        }

        if (this.rewriteOnSave || !isDeepStrictEqual(out, this.durableStates)) {
          if (this.journal) await this.journal.write(this.durableStates, out, this.rewriteOnSave);
          else await writeJsonFile(this.filePath, out);
          this.rewriteOnSave = false;
        }
        this.durableStates = out;
        this.persistedRevision = targetRevision;
        for (const [file, writer] of this.sharedWriters) {
          if (writer.revision <= targetRevision && !this.scopeFor(file)
            && (this.inputRevisions.get(file) ?? 0) <= targetRevision) this.sharedWriters.delete(file);
        }
        for (const [id, revision] of this.inputRevisions) {
          if (!Object.hasOwn(out, id) && !this.states.has(id) && revision <= this.persistedRevision) {
            this.inputRevisions.delete(id);
          }
        }
        for (const [id, revisions] of this.extraRevisions) {
          if (this.scopeFor(id)) continue;
          const extra = this.states.get(id)?.extra ?? {};
          for (const [key, revision] of revisions) {
            if (!(key in extra) && revision <= this.persistedRevision) revisions.delete(key);
          }
          if (!revisions.size) this.extraRevisions.delete(id);
        }
      }
    } finally {
      this.savePromise = null;
    }
  }
}
