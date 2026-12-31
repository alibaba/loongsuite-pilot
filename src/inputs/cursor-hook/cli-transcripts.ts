// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildCursorCliTranscriptRecords } from '../../../assets/hooks/cursor/transcript-assembler.mjs';
import type { StateStore } from '../../checkpoints/state-store.js';
import type { AgentActivityEntry, AgentsConfig } from '../../types/index.js';

const QUIET_MS = 5000;
const MAX_TAIL = 1024 * 1024;
const SESSION = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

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
    const slug = workspaceRoot.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
    this.transcripts = path.join(cursorDir, 'projects', slug, 'agent-transcripts');
    const key = 'cursor-hook:transcripts:' + hash;
    this.since = store.get(key).lastTimestamp ?? Date.now();
    store.set(key, { lastTimestamp: this.since });
  }

  // Drain history first. A delayed hook for an already recovered turn must
  // not suppress native hooks on the next --resume of the same conversation.
  acceptHook(record: AgentActivityEntry): boolean {
    const id = record['gen_ai.session.id'];
    const turn = record['gen_ai.turn.id'];
    const time = Number(record.time_unix_nano) / 1e6;
    if (!id || !SESSION.test(id) || !turn || !Number.isFinite(time)) return true;
    const key = 'cursor-hook:cli:' + id;
    const state = this.store.get(key);
    const start = record['event.name'] === 'other';
    if (!start && state.extra?.duplicate === turn) return false;
    if (turn === state.extra?.recovered || time <= (state.lastTimestamp ?? 0)) {
      this.store.update(key, { extra: { duplicate: turn } });
      return false;
    }
    if (start || record['event.name'] === 'llm.response') {
      this.store.update(key, {
        highWatermark: Math.max(state.highWatermark ?? 0, time),
        extra: { hook: turn, duplicate: null },
      });
    }
    return true;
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
    if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs < this.since
      || stat.mtimeMs > Date.now() - QUIET_MS || (stat.mtimeMs === state.extra?.checked && stat.size === state.lastOffset)
      || (process.geteuid && stat.uid !== process.geteuid())) return [];
    if (await fs.realpath(file) !== file || !(await fs.lstat(path.join(this.chats, id, 'store.db'))).isFile()) return [];
    const fd = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    const start = Math.max(0, stat.size - MAX_TAIL);
    const tail = Buffer.alloc(stat.size - start);
    try {
      const { bytesRead } = await fd.read(tail, 0, tail.length, start);
      const current = await fd.stat();
      if (bytesRead !== tail.length || current.ino !== stat.ino || current.dev !== stat.dev
        || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) return [];
    } finally {
      await fd.close();
    }
    this.store.update(key, { lastOffset: stat.size, extra: { checked: stat.mtimeMs } });
    const turn = completedTurn(tail, start);
    if (!turn) return [];
    const hash = createHash('sha256').update(file + '\0' + turn.offset).digest('hex').slice(0, 24);
    const turnId = id + ':transcript:' + hash;
    // The terminal row can be committed after the hook. Cover that exact
    // prompt offset even if the filesystem clock is ahead of the event.
    if (turnId === state.extra?.covered) return [];
    const hook = state.extra?.hook;
    const native = typeof hook === 'string' && hook.startsWith(id + ':transcript:');
    const covered = native ? hook === turnId : hook && stat.mtimeMs <= (state.highWatermark ?? 0) + QUIET_MS;
    if (covered) {
      this.store.update(key, { extra: { covered: turnId, hook: null } });
      return [];
    }
    if (state.extra?.recovered === turnId) return [];
    const records = buildCursorCliTranscriptRecords(turn.rows, id, turnId, this.options.workspaceRoot,
      Math.trunc(stat.mtimeMs), { agents: this.options.agents });
    if (records.length) this.store.update(key, { lastTimestamp: stat.mtimeMs, extra: { recovered: turnId } });
    return records;
  }
}

// On resume Cursor replaces the previous turn_ended line. Walk back only
// through the last complete turn, never through a partial leading row.
function completedTurn(tail: Buffer, start: number) {
  if (tail.at(-1) !== 10) return;
  const rows = [];
  let end = tail.length - 1;
  for (let index = 0; index <= 64 && end > 0; index++) {
    const offset = tail.lastIndexOf(10, end - 1) + 1;
    if (offset === 0 && start !== 0) return;
    const row = JSON.parse(tail.toString('utf8', offset, end));
    if (index === 0) {
      if (row?.type !== 'turn_ended' || row.status !== 'success') return;
    } else if (row?.role === 'assistant') {
      rows.push(row);
    } else if (row?.role === 'user' && rows.length) {
      return { rows: [row, ...rows.reverse()], offset: start + offset };
    } else {
      return;
    }
    end = offset - 1;
  }
}
