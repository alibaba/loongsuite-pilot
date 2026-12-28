import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

/** Session identity in the Alibaba Cloud console's preferred field. */
const SESSION_ID_ATTRIBUTE = 'gen_ai.session.id';
/** Session identity in the OTel GenAI registry; OTel-native backends resolve it first. */
const CONVERSATION_ID_ATTRIBUTE = 'gen_ai.conversation.id';
/** Generic fallback Langfuse resolves between the two keys above. */
const GENERIC_SESSION_ID_ATTRIBUTE = 'session.id';

/**
 * Copy the session identity onto the OTel registry and generic aliases so every
 * backend family can group turns into sessions. The conversion pipeline derives
 * `gen_ai.conversation.id` only for span kinds built from an invocation (LLM/AGENT),
 * and never emits the generic `session.id`; backends that filter or aggregate per
 * span — or that only read `session.id` — see an incomplete identity. Fill-only:
 * a converter that already emitted either alias keeps its value, and spans without
 * a session id are left untouched. ARMS/CMS reads `gen_ai.session.id`, which this
 * pass never modifies.
 */
export function applySessionAliasAttributes(spans: ReadableSpan[]): void {
  for (const span of spans) {
    const sessionId = span.attributes[SESSION_ID_ATTRIBUTE];
    if (typeof sessionId !== 'string' || !sessionId) continue;
    const attributes = span.attributes as Record<string, unknown>;
    attributes[CONVERSATION_ID_ATTRIBUTE] ??= sessionId;
    attributes[GENERIC_SESSION_ID_ATTRIBUTE] ??= sessionId;
  }
}
