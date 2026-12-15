export function responseContextFields(observation: {
  windowSize?: unknown;
  tokensUsed?: unknown;
  percent?: unknown;
}): {
  'gen_ai.context.window_size'?: number;
  'gen_ai.context.tokens_used'?: number;
  'gen_ai.context.window_utilization'?: number;
};
