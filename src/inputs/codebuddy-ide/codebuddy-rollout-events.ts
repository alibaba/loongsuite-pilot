import { createHash } from 'node:crypto';
import { ClientType } from '../../types/client-type.js';
import type { AgentActivityEntry } from '../../types/index.js';
import { buildCodeBuddyEvents } from './codebuddy-events.js';
import type { CodeBuddyIdeClient } from './codebuddy-edition.js';
import type { CodeBuddyDelegation, CodeBuddyRollout } from './codebuddy-rollout-source.js';

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** Join a verified, synchronous native sidecar to its real parent Tool span. */
export function buildAttachedCodeBuddyEvents(
  parentEvents: AgentActivityEntry[], parent: CodeBuddyRollout,
  children: Array<{ ref: CodeBuddyDelegation; rollout: CodeBuddyRollout }>, scope: string, now: number,
  client: CodeBuddyIdeClient = ClientType.CodeBuddyIde,
): AgentActivityEntry[] {
  const additions = new Map<string, AgentActivityEntry[]>();
  const childSessions = new Set<string>();
  for (const { ref, rollout } of children) {
    const call = parentEvents.find(e => e['event.name'] === 'tool.call' && e['gen_ai.tool.call.id'] === ref.callId);
    const result = parentEvents.find(e => e['event.name'] === 'tool.result' && e['gen_ai.tool.call.id'] === ref.callId);
    if (!call || !result || result['tool.result.status'] !== 'success' || childSessions.has(rollout.session)) continue;
    const end = BigInt(result.time_unix_nano);
    if (ref.startAt < parent.turn.startedAt || ref.startAt > rollout.turn.startedAt
      || end < BigInt(ref.endAt) * 1_000_000n) continue;
    const records = buildCodeBuddyEvents(rollout.session, scope, rollout.turn, rollout.messages, rollout.evidence, now, false, client);
    if (!records.length) continue;
    childSessions.add(rollout.session);
    // The ACP writer can append function_call a few milliseconds *after*
    // starting the child. Its matched descriptor proves a real earlier start,
    // so use that timestamp instead of inferring it from the child text/time.
    const nativeStart = BigInt(ref.startAt) * 1_000_000n;
    if (nativeStart < BigInt(call.time_unix_nano)) {
      call.time_unix_nano = String(nativeStart);
      result['gen_ai.tool.call.duration'] = Number(end - nativeStart) / 1_000_000;
    }
    const join = [...(client === ClientType.CodeBuddyIde ? [] : [client]), scope, parent.session, parent.turn.id, ref.callId, ref.fileId, ref.childRequest];
    const invocation = hash('codebuddy-invoke', ...join).slice(0, 32);
    const parentSpan = hash('codebuddy-tool', ...join).slice(0, 16);
    for (const event of [call, result]) {
      event.span_id = parentSpan;
      event['gen_ai.agent.invocation.id'] = invocation;
      event['gen_ai.agent.peer.id'] = ref.fileId;
    }
    for (const e of records) {
      e.trace_id = call.trace_id;
      e.parent_span_id = parentSpan;
      e['gen_ai.agent.scope'] = 'subagent';
      e['gen_ai.agent.id'] = ref.fileId;
      if (ref.name) e['gen_ai.agent.name'] = ref.name;
      e['gen_ai.agent.parent.id'] = call['gen_ai.agent.id'];
      e['gen_ai.agent.parent.invocation.id'] = invocation;
      e['gen_ai.subagent.parent_tool_call.id'] = ref.callId;
      e['agent.pilot.parent.turn.id'] = parent.turn.id;
    }
    const audit = (source: AgentActivityEntry, name: 'gen_ai.agent.invoke' | 'gen_ai.agent.result'): AgentActivityEntry => {
      const e = { ...source, 'event.name': name, 'event.id': hash(invocation, name).slice(0, 32),
        'gen_ai.agent.invocation.id': invocation, 'gen_ai.agent.peer.id': ref.fileId };
      delete e['gen_ai.tool.call.arguments'];
      delete e['gen_ai.tool.call.result'];
      delete e.span_id;
      return e;
    };
    additions.set(call['event.id'], [audit(call, 'gen_ai.agent.invoke')]);
    additions.set(result['event.id'], [...records, audit(result, 'gen_ai.agent.result')]);
  }
  return parentEvents.flatMap(event => [event, ...(additions.get(event['event.id']) ?? [])]);
}
