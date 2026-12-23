import type { AgentConfig, AgentsConfig } from '../types/index.js';
import { multimodalUploadIncludesInput } from '../types/index.js';
import { isMultimodalSupportedAgent } from '../normalization/agent-config.js';

export { isMultimodalSupportedAgent } from '../normalization/agent-config.js';

/** Whether the agent implements a requested upload direction. */
export function isAgentMultimodalEnabled(
  agentId: string | undefined,
  agent: AgentConfig,
): boolean {
  if (!agentId || !isMultimodalSupportedAgent(agentId)) return false;
  if (agent.captureMessageContent === false) return false;
  const mode = agent.multimodal?.uploadMode;
  if (agentId === 'qoder-cn') return !!mode && multimodalUploadIncludesInput(mode);
  return !!mode && mode !== 'none';
}

export function anyAgentMultimodalEnabled(agents: AgentsConfig): boolean {
  return Object.entries(agents).some(([id, cfg]) => isAgentMultimodalEnabled(id, cfg));
}
