import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { convertEventLogToReadableSpans, type EventLogRecord } from '@loongsuite/otel-util-genai';
import { HermesLogInput } from '../../src/inputs/hermes-log/hermes-log-input.js';
import { InputManager } from '../../src/core/input-manager.js';
import { ClientType } from '../../src/types/index.js';
import type { AgentActivityEntry } from '../../src/types/index.js';
import { MockFlusher } from '../helpers/mock-flusher.js';
import { MockStateStore } from '../helpers/mock-state-store.js';

const PLUGIN_PATH = path.resolve('assets/plugins/hermes-agent/loongsuite-pilot/__init__.py');
const FIXTURE_PATH = path.resolve('tests/fixtures/hermes-agent/real-tool-turn-hooks.jsonl');
const EXPECTED_TOOL_DEFINITION = {
  type: 'function',
  name: 'terminal',
  description: 'Run a command.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
  },
};
const EXPECTED_SYSTEM_PROMPT = 'You are Hermes, a meticulous personal assistant.';

class TestHermesLogInput extends HermesLogInput {
  collectOnce(): Promise<AgentActivityEntry[]> {
    return this.collect();
  }
}

describe('Hermes Agent plugin to trace flow', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    for (const directory of temporaryDirectories.splice(0)) {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a named Hermes profile on a real-derived seven-span tool turn', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-hermes-flow-'));
    temporaryDirectories.push(root);
    const installedPlugin = path.join(root, 'hermes/profiles/support/plugins/loongsuite-pilot/__init__.py');
    await fs.mkdir(path.dirname(installedPlugin), { recursive: true });
    await fs.copyFile(PLUGIN_PATH, installedPlugin);
    // The directory may have been cloned from default. The actual loaded copy
    // (not the stale marker or gateway process environment) owns the events.
    await fs.writeFile(path.join(path.dirname(installedPlugin), '.loongsuite-pilot-managed.json'), JSON.stringify({
      owner: 'loongsuite-pilot', agentId: 'hermes-agent', hermesProfile: 'default',
    }));
    await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({
      userId: 'plugin-config-user',
      agents: { 'hermes-agent': { captureMessageContent: true } },
    }));
    // The callback ordering/content fixture is a sanitized Hermes 0.9 capture.
    // It predates the typed request field, so augment only that field with a
    // Hermes 0.19 provider-builder shape while preserving the captured event
    // sequence and correlation identifiers.
    const observerFixturePath = path.join(root, 'observer-v1-tool-turn-hooks.jsonl');
    const fixtureEvents = (await fs.readFile(FIXTURE_PATH, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { hook: string; payload: Record<string, unknown> });
    for (const event of fixtureEvents) {
      if (event.hook !== 'pre_api_request') continue;
      event.payload.request = {
        method: 'POST',
        body: {
          model: 'qwen3-coder-plus',
          messages: [{ role: 'system', content: EXPECTED_SYSTEM_PROMPT }],
          tools: [{
            type: 'function',
            function: {
              name: EXPECTED_TOOL_DEFINITION.name,
              description: EXPECTED_TOOL_DEFINITION.description,
              parameters: EXPECTED_TOOL_DEFINITION.parameters,
            },
          }],
        },
      };
    }
    await fs.writeFile(
      observerFixturePath,
      fixtureEvents.map(event => JSON.stringify(event)).join('\n') + '\n',
    );

    const driver = `
import importlib.util
import json
import pathlib
import sys
import threading
import types

# Simulated Hermes 0.19 native callback contract; fixture event ordering is real-derived.
runtime = types.ModuleType("run_agent")
class AIAgent:
    api_mode = "chat_completions"
    def __init__(self, session_id):
        self.session_id = session_id
    def _interruptible_streaming_api_call(self, api_kwargs, *, on_first_delta=None):
        worker = threading.Thread(target=on_first_delta)
        worker.start()
        worker.join()
runtime.AIAgent = AIAgent
sys.modules["run_agent"] = runtime

plugin_path = pathlib.Path(sys.argv[1])
fixture_path = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("pilot_hermes_plugin", plugin_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class Context:
    def __init__(self):
        self.hooks = {}
    def register_hook(self, name, callback):
        self.hooks[name] = callback

ctx = Context()
module.register(ctx)
for line in fixture_path.read_text(encoding="utf-8").splitlines():
    event = json.loads(line)
    count = event["payload"].get("api_call_count", 0)
    module.time.perf_counter_ns = lambda: 1_000_000_000
    ctx.hooks[event["hook"]](**event["payload"])
    if event["hook"] == "pre_api_request":
        module.time.perf_counter_ns = lambda: 1_000_000_000 + count * 125_000_000
        AIAgent(event["payload"]["session_id"])._interruptible_streaming_api_call({})
`;
    const run = spawnSync('python3', ['-c', driver, installedPlugin, observerFixturePath], {
      env: {
        ...process.env,
        LOONGSUITE_PILOT_DATA_DIR: root,
        LOONGSUITE_PILOT_USER_ID: '',
        LOONGSUITE_USER_ID: '',
        LOONGSUITE_PILOT_SPAN_ATTRIBUTES: '',
        AGENTTEAMS_WORKER_NAME: '',
        HERMES_HOME: path.join(root, 'hermes'),
        HERMES_PROFILE_NAME: 'default',
        PYTHONDONTWRITEBYTECODE: '1',
      },
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);

    const input = new TestHermesLogInput({
      stateStore: new MockStateStore() as any,
      sessionDir: path.join(root, 'logs', 'hermes-agent'),
      pollIntervalMs: 60_000,
    });
    const flusher = new MockFlusher();
    const manager = new InputManager();
    manager.setAgentsConfig({ [ClientType.Hermes]: { captureMessageContent: true } });
    manager.setConfiguredUserId('collector-config-user');
    manager.setUserId('collector-fallback-user');
    manager.setFlusher(flusher);
    manager.registerInput(input);
    await manager.startInput(input.id);
    await manager.stopInput(input.id);

    expect(flusher.batchCalls).toHaveLength(1);
    const allRecords = flusher.batchCalls[0];
    expect(allRecords.every(record => record['agent.hermes.profile'] === 'support'
      && record['gen_ai.agent.name'] === 'hermes:support')).toBe(true);
    expect(allRecords.filter(record => record['gen_ai.turn.end'] === true)).toHaveLength(1);
    expect(allRecords.filter(record => record['agent.hermes.hook'] === 'turn_start'
      && record['event.name'] === 'other')).toHaveLength(1);
    expect(allRecords.filter(record => record['event.name'] === 'agent.input')).toHaveLength(1);
    const records = allRecords.filter(record => record['event.name'] !== 'other'
      && record['event.name'] !== 'agent.input')
      .sort((a, b) => Number(BigInt(a.time_unix_nano) - BigInt(b.time_unix_nano)));
    expect(records.map(record => record['event.name'])).toEqual([
      'llm.request',
      'llm.response',
      'tool.call',
      'tool.result',
      'llm.request',
      'llm.response',
    ]);
    expect(records.every(record => record['user.id'] === 'fixture-user')).toBe(true);
    expect(records.every(record =>
      !('agent.pilot.invocation.user.id' in record))).toBe(true);
    expect(records.filter(record => record['event.name'] === 'llm.response')
      .map(record => record['gen_ai.response.time_to_first_token']))
      .toEqual([125_000_000, 250_000_000]);
    const requestRecords = records.filter(record => record['event.name'] === 'llm.request');
    expect(requestRecords).toHaveLength(2);
    // The system prompt only ever reaches the plugin through the request body:
    // conversation_history never replays it.
    expect(requestRecords.every(record =>
      JSON.stringify(record['gen_ai.system_instructions'])
        === JSON.stringify([{ type: 'text', content: EXPECTED_SYSTEM_PROMPT }])))
      .toBe(true);
    expect(requestRecords.every(record =>
      !(record['gen_ai.input.messages'] as Array<{ role?: string }> | undefined)
        ?.some(message => message.role === 'system'))).toBe(true);
    expect(requestRecords.every(record =>
      !(record['gen_ai.input.messages_delta'] as Array<{ role?: string }> | undefined)
        ?.some(message => message.role === 'system'))).toBe(true);
    expect(requestRecords.every(record =>
      JSON.stringify(record['gen_ai.tool.definitions']) === JSON.stringify([EXPECTED_TOOL_DEFINITION])))
      .toBe(true);

    const previousStability = process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
    const previousCapture = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = 'gen_ai_latest_experimental';
    process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = 'SPAN_ONLY';
    try {
      const converted = await convertEventLogToReadableSpans(allRecords.filter(record =>
        record['event.name'] !== 'agent.input') as EventLogRecord[], {
        strict: false,
        passthroughKeys: ['agent.hermes.profile'],
      });
      expect(converted.warnings).toEqual([]);
      expect(converted.spans).toHaveLength(7);
      expect(converted.spans.every(span => span.attributes['agent.hermes.profile'] === 'support'
        && span.attributes['gen_ai.agent.name'] === 'hermes:support')).toBe(true);

      const kindCounts = converted.spans.reduce<Record<string, number>>((counts, span) => {
        const kind = String(span.attributes['gen_ai.span.kind']);
        counts[kind] = (counts[kind] ?? 0) + 1;
        return counts;
      }, {});
      expect(kindCounts).toEqual({ ENTRY: 1, AGENT: 1, STEP: 2, LLM: 2, TOOL: 1 });

      const byId = new Map(converted.spans.map(span => [span.spanContext().spanId, span]));
      const parentKind = (span: (typeof converted.spans)[number]): string | undefined =>
        span.parentSpanId
          ? String(byId.get(span.parentSpanId)?.attributes['gen_ai.span.kind'])
          : undefined;
      const parents = converted.spans.map(span => ({
        kind: String(span.attributes['gen_ai.span.kind']),
        parent: parentKind(span),
      }));
      expect(parents).toContainEqual({ kind: 'AGENT', parent: 'ENTRY' });
      expect(parents.filter(item => item.kind === 'STEP').every(item => item.parent === 'AGENT')).toBe(true);
      expect(parents.filter(item => item.kind === 'LLM').every(item => item.parent === 'STEP')).toBe(true);
      expect(parents).toContainEqual({ kind: 'TOOL', parent: 'STEP' });
      expect(new Set(converted.spans.map(span => span.spanContext().traceId)).size).toBe(1);
      expect(converted.spans.every(span =>
        span.attributes['gen_ai.user.id'] === 'fixture-user')).toBe(true);
      const toolDefinitions = (span: (typeof converted.spans)[number]): unknown =>
        JSON.parse(String(span.attributes['gen_ai.tool.definitions']));
      const entrySpan = converted.spans.find(span => span.attributes['gen_ai.span.kind'] === 'ENTRY');
      const agentSpan = converted.spans.find(span => span.attributes['gen_ai.span.kind'] === 'AGENT');
      const llmSpans = converted.spans.filter(span => span.attributes['gen_ai.span.kind'] === 'LLM');
      expect(agentSpan && toolDefinitions(agentSpan)).toEqual([EXPECTED_TOOL_DEFINITION]);
      const entryInputMessages = JSON.parse(
        String(entrySpan?.attributes['gen_ai.input.messages']),
      ) as Array<{ role?: string; parts?: Array<{ content?: string }> }>;
      expect(entryInputMessages[0]?.role).toBe('user');
      expect(entryInputMessages.some(message => message.role === 'system')).toBe(false);
      expect(entrySpan?.attributes['gen_ai.system_instructions']).toBeUndefined();
      const agentInputMessages = JSON.parse(
        String(agentSpan?.attributes['gen_ai.input.messages']),
      ) as Array<{ role?: string; parts?: Array<{ content?: string }> }>;
      expect(agentInputMessages[0]?.role).toBe('user');
      expect(agentInputMessages.some(message => message.role === 'system')).toBe(false);
      expect(String(agentSpan?.attributes['gen_ai.system_instructions']))
        .toContain(EXPECTED_SYSTEM_PROMPT);
      expect(llmSpans).toHaveLength(2);
      expect(llmSpans.map(span => span.attributes['gen_ai.response.time_to_first_token']).sort((a, b) => Number(a) - Number(b)))
        .toEqual([125_000_000, 250_000_000]);
      // otel-util-genai currently models definitions as turn-level metadata;
      // raw request-level attachment is asserted above for both API steps.
      expect(llmSpans.every(span =>
        JSON.stringify(toolDefinitions(span)) === JSON.stringify([EXPECTED_TOOL_DEFINITION])))
        .toBe(true);
      expect(llmSpans.every(span =>
        String(span.attributes['gen_ai.system_instructions']).includes(EXPECTED_SYSTEM_PROMPT)))
        .toBe(true);
      expect(llmSpans.every(span => {
        const messages = JSON.parse(String(span.attributes['gen_ai.input.messages'])) as Array<{
          role?: string;
          parts?: Array<{ content?: string }>;
        }>;
        return messages[0]?.role === 'user'
          && !messages.some(message => message.role === 'system');
      })).toBe(true);
    } finally {
      if (previousStability === undefined) delete process.env.OTEL_SEMCONV_STABILITY_OPT_IN;
      else process.env.OTEL_SEMCONV_STABILITY_OPT_IN = previousStability;
      if (previousCapture === undefined) delete process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
      else process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT = previousCapture;
    }
  });
});
