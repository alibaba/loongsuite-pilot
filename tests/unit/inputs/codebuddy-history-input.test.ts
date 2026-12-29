import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { buildCodeBuddyHistoryEvents } from '../../../src/inputs/codebuddy/codebuddy-history-builder.js';
import {
  CodeBuddyHistoryInput,
  __testing,
} from '../../../src/inputs/codebuddy/codebuddy-history-input.js';
import { CodeBuddyIdeInput } from '../../../src/inputs/codebuddy-ide/codebuddy-input.js';
import type {
  CodeBuddyHistoryConversation,
  CodeBuddyHistoryMessage,
} from '../../../src/inputs/codebuddy/codebuddy-history-types.js';

const { settledRequestIds, candidateDataRoots } = __testing;

afterEach(async () => {
  // Vitest cleans tmp dirs lazily; explicit rm keeps CI storage flat.
});

function message(
  id: string,
  role: string,
  inner: Record<string, unknown>,
  extra?: Record<string, unknown>,
  createdAt = '2026-10-30T01:45:25.590Z',
): CodeBuddyHistoryMessage {
  return {
    id,
    role,
    message: JSON.stringify(inner),
    ...(extra !== undefined ? { extra: JSON.stringify(extra) } : {}),
    createdAt,
  };
}

function conversation(overrides: Partial<CodeBuddyHistoryConversation> = {}): CodeBuddyHistoryConversation {
  return {
    conversationId: 'conv-1',
    index: {},
    messages: [],
    ...overrides,
  };
}

describe('codebuddy history builder', () => {
  it('emits request/response/tool events with usage for a two-step turn', async () => {
    const traceId = 'a'.repeat(32);
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1', 'a1', 't1', 'a2'],
          state: 'complete',
          startedAt: 1793324725552,
          usage: {
            inputTokens: 3051,
            outputTokens: 42,
            totalTokens: 3093,
            cacheTokens: 7,
            cachedWriteTokens: 3,
            credit: 12,
          },
        }],
      },
      messages: [
        message('u1', 'user', {
          role: 'user',
          content: [{ type: 'text', text: '<user_info>ignore</user_info><user_query>hi</user_query>' }],
        }, {
          requestId: 'req-1',
          traceId,
          sourceContentBlocks: [{ type: 'text', text: 'hi' }],
        }),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'thinking...' },
            { type: 'tool-call', toolCallId: 'call-1', toolName: 'web_fetch', args: { url: 'https://x' } },
          ],
        }, { requestId: 'req-1', traceId, responseId: 'resp-1' }),
        message('t1', 'tool', {
          role: 'tool',
          content: [{
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'web_fetch',
            result: { status: 'success', success: true },
          }],
        }),
        message('a2', 'assistant', {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
        }, {
          requestId: 'req-1',
          traceId,
          responseId: 'resp-2',
          statsSnapshot: { inputTokens: 3051, outputTokens: 42, credit: 12 },
        }),
      ],
    });

    const entries = await buildCodeBuddyHistoryEvents(conv).entries;
    const names = entries.map(entry => entry['event.name']);

    expect(names).toEqual([
      'llm.request',
      'llm.response',
      'tool.call',
      'tool.result',
      'llm.request',
      'llm.response',
    ]);

    // User prompt uses sourceContentBlocks (wrapper stripped).
    const firstRequest = entries[0];
    const delta = firstRequest['gen_ai.input.messages_delta'] as Array<Record<string, unknown>>;
    expect(delta[0].role).toBe('user');
    expect(JSON.stringify(delta[0].parts)).toContain('"hi"');
    expect(JSON.stringify(delta[0].parts)).not.toContain('user_info');

    // Tool call/result linkage.
    const toolCall = entries.find(entry => entry['event.name'] === 'tool.call');
    const toolResult = entries.find(entry => entry['event.name'] === 'tool.result');
    expect(toolCall?.['gen_ai.tool.name']).toBe('web_fetch');
    expect(toolCall?.['gen_ai.tool.call.id']).toBe('call-1');
    expect(toolResult?.['gen_ai.tool.call.id']).toBe('call-1');
    expect(toolResult?.['tool.result.status']).toBe('success');

    // Usage lands on the sealing response only.
    const lastResponse = entries[entries.length - 1];
    expect(lastResponse['gen_ai.usage.input_tokens']).toBe(3051);
    expect(lastResponse['gen_ai.usage.output_tokens']).toBe(42);
    expect(lastResponse['gen_ai.usage.total_tokens']).toBe(3093);
    expect(lastResponse['gen_ai.usage.cache_read.input_tokens']).toBe(7);
    expect(lastResponse['gen_ai.usage.cache_creation.input_tokens']).toBe(3);
    expect(lastResponse['agent.codebuddy.usage.credit']).toBe(12);
    expect(lastResponse['gen_ai.turn.end']).toBe(true);
    expect(lastResponse['gen_ai.response.finish_reasons']).toEqual(['stop']);
    expect(lastResponse['gen_ai.response.id']).toBe('resp-2');

    // Turn starts once.
    const startCount = entries.filter(entry => entry['gen_ai.turn.start'] === true).length;
    expect(startCount).toBe(1);

    // One trace for the whole request, derived from (session, turn) rather than
    // taken from the CLI's traceparent — turns must never inherit each other's
    // trace, so the exported id is our own and the CLI id is kept as forensics.
    const traceIds = new Set(entries.map(entry => entry['trace_id']));
    expect(traceIds.size).toBe(1);
    const [ownTrace] = [...traceIds];
    expect(ownTrace).toMatch(/^[0-9a-f]{32}$/);
    expect(ownTrace).not.toBe(traceId);
    const firstReqEntry = entries.find(entry => entry['event.name'] === 'llm.request');
    expect(firstReqEntry?.['agent.pilot.upstream.trace.id']).toBe(traceId);
  });

  it('withholds a tool-call-ending turn with no boundary evidence (emits nothing unsealed)', () => {
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1', 'a1'],
          state: 'complete',
          startedAt: 1,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q' }] }, { traceId: 'b'.repeat(32) }),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }),
      ],
    });

    // Emitting an unsealed tool-call-ending turn would strand its records in
    // the flusher's turn buffer forever (no terminal finish reason, no
    // turn.end), so the builder withholds the whole turn instead.
    const result = buildCodeBuddyHistoryEvents(conv);
    expect(result.entries).toEqual([]);
    expect(result.unsealedRequestIds).toEqual(['req-1']);
  });

  it('seals tool-call-ending turns at the hook Stop boundary', () => {
    const stopAtMs = 1_733_000_000_000;
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1', 'a1'],
          state: 'complete',
          startedAt: stopAtMs - 5_000,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q' }] }, { traceId: 'b'.repeat(32) }, new Date(stopAtMs - 5_000).toISOString()),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }, undefined, new Date(stopAtMs - 4_000).toISOString()),
      ],
    });

    const entries = buildCodeBuddyHistoryEvents(conv, { sealEvidence: [stopAtMs] }).entries;
    const seal = entries.find(entry => entry['event.name'] === 'other');
    expect(seal).toBeDefined();
    expect(seal?.['gen_ai.turn.end']).toBe(true);
    expect(seal?.['gen_ai.turn.id']).toBe('req-1');
    expect(seal?.['time_unix_nano']).toBe(String(BigInt(stopAtMs) * 1_000_000n));
    // No fabricated cancelled response for a completed run.
    expect(entries.filter(entry => entry['event.name'] === 'llm.response').length).toBe(1);
  });

  it('seals a cancelled run with a minimal cancelled response, preserving the user prompt', () => {
    const stopAtMs = 1_733_000_000_000;
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1'],
          // No state: the run was cancelled before any response landed.
          startedAt: stopAtMs - 2_000,
        }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'urgent question' }] },
          { traceId: 'b'.repeat(32) }, new Date(stopAtMs - 2_000).toISOString()),
      ],
    });

    const entries = buildCodeBuddyHistoryEvents(conv, {
      includeRequestIds: new Set(['req-1']),
      sealEvidence: [stopAtMs],
    }).entries;
    const names = entries.map(entry => entry['event.name']);
    expect(names).toEqual(['llm.request', 'llm.response']);

    // The user prompt survives the cancellation via the request delta.
    const request = entries[0];
    const delta = request['gen_ai.input.messages_delta'] as Array<Record<string, unknown>>;
    expect(JSON.stringify(delta[0].parts)).toContain('urgent question');
    expect(request['gen_ai.turn.start']).toBe(true);

    const cancelled = entries[1] as Record<string, unknown>;
    expect(cancelled['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
    expect(cancelled['gen_ai.turn.end']).toBe(true);
    expect(cancelled['time_unix_nano']).toBe(String(BigInt(stopAtMs) * 1_000_000n));
    // No fabricated output content.
    expect(cancelled['gen_ai.output.messages']).toBeUndefined();
  });

  it('does not seal turns newer than the Stop boundary (still in flight)', () => {
    const stopAtMs = 1_733_000_000_000;
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1', 'a1'],
          state: 'complete',
          startedAt: stopAtMs - 1_000,
          // createdAt well after the Stop → clock-skew / in-flight guard.
        }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q' }] }, { traceId: 'b'.repeat(32) }, new Date(stopAtMs - 500).toISOString()),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }, undefined, new Date(stopAtMs + 60_000).toISOString()),
      ],
    });

    const result = buildCodeBuddyHistoryEvents(conv, { sealEvidence: [stopAtMs] });
    // The in-flight turn is withheld entirely — emitting it would strand the
    // records in the flusher's turn buffer forever.
    expect(result.entries.some(entry => entry['gen_ai.turn.end'] === true)).toBe(false);
    expect(result.entries).toEqual([]);
    expect(result.unsealedRequestIds).toEqual(['req-1']);
  });

  it('seals an aborted turn at the next UserPromptSubmit boundary (no Stop emitted)', () => {
    // CodeBuddy does not emit Stop when the user aborts a running turn; the
    // next prompt submit is the only client-observed end signal.
    const promptAtMs = 1_733_000_000_000;
    const conv = conversation({
      index: {
        requests: [{
          id: 'req-1',
          messages: ['u1', 'a1'],
          // CodeBuddy marks aborted runs complete in the store — the abort is
          // only visible through the missing Stop and the dangling tool call.
          state: 'complete',
          startedAt: promptAtMs - 10_000,
        }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q' }] }, { traceId: 'b'.repeat(32) }, new Date(promptAtMs - 10_000).toISOString()),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }, undefined, new Date(promptAtMs - 5_000).toISOString()),
      ],
    });

    const entries = buildCodeBuddyHistoryEvents(conv, { sealEvidence: [promptAtMs] }).entries;
    const seal = entries.find(entry => entry['event.name'] === 'other');
    expect(seal).toBeDefined();
    expect(seal?.['gen_ai.turn.end']).toBe(true);
    expect(seal?.['time_unix_nano']).toBe(String(BigInt(promptAtMs) * 1_000_000n));
  });

  it('seals an open turn at the next request start without any hook evidence', () => {
    const laterStartMs = 1_733_000_000_000;
    const conv = conversation({
      index: {
        requests: [
          {
            id: 'req-1',
            messages: ['u1', 'a1'],
            state: 'complete',
            startedAt: laterStartMs - 10_000,
          },
          {
            id: 'req-2',
            messages: ['u2', 'a2'],
            state: 'complete',
            startedAt: laterStartMs,
          },
        ],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q1' }] }, { traceId: 'b'.repeat(32) }, new Date(laterStartMs - 10_000).toISOString()),
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }, undefined, new Date(laterStartMs - 5_000).toISOString()),
        message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'q2' }] }, { traceId: 'c'.repeat(32) }, new Date(laterStartMs).toISOString()),
        message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, undefined, new Date(laterStartMs + 1_000).toISOString()),
      ],
    });

    // A later cycle rebuilds both requests together (req-1 was withheld last
    // cycle, so it was never marked processed): req-1's open turn is sealed
    // by req-2's start even with no hook evidence at all, and req-2 — a
    // plain-text ending — seals natively.
    const entries = buildCodeBuddyHistoryEvents(conv, {
      includeRequestIds: new Set(['req-1', 'req-2']),
      sealEvidence: [],
    }).entries;
    const seal = entries.find(entry => entry['event.name'] === 'other');
    expect(seal).toBeDefined();
    expect(seal?.['gen_ai.turn.id']).toBe('req-1');
    expect(seal?.['gen_ai.turn.end']).toBe(true);
    expect(entries.some(entry => entry['gen_ai.step.id'] === 'req-1:s1' && entry['event.name'] === 'llm.request')).toBe(true);
    expect(entries.some(entry => entry['gen_ai.step.id'] === 'req-2:s1' && entry['event.name'] === 'llm.request')).toBe(true);
  });

  it('skips helper messages and empty requests', () => {
    const conv = conversation({
      index: {
        requests: [
          { id: 'req-1', messages: ['h1'], state: 'complete', startedAt: 1 },
          { id: 'req-2', messages: [], state: 'complete', startedAt: 2 },
        ],
      },
      messages: [
        message('h1', 'user', { role: 'user', content: [] }, { isHelperMessage: true }),
      ],
    });
    expect(buildCodeBuddyHistoryEvents(conv).entries).toEqual([]);
  });

  it('falls back to inner text when sourceContentBlocks are absent', () => {
    const conv = conversation({
      index: {
        requests: [{ id: 'req-1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1 }],
      },
      messages: [
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'plain' }] }),
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
      ],
    });
    const entries = buildCodeBuddyHistoryEvents(conv).entries;
    const delta = entries[0]['gen_ai.input.messages_delta'] as Array<Record<string, unknown>>;
    expect(JSON.stringify(delta[0].parts)).toContain('plain');
  });
});

describe('settledRequestIds', () => {
  it('treats complete requests as settled and pending last request as unsettled', () => {
    const ids = settledRequestIds([
      { id: 'a', state: 'complete' },
      { id: 'b', state: 'pending' },
      { id: 'c' },
    ]);
    expect(ids).toEqual(['a']);
  });

  it('treats an unknown-state last request as unsettled but earlier ones as settled', () => {
    const ids = settledRequestIds([
      { id: 'a' },
      { id: 'b' },
    ]);
    expect(ids).toEqual(['a']);
  });
});

describe('candidateDataRoots', () => {
  it('uses LOCALAPPDATA on win32', () => {
    const roots = candidateDataRoots({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, 'C:\\Users\\x', 'win32');
    expect(roots).toContain('C:\\Users\\x\\AppData\\Local\\CodeBuddyExtension\\Data');
  });

  it('falls back to home-derived paths when env is missing', () => {
    const roots = candidateDataRoots({}, 'C:\\Users\\x', 'win32');
    expect(roots).toContain(path.win32.join('C:\\Users\\x', 'AppData', 'Local', 'CodeBuddyExtension', 'Data'));
  });

  it('probes APPDATA (Roaming) on win32 per the official FAQ', () => {
    const roots = candidateDataRoots({
      LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
      APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    }, 'C:\\Users\\x', 'win32');
    expect(roots).toContain('C:\\Users\\x\\AppData\\Roaming\\CodeBuddyExtension\\Data');
    expect(roots[0]).toBe('C:\\Users\\x\\AppData\\Local\\CodeBuddyExtension\\Data');
  });

  it('prefers Application Support on darwin (Electron userData, official FAQ)', () => {
    const roots = candidateDataRoots({}, '/Users/x', 'darwin');
    expect(roots[0]).toBe(path.posix.join('/Users/x', 'Library', 'Application Support', 'CodeBuddyExtension', 'Data'));
    expect(roots).toContain(path.posix.join('/Users/x', 'Library', 'Caches', 'CodeBuddyExtension', 'Data'));
  });

  it('prefers ~/.config on linux (Electron userData) with cache candidates', () => {
    const roots = candidateDataRoots({}, '/home/x', 'linux');
    expect(roots[0]).toBe(path.posix.join('/home/x', '.config', 'CodeBuddyExtension', 'Data'));
    expect(roots).toContain(path.posix.join('/home/x', '.cache', 'CodeBuddyExtension', 'Data'));
    expect(roots).toContain(path.posix.join('/home/x', '.local', 'share', 'CodeBuddyExtension', 'Data'));
  });
});

describe('CodeBuddyHistoryInput', () => {
  it('collects new requests incrementally', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(
        root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', 'conv-1',
      );
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const writeHistory = async (withSecond: boolean) => {
        const requests: Array<Record<string, unknown>> = [{
          id: 'req-1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1,
          usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
        }];
        if (withSecond) {
          requests.push({
            id: 'req-2', messages: ['u2', 'a2'], state: 'complete', startedAt: 2,
            usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
          });
        }
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'one' }] }, { traceId: 'c'.repeat(32) }),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r1' }] }),
        ));
        if (withSecond) {
          await writeFile(path.join(convDir, 'messages', 'u2.json'), JSON.stringify(
            message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'two' }] }, { traceId: 'c'.repeat(32) }),
          ));
          await writeFile(path.join(convDir, 'messages', 'a2.json'), JSON.stringify(
            message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r2' }] }),
          ));
        }
      };

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });

      // First cycle: baseline, everything marked processed, no replay.
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      // Append a second request, bump mtime, then collect again.
      await writeHistorySecondRound(convDir);
      const second = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const names = second.map(entry => entry['event.name']);
      expect(names).toContain('llm.request');
      expect(names).toContain('llm.response');
      const last = second[second.length - 1];
      expect(last['gen_ai.usage.input_tokens']).toBe(20);

      // Third cycle: no duplicate emission.
      const third = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(third).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not re-emit requests evicted from the capped checkpoint (4,097-request conversation)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(
        root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', 'conv-1',
      );
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      // One request beyond the 4,096-id retention cap: the cap evicts the
      // oldest id, which used to make every unchanged poll re-emit it and
      // evict the next one in a cascade.
      const requests = Array.from({ length: 4_097 }, (_, i) => ({
        id: `req-${String(i + 1).padStart(5, '0')}`,
        messages: ['u1', 'a1'],
        state: 'complete',
        startedAt: i + 1,
        usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
      }));
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'one' }] }, { traceId: 'c'.repeat(32) }),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r1' }] }),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();

      // Baseline consumes the whole pre-existing conversation.
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);
      // The baseline must have actually populated the checkpoint: a skipped or
      // empty baseline would make the "no replay" assertion below pass
      // vacuously without ever reading the 4,097 requests.
      const baselineExtra = stateStore.get('codebuddy-history').extra ?? {};
      expect(baselineExtra['codebuddyHistoryInitialized']).toBe(true);
      expect((baselineExtra['codebuddyHistoryWatermark'] as Record<string, number>)['conv-1']).toBe(4_097);
      expect(baselineExtra['codebuddyHistoryProcessed'] as Record<string, string[]>).toBeDefined();

      // Two unchanged polls: nothing may be re-emitted after baseline even
      // though the cap has already evicted the first id from the set.
      const first = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(first).toEqual([]);
      const second = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(second).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps evicted rows processed while a pending first row holds the watermark (no replay; pending still collected when it settles)', async () => {
    // ralf0131 (#734 review, 2026-12-23): one pending request followed by
    // 4,097 complete requests, the first complete one carrying a readable
    // timestamped user/assistant pair. The pending first row holds the
    // watermark at zero while the 4,096-id retention cap evicts the first
    // complete id; the next unchanged poll used to treat that row as new
    // again and re-emit it. The evicted rows must stay covered without
    // marking the pending gap itself processed, so it can still be collected
    // when it settles.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-gap');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const requests: Array<Record<string, unknown>> = [
        { id: 'req-00001', messages: ['p1', 'p2'], state: 'pending', startedAt: 1_733_000_000_000 },
        ...Array.from({ length: 4_097 }, (_, i) => ({
          id: `req-${String(i + 2).padStart(5, '0')}`,
          messages: ['u1', 'a1'],
          state: 'complete',
          startedAt: 1_733_000_002_000 + i * 1_000,
          usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
        })),
      ];
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      // The first complete request's readable, timestamped pair (its replay
      // used to surface as three entries per unchanged poll).
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'first answer' }] },
          { traceId: 'c'.repeat(32), requestId: 'req-00002' }, new Date(1_733_000_002_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
          { requestId: 'req-00002' }, new Date(1_733_000_004_000).toISOString()),
      ));
      // The pending first row's pair: it must be collectable once it settles.
      await writeFile(path.join(convDir, 'messages', 'p1.json'), JSON.stringify(
        message('p1', 'user', { role: 'user', content: [{ type: 'text', text: 'pending prompt' }] },
          { traceId: 'd'.repeat(32), requestId: 'req-00001' }, new Date(1_733_000_000_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'p2.json'), JSON.stringify(
        message('p2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'pending reply' }] },
          { requestId: 'req-00001' }, new Date(1_733_000_001_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();

      // Baseline consumes the pre-existing history without emitting.
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);
      // The checkpoint must show the exact review scenario: the pending first
      // row keeps the watermark at zero while the cap evicted the first
      // complete id, and the complement coverage covers every processed row
      // (horizon 4,097) except the pending gap itself.
      const baselineExtra = stateStore.get('codebuddy-history').extra ?? {};
      expect((baselineExtra['codebuddyHistoryWatermark'] as Record<string, number>)['conv-gap']).toBe(0);
      const baselineProcessed = (baselineExtra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-gap'] ?? [];
      expect(baselineProcessed).toHaveLength(4_096);
      expect(baselineProcessed).not.toContain('req-00002');
      expect(baselineExtra['codebuddyHistoryCoverage'])
        .toEqual({ 'conv-gap': { horizon: 4_097, gapRanges: [[0, 0]] } });

      // Unchanged polls stay quiet: the evicted first complete row must not
      // become eligible again.
      const first = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(first).toEqual([]);
      const second = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(second).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();

      // A restart (fresh StateStore load) stays quiet as well.
      await stateStore.save();
      const reloadedStore = new StateStore(path.join(root, 'state.json'));
      await reloadedStore.load();
      const restarted = new CodeBuddyHistoryInput({
        stateStore: reloadedStore, dataRoots: [root], ideHistoryOwnedElsewhere: false,
      });
      await (restarted as unknown as { onStart(): Promise<void> }).onStart();
      expect(await (restarted as unknown as { collect(): Promise<unknown[]> }).collect()).toEqual([]);

      // The pending first row settles: it must still be collected exactly
      // once, and further polls stay quiet.
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: requests.map(request => (
          request.id === 'req-00001' ? { ...request, state: 'complete' } : request),
        ),
      }));
      const settledPoll = await (restarted as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const settledNames = settledPoll.map(entry => entry['event.name']);
      expect(settledNames).toContain('llm.request');
      expect(settledNames).toContain('llm.response');
      expect(settledPoll.some(entry => String(entry['gen_ai.request.id'] ?? '').includes('req-00001')
        || JSON.stringify(entry).includes('req-00001'))).toBe(true);
      expect(await (restarted as unknown as { collect(): Promise<unknown[]> }).collect()).toEqual([]);
      await (restarted as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps pending rows unprocessed when the range cap merges evicted rows (reload; settled gaps emit once)', async () => {
    // ralf0131 (#734 review, 2026-12-25): 257 pending/completed pairs
    // followed by 4,096 completed requests (4,610 rows). The baseline evicts
    // 257 completed ids; the previous capped nearest-neighbour range merge
    // folded [1,1] and [3,3] into [1,3], silently marking pending row 2 as
    // processed. After saving and reloading the checkpoint, completing rows
    // 2 and 4 must emit both rows exactly once while every previously
    // processed row stays quiet.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-cap');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const base = 1_733_000_000_000;
      // Rows 0..513: alternating pending/completed pairs (pending at even
      // indexes, completed at odd ones), rows 514..4609: completed.
      const PENDING_ROWS = 257;
      const pairCount = 257;
      const totalRows = pairCount * 2 + 4_096;
      const requests: Array<Record<string, unknown>> = [];
      for (let index = 0; index < totalRows; index++) {
        const isPendingPairRow = index < pairCount * 2 && index % 2 === 0;
        requests.push({
          id: isPendingPairRow ? `pend-${String(index).padStart(5, '0')}` : `comp-${String(index).padStart(5, '0')}`,
          messages: isPendingPairRow
            ? [`pu${index}`, `pa${index}`]
            : ['u1', 'a1'],
          state: isPendingPairRow ? 'pending' : 'complete',
          startedAt: base + index * 1_000,
          usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
        });
      }
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'pair answer' }] },
          { traceId: 'c'.repeat(32), requestId: 'comp-00001' }, new Date(base).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'pair reply' }] },
          { requestId: 'comp-00001' }, new Date(base + 500).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const asCollect = (input: unknown) =>
        input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      // Baseline consumes the pre-existing history without emitting; the cap
      // evicts the 257 oldest completed ids (odd rows 1..513).
      expect(await asCollect(input).collect()).toEqual([]);
      const baselineExtra = stateStore.get('codebuddy-history').extra ?? {};
      const baselineProcessed = (baselineExtra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-cap'] ?? [];
      expect(baselineProcessed).toHaveLength(4_096);
      expect(baselineProcessed).not.toContain('comp-00001');
      // The complement coverage stays exact: every pending row is a gap,
      // never covered — with the old capped range merge, [1,1]+[3,3] became
      // [1,3] and swallowed pending row 2 here.
      const baselineCoverage = (baselineExtra['codebuddyHistoryCoverage'] as {
        horizon: number; gapRanges: Array<[number, number]>;
      })['conv-cap'];
      expect(baselineCoverage.horizon).toBe(totalRows - 1);
      // Each of the 257 pending rows is its own single-row gap range.
      expect(baselineCoverage.gapRanges).toHaveLength(PENDING_ROWS);
      expect(baselineCoverage.gapRanges[0]).toEqual([0, 0]);
      expect(baselineCoverage.gapRanges[1]).toEqual([2, 2]);
      expect(baselineCoverage.gapRanges[PENDING_ROWS - 1])
        .toEqual([(PENDING_ROWS - 1) * 2, (PENDING_ROWS - 1) * 2]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();

      // Save and reload the checkpoint exactly like the review repro.
      await stateStore.save();
      const reloadedStore = new StateStore(path.join(root, 'state.json'));
      await reloadedStore.load();
      const restarted = new CodeBuddyHistoryInput({
        stateStore: reloadedStore, dataRoots: [root], ideHistoryOwnedElsewhere: false,
      });
      await (restarted as unknown as { onStart(): Promise<void> }).onStart();
      expect(await asCollect(restarted).collect()).toEqual([]);

      // Complete pending rows 2 and 4 with readable, timestamped messages.
      const settleRows = [2, 4];
      for (const index of settleRows) {
        await writeFile(path.join(convDir, 'messages', `pu${index}.json`), JSON.stringify(
          message(`pu${index}`, 'user', { role: 'user', content: [{ type: 'text', text: `gap prompt ${index}` }] },
            { traceId: 'e'.repeat(32), requestId: `pend-${String(index).padStart(5, '0')}` },
            new Date(base + index * 1_000).toISOString()),
        ));
        await writeFile(path.join(convDir, 'messages', `pa${index}.json`), JSON.stringify(
          message(`pa${index}`, 'assistant', { role: 'assistant', content: [{ type: 'text', text: `gap reply ${index}` }] },
            { requestId: `pend-${String(index).padStart(5, '0')}` },
            new Date(base + index * 1_000 + 500).toISOString()),
        ));
      }
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: requests.map(request => (
          settleRows.includes(Number(String(request.id).split('-')[1]))
            ? { ...request, state: 'complete' }
            : request
        )),
      }));

      // Both newly settled rows emit exactly once; no previously processed
      // row (e.g. the evicted comp-00001) resurfaces.
      const settledPoll = await asCollect(restarted).collect();
      const requestEntries = settledPoll.filter(entry => entry['event.name'] === 'llm.request');
      expect(requestEntries).toHaveLength(2);
      expect(settledPoll.some(entry => entry['event.name'] === 'llm.response')).toBe(true);
      const emittedIds = requestEntries.map(entry => JSON.stringify(entry));
      expect(emittedIds.some(text => text.includes('pend-00002'))).toBe(true);
      expect(emittedIds.some(text => text.includes('pend-00004'))).toBe(true);
      expect(settledPoll.every(entry => !JSON.stringify(entry).includes('comp-00001'))).toBe(true);

      // Further polls stay quiet.
      expect(await asCollect(restarted).collect()).toEqual([]);
      await (restarted as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps coverage exact when a long pending prefix precedes the completed suffix (reload; unchanged polls quiet; pending settles once)', async () => {
    // ralf0131 (#734 review, 2026-12-28): 4,097 pending requests followed by
    // 4,097 completed ones, the first two completed rows carrying readable,
    // timestamped user/assistant pairs. The per-row complement overflowed its
    // 4,096-gap cap and the horizon cut dropped coverage for the completed
    // suffix: the first unchanged poll after a checkpoint reload re-emitted
    // the first completed row, and re-adding its id to the capped set evicted
    // the second completed row, which re-emitted on the next poll. As gap
    // ranges the whole pending prefix collapses into one `[0, 4096]` entry,
    // so the completed suffix stays covered exactly.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-suffix');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const base = 1_733_000_000_000;
      const pendingCount = 4_097;
      const completedCount = 4_097;
      const totalRows = pendingCount + completedCount;
      const firstCompleted = `comp-${String(pendingCount).padStart(5, '0')}`;
      const secondCompleted = `comp-${String(pendingCount + 1).padStart(5, '0')}`;
      const requests: Array<Record<string, unknown>> = [
        ...Array.from({ length: pendingCount }, (_, i) => ({
          id: `pend-${String(i).padStart(5, '0')}`,
          messages: ['pp1', 'pa1'],
          state: 'pending',
          startedAt: base + i * 1_000,
        })),
        ...Array.from({ length: completedCount }, (_, i) => ({
          id: `comp-${String(pendingCount + i).padStart(5, '0')}`,
          messages: i === 1 ? ['u2', 'a2'] : ['u1', 'a1'],
          state: 'complete',
          startedAt: base + (pendingCount + i) * 1_000,
          usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
        })),
      ];
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      // The first two completed requests' readable, timestamped pairs (their
      // replay used to surface as three entries per poll).
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'first answer' }] },
          { traceId: 'c'.repeat(32), requestId: firstCompleted },
          new Date(base + pendingCount * 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
          { requestId: firstCompleted },
          new Date(base + pendingCount * 1_000 + 2_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'u2.json'), JSON.stringify(
        message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'second answer' }] },
          { traceId: 'd'.repeat(32), requestId: secondCompleted },
          new Date(base + (pendingCount + 1) * 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a2.json'), JSON.stringify(
        message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] },
          { requestId: secondCompleted },
          new Date(base + (pendingCount + 1) * 1_000 + 2_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const asCollect = (input: unknown) =>
        input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      // Baseline consumes the pre-existing history without emitting; the cap
      // evicts the first completed id.
      expect(await asCollect(input).collect()).toEqual([]);
      const baselineExtra = stateStore.get('codebuddy-history').extra ?? {};
      expect((baselineExtra['codebuddyHistoryWatermark'] as Record<string, number>)['conv-suffix']).toBe(0);
      const baselineProcessed = (baselineExtra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-suffix'] ?? [];
      expect(baselineProcessed).toHaveLength(4_096);
      expect(baselineProcessed).not.toContain(firstCompleted);
      // The pending prefix is one gap range; the completed suffix is covered
      // exactly (the first completed id included, even though the id set
      // evicted it).
      expect(baselineExtra['codebuddyHistoryCoverage'])
        .toEqual({ 'conv-suffix': { horizon: totalRows - 1, gapRanges: [[0, pendingCount - 1]] } });
      await (input as unknown as { onStop(): Promise<void> }).onStop();

      // Save and reload the checkpoint exactly like the review repro, then
      // poll the unchanged index twice: both must stay quiet.
      await stateStore.save();
      const reloadedStore = new StateStore(path.join(root, 'state.json'));
      await reloadedStore.load();
      const restarted = new CodeBuddyHistoryInput({
        stateStore: reloadedStore, dataRoots: [root], ideHistoryOwnedElsewhere: false,
      });
      await (restarted as unknown as { onStart(): Promise<void> }).onStart();
      expect(await asCollect(restarted).collect()).toEqual([]);
      expect(await asCollect(restarted).collect()).toEqual([]);

      // A pending request inside the prefix settles: it must still be
      // collected exactly once, with no completed row resurfacing. (The row
      // directly before the completed suffix is used because the builder
      // withholds a settled row whose next request is still pending — same
      // deferred-sealing semantics as everywhere else; its next row here is
      // completed, so the turn seals and emits.)
      const settleId = `pend-${String(pendingCount - 1).padStart(5, '0')}`;
      await writeFile(path.join(convDir, 'messages', 'pm1.json'), JSON.stringify(
        message('pm1', 'user', { role: 'user', content: [{ type: 'text', text: 'settled prompt' }] },
          { traceId: 'e'.repeat(32), requestId: settleId },
          new Date(base + (pendingCount - 1) * 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'pm2.json'), JSON.stringify(
        message('pm2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'settled reply' }] },
          { requestId: settleId },
          new Date(base + (pendingCount - 1) * 1_000 + 500).toISOString()),
      ));
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: requests.map(request => (
          request.id === settleId
            ? { ...request, state: 'complete', messages: ['pm1', 'pm2'] }
            : request
        )),
      }));
      const settledPoll = await asCollect(restarted).collect();
      const requestEntries = settledPoll.filter(entry => entry['event.name'] === 'llm.request');
      expect(requestEntries).toHaveLength(1);
      expect(settledPoll.some(entry => entry['event.name'] === 'llm.response')).toBe(true);
      expect(settledPoll.some(entry => JSON.stringify(entry).includes(settleId))).toBe(true);
      expect(settledPoll.every(entry => !JSON.stringify(entry).includes(firstCompleted)
        && !JSON.stringify(entry).includes(secondCompleted))).toBe(true);
      // The settled row left the gap range, which split around it.
      const settledExtra = reloadedStore.get('codebuddy-history').extra ?? {};
      expect(settledExtra['codebuddyHistoryCoverage'])
        .toEqual({
          'conv-suffix': {
            horizon: totalRows - 1,
            gapRanges: [[0, pendingCount - 2]],
          },
        });

      // Further polls stay quiet.
      expect(await asCollect(restarted).collect()).toEqual([]);
      await (restarted as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps coverage exact for sparse alternating patterns (reload; unchanged polls quiet; pending settles once)', async () => {
    // ralf0131 (#734 review, 2026-12-28, 5th round): 4,097 alternating
    // pending/completed pairs followed by 4,096 completed rows. Each pending
    // row is its own unsettled cluster, so the complement holds 4,097 gap
    // ranges — one past the previous per-conversation cap. The cut dropped
    // coverage for completed rows, so the first unchanged poll after a
    // checkpoint reload re-emitted a historical request, and re-adding its id
    // to the capped set evicted the next one, which re-emitted on the next
    // poll. The complement is stored uncapped now, so every processed row
    // stays covered exactly no matter how scattered the unsettled clusters
    // are.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-sparse');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const base = 1_733_000_000_000;
      const pendingCount = 4_097;
      const tailCount = 4_096;
      const totalRows = 2 * pendingCount + tailCount;
      const firstCompleted = 'comp-00000';
      const secondCompleted = 'comp-00001';
      const requests: Array<Record<string, unknown>> = Array.from(
        { length: pendingCount },
        (_, i) => ([
          {
            id: `pend-${String(i).padStart(5, '0')}`,
            messages: ['pp1', 'pa1'],
            state: 'pending',
            startedAt: base + 2 * i * 1_000,
          },
          {
            id: `comp-${String(i).padStart(5, '0')}`,
            messages: i === 1 ? ['u2', 'a2'] : ['u1', 'a1'],
            state: 'complete',
            startedAt: base + (2 * i + 1) * 1_000,
            usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
          },
        ]),
      ).flat();
      requests.push(...Array.from({ length: tailCount }, (_, i) => ({
        id: `tail-${String(i).padStart(5, '0')}`,
        messages: ['u1', 'a1'],
        state: 'complete',
        startedAt: base + (2 * pendingCount + i) * 1_000,
        usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8 },
      })));
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      // Readable, timestamped pairs on the first two completed rows (their
      // replay used to surface as three entries per poll).
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'first answer' }] },
          { traceId: 'c'.repeat(32), requestId: firstCompleted },
          new Date(base + 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
          { requestId: firstCompleted },
          new Date(base + 3_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'u2.json'), JSON.stringify(
        message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'second answer' }] },
          { traceId: 'd'.repeat(32), requestId: secondCompleted },
          new Date(base + 3_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a2.json'), JSON.stringify(
        message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] },
          { requestId: secondCompleted },
          new Date(base + 5_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const asCollect = (input: unknown) =>
        input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      // Baseline consumes the pre-existing history without emitting. The 4,096
      // id cap evicts every comp-* id (4,097 of them) plus nothing else fits.
      expect(await asCollect(input).collect()).toEqual([]);
      const baselineExtra = stateStore.get('codebuddy-history').extra ?? {};
      const baselineProcessed = (baselineExtra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-sparse'] ?? [];
      expect(baselineProcessed).toHaveLength(4_096);
      expect(baselineProcessed).not.toContain(firstCompleted);
      // The complement stays exact anyway: one gap range per pending row, the
      // completed interleaving and the whole tail covered through the horizon.
      const baselineCoverage = (baselineExtra['codebuddyHistoryCoverage'] as {
        horizon: number; gapRanges: Array<[number, number]>;
      })['conv-sparse'];
      expect(baselineCoverage.horizon).toBe(totalRows - 1);
      expect(baselineCoverage.gapRanges).toHaveLength(pendingCount);
      expect(baselineCoverage.gapRanges[0]).toEqual([0, 0]);
      expect(baselineCoverage.gapRanges[pendingCount - 1])
        .toEqual([2 * (pendingCount - 1), 2 * (pendingCount - 1)]);
      expect(baselineCoverage.gapRanges.every(([start], i) => start === 2 * i)).toBe(true);
      await (input as unknown as { onStop(): Promise<void> }).onStop();

      // Save and reload the checkpoint like the review repro, then poll the
      // unchanged index twice: both must stay quiet.
      await stateStore.save();
      const reloadedStore = new StateStore(path.join(root, 'state.json'));
      await reloadedStore.load();
      const restarted = new CodeBuddyHistoryInput({
        stateStore: reloadedStore, dataRoots: [root], ideHistoryOwnedElsewhere: false,
      });
      await (restarted as unknown as { onStart(): Promise<void> }).onStart();
      expect(await asCollect(restarted).collect()).toEqual([]);
      expect(await asCollect(restarted).collect()).toEqual([]);

      // The last pending row sits right before its completed neighbour, so
      // settling it seals the turn and emits exactly once — with no
      // historical completed row resurfacing.
      const settleId = `pend-${String(pendingCount - 1).padStart(5, '0')}`;
      await writeFile(path.join(convDir, 'messages', 'pm1.json'), JSON.stringify(
        message('pm1', 'user', { role: 'user', content: [{ type: 'text', text: 'settled prompt' }] },
          { traceId: 'e'.repeat(32), requestId: settleId },
          new Date(base + 2 * (pendingCount - 1) * 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'pm2.json'), JSON.stringify(
        message('pm2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'settled reply' }] },
          { requestId: settleId },
          new Date(base + 2 * (pendingCount - 1) * 1_000 + 500).toISOString()),
      ));
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: requests.map(request => (
          request.id === settleId
            ? { ...request, state: 'complete', messages: ['pm1', 'pm2'] }
            : request
        )),
      }));
      const settledPoll = await asCollect(restarted).collect();
      expect(settledPoll.filter(entry => entry['event.name'] === 'llm.request')).toHaveLength(1);
      expect(settledPoll.some(entry => entry['event.name'] === 'llm.response')).toBe(true);
      expect(settledPoll.some(entry => JSON.stringify(entry).includes(settleId))).toBe(true);
      expect(settledPoll.every(entry => !JSON.stringify(entry).includes(firstCompleted)
        && !JSON.stringify(entry).includes(secondCompleted))).toBe(true);
      // The settled row left the gap list; the remaining pending rows keep
      // their own ranges and the horizon still reaches the tail.
      const settledExtra = reloadedStore.get('codebuddy-history').extra ?? {};
      const settledCoverage = (settledExtra['codebuddyHistoryCoverage'] as {
        horizon: number; gapRanges: Array<[number, number]>;
      })['conv-sparse'];
      expect(settledCoverage.horizon).toBe(totalRows - 1);
      expect(settledCoverage.gapRanges).toHaveLength(pendingCount - 1);
      expect(settledCoverage.gapRanges).not.toContainEqual([2 * (pendingCount - 1), 2 * (pendingCount - 1)]);

      // Further polls stay quiet.
      expect(await asCollect(restarted).collect()).toEqual([]);
      await (restarted as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never enters a replay loop when id eviction outruns the cap without a reload', async () => {
    // sipercai (#734 review, 2026-12-28): 8,193 alternating pairs (16,386
    // rows) with no checkpoint reload — the old build-time cap cut coverage
    // for processed rows, so every unchanged poll re-emitted one historical
    // request forever (a self-sustaining loop; 12,300 pairs made thousands of
    // rows oscillate each round). Coverage is uncapped now, so polls over an
    // unchanged index stay quiet no matter how many ids the retained set
    // evicted.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-loop');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const base = 1_733_000_000_000;
      const pairs = 8_193;
      const requests: Array<Record<string, unknown>> = Array.from(
        { length: pairs },
        (_, i) => ([
          {
            id: `pend-${String(i).padStart(5, '0')}`,
            messages: ['pp1', 'pa1'],
            state: 'pending',
            startedAt: base + 2 * i * 1_000,
          },
          {
            id: `comp-${String(i).padStart(5, '0')}`,
            messages: ['u1', 'a1'],
            state: 'complete',
            startedAt: base + (2 * i + 1) * 1_000,
            usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
          },
        ]),
      ).flat();
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'loop answer' }] },
          { traceId: 'f'.repeat(32), requestId: 'comp-00000' },
          new Date(base + 1_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'loop reply' }] },
          { requestId: 'comp-00000' },
          new Date(base + 3_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const asCollect = (input: unknown) =>
        input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      expect(await asCollect(input).collect()).toEqual([]);
      const extra = stateStore.get('codebuddy-history').extra ?? {};
      const baselineProcessed = (extra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-loop'] ?? [];
      // 8,193 completed ids through a 4,096 cap: every comp-* id evicted.
      expect(baselineProcessed).toHaveLength(4_096);
      expect(baselineProcessed).not.toContain('comp-00000');
      // The complement covers the evicted rows exactly — no trim, no loop.
      const coverage = (extra['codebuddyHistoryCoverage'] as {
        horizon: number; gapRanges: Array<[number, number]>;
      })['conv-loop'];
      expect(coverage.horizon).toBe(2 * pairs - 1);
      expect(coverage.gapRanges).toHaveLength(pairs);
      expect(coverage.gapRanges[0]).toEqual([0, 0]);
      expect(coverage.gapRanges[pairs - 1]).toEqual([2 * (pairs - 1), 2 * (pairs - 1)]);
      // Three unchanged polls in a row: zero events each time.
      expect(await asCollect(input).collect()).toEqual([]);
      expect(await asCollect(input).collect()).toEqual([]);
      expect(await asCollect(input).collect()).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('defers a request whose referenced messages have not landed yet and emits on late arrival (including across restart)', async () => {
    // ralf0131 (#734 review, 2026-12-17): the index can become visible before
    // its messages/*.json files. A request that was skipped as "empty" used to
    // be marked processed and push the watermark past it, so the files that
    // arrived one poll later were never exported. The request must be deferred
    // (right at the watermark) until its referenced messages are readable.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-late');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const writeIndex = (requests: Array<Record<string, unknown>>) =>
        writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests }));
      const writeMessages = async () => {
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'late prompt' }] },
            { traceId: 'c'.repeat(32), requestId: 'r1' }, new Date(1_733_000_000_000).toISOString()),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'late answer' }] },
            { requestId: 'r1' }, new Date(1_733_000_002_000).toISOString()),
        ));
      };
      const asCollect = (input: unknown) => input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      // Baseline: an empty conversation, nothing on disk yet.
      await writeIndex([]);
      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({
        stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false,
      });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      expect(await asCollect(input).collect()).toEqual([]);

      // Poll 1: the request r1 becomes visible, but its message files have not
      // landed yet. Nothing is emitted, and r1 must NOT be recorded as done
      // nor may the watermark advance past it.
      await writeIndex([{ id: 'r1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1_733_000_000_000 }]);
      expect(await asCollect(input).collect()).toEqual([]);
      {
        const extra = stateStore.get('codebuddy-history').extra ?? {};
        const watermark = (extra['codebuddyHistoryWatermark'] as Record<string, number>)['conv-late'] ?? 0;
        expect(watermark).toBe(0);
        const processed = (extra['codebuddyHistoryProcessed'] as Record<string, string[]>)['conv-late'] ?? [];
        expect(processed).not.toContain('r1');
      }

      // Poll 2: the message files arrive. The deferred request is now emitted
      // once — the earlier deferred poll did not consume it.
      await writeMessages();
      const late = await asCollect(input).collect();
      expect(late.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      const lateDelta = late[0]['gen_ai.input.messages_delta'] as Array<Record<string, unknown>>;
      expect(JSON.stringify(lateDelta[0].parts)).toContain('late prompt');
      expect(late[1]['gen_ai.turn.end']).toBe(true);

      // A further poll emits nothing: the deferred request is now consumed.
      expect(await asCollect(input).collect()).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();

      // Restart variant: repeat the deferral, persist the checkpoint, reload
      // it in a fresh StateStore, then land the message files. The reloaded
      // input must still emit r1.
      const restartDir = path.join(root, 'restart');
      const restartConv = path.join(restartDir, 'root', 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-restart');
      await mkdir(path.join(restartConv, 'messages'), { recursive: true });
      await writeFile(path.join(restartConv, 'index.json'), JSON.stringify({ requests: [] }));
      const restartStore = new StateStore(path.join(root, 'restart-state.json'));
      const first = new CodeBuddyHistoryInput({
        stateStore: restartStore, dataRoots: [path.join(restartDir, 'root')], ideHistoryOwnedElsewhere: false,
      });
      await (first as unknown as { onStart(): Promise<void> }).onStart();
      expect(await asCollect(first).collect()).toEqual([]);

      await writeFile(path.join(restartConv, 'index.json'), JSON.stringify({
        requests: [{ id: 'r1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1.733e12 }],
      }));
      expect(await asCollect(first).collect()).toEqual([]);
      await restartStore.save();
      await (first as unknown as { onStop(): Promise<void> }).onStop();

      await writeFile(path.join(restartConv, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'after restart' }] },
          { traceId: 'c'.repeat(32), requestId: 'r1' }, new Date(1_733_000_000_000).toISOString()),
      ));
      await writeFile(path.join(restartConv, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'late' }] },
          { requestId: 'r1' }, new Date(1_733_000_002_000).toISOString()),
      ));
      const reloadedStore = new StateStore(path.join(root, 'restart-state.json'));
      await reloadedStore.load();
      const restarted = new CodeBuddyHistoryInput({
        stateStore: reloadedStore, dataRoots: [path.join(restartDir, 'root')], ideHistoryOwnedElsewhere: false,
      });
      await (restarted as unknown as { onStart(): Promise<void> }).onStart();
      const afterRestart = await asCollect(restarted).collect();
      expect(afterRestart.map(entry => entry['event.name'])).toEqual(['llm.request', 'llm.response']);
      await (restarted as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('collects conversations from every client product (IDE, VSCode and JetBrains plugins)', async () => {    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      // Regression: discovery used to hardcode the `CodeBuddyIDE` product
      // directory, silently dropping plugin conversations persisted under
      // `VSCode` / `JetBrains` (identical layout, verified against real stores).
      const products = ['CodeBuddyIDE', 'VSCode', 'JetBrains'];
      for (const [i, product] of products.entries()) {
        const convDir = path.join(
          root, 'default', product, 'tok', 'history', 'ws', `conv-${product}`,
        );
        await mkdir(path.join(convDir, 'messages'), { recursive: true });
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
          requests: [{
            id: `req-${product}`, messages: ['u1', 'a1'], state: 'complete', startedAt: 1,
            usage: { inputTokens: 10 + i, outputTokens: 2, totalTokens: 12 + i },
          }],
        }));
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: product }] },
            { traceId: 'c'.repeat(32) }),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r1' }] }),
        ));
      }

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      // Baseline cycle marks everything processed; emit by clearing the
      // processed map is overkill — instead bump one conversation with a new
      // request and assert each product surfaces exactly its own conversation.
      await (input as unknown as { collect(): Promise<unknown[]> }).collect();

      // Simulate a follow-up turn in the JetBrains plugin conversation.
      const jbDir = path.join(
        root, 'default', 'JetBrains', 'tok', 'history', 'ws', 'conv-JetBrains',
      );
      await writeFile(path.join(jbDir, 'index.json'), JSON.stringify({
        requests: [
          { id: 'req-JetBrains', messages: ['u1', 'a1'], state: 'complete', startedAt: 1 },
          {
            id: 'req-JetBrains-2', messages: ['u2', 'a2'], state: 'complete', startedAt: 2,
            usage: { inputTokens: 30, outputTokens: 5, totalTokens: 35 },
          },
        ],
      }));
      await writeFile(path.join(jbDir, 'messages', 'u2.json'), JSON.stringify(
        message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'two' }] },
          { traceId: 'c'.repeat(32) }),
      ));
      await writeFile(path.join(jbDir, 'messages', 'a2.json'), JSON.stringify(
        message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r2' }] }),
      ));

      const events = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const sessions = new Set(
        events.map(entry => entry['gen_ai.session.id']).filter(Boolean),
      );
      expect(sessions).toContain('conv-JetBrains');
      expect(events.some(entry => entry['gen_ai.usage.input_tokens'] === 30)).toBe(true);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('seals a cancelled newest request via the hook Stop boundary from the hook input state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(
        root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', 'conv-cancel',
      );
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      const stopAtMs = 1_733_000_000_000;
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: [{
          id: 'req-x', messages: ['u1'], startedAt: stopAtMs - 2_000,
          // No state: cancelled before the store recorded anything.
        }],
      }));
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'quick' }] },
          { traceId: 'd'.repeat(32) }, new Date(stopAtMs - 1_500).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();

      // Baseline cycle: settled list is empty, nothing emitted yet.
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      // The hook input (same StateStore, id 'codebuddy') published a Stop.
      stateStore.update('codebuddy', {
        extra: { boundaries: { 'conv-cancel': { stops: [stopAtMs] } } },
      });
      const sealed = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const names = sealed.map(entry => entry['event.name']);
      expect(names).toEqual(['llm.request', 'llm.response']);
      const cancelled = sealed[1];
      expect(cancelled['gen_ai.response.finish_reasons']).toEqual(['cancelled']);
      expect(cancelled['gen_ai.turn.end']).toBe(true);

      // Sealing is final: no re-emission on the next cycle.
      const third = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(third).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('withholds an unsealed newest turn until boundary evidence arrives (input-level)', async () => {
    // User aborts a running tool-call turn: the store marks the request
    // complete, but CodeBuddy never emits Stop. The turn's records must not
    // be emitted until evidence arrives — otherwise they strand in the
    // flusher's turn buffer and the backend sees nothing (the reported gap).
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(
        root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', 'conv-abort',
      );
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      // Baseline runs while the aborted turn is not yet on disk.
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests: [] }));
      const promptAtMs = 1_733_000_000_000;
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'build it' }] },
          { traceId: 'e'.repeat(32) }, new Date(promptAtMs - 10_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'T', args: {} }],
        }, undefined, new Date(promptAtMs - 5_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();

      // Baseline: everything on disk is marked processed without replay.
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      // The aborted turn is written after the baseline (mtime bump): rebuilt
      // with NO evidence — withheld, not emitted, not marked processed.
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: [{
          id: 'req-a', messages: ['u1', 'a1'],
          // Aborted runs are still recorded as complete in the store.
          state: 'complete', startedAt: promptAtMs - 10_000,
        }],
      }));
      const withheld = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(withheld).toEqual([]);

      // The user submits the next prompt: UserPromptSubmit boundary evidence.
      stateStore.update('codebuddy', {
        extra: { boundaries: { 'conv-abort': { stops: [], prompts: [promptAtMs] } } },
      });
      const sealed = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const names = sealed.map(entry => entry['event.name']);
      expect(names).toContain('llm.request');
      expect(names).toContain('tool.call');
      const seal = sealed.find(entry => entry['event.name'] === 'other');
      expect(seal?.['gen_ai.turn.end']).toBe(true);
      expect(seal?.['time_unix_nano']).toBe(String(BigInt(promptAtMs) * 1_000_000n));

      // Sealing is final: no re-emission on the next cycle.
      const third = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(third).toEqual([]);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('yields the CodeBuddyIDE product subtree to the desktop reader on macOS', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      for (const product of ['CodeBuddyIDE', 'VSCode']) {
        const convDir = path.join(root, 'default', product, 'tok', 'history', 'ws', `conv-${product}`);
        await mkdir(path.join(convDir, 'messages'), { recursive: true });
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
          requests: [{
            id: `req-${product}`, messages: ['u1', 'a1'], state: 'complete', startedAt: 1,
            usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          }],
        }));
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: product }] },
            { traceId: 'c'.repeat(32) }),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r1' }] }),
        ));
      }

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({
        stateStore,
        dataRoots: [root],
        ideHistoryOwnedElsewhere: true,
      });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      // The VSCode plugin conversation is still this input's source; the IDE
      // conversation belongs to the desktop reader and never surfaces here.
      const vsDir = path.join(root, 'default', 'VSCode', 'tok', 'history', 'ws', 'conv-VSCode');
      await writeFile(path.join(vsDir, 'index.json'), JSON.stringify({
        requests: [
          { id: 'req-VSCode', messages: ['u1', 'a1'], state: 'complete', startedAt: 1 },
          {
            id: 'req-VSCode-2', messages: ['u2', 'a2'], state: 'complete', startedAt: 2,
            usage: { inputTokens: 30, outputTokens: 5, totalTokens: 35 },
          },
        ],
      }));
      await writeFile(path.join(vsDir, 'messages', 'u2.json'), JSON.stringify(
        message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'two' }] },
          { traceId: 'c'.repeat(32) }),
      ));
      await writeFile(path.join(vsDir, 'messages', 'a2.json'), JSON.stringify(
        message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r2' }] }),
      ));

      const events = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const sessions = new Set(events.map(entry => entry['gen_ai.session.id']).filter(Boolean));
      expect(sessions).toContain('conv-VSCode');
      expect(sessions.has('conv-CodeBuddyIDE')).toBe(false);
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the CodeBuddyIDE product subtree where no desktop reader exists (Windows/Linux)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    try {
      const convDir = path.join(root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', 'conv-ide');
      await mkdir(path.join(convDir, 'messages'), { recursive: true });
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests: [] }));
      await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
        message('u1', 'user', { role: 'user', content: [{ type: 'text', text: 'q' }] },
          { traceId: 'c'.repeat(32) }, new Date(1_733_000_000_000 - 5_000).toISOString()),
      ));
      await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
        message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r' }] },
          undefined, new Date(1_733_000_000_000 - 4_000).toISOString()),
      ));

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({
        stateStore,
        dataRoots: [root],
        ideHistoryOwnedElsewhere: false,
      });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      // The desktop reader is inactive on this platform, so the history input
      // keeps owning the IDE subtree and exports its completed turns.
      await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
        requests: [{
          id: 'req-ide', messages: ['u1', 'a1'], state: 'complete', startedAt: 1_733_000_000_000 - 6_000,
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        }],
      }));
      const events = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const sessions = new Set(events.map(entry => entry['gen_ai.session.id']).filter(Boolean));
      expect(sessions).toContain('conv-ide');
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('yields sessions that already have a native rollout file to the rollout input', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    const rolloutRoot = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      // conv-1 also exists as a native ACP rollout (the IDE runtime writes
      // both); conv-2 exists only in the extension's history store.
      for (const conversationId of ['conv-1', 'conv-2']) {
        const convDir = path.join(root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', conversationId);
        await mkdir(path.join(convDir, 'messages'), { recursive: true });
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({ requests: [] }));
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: conversationId }] },
            { traceId: 'c'.repeat(32) }, new Date(1_733_000_000_000 - 5_000).toISOString()),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r' }] },
            undefined, new Date(1_733_000_000_000 - 4_000).toISOString()),
        ));
      }
      await mkdir(path.join(rolloutRoot, 'slug-a'), { recursive: true });
      await writeFile(path.join(rolloutRoot, 'slug-a', 'conv-1.jsonl'), JSON.stringify({
        type: 'message', role: 'user', id: 'u1', timestamp: 1_733_000_000_000 - 5_000,
        sessionId: 'conv-1',
        content: [{ type: 'input_text', text: 'conv-1' }],
        providerData: { conversationRequestId: 'req-1' },
      }) + '\n');

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({ stateStore, dataRoots: [root], rolloutRoot, ideHistoryOwnedElsewhere: false });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      for (const conversationId of ['conv-1', 'conv-2']) {
        const convDir = path.join(root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', conversationId);
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
          requests: [{
            id: 'req-1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1_733_000_000_000 - 6_000,
            usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          }],
        }));
      }

      const events = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const sessions = new Set(events.map(entry => entry['gen_ai.session.id']).filter(Boolean));
      // conv-1 is owned by the rollout input (complete usage); conv-2 has no
      // rollout and stays here despite the defective 0-output usage record.
      expect(sessions).toEqual(new Set(['conv-2']));
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(rolloutRoot, { recursive: true, force: true });
    }
  });

  it('probes ownership for conversations beyond the rollout enumeration cutoff', async () => {
    // Field review (ralf0131, PR #734): the enumeration of rollout file names
    // into a set stopped at 16,384 ids; a conversation whose rollout file
    // sorted beyond the cutoff fell outside the set and was treated as
    // unowned, so it was exported by both readers. The probe fallback must
    // catch it — a tiny injected limit reproduces the cutoff without writing
    // 16k files.
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-hist-'));
    const rolloutRoot = await mkdtemp(path.join(tmpdir(), 'codebuddy-roll-'));
    try {
      // conv-overlap exists in the history store AND as a rollout file in
      // slug-b, which the truncated enumeration never reaches; conv-mine
      // exists only in the history store.
      for (const conversationId of ['conv-overlap', 'conv-mine']) {
        const convDir = path.join(root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', conversationId);
        await mkdir(path.join(convDir, 'messages'), { recursive: true });
        await writeFile(path.join(convDir, 'messages', 'u1.json'), JSON.stringify(
          message('u1', 'user', { role: 'user', content: [{ type: 'text', text: conversationId }] },
            { traceId: 'c'.repeat(32) }, new Date(1_733_000_000_000 - 5_000).toISOString()),
        ));
        await writeFile(path.join(convDir, 'messages', 'a1.json'), JSON.stringify(
          message('a1', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r' }] },
              undefined, new Date(1_733_000_000_000 - 4_000).toISOString()),
        ));
      }
      await mkdir(path.join(rolloutRoot, 'slug-a'), { recursive: true });
      await mkdir(path.join(rolloutRoot, 'slug-b'), { recursive: true });
      // Three rollout files push the enumeration past the injected limit of 2
      // while it is still inside slug-a, so slug-b is never enumerated.
      for (const name of ['filler-1', 'filler-2', 'filler-3']) {
        await writeFile(path.join(rolloutRoot, 'slug-a', `${name}.jsonl`), '{}\n');
      }
      await writeFile(path.join(rolloutRoot, 'slug-b', 'conv-overlap.jsonl'), '{}\n');

      const stateStore = new StateStore(path.join(root, 'state.json'));
      const input = new CodeBuddyHistoryInput({
        stateStore, dataRoots: [root], rolloutRoot, rolloutOwnershipScanLimit: 2,
        // This fixture owns the CodeBuddyIDE subtree on every host: the default
        // (true on macOS) would skip it and make the ownership assertions pass
        // without reading any conversation.
        ideHistoryOwnedElsewhere: false,
      });
      await (input as unknown as { onStart(): Promise<void> }).onStart();
      const baseline = await (input as unknown as { collect(): Promise<unknown[]> }).collect();
      expect(baseline).toEqual([]);

      for (const conversationId of ['conv-overlap', 'conv-mine']) {
        const convDir = path.join(root, 'default', 'CodeBuddyIDE', 'tok', 'history', 'ws', conversationId);
        await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
          requests: [{
            id: 'req-1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1_733_000_000_000 - 6_000,
            usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          }],
        }));
      }

      const events = await (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();
      const sessions = new Set(events.map(entry => entry['gen_ai.session.id']).filter(Boolean));
      // conv-overlap's rollout file lives beyond the cutoff: the probe finds
      // it and the history reader yields, leaving conv-mine as the only export.
      expect(sessions).toEqual(new Set(['conv-mine']));
      await (input as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(rolloutRoot, { recursive: true, force: true });
    }
  });
});

async function writeHistorySecondRound(convDir: string): Promise<void> {
  await writeFile(path.join(convDir, 'index.json'), JSON.stringify({
    requests: [
      { id: 'req-1', messages: ['u1', 'a1'], state: 'complete', startedAt: 1 },
      {
        id: 'req-2', messages: ['u2', 'a2'], state: 'complete', startedAt: 2,
        usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
      },
    ],
  }));
  await writeFile(path.join(convDir, 'messages', 'u2.json'), JSON.stringify(
    message('u2', 'user', { role: 'user', content: [{ type: 'text', text: 'two' }] }, { traceId: 'c'.repeat(32) }),
  ));
  await writeFile(path.join(convDir, 'messages', 'a2.json'), JSON.stringify(
    message('a2', 'assistant', { role: 'assistant', content: [{ type: 'text', text: 'r2' }] }),
  ));
}

describe('CodeBuddy history ownership (one completed turn, one export)', () => {
  it('exports a completed IDE turn exactly once with both readers enabled', async () => {
    // ralf0131 (#734 review, 2026-12-02): with the desktop reader (PR #752)
    // and this input both enabled on macOS, one completed IDE turn must be
    // exported once. The desktop reader owns the `CodeBuddyIDE` product
    // subtree there; this input skips it entirely.
    const BASE = Date.now() - 120_000;
    const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-own-'));
    try {
      const data = path.join(root, 'CodeBuddyExtension', 'Data');
      const sessionDir = path.join(data, 'acct1', 'CodeBuddyIDE', 'acct1', 'history', '1'.repeat(32), 'sess-1');
      await mkdir(path.join(sessionDir, 'messages'), { recursive: true });
      const startedAt = BASE + 60_000;
      await writeFile(path.join(sessionDir, 'index.json'), JSON.stringify({
        requests: [{ id: 'turn-1', type: 'craft', state: 'complete', startedAt, messages: ['u1', 'a1'] }],
      }));
      await writeFile(path.join(sessionDir, 'messages', 'u1.json'), JSON.stringify({
        id: 'u1', role: 'user', createdAt: new Date(startedAt).toISOString(),
        message: JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'hi' }] }),
        extra: JSON.stringify({ requestId: 'turn-1', sourceContentBlocks: [{ type: 'text', text: 'hi' }] }),
      }));
      await writeFile(path.join(sessionDir, 'messages', 'a1.json'), JSON.stringify({
        id: 'a1', role: 'assistant', createdAt: new Date(startedAt + 2_000).toISOString(),
        message: JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'done' }] }),
        extra: JSON.stringify({ requestId: 'turn-1', lastStepInputTokens: 12, lastStepOutputTokens: 3 }),
      }));
      const emptyDir = path.join(root, 'empty');
      await mkdir(emptyDir, { recursive: true });

      vi.useFakeTimers({ now: BASE });
      const asCollect = (input: unknown) => input as unknown as { collect(): Promise<Array<Record<string, unknown>>> };

      const history = new CodeBuddyHistoryInput({
        stateStore: new StateStore(path.join(root, 'history-state.json')),
        dataRoots: [data],
        ideHistoryOwnedElsewhere: true, // macOS: the desktop reader owns this subtree
      });
      await (history as unknown as { onStart(): Promise<void> }).onStart();
      const historyBaseline = await asCollect(history).collect();
      expect(historyBaseline).toEqual([]);

      const ide = new CodeBuddyIdeInput({
        stateStore: new StateStore(path.join(root, 'ide-state.json')),
        paths: { data, logs: emptyDir, workspaces: emptyDir },
        allowUnattributedHistory: () => true,
      });
      const first = await asCollect(ide).collect();
      expect(first).toEqual([]); // initializes the checkpoint

      vi.setSystemTime(BASE + 123_000);
      const historyEvents = await asCollect(history).collect();
      expect(historyEvents).toEqual([]); // the IDE subtree never surfaces here

      const pending = await asCollect(ide).collect();
      expect(pending).toEqual([]); // the desktop reader waits out the diagnostics grace

      vi.setSystemTime(BASE + 160_000);
      const exported = await asCollect(ide).collect();
      const sessions = new Set(exported.map(entry => entry['gen_ai.session.id']).filter(Boolean));
      expect(sessions).toEqual(new Set(['sess-1'])); // single export, by the desktop reader

      const historyAgain = await asCollect(history).collect();
      expect(historyAgain).toEqual([]);
      await (history as unknown as { onStop(): Promise<void> }).onStop();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
});
