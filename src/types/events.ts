import { ClientType } from './client-type.js';

export enum ActionType {
  Create = 'create',
  Edit = 'edit',
  Delete = 'delete',
  Read = 'read',
  Search = 'search',
  Execute = 'execute',
  Browse = 'browse',
  Other = 'other',
}

export type AgentEventName =
  | 'llm.request'
  | 'llm.response'
  | 'tool.call'
  | 'tool.result'
  | 'gen_ai.model.request'
  | 'gen_ai.model.response'
  | 'gen_ai.tool.call'
  | 'gen_ai.tool.result'
  | 'gen_ai.agent.invoke'
  | 'gen_ai.agent.result'
  | 'gen_ai.context.compress.start'
  | 'gen_ai.context.compress'
  | 'skill.use'
  | 'tool.approve'
  | 'agent.input'
  | 'other';

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Unified AI agent event — the normalized event_t-compatible format shared by inputs.
 *
 * The dotted keys intentionally mirror the SLS wide-table schema so serialization can
 * preserve column names without another projection layer.
 */
export interface AgentActivityEntry {
  [key: string]: JsonValue | undefined;

  time_unix_nano: string;
  observed_time_unix_nano?: string;
  'event.id': string;
  'user.id': string;
  'user.name'?: string;
  'user.email'?: string;
  'event.name': AgentEventName;
  trace_id?: string;
  span_id?: string;
  parent_span_id?: string;
  'host.name'?: string;
  'host.ip'?: string;
  'service.name'?: string;
  'gen_ai.session.id': string;
  'gen_ai.turn.id'?: string;
  'gen_ai.step.id'?: string;
  'gen_ai.turn.start'?: boolean;
  'gen_ai.turn.end'?: boolean;
  'gen_ai.response.id'?: string;
  'gen_ai.agent.type': string;
  'gen_ai.agent.id'?: string;
  /** Upstream Agent identity when observed; this is not a session join key. */
  'gen_ai.agent.parent.id'?: string;
  /** The directly interacting Agent, e.g. the target of an invoke. */
  'gen_ai.agent.peer.id'?: string;
  /** Outgoing delegation described by this event. Stable across replay. */
  'gen_ai.agent.invocation.id'?: string;
  /** Incoming delegation for this event's work, independently of outgoing calls. */
  'gen_ai.agent.parent.invocation.id'?: string;
  'gen_ai.agent.name'?: string;
  'gen_ai.agent.description'?: string;
  'gen_ai.data_source.id'?: string;
  /** Required except for explicitly scoped Agent-only turn observations. */
  'gen_ai.provider.name'?: string;
  /** The source observes turn boundaries/input, not model or tool invocations. */
  'loongsuite.observation.scope'?: 'agent_turn';
  'gen_ai.request.id'?: string;
  /** HTTP response status captured at the model transport boundary. */
  'http.response.status_code'?: number;
  'gen_ai.request.model'?: string;
  'gen_ai.response.model'?: string;
  'gen_ai.response.finish_reasons'?: string[];
  /** Request-to-first-native-output latency in nanoseconds. */
  'gen_ai.response.time_to_first_token'?: number;
  'gen_ai.usage.input_tokens'?: number;
  'gen_ai.usage.output_tokens'?: number;
  'gen_ai.usage.cache_read.input_tokens'?: number;
  'gen_ai.usage.cache_creation.input_tokens'?: number;
  'gen_ai.usage.total_tokens'?: number;
  'gen_ai.usage.input_cost'?: number;
  'gen_ai.usage.output_cost'?: number;
  'gen_ai.usage.cache_read.input_cost'?: number;
  'gen_ai.usage.cache_creation.input_cost'?: number;
  'gen_ai.usage.total_cost'?: number;
  'gen_ai.context.window_size'?: number;
  /** Active context immediately after this model response, before later input or compaction. */
  'gen_ai.context.tokens_used'?: number;
  /** Post-response fraction of the effective context window (0.65 means 65%). */
  'gen_ai.context.window_utilization'?: number;
  'gen_ai.conversation.compacted'?: boolean;
  'gen_ai.context.tokens_before'?: number;
  'gen_ai.context.tokens_after'?: number;
  'gen_ai.context.compression_ratio'?: number;
  /** Installed plaintext summary, subject to the same policy as model messages. */
  'gen_ai.context.summary'?: string;
  'gen_ai.context.summary_truncated'?: boolean;
  /** POC lifecycle fields pending semantic-convention review. */
  'gen_ai.context.compress.id'?: string;
  'gen_ai.context.compress.status'?: 'success' | 'error' | 'cancelled' | 'skipped';
  /** Elapsed source operation time in seconds. */
  'gen_ai.context.compress.duration'?: number;
  'gen_ai.context.compress.start_time_unix_nano'?: string;
  'gen_ai.context.compress.standalone'?: boolean;
  'gen_ai.context.counting.method'?: string;
  'gen_ai.context.counting.scope'?: string;
  'gen_ai.input.messages_hash'?: string;
  'gen_ai.input.messages_delta'?: JsonValue;
  'gen_ai.input.messages'?: JsonValue;
  'gen_ai.input.multimodal_metadata'?: JsonValue;
  'gen_ai.input.multimodal_metadata_delta'?: JsonValue;
  'gen_ai.output.messages'?: JsonValue;
  'gen_ai.output.multimodal_metadata'?: JsonValue;
  'gen_ai.tool.name'?: string;
  'gen_ai.tool.call.id'?: string;
  'gen_ai.tool.call.exec.id'?: string;
  'gen_ai.tool.call.arguments'?: JsonValue;
  'gen_ai.tool.call.result'?: JsonValue;
  'gen_ai.tool.call.duration'?: number;
  /** Host-observed guardrail verdict for this tool phase. */
  'gen_ai.guardrail.triggered'?: boolean;
  /** Final action, including successful tool-result masking. */
  'gen_ai.guardrail.action'?: 'block' | 'log' | 'allow' | 'mask';
  'gen_ai.guardrail.fail_open'?: boolean;
  /** Final blocking rule, first successful mask, or first audit match. */
  'gen_ai.guardrail.rule_id'?: string;
  /** `rules[].version` from the managed document. */
  'gen_ai.guardrail.rule_version'?: string;
  'agent.workbuddy.usage.credit'?: number;
  'tool.result.status'?: string;
  /** Grok execution evidence used to associate a tool declaration with its result. */
  'loongsuite.grok.match.strategy'?: 'id' | 'name_order' | 'unmatched';
  /** Grok clock selected for the event after transcript/updates/unified fusion. */
  'loongsuite.grok.timing.source'?: 'unified' | 'updates' | 'hook';
  'gen_ai.skill.name'?: string;
  'gen_ai.skill.id'?: string;
  'gen_ai.skill.description'?: string;
  'gen_ai.skill.version'?: string;
  /**
   * 模型的 system instructions（MessagePart[] 数组形式）。不同 Agent 从各自真实的
   * transcript、Hook 或 provider 请求中采集；未暴露时不应根据普通会话消息推断。
   */
  'gen_ai.system_instructions'?: JsonValue;
  /**
   * 模型可用的工具定义集合（FunctionToolDefinition[] 数组形式）。不同 Agent 从各自真实的
   * 模型请求、Hook 或 transcript 工具快照中采集；未暴露完整定义时不应根据 tool.call 反推。
   */
  'gen_ai.tool.definitions'?: JsonValue;
  /** Canonical repository identity for source attribution, e.g. sls/loongsuite-pilot. */
  'git.repo'?: string;
  /** Current branch when observed at collection time. */
  'git.branch'?: string;
  /** Filesystem top-level of the Git repository used to infer Git metadata. */
  'git.repo_root'?: string;
  /** Git hosting domain (e.g. github.com, gitlab.com). */
  'git.domain'?: string;
  /** Selected workspace root for path normalization/repo attribution. */
  'workspace.current_root'?: string;
  /** Absolute working directory the agent ran in (process cwd), independent of git. */
  'workspace.path'?: string;
  /** Internal canonical source path used for workspace policy on journal replay. */
  'agent.trajectory.source.path'?: string;
  'error.type'?: string;
  'error.message'?: string;
  /** Dynamic OTLP resource attributes emitted by hook processors. */
  resourceAttributes?: { [key: string]: JsonValue };
}

/**
 * Raw code generation event emitted by IDE-level inputs before normalization.
 */
export interface CodeGenerationEvent {
  agentType: ClientType;
  filePath: string;
  actionType: ActionType;
  content?: string;
  diff?: string;
  sourceTimestamp: number;
  rawData: Record<string, unknown>;
}

/**
 * Session-level record for model calls, tool calls, messages etc.
 */
export interface SessionRecord {
  sessionId: string;
  agentType: ClientType;
  requestId?: string;
  model?: string;
  provider?: string;
  role?: string;
  toolCalls?: ToolCallRecord[];
  messages?: MessageRecord[];
  usage?: TokenUsage;
  startedAt: number;
  endedAt?: number;
}

export interface ToolCallRecord {
  toolName: string;
  parameters?: Record<string, unknown>;
  result?: string;
  status: 'success' | 'failure' | 'pending';
  durationMs?: number;
}

export interface MessageRecord {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  items?: MessageItem[];
}

export interface MessageItem {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result';
  content: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Serialized SLS-friendly flat object for reporting.
 */
export type SerializedLogEntry = Record<string, string>;

/**
 * Git hook event from post-commit / pre-push hooks.
 */
export interface GitHookEvent {
  eventType: 'post-commit' | 'pre-push';
  repoRoot: string;
  commitHash: string;
  branchName: string;
  changedFiles: string[];
  timestamp: number;
}
