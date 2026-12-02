import { describe, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildTraces,
  validateStructure,
  validateSemantic,
  validateTime,
  hasModelToolSpanForOutput,
  isRuntimeSkillLoadSpan,
  unmatchedToolsForLlmOutput,
  validateMessageField,
  validateSemantic,
  validateStructure,
  validateTime,
} from '../../scripts/validate-trace.mjs';

const LOONGSUITE_INPUT_MESSAGES_SCHEMA_SOURCE =
  'https://github.com/alibaba/loongsuite-semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-input-messages.json';
const LOONGSUITE_INPUT_MESSAGES_SCHEMA_SHA256 =
  'c1fddd81ea2b3cd547f74407f1267658f400f5c608772ab2fc4d9a5b3d16297f';

function tool(attributes) {
  return { spanId: attributes['gen_ai.tool.call.id'], attributes };
}

function validateInputMessages(messages) {
  const checks = [];
  validateMessageField(
    { 'gen_ai.input.messages': messages },
    'gen_ai.input.messages',
    'schema.input_messages',
    { spanId: 'llm-span', name: 'chat test-model' },
    checks,
  );
  return checks;
}

describe('semantic.tool_matches_llm_output runtime Skill handling', () => {
  test('extension TOOL with Skill attributes does not require an LLM output tool_call', () => {
    const runtimeSkill = tool({
      'gen_ai.tool.name': 'load_skill',
      'gen_ai.tool.type': 'extension',
      'gen_ai.tool.call.id': 'toolu_skillload_1',
      'gen_ai.skill.name': 'dws',
      'gen_ai.skill.id': 'dws',
    });

    expect(isRuntimeSkillLoadSpan(runtimeSkill)).toBe(true);
    expect(unmatchedToolsForLlmOutput([runtimeSkill], [])).toEqual([]);
    expect(hasModelToolSpanForOutput([runtimeSkill], {
      id: 'toolu_skillload_1',
      name: 'load_skill',
    })).toBe(false);
  });

  test('ordinary and model-triggered tools still require matching LLM output', () => {
    const ordinary = tool({
      'gen_ai.tool.name': 'Read',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.id': 'toolu_read_1',
    });
    const modelSkill = tool({
      'gen_ai.tool.name': 'Skill',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.id': 'toolu_skill_1',
      'gen_ai.skill.name': 'dws',
      'gen_ai.skill.id': 'dws',
    });

    expect(isRuntimeSkillLoadSpan(ordinary)).toBe(false);
    expect(isRuntimeSkillLoadSpan(modelSkill)).toBe(false);
    expect(unmatchedToolsForLlmOutput([ordinary, modelSkill], [])).toEqual([
      ordinary,
      modelSkill,
    ]);
    expect(unmatchedToolsForLlmOutput([ordinary, modelSkill], [
      { id: 'toolu_read_1', name: 'Read' },
      { id: 'toolu_skill_1', name: 'Skill' },
    ])).toEqual([]);
    expect(hasModelToolSpanForOutput([ordinary, modelSkill], {
      id: 'toolu_skill_1',
      name: 'Skill',
    })).toBe(true);
  });

  test('extension without Skill attributes is not exempted', () => {
    const extensionTool = tool({
      'gen_ai.tool.name': 'runtime_extension',
      'gen_ai.tool.type': 'extension',
      'gen_ai.tool.call.id': 'runtime_1',
    });

    expect(isRuntimeSkillLoadSpan(extensionTool)).toBe(false);
    expect(unmatchedToolsForLlmOutput([extensionTool], [])).toEqual([extensionTool]);
  });
});

const traceRules = JSON.parse(readFileSync(new URL('../../docs/trace-validation-rules.json', import.meta.url), 'utf8'));

function delegatedTrace() {
  let nextId = 1;
  const spans = [];
  const answer = (content) => [{ role: 'assistant', finish_reason: 'stop', parts: [{ type: 'text', content }] }];
  function span(kind, parent, session, turn, start, end, attributes = {}) {
    const value = {
      traceId: 'a'.repeat(32), spanId: (nextId++).toString(16).padStart(16, '0'),
      parentSpanId: parent?.spanId,
      name: kind, startTimeUnixNano: String(start), endTimeUnixNano: String(end),
      attributes: {
        'gen_ai.span.kind': kind,
        'gen_ai.session.id': session, 'gen_ai.turn.id': turn,
        'gen_ai.agent.name': session,
        ...attributes,
      },
    };
    spans.push(value);
    return value;
  }
  const entry = span('ENTRY', null, 'parent', 'parent-turn', 1, 100, {
    'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: 'delegate' }] }],
    'gen_ai.output.messages': answer('parent result'),
  });
  const parent = span('AGENT', entry, 'parent', 'parent-turn', 1, 100, { 'gen_ai.usage.input_tokens': 3 });
  const first = span('STEP', parent, 'parent', 'parent-turn', 2, 20, { 'gen_ai.react.round': 1 });
  span('LLM', first, 'parent', 'parent-turn', 2, 10, {
    'gen_ai.input.messages': [], 'gen_ai.usage.input_tokens': 1,
    'gen_ai.output.messages': [{ role: 'assistant', finish_reason: 'tool_call', parts: [{ type: 'tool_call', name: 'spawn_agent', id: 'call-1' }] }],
  });
  const toolSpan = span('TOOL', first, 'parent', 'parent-turn', 10, 20, {
    'gen_ai.tool.name': 'spawn_agent', 'gen_ai.tool.call.id': 'call-1', 'gen_ai.tool.call.arguments': '{}',
  });
  const final = span('STEP', parent, 'parent', 'parent-turn', 30, 100, { 'gen_ai.react.round': 2 });
  const parentLlm = span('LLM', final, 'parent', 'parent-turn', 30, 100, {
    'gen_ai.input.messages': [], 'gen_ai.output.messages': answer('parent result'), 'gen_ai.usage.input_tokens': 2,
  });
  function child(session, turn, start, end, tokens = 10, parentTool = toolSpan) {
    const agent = span('AGENT', parentTool, session, turn, start, end, {
      'gen_ai.agent.parent.invocation.id': `invocation-${turn}`, 'gen_ai.usage.input_tokens': tokens,
    });
    const step = span('STEP', agent, session, turn, start, end, { 'gen_ai.react.round': 1 });
    const llm = span('LLM', step, session, turn, start, end, {
      'gen_ai.input.messages': [], 'gen_ai.output.messages': answer(`${session} result`), 'gen_ai.usage.input_tokens': tokens,
    });
    return { agent, step, llm };
  }
  const delegated = child('child', 'child-turn-1', 15, 150);
  child('child', 'child-turn-2', 25, 200, 20);
  return { spans, entry, parent, parentLlm, toolSpan, delegated, child, span };
}

function checkTrace(spans) {
  const [trace] = buildTraces(spans);
  return [...validateStructure(trace), ...validateTime(trace, traceRules), ...validateSemantic(trace, traceRules)];
}

describe('TRAE CN native response observations', () => {
  const observation = 'loongsuite.trae_cn.observation';
  const inputTokens = 'gen_ai.usage.input_tokens';
  const toolCall = { type: 'tool_call', id: 'call-1', name: 'Read' };

  function trace() {
    function span(kind, id, parentSpanId, start, end, attributes) {
      return {
        traceId: 'b'.repeat(32), spanId: String(id).padStart(16, '0'), parentSpanId, name: kind,
        startTimeUnixNano: String(start), endTimeUnixNano: String(end),
        attributes: { 'gen_ai.span.kind': kind, 'gen_ai.agent.name': 'trae-cn', ...attributes },
      };
    }
    const entry = span('ENTRY', 1, undefined, 1, 100);
    const agent = span('AGENT', 2, entry.spanId, 1, 100, {
      [inputTokens]: 20,
      'agent.trae-cn.hub.usage_received': 2,
      'agent.trae-cn.hub.input_tokens_observed': 20,
    });
    const summary = span('STEP', 3, agent.spanId, 1, 100, { [observation]: 'turn_summary' });
    const answer = span('LLM', 4, summary.spanId, 1, 100, {
      [observation]: 'turn_summary',
      'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'Done' }] }],
    });
    const step = span('STEP', 5, agent.spanId, 10, 50, { [observation]: 'response_recorded' });
    const response = span('LLM', 6, step.spanId, 25, 25, {
      [observation]: 'response_recorded',
      'gen_ai.response.id': 'response-1',
      [inputTokens]: 12,
      'gen_ai.output.messages': [{ role: 'assistant', parts: [toolCall] }],
    });
    const tool = span('TOOL', 7, step.spanId, 26, 50, {
      'gen_ai.tool.name': 'Read', 'gen_ai.tool.call.id': 'call-1', 'gen_ai.tool.call.arguments': '{}',
    });
    return { spans: [entry, agent, summary, answer, step, response, tool], entry, agent, summary, answer, step, response, tool };
  }

  const checkedRules = [
    'structure.step_has_one_llm', 'time.non_zero_duration', 'time.no_step_overlap',
    'semantic.agent_token_sum', 'semantic.last_step_no_tool_call',
  ];
  function errors(spans) {
    return checkTrace(spans).filter(check => check.status === 'error').map(check => check.id);
  }

  test('accepts measured instants, a turn summary and receipts with partial model attribution', () => {
    expect(errors(trace().spans).filter(rule => checkedRules.includes(rule))).toEqual([]);
  });

  test('validates the real terminal answer at agent scope for a shared TRAE stream', () => {
    const { spans, agent, summary, answer } = trace();
    const nativeSpans = spans.filter(span => span !== summary && span !== answer);
    agent.attributes[observation] = 'turn_summary';
    agent.attributes['gen_ai.output.messages'] = answer.attributes['gen_ai.output.messages'];
    expect(errors(nativeSpans)).not.toContain('semantic.last_step_no_tool_call');
    agent.attributes['gen_ai.output.messages'] = [{ role: 'assistant', parts: [toolCall] }];
    expect(errors(nativeSpans)).toContain('semantic.last_step_no_tool_call');
  });

  test('permits an acknowledged native tool to have an unobserved body and an instantaneous timestamp', () => {
    const { spans, tool } = trace();
    tool.attributes[observation] = 'native_tool_acknowledged';
    tool.startTimeUnixNano = tool.endTimeUnixNano = '24';
    delete tool.attributes['gen_ai.tool.call.arguments'];
    for (const rule of ['time.non_zero_duration', 'structure.llm_before_tools', 'semantic.tool_has_arguments']) {
      expect(errors(spans)).not.toContain(rule);
    }
    delete tool.attributes[observation];
    expect(errors(spans)).toEqual(expect.arrayContaining([
      'time.non_zero_duration', 'structure.llm_before_tools', 'semantic.tool_has_arguments',
    ]));
  });

  test.each([
    ['time.non_zero_duration', ({ response }) => { response.endTimeUnixNano = '24'; }],
    ['time.non_zero_duration', ({ response }) => { delete response.attributes['gen_ai.response.id']; }],
    ['time.no_step_overlap', ({ summary }) => { delete summary.attributes[observation]; }],
    ['semantic.agent_token_sum', ({ response }) => { response.attributes[inputTokens] = 21; }],
    ['semantic.agent_token_sum', ({ agent }) => { agent.attributes['agent.trae-cn.hub.usage_received'] = 1; }],
    ['semantic.agent_token_sum', ({ agent }) => { agent.attributes['agent.trae-cn.hub.input_tokens_observed'] = 19; }],
    ['semantic.last_step_no_tool_call', ({ answer }) => {
      answer.attributes['gen_ai.output.messages'] = [{ role: 'assistant', parts: [toolCall] }];
    }],
  ])('still reports %s outside the supported observation shape', (rule, mutate) => {
    const fixture = trace();
    mutate(fixture);
    expect(errors(fixture.spans)).toContain(rule);
  });

  test('rejects a zero-duration STEP with a tool or a mismatched model identity', () => {
    const { spans, step, response, tool } = trace();
    step.startTimeUnixNano = step.endTimeUnixNano = response.startTimeUnixNano;
    step.attributes['gen_ai.step.id'] = response.attributes['gen_ai.response.id'];
    expect(errors(spans)).toContain('time.non_zero_duration');
    step.attributes['gen_ai.step.id'] = 'other-response';
    expect(errors(spans.filter(s => s !== tool))).toContain('time.non_zero_duration');
  });

  test('retains a tool-only STEP when model messages are unavailable', () => {
    const { entry, agent, step, tool } = trace();
    const spans = [entry, agent, step, tool];
    expect(errors(spans)).not.toContain('structure.step_has_one_llm');
    expect(errors(spans)).not.toContain('semantic.agent_token_sum');

    expect(errors([entry, agent, step])).toContain('structure.step_has_one_llm');
    step.attributes['gen_ai.agent.name'] = 'other-agent';
    expect(errors(spans)).toContain('structure.step_has_one_llm');
  });
});

describe('delegated trace validation scopes', () => {
  test('regenerating rules retains delegated topology, identity and execution scopes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-trace-rules-'));
    const specPath = join(dir, 'spec.md');
    const outputPath = join(dir, 'rules.json');
    try {
      writeFileSync(specPath, '# Agent\n## Attributes\n');
      execFileSync(process.execPath, [
        fileURLToPath(new URL('../../scripts/update-validation-rules.mjs', import.meta.url)),
        '--spec-file', specPath, '--output', outputPath,
      ]);
      const generated = JSON.parse(readFileSync(outputPath, 'utf8'));
      expect(generated.version).toBe(traceRules.version);
      for (const kind of ['ENTRY', 'AGENT', 'TOOL']) {
        const { attributes: _generatedAttrs, ...generatedMeta } = generated.spanKinds[kind];
        const { attributes: _checkedInAttrs, ...checkedInMeta } = traceRules.spanKinds[kind];
        expect(generatedMeta).toEqual(checkedInMeta);
      }
      expect(generated.timeRules).toEqual(traceRules.timeRules);
      expect(generated.semanticRules).toEqual(traceRules.semanticRules);
    } finally {
      for (const file of [specPath, outputPath]) {
        try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      rmdirSync(dir);
    }
  });

  test('accepts independent child turns, overlapping execution and late child completion', () => {
    const fixture = delegatedTrace();
    const checks = checkTrace(fixture.spans);
    expect(checks.filter(c => c.status === 'error')).toEqual([]);
    expect(checks.filter(c => c.status === 'warn' && [
      'time.chronological_steps', 'semantic.entry_output_matches', 'semantic.consistent_agent_name',
    ].includes(c.id))).toEqual([]);
  });

  test('accepts nested delegation under the immediate child tool without aggregating descendant usage', () => {
    const fixture = delegatedTrace();
    const nestedTool = fixture.span('TOOL', fixture.delegated.step, 'child', 'child-turn-1', 20, 30, {
      'gen_ai.tool.name': 'spawn_agent', 'gen_ai.tool.call.id': 'nested', 'gen_ai.tool.call.arguments': '{}',
    });
    fixture.delegated.llm.endTimeUnixNano = '20';
    fixture.delegated.llm.attributes['gen_ai.output.messages'] = [{ role: 'assistant', finish_reason: 'tool_call', parts: [{ type: 'tool_call', name: 'spawn_agent', id: 'nested' }] }];
    fixture.delegated.step.endTimeUnixNano = '30';
    const finalStep = fixture.span('STEP', fixture.delegated.agent, 'child', 'child-turn-1', 40, 150, { 'gen_ai.react.round': 2 });
    fixture.span('LLM', finalStep, 'child', 'child-turn-1', 40, 150, {
      'gen_ai.input.messages': [], 'gen_ai.output.messages': [], 'gen_ai.usage.input_tokens': 0,
    });
    fixture.child('grandchild', 'grandchild-turn', 22, 250, 40, nestedTool);
    expect(checkTrace(fixture.spans).filter(c => c.status === 'error')).toEqual([]);
  });

  test('recognizes a delegated-only local fragment and reports its external parent boundary', () => {
    const fixture = delegatedTrace();
    const checks = checkTrace([fixture.delegated.agent, fixture.delegated.step, fixture.delegated.llm]);
    expect(checks.filter(c => c.status === 'error')).toEqual([]);
    expect(checks).toContainEqual(expect.objectContaining({ id: 'structure.external_parent_context', status: 'warn' }));
    delete fixture.delegated.agent.attributes['gen_ai.agent.parent.invocation.id'];
    expect(checkTrace([fixture.delegated.agent, fixture.delegated.step, fixture.delegated.llm]))
      .toContainEqual(expect.objectContaining({ id: 'structure.agent_under_entry', status: 'error' }));
  });

  test('rejects an all-zero external delegation parent span ID', () => {
    const fixture = delegatedTrace();
    fixture.delegated.agent.parentSpanId = '0000000000000000';
    const checks = checkTrace([fixture.delegated.agent, fixture.delegated.step, fixture.delegated.llm]);
    for (const id of ['structure.single_entry', 'structure.agent_under_entry']) {
      expect(checks).toContainEqual(expect.objectContaining({ id, status: 'error' }));
    }
    expect(checks).not.toContainEqual(expect.objectContaining({ id: 'structure.external_parent_context' }));
  });

  test.each(['gen_ai.session.id', 'gen_ai.turn.id'])(
    'rejects %s corruption inside a child execution', (key) => {
      const fixture = delegatedTrace();
      fixture.delegated.llm.attributes[key] = 'wrong-identity';
      expect(checkTrace(fixture.spans)).toContainEqual(expect.objectContaining({
        id: key === 'gen_ai.session.id' ? 'semantic.consistent_session_id' : 'semantic.consistent_turn_id', status: 'error',
        spanId: fixture.delegated.agent.spanId,
      }));
    },
  );

  test('still rejects within-agent STEP overlap, incorrect tokens and a nonfinal tool response', () => {
    const fixture = delegatedTrace();
    fixture.parentLlm.attributes['gen_ai.output.messages'] = [{ role: 'assistant', parts: [{ type: 'tool_call', name: 'unexpected' }] }];
    fixture.delegated.agent.attributes['gen_ai.usage.input_tokens'] = 999;
    const overlappingStep = fixture.span('STEP', fixture.delegated.agent, 'child', 'child-turn-1', 20, 150, { 'gen_ai.react.round': 1 });
    fixture.span('LLM', overlappingStep, 'child', 'child-turn-1', 20, 150, { 'gen_ai.input.messages': [], 'gen_ai.output.messages': [] });
    const checks = checkTrace(fixture.spans);
    for (const id of ['time.no_step_overlap', 'semantic.agent_token_sum', 'semantic.last_step_no_tool_call']) {
      expect(checks).toContainEqual(expect.objectContaining({ id, status: 'error' }));
    }
    expect(checks).toContainEqual(expect.objectContaining({ id: 'time.chronological_steps', status: 'warn' }));
  });

  test('keeps ordinary containment and rejects delegated work starting before its tool', () => {
    const fixture = delegatedTrace();
    fixture.delegated.llm.endTimeUnixNano = '151';
    fixture.delegated.agent.startTimeUnixNano = '5';
    const containment = checkTrace(fixture.spans).filter(c => c.id === 'time.parent_contains_children' && c.status === 'error');
    expect(containment.map(c => c.spanId)).toEqual(expect.arrayContaining([fixture.delegated.llm.spanId, fixture.delegated.agent.spanId]));
  });

  test('still rejects AGENT under STEP and duplicate root AGENTs', () => {
    const fixture = delegatedTrace();
    fixture.delegated.agent.parentSpanId = fixture.toolSpan.parentSpanId;
    fixture.span('AGENT', fixture.entry, 'parent', 'parent-turn', 1, 100);
    const checks = checkTrace(fixture.spans);
    for (const id of ['structure.agent_under_entry', 'structure.single_agent']) {
      expect(checks).toContainEqual(expect.objectContaining({ id, status: 'error' }));
    }
  });
});

describe('gen_ai.input.messages schema validation', () => {
  test('vendored schema matches the pinned LoongSuite source', () => {
    const schema = readFileSync(new URL('../schemas/gen-ai-input-messages.json', import.meta.url));
    const actualSha256 = createHash('sha256').update(schema).digest('hex');

    expect({
      source: LOONGSUITE_INPUT_MESSAGES_SCHEMA_SOURCE,
      sha256: actualSha256,
    }).toEqual({
      source: LOONGSUITE_INPUT_MESSAGES_SCHEMA_SOURCE,
      sha256: LOONGSUITE_INPUT_MESSAGES_SCHEMA_SHA256,
    });
  });

  test('accepts all standard part types and optional nullable fields', () => {
    const checks = validateInputMessages([{
      role: 'user',
      name: null,
      parts: [
        { type: 'text', content: '' },
        { type: 'tool_call', name: 'Read' },
        { type: 'tool_call_response', response: null },
        {
          type: 'server_tool_call',
          name: 'web_search',
          server_tool_call: { type: 'web_search' },
        },
        {
          type: 'server_tool_call_response',
          server_tool_call_response: { type: 'web_search_result' },
        },
        { type: 'blob', modality: 'image', content: '' },
        { type: 'file', modality: 'document', file_id: 'file-1' },
        { type: 'uri', modality: 'image', uri: 'https://example.test/image.png' },
        { type: 'reasoning', content: '' },
      ],
    }]);

    expect(checks).toEqual([]);
  });

  test('rejects WorkBuddy tool result field in place of response', () => {
    const checks = validateInputMessages([{
      role: 'tool',
      parts: [{
        type: 'tool_call_response',
        id: 'call-1',
        result: { ok: true },
      }],
    }]);

    expect(checks).toEqual([
      expect.objectContaining({
        status: 'error',
        detail: expect.stringContaining('ToolCallResponsePart missing required "response"'),
      }),
    ]);
  });

  test.each(['image', 'compaction'])(
    'allows GenericPart extension %s with a compatibility warning',
    (partType) => {
      const checks = validateInputMessages([{
        role: 'user',
        parts: [{ type: partType }],
      }]);

      expect(checks).toEqual([
        expect.objectContaining({
          status: 'warn',
          detail: expect.stringContaining(`GenericPart extension type="${partType}"`),
        }),
      ]);
    },
  );

  test.each([
    ['message role', [{ role: 123, parts: [] }], 'missing required string "role"'],
    ['message parts', [{ role: 'user' }], 'missing required array "parts"'],
    ['part type', [{ role: 'user', parts: [{}] }], 'missing required string "type"'],
    ['text content', [{ role: 'user', parts: [{ type: 'text' }] }], 'TextPart missing required "content"'],
    ['tool call name', [{ role: 'assistant', parts: [{ type: 'tool_call' }] }], 'ToolCallRequestPart missing required "name"'],
    ['server tool call', [{ role: 'assistant', parts: [{ type: 'server_tool_call', name: 'web_search' }] }], 'ServerToolCallPart missing required "server_tool_call"'],
    ['server tool response', [{ role: 'assistant', parts: [{ type: 'server_tool_call_response' }] }], 'ServerToolCallResponsePart missing required "server_tool_call_response"'],
    ['blob modality', [{ role: 'user', parts: [{ type: 'blob', content: '' }] }], 'BlobPart missing required "modality"'],
    ['blob content', [{ role: 'user', parts: [{ type: 'blob', modality: 'image' }] }], 'BlobPart missing required "content"'],
    ['file id', [{ role: 'user', parts: [{ type: 'file', modality: 'document' }] }], 'FilePart missing required "file_id"'],
    ['URI', [{ role: 'user', parts: [{ type: 'uri', modality: 'image' }] }], 'UriPart missing required "uri"'],
    ['reasoning content', [{ role: 'assistant', parts: [{ type: 'reasoning' }] }], 'ReasoningPart missing required "content"'],
  ])('rejects missing required %s', (_label, messages, expectedDetail) => {
    const checks = validateInputMessages(messages);

    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        status: 'error',
        detail: expect.stringContaining(expectedDetail),
      }),
    ]));
  });
});


const historicalRules = JSON.parse(readFileSync(new URL('../fixtures/qwenpaw/trace-validation-rules.json', import.meta.url)));
const spanId = value => value.toString(16).padStart(16, '0');
const input = [{ role: 'user', parts: [{ type: 'text', content: 'question' }] }];
const output = [{ role: 'assistant', parts: [{ type: 'text', content: 'answer' }], finish_reason: 'stop' }];

function sample(kind, value, parent, options = {}) {
  return {
    traceId: '1234567890abcdef1234567890abcdef', spanId: spanId(value),
    parentSpanId: parent ? spanId(parent) : undefined, name: kind,
    startTimeUnixNano: String((options.start ?? 1) * 1_000_000),
    endTimeUnixNano: String((options.end ?? 1000) * 1_000_000),
    status: { code: options.error ? 2 : 0 },
    attributes: {
      'gen_ai.span.kind': kind, 'gen_ai.session.id': 'session', 'gen_ai.user.id': 'user', 'gen_ai.agent.type': 'qwenpaw',
      'gen_ai.agent.name': 'agent',
      ...(kind === 'LLM' ? { 'gen_ai.input.messages': input, 'gen_ai.output.messages': output } : {}),
      ...options.attributes,
    },
  };
}
function trace(spans) { return buildTraces(spans)[0]; }
function errors(checks, id) { return checks.filter(check => check.status === 'error' && (!id || check.id === id)); }

describe('validator native agent lifecycle compatibility', () => {
  test('restores the exact historical rules, not a permissive replacement', () => {
    // Source: git show 73c13d44af385b711a56314f4ceaab35b56a3706:docs/trace-validation-rules.json
    const bytes = readFileSync(new URL('../fixtures/qwenpaw/trace-validation-rules.json', import.meta.url));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('b136289d5b500b1180ed838a667d9a8bf0305e16b9b1d6a62b721387d9756ab2');
    expect(historicalRules.timeRules.find(rule => rule.id === 'time.parent_contains_children').toleranceMs).toBe(0);
  });

  test('accepts multiple direct Agents and helpers under TOOL or AGENT', () => {
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1), sample('STEP', 3, 2), sample('LLM', 4, 3),
      sample('TOOL', 5, 3), sample('AGENT', 6, 5), sample('STEP', 7, 6), sample('LLM', 8, 7),
      sample('AGENT', 9, 1), sample('STEP', 10, 9), sample('LLM', 11, 10),
      sample('AGENT', 12, 2), sample('STEP', 13, 12), sample('LLM', 14, 13)];
    expect(errors(validateStructure(trace(spans)))).toEqual([]);
  });

  test('still rejects missing parents, parent cycles, duplicate IDs and disallowed Agent parents', () => {
    expect(errors(validateStructure(trace([sample('ENTRY', 1), sample('AGENT', 2, 99)])))).not.toEqual([]);
    const cyclic = validateStructure(trace([sample('ENTRY', 1), sample('AGENT', 2, 3), sample('AGENT', 3, 2)]));
    expect(errors(cyclic, 'structure.no_cycles')).toHaveLength(2);
    expect(errors(cyclic, 'structure.no_orphan_spans')).toHaveLength(1);
    const duplicated = validateStructure(trace([sample('ENTRY', 1), sample('AGENT', 2, 1), sample('AGENT', 2, 1)]));
    expect(errors(duplicated, 'structure.unique_span_ids')).toHaveLength(1);
    const wrongParent = validateStructure(trace([sample('ENTRY', 1), sample('AGENT', 2, 1), sample('STEP', 3, 2), sample('LLM', 4, 3), sample('AGENT', 5, 4)]));
    expect(errors(wrongParent, 'structure.agent_under_entry')).toHaveLength(1);
  });

  test('requires distinct explicit native attempts for a QwenPaw STEP with multiple LLMs', () => {
    const explicit = (value, parent, attempt) => ({ 'gen_ai.agent.type': 'qwenpaw',
      'gen_ai.step.id': attempt });
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1),
      sample('STEP', 3, 2, { attributes: explicit(3, 2) }),
      sample('LLM', 4, 3, { error: true, attributes: { ...explicit(4, 3, 'attempt-1'), 'gen_ai.output.messages': undefined } }),
      sample('LLM', 5, 3, { attributes: explicit(5, 3, 'attempt-2') })];
    expect(errors(validateStructure(trace(spans)), 'structure.step_has_one_llm')).toEqual([]);
    spans[4].attributes['gen_ai.step.id'] = 'attempt-1';
    expect(errors(validateStructure(trace(spans)), 'structure.step_has_one_llm')).toHaveLength(1);
    spans[4].attributes['gen_ai.step.id'] = 'attempt-2';
    delete spans[2].attributes['gen_ai.agent.type'];
    expect(errors(validateStructure(trace(spans)), 'structure.step_has_one_llm')).toHaveLength(1);
  });

  test('sums tokens per nearest owning Agent and detects cross-Agent double counting', () => {
    const usage = tokens => ({ 'gen_ai.usage.input_tokens': tokens });
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1, { attributes: usage(5) }), sample('STEP', 3, 2),
      sample('LLM', 4, 3, { attributes: usage(5) }), sample('TOOL', 5, 3),
      sample('AGENT', 6, 5, { attributes: usage(7) }), sample('STEP', 7, 6), sample('LLM', 8, 7, { attributes: usage(7) }),
      sample('AGENT', 9, 1, { attributes: usage(9) }), sample('STEP', 10, 9), sample('LLM', 11, 10, { attributes: usage(9) })];
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.agent_token_sum')).toEqual([]);
    spans[1].attributes['gen_ai.usage.input_tokens'] = 12;
    spans[5].attributes['gen_ai.usage.input_tokens'] = 21;
    const findings = errors(validateSemantic(trace(spans), historicalRules), 'semantic.agent_token_sum');
    expect(findings.map(finding => finding.spanId)).toEqual([spanId(2), spanId(6)]);
  });

  test('allows parallel steps across Agents but still rejects same-Agent overlap and child overrun', () => {
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1), sample('STEP', 3, 2, { attributes: { 'gen_ai.react.round': 1 } }),
      sample('AGENT', 4, 1), sample('STEP', 5, 4, { attributes: { 'gen_ai.react.round': 1 } })];
    expect(errors(validateTime(trace(spans), historicalRules))).toEqual([]);
    expect(validateTime(trace(spans), historicalRules).filter(check => check.id === 'time.chronological_steps' && check.status === 'warn')).toEqual([]);
    spans.push(sample('STEP', 6, 2), sample('TOOL', 7, 6, { end: 1001 }));
    const findings = validateTime(trace(spans), historicalRules);
    expect(errors(findings, 'time.no_step_overlap')).toHaveLength(1);
    expect(errors(findings, 'time.parent_contains_children')).toHaveLength(1);
  });

  test('permits absent provider-error output but still requires its input', () => {
    const spans = [sample('ENTRY', 1, undefined, { attributes: { 'gen_ai.input.messages': input } }), sample('AGENT', 2, 1),
      sample('STEP', 3, 2), sample('LLM', 4, 3, { error: true, attributes: { 'error.type': 'NotFoundError', 'gen_ai.output.messages': undefined } })];
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.llm_has_input_output')).toEqual([]);
    spans[3].attributes['gen_ai.input.messages'] = [];
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.llm_has_input_output')).toHaveLength(1);
  });

  test.each([undefined, [], '[]', null])('successful LLM missing/empty output remains an error (%j)', badOutput => {
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1), sample('STEP', 3, 2),
      sample('LLM', 4, 3, { attributes: { 'error.type': 'NotFoundError', 'gen_ai.output.messages': badOutput } })];
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.llm_has_input_output')).toHaveLength(1);
  });

  test('matches tools against successful retry output rather than only the first failed attempt', () => {
    const toolOutput = [{ role: 'assistant', finish_reason: 'tool_calls', parts: [{ type: 'tool_call', id: 'call', name: 'search' }] }];
    const spans = [sample('ENTRY', 1), sample('AGENT', 2, 1), sample('STEP', 3, 2),
      sample('LLM', 4, 3, { error: true, attributes: { 'gen_ai.output.messages': undefined } }),
      sample('LLM', 5, 3, { attributes: { 'gen_ai.output.messages': toolOutput } }),
      sample('TOOL', 6, 3, { attributes: { 'gen_ai.tool.call.id': 'call', 'gen_ai.tool.name': 'search' } })];
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.tool_matches_llm_output')).toEqual([]);
    spans[5].attributes['gen_ai.tool.call.id'] = 'wrong'; spans[5].attributes['gen_ai.tool.name'] = 'wrong';
    expect(errors(validateSemantic(trace(spans), historicalRules), 'semantic.tool_matches_llm_output').length).toBeGreaterThan(0);
  });
});
