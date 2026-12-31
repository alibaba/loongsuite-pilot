import { createRequire } from 'node:module';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { describe, expect, it } from 'vitest';
import { InputManager } from '../../src/core/input-manager.js';
import { CodexTurnJournal } from '../../src/flushers/codex-turn-journal.js';
import { OtlpTraceFlusher } from '../../src/flushers/otlp-trace-flusher.js';
import { buildTestEntry, cleanupTempDir, createTempDir } from '../helpers/fixture-builder.js';

const root = createRequire(import.meta.url)('@opentelemetry/otlp-transformer/build/src/generated/root.js');
const { ExportTraceServiceRequest } = root.opentelemetry.proto.collector.trace.v1;

describe.each(['hermes', 'dsh'])('%s request context on OTLP export', agent => {
  it.each([
    [true, undefined, undefined],
    [true, true, true], [true, false, true], [true, true, false], [true, false, false],
    [false, true, true], [false, false, true], [false, true, false], [false, false, false],
  ] as const)('applies current settings (messages=%s, system=%s, tools=%s)', async (messages, system, tools) => {
    const dir = await createTempDir();
    const step = {
      'gen_ai.agent.type': agent, 'gen_ai.turn.id': 'turn', 'gen_ai.step.id': 'step',
      ...(agent === 'hermes' && { 'agent.hermes.collection': 'realtime-v1' }),
    };
    const entries = [
      buildTestEntry({
        ...step, 'event.name': 'llm.request', 'gen_ai.request.model': 'model-marker',
        'gen_ai.system_instructions': [{ type: 'text', content: 'system-marker' }],
        'gen_ai.tool.definitions': [{ type: 'function', name: 'lookup', description: 'schema-marker' }],
        'gen_ai.input.messages': [
          { role: 'system', parts: [{ type: 'text', content: 'history-instruction' }] },
          { role: 'user', parts: [
            { type: 'text', content: 'user-marker' },
            { type: 'tool_definition', description: 'embedded-definition' },
          ] },
        ],
      }),
      buildTestEntry({
        ...step, 'event.name': 'llm.response', 'gen_ai.response.finish_reasons': ['stop'],
        'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'answer-marker' }] }],
      }),
      buildTestEntry({ ...step, 'event.name': 'other', 'gen_ai.turn.end': true }),
    ];
    // Simulate a restart with an old Hermes journal that contains both fields.
    let journal: CodexTurnJournal | undefined;
    if (agent === 'hermes') {
      await new CodexTurnJournal(dir, 100, ['hermes']).append(entries);
      journal = new CodexTurnJournal(dir, 100, ['hermes']);
    }
    const manager = new InputManager();
    manager.setAgentsConfig({ [agent === 'hermes' ? 'hermes-agent' : agent]: {
      captureMessageContent: messages, captureSystemInstructions: system, captureToolDefinitions: tools,
    } });
    const decoded: unknown[] = [];
    const flusher = new OtlpTraceFlusher({
      enabled: true, protocol: 'http/protobuf', serviceName: 'policy', dataDir: dir,
      endpoints: [{ name: 'test', endpoint: 'http://127.0.0.1:4318' }],
    }, undefined, () => ({
      export(batch, done) {
        const bytes = ProtobufTraceSerializer.serializeRequest(batch);
        decoded.push(ExportTraceServiceRequest.decode(bytes));
        done({ code: 0 });
      },
      async shutdown() {},
    }), journal, rows => manager.prepareRestoredEntries(rows));
    try {
      if (journal) await flusher.start();
      else await flusher.sendBatch(manager.prepareRestoredEntries(entries));
      await flusher.flush();
      if (journal) expect(await journal.isAcknowledged(entries[0])).toBe(true);
      const payload = JSON.stringify(decoded);
      expect(payload).toContain('model-marker');
      expect(payload.includes('user-marker')).toBe(messages);
      expect(payload.includes('answer-marker')).toBe(messages);
      expect(payload.includes('system-marker')).toBe(messages && system !== false);
      expect(payload.includes('history-instruction')).toBe(messages && system !== false);
      expect(payload.includes('schema-marker')).toBe(messages && tools !== false);
      expect(payload.includes('embedded-definition')).toBe(messages && tools !== false);
    } finally {
      await flusher.shutdown();
      await cleanupTempDir(dir);
    }
  });
});
