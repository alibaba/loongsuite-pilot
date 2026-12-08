import type { EvaluateHookResponse, HookRequest } from '../types.js';
import { openClawRedactResult } from '../../../assets/plugins/openclaw/redact-result.mjs';

/** Successful redaction is currently restricted to replaceable tool results. */
export function hostRedactBody(request: HookRequest, verdict: EvaluateHookResponse): Record<string, unknown> | null {
  if (verdict.action !== 'redact' || request.event !== 'PostToolUse'
    || !Object.hasOwn(verdict, 'sanitizedToolResponse')) return null;
  if (request.agent === 'openclaw') {
    return openClawRedactResult(request, verdict.sanitizedToolResponse);
  }
  const output = verdict.sanitizedToolResponse;
  return { hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    updatedToolOutput: typeof output === 'string' ? output : JSON.stringify(output),
  } };
}
