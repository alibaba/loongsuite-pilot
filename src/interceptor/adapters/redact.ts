import type { EvaluateHookResponse, HookRequest } from '../types.js';

/** Successful redaction is currently restricted to replaceable tool results. */
export function hostRedactBody(request: HookRequest, verdict: EvaluateHookResponse): Record<string, unknown> | null {
  if (verdict.action !== 'redact' || request.event !== 'PostToolUse'
    || !Object.hasOwn(verdict, 'sanitizedToolResponse')) return null;
  if (request.agent === 'openclaw') {
    const sanitized = verdict.sanitizedToolResponse;
    const output = sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
      ? sanitized : { content: [{ type: 'text', text: typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized) }] };
    return request.raw.openclaw_hook === 'tool_result_middleware'
      ? { result: output }
      : { message: { ...(request.toolUseId ? { toolCallId: request.toolUseId } : {}), ...output } };
  }
  const output = verdict.sanitizedToolResponse;
  return { hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    updatedToolOutput: typeof output === 'string' ? output : JSON.stringify(output),
  } };
}
