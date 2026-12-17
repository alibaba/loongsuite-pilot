/** OpenCode V2 public event adapter. No dependency on the V1 hook state machine. */
import crypto from "node:crypto";
import path from "node:path";
import { createDelegations, createTask, incomingFields } from "./delegation.mjs";

// As in other producers, a partial installation must not disable ordinary
// collection. The parser is shared with the collector and other Agent paths.
const invocationAttributes = await import("../../hooks/shared/invocation-attributes.mjs").catch(() => null);

const LIMIT = 100;
const MAX_ACTIVE_SESSIONS = 100;
const MAX_CONTENT = 64 * 1024;
const MAX_STEPS = 256;
const MAX_PARTS = 512;
const BACKGROUND_TTL_MS = 24 * 60 * 60 * 1000;
const SUBAGENT_PROMPT_PREFIX = "You are a subagent spawned by another session.\n";

function delegationOutcome(status) {
  if (status === "completed") return { "tool.result.status": "success" };
  if (status === "failed" || status === "error") return { "tool.result.status": "failure", "error.type": "SubagentError" };
  if (status === "cancelled" || status === "interrupted") return { "tool.result.status": "cancelled" };
}

function boundedSet(map, key, value, limit = LIMIT) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
  return value;
}

function text(value) {
  if (typeof value !== "string") return undefined;
  return value.length > MAX_CONTENT ? value.slice(0, MAX_CONTENT) + "...[truncated]" : value;
}

function json(value) {
  return text(typeof value === "string" ? value : JSON.stringify(value));
}

function parts(content) {
  if (typeof content === "string") return [{ type: "text", content: text(content) }];
  if (!Array.isArray(content)) return [];
  return content.slice(0, MAX_PARTS).flatMap((part) => {
    if (part.type === "text" || part.type === "reasoning") {
      return [{ type: part.type, content: text(part.text) }];
    }
    if (part.type === "tool-call") return [{
      type: "tool_call", id: part.toolCallId, name: part.toolName, arguments: json(part.input),
    }];
    if (part.type === "tool-result") return [{
      type: "tool_call_response", id: part.toolCallId, response: json(part.output),
    }];
    return [];
  });
}

function inputMessages(context) {
  const messages = [];
  for (const part of context?.system ?? []) {
    if (part.text) messages.push({ role: "system", parts: [{ type: "text", content: text(part.text) }] });
  }
  for (const message of (context?.messages ?? []).slice(-MAX_PARTS)) {
    const content = parts(message.content);
    if (content.length) messages.push({ role: message.role, parts: content });
  }
  return messages;
}

function errorFields(error) {
  if (!error) return {};
  return {
    "error.type": error.name || error.type || "opencode_error",
    "error.message": json(error.message ?? error),
  };
}

function usageFields(tokens) {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return {};
  // Match V1's missing-counter defaults, but never turn invalid numbers into
  // valid-looking usage. Missing the entire usage object remains unknown.
  const count = value => value == null ? 0 : (Number.isFinite(value) && value >= 0 ? value : undefined);
  const cacheRead = count(tokens.cache?.read);
  const cacheWrite = count(tokens.cache?.write);
  const input = count(tokens.input) + cacheRead + cacheWrite;
  const output = count(tokens.output);
  return Object.fromEntries(Object.entries({
    "gen_ai.usage.input_tokens": input,
    "gen_ai.usage.output_tokens": output,
    "gen_ai.usage.total_tokens": input + output,
    "gen_ai.usage.cache_read.input_tokens": cacheRead,
    "gen_ai.usage.cache_creation.input_tokens": cacheWrite,
    "gen_ai.usage.reasoning_tokens": count(tokens.reasoning),
  }).filter(([, value]) => Number.isFinite(value) && value >= 0));
}

function requestAttributes(item) {
  try {
    const attributes = item.payload?.metadata?.pilot?.span_attributes;
    if (attributes !== undefined && invocationAttributes) {
      return Object.freeze(invocationAttributes.parseInvocationAttributes(attributes));
    }
  } catch { /* Invalid metadata must not prevent the original turn. */ }
}

function inboxKey(data) {
  return JSON.stringify([data.sessionID, data.inboxID]);
}

export async function setupV2(ctx, shared) {
  const sessions = new Map();
  const inbox = new Map();
  const awaitingResults = new Map();
  const notices = new Map();
  const contexts = new Map();
  const seen = new Map();
  const controller = new AbortController();
  const registrations = [];
  let stopped = false;
  let capacityWarned = false;
  const delegations = createDelegations(shared.writeRecord);

  function session(id) {
    const existing = sessions.get(id);
    if (existing) return existing;
    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      if (!capacityWarned) {
        capacityWarned = true;
        shared.writeError("v2-session-capacity", new Error("OpenCode V2 active session limit reached; untracked sessions are skipped until capacity is available"));
      }
      return undefined;
    }
    const state = { currentTurn: null, steps: new Map(), inputs: [] };
    sessions.set(id, state);
    return state;
  }

  function makeRecord(event, state, name, fields = {}, sourceTime = event.created) {
    const attributes = state.currentTurn?.invocationAttributes;
    const record = {
      ...shared.common(event.data.sessionID, state),
      "agent.opencode.collection": "v2",
      "event.id": crypto.createHash("sha256").update(JSON.stringify([
        event.id, name, fields["gen_ai.step.id"], fields["gen_ai.tool.call.id"],
        fields["gen_ai.turn.start"] === true ? "start" : fields["gen_ai.turn.end"] === true ? "end" : "event",
      ])).digest("hex"),
      "event.name": name,
      observed_time_unix_nano: String(BigInt(Date.now()) * 1000000n),
      ...fields,
      ...(attributes ? { [invocationAttributes.INVOCATION_ATTRIBUTES_FIELD]: attributes } : {}),
    };
    if (Number.isFinite(sourceTime)) record.time_unix_nano = String(BigInt(Math.round(sourceTime)) * 1000000n);
    // The V2 production common builder applies these fields as well. Keep the
    // event adapter independent from the V1 host hooks and their test stubs.
    if (state.currentTurn?.incoming) {
      Object.assign(record, incomingFields(state.currentTurn.incoming));
      delete record["agent.pilot.invocation.session.id"];
    }
    return record;
  }

  function emit(...args) { shared.writeRecord(makeRecord(...args)); }

  function createSubagentTask(record, input) {
    const continuation = typeof input?.sessionID === "string" && input.sessionID.length > 0
      ? input.sessionID : undefined;
    // The built-in tool sends the original text on continuation; only newly
    // created sessions get OpenCode's prefix. Fingerprint the native input.
    const prompt = !continuation && typeof input?.prompt === "string"
      ? SUBAGENT_PROMPT_PREFIX + input.prompt : input?.prompt;
    const task = createTask(record, { prompt, agent: input?.agent });
    if (task) task.continuation = continuation;
    return task;
  }

  function matchesTarget(task, child) {
    return typeof child === "string" && child.length > 0
      && child !== task.context["gen_ai.session.id"] && !task.conflicted
      && (!task.child || child === task.child)
      && (!task.continuation || child === task.continuation);
  }

  function begin(event, state, incoming) {
    if (state.currentTurn) return;
    event = state.started ?? event;
    state.started = undefined;
    state.currentTurn = {
      turnId: `${event.data.sessionID}:${event.id}`,
      traceId: incoming?.context.trace_id ?? crypto.createHash("sha256").update(event.id).digest("hex").slice(0, 32),
      incoming,
      invocationOwnerKnown: false,
    };
    if (incoming) {
      // A native completion notice can be queued before the tool's running
      // response (OpenCode starts the completion observer before returning).
      // Track from the matched child input; only the typed notice can deliver
      // an asynchronous result, never the child's terminal event by itself.
      boundedSet(awaitingResults, incoming.id, { task: incoming, at: event.created }, MAX_STEPS);
    } else shared.recordUpstreamEnvOnce(event.data.sessionID);
    emit(event, state, "other", { "gen_ai.turn.start": true });
  }

  function queueDelivery(event) {
    const { sessionID, inboxID, item } = event.data;
    const metadata = item.payload?.metadata;
    if (metadata?.source !== "subagent" || typeof metadata.childID !== "string") return;
    const outcome = delegationOutcome(metadata.state);
    if (!outcome) return;
    const candidates = [];
    for (const [id, job] of awaitingResults) {
      if (event.created - job.at > BACKGROUND_TTL_MS) { awaitingResults.delete(id); continue; }
      if (job.task.child === metadata.childID && job.task.context["gen_ai.session.id"] === sessionID) candidates.push(job.task);
    }
    if (candidates.length !== 1) return;
    const [task] = candidates;
    // The child's terminal event is corroboration, not evidence of delivery.
    // Delivery is recorded only when the originating session reads this item.
    if (!task.childFinished) return;
    awaitingResults.delete(task.id);
    boundedSet(notices, inboxID, { task, outcome }, MAX_STEPS);
  }

  function finish(event, state, reason) {
    if (!state.currentTurn) {
      sessions.delete(event.data.sessionID);
      contexts.delete(event.data.sessionID);
      return;
    }
    // Interrupted requests may not have emitted step.failed yet. Close only
    // requests actually observed; never manufacture tokens or model output.
    for (const step of state.steps.values()) {
      for (const [id, tool] of step.tools) {
        if (tool.called && !tool.ended) {
          const result = makeRecord(event, state, "tool.result", {
            ...step.fields, "gen_ai.tool.name": tool.name, "gen_ai.tool.call.id": id,
            ...(tool.task ? { span_id: tool.task.spanId } : {}),
            "tool.result.status": reason === "cancelled" ? "cancelled" : "failure",
            ...errorFields(event.data.error),
          });
          shared.writeRecord(result);
          if (tool.task) {
            awaitingResults.delete(tool.task.id);
            delegations.complete(tool.task, result);
          }
          tool.ended = true;
        }
      }
      if (!step.ended) {
        emit(event, state, "llm.response", {
          ...step.fields, "gen_ai.response.finish_reasons": [reason], ...errorFields(event.data.error),
        });
        step.ended = true;
      }
    }
    emit(event, state, "other", {
      "gen_ai.turn.end": true, "gen_ai.response.finish_reasons": [reason], ...errorFields(event.data.error),
    });
    if (state.currentTurn.incoming) state.currentTurn.incoming.childFinished = true;
    state.currentTurn = null;
    state.steps.clear();
    state.inputs = [];
    // Completed sessions must not displace still-running turns. Retain only
    // active state and admit new sessions again as soon as a slot is released.
    sessions.delete(event.data.sessionID);
    contexts.delete(event.data.sessionID);
    capacityWarned = false;
  }

  function onEvent(event) {
    if (stopped || !event?.data?.sessionID || !event.id) return;
    if (event.location?.directory && path.resolve(event.location.directory) !== path.resolve(ctx.location.directory)) return;
    if (seen.has(event.id)) return;
    boundedSet(seen, event.id, true, 8192);
    const data = event.data;
    const type = event.type;
    if (type === "session.inbox.enqueued") {
      const key = inboxKey(data);
      if (typeof data.inboxID === "string" && data.item?.type && !inbox.has(key)) {
        boundedSet(inbox, key, data.item.type === "user" ? {
          user: true,
          prompt: text(data.item.payload?.text),
          attributes: requestAttributes(data.item),
        } : { user: false });
        if (data.item.type === "user") delegations.bindInbox(data.sessionID, data.inboxID, inbox.get(key).prompt);
      }
      if (data.item?.type === "synthetic") queueDelivery(event);
      return;
    }
    if (type === "session.inbox.cancelled") {
      inbox.delete(inboxKey(data));
      notices.delete(data.inboxID);
      delegations.consumeInbox(data.sessionID, data.inboxID, false);
      return;
    }
    // Metadata and straggler events do not allocate empty session state.
    const state = sessions.get(data.sessionID) ?? (
      ["session.execution.started", "session.inbox.delivered", "session.step.started"].includes(type)
        ? session(data.sessionID) : undefined
    );
    if (!state) {
      if (type === "session.deleted") contexts.delete(data.sessionID);
      return;
    }
    if (type === "session.execution.started") {
      if (!state.currentTurn && delegations.hasPending(data.sessionID)) state.started ??= event;
      else begin(event, state);
      return;
    }
    if (type === "session.inbox.delivered") {
      const key = inboxKey(data);
      const input = inbox.get(key);
      inbox.delete(key);
      const incoming = delegations.consumeInbox(data.sessionID, data.inboxID, !state.currentTurn);
      begin(event, state, incoming);
      // Admit the first delivered user before any model step. A delivered
      // item with no enqueue witness is ambiguous; do not relabel it with a
      // later user message. Known compaction/control items do not own a turn.
      if (!state.currentTurn.invocationOwnerKnown && state.steps.size === 0 && input?.user !== false) {
        state.currentTurn.invocationOwnerKnown = true;
        state.currentTurn.invocationAttributes = input?.attributes;
      }
      const prompt = input?.prompt;
      const notice = notices.get(data.inboxID);
      if (notice) {
        notices.delete(data.inboxID);
        const delivered = makeRecord(event, state, "gen_ai.agent.result", notice.outcome);
        delegations.complete(notice.task, delivered, { delivered: true });
      }
      if (prompt) {
        const messages = [{ role: "user", parts: [{ type: "text", content: prompt }] }];
        state.inputs = messages;
        emit(event, state, "other", { "gen_ai.input.messages_delta": messages });
      }
      return;
    }
    if (type === "session.execution.succeeded") { finish(event, state, "stop"); return; }
    if (type === "session.execution.failed") { finish(event, state, "error"); return; }
    if (type === "session.execution.interrupted") {
      finish(event, state, "cancelled"); return;
    }
    if (type === "session.deleted") {
      finish(event, state, "cancelled");
      sessions.delete(data.sessionID); contexts.delete(data.sessionID); return;
    }
    if (type === "session.step.started") {
      begin(event, state);
      const step = {
        fields: {
          "gen_ai.step.id": data.assistantMessageID,
          "opencode.message.id": data.assistantMessageID,
          "gen_ai.agent.id": data.agent,
          "gen_ai.provider.name": shared.inferProviderName(data.model?.providerID),
          "gen_ai.request.model": data.model?.id,
        },
        content: new Map(), tools: new Map(), ended: false,
      };
      boundedSet(state.steps, data.assistantMessageID, step, MAX_STEPS);
      const messages = contexts.get(data.sessionID) ?? [];
      const system = messages.filter(m => m.role === "system").flatMap(m => m.parts.map(part => ({ ...part })));
      emit(event, state, "llm.request", {
        ...step.fields,
        ...(messages.length ? { "gen_ai.input.messages": messages } : {}),
        ...(state.inputs.length ? { "gen_ai.input.messages_delta": state.inputs } : {}),
        ...(system.length ? { "gen_ai.system_instructions": system } : {}),
      }, data.started ?? event.created);
      return;
    }
    const step = state.steps.get(data.assistantMessageID);
    if (!step || !state.currentTurn) return;
    if (type === "session.step.streamed") { step.streamedAt = event.created; return; }
    if (type === "session.text.ended" || type === "session.reasoning.ended") {
      boundedSet(step.content, `${type}:${data.ordinal}`, {
        type: type === "session.text.ended" ? "text" : "reasoning", content: text(data.text),
      }, MAX_PARTS);
      return;
    }
    if (type === "session.tool.input.started") {
      boundedSet(step.tools, data.id, { name: data.name }, MAX_PARTS); return;
    }
    if (type === "session.tool.called") {
      const tool = step.tools.get(data.id);
      if (!tool || tool.called) return;
      const serialized = JSON.stringify(data.input);
      const truncated = serialized !== undefined && serialized.length > MAX_CONTENT;
      // Snapshot once before marking the call: subsequent source mutation and
      // the model-intent record must see the same bounded arguments.
      tool.input = truncated ? text(serialized) : serialized === undefined ? undefined : JSON.parse(serialized);
      tool.called = true; tool.started = event.created;
      const record = makeRecord(event, state, "tool.call", {
        ...step.fields, "gen_ai.tool.name": tool.name, "gen_ai.tool.call.id": data.id,
        "gen_ai.tool.call.arguments": tool.input,
        ...(truncated ? { "agent.opencode.tool.arguments_truncated": true } : {}),
      });
      if (tool.name === "subagent") {
        tool.task = createSubagentTask(record, data.input);
        if (tool.task) record.span_id = tool.task.spanId;
      }
      shared.writeRecord(record);
      return;
    }
    if (type === "session.tool.progress") {
      const tool = step.tools.get(data.id);
      if (tool?.task && data.metadata?.status === "running"
        && (!tool.task.continuation || tool.task.continuation === data.metadata.sessionID)) {
        delegations.offer(tool.task, data.metadata.sessionID);
      }
      return;
    }
    if (type === "session.tool.success" || type === "session.tool.failed") {
      const tool = step.tools.get(data.id);
      if (!tool || tool.ended || !tool.called) return;
      tool.ended = true;
      tool.result = parts(data.content);
      const result = makeRecord(event, state, "tool.result", {
        ...step.fields, "gen_ai.tool.name": tool.name, "gen_ai.tool.call.id": data.id,
        ...(tool.task ? { span_id: tool.task.spanId } : {}),
        ...(tool.result.length ? { "gen_ai.tool.call.result": tool.result } : {}),
        "tool.result.status": type === "session.tool.success" ? "success" : "failure",
        ...(event.created > tool.started ? { "gen_ai.tool.call.duration": event.created - tool.started } : {}),
        ...errorFields(data.error),
      });
      shared.writeRecord(result);
      if (tool.task) {
        const child = data.metadata?.sessionID;
        const status = data.metadata?.status;
        const failed = type === "session.tool.failed";
        if (!failed && status === "running" && matchesTarget(tool.task, child)) {
          // The native tool can return running after the user backgrounds a
          // blocking call. The original background argument is not decisive.
          delegations.offer(tool.task, child);
          if (tool.task.child === child) delegations.confirm(tool.task);
        } else {
          awaitingResults.delete(tool.task.id);
          const outcome = !failed && matchesTarget(tool.task, child) ? delegationOutcome(status) : undefined;
          delegations.complete(tool.task, outcome ? { ...result, ...outcome } : result, { delivered: !!outcome, child });
        }
      }
      return;
    }
    if (type === "session.step.ended" || type === "session.step.failed") {
      if (step.ended) return;
      const failed = type === "session.step.failed";
      const reason = failed ? "error" : ({ "tool-calls": "tool_calls", "content-filter": "content_filter" }[data.finish] ?? data.finish);
      const output = [...step.content.values()];
      for (const [id, tool] of step.tools) {
        if (tool.called) output.push({ type: "tool_call", id, name: tool.name, arguments: json(tool.input) });
      }
      // Keep Pilot's established accounting: output excludes separately exposed reasoning.
      emit(event, state, "llm.response", {
        ...step.fields, "gen_ai.response.id": data.assistantMessageID,
        "gen_ai.response.model": step.fields["gen_ai.request.model"],
        ...(reason ? { "gen_ai.response.finish_reasons": [reason] } : {}),
        ...(output.length ? { "gen_ai.output.messages": [{ role: "assistant", parts: output, finish_reason: reason }] } : {}),
        ...usageFields(data.tokens),
        ...(typeof data.cost === "number" ? { cost_usd: data.cost } : {}),
        ...errorFields(data.error),
      }, step.streamedAt ?? event.created);
      // An adapter exception must not suppress execution-level closure. The
      // shared writer is still fail-open; this is not a durable write receipt.
      step.ended = true;
      // The next model step sees the actual preceding output and tool results.
      state.inputs = output.length ? [{ role: "assistant", parts: output }] : [];
      for (const [id, tool] of step.tools) {
        if (tool.ended && tool.result?.length) state.inputs.push({ role: "tool", parts: [{ type: "tool_call_response", id, response: tool.result }] });
      }
      step.content.clear(); step.tools.clear();
    }
  }

  try {
    registrations.push(await ctx.session.hook("context", (event) => {
      // Copy bounded content now: OpenCode's context is mutable after the hook.
      try { boundedSet(contexts, event.sessionID, inputMessages(event)); }
      catch (error) { shared.writeError("v2-context", error); }
    }));
  } catch (error) { shared.writeError("v2-context", error); }

  const task = (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        try { onEvent(event); } catch (error) { shared.writeError("v2-event", error); }
      }
    } catch (error) { if (!controller.signal.aborted) shared.writeError("v2-subscribe", error); }
  })();
  // The stream is background work. Awaiting it here would block plugin activation.
  return () => {
    stopped = true; controller.abort();
    for (const registration of registrations) {
      try {
        Promise.resolve(registration?.dispose?.()).catch(error => shared.writeError("v2-dispose", error));
      } catch (error) { shared.writeError("v2-dispose", error); }
    }
    sessions.clear(); inbox.clear(); contexts.clear(); seen.clear();
    delegations.clear(); awaitingResults.clear(); notices.clear();
    void task;
  };
}
