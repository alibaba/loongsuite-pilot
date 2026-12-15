import { createHash } from 'node:crypto';
import type { HookRequest } from '../types.js';
import type { MaskedToolResponse } from './mask-tool-response.js';

type Payload = NonNullable<MaskedToolResponse['payload']>;

/** Only the daemon can attest to which spans it inserted. Never accept offsets from a hook. */
function payloadKey(session: string | undefined, call: string, output: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([session, call, output.content, output.details])).digest('hex');
}

export function persistedMarkers(payload: Payload | undefined, length: number): Uint32Array {
  if (!payload?.markers.length) return new Uint32Array();
  // The host restores identity fields ahead of the previously sanitized content and details.
  const prefix = length - payload.length;
  if (prefix < 0) throw new Error('invalid persisted mask offsets');
  return payload.markers.map(index => index + prefix);
}

/** Scoped to one rule generation. Mirror the plugin's short-lived middleware-to-persist cache,
 * retaining only digests and offsets, never message content. */
export class OpenClawMaskMarkers {
  private readonly entries = new Map<string, { payload: Payload; expires: number }>();
  private bytes = 0;

  remember(request: HookRequest, result: unknown, payload: Payload | undefined): void {
    if (!request.toolUseId || !payload?.markers.length || !result || typeof result !== 'object') return;
    const output = result as Record<string, unknown>;
    if (!Array.isArray(output.content)) return;
    const key = payloadKey(request.sessionId, request.toolUseId, output);
    const existing = this.entries.get(key);
    if (existing) {
      this.bytes -= existing.payload.markers.byteLength;
      this.entries.delete(key);
    }
    this.bytes += payload.markers.byteLength;
    this.entries.set(key, { payload, expires: Date.now() + 30_000 });
    while (this.entries.size > 256 || this.bytes > 8 * 1024 * 1024) {
      const [oldest, entry] = this.entries.entries().next().value!;
      this.bytes -= entry.payload.markers.byteLength;
      this.entries.delete(oldest);
    }
  }

  lookup(request: HookRequest, length: number): Uint32Array | undefined {
    const message = request.toolResponse as Record<string, unknown>;
    if (typeof message?.toolCallId !== 'string' || !Array.isArray(message.content)) return;
    const keys = Object.keys(message);
    if (Object.hasOwn(message, 'details')
      ? keys.at(-2) !== 'content' || keys.at(-1) !== 'details'
      : keys.at(-1) !== 'content') return;
    const entry = this.entries.get(payloadKey(request.sessionId, message.toolCallId, message));
    if (!entry || Date.now() >= entry.expires) return;
    return persistedMarkers(entry.payload, length);
  }
}
