import type { EvaluateHookResponse, HookRequest } from '../types.js';
import { openClawMaskResult } from '../../../assets/plugins/openclaw/mask-result.mjs';

/** Successful masking is currently restricted to replaceable tool results. */
export function hostMaskBody(request: HookRequest, verdict: EvaluateHookResponse): Record<string, unknown> | null {
  if (verdict.action !== 'mask' || request.event !== 'PostToolUse'
    || !Object.hasOwn(verdict, 'sanitizedToolResponse')) return null;
  if (request.agent === 'openclaw') {
    return openClawMaskResult(request, verdict.sanitizedToolResponse);
  }
  const output = verdict.sanitizedToolResponse;
  return { hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    updatedToolOutput: typeof output === 'string' ? output : JSON.stringify(output),
  } };
}
