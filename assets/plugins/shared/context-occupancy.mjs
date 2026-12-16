/**
 * Call only with a runtime observation for this response. In particular,
 * prompt usage and cumulative billing counters aren't active context.
 * Native percentages must be explicitly identified by the adapter.
 */
export function responseContextFields({ windowSize, tokensUsed, percent }) {
  const fields = {};
  const knownWindow = Number.isSafeInteger(windowSize) && windowSize > 0;
  const knownTokens = Number.isSafeInteger(tokensUsed) && tokensUsed >= 0;
  if (knownWindow) fields['gen_ai.context.window_size'] = windowSize;
  if (knownTokens) fields['gen_ai.context.tokens_used'] = tokensUsed;
  if (Number.isFinite(percent) && percent >= 0 && percent <= 100) {
    fields['gen_ai.context.window_utilization'] = percent / 100;
  } else if (knownWindow && knownTokens) {
    fields['gen_ai.context.window_utilization'] = tokensUsed / windowSize;
  }
  return fields;
}
