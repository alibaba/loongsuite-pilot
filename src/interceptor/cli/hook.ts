import { readFileSync } from 'node:fs';
import {
  accessInputFromHookRequest,
  accessInputFromPayload,
  buildAccessLogEntry,
  writeInterceptorAccessLog,
  type InterceptorAccessLogEntry,
} from '../access-log.js';
import { parseOpenClawHookRequest, renderOpenClawBlock } from '../adapters/openclaw.js';
import { canonicalizeHookEvent, parseHookRequest, renderQoderBlock } from '../adapters/qoder.js';
import { parseQwenWorkHookRequest, renderQwenWorkBlock } from '../adapters/qwenwork.js';
import { wrapHostReason } from '../adapters/reason.js';
import { parseWorkBuddyHookRequest, renderWorkBuddyBlock } from '../adapters/workbuddy.js';
import { hostMaskBody } from '../adapters/mask.js';
import { fitsMaskTransport, MASK_TRANSPORT_BLOCK_REASON, MASK_UNAVAILABLE_BLOCK_REASON } from '../../../assets/plugins/openclaw/mask-result.mjs';
import { hostBlockDetail } from '../guardrail.js';
import { interceptorRuntimePath } from '../paths.js';
import { isHttpOnlyAgent, isInterceptorAgent, type HookRequest, type InterceptorRuntime } from '../types.js';
import { DaemonClient } from './daemon-client.js';
import { resolveQoderCnSurface, resolveQoderSurface } from './qoder-surface.js';

export interface HookCliDeps {
  readStdin: () => Promise<string>;
  writeStdout: (text: string) => void;
  log: (message: string, extra?: Record<string, unknown>) => void;
  runtimePath?: string;
  resolveSurface?: () => ReturnType<typeof resolveQoderSurface>;
  resolveCnSurface?: () => ReturnType<typeof resolveQoderCnSurface>;
  createClient?: (port: number) => Pick<DaemonClient, 'checkHook' | 'health'>;
  writeAccessLog?: (entry: InterceptorAccessLogEntry) => void;
  recordQoderTiming?: (agent: string, event: string | null, durationMs: number) => void;
}

async function readPayload(deps: HookCliDeps, verifyMask: boolean): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await deps.readStdin();
  } catch {
    deps.log('failed to read stdin');
    recordFailOpen(deps, 'unknown', { rawText: '' }, 'failed to read stdin');
    return null;
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('invalid hook payload');
    }
  } catch {
    deps.log('failed to parse host stdin');
    recordFailOpen(deps, 'unknown', verifyMask ? {} : { rawText: raw }, 'failed to parse host stdin');
    return null;
  }
  return payload;
}

export async function runHook(args: string[], deps: HookCliDeps): Promise<number> {
  const eventHint = flagValue(args, '--event');
  const agentFlag = flagValue(args, '--agent');
  const verifyMask = agentFlag === 'openclaw' && args.includes('--verify-mask');
  let payload: Record<string, unknown> | null = null;
  try {
    payload = await readPayload(deps, verifyMask);
    if (!payload) return 0;
    return await runParsedHook(payload, agentFlag, eventHint, deps, verifyMask);
  } finally {
    try {
      const agent = QODER_TIMING_TARGETS.get(agentFlag ?? '');
      if (agent && deps.recordQoderTiming) {
        const event = canonicalizeHookEvent(eventHint) ?? canonicalizeHookEvent(payload?.hook_event_name);
        deps.recordQoderTiming(agent, event, performance.now());
      }
    } catch { /* Metrics must preserve the emitted verdict and exit code. */ }
  }
}

const QODER_TIMING_TARGETS = new Map([
  ['qoder-auto', 'qoder'], ['qoder', 'qoder'], ['qodercli', 'qoder'],
  ['qoder-cn-auto', 'qoder-cn'], ['qoder-cn', 'qoder-cn'], ['qoderclicn', 'qoder-cn'],
]);

async function runParsedHook(
  payload: Record<string, unknown>,
  agentFlag: string | undefined,
  eventHint: string | undefined,
  deps: HookCliDeps,
  verifyMask: boolean,
): Promise<number> {
  const eventName = typeof payload.hook_event_name === 'string'
    ? payload.hook_event_name
    : typeof payload.openclaw_hook === 'string'
      ? payload.openclaw_hook
      : (eventHint ?? 'unknown');
  const input = verifyMask ? {} : accessInputFromPayload(payload);

  const business = payload.parent_business_info;
  const product = business && typeof business === 'object' && !Array.isArray(business)
    ? (business as Record<string, unknown>).product : undefined;
  const surface = agentFlag === 'qoder-auto'
    ? (deps.resolveSurface ?? resolveQoderSurface)()
    : agentFlag === 'qoder-cn-auto'
      ? product === 'cli' ? 'qoderclicn'
        : product === 'app' ? 'qoder-cn'
          : (deps.resolveCnSurface ?? resolveQoderCnSurface)()
      : isInterceptorAgent(agentFlag) && !isHttpOnlyAgent(agentFlag)
        ? agentFlag
        : null;
  if (!surface) {
    deps.log('hook target is missing or unknown, fail-open');
    recordFailOpen(deps, eventName, input, 'hook target is missing or unknown');
    return 0;
  }

  const request = parseHostRequest(surface, payload, eventHint);
  if (!request) {
    deps.log('skipping unsupported hook event');
    recordFailOpen(deps, eventName, input, 'unsupported hook event', surface);
    return 0;
  }

  if (verifyMask) {
    if (request.event !== 'PostToolUse' || request.raw.openclaw_hook !== 'tool_result_persist'
      || request.toolResponse === undefined) return 0;
    // Send the assembled message only once within the daemon's 5 MiB body
    // limit. The call ID inside it is checked but must not key a new verdict.
    request.raw = { openclaw_hook: 'tool_result_persist', verify_mask: true };
    request.toolUseId = undefined;
    if (typeof payload.session_key === 'string') request.sessionKey = payload.session_key;
    if (typeof payload.mask_verification_id === 'string') request.maskVerificationId = payload.mask_verification_id;
  }
  const runtime = readRuntime(deps.runtimePath ?? interceptorRuntimePath());
  if (!runtime) {
    deps.log('interceptor runtime missing, fail-open');
    recordFailOpen(deps, request.event, accessInputFromHookRequest(request), 'interceptor runtime missing', request.agent, request.sessionId, request.toolUseId);
    return 0;
  }

  const client = (deps.createClient ?? ((port: number) => new DaemonClient(port)))(runtime.daemon_port);
  try {
    const health = await client.health();
    if (health.version !== runtime.version || health.pid !== runtime.pid) {
      deps.log('daemon identity mismatch, fail-open', {
        runtimeVersion: runtime.version,
        healthVersion: health.version,
        runtimePid: runtime.pid,
        healthPid: health.pid,
      });
      recordFailOpen(
        deps,
        request.event,
        accessInputFromHookRequest(request),
        'daemon identity mismatch',
        request.agent,
        request.sessionId,
        request.toolUseId,
      );
      return 0;
    }
    const verdict = await client.checkHook(request);
    if (verifyMask) {
      // Empty stdout also means fail-open. Only explicitly confirm a clean check.
      const verified = verdict.action === 'allow' && !verdict.failOpen;
      deps.writeStdout(`${JSON.stringify({ verified })}\n`);
      return 0;
    }
    emitVerdict(request, verdict.action, verdict.reason, deps.writeStdout, verdict.message, verdict);
  } catch (err) {
    deps.log('daemon hook request failed, fail-open', {
      error: err instanceof Error ? err.message : String(err),
    });
    recordFailOpen(
      deps,
      request.event,
      accessInputFromHookRequest(request),
      err instanceof Error ? err.message : String(err),
      request.agent,
      request.sessionId,
      request.toolUseId,
    );
  }
  return 0;
}

function recordFailOpen(
  deps: HookCliDeps,
  event: string,
  input: InterceptorAccessLogEntry['input'],
  error: string,
  agent?: string,
  sessionId?: string,
  toolUseId?: string,
): void {
  try {
    const write = deps.writeAccessLog ?? writeInterceptorAccessLog;
    write(buildAccessLogEntry({
      event,
      agent,
      sessionId,
      toolUseId,
      input,
      result: { action: 'fail-open', error },
    }));
  } catch {
    // Access logs must never affect fail-open.
  }
}

export { wrapHostReason } from '../adapters/reason.js';

function parseHostRequest(
  agent: HookRequest['agent'],
  payload: Record<string, unknown>,
  eventHint?: string,
): HookRequest | null {
  switch (agent) {
    case 'openclaw': return parseOpenClawHookRequest(payload, eventHint);
    case 'qwen-work-cn': return parseQwenWorkHookRequest(payload, eventHint);
    case 'workbuddy': return parseWorkBuddyHookRequest(payload, eventHint);
    default: return parseHookRequest(payload, agent, eventHint);
  }
}

export function emitVerdict(
  request: HookRequest,
  action: string,
  reason: string | undefined,
  writeStdout: (text: string) => void,
  message?: string,
  verdict?: import('../types.js').EvaluateHookResponse,
): void {
  if (action === 'mask' && request.event === 'PostToolUse') {
    const body = verdict && hostMaskBody(request, verdict);
    if (body && fitsMaskTransport(body)) return writeStdout(`${JSON.stringify(body)}\n`);
    action = 'block';
    reason = body ? MASK_TRANSPORT_BLOCK_REASON : MASK_UNAVAILABLE_BLOCK_REASON;
    message = undefined;
  }
  if (action !== 'block') return;
  const detail = hostBlockDetail(message, reason);
  switch (request.agent) {
    case 'openclaw': return writeStdout(renderOpenClawBlock(request, detail,
      verdict?.matches?.some(match => match.action === 'mask')));
    case 'qwen-work-cn': return writeStdout(renderQwenWorkBlock(request, detail));
    case 'workbuddy': return writeStdout(renderWorkBuddyBlock(request, detail));
    default: return writeStdout(renderQoderBlock(request, wrapHostReason(request.event, detail)));
  }
}

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

function readRuntime(filePath: string): InterceptorRuntime | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as InterceptorRuntime;
    if (parsed.service !== 'loongsuite-pilot-interceptor') return null;
    if (parsed.status !== 'ok') return null;
    if (!Number.isInteger(parsed.daemon_port) || parsed.daemon_port < 1 || parsed.daemon_port > 65535) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
