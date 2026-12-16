/** Shared by the native plugin and bundled hook CLI. Includes the final newline. */
export const INTERCEPTOR_CLI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
export const MASK_TRANSPORT_BLOCK_REASON = 'Masked tool result exceeds the transport limit; blocked by security policy';
export const MASK_UNAVAILABLE_BLOCK_REASON = 'Masking is unavailable for this hook; blocked by security policy';
export const MASK_INCOMPLETE_BLOCK_REASON = 'Masking could not safely replace the matched content; blocked by security policy';
export function isMaskBlockReason(reason) {
  return [MASK_TRANSPORT_BLOCK_REASON, MASK_UNAVAILABLE_BLOCK_REASON, MASK_INCOMPLETE_BLOCK_REASON].includes(reason);
}

const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
const clone = value => JSON.parse(JSON.stringify(value));

/** Image bytes and content discriminators cannot accept a text replacement. */
export function hasMaskedOpenClawProtocolFields(original, sanitized) {
  const blocks = original?.content;
  if (!Array.isArray(blocks)) return false;
  const output = sanitized?.content;
  if (!Array.isArray(output) || blocks.length !== output.length) return true;
  return blocks.some((block, index) => {
    const next = output[index];
    if (block?.type !== next?.type) return true;
    if (block?.type === 'image') return block.mimeType !== next.mimeType || block.data !== next.data;
    return block?.type === 'text' && block.textSignature !== next.textSignature;
  });
}

/** Check serialized UTF-8 bytes, including JSON escapes, envelope and newline. */
export function fitsMaskTransport(body) {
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

export function openClawMaskResult(request, sanitized) {
  const output = isRecord(sanitized) ? clone(sanitized) : {
    content: [{ type: 'text', text: typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized) }],
  };
  return request.raw?.openclaw_hook === 'tool_result_middleware'
    ? { result: output } : { message: persistedMessage(request, output) };
}
