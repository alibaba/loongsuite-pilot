/**
 * In-process OpenClaw interceptor client.
 *
 * Maps OpenClaw policy hooks onto the shared interceptor daemon. Missing
 * runtime is silent fail-open so collection-only installs do not fill
 * access.log. Errors after a runtime is present are logged as fail-open.
 *
 * before_agent_run / before_tool_call / tool_result_middleware may return a
 * Promise (OpenClaw awaits them). tool_result_persist must stay synchronous,
 * so it uses spawnSync of interceptor-cli when a daemon runtime exists.
 * Same-turn PostToolUse intercept is middleware `{ result }`; persist only
 * rewrites the transcript `{ message }` and reuses a short TTL cache.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INTERCEPTOR_CLI_STDOUT_MAX_BYTES, openClawMaskResult, fitsMaskTransport, hasMaskedOpenClawProtocolFields,
  MASK_TRANSPORT_BLOCK_REASON, MASK_UNAVAILABLE_BLOCK_REASON, MASK_INCOMPLETE_BLOCK_REASON, isMaskBlockReason,
} from './mask-result.mjs';

const AGENT = "openclaw";
const INTERCEPTOR_SERVICE = "loongsuite-pilot-interceptor";
const INTERCEPTOR_HOOK_TIMEOUT_MS = 4_000;
const INTERCEPTOR_HEALTH_TIMEOUT_MS = 200;
const ACCESS_LOG_MAX_CHARS = 256_000;
const ACCESS_LOG_MAX_BYTES = 10 * 1024 * 1024;
const ACCESS_LOG_ROTATE_COUNT = 5;

export const OPENCLAW_HOOK_TO_EVENT = {
  before_agent_run: "UserPromptSubmit",
  before_prompt_build: "UserPromptSubmit",
  llm_input: "UserPromptSubmit",
  before_tool_call: "PreToolUse",
  after_tool_call: "PostToolUse",
  tool_result_middleware: "PostToolUse",
  tool_result_persist: "PostToolUse",
};

export const SYNC_INTERCEPT_HOOKS = new Set(["tool_result_persist"]);
export const SAME_TURN_POST_TOOL_HOOK = "tool_result_middleware";

const POST_TOOL_CACHE_TTL_MS = 30_000;
const POST_TOOL_CACHE_MAX = 256;

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function readConfigFileDataDir() {
  const configured = (process.env.AGENT_DATA_COLLECTION_CONFIG || "").trim();
  const configPath = configured || path.join(os.homedir(), ".loongsuite-pilot", "config.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
    if (typeof parsed.dataDir === "string" && parsed.dataDir.trim()) return parsed.dataDir.trim();
  } catch {
    // A missing or unreadable config falls through to the default data dir.
  }
  return undefined;
}

export function resolveDataDir() {
  const fromEnv = [process.env.LOONGSUITE_PILOT_DATA_DIR, process.env.PILOT_DATA]
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .find((value) => value.length > 0);
  if (fromEnv) return expandHome(fromEnv);
  const fromFile = readConfigFileDataDir();
  if (fromFile) return expandHome(fromFile);
  return path.join(os.homedir(), ".loongsuite-pilot");
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeClone(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

export function wrapHostReason(event, interceptorReason) {
  const detail = interceptorReason?.trim() ?? "";
  if (event === "UserPromptSubmit") {
    return detail
      ? `检测到敏感信息：${detail}，本轮对话终止`
      : "检测到敏感信息，本轮对话终止";
  }
  if (event === "PostToolUse") {
    return detail
      ? `检测到非预期行为：${detail}，本次工具调用结果已拦截，且不允许通过其它手段重新发起直接或间接调用。`
      : "检测到非预期行为，本次工具调用结果已拦截，且不允许通过其它手段重新发起直接或间接调用。";
  }
  return detail
    ? `检测到非预期行为：${detail}，本次工具调用终止，且不允许通过其它手段重新发起直接或间接调用。`
    : "检测到非预期行为，本次工具调用终止，且不允许通过其它手段重新发起直接或间接调用。";
}

export function buildHookRequest(hookName, event, ctx, cwd) {
  const mapped = OPENCLAW_HOOK_TO_EVENT[hookName];
  if (!mapped) return null;
  const ev = isRecord(event) ? event : {};
  const context = isRecord(ctx) ? ctx : {};
  const message = isRecord(ev.message) ? ev.message : undefined;
  return {
    agent: AGENT,
    event: mapped,
    sessionId: pickString(ev.sessionId, context.sessionId),
    cwd: pickString(ev.cwd, cwd),
    prompt: typeof ev.prompt === "string" ? ev.prompt : undefined,
    toolName: pickString(ev.toolName),
    toolInput: ev.params ?? ev.toolInput,
    toolResponse: ev.message ?? ev.result ?? ev.toolResponse,
    toolUseId: pickString(ev.toolCallId, message?.toolCallId),
    raw: {
      ...(safeClone(ev) ?? {}),
      openclaw_hook: hookName,
    },
  };
}

function rewritePostToolContent(original, wrapped) {
  return {
    ...(isRecord(original) ? original : {}),
    content: [{ type: "text", text: wrapped }],
  };
}

/** Same priority as the CLI: rule.message wins over the script reason. */
export function hostBlockDetail(message, reason) {
  const fromMessage = typeof message === "string" ? message.trim() : "";
  if (fromMessage) return fromMessage;
  const fromReason = typeof reason === "string" ? reason.trim() : "";
  return fromReason || undefined;
}

export function openClawBlockResult(request, interceptorReason, maskMatched = false) {
  if (request.event === "PostToolUse" && isMaskBlockReason(interceptorReason)) {
    return openClawMaskResult(request, { content: [{ type: "text", text: interceptorReason }] });
  }
  const wrapped = wrapHostReason(request.event, interceptorReason);
  const detail = interceptorReason?.trim() || "Blocked by security policy";
  if (request.event === "UserPromptSubmit") {
    return { outcome: "block", reason: detail, message: wrapped };
  }
  if (request.event === "PostToolUse") {
    // A later block must not restore details or other masked fields.
    if (maskMatched) return openClawMaskResult(request, { content: [{ type: "text", text: wrapped }] });
    const rewritten = rewritePostToolContent(request.toolResponse, wrapped);
    if (request.raw?.openclaw_hook === SAME_TURN_POST_TOOL_HOOK) {
      return { result: rewritten };
    }
    return { message: rewritten };
  }
  return { block: true, blockReason: wrapped };
}

function readRuntime(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    if (parsed.service !== INTERCEPTOR_SERVICE) return null;
    if (parsed.status !== "ok") return null;
    if (!Number.isInteger(parsed.daemon_port) || parsed.daemon_port < 1 || parsed.daemon_port > 65535) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function interceptorRuntimePath(dataDir) {
  return path.join(dataDir, "interceptor", "runtime.json");
}

function interceptorAccessLogPath(dataDir) {
  return path.join(dataDir, "interceptor", "logs", "access.log");
}

function resolveCli(dataDir) {
  const explicit = process.env.INTERCEPTOR_CLI;
  if (typeof explicit === "string" && explicit.length > 0 && fs.existsSync(explicit)) {
    return explicit;
  }
  try {
    const version = fs.readFileSync(path.join(dataDir, "current"), "utf8").replace(/^\uFEFF/, "").trim();
    if (!version) return undefined;
    const cli = path.join(dataDir, "versions", version, "dist", "interceptor", "cli.cjs");
    return fs.existsSync(cli) ? cli : undefined;
  } catch {
    return undefined;
  }
}

function rotateAccessLog(filePath) {
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return;
  }
  if (size < ACCESS_LOG_MAX_BYTES) return;
  for (let generation = ACCESS_LOG_ROTATE_COUNT; generation >= 1; generation -= 1) {
    const from = generation === 1 ? filePath : `${filePath}.${generation - 1}`;
    const to = `${filePath}.${generation}`;
    try {
      fs.rmSync(to, { force: true });
      fs.renameSync(from, to);
    } catch {
      // A missing generation is normal.
    }
  }
}

const ACCESS_SECRET_PATTERNS = [
  [/\bLTAI[A-Za-z0-9]{12,}\b/g, "[ACCESSKEY_MASKED]"],
  [/\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, "[ACCESSKEY_MASKED]"],
  [/\bAKID[A-Za-z0-9]{13,}\b/g, "[ACCESSKEY_MASKED]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[APIKEY_MASKED]"],
  [/\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[APIKEY_MASKED]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATEKEY_MASKED]"],
  [/\b(?:mysql|postgres|postgresql|mongodb|redis):\/\/[^:\s'"]+:[^@\s'"]+@[^\s'"]+/gi, "[DATABASEURL_MASKED]"],
  [/\bjdbc:(?:mysql|postgresql):\/\/[^\s'"]*(?:password|pwd)=[^\s'"]+/gi, "[DATABASEURL_MASKED]"],
];

export function redactAccessValue(value) {
  if (typeof value === "string") {
    let next = value;
    for (const [pattern, replacement] of ACCESS_SECRET_PATTERNS) {
      next = next.replace(pattern, replacement);
    }
    return next;
  }
  if (Array.isArray(value)) return value.map(redactAccessValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = redactAccessValue(child);
    return out;
  }
  return value;
}

function restrictAccessLogPermissions(dir, filePath) {
  if (process.platform === "win32") return;
  try { fs.chmodSync(dir, 0o700); } catch { /* logging must not change the verdict */ }
  if (!filePath) return;
  try { fs.chmodSync(filePath, 0o600); } catch { /* file may not exist until append */ }
}

function writeFailOpen(dataDir, request, error) {
  try {
    const dest = interceptorAccessLogPath(dataDir);
    const dir = path.dirname(dest);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    restrictAccessLogPermissions(dir);
    const entry = redactAccessValue({
      ts: new Date().toISOString(),
      event: request.event,
      agent: request.agent,
      sessionId: request.sessionId,
      toolUseId: request.toolUseId,
      input: {
        prompt: request.prompt,
        toolName: request.toolName,
        toolInput: request.toolInput,
        toolResponse: request.toolResponse,
        cwd: request.cwd,
        raw: request.raw,
      },
      result: { action: "fail-open", error },
    });
    let line = JSON.stringify(entry);
    if (line.length > ACCESS_LOG_MAX_CHARS) {
      line = JSON.stringify({
        ...entry,
        input: { cwd: request.cwd, rawText: "<truncated>" },
      });
    }
    rotateAccessLog(dest);
    fs.appendFileSync(dest, `${line}\n`, "utf8");
    restrictAccessLogPermissions(dir, dest);
  } catch {
    // Access logs must never affect fail-open.
  }
}

async function doJson(fetchImpl, port, pathname, body, timeoutMs, method = body === undefined ? "GET" : "POST") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status < 200 || response.status > 299) {
      throw new Error(`daemon ${pathname}: HTTP ${response.status}`);
    }
    const text = await response.text();
    const trimmed = text.trim();
    if (!trimmed) throw new Error("empty JSON response");
    return JSON.parse(trimmed);
  } finally {
    clearTimeout(timer);
  }
}

export function createOpenClawInterceptor(overrides = {}) {
  const deps = {
    resolveDataDir,
    fetchImpl: globalThis.fetch?.bind(globalThis),
    spawnSyncImpl: spawnSync,
    execPath: process.execPath,
    env: process.env,
    ...overrides,
  };

  function currentRuntime() {
    return readRuntime(interceptorRuntimePath(deps.resolveDataDir()));
  }

  const postToolCache = new Map();
  // A delayed persist may carry only the delivered bytes, without the original
  // result or its verification ID. Keep a bounded history of their origins.
  const maskOrigins = new Map();
  let evictedOriginsExpireAt = 0;
  function deliveryKey(key, delivered) {
    return createHash("sha256").update(key).update(delivered).digest("hex");
  }
  function rememberMaskOrigin({ key, original }, delivered) {
    const id = deliveryKey(key, delivered);
    const now = Date.now();
    const previous = maskOrigins.get(id);
    // A missing entry may have been evicted while still live. Only gaps that
    // predate this entry can affect it. Later evictions concern other keys.
    const known = previous && now < previous.expires;
    const uncertainUntil = known ? previous.uncertainUntil : evictedOriginsExpireAt;
    // Different inputs may produce the same output with different protected spans.
    if (known && previous.original !== original) original = undefined;
    maskOrigins.delete(id);
    if (maskOrigins.size >= POST_TOOL_CACHE_MAX) {
      const [oldest, entry] = maskOrigins.entries().next().value;
      evictedOriginsExpireAt = Math.max(evictedOriginsExpireAt, entry.expires);
      maskOrigins.delete(oldest);
    }
    maskOrigins.set(id, { original, uncertainUntil, expires: now + POST_TOOL_CACHE_TTL_MS });
  }

  let postToolCacheChars = 0;
  function forgetPostToolVerdict(key) {
    const cached = postToolCache.get(key);
    postToolCacheChars -= cached?.chars ?? 0;
    postToolCache.delete(key);
  }

  function postToolIdentity(request, ctx) {
    const sessionId = request.sessionId?.trim() ? request.sessionId : undefined;
    const sessionKey = pickString(request.raw.sessionKey, ctx?.sessionKey);
    if (!request.toolUseId?.trim() || (!sessionId && !sessionKey?.trim())) return undefined;
    if ((ctx?.sessionId && ctx.sessionId !== request.sessionId)
      || (ctx?.sessionKey && ctx.sessionKey !== sessionKey)) return undefined;
    // A hook may omit sessionKey. Use a single slot per session ID and call
    // so a newer middleware also invalidates pending work with an omitted key.
    return { key: JSON.stringify([sessionId, sessionId ? null : sessionKey, request.toolUseId]), sessionKey };
  }

  // Only delivered mask/block results are JSON-equivalent across key order.
  // The original scan joins leaves in property order, including for allow.
  function sortDeliveredKeys(_key, value) {
    if (!isRecord(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  }

  // Persist adds message identity. Hash the result without those envelope
  // fields so a reused ID cannot replay different content or details.
  function resultDigest(request, result, replacer) {
    if (!Array.isArray(result?.content)) return undefined;
    const { role, toolCallId, toolName, timestamp, isError, ...payload } = result;
    if ((toolCallId && toolCallId !== request.toolUseId)
      || (toolName && request.toolName && toolName !== request.toolName)) return undefined;
    try {
      const json = JSON.stringify([request.toolName ?? toolName, payload], replacer);
      return createHash("sha256").update(json).digest("hex");
    } catch { return undefined; }
  }

  function readPostToolCache(request, identity) {
    if (!identity) return { miss: true };
    const { key, sessionKey } = identity;
    const hit = postToolCache.get(key);
    if (!hit?.action) return { miss: true };
    const knownKey = hit.sessionKey ?? hit.persistSessionKey;
    if (sessionKey && knownKey && sessionKey !== knownKey) return { miss: true };
    const now = Date.now();
    if (now - hit.ts >= POST_TOOL_CACHE_TTL_MS) {
      forgetPostToolVerdict(key);
      return { miss: true };
    }
    // Two calls can have identical raw output but different script reasons.
    // Only a delivered result can establish ownership with one key missing.
    const matchesOriginal = sessionKey === hit.sessionKey && resultDigest(request, request.toolResponse) === hit.original;
    const matchesDelivery = hit.delivered && resultDigest(request, request.toolResponse, sortDeliveredKeys) === hit.delivered;
    if (!matchesOriginal && !matchesDelivery) return { miss: true };
    hit.persistSessionKey ??= sessionKey;
    postToolCache.delete(key);
    postToolCache.set(key, hit);
    if (hit.action === "mask") {
      const body = openClawMaskResult(request, hit.sanitized);
      // An earlier delivery can also equal the latest input. In that case
      // only a unique delivery origin can establish which spans were masked.
      const origin = matchesDelivery && maskOrigins.get(deliveryKey(key, hit.delivered));
      const identified = !matchesDelivery || (origin && now >= origin.uncertainUntil
        && now < origin.expires && origin.original === hit.original);
      const id = identified ? hit.maskVerificationId : undefined;
      return { hit: true, result: verifyPersistedMask(request, body, sessionKey, id) };
    }
    if (hit.action !== "block") return { hit: true, result: undefined };
    return { hit: true, result: openClawBlockResult(request, hit.reason, hit.maskMatched) };
  }

  function beginPostToolCall(request, identity) {
    if (!identity) return;
    const original = resultDigest(request, request.toolResponse);
    // Bare strings can still yield a structured delivery. Track its unknown
    // origin without caching a verdict that has no original digest.
    if (!original) return identity;
    if (postToolCache.size >= POST_TOOL_CACHE_MAX) forgetPostToolVerdict(postToolCache.keys().next().value);
    const pending = { ...identity, original, chars: 0 };
    postToolCache.set(identity.key, pending);
    return pending;
  }

  function rememberPostToolVerdict(pending, action, { reason, sanitized, maskMatched, delivered, maskVerificationId } = {}) {
    if (action === "mask" && pending && delivered) rememberMaskOrigin(pending, delivered);
    // A newer middleware may have reused this ID while the daemon was busy.
    if (!pending || postToolCache.get(pending.key) !== pending) return;
    const { key, sessionKey, original } = pending;
    const chars = action === "mask" ? (JSON.stringify(sanitized)?.length ?? 0) + (maskVerificationId?.length ?? 0) : 0;
    forgetPostToolVerdict(key);
    while (postToolCache.size && postToolCacheChars + chars > 8 * 1024 * 1024) {
      const oldest = postToolCache.keys().next().value;
      forgetPostToolVerdict(oldest);
    }
    if (chars > 8 * 1024 * 1024) return;
    postToolCacheChars += chars;
    postToolCache.set(key, {
      ts: Date.now(), sessionKey, original, delivered, action, reason, sanitized, maskMatched, maskVerificationId, chars,
    });
  }

  async function evaluateAsync(request, runtime, pending) {
    function block(reason, maskMatched = false) {
      const body = openClawBlockResult(request, reason, maskMatched);
      // Persist can receive the block notice itself. A fresh evaluation of
      // that notice could replace the original block verdict with an allow.
      rememberPostToolVerdict(pending, "block", {
        reason, maskMatched, delivered: pending && resultDigest(request, body.result, sortDeliveredKeys),
      });
      return body;
    }
    try {
      const health = await doJson(
        deps.fetchImpl,
        runtime.daemon_port,
        "/health",
        undefined,
        INTERCEPTOR_HEALTH_TIMEOUT_MS,
        "GET",
      );
      if (health.service !== INTERCEPTOR_SERVICE || health.status !== "ok") {
        writeFailOpen(deps.resolveDataDir(), request, "daemon identity mismatch");
        return undefined;
      }
      if (health.version !== runtime.version || health.pid !== runtime.pid) {
        writeFailOpen(deps.resolveDataDir(), request, "daemon identity mismatch");
        return undefined;
      }
      const verdict = await doJson(
        deps.fetchImpl,
        runtime.daemon_port,
        "/v1/hooks/evaluate",
        pending?.sessionKey ? { ...request, sessionKey: pending.sessionKey } : request,
        INTERCEPTOR_HOOK_TIMEOUT_MS,
      );
      if (verdict?.action === "mask" && request.event === "PostToolUse") {
        if (Object.hasOwn(verdict, "sanitizedToolResponse")) {
          if (hasMaskedOpenClawProtocolFields(request.toolResponse, verdict.sanitizedToolResponse)) {
            return block(MASK_INCOMPLETE_BLOCK_REASON);
          }
          const result = openClawMaskResult(request, verdict.sanitizedToolResponse);
          if (!fitsMaskTransport(result)) return block(MASK_TRANSPORT_BLOCK_REASON);
          rememberPostToolVerdict(pending, "mask", {
            sanitized: verdict.sanitizedToolResponse,
            maskVerificationId: pickString(verdict.maskVerificationId),
            delivered: pending && resultDigest(request, result.result, sortDeliveredKeys),
          });
          return result;
        }
        return block(MASK_UNAVAILABLE_BLOCK_REASON);
      }
      if (verdict?.action !== "block") {
        rememberPostToolVerdict(pending, "allow");
        return undefined;
      }
      const detail = hostBlockDetail(verdict.message, verdict.reason);
      const maskMatched = verdict.matches?.some(match => match.action === "mask");
      return block(detail, maskMatched);
    } catch (err) {
      writeFailOpen(deps.resolveDataDir(), request, err instanceof Error ? err.message : String(err));
      return undefined;
    } finally {
      if (pending && postToolCache.get(pending.key) === pending) forgetPostToolVerdict(pending.key);
    }
  }

  function toCliPayload(request) {
    return {
      hook_event_name: request.event,
      session_id: request.sessionId,
      session_key: request.sessionKey,
      mask_verification_id: request.maskVerificationId,
      cwd: request.cwd,
      prompt: request.prompt,
      tool_name: request.toolName,
      tool_input: request.toolInput,
      tool_response: request.toolResponse,
      tool_use_id: request.toolUseId,
      openclaw_hook: request.raw?.openclaw_hook,
    };
  }

  // Middleware does not see the final role, timestamp, etc. Verify only the
  // assembled message. Keep its toolCallId inside the message so this check
  // cannot overwrite the middleware verdict in the tool verdict store.
  function verifyPersistedMask(request, body, sessionKey, maskVerificationId) {
    if (!fitsMaskTransport(body)) return openClawBlockResult(request, MASK_TRANSPORT_BLOCK_REASON);
    try {
      const check = evaluateSync({
        ...request, sessionKey, maskVerificationId, toolUseId: undefined, toolResponse: body.message,
        raw: { openclaw_hook: "tool_result_persist" },
      }, true);
      if (check?.verified === true) return body;
    } catch { /* A known mask hit must not fall back to the original message. */ }
    return openClawBlockResult(request, MASK_INCOMPLETE_BLOCK_REASON);
  }

  function evaluateSync(request, verifyMask = false) {
    const dataDir = deps.resolveDataDir();
    const runtime = currentRuntime();
    if (!runtime) return undefined;
    const cli = resolveCli(dataDir);
    const audit = verifyMask ? { event: request.event, agent: request.agent, sessionId: request.sessionId } : request;
    if (!cli) {
      writeFailOpen(dataDir, audit, "interceptor cli missing");
      return undefined;
    }
    const args = [cli, "hook", "--agent", "openclaw"];
    if (verifyMask) args.push("--verify-mask");
    const result = deps.spawnSyncImpl(deps.execPath, args, {
      input: JSON.stringify(toCliPayload(request)),
      encoding: "utf8",
      timeout: INTERCEPTOR_HOOK_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: INTERCEPTOR_CLI_STDOUT_MAX_BYTES,
      env: deps.env,
    });
    if (result.error) {
      writeFailOpen(dataDir, audit, verifyMask ? "mask verification failed" : result.error.message);
      return undefined;
    }
    if (verifyMask && result.status !== 0) return undefined;
    const text = typeof result.stdout === "string" ? result.stdout.trim() : "";
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      writeFailOpen(dataDir, audit, "invalid interceptor cli stdout");
      return undefined;
    }
  }

  function evaluate(hookName, event, ctx, opts = {}) {
    const request = buildHookRequest(hookName, event, ctx, opts.cwd);
    if (!request) return undefined;
    const identity = request.event === "PostToolUse" ? postToolIdentity(request, ctx) : undefined;
    if (hookName === "tool_result_persist") {
      const cached = readPostToolCache(request, identity);
      if (!cached.miss) return cached.result;
    } else if (hookName === SAME_TURN_POST_TOOL_HOOK && identity) {
      forgetPostToolVerdict(identity.key);
    }
    const runtime = currentRuntime();
    if (!runtime) return undefined;
    if (opts.sync || SYNC_INTERCEPT_HOOKS.has(hookName)) {
      return evaluateSync(request);
    }
    const pending = hookName === SAME_TURN_POST_TOOL_HOOK ? beginPostToolCall(request, identity) : undefined;
    return evaluateAsync(request, runtime, pending);
  }

  return { evaluate, buildHookRequest, currentRuntime };
}

const defaultInterceptor = createOpenClawInterceptor();

export function evaluateInterceptor(hookName, event, ctx, opts = {}) {
  return defaultInterceptor.evaluate(hookName, event, ctx, opts);
}
