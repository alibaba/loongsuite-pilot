/** Default to HTTPS when the endpoint has no scheme. */
export function withDefaultHttps(value: string | undefined): string {
  const endpoint = typeof value === 'string' ? value.trim() : '';
  if (!endpoint) return '';
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(endpoint)?.[0];
  return scheme ? scheme.toLowerCase() + endpoint.slice(scheme.length) : `https://${endpoint}`;
}
