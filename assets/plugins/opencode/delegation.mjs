// OpenCode's native task metadata links a live tool call to a child session.
// Never treat that session (or its creation parent) as a permanent delegation.
import crypto from "node:crypto";

const MAX_PENDING = 256;
const PENDING_TTL_MS = 90_000;
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const identity = value => typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
const promptKey = value => typeof value === "string" && value.length > 0 && value.length <= 64 * 1024
  ? digest(value) : undefined;

export function taskSpanId(turnId, callId) {
  return digest(["opencode-task-span", turnId, callId]).slice(0, 16);
}

export function createTask(record, args) {
  const callId = identity(record["gen_ai.tool.call.id"]);
  if (!callId) return;
  const context = { ...record };
  for (const key of ["gen_ai.tool.call.arguments", "gen_ai.step.id", "opencode.message.id"]) delete context[key];
  return {
    context,
    id: digest(["opencode-delegation", record["gen_ai.turn.id"], callId]).slice(0, 32),
    prompt: promptKey(args?.prompt),
    peer: identity(args?.subagent_type ?? args?.agent),
    callId,
    spanId: taskSpanId(record["gen_ai.turn.id"], callId),
  };
}

export function incomingFields(task) {
  return {
    parent_span_id: task.spanId,
    "gen_ai.agent.scope": "subagent",
    "gen_ai.agent.parent.id": task.context["gen_ai.agent.id"],
    "gen_ai.agent.parent.invocation.id": task.id,
    "gen_ai.subagent.parent_tool_call.id": task.callId,
    "agent.pilot.parent.turn.id": task.context["gen_ai.turn.id"],
  };
}

export function createDelegations(writeRecord) {
  // A pending entry contains identifiers and a bounded prompt fingerprint, not
  // prompt/result text. Already-bound turns carry their own immutable context.
  const pending = new Map();

  function hasPending(child, now = Date.now()) {
    for (const [id, task] of pending) {
      if (now - task.offeredAt > PENDING_TTL_MS) pending.delete(id);
      else if (task.child === child) return true;
    }
    return false;
  }

  function matchPrompt(child, prompt, peer, now) {
    if (!hasPending(child, now)) return [];
    const key = promptKey(prompt);
    if (!key) return [];
    return [...pending.values()].filter(task => now - task.offeredAt <= PENDING_TTL_MS
      && task.child === child && task.prompt === key && (!task.peer || !peer || peer === task.peer));
  }

  // Do not leave an ambiguous match available for a subsequent direct input.
  function consume(matches) {
    for (const task of matches) {
      task.claimed = true;
      pending.delete(task.id);
    }
    if (matches.length === 1) return matches[0];
  }

  function audit(task, kind, source) {
    const emitted = kind === "invoke" ? "invoked" : "result";
    if (task[emitted]) return;
    task[emitted] = true;
    const context = kind === "invoke" ? task.context : source;
    const record = {
      ...context,
      "event.id": digest([task.id, kind]),
      "event.name": `gen_ai.agent.${kind}`,
      "gen_ai.tool.call.id": task.callId,
      "gen_ai.tool.name": task.context["gen_ai.tool.name"],
      "gen_ai.agent.invocation.id": task.id,
      ...(task.peer ? { "gen_ai.agent.peer.name": task.peer } : {}),
      ...(task.child ? { "agent.opencode.peer.session.id": task.child } : {}),
    };
    if (record["gen_ai.turn.id"] === task.context["gen_ai.turn.id"]) record.span_id = task.spanId;
    else delete record.span_id; // A background result arrives in the receiving turn.
    delete record["gen_ai.tool.call.result"];
    delete record["gen_ai.tool.call.duration"];
    delete record["gen_ai.step.id"];
    delete record["opencode.message.id"];
    delete record["gen_ai.turn.start"];
    delete record["gen_ai.turn.end"];
    writeRecord(record);
  }

  return {
    offer(task, childId, args, now = Date.now()) {
      const child = identity(childId);
      if (!task || !child || child === task.context["gen_ai.session.id"] || task.result || task.claimed) return;
      // A second, contradictory target never creates a new claim for the same
      // call. Keep both sides independent rather than guessing the target.
      if (task.child && task.child !== child) {
        task.conflicted = true;
        pending.delete(task.id);
        return;
      }
      if (task.conflicted) return;
      task.child = child;
      task.prompt ??= promptKey(args?.prompt);
      task.peer ??= identity(args?.subagent_type ?? args?.agent);
      if (!task.prompt || task.offeredAt !== undefined) return;
      task.offeredAt = now;
      pending.set(task.id, task);
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
    },

    hasPending,

    accept(child, prompt, peer, now = Date.now()) {
      const task = consume(matchPrompt(child, prompt, peer, now));
      if (task) audit(task, "invoke");
      return task;
    },

    // V2 separates enqueue and delivery. Match only an inbox item observed
    // after the native TOOL offered this child, then consume that exact ID at
    // delivery. This cannot steal a previously queued same-text user prompt.
    bindInbox(child, inbox, prompt, now = Date.now()) {
      if (!identity(inbox)) return;
      const matches = matchPrompt(child, prompt, undefined, now);
      if (matches.length === 1 && (!matches[0].inbox || matches[0].inbox === inbox)) {
        matches[0].inbox = inbox;
      } else {
        consume(matches);
      }
    },

    consumeInbox(child, inbox, admitted, now = Date.now()) {
      if (!identity(inbox) || !hasPending(child, now)) return;
      const task = consume([...pending.values()].filter(task =>
        now - task.offeredAt <= PENDING_TTL_MS && task.child === child && task.inbox === inbox));
      if (!admitted || !task) return;
      audit(task, "invoke");
      return task;
    },

    confirm(task) { if (task) audit(task, "invoke"); },

    complete(task, record, { delivered = false, child } = {}) {
      if (!task) return;
      pending.delete(task.id);
      const status = record["tool.result.status"];
      const failed = status === "failure" || status === "error" || status === "cancelled";
      const target = identity(child);
      const confirmed = target && target !== task.context["gen_ai.session.id"] ? target : undefined;
      if (!failed && (!delivered || (!confirmed && !task.child))) return;
      if (confirmed && !task.child) task.child = confirmed;
      audit(task, "invoke");
      audit(task, "result", record);
    },

    forget(task) { if (task) pending.delete(task.id); },
    clear() { pending.clear(); },
  };
}
