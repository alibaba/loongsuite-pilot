// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import type { StateStore } from '../checkpoints/state-store.js';
import type { AgentActivityEntry, AgentsConfig, JsonValue } from '../types/index.js';

const MAX_SESSIONS = 32;
const MAX_TURNS = 16;
const MAX_BYTES = 64 * 1024;

interface Turn {
  id: string;
  end: number;
  fingerprint: string;
  messages: JsonValue[];
  bytes: number;
}

function sessionKey(record: AgentActivityEntry): string {
  return JSON.stringify([record['gen_ai.agent.type'], record['user.id'], record['gen_ai.session.id'],
    record['workspace.path'] ?? record['agent.cursor-cli.cwd'] ?? record['agent.cursor.cwd']]);
}

function isObject(value: JsonValue): value is Record<string, JsonValue> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Both assemblers supply cumulative input within a turn. The last request
// already includes the tool exchanges. Keep visible messages, not reasoning.
function completedTurn(request: AgentActivityEntry, response?: AgentActivityEntry): Turn | undefined {
  const input = request['gen_ai.input.messages'];
  if (!response || response['error.type'] || !request['gen_ai.step.id']
    || response['gen_ai.step.id'] !== request['gen_ai.step.id']) return;
  const status = response['agent.cursor.stop_status'];
  const reason = response['gen_ai.response.finish_reasons']?.[0];
  if ((status && status !== 'completed') || (reason ? reason !== 'stop' : !response['gen_ai.turn.end'])) return;
  const output = response['gen_ai.output.messages'];
  if (!Array.isArray(input) || !isObject(input[0]) || input[0].role !== 'user' || !Array.isArray(output)) return;
  const answer = output[0];
  if (!isObject(answer) || answer.role !== 'assistant' || !Array.isArray(answer.parts)
    || answer.parts.some(p => isObject(p) && p.type === 'tool_call')) return;
  const messages: JsonValue[] = [];
  for (const message of [...input, answer]) {
    if (!isObject(message) || !Array.isArray(message.parts)) return;
    const parts = message.parts.filter(p => isObject(p) && p.type !== 'reasoning');
    if (message === answer && !parts.some(p => isObject(p) && p.type === 'text' && p.content)) return;
    if (parts.length) messages.push({ role: message.role, parts });
  }
  const serialized = JSON.stringify(messages);
  const bytes = Buffer.byteLength(serialized);

  const id = request['gen_ai.turn.id']!;
  const end = Number(response.time_unix_nano);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([sessionKey(request), id, end, request['event.id'], response['event.id']]))
    .update(serialized).digest('hex');
  return { id, end, messages, bytes, fingerprint };
}

/** Only use policy-filtered turns observed by this flusher, never pre-install transcripts. */
export class CursorHistory {
  private readonly sessions = new Map<string, Turn[]>();

  private ready?: Promise<void>;
  private readonly target: string;

  constructor(
    private readonly store?: StateStore,
    private readonly readTurns?: (ids: Set<string>) => Promise<AgentActivityEntry[]>,
    target = '',
    agents: AgentsConfig = {},
  ) {
    // Tool names remain in visible messages even when catalog capture is off.
    // Do not reclassify those calls after a policy change.
    const desktop = agents.cursor;
    const cli = agents['cursor-cli'] ?? desktop;
    this.target = JSON.stringify([target, desktop?.captureToolDefinitions !== false, cli?.captureToolDefinitions !== false]);
  }

  restore(): Promise<void> {
    return this.ready ??= this.load().catch(() => this.sessions.clear());
  }

  // Only retain fingerprints in the input checkpoint. A changed source, identity,
  // capture policy or mask must never restore content we did not previously export.
  private async load(): Promise<void> {
    const extra = this.store?.getPersistedState('cursor-hook')?.extra;
    if (extra?.cursorTarget !== this.target) return;
    const index = extra.cursorHistory;
    if (!this.readTurns || !Array.isArray(index) || !index.length || index.length > MAX_SESSIONS
      || index.some(list => !Array.isArray(list) || list.length > MAX_TURNS)) return;
    const ids = new Set<string>(index.flat().map(item => item[0]));
    const rows = await this.readTurns(ids);
    const requests = new Map<string, AgentActivityEntry>();
    const responses = new Map<string, AgentActivityEntry>();
    for (const row of rows) {
      if (row['gen_ai.agent.scope'] === 'subagent' || !row['gen_ai.turn.id']) continue;
      if (row['event.name'] === 'llm.request') requests.set(row['gen_ai.turn.id'], row);
      if (row['event.name'] === 'llm.response') responses.set(row['gen_ai.turn.id'], row);
    }
    for (const list of index) {
      // A gap invalidates the prefix. Only retain a contiguous recent suffix.
      const recent: Turn[] = [];
      let key: string | undefined;
      for (const [id, fingerprint] of [...list].reverse()) {
        const request = requests.get(id);
        if (!request || (key && key !== sessionKey(request))) break;
        const turn = completedTurn(request, responses.get(id));
        if (!turn || turn.fingerprint !== fingerprint) break;
        key = sessionKey(request);
        recent.push(turn);
      }
      if (!key) continue;
      for (const turn of recent.reverse()) this.remember(key, turn);
    }
  }

  private remember(key: string, turn: Turn): void {
    const turns = this.sessions.get(key) ?? [];
    this.sessions.delete(key);
    if (turn.bytes > MAX_BYTES) return;
    turns.push(turn);
    while (turns.length > MAX_TURNS || turns.reduce((n, t) => n + t.bytes, 0) > MAX_BYTES) turns.shift();
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(key, turns);
  }

  clear(): void {
    this.sessions.clear();
  }

  prepare(records: AgentActivityEntry[]): AgentActivityEntry[] {
    const root = records.filter(r => r['gen_ai.agent.scope'] !== 'subagent'
      && (r['event.name'] === 'llm.request' || r['event.name'] === 'llm.response'));
    const requests = root.filter(r => r['event.name'] === 'llm.request');
    const first = requests[0];
    if (!first?.['gen_ai.session.id'] || !first['gen_ai.turn.id']) return records;
    const key = sessionKey(first);
    if (root.some(r => sessionKey(r) !== key || r['gen_ai.turn.id'] !== first['gen_ai.turn.id'])) return records;
    const turns = this.sessions.get(key) ?? [];
    const last = turns.at(-1);
    if (last && (!(last.end < Number(first.time_unix_nano))
      || turns.some(t => t.id === first['gen_ai.turn.id']))) return records;

    const current = completedTurn(requests.at(-1)!, root.filter(r => r['event.name'] === 'llm.response').at(-1));
    const history = turns.flatMap(t => t.messages);
    if (current) this.remember(key, current);
    else this.sessions.delete(key);
    this.store?.update('cursor-hook', { extra: {
      cursorTarget: this.target,
      cursorHistory: [...this.sessions.values()].map(list => list.map(t => [t.id, t.fingerprint])),
    } });
    if (!current || !history.length) return records;
    return records.map(record => {
      const input = record['gen_ai.input.messages'];
      if (record['event.name'] !== 'llm.request' || record['gen_ai.agent.scope'] === 'subagent'
        || !Array.isArray(input) || !input.length) return record;
      return { ...record, 'gen_ai.input.messages': [...history, ...input] };
    });
  }
}
