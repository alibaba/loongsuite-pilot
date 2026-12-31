// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import type { AgentActivityEntry, JsonValue } from '../types/index.js';

const MAX_SESSIONS = 32;
const MAX_TURNS = 4;
const MAX_BYTES = 64 * 1024;

interface Turn {
  id: string;
  end: number;
  messages: JsonValue[];
  bytes: number;
}

function sessionKey(record: AgentActivityEntry): string {
  return JSON.stringify([record['gen_ai.agent.type'], record['user.id'], record['gen_ai.session.id'],
    record['workspace.path'] ?? record['agent.cursor-cli.cwd']]);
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
  const bytes = Buffer.byteLength(JSON.stringify(messages));
  return { id: request['gen_ai.turn.id']!, end: Number(response.time_unix_nano), messages, bytes };
}

/** Only use policy-filtered turns observed by this flusher, never pre-install transcripts. */
export class CursorHistory {
  private readonly sessions = new Map<string, Turn[]>();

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
    this.sessions.delete(key);
    if (!current) return records;
    const history = turns.flatMap(t => t.messages);
    if (current.bytes <= MAX_BYTES) {
      turns.push(current);
      while (turns.length > MAX_TURNS || turns.reduce((n, t) => n + t.bytes, 0) > MAX_BYTES) turns.shift();
      if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
      this.sessions.set(key, turns);
    }

    if (!history.length) return records;
    return records.map(record => {
      const input = record['gen_ai.input.messages'];
      if (record['event.name'] !== 'llm.request' || record['gen_ai.agent.scope'] === 'subagent'
        || !Array.isArray(input) || !input.length) return record;
      return { ...record, 'gen_ai.input.messages': [...history, ...input] };
    });
  }
}
