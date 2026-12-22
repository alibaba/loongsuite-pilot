import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { createHash } from 'node:crypto';
import {
  convertEventLogToTrace,
  type ConvertOptions,
  type EntryInvocation,
  type EventLogRecord,
  type ExtendedTelemetryHandler,
} from '@loongsuite/otel-util-genai';
import type { ReservedSpanIdGenerator } from './span-id-reservation.js';
import { prepareDelegatedTurn } from './delegated-turn-converter.js';

const SYNTHETIC_PARENT = '0000000000000001';
export const QODER_TRANSCRIPT_AGENT_TYPES = new Set(['qoder', 'qoder-cli', 'qoder-app', 'qoder-cn', 'qoder-idea']);
const QODER_RESPONSE_MODEL_RECORDED = 'agent.qoder.response_model_recorded';
const QODER_OPERATION_CREDITS = 'agent.qoder.operation_credits';
export const QODER_RESPONSE_KEYS = [QODER_RESPONSE_MODEL_RECORDED, QODER_OPERATION_CREDITS];
const WORK_KEYS = ['gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.scope',
  'gen_ai.agent.parent.id', 'gen_ai.agent.parent.invocation.id', 'gen_ai.subagent.parent_tool_call.id'] as const;
const OUTGOING_KEYS = ['gen_ai.agent.invocation.id', 'gen_ai.agent.peer.id', 'gen_ai.agent.peer.name'] as const;
const CREDIT_AMOUNT = 'gen_ai.usage.credits.amount';
const CREDIT_BILLABLE = 'gen_ai.usage.credits.billable';
const CREDIT_SCOPE = 'gen_ai.usage.credits.scope';

function credits(record?: Record<string, unknown>): Record<string, number | boolean> | undefined {
  const amount = record?.[CREDIT_AMOUNT];
  const billable = record?.[CREDIT_BILLABLE];
  const validAmount = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0;
  if (!validAmount && typeof billable !== 'boolean') return undefined;
  return { ...(validAmount ? { [CREDIT_AMOUNT]: amount } : {}),
    ...(typeof billable === 'boolean' ? { [CREDIT_BILLABLE]: billable } : {}) };
}

function consensus(records: EventLogRecord[], keys: readonly string[]): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const values = new Set(records.map(record => record[key]));
    if (values.size === 1 && !values.has(undefined)) fields[key] = records[0]?.[key];
  }
  return fields;
}

function validId(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length
    && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
}

/** Match the util converter's turn grouping and upstream-parent semantics. */
function independentTraceIds(records: EventLogRecord[]): Set<string> {
  const turns = new Map<string, { traceId?: string; upstream: boolean }>();
  for (const record of records) {
    const turn = record['gen_ai.turn.id'];
    const session = record['gen_ai.session.id'];
    const key = typeof turn === 'string' && turn ? `turn:${turn}`
      : typeof session === 'string' && session ? `session:${session}` : '__no_turn__';
    let group = turns.get(key);
    if (!group) { group = { upstream: false }; turns.set(key, group); }
    if (!group.traceId && validId(record.trace_id, 32)) group.traceId = record.trace_id;
    // LLM/TOOL parent_span_id fields describe internal edges, not an upstream
    // ENTRY parent. A real upstream id of 000...001 must also be preserved.
    if (record['event.name'] === 'other' && validId(record.parent_span_id, 16)) group.upstream = true;
  }
  const roots = new Set<string>();
  const linked = new Set<string>();
  for (const group of turns.values()) {
    if (group.traceId) (group.upstream ? linked : roots).add(group.traceId);
  }
  // Be conservative if several turns reuse a trace id with mixed provenance.
  for (const id of linked) roots.delete(id);
  return roots;
}

/**
 * util beta.13 carries a supplied trace_id in a non-recording virtual parent.
 * For independent Qoder turns, create a genuine SDK root with that same id via
 * the provider's IdGenerator instead. Explicit upstream contexts pass through.
 * This uses public startEntry/startSpan APIs; ended/exported spans are untouched.
 */
export function convertQoderTurn(
  records: EventLogRecord[],
  options: ConvertOptions & { handler: ExtendedTelemetryHandler; idGenerator: ReservedSpanIdGenerator },
) {
  const prepared = prepareQoderTurn(records, options);
  try {
    const result = convertEventLogToTrace(prepared.records, { ...options, handler: prepared.handler,
      passthroughKeys: [...(options.passthroughKeys ?? []), ...QODER_RESPONSE_KEYS] });
    return { ...result, spanCount: result.spanCount - prepared.removedEntryCount };
  } finally {
    prepared.cleanup?.();
  }
}

/** One native execution per conversion. Keep incoming work on the whole child,
 * outgoing work only on its actual tool, and make the child ENTRY transparent. */
export function prepareQoderTurn(
  records: EventLogRecord[],
  options: { handler: ExtendedTelemetryHandler; idGenerator: ReservedSpanIdGenerator },
) {
  const delegated = prepareDelegatedTurn(records, options.handler);
  const roots = independentTraceIds(records);
  const { idGenerator } = options;
  const handler = delegated.handler;
  const work = consensus(records, WORK_KEYS);
  const turnStarts = records.filter(record => record['event.name'] === 'other' && record['gen_ai.turn.start'] === true);
  const turnStart = turnStarts.length === 1 ? turnStarts[0] : undefined;
  const byStep = new Map<unknown, EventLogRecord[]>();
  const byTool = new Map<unknown, EventLogRecord[]>();
  let lastResponse: EventLogRecord | undefined;
  for (const record of records) {
    if (record['event.name'] === 'other') continue;
    if (record['event.name'] === 'llm.response') lastResponse = record;
    const step = record['gen_ai.step.id'];
    if (step) byStep.set(step, [...(byStep.get(step) ?? []), record]);
    const call = record['gen_ai.tool.call.id'];
    if (call) byTool.set(call, [...(byTool.get(call) ?? []), record]);
  }
  // Old events and turns without a suitable response carry the debit on the opener.
  // An unscoped model response's own usage is never promoted to ENTRY.
  const creditCarrier = turnStart && lastResponse?.[CREDIT_SCOPE] === 'turn'
    && turnStart['gen_ai.turn.id'] && lastResponse['gen_ai.turn.id'] === turnStart['gen_ai.turn.id']
    && lastResponse['gen_ai.session.id'] === turnStart['gen_ai.session.id'] ? lastResponse : turnStart;
  const entryCredits = credits(creditCarrier);
  const steps = [...byStep.keys()];
  let stepIndex = 0;
  let currentStep: unknown;
  const first = records[0];
  const stableId = (kind: string, key?: unknown) => createHash('sha256')
    .update(JSON.stringify(['qoder-span', first?.['gen_ai.session.id'], first?.['gen_ai.turn.id'],
      first?.['gen_ai.agent.id'], kind, key])).digest('hex').slice(0, 16);
  const usedIds = new Set<string>();
  function reserved<T>(id: string, call: () => T): T {
    // Shared/fallback producers may omit step identity or emit several LLMs
    // within one step. Keep every occurrence unique without changing replay IDs.
    let unique = id;
    for (let ordinal = 1; usedIds.has(unique); ordinal++) unique = stableId('occurrence', [id, ordinal]);
    usedIds.add(unique);
    idGenerator.reserve(unique);
    try { return call(); } finally { idGenerator.clear(); }
  }
  function attributes(inv: { passthroughAttributes?: Record<string, unknown> }, own: Record<string, unknown>) {
    const fields = { ...inv.passthroughAttributes };
    for (const key of [...WORK_KEYS, ...OUTGOING_KEYS, CREDIT_AMOUNT, CREDIT_BILLABLE, CREDIT_SCOPE, 'gen_ai.step.id']) delete fields[key];
    delete fields[QODER_RESPONSE_MODEL_RECORDED];
    delete fields[QODER_OPERATION_CREDITS];
    inv.passthroughAttributes = { ...fields, ...own };
  }
  const overrides: Partial<ExtendedTelemetryHandler> = {
    startEntry(invocation: EntryInvocation, parentContext, startTime) {
      attributes(invocation, { ...work, ...entryCredits });
      const parent = parentContext && trace.getSpanContext(parentContext);
      if (!parent || parent.spanId !== SYNTHETIC_PARENT || !roots.has(parent.traceId)) {
        return reserved(stableId('entry'), () => handler.startEntry(invocation, parentContext, startTime));
      }
      idGenerator.reserveTraceId(parent.traceId);
      try {
        return reserved(stableId('entry'), () => handler.startEntry(invocation, ROOT_CONTEXT, startTime));
      } finally { idGenerator.clearTraceId(); }
    },
    startInvokeAgent(invocation, context, start) {
      attributes(invocation, work);
      return reserved(stableId('agent'), () => handler.startInvokeAgent(invocation, context, start));
    },
    startReactStep(invocation, context, start) {
      currentStep = steps[stepIndex++];
      attributes(invocation, { ...consensus(byStep.get(currentStep) ?? [], WORK_KEYS),
        ...(currentStep ? { 'gen_ai.step.id': currentStep } : {}) });
      return reserved(stableId('step', currentStep), () => handler.startReactStep(invocation, context, start));
    },
    startLlm(invocation, context, start) {
      // The util fills response.model from request.model when the response
      // has none. Preserve the distinction between a selected tier and a
      // model reported by Qoder for the paired response.
      if (invocation.passthroughAttributes?.[QODER_RESPONSE_MODEL_RECORDED] === false) {
        invocation.responseModelName = null;
      }
      const operation = credits(invocation.passthroughAttributes?.[QODER_OPERATION_CREDITS] as Record<string, unknown> | undefined);
      attributes(invocation, { ...consensus(byStep.get(currentStep) ?? [], WORK_KEYS), ...operation,
        ...(currentStep ? { 'gen_ai.step.id': currentStep } : {}) });
      return reserved(stableId('llm', currentStep), () => handler.startLlm(invocation, context, start));
    },
    startExecuteTool(invocation, context, start) {
      const own = byTool.get(invocation.toolCallId) ?? [];
      attributes(invocation, consensus(own, [...WORK_KEYS, ...OUTGOING_KEYS, 'gen_ai.step.id']));
      const ids = new Set(own.map(record => record.span_id).filter(id => validId(id, 16)));
      const id = ids.size === 1 ? String([...ids][0]) : stableId('tool', invocation.toolCallId);
      return reserved(id, () => handler.startExecuteTool(invocation, context, start));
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
  // The util merges response fragments for a step and keeps the first
  // fragment's custom fields. Carry the same model evidence on each fragment.
  const responsesWithModel = new Set<string>();
  const responseKey = (record: EventLogRecord) => {
    const id = record['gen_ai.response.id'];
    return typeof id === 'string' && id ? JSON.stringify([record['gen_ai.step.id'], id]) : undefined;
  };
  const hasModel = (record: EventLogRecord) => {
    const model = record['gen_ai.response.model'];
    return typeof model === 'string' && model.length > 0;
  };
  for (const record of delegated.records) {
    if (record['event.name'] !== 'llm.response' || !hasModel(record)) continue;
    const key = responseKey(record);
    if (key) responsesWithModel.add(key);
  }
  const withModelEvidence = delegated.records.map(record => {
    if (record['event.name'] !== 'llm.response') return record;
    const key = responseKey(record);
    // Piggyback on the util's own response pairing. Passing the public
    // fields directly would also inherit the opener's debit on every LLM.
    const operation = record[CREDIT_SCOPE] === undefined
      && (record[CREDIT_AMOUNT] !== undefined || record[CREDIT_BILLABLE] !== undefined)
      ? { [CREDIT_AMOUNT]: entryCredits ? undefined : record[CREDIT_AMOUNT], [CREDIT_BILLABLE]: record[CREDIT_BILLABLE] }
      : undefined;
    return { ...record, [QODER_RESPONSE_MODEL_RECORDED]: hasModel(record) || (!!key && responsesWithModel.has(key)),
      ...(operation ? { [QODER_OPERATION_CREDITS]: operation } : {}) };
  });
  return { records: withModelEvidence, handler: wrapped,
    get removedEntryCount() { return delegated.removedEntryCount; },
    cleanup() { idGenerator.clear(); idGenerator.clearTraceId(); } };
}
