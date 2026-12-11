import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { StateStore } from '../../src/checkpoints/state-store.js';
import { InputManager } from '../../src/core/input-manager.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { codexCuaToolResult, readCodexCuaCompletion } from '../../src/inputs/codex-transcript/codex-cua-tool.js';
import { CodexTranscriptInput } from '../../src/inputs/codex-transcript/codex-transcript-input.js';
import type { MultimodalProcessor } from '../../src/multimodal/processor.js';
import type { AgentActivityEntry } from '../../src/types/index.js';
import { fakeBlobToUri } from '../unit/multimodal/fake-uri.js';

const fixtureName = 'rollout-2026-12-02T02-00-00-00000000-0000-4000-8000-000000000042.jsonl';
const fixture = new URL('../fixtures/codex-cua/' + fixtureName, import.meta.url);
const commands = ['navigate_tab_url:success', 'tab_ax_action:success', 'tab_ax_get_state:success'];
const privateFieldMarkers = /synthetic-mcp-private|synthetic\.private|synthetic-private-|synthetic-unknown-action/;
const screenshotMarker = { type: 'computer_screenshot' };
const textResult = { type: 'text', content: 'synthetic_tool_content' };
const codexHeader = { type: 'text', content: 'Wall time: 1.1800 seconds\nOutput:' };
const browserArguments = { code: 'synthetic_tool_content', title: 'Synthetic navigation' };

function contentAttribute(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

describe('Codex CUA trace projection', () => {
  it.each([
    { captureMessageContent: true, multimodal: true, followup: 'observed' },
    { captureMessageContent: false, multimodal: true, followup: 'observed' },
    { captureMessageContent: true, multimodal: false, followup: 'observed' },
    { captureMessageContent: true, multimodal: true, followup: 'status-only' },
    { captureMessageContent: true, multimodal: true, followup: 'text-only' },
  ])('keeps one TOOL per call (content=$captureMessageContent multimodal=$multimodal followup=$followup)', async ({
    captureMessageContent, multimodal, followup,
  }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-codex-cua-'));
    const input = new CodexTranscriptInput({
      stateStore: new StateStore(path.join(dir, 'input-state.json')),
      sessionDir: dir,
      wakeupDir: path.join(dir, 'wakeups'),
      spanContextDir: path.join(dir, 'context'),
      ...(multimodal ? { multimodal: {
        enabled: true, uploadMode: 'input',
        processor: { blobToUri: fakeBlobToUri } as MultimodalProcessor,
      } } : {}),
    });
    const records: AgentActivityEntry[] = [];
    input.on('entries', batch => records.push(...batch));
    const processFile = (file: string) =>
      (input as unknown as { processFile(path: string): Promise<void> }).processFile(file);
    const manager = new InputManager();
    manager.setAgentsConfig({ codex: { captureMessageContent } });
    const spans: ReadableSpan[] = [];
    const flusher = new OtlpTraceFlusher({
      enabled: true,
      protocol: 'http/protobuf',
      serviceName: 'codex-cua-test',
      captureMessageContent,
      endpoints: [{ endpoint: 'http://unused.invalid:4318', headers: {} }],
    }, undefined, () => ({
      export(batch, cb) { spans.push(...batch); cb({ code: 0 }); }, shutdown: async () => {},
    }));

    try {
      const rollout = await fs.readFile(fixture, 'utf8');
      const lines = rollout.trimEnd().split('\n');
      // Separate the native desktop completion and the model-facing result into
      // distinct collections. Uncommitted tool metadata must survive the scan.
      const split = lines.findIndex(line => line.includes('"type":"function_call_output"'));
      expect(split).toBeGreaterThan(0);
      const next = lines.findIndex(line => line.includes('"role":"assistant"'));
      expect(next).toBeGreaterThan(split);
      function imageUri(callId: string): string {
        const line = lines.find(s => s.includes('"type":"function_call_output"') && s.includes('"call_id":"' + callId + '"'))!;
        const image = JSON.parse(line).payload.output.find((part: { type: string }) => part.type === 'input_image');
        return fakeBlobToUri({ content: image.image_url.split(',')[1], mime_type: 'image/png' })!.uri;
      }
      const browserUri = imageUri('cua-browser');
      const ordinaryUri = imageUri('ordinary-js');
      const file = path.join(dir, fixtureName);
      await fs.writeFile(file, lines.slice(0, split).join('\n') + '\n');
      await processFile(file);
      expect(records.some(r => r['event.name'] === 'tool.result')).toBe(false);
      await fs.appendFile(file, lines.slice(split, next).join('\n') + '\n');
      await processFile(file);
      // Final tool output is committed in a poll with no following LLM yet.
      // A later poll must use the persisted model input, not the TOOL marker.
      expect(records.filter(r => r['event.name'] === 'tool.result')).toHaveLength(4);
      expect(records.filter(r => r['event.name'] === 'llm.request')).toHaveLength(1);
      const ending = followup === 'observed' ? lines.slice(next) : [JSON.stringify({
        timestamp: '2026-12-02T02:00:01.740Z', type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'cua-test-turn',
          ...(followup === 'text-only' ? { last_agent_message: 'Synthetic final text fallback.' } : {}) },
      })];
      await fs.appendFile(file, ending.join('\n') + '\n');
      await processFile(file);

      const toolResults = records.filter(r => r['event.name'] === 'tool.result');
      const result = (id: string) => toolResults.find(r => r['gen_ai.tool.call.id'] === id)!;
      expect(records.filter(r => r['event.name'] === 'tool.call')).toHaveLength(4);
      expect(toolResults).toHaveLength(4);
      const browser = result('cua-browser');
      const browserFields = {
        'agent.codex.tool.namespace': 'mcp__cua_repl',
        'mcp.method.name': 'tools/call',
        'agent.codex.mcp.server': 'cua_repl',
        'agent.pilot.ui.family': 'cua',
        'agent.pilot.ui.surface': 'browser',
        'agent.pilot.ui.backend': 'iab',
        'agent.pilot.ui.browser.commands': commands,
        'agent.codex.mcp.duration_ms': 1180,
        'agent.codex.repl.duration_ms': 1134,
        'tool.result.status': 'success',
      };
      expect(browser).toMatchObject({ ...browserFields, 'gen_ai.tool.call.duration': 1250 });
      expect(browser['gen_ai.tool.name']).toBe('js');
      const browserResult = { content: multimodal ? [textResult, screenshotMarker] : [textResult] };
      expect(browser['gen_ai.tool.call.result']).toEqual(browserResult);
      expect(browser['gen_ai.input.multimodal_metadata']).toBeUndefined();
      expect(browser['gen_ai.input.multimodal_metadata_delta']).toBeUndefined();
      expect(result('cua-desktop-failed')).toMatchObject({
        'tool.result.status': 'failure',
        'agent.pilot.ui.surface': 'desktop',
        'agent.codex.mcp.duration_ms': 950,
        'error.type': 'tool_error',
      });
      expect(result('cua-legacy')).toMatchObject({
        'tool.result.status': 'unknown', 'agent.pilot.ui.family': 'cua',
      });
      expect(result('cua-legacy')['mcp.method.name']).toBeUndefined();
      expect(result('ordinary-js')['tool.result.status']).toBe('success');
      expect(result('ordinary-js')['agent.pilot.ui.family']).toBeUndefined();
      expect(JSON.stringify(records)).not.toMatch(privateFieldMarkers);

      await flusher.sendBatch(manager.prepareRestoredEntries(records));
      await flusher.flush();
      const toolSpans = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'TOOL');
      const toolSpan = (id: string) => toolSpans.find(s => s.attributes['gen_ai.tool.call.id'] === id)!;
      const llmSpans = spans.filter(s => s.attributes['gen_ai.span.kind'] === 'LLM');
      expect(toolSpans).toHaveLength(4);
      expect(llmSpans).toHaveLength(followup === 'status-only' ? 1 : 2);
      expect(toolSpan('cua-browser').name).toBe('execute_tool computer_use');
      expect(toolSpan('cua-browser').attributes).toMatchObject({
        ...browserFields, 'gen_ai.tool.name': 'computer_use', 'agent.codex.tool.name': 'js',
      });
      expect(toolSpan('cua-browser').spanContext().spanId).toBe(browser.span_id);
      const parent = spans.find(s => s.spanContext().spanId === browser.parent_span_id);
      expect(toolSpan('cua-browser').parentSpanId).toBe(parent?.spanContext().spanId);
      expect(parent?.attributes['gen_ai.span.kind']).toBe('STEP');
      expect(toolSpan('cua-browser').duration).toEqual([1, 250_000_000]);
      expect(toolSpan('cua-desktop-failed').status.code).toBe(SpanStatusCode.ERROR);
      expect(toolSpan('cua-desktop-failed').name).toBe('execute_tool computer_use');
      expect(toolSpan('cua-desktop-failed').attributes['error.type']).toBe('tool_error');
      expect(toolSpan('cua-legacy').name).toBe('execute_tool computer_use');
      expect(toolSpan('cua-legacy').attributes['agent.codex.tool.name']).toBe('mcp__cua_repl__js');
      expect(toolSpan('cua-legacy').status.code).toBe(SpanStatusCode.UNSET);
      expect(toolSpan('cua-legacy').attributes['tool.result.status']).toBe('unknown');
      expect(toolSpan('ordinary-js').name).toBe('execute_tool js');
      expect(toolSpan('ordinary-js').attributes['agent.pilot.ui.family']).toBeUndefined();
      expect(toolSpan('ordinary-js').attributes['mcp.method.name']).toBeUndefined();
      for (const span of spans.filter(s => !toolSpans.includes(s))) {
        expect(span.attributes['agent.pilot.ui.family']).toBeUndefined();
        expect(span.attributes['mcp.method.name']).toBeUndefined();
      }
      const attributes = JSON.stringify(spans.map(s => s.attributes));
      expect(attributes).not.toMatch(privateFieldMarkers);
      expect(attributes).not.toContain('data:image/');
      expect(JSON.stringify(toolSpan('cua-browser').attributes)).not.toContain(browserUri);
      if (!captureMessageContent) {
        for (const tool of toolSpans) {
          expect(tool.attributes['gen_ai.tool.call.arguments']).toBeUndefined();
          expect(tool.attributes['gen_ai.tool.call.result']).toBeUndefined();
        }
        expect(attributes).not.toContain('synthetic_tool_content');
        expect(attributes).not.toContain(browserUri);
        expect(attributes).not.toContain(ordinaryUri);
        expect(attributes).not.toContain('computer_screenshot');
        return;
      }
      const orderedLlm = [...llmSpans].sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1]);
      expect(contentAttribute(orderedLlm[0]!.attributes['gen_ai.output.messages'])).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', parts: expect.arrayContaining([
          expect.objectContaining({ type: 'tool_call', id: 'cua-browser', name: 'js',
            arguments: browserArguments }),
        ]) }),
      ]));
      expect(JSON.stringify(orderedLlm[0]!.attributes)).not.toContain(browserUri);
      expect(contentAttribute(toolSpan('cua-browser').attributes['gen_ai.tool.call.arguments'])).toEqual(browserArguments);
      expect(contentAttribute(toolSpan('cua-browser').attributes['gen_ai.tool.call.result'])).toEqual(browserResult);
      expect(contentAttribute(toolSpan('cua-desktop-failed').attributes['gen_ai.tool.call.result']))
        .toEqual({ content: [textResult] });
      expect(contentAttribute(toolSpan('cua-legacy').attributes['gen_ai.tool.call.result']))
        .toEqual({ content: [textResult] });
      if (multimodal) {
        expect(JSON.stringify(toolSpan('ordinary-js').attributes)).toContain(ordinaryUri);
      }
      if (multimodal && followup === 'observed') {
        const nextInput = orderedLlm[1]!.attributes;
        expect(contentAttribute(nextInput['gen_ai.input.messages'])).toEqual(expect.arrayContaining([
          expect.objectContaining({ role: 'tool', parts: expect.arrayContaining([
            expect.objectContaining({ type: 'tool_call_response', id: 'cua-browser',
              response: [codexHeader, textResult, { type: 'uri', uri: browserUri, modality: 'image', mime_type: 'image/png' }] }),
          ]) }),
        ]));
        expect(contentAttribute(nextInput['gen_ai.input.multimodal_metadata_delta']))
          .toContainEqual({ uri: browserUri, modality: 'image', mime_type: 'image/png' });
      } else {
        expect(attributes).not.toContain(browserUri);
        if (followup === 'text-only') {
          const fallback = orderedLlm[1]!.attributes;
          expect(JSON.stringify(fallback)).toContain('Synthetic final text fallback.');
          expect(fallback['agent.codex.llm.input_unobserved']).toBe(true);
          expect(fallback['gen_ai.input.messages']).toBeUndefined();
        }
      }
    } finally {
      await flusher.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps real tool content and omits only the first confirmed Codex display header', () => {
    expect(codexCuaToolResult([codexHeader, codexHeader, textResult], true))
      .toEqual({ content: [codexHeader, textResult] });
    expect(codexCuaToolResult([codexHeader, textResult], false))
      .toEqual({ content: [codexHeader, textResult] });
    expect(codexCuaToolResult([codexHeader], true)).toEqual({ content: [] });
    const lookalike = { type: 'text', content: codexHeader.content + ' error details' };
    expect(codexCuaToolResult([lookalike], true)).toEqual({ content: [lookalike] });
    expect(codexCuaToolResult('tool response', true))
      .toEqual({ content: [{ type: 'text', content: 'tool response' }] });
    expect(codexCuaToolResult({ text: 'structured result' }, true)).toEqual({ text: 'structured result' });
  });

  it('bounds reported commands and ignores unknown versions, backends, and malformed durations', () => {
    const item = {
      type: 'McpToolCall', server: 'cua_repl', tool: 'js', id: 'call', status: 'completed',
      duration: { secs: 0, nanos: 1_000_000_000 },
      result: {
        _meta: {
          'codex/toolSurface': { kind: 'browserUse', backend: 'unexpected' },
          'openai/browser_authority': {
            version: 1, records: Array.from({ length: 20 }, () => ({
              command_name: 'tab_ax_get_state', outcome: 'other',
            })),
          },
        },
      },
    };
    const completion = readCodexCuaCompletion(item)?.completion;
    expect(completion).toMatchObject({
      surface: 'browser', browserCommandsTruncated: true,
      browserCommands: Array.from({ length: 16 }, () => 'tab_ax_get_state'),
    });
    expect(completion?.durationMs).toBeUndefined();
    expect(completion?.backend).toBeUndefined();
    item.result._meta['openai/browser_authority'].version = 2;
    expect(readCodexCuaCompletion(item)?.completion.browserCommands).toBeUndefined();
    for (const invalid of [undefined, null, '25', -1, 0.5, Infinity]) {
      expect(readCodexCuaCompletion({
        ...item, result: { _meta: { 'codex/nodeReplExecutionDurationMs': invalid } },
      })?.completion.replDurationMs).toBeUndefined();
    }
    expect(readCodexCuaCompletion({
      ...item, result: { _meta: { 'codex/nodeReplExecutionDurationMs': 0 } },
    })?.completion.replDurationMs).toBe(0);
    expect(readCodexCuaCompletion({
      ...item, status: 'failed', result: undefined, error: { message: 'private' },
    })?.completion).toMatchObject({ status: 'failure', errorType: 'mcp_call_failed' });
  });
});
