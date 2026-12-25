// The plugin runs in OpenCode (Bun). Only a verified local collector may
// receive content. Never use the provider's fetch, proxy or redirect policy.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MAX_REQUEST_BYTES = 5 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const SERVICE = "loongsuite-pilot-interceptor";

function request(port, route, timeout, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path: route, method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {},
      signal: AbortSignal.timeout(timeout),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) res.destroy(new Error("Oversized interceptor response"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(res.statusCode === 200 ? Buffer.concat(chunks).toString() : ""));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function evaluate(dataDir, payload) {
  try {
    const file = path.join(dataDir(), "interceptor", "runtime.json");
    if (!fs.existsSync(file)) return;
    const runtime = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const { daemon_port: port, pid, version } = runtime;
    if (runtime.service !== SERVICE || runtime.status !== "ok" || !Number.isInteger(port)
      || port < 1 || port > 65535 || !Number.isInteger(pid) || pid <= 0 || !version) return;
    const body = JSON.stringify({ agent: "opencode", raw: {}, ...payload });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) return;
    const health = JSON.parse(await request(port, "/health", 200));
    if (health.service !== SERVICE || health.status !== "ok" || health.pid !== pid
      || health.version !== version || health.daemon_port !== port) return;
    return JSON.parse(await request(port, "/v1/hooks/evaluate", 4000, body));
  } catch {
    // Missing runtime (default), stale listener or transport failure: fail open.
  }
}

function reason(verdict) {
  return [verdict.message, verdict.reason].find(s => typeof s === "string" && s.trim())
    ?? "Blocked by security policy";
}

// A mask may edit text, but must never change the shape or identity of
// structured content (in particular, attachment and content discriminators).
function validMask(original, masked, depth = 0) {
  if (typeof original === "string") return typeof masked === "string";
  if (original === null || typeof original !== "object") return masked === original;
  if (depth > 32 || !masked || typeof masked !== "object" || Array.isArray(original) !== Array.isArray(masked)) return false;
  const keys = Object.keys(original).filter(key => original[key] !== undefined);
  return keys.length === Object.keys(masked).length && keys.every(key =>
    Object.hasOwn(masked, key) && (["type", "id", "mime", "mimeType", "mediaType", "url"].includes(key)
      || (key === "data" && ["image", "file", "audio"].includes(original.type))
      ? masked[key] === original[key] : validMask(original[key], masked[key], depth + 1)));
}

function toolFields(input = {}) {
  return {
    sessionId: input.sessionID, toolUseId: input.callID ?? input.id,
    toolName: input.tool ?? input.name, toolInput: input.args ?? input.input,
  };
}

export function createInterceptor(dataDir, cwd) {
  async function check(payload) {
    const verdict = await evaluate(dataDir, { cwd, ...payload });
    // OpenCode ignores a returned block object. Throw outside collection's safe().
    if (verdict?.action === "block") throw new Error(reason(verdict));
  }

  async function after(input, out) {
    const v2 = out === undefined;
    const error = v2 && input.error;
    const original = v2 ? (error ? error.message : input.result) : out;
    if (original == null) return;
    const verdict = await evaluate(dataDir, {
      cwd, event: "PostToolUse", ...toolFields(input), toolResponse: original,
    });
    if (verdict?.action !== "mask" && verdict?.action !== "block") return;
    const clean = verdict.sanitizedToolResponse;
    const mask = verdict.action === "mask" && validMask(original, clean);
    const text = verdict.action === "mask" ? "Tool result withheld by security policy" : reason(verdict);
    if (error) error.message = mask ? clean : text;
    else if (v2) input.result = mask ? clean : { content: [{ type: "text", text }], output: text, metadata: {} };
    else if (mask) Object.assign(out, clean);
    else {
      // V1 duplicates shell output in metadata. Do not leave the old copy behind.
      out.output = text;
      out.title = text;
      out.metadata = {};
      out.attachments = [];
      if ("result" in out) out.result = text;
      if ("content" in out) out.content = [{ type: "text", text }];
    }
  }

  return {
    prompt: (sessionId, prompt) => check({ event: "UserPromptSubmit", sessionId, prompt }),
    before: (input, args) => check({ event: "PreToolUse", ...toolFields(input), toolInput: args }),
    after,
  };
}
