import type {
  AgentActivityEntry,
  AgentsConfig,
} from '../types/index.js';
import { resolveAgentConfig } from './agent-config.js';
import { normalizeGuardrailEntry } from './guardrail-fields.js';

const MESSAGE_FIELDS = [
  'gen_ai.input.messages', 'gen_ai.input.messages_delta', 'gen_ai.output.messages', 'gen_ai.output.messages_delta',
  'input.messages', 'input.messages_delta', 'output.messages',
];

const MESSAGE_CONTENT_FIELDS = new Set([
  ...MESSAGE_FIELDS,
  'gen_ai.input.multimodal_metadata',
  'gen_ai.input.multimodal_metadata_delta',
  'gen_ai.output.multimodal_metadata',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'gen_ai.system_instructions',
  'gen_ai.tool.definitions',
  'agent.cursor.tool_definitions_source',
  'agent.cursor.tool_definitions_complete',
  'agent.codex.tool_definitions_source',
  'gen_ai.llm.reasoning.text',
  // A matching script can echo arbitrary business content in its reason.
  'gen_ai.guardrail.reason',
  'tool.arguments',
  'tool.result',
  'tool.result.payload',
  'system_instructions',
  'tool.definitions',
  'content',
  'inlineDiffMessage',
  'agent.content',
  'agent.inline_diff_message',
  'agent._cinput',
  'agent._ctext',
  'agent._ccontent',
  'agent._cthinking',
  'agent.doubao_work.tool_observations',
  'agent.doubao_work.task_input',
  'agent.doubao_work.task_output',
  'agent.doubao_work.assistant_rounds',
  'agent.openclaw.persisted_message',
  'agent.openclaw.message',
  'agent.openclaw.last_assistant_message',
  'error',
  'error.message',
  'error_message',
]);

/** Remove content from a flat record or span-attribute map in place. */
export function removeMessageContentFields(fields: Record<string, unknown>): void {
  for (const field of MESSAGE_CONTENT_FIELDS) delete fields[field];
}

export function stripAgentMessageContent<T extends Record<string, unknown>>(entry: T): T {
  const next = { ...entry };
  removeMessageContentFields(next);

  const attributes = (next as Record<string, unknown>).attributes;
  if (isObject(attributes)) {
    const safeAttributes: Record<string, unknown> = { ...attributes };
    removeMessageContentFields(safeAttributes);
    for (const field of ['_cinput', '_ctext', '_ccontent', '_cthinking']) delete safeAttributes[field];
    (next as Record<string, unknown>).attributes = safeAttributes;
  }

  return next;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only visit message envelopes and their parts. Tool arguments, results and text are opaque.
function filterMessages(items: unknown[], system: boolean, tools: boolean, nested = false): unknown[] {
  return items.flatMap(item => {
    if (!isObject(item)) return [item];
    if (!system && (item.role === 'system' || item.role === 'developer')) return [];
    if (tools) return [item];
    if (item.type === 'tool_definition' || item.type === 'additional_tools') return [];
    const copy = { ...item };
    delete copy.tools;
    delete copy.tool_definitions;
    delete copy.additional_tools;
    if (copy.type === 'tool-addition') delete copy.tool;
    if (!nested) {
      for (const key of ['parts', 'content']) {
        if (Array.isArray(item[key])) copy[key] = filterMessages(item[key], system, tools, true);
      }
    }
    return [copy];
  });
}

function filterRequestContext(fields: Record<string, unknown>, system: boolean, tools: boolean): void {
  if (!system) {
    delete fields['gen_ai.system_instructions'];
    delete fields.system_instructions;
  }
  if (!tools) {
    delete fields['gen_ai.tool.definitions'];
    delete fields['agent.cursor.tool_definitions_source'];
    delete fields['agent.cursor.tool_definitions_complete'];
    delete fields['tool.definitions'];
    delete fields['agent.codex.tool_definitions_source'];
  }
  for (const key of MESSAGE_FIELDS) {
    const messages = fields[key];
    if (Array.isArray(messages)) fields[key] = filterMessages(messages, system, tools);
  }
}

export function applyAgentContentPolicy(
  entry: AgentActivityEntry,
  config: AgentsConfig,
): AgentActivityEntry {
  const { agentConfig, agentId } = resolveAgentConfig(entry, config);
  const normalized = normalizeGuardrailEntry(entry);
  // A legacy Hermes alias must not re-enable fields disabled on the plugin.
  const plugin = agentId === 'hermes' ? config['hermes-agent'] : undefined;
  if (!agentConfig.captureMessageContent || plugin?.captureMessageContent === false) {
    return stripAgentMessageContent(normalized);
  }
  const system = agentConfig.captureSystemInstructions !== false && plugin?.captureSystemInstructions !== false;
  const tools = agentConfig.captureToolDefinitions !== false && plugin?.captureToolDefinitions !== false;
  if (system && tools) return normalized;
  filterRequestContext(normalized, system, tools);
  if (isObject(normalized.attributes)) filterRequestContext(normalized.attributes, system, tools);
  return normalized;
}
