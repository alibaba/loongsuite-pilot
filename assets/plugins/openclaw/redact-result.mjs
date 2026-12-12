/** Shared by the native plugin and bundled hook CLI. Includes the final newline. */
export const INTERCEPTOR_CLI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
export const REDACT_TRANSPORT_BLOCK_REASON = 'Redacted tool result exceeds the transport limit; blocked by security policy';
export const REDACT_UNAVAILABLE_BLOCK_REASON = 'Redaction is unavailable for this hook; blocked by security policy';
export const REDACT_INCOMPLETE_BLOCK_REASON = 'Redaction could not safely replace the matched content; blocked by security policy';
export function isRedactBlockReason(reason) {
  return [REDACT_TRANSPORT_BLOCK_REASON, REDACT_UNAVAILABLE_BLOCK_REASON, REDACT_INCOMPLETE_BLOCK_REASON].includes(reason);
}

const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
const clone = value => JSON.parse(JSON.stringify(value));

/** Check serialized UTF-8 bytes, including JSON escapes, envelope and newline. */
export function fitsRedactTransport(body) {
  return Buffer.byteLength(`${JSON.stringify(body)}\n`, 'utf8') <= INTERCEPTOR_CLI_STDOUT_MAX_BYTES;
}

/** Keep the current AgentMessage identity; never merge its original payload back. */
function persistedMessage(request, output) {
  const original = isRecord(request.toolResponse) ? request.toolResponse : {};
  const envelope = { role: typeof original.role === 'string' ? original.role : 'toolResult' };
  for (const key of ['toolCallId', 'toolName']) {
    const value = original[key] ?? (key === 'toolCallId' ? request.toolUseId : request.toolName);
    if (typeof value === 'string') envelope[key] = value;
  }
  if (typeof original.timestamp === 'number') envelope.timestamp = original.timestamp;
  if (typeof original.isError === 'boolean') envelope.isError = original.isError;
  return {
    ...envelope,
    content: Array.isArray(output.content) ? output.content : [],
    ...(Object.hasOwn(output, 'details') ? { details: output.details } : {}),
  };
}

export function openClawRedactResult(request, sanitized) {
  const output = isRecord(sanitized) ? clone(sanitized) : {
    content: [{ type: 'text', text: typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized) }],
  };
  return request.raw?.openclaw_hook === 'tool_result_middleware'
    ? { result: output } : { message: persistedMessage(request, output) };
}
