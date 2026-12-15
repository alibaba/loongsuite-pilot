import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { AgentActivityEntry } from '../types/index.js';

const INPUT_FIELDS = [
  'gen_ai.context.window_size', 'gen_ai.conversation.compacted',
  'gen_ai.context.version', 'gen_ai.context.previous_version', 'gen_ai.context.replacement.boundary',
  'gen_ai.context.content.availability', 'gen_ai.context.compress.id', 'gen_ai.context.source_span_ids',
  'gen_ai.context.source.scope', 'gen_ai.context.source.complete', 'gen_ai.context.retained_message_ids',
  'agent.codex.context.sampled_through_sequence', 'agent.pi.context.first_kept_entry_id',
];
const RESPONSE_FIELDS = [
  'gen_ai.context.window_size', 'gen_ai.context.tokens_used', 'gen_ai.context.window_utilization',
];

interface Call {
  request?: AgentActivityEntry;
  response?: AgentActivityEntry;
  ambiguous?: boolean;
}

function indexUnique(index: Map<string, Call | null>, key: string, call: Call): void {
  index.set(key, index.has(key) ? null : call);
}

function startKey(trace: unknown, turn: unknown, time: string): string | undefined {
  return trace && turn && time ? JSON.stringify([trace, turn, time]) : undefined;
}

/** Index the entire turn once, before the SDK splits a long trace into batches.
 * The request owns input lineage. Only its response owns final occupancy. */
export function prepareInferenceContext(records: AgentActivityEntry[]) {
  if (!records.some(r => r['gen_ai.context.version'] !== undefined || r['gen_ai.conversation.compacted']
    || r['gen_ai.context.window_size'] !== undefined || r['gen_ai.context.tokens_used'] !== undefined
    || r['gen_ai.context.window_utilization'] !== undefined)) return;

  const calls = new Map<string, Call>();
  const byResponse = new Map<string, Call | null>();
  const byStart = new Map<string, Call | null>();
  for (const record of records) {
    const name = record['event.name'];
    const step = record['gen_ai.step.id'];
    if (!step || (name !== 'llm.request' && name !== 'llm.response')) continue;
    const key = JSON.stringify([record['gen_ai.session.id'], record['gen_ai.turn.id'], step]);
    const call = calls.get(key) ?? {};
    calls.set(key, call);
    const side = name === 'llm.request' ? 'request' : 'response';
    if (call[side]) call.ambiguous = true;
    call[side] = record;
    if (side === 'response') {
      const id = record['gen_ai.response.id'];
      if (id) indexUnique(byResponse, id, call);
    } else {
      const start = startKey(record.trace_id, record['gen_ai.turn.id'], record.time_unix_nano);
      if (start) indexUnique(byStart, start, call);
    }
  }

  return (spans: ReadableSpan[]) => {
    for (const span of spans) {
      if (span.attributes['gen_ai.span.kind'] !== 'LLM') continue;
      const id = span.attributes['gen_ai.response.id'];
      let call = typeof id === 'string' ? byResponse.get(id) : undefined;
      if (!id) {
        // Some Pi backends have no response ID. Require an unambiguous
        // trace, turn and exact request start instead of positional pairing.
        const [seconds, nanos] = span.startTime;
        const key = startKey(span.spanContext().traceId, span.attributes['gen_ai.turn.id'],
          String(BigInt(seconds) * 1_000_000_000n + BigInt(nanos)));
        if (key) call = byStart.get(key);
        if (call?.request?.['gen_ai.response.id'] || call?.response?.['gen_ai.response.id']) continue;
      }
      if (!call || call.ambiguous || !call.request || !call.response) continue;
      const { request, response } = call;
      // The SDK's turn-wide delta fold cannot cross a native replacement.
      if (request['gen_ai.conversation.compacted'] === true
        && request['gen_ai.context.content.availability'] === 'unavailable'
        && (!Array.isArray(request['gen_ai.input.messages']) || request['gen_ai.input.messages'].length === 0)) {
        delete span.attributes['gen_ai.input.messages'];
      }
      for (const key of INPUT_FIELDS) {
        const value = request[key];
        if (typeof value === 'string' || typeof value === 'boolean'
          || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
          || (Array.isArray(value) && value.every(item => typeof item === 'string'))) {
          span.attributes[key] = value as string | boolean | number | string[];
        }
      }
      for (const key of RESPONSE_FIELDS) {
        const value = response[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) span.attributes[key] = value;
      }
      const method = response['gen_ai.context.counting.method'];
      if (method && response['gen_ai.context.tokens_used'] !== undefined) span.attributes['gen_ai.context.counting.method'] = method;
    }
  };
}
