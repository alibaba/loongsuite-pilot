export const INTERCEPTOR_CLI_STDOUT_MAX_BYTES: number;
export const REDACT_TRANSPORT_BLOCK_REASON: string;
export const REDACT_UNAVAILABLE_BLOCK_REASON: string;
export const REDACT_INCOMPLETE_BLOCK_REASON: string;
export function isRedactBlockReason(reason: unknown): boolean;
export function fitsRedactTransport(body: unknown): boolean;
export function openClawRedactResult(request: {
  toolResponse?: unknown;
  toolUseId?: string;
  toolName?: string;
  raw?: Record<string, unknown>;
}, sanitized: unknown): Record<string, unknown>;
