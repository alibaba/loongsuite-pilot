// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildCursorCliTranscriptRecords, cursorCliPromptMatches, readCliTurn, cliTranscriptDir, SESSION,
} from '../../../assets/hooks/cursor/transcript-assembler.mjs';
import type { StateStore } from '../../checkpoints/state-store.js';
import type { AgentActivityEntry, AgentsConfig } from '../../types/index.js';

const QUIET_MS = 5000;

export interface TranscriptOptions {
  workspaceRoot: string;
  agents: AgentsConfig;
  cursorDir?: string;
}

// Cursor IDE shares projects/ with the CLI. Only accept a matching native CLI
// chat in the configured workspace; never infer a workspace from a lossy slug.
export class CliTranscripts {
  private readonly chats: string;
  private readonly transcripts: string;
  private readonly since: number;

  constructor(private store: StateStore, private options: TranscriptOptions) {
    const { workspaceRoot, cursorDir = path.join(os.homedir(), '.cursor') } = options;
    // Cursor uses the MD5 of the absolute workspace path as its chat directory.
    const hash = createHash('md5').update(workspaceRoot).digest('hex');
    const xdg = process.env.XDG_CONFIG_HOME;
    const config = xdg && path.isAbsolute(xdg) ? path.join(xdg, 'cursor') : cursorDir;
    this.chats = path.join(config, 'chats', hash);
    this.transcripts = cliTranscriptDir(cursorDir, workspaceRoot);
    const key = 'cursor-hook:transcripts:' + hash;
    this.since = store.get(key).lastTimestamp ?? Date.now();
    store.set(key, { lastTimestamp: this.since });
  }

  // Drain history first. A delayed hook for an already recovered turn must
  // not suppress native hooks on the next --resume of the same conversation.
  async acceptHook(record: AgentActivityEntry, raw: Record<string, unknown>): Promise<boolean> {
    const id = record['gen_ai.session.id'];
    const turn = record['gen_ai.turn.id'];
    const time = Number(record.time_unix_nano) / 1e6;
    if (!id || !SESSION.test(id) || !turn || !Number.isFinite(time)) return true;
    const key = 'cursor-hook:cli:' + id;
    const state = this.store.get(key);
    const extra = state.extra;
    const start = record['event.name'] === 'other';
    const response = record['event.name'] === 'llm.response';
    // A late response cannot extend Stop past another resume. Only legacy
    // batches without a Stop boundary may retry the first user row.
    if (!start && extra?.duplicate === turn) return false;
    if (!start && extra?.hook === turn && !(response && extra.retryFirst)) return true;

    const prefix = id + ':transcript:';
    const pinned = turn.startsWith(prefix) ? turn : raw._cursorTranscriptTurn;
    const identity = typeof pinned === 'string' && pinned.startsWith(prefix) ? pinned : undefined;
    if (identity ? identity === extra?.recovered : time <= (state.lastTimestamp ?? 0)) {
      this.store.update(key, { extra: { duplicate: turn } });
      return false;
    }
    if (!start && !response) return true;

    // An older batch can arrive last. Keep coverage of the newer resume.
    const terminal = raw._cursorTranscriptUntil;
    const until = typeof terminal === 'number' ? terminal : time;
    const batch = { hook: turn, duplicate: null, retryFirst: false };
    if (until < Number(extra?.coveredAt ?? 0)) {
      this.store.update(key, { extra: batch });
      return true;
    }
    const covered = identity ?? await this.earlyOffset(id, record, time, until).catch(() => undefined);
    batch.retryFirst = start && !identity && terminal == null && covered == null;
    this.store.update(key, { extra: { ...batch, covered, coveredAt: until } });
    return true;
  }

  // Without a pinned ID, only a file version inside this hook's lifetime
  // can cover a resume. The first hook may precede even the first user row.
  private async earlyOffset(id: string, hook: AgentActivityEntry, since: number, until: number) {
    const file = path.join(this.transcripts, id, id + '.jsonl');
    const stat = await fs.lstat(file);
    if (stat.mtimeMs < this.since || stat.mtimeMs > until) return;
    if (!(await fs.lstat(path.join(this.chats, id, 'store.db'))).isFile()) return;
    if (!stat.size && stat.isFile()) return 0;
    const turn = await readCliTurn(file, id, stat, true);
    if (!turn || (turn.offset > 0 && stat.mtimeMs <= since)) return;
    if (cursorCliPromptMatches(turn.rows[0], hook['gen_ai.input.messages_delta'])) return turn.offset;
  }

  async collect(): Promise<AgentActivityEntry[]> {
    const out: AgentActivityEntry[] = [];
    const dirs = await fs.readdir(this.chats, { withFileTypes: true }).catch(() => []);
    for (const dir of dirs) {
      if (!dir.isDirectory() || !SESSION.test(dir.name)) continue;
      try {
        out.push(...await this.read(dir.name));
      } catch {
        // A missing, rotated or unreadable transcript must not block other sessions.
      }
    }
    return out;
  }

  private async read(id: string): Promise<AgentActivityEntry[]> {
    const key = 'cursor-hook:cli:' + id;
    const state = this.store.get(key);
    const file = path.join(this.transcripts, id, id + '.jsonl');
    const stat = await fs.lstat(file);
    const checked = stat.mtimeMs === state.extra?.checked && stat.size === state.lastOffset;
    if (checked || stat.mtimeMs > Date.now() - QUIET_MS || stat.mtimeMs < this.since) return [];
    if (!(await fs.lstat(path.join(this.chats, id, 'store.db'))).isFile()) return [];
    const turn = await readCliTurn(file, id, stat);
    this.store.update(key, { lastOffset: stat.size, extra: { checked: stat.mtimeMs } });
    if (!turn || turn.offset === state.extra?.covered) return [];
    const turnId = turn.turnId;
    if (turnId === state.extra?.covered || turnId === state.extra?.recovered) return [];
    const records = buildCursorCliTranscriptRecords(turn.rows, id, turnId, this.options.workspaceRoot,
      Math.trunc(stat.mtimeMs), { agents: this.options.agents });
    if (records.length) this.store.update(key, { lastTimestamp: stat.mtimeMs, extra: { recovered: turnId } });
    return records;
  }
}
