import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { __testing, CodeBuddyRolloutInput } from '../../../src/inputs/codebuddy/codebuddy-rollout-input.js';

const { parseRolloutConversation } = __testing;

function userLine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'u1',
    timestamp: 1_733_000_000_000,
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: '只回复两个字：成功' }],
    providerData: { agent: 'cli', conversationRequestId: 'req-1' },
    sessionId: 'sess-1',
    _meta: {
      traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01',
      baggage: 'codebuddy.session_id=sess-1,codebuddy.conversation_request_id=req-1',
    },
    ...overrides,
  };
}

function assistantLine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'a1',
    timestamp: 1_733_000_000_500,
    type: 'message',
    role: 'assistant',
    content: [{ providerData: { annotations: [] }, type: 'output_text', text: '成功' }],
    providerData: {
      conversationRequestId: 'req-1',
      messageId: 'mid-1',
      stepSeq: 1,
      model: 'moma_deepseek-v4.1-flash',
      requestModelId: 'custom-local:moma_deepseek-v4.1-flash',
      requestModelName: 'moma_deepseek-v4.1-flash',
      traceId: '9d1ca988b89868a4dcb007bdee4adf24',
      usage: { requests: 1, inputTokens: 18897, outputTokens: 2, totalTokens: 18899, inputTokensDetails: [{ cached_tokens: 18816 }] },
    },
    sessionId: 'sess-1',
    _meta: {
      traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01',
      baggage: 'codebuddy.session_id=sess-1,codebuddy.conversation_request_id=req-1',
    },
    ...overrides,
  };
}

function toJsonl(lines: Array<Record<string, unknown>>): string {
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}

describe('parseRolloutConversation', () => {
  it('maps a single-turn rollout into the history conversation shape', () => {
    const conv = parseRolloutConversation(toJsonl([
      { type: 'session-meta', sessionId: 'sess-1', timestamp: 1 },
      userLine(),
      { type: 'file-history-snapshot', timestamp: 2 },
      { type: 'ai-title', aiTitle: 'Reply with two characters', timestamp: 3 },
      assistantLine(),
    ]), 'sess-1');

    expect(conv).not.toBeNull();
    expect(conv!.conversationId).toBe('sess-1');
    expect(conv!.index.requests).toHaveLength(1);
    const request = conv!.index.requests![0];
    expect(request.id).toBe('req-1');
    expect(request.state).toBe('complete');
    expect(request.startedAt).toBe(1_733_000_000_000);
    expect(request.usage).toEqual({
      inputTokens: 18897, outputTokens: 2, totalTokens: 18899, cacheTokens: 18816,
    });
    expect(conv!.messages).toHaveLength(2);
    const [user, assistant] = conv!.messages;
    expect(user.role).toBe('user');
    expect(JSON.parse(user.message)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '只回复两个字：成功' }],
    });
    expect(assistant.role).toBe('assistant');
    const extra = JSON.parse(assistant.extra!);
    expect(extra.traceId).toBe('9d1ca988b89868a4dcb007bdee4adf24');
    expect(extra.responseId).toBe('mid-1');
    expect(extra.modelName).toBe('moma_deepseek-v4.1-flash');
  });

  it('parses the OpenAI-style providerData.rawUsage the CLI persists (no normalized usage)', () => {
    // Real CLI shape: assistant line carries rawUsage (snake_case) and no
    // `usage` field; cached/miss/credit breakdowns ride along.
    const conv = parseRolloutConversation(toJsonl([
      userLine(),
      assistantLine({
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'mid-1',
          stepSeq: 2,
          agent: 'cli',
          model: 'hy4-flash-free',
          requestModelId: 'hy4flash-free',
          requestModelName: 'Hy4 flash',
          traceId: 'e770cc28b3c4333d1b259d5dd4b2f2e3',
          rawUsage: {
            prompt_tokens: 39654,
            completion_tokens: 265,
            total_tokens: 39919,
            prompt_tokens_details: { cached_tokens: 25984 },
            prompt_cache_hit_tokens: 25984,
            prompt_cache_miss_tokens: 13670,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            completion_tokens_details: { reasoning_tokens: 49 },
            credit: 0,
          },
        },
      }),
    ]), 'sess-1');

    expect(conv).not.toBeNull();
    const request = conv!.index.requests![0];
    expect(request.usage).toEqual({
      inputTokens: 39654,
      outputTokens: 265,
      totalTokens: 39919,
      cacheTokens: 25984,
      cachedWriteTokens: 0,
      cachedMissTokens: 13670,
      credit: 0,
    });
    const extra = JSON.parse(conv!.messages[1].extra!);
    expect(extra.traceId).toBe('e770cc28b3c4333d1b259d5dd4b2f2e3');
  });

  it('groups lines into one request per conversationRequestId with per-turn traces', () => {
    const conv = parseRolloutConversation(toJsonl([
      // Every line of a turn carries the same per-turn traceparent (the CLI
      // keeps a per-turn trace carrier).
      userLine({
        id: 'u1', timestamp: 1_000,
        _meta: {
          traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
          baggage: 'codebuddy.session_id=sess-1,codebuddy.conversation_request_id=req-1',
        },
      }),
      assistantLine({
        id: 'a1', timestamp: 2_000,
        content: [{ type: 'output_text', text: '你好' }],
        _meta: { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
        providerData: {
          conversationRequestId: 'req-1', traceId: '11111111111111111111111111111111',
          usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
        },
      }),
      userLine({
        id: 'u2', timestamp: 3_000, providerData: { agent: 'cli', conversationRequestId: 'req-2' },
        _meta: { traceparent: '00-33333333333333333333333333333333-4444444444444444-01' },
      }),
      assistantLine({
        id: 'a2', timestamp: 4_000,
        _meta: { traceparent: '00-33333333333333333333333333333333-4444444444444444-01' },
        providerData: {
          conversationRequestId: 'req-2', traceId: '33333333333333333333333333333333',
          usage: { inputTokens: 20, outputTokens: 2, totalTokens: 22 },
        },
      }),
    ]), 'sess-1');

    expect(conv!.index.requests).toHaveLength(2);
    // Per-turn native trace ids — no session-level mega-trace.
    const t1 = JSON.parse(conv!.messages[0].extra!).traceId;
    const t2 = JSON.parse(conv!.messages[2].extra!).traceId;
    expect(t1).toBe('11111111111111111111111111111111');
    expect(t2).toBe('33333333333333333333333333333333');
  });

  it('marks a turn without an assistant message incomplete (fast cancel)', () => {
    const conv = parseRolloutConversation(toJsonl([
      userLine({ id: 'u1', timestamp: 1_000 }),
      // No assistant line — the run was aborted before any response.
    ]), 'sess-1');
    expect(conv!.index.requests).toHaveLength(1);
    expect(conv!.index.requests![0].state).toBe('incomplete');
  });

  it('maps function_call and function_call_result items to tool messages', () => {
    const conv = parseRolloutConversation(toJsonl([
      userLine({ id: 'u1', timestamp: 1_000 }),
      {
        type: 'function_call', callId: 'call-1', id: 'fc-1', name: 'read_file',
        arguments: '{"path":"a.txt"}', timestamp: 2_000,
        providerData: { conversationRequestId: 'req-1' },
        _meta: { traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01' },
      },
      {
        type: 'function_call_result', callId: 'call-1', output: 'file content', timestamp: 3_000,
        providerData: { conversationRequestId: 'req-1' },
        _meta: { traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01' },
      },
      assistantLine({ id: 'a1', timestamp: 4_000, content: [{ type: 'output_text', text: 'done' }] }),
    ]), 'sess-1');

    expect(conv!.messages).toHaveLength(4);
    const call = conv!.messages[1];
    expect(call.role).toBe('assistant');
    expect(JSON.parse(call.message).content[0]).toEqual({
      type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file', args: { path: 'a.txt' },
    });
    const result = conv!.messages[2];
    expect(result.role).toBe('tool');
    expect(JSON.parse(result.message).content[0]).toEqual({
      type: 'tool-result', toolCallId: 'call-1', result: 'file content',
    });
    // The turn ends with an assistant message → complete.
    expect(conv!.index.requests![0].state).toBe('complete');
  });

  it('merges one stepSeq into a single assistant message (no inflated call count)', () => {
    // Real trace: one model call writes `reasoning` + `message` + several
    // `function_call` lines that all share one `providerData.stepSeq`. Mapping
    // each line to its own assistant message made the builder allocate one
    // step/chat span per line — 96 real calls were reported as 114. The
    // assistant-side lines of one stepSeq must collapse into one step, and the
    // step must keep that call's own usage (the CLI writes it on the
    // `function_call` line, not on the `message` line).
    const reqId = 'req-step';
    const meta = { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01' };
    const usage = {
      requests: 1, inputTokens: 1000, outputTokens: 20, totalTokens: 1020,
      inputTokensDetails: [{ cached_tokens: 800 }],
    };
    const conv = parseRolloutConversation(toJsonl([
      userLine({ id: 'u1', timestamp: 1_000, providerData: { conversationRequestId: reqId }, _meta: meta }),
      { type: 'reasoning', id: 'r1', timestamp: 2_000, text: 'think', providerData: { conversationRequestId: reqId, stepSeq: 7 }, _meta: meta },
      {
        type: 'message', role: 'assistant', id: 'a1', timestamp: 2_010,
        content: [{ type: 'output_text', text: 'let me look' }],
        providerData: { conversationRequestId: reqId, stepSeq: 7 }, _meta: meta,
      },
      {
        type: 'function_call', callId: 'c1', id: 'fc1', name: 'Read', arguments: '{}', timestamp: 2_020,
        providerData: { conversationRequestId: reqId, stepSeq: 7, usage }, _meta: meta,
      },
      {
        type: 'function_call', callId: 'c2', id: 'fc2', name: 'Grep', arguments: '{}', timestamp: 2_030,
        providerData: { conversationRequestId: reqId, stepSeq: 7 }, _meta: meta,
      },
      { type: 'function_call_result', callId: 'c1', output: 'ok', timestamp: 3_000, providerData: { conversationRequestId: reqId }, _meta: meta },
      { type: 'function_call_result', callId: 'c2', output: 'ok', timestamp: 3_010, providerData: { conversationRequestId: reqId }, _meta: meta },
    ]), 'sess-step');

    const req = conv!.index.requests![0];
    // user + one merged assistant (reasoning+text+2 tool calls) + 2 tool results
    const assistantMessages = req.messages
      .map(id => conv!.messages.find(m => m.id === id)!)
      .filter(m => m.role === 'assistant');
    expect(assistantMessages).toHaveLength(1);
    const inner = JSON.parse(assistantMessages[0].message);
    const kinds = inner.content.map((b: { type: string }) => b.type);
    expect(kinds.filter((k: string) => k === 'tool-call')).toHaveLength(2);
    expect(kinds).toContain('text');
    expect(kinds).toContain('reasoning');
    // The step keeps its own usage.
    const extra = JSON.parse(assistantMessages[0].extra!);
    expect(extra.statsSnapshot?.inputTokens).toBe(1000);
    expect(extra.statsSnapshot?.outputTokens).toBe(20);
  });

  it('splits a user line carrying tool results into a user + tool message pair', () => {
    const conv = parseRolloutConversation(toJsonl([
      userLine({
        id: 'u1', timestamp: 1_000,
        content: [
          { type: 'input_text', text: 'check' },
          { type: 'tool_result', call_id: 'call-9', output: 'ok' },
        ],
      }),
    ]), 'sess-1');
    expect(conv!.messages).toHaveLength(2);
    expect(conv!.messages[0].role).toBe('user');
    expect(conv!.messages[1].role).toBe('tool');
    expect(JSON.parse(conv!.messages[1].message).content[0]).toEqual({
      type: 'tool-result', toolCallId: 'call-9', result: 'ok',
    });
    // Both synthesized messages belong to the same request.
    expect(conv!.index.requests![0].messages).toEqual(['u1', 'u1:tools']);
  });

  it('tolerates malformed lines and non-message record types', () => {
    const raw = [
      '{"type":"message","role":"user"', // broken JSON
      'not json at all',
      JSON.stringify({ type: 'unknown-future-type', timestamp: 1 }),
      JSON.stringify(userLine()),
      '',
    ].join('\n');
    const conv = parseRolloutConversation(raw, 'sess-1');
    expect(conv).not.toBeNull();
    expect(conv!.messages).toHaveLength(1);
  });

  it('falls back to a stable synthetic request id when none is carried', () => {
    const line = userLine();
    delete (line as { providerData?: unknown }).providerData;
    delete (line as { _meta?: unknown })._meta;
    const conv = parseRolloutConversation(JSON.stringify(line) + '\n', 'sess-1');
    expect(conv!.index.requests![0].id).toBe('sess-1:t1');
  });
});

describe('CodeBuddyRolloutInput availability', () => {
  it('checks ~/.codebuddy (platform-neutral, all three OSes)', async () => {
    // The test globalSetup redirects HOME, so probe an explicit fixture home.
    const home = await mkdtemp(path.join(tmpdir(), 'codebuddy-cli-home-'));
    try {
      expect(await CodeBuddyRolloutInput.checkAvailability(home)).toBe(false);
      await mkdir(path.join(home, '.codebuddy'), { recursive: true });
      expect(await CodeBuddyRolloutInput.checkAvailability(home)).toBe(true);
      expect(CodeBuddyRolloutInput.getWatchPaths(home)[0]).toBe(path.join(home, '.codebuddy'));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('CodeBuddyRolloutInput collect (last-turn sealing)', () => {
  async function makeInput(root: string, slug: string, sessionFile: string) {
    // Layout matches production: rolloutRoot/<cwd-slug>/<sessionId>.jsonl.
    const rolloutRoot = path.join(root, 'projects');
    const slugDir = path.join(rolloutRoot, slug);
    await mkdir(slugDir, { recursive: true });
    const filePath = path.join(slugDir, sessionFile);
    const stateStore = new StateStore(path.join(root, 'state.json'));
    const input = new CodeBuddyRolloutInput({ stateStore, rolloutRoot });
    return { filePath, stateStore, input };
  }

  const collect = (input: CodeBuddyRolloutInput) =>
    (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();

  const seedRuntime = (
    stateStore: StateStore,
    sessionId: string,
    boundaryMs: number,
    opts: { stopMs?: number } = {},
  ) => {
    stateStore.update('codebuddy', {
      extra: {
        boundaries: {
          [sessionId]: {
            prompts: [boundaryMs],
            stops: opts.stopMs !== undefined ? [opts.stopMs] : [],
          },
        },
      },
    });
    // Only initialise the rollout cursor once — a later seed must not wipe the
    // processed list (that would replay turns the test already consumed).
    const existing = stateStore.get('codebuddy-rollout').extra ?? {};
    if (existing.codebuddyRolloutInitialized !== true) {
      stateStore.update('codebuddy-rollout', {
        extra: {
          codebuddyRolloutInitialized: true,
          codebuddyRolloutProcessed: {},
          codebuddyRolloutMtime: {},
        },
      });
    }
  };

  it('does not seal a streaming last turn on its own prompt boundary; emits usage once the assistant lands', async () => {
    // Regression (real macOS trace): the turn's own UserPromptSubmit boundary
    // fires ~1s after the user line lands, while the model is still streaming.
    // Sealing then marked the request processed and the assistant line's
    // usage/output were lost forever.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-live.jsonl');
      await writeFile(filePath, toJsonl([userLine()]));
      seedRuntime(stateStore, 'sess-live', 1_733_000_000_000);

      // Collect while the model is still streaming (fresh mtime): nothing may
      // be emitted and nothing may be marked processed.
      const fresh = await collect(input);
      expect(fresh).toEqual([]);

      // The assistant lands later and the Stop hook proves the run finished, so
      // the settled path emits immediately (no quiet wait needed).
      await writeFile(filePath, toJsonl([userLine(), assistantLine()]));
      seedRuntime(stateStore, 'sess-live', 1_733_000_000_000, { stopMs: 1_733_000_000_500 });
      const after = await collect(input);
      expect(after.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      expect(after[1]['gen_ai.usage.input_tokens']).toBe(18897);
      expect(after[1]['gen_ai.response.finish_reasons']).toEqual(['stop']);
      expect(after[1]['gen_ai.turn.end']).toBe(true);

      // And the next cycle stays quiet.
      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('waits for the rollout to go quiet when no Stop hook proves the turn finished', async () => {
    // A structurally settled request (assistant text landed) is not proof the
    // CLI stopped writing: `function_call` lines also flip hasAssistant, so the
    // tool calls / results / final summary may still be pending. Without a Stop
    // boundary the settled path must wait for the quiet window.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-quiet.jsonl');
      await writeFile(filePath, toJsonl([userLine(), assistantLine()]));
      // Prompt-only boundary (no Stop): proves the turn started, not that it ended.
      seedRuntime(stateStore, 'sess-quiet', 1_733_000_000_000);

      // Fresh mtime + no Stop => nothing emitted, nothing marked processed.
      expect(await collect(input)).toEqual([]);

      // Once the file has been quiet past the window the turn is emitted.
      const quietAt = new Date(Date.now() - 30_000);
      await utimes(filePath, quietAt, quietAt);
      const after = await collect(input);
      expect(after.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      expect(after[1]['gen_ai.usage.input_tokens']).toBe(18897);
      expect(after[1]['gen_ai.turn.end']).toBe(true);
      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not lose tool calls that land after the assistant text (real macOS race)', async () => {
    // Regression (real trace 270f13c2…): the CLI appends the assistant text,
    // then the `function_call` lines 11 ms later, then the tool results and the
    // final summary 162 s later. Reading the rollout in that 11 ms window made
    // the turn look settled (assistant text, no tool calls) and it was marked
    // processed — only the 2 opening records survived, and the subagent
    // `invoke_agent` spans lost their parent, so the platform reported "subagent
    // lost".
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-race.jsonl');
      const reqId = 'req-race';
      const user = userLine({
        id: 'u-race', timestamp: 1_733_000_000_000,
        providerData: { conversationRequestId: reqId },
        _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
      });
      const assistantText = assistantLine({
        id: 'a-race', timestamp: 1_733_000_000_010,
        content: [{ type: 'output_text', text: '我来启动两个子代理并行处理这两个任务。' }],
        providerData: { conversationRequestId: reqId, stepSeq: 1 },
        _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
      });
      const toolCall = (callId: string, id: string, at: number) => ({
        type: 'function_call', callId, id, name: 'Agent',
        arguments: '{"description":"x"}', timestamp: at,
        providerData: { conversationRequestId: reqId, stepSeq: 1 },
        _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
      });

      // Window A: assistant text only (the 11 ms gap).
      await writeFile(filePath, toJsonl([user, assistantText]));
      seedRuntime(stateStore, 'sess-race', 1_733_000_000_000);
      // Nothing may be emitted here — emitting would mark the turn processed.
      expect(await collect(input)).toEqual([]);

      // Window B: tool calls land. Still nothing emitted (no Stop, fresh mtime).
      await writeFile(filePath, toJsonl([
        user, assistantText,
        toolCall('call-a', 'fc-a', 1_733_000_000_021),
        toolCall('call-b', 'fc-b', 1_733_000_000_033),
      ]));
      expect(await collect(input)).toEqual([]);

      // Window C: results + final summary land, file goes quiet.
      await writeFile(filePath, toJsonl([
        user, assistantText,
        toolCall('call-a', 'fc-a', 1_733_000_000_021),
        toolCall('call-b', 'fc-b', 1_733_000_000_033),
        {
          type: 'function_call_result', callId: 'call-a', output: 'result a', timestamp: 1_733_000_000_100,
          providerData: { conversationRequestId: reqId },
          _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
        },
        {
          type: 'function_call_result', callId: 'call-b', output: 'result b', timestamp: 1_733_000_000_110,
          providerData: { conversationRequestId: reqId },
          _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
        },
        assistantLine({
          id: 'a-final', timestamp: 1_733_000_000_200,
          content: [{ type: 'output_text', text: '两个子代理已完成。' }],
          providerData: { conversationRequestId: reqId, stepSeq: 2 },
          _meta: { traceparent: '00-270f13c28b3014a42e945f05744d1ba3-1111111111111111-01' },
        }),
      ]));
      const quietAt = new Date(Date.now() - 30_000);
      await utimes(filePath, quietAt, quietAt);

      const entries = await collect(input);
      const names = entries.map(entry => entry['event.name']);
      // Both tool calls survived — the whole point of the fix.
      expect(names.filter(n => n === 'tool.call')).toHaveLength(2);
      expect(names.filter(n => n === 'tool.result')).toHaveLength(2);
      expect(names.filter(n => n === 'llm.response').length).toBeGreaterThanOrEqual(2);
      // The turn ends on the final summary, not on the opening text.
      const ends = entries.filter(e => e['gen_ai.turn.end'] === true);
      expect(ends).toHaveLength(1);
      expect(JSON.stringify(ends[0]['gen_ai.output.messages'])).toContain('两个子代理已完成');
      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not emit while a tool call is still awaiting its result, even when the file is quiet', async () => {
    // Real trace 01a253db…: three `function_call` lines landed at 12:28:42 and
    // their `function_call_result` only at 12:34:01 — 319 s of total file
    // silence in between (a subagent tool was running). The 15 s quiet window
    // had long expired, so a quiet-only gate emitted the turn and marked it
    // processed; the 24 later model calls (31% of the turn's tokens) were lost
    // forever. An unpaired tool call must veto emission regardless of quiet.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-await.jsonl');
      const reqId = 'req-await';
      const meta = { traceparent: '00-01a253dbbc9a70ed9943b7b69a7fa467-1111111111111111-01' };
      const user = userLine({
        id: 'u-await', timestamp: 1_733_000_000_000,
        providerData: { conversationRequestId: reqId }, _meta: meta,
      });
      const assistant = assistantLine({
        id: 'a-await', timestamp: 1_733_000_000_010,
        content: [{ type: 'output_text', text: '我来启动子代理。' }],
        providerData: { conversationRequestId: reqId, stepSeq: 1 }, _meta: meta,
      });
      const call = (callId: string, id: string, at: number) => ({
        type: 'function_call', callId, id, name: 'Agent', arguments: '{}', timestamp: at,
        providerData: { conversationRequestId: reqId, stepSeq: 1 }, _meta: meta,
      });
      const result = (callId: string, at: number) => ({
        type: 'function_call_result', callId, output: 'done', timestamp: at,
        providerData: { conversationRequestId: reqId }, _meta: meta,
      });

      // Three tool calls, no results yet. File has been quiet for 5 minutes.
      await writeFile(filePath, toJsonl([
        user, assistant,
        call('c-1', 'fc-1', 1_733_000_000_020),
        call('c-2', 'fc-2', 1_733_000_000_030),
        call('c-3', 'fc-3', 1_733_000_000_040),
      ]));
      seedRuntime(stateStore, 'sess-await', 1_733_000_000_000);
      const quietAt = new Date(Date.now() - 300_000);
      await utimes(filePath, quietAt, quietAt);
      // Quiet but a tool is pending => nothing emitted, nothing marked processed.
      expect(await collect(input)).toEqual([]);

      // Results land 319 s later plus a follow-up step: now it may emit.
      await writeFile(filePath, toJsonl([
        user, assistant,
        call('c-1', 'fc-1', 1_733_000_000_020),
        call('c-2', 'fc-2', 1_733_000_000_030),
        call('c-3', 'fc-3', 1_733_000_000_040),
        result('c-1', 1_733_000_000_400),
        result('c-2', 1_733_000_000_410),
        result('c-3', 1_733_000_000_420),
        assistantLine({
          id: 'a-final', timestamp: 1_733_000_000_500,
          content: [{ type: 'output_text', text: '子代理已完成。' }],
          providerData: { conversationRequestId: reqId, stepSeq: 2 }, _meta: meta,
        }),
      ]));
      await utimes(filePath, quietAt, quietAt);
      const entries = await collect(input);
      const names = entries.map(e => e['event.name']);
      expect(names.filter(n => n === 'tool.call')).toHaveLength(3);
      expect(names.filter(n => n === 'tool.result')).toHaveLength(3);
      expect(entries.filter(e => e['gen_ai.turn.end'] === true)).toHaveLength(1);
      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers subagent rollouts under <slug>/<parent>/subagents and nests them under the parent Agent call', async () => {
    // Real trace 01a1f7df…: 38 subagent model calls sat in
    // `<slug>/<parentSessionId>/subagents/agent-*.jsonl`, but discovery only
    // read `<slug>/*.jsonl` — the server saw 0 subagent spans and only an empty
    // `invoke_agent` shell. Subagent turns must be collected *and* carry
    // scope=subagent + the parent Agent tool-call id so the flusher nests them.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const parentId = 'parent-sess';
      const childId = 'agent-child-1';
      const { filePath: parentPath, stateStore, input } = await makeInput(
        root, 'slug', `${parentId}.jsonl`,
      );
      const subDir = path.join(path.dirname(parentPath), parentId, 'subagents');
      await mkdir(subDir, { recursive: true });
      const childPath = path.join(subDir, `${childId}.jsonl`);

      const meta = { traceparent: '00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-1111111111111111-01' };
      const parentReq = 'parent-req';
      const parentCallId = 'call_parent_agent';
      // Parent turn: user → Agent tool call → result → closing assistant text
      // (the closing text is what makes the parent turn settle).
      await writeFile(parentPath, toJsonl([
        userLine({ id: 'p-u', timestamp: 1_733_000_000_000, providerData: { conversationRequestId: parentReq }, _meta: meta }),
        {
          type: 'function_call', callId: parentCallId, id: 'p-fc', name: 'Agent',
          arguments: JSON.stringify({ subagent_type: 'neu-fe-reviewer', prompt: 'review' }),
          timestamp: 1_733_000_000_100,
          providerData: { conversationRequestId: parentReq, stepSeq: 1 }, _meta: meta,
        },
        {
          type: 'function_call_result', callId: parentCallId, output: 'review done',
          timestamp: 1_733_000_000_900,
          providerData: { conversationRequestId: parentReq }, _meta: meta,
        },
        assistantLine({
          id: 'p-a', timestamp: 1_733_000_001_000,
          content: [{ type: 'output_text', text: 'review complete' }],
          providerData: { conversationRequestId: parentReq, stepSeq: 2 }, _meta: meta,
        }),
      ]));
      // The child rollout carries its OWN traceparent in real captures
      // (8c3c3005… while the parent turn was on e344f574…).
      const childMeta = { traceparent: '00-dddddddddddddddddddddddddddddddd-2222222222222222-01' };
      // Child rollout starts ~1s after the parent's Agent call.
      await writeFile(childPath, toJsonl([
        userLine({ id: 'c-u', timestamp: 1_733_000_000_200, providerData: { conversationRequestId: 'child-req' }, _meta: childMeta }),
        assistantLine({
          id: 'c-a', timestamp: 1_733_000_000_300,
          content: [{ type: 'output_text', text: 'reviewing' }],
          providerData: { conversationRequestId: 'child-req', stepSeq: 1 }, _meta: childMeta,
        }),
      ]));
      // macOS junk that must be ignored.
      await writeFile(path.join(subDir, `._${childId}.jsonl`), 'junk');
      await writeFile(path.join(path.dirname(parentPath), '.DS_Store'), 'junk');

      seedRuntime(stateStore, parentId, 1_733_000_000_000);
      seedRuntime(stateStore, childId, 1_733_000_000_200);
      const quietAt = new Date(Date.now() - 300_000);
      await utimes(parentPath, quietAt, quietAt);
      await utimes(childPath, quietAt, quietAt);

      const entries = await collect(input);
      const child = entries.filter(e => e['gen_ai.session.id'] === childId);
      expect(child.length).toBeGreaterThan(0);
      // The child is discovered and carries the parent link as attributes.
      expect([...new Set(child.map(e => e['gen_ai.subagent.parent_tool_call.id']))]).toEqual([parentCallId]);
      expect([...new Set(child.map(e => e['gen_ai.agent.name']))]).toEqual(['neu-fe-reviewer']);
      expect([...new Set(child.map(e => e['gen_ai.agent.parent.id']))]).toEqual([parentId]);
      const parentCall = entries.find(e =>
        e['event.name'] === 'tool.call' && e['gen_ai.tool.call.id'] === parentCallId);
      expect(parentCall).toBeDefined();
      expect([...new Set(child.map(e => e['gen_ai.agent.parent.invocation.id']))])
        .toEqual([parentCall!['span_id']]);
      // Deliberately NOT marked as a delegated subagent and NOT moved onto the
      // parent's trace: `scope=subagent` routes the turn through
      // `prepareDelegatedTurn`, which (with no matching parent span in the same
      // buffer) exported 4 shell spans instead of the 26 real ones, and sharing
      // the parent's trace made one 13-minute trace that the downstream parser
      // dropped past its 5-minute window. The child keeps its own short trace.
      expect(child.every(e => e['gen_ai.agent.scope'] === undefined)).toBe(true);
      expect(child.every(e => e['parent_span_id'] === undefined)).toBe(true);
      expect([...new Set(child.map(e => e['trace_id']))]).not.toEqual([parentCall!['trace_id']]);
      // The resource-fork sibling must not appear as its own session.
      expect(entries.some(e => String(e['gen_ai.session.id']).startsWith('._'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('gives each turn its OWN trace, not the previous turn\'s carried-over context', async () => {
    // A request's message list opens with the previous turn's closing assistant
    // message, which still carries the PREVIOUS trace id. Taking the first valid
    // trace id shifted every turn one step behind: on a real macOS capture the
    // turn with traceparent 45849e8e… was stamped 8c3c3005… and the one with
    // e63ff43e… got 45849e8e…, so parent and subagents landed on traces that did
    // not match.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-turn-trace-'));
    try {
      const sessionId = 'sess-turn-trace';
      const { filePath, stateStore, input } = await makeInput(root, 'slug', `${sessionId}.jsonl`);

      const tpA = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01';
      const tpB = '00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01';
      const metaA = { traceparent: tpA };
      const metaB = { traceparent: tpB };
      const reqA = 'req-A';
      const reqB = 'req-B';

      // Turn A: user → assistant.
      // Turn B: opens with A's closing assistant (carrying trace A), then its
      // own user line (carrying trace B) → must resolve to trace B.
      await writeFile(filePath, toJsonl([
        userLine({ id: 'a-u', timestamp: 1_733_200_000_000, providerData: { conversationRequestId: reqA }, _meta: metaA }),
        assistantLine({
          id: 'a-a', timestamp: 1_733_200_000_100,
          content: [{ type: 'output_text', text: 'done A' }],
          providerData: { conversationRequestId: reqA, stepSeq: 1 }, _meta: metaA,
        }),
        // Carried-over context for turn B — still stamped with trace A.
        assistantLine({
          id: 'b-carry', timestamp: 1_733_200_000_200,
          content: [{ type: 'output_text', text: 'context from A' }],
          providerData: { conversationRequestId: reqB, stepSeq: 1 }, _meta: metaA,
        }),
        userLine({ id: 'b-u', timestamp: 1_733_200_000_300, providerData: { conversationRequestId: reqB }, _meta: metaB }),
        assistantLine({
          id: 'b-a', timestamp: 1_733_200_000_400,
          content: [{ type: 'output_text', text: 'done B' }],
          providerData: { conversationRequestId: reqB, stepSeq: 2 }, _meta: metaB,
        }),
      ]));
      seedRuntime(stateStore, sessionId, 1_733_200_000_000);
      const quietAt = new Date(Date.now() - 300_000);
      await utimes(filePath, quietAt, quietAt);

      const entries = await collect(input);
      const traceOf = (turn: string) => [...new Set(
        entries.filter(e => e['gen_ai.turn.id'] === turn).map(e => e['trace_id']),
      )];

      // Each turn owns exactly one trace, and the two turns never share one —
      // even though turn B's carried-over context is stamped with trace A and
      // the CLI reuses ids across turns. The CLI's own id is kept separately.
      const traceA = traceOf(reqA);
      const traceB = traceOf(reqB);
      expect(traceA).toHaveLength(1);
      expect(traceB).toHaveLength(1);
      expect(traceA[0]).not.toBe(traceB[0]);
      expect(traceA[0]).toMatch(/^[0-9a-f]{32}$/);
      expect(traceB[0]).toMatch(/^[0-9a-f]{32}$/);
      // Neither equals the CLI-provided ids: they are derived from
      // (session, turn) so a turn never inherits its predecessor's trace.
      expect(traceA[0]).not.toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(traceB[0]).not.toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      // The CLI ids survive as forensics on each turn's first llm.request.
      const firstOfB = entries.find(e => e['gen_ai.turn.id'] === reqB && e['event.name'] === 'llm.request');
      expect(firstOfB?.['agent.pilot.upstream.trace.id']).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('gives a tool call and its result the same span id so the parent link can be pinned', async () => {
    // The OTel span-id reservation joins `tool.call` and `tool.result` on
    // `gen_ai.tool.call.id`. When the two disagree it treats the key as
    // ambiguous and pins neither, so the parent `execute_tool Agent` span keeps
    // a random id — and a subagent's `parent_span_id` then points at a span that
    // does not exist. Sharing one span id keeps the reservation working, which
    // is what actually nests the child under the parent TOOL span.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-span-'));
    try {
      const sessionId = 'sess-span';
      const { filePath, stateStore, input } = await makeInput(root, 'slug', `${sessionId}.jsonl`);
      const meta = { traceparent: '00-cccccccccccccccccccccccccccccccc-1111111111111111-01' };
      const reqId = 'req-span';
      await writeFile(filePath, toJsonl([
        userLine({ id: 'u1', timestamp: 1_733_100_000_000, providerData: { conversationRequestId: reqId }, _meta: meta }),
        assistantLine({
          id: 'a1', timestamp: 1_733_100_000_100,
          content: [{ type: 'output_text', text: 'calling' }],
          providerData: { conversationRequestId: reqId, stepSeq: 1 }, _meta: meta,
        }),
        {
          type: 'function_call', callId: 'call-x', id: 'fc-x', name: 'Read',
          arguments: '{}', timestamp: 1_733_100_000_200,
          providerData: { conversationRequestId: reqId, stepSeq: 1 }, _meta: meta,
        },
        {
          type: 'function_call_result', callId: 'call-x', output: 'ok',
          timestamp: 1_733_100_000_900,
          providerData: { conversationRequestId: reqId }, _meta: meta,
        },
        assistantLine({
          id: 'a2', timestamp: 1_733_100_001_000,
          content: [{ type: 'output_text', text: 'done' }],
          providerData: { conversationRequestId: reqId, stepSeq: 2 }, _meta: meta,
        }),
      ]));
      seedRuntime(stateStore, sessionId, 1_733_100_000_000);
      const quietAt = new Date(Date.now() - 300_000);
      await utimes(filePath, quietAt, quietAt);

      const entries = await collect(input);
      const call = entries.find(e => e['event.name'] === 'tool.call' && e['gen_ai.tool.call.id'] === 'call-x');
      const result = entries.find(e => e['event.name'] === 'tool.result' && e['gen_ai.tool.call.id'] === 'call-x');
      expect(call).toBeDefined();
      expect(result).toBeDefined();
      expect(result!['span_id']).toBe(call!['span_id']);
      expect(String(call!['span_id'])).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('seals an incomplete last turn as cancelled once the rollout has gone quiet, pairing it with the request step', async () => {
    // Fast-cancelled run: user line only, the CLI stops writing (quiet file),
    // no Stop hook fires. The cancelled seal must pair with the request-only
    // llm.request step (same step id) or the flusher drops the user prompt.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-cancelled.jsonl');
      await writeFile(filePath, toJsonl([userLine()]));
      // Simulate a run that ended a while ago: quiet file.
      const quietAt = new Date(Date.now() - 30_000);
      await utimes(filePath, quietAt, quietAt);
      seedRuntime(stateStore, 'sess-cancelled', 1_733_000_000_000);

      const entries = await collect(input);
      expect(entries.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      // Shared step id → the flusher pairs request + cancelled response.
      const stepIds = entries.map(entry => entry['gen_ai.step.id']);
      expect(stepIds[0]).toBe(stepIds[1]);
      expect(entries[0]['gen_ai.input.messages_delta']).toHaveLength(1);
      expect(entries[1]['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
      expect(entries[1]['gen_ai.turn.end']).toBe(true);

      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not re-emit requests evicted from the capped checkpoint (4,097-request rollout)', async () => {
    // Same replay ralf0131 reproduced on the history input (PR #734 review,
    // 2026-12-23), in the rollout input's id-set eligibility: the 4,096-id
    // cap evicts the oldest settled id, and the next unchanged poll used to
    // treat that row as new again and re-emit it. The evicted rows must stay
    // covered by recorded ranges.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      const { filePath, stateStore, input } = await makeInput(root, 'slug', 'sess-evict.jsonl');
      // 4,097 complete requests, monotonically increasing timestamps so a
      // rebuilt non-last row can seal against the next request's start.
      const lines: Array<Record<string, unknown>> = [
        { type: 'session-meta', sessionId: 'sess-evict', timestamp: 1_733_000_000_000 },
      ];
      for (let index = 0; index < 4_097; index++) {
        const requestId = `req-${String(index + 1).padStart(5, '0')}`;
        const userAt = 1_733_000_000_000 + index * 1_000;
        lines.push(userLine({
          id: `u-${requestId}`, timestamp: userAt,
          providerData: { agent: 'cli', conversationRequestId: requestId },
          _meta: {
            traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01',
            baggage: `codebuddy.session_id=sess-evict,codebuddy.conversation_request_id=${requestId}`,
          },
        }));
        lines.push(assistantLine({
          id: `a-${requestId}`, timestamp: userAt + 500,
          content: [{ providerData: { annotations: [] }, type: 'output_text', text: `reply ${index}` }],
          providerData: {
            conversationRequestId: requestId,
            messageId: `mid-${requestId}`,
            stepSeq: 1,
            model: 'moma_deepseek-v4.1-flash',
            requestModelId: 'custom-local:moma_deepseek-v4.1-flash',
            requestModelName: 'moma_deepseek-v4.1-flash',
            traceId: '9d1ca988b89868a4dcb007bdee4adf24',
            usage: { requests: 1, inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          },
          _meta: {
            traceparent: '00-9d1ca988b89868a4dcb007bdee4adf24-ae6eddfece965065-01',
            baggage: `codebuddy.session_id=sess-evict,codebuddy.conversation_request_id=${requestId}`,
          },
        }));
      }
      await writeFile(filePath, toJsonl(lines));
      // Quiet file: without the fix the unchanged poll takes the settled
      // emission path and replays the evicted row.
      const quietAt = new Date(Date.now() - 30_000);
      await utimes(filePath, quietAt, quietAt);

      // Baseline consumes the whole pre-existing session; the cap evicts the
      // oldest id, which must be covered by the complement coverage.
      expect(await collect(input)).toEqual([]);
      const extra = stateStore.get('codebuddy-rollout').extra ?? {};
      const processed = (extra['codebuddyRolloutProcessed'] as Record<string, string[]>)['sess-evict'] ?? [];
      expect(processed).toHaveLength(4_096);
      expect(processed).not.toContain('req-00001');
      expect((extra['codebuddyRolloutCoverage'] as Record<string, unknown>)['sess-evict'])
        .toEqual({ horizon: 4_096, gapRanges: [] });

      // Unchanged polls stay quiet even though the cap evicted req-00001.
      expect(await collect(input)).toEqual([]);
      expect(await collect(input)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
