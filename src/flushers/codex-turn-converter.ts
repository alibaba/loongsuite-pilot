import { createHash } from 'node:crypto';
import { ROOT_CONTEXT, trace, TraceFlags } from '@opentelemetry/api';
import { convertEventLogToTrace, type EventLogRecord, type ExtendedTelemetryHandler } from '@loongsuite/otel-util-genai';
import { prepareIndependentTurn } from './delegated-turn-converter.js';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';

type Options = NonNullable<Parameters<typeof convertEventLogToTrace>[1]>;
const WORK_KEYS = [
  'gen_ai.agent.id', 'gen_ai.agent.scope', 'gen_ai.agent.depth',
  'gen_ai.agent.parent.id', 'gen_ai.agent.parent.invocation.id',
  'gen_ai.subagent.parent_tool_call.id',
] as const;
const OUTGOING_KEYS = ['gen_ai.agent.invocation.id', 'gen_ai.agent.peer.id'] as const;
const TOOL_DEFINITIONS = 'gen_ai.tool.definitions';
const TOOL_SOURCE = 'agent.codex.tool_definitions_source';

function consensus(records: EventLogRecord[], keys: readonly string[]): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const values = new Set(records.map(r => r[key]));
    if (values.size === 1 && !values.has(undefined)) fields[key] = records[0]?.[key];
  }
  return fields;
}

function stableId(parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
}

/** Convert one native Codex turn. The virtual child ENTRY is transparent only
 * when every record agrees on its real upstream context. Operation parent IDs
 * in audit records are retained; they are not the subtree attachment marker. */
export function convertCodexTurn(
  records: EventLogRecord[],
  options: Options & { handler: ExtendedTelemetryHandler; idGenerator: ReservedSpanIdGenerator },
) {
  const prepared = prepareCodexTurn(records, options);
  prepared.takeRequestTools?.(prepared.records);
  const result = convertEventLogToTrace(prepared.records, { ...options, handler: prepared.handler });
  return { ...result, spanCount: result.spanCount - prepared.removedEntryCount };
}

/** Preserve native/deterministic IDs and delegated context for either executor. */
export function prepareCodexTurn(
  records: EventLogRecord[],
  options: { handler: ExtendedTelemetryHandler; idGenerator: ReservedSpanIdGenerator },
) {
  const first = records[0];
  if (!first) return { records, handler: options.handler, removedEntryCount: 0 };
  const attachment = first['agent.codex.parent_span_id'];
  const traceId = first.trace_id;
  const delegated = first['agent.codex.delegated'] === true
    && typeof traceId === 'string' && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId)
    && typeof attachment === 'string' && /^[0-9a-f]{16}$/.test(attachment) && !/^0+$/.test(attachment)
    && records.every(r => r.trace_id === traceId && r['agent.codex.parent_span_id'] === attachment
      && r['agent.codex.delegated'] === true);
  const parent = delegated ? trace.setSpanContext(ROOT_CONTEXT, {
    traceId: String(traceId), spanId: String(attachment), traceFlags: TraceFlags.SAMPLED,
  }) : undefined;
  const session = String(first['gen_ai.session.id']);
  const rawTurn = String(first['agent.codex.transcript_turn_id'] ?? first['gen_ai.turn.id']);
  const byStep = new Map<unknown, EventLogRecord[]>();
  const byResponse = new Map<unknown, EventLogRecord[]>();
  const byCall = new Map<unknown, EventLogRecord[]>();
  function index(map: Map<unknown, EventLogRecord[]>, key: unknown, record: EventLogRecord) {
    const group = map.get(key) ?? [];
    group.push(record);
    map.set(key, group);
  }
  let syntheticEnd: EventLogRecord | undefined;
  for (const record of records) {
    const name = record['event.name'];
    if (name === 'other') {
      if (record['gen_ai.turn.end'] === true && record['agent.codex.synthetic_parent'] === true
        && record.parent_span_id === '0000000000000001' && record.trace_id && record['agent.codex.transcript_turn_id']) {
        syntheticEnd = record;
      }
      continue;
    }
    index(byStep, record['gen_ai.step.id'] || undefined, record);
    if (name === 'llm.request' || name === 'llm.response') index(byResponse, record['gen_ai.response.id'], record);
    if (name === 'tool.call' || name === 'tool.result') index(byCall, record['gen_ai.tool.call.id'], record);
  }
  function llmPair(id: string | undefined) {
    const pair = id ? byResponse.get(id) : undefined;
    if (pair?.length !== 2) return;
    const request = pair.find(r => r['event.name'] === 'llm.request');
    const response = pair.find(r => r['event.name'] === 'llm.response');
    if (!request?.['gen_ai.step.id'] || request['gen_ai.step.id'] !== response?.['gen_ai.step.id']) return;
    if (pair.some(r => r['gen_ai.session.id'] !== session || r['gen_ai.turn.id'] !== first['gen_ai.turn.id'])) return;
    return { request, response };
  }
  function reasoningCount(id: string | undefined) {
    const count = llmPair(id)?.response?.['gen_ai.usage.reasoning_output_tokens'];
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }

  // A partial total would understate the turn. A reported zero is meaningful.
  function reasoningTotal() {
    if (!byResponse.size) return;
    let total = 0;
    for (const id of byResponse.keys()) {
      const count = typeof id === 'string' ? reasoningCount(id) : undefined;
      if (count === undefined) return;
      total += count;
    }
    if (Number.isSafeInteger(total)) return total;
  }
  const steps = [...byStep.keys()];
  // The SDK promotes the first catalog to every LLM and the AGENT. Move
  // scoped definitions off its input after policy filtering and journal
  // restore, then consume them on the matching LLM (including explicit []).
  const catalogs = new Map<string, Record<string, string>>();
  function takeRequestTools(batch: EventLogRecord[]) {
    for (const record of batch) {
      const tools = record[TOOL_DEFINITIONS];
      delete record[TOOL_DEFINITIONS];
      const id = record['gen_ai.response.id'];
      if (record['event.name'] !== 'llm.request' || typeof id !== 'string' || !id || !Array.isArray(tools)) continue;
      const pair = llmPair(id);
      if (!pair || pair.request['gen_ai.step.id'] !== record['gen_ai.step.id']) continue;
      const source = pair.request[TOOL_SOURCE];
      catalogs.set(id, {
        [TOOL_DEFINITIONS]: JSON.stringify(tools),
        ...(source === 'request' || source === 'rollout' ? { [TOOL_SOURCE]: source } : {}),
      });
    }
  }
  let stepIndex = 0;
  let entries = 0;
  const handler = options.handler;
  const work = consensus(records, WORK_KEYS);
  function attributes(inv: { passthroughAttributes?: Record<string, unknown> }, own: Record<string, unknown>) {
    const attrs = { ...inv.passthroughAttributes };
    for (const key of [...WORK_KEYS, ...OUTGOING_KEYS, 'gen_ai.step.id']) delete attrs[key];
    inv.passthroughAttributes = { ...attrs, ...own };
  }
  function reserved<T>(id: unknown, call: () => T): T {
    options.idGenerator.reserve(id);
    try { return call(); } finally { options.idGenerator.clear(); }
  }
  const overrides: Partial<ExtendedTelemetryHandler> = {
    startEntry(inv, context, start) {
      attributes(inv, work);
      if (parent) { entries++; inv.contextToken = parent; return inv; }
      return reserved(stableId([session, rawTurn, 'entry']), () => handler.startEntry(inv, context, start));
    },
    stopEntry(inv, end) { return parent ? inv : handler.stopEntry(inv, end); },
    startInvokeAgent(inv, context, start) {
      attributes(inv, work);
      const total = reasoningTotal();
      if (total !== undefined) inv.attributes = { ...inv.attributes, 'gen_ai.usage.reasoning.output_tokens': total };
      const version = first['gen_ai.agent.version'];
      if (typeof version === 'string') inv.attributes = { ...inv.attributes, 'gen_ai.agent.version': version };
      return reserved(stableId([session, rawTurn, 'agent']), () => handler.startInvokeAgent(inv, context, start));
    },
    startReactStep(inv, context, start) {
      const step = steps[stepIndex++];
      const own = byStep.get(step) ?? [];
      attributes(inv, { ...consensus(own, WORK_KEYS), ...(step ? { 'gen_ai.step.id': step } : {}) });
      const span = own.find(r => typeof r.parent_span_id === 'string')?.parent_span_id;
      return reserved(span ?? stableId([session, rawTurn, 'step', String(step)]), () => handler.startReactStep(inv, context, start));
    },
    startLlm(inv, context, start) {
      const own = byResponse.get(inv.responseId ?? undefined) ?? [];
      if (inv.responseId && catalogs.has(inv.responseId)) {
        inv.attributes = { ...inv.attributes, ...catalogs.get(inv.responseId) };
        catalogs.delete(inv.responseId);
      }
      const request = own.find(r => r['event.name'] === 'llm.request');
      const effort = request?.['gen_ai.request.reasoning.level'];
      if (own.length === 2 && typeof effort === 'string') {
        inv.attributes = { ...inv.attributes, 'gen_ai.request.reasoning.level': effort };
      }
      attributes(inv, { ...consensus(own, WORK_KEYS), ...consensus(own, ['gen_ai.step.id']) });
      // Preserve the legacy JSONL key and map it only on its own LLM span.
      const count = reasoningCount(inv.responseId ?? undefined);
      if (count !== undefined) {
        inv.attributes = { ...inv.attributes, 'gen_ai.usage.reasoning.output_tokens': count };
      }
      return handler.startLlm(inv, context, start);
    },
    startExecuteTool(inv, context, start) {
      const own = byCall.get(inv.toolCallId ?? undefined) ?? [];
      attributes(inv, { ...consensus(own, [...WORK_KEYS, ...OUTGOING_KEYS]), ...consensus(own, ['gen_ai.step.id']) });
      return handler.startExecuteTool(inv, context, start);
    },
  };
  const wrapped = new Proxy(handler, {
    get(target, key) {
      const override = overrides[key as keyof ExtendedTelemetryHandler];
      if (override) return override;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const hasDelegatedWork = records.some(record => record['agent.codex.delegated'] === true);
  const local = records.map(r => {
    const copy = { ...r };
    delete copy[TOOL_SOURCE];
    delete copy['gen_ai.agent.scope']; // independent turn, never an inline child group
    // The library treats `other.parent_span_id` as the virtual ENTRY parent.
    // Codex boundary logs describe the AGENT operation instead; attachment is
    // supplied explicitly above. Keep their real parents in the audit log.
    if (copy['event.name'] === 'other') {
      // An upgrade can pair an unmarked journal prompt with a new terminal.
      // Only infer a placeholder for the same native turn and trace. A linked
      // terminal loses its flag and a linked prefix can have a different trace.
      const legacyPrompt = syntheticEnd && copy['gen_ai.turn.end'] !== true
        && copy['agent.codex.synthetic_parent'] === undefined && copy.trace_id === syntheticEnd.trace_id
        && copy['gen_ai.session.id'] === syntheticEnd['gen_ai.session.id']
        && copy['gen_ai.turn.id'] === syntheticEnd['gen_ai.turn.id']
        && copy['agent.codex.transcript_turn_id'] === syntheticEnd['agent.codex.transcript_turn_id'];
      const synthetic = copy.parent_span_id === '0000000000000001'
        && (copy['agent.codex.synthetic_parent'] === true || legacyPrompt);
      if (hasDelegatedWork || synthetic) delete copy.parent_span_id;
    }
    delete copy['agent.codex.synthetic_parent'];
    return copy;
  });
  return {
    records: local,
    handler: hasDelegatedWork ? wrapped : prepareIndependentTurn(local, wrapped, options.idGenerator).handler,
    get removedEntryCount() { return entries; },
    takeRequestTools: records.some(r => r[TOOL_SOURCE] != null) ? takeRequestTools : undefined,
  };
}
