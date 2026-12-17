// Both names describe the same counter. An explicit zero must win over the alias.
export function readCacheCreationTokens(raw, allowNumericStrings = false) {
  for (const value of [raw.cache_creation_input_tokens, raw.cache_write_input_tokens]) {
    const count = allowNumericStrings && typeof value === 'string' && value.trim() ? Number(value) : value;
    if (Number.isFinite(count)) return count;
  }
  return 0;
}
