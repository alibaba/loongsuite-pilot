export const INTERCEPTOR_CLI_STDOUT_MAX_BYTES: number;
export const MASK_TRANSPORT_BLOCK_REASON: string;
export const MASK_UNAVAILABLE_BLOCK_REASON: string;
export const MASK_INCOMPLETE_BLOCK_REASON: string;
export function isMaskBlockReason(reason: unknown): boolean;
export function hasMaskedOpenClawProtocolFields(original: unknown, sanitized: unknown): boolean;
export function fitsMaskTransport(body: unknown): boolean;
export function openClawMaskResult(request: {
  toolResponse?: unknown;
  toolUseId?: string;
  toolName?: string;
  raw?: Record<string, unknown>;
}, sanitized: unknown): Record<string, unknown>;
