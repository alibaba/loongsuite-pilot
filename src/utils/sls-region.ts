/** Validate a regional SLS identifier without maintaining a region allowlist. */
export function normalizeSlsRegion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const region = value.trim();
  return /^[a-z]{2,}(?:-[a-z0-9]+)+$/.test(region) ? region : undefined;
}
