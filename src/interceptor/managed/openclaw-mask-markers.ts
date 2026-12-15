import { createHash, randomUUID } from 'node:crypto';
import type { HookRequest } from '../types.js';
import type { MaskedToolResponse } from './mask-tool-response.js';

type Payload = NonNullable<MaskedToolResponse['payload']>;

function owner(request: HookRequest, call: string | undefined, output: Record<string, unknown>) {
  const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim() ? request.sessionId : undefined;
  const sessionKey = typeof request.sessionKey === 'string' && request.sessionKey.trim() ? request.sessionKey : undefined;
  if (typeof call !== 'string' || !call.trim() || (!sessionId && !sessionKey)) return;
  // With a session ID either hook can omit the key, but two known keys must agree.
  const digest = createHash('sha256').update(JSON.stringify([
    sessionId, sessionId ? undefined : sessionKey, call, { content: output.content, details: output.details },
  ])).digest('hex');
  const keyHash = sessionId && sessionKey ? createHash('sha256').update(JSON.stringify(sessionKey)).digest('hex') : undefined;
  return { digest, keyHash };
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
  private readonly entries = new Map<string, { digest: string; keyHash?: string; payload: Payload; expires: number }>();
  private bytes = 0;

  remember(request: HookRequest, result: unknown, payload: Payload | undefined): string | undefined {
    if (!payload?.markers.length || !result || typeof result !== 'object') return;
    const output = result as Record<string, unknown>;
    if (!Array.isArray(output.content)) return;
    const identity = owner(request, request.toolUseId, output);
    if (!identity) return;
    // Identical sanitized text can contain different original spans, even on a reused call ID.
    const id = randomUUID();
    this.bytes += payload.markers.byteLength;
    this.entries.set(id, { ...identity, payload, expires: Date.now() + 30_000 });
    while (this.entries.size > 256 || this.bytes > 8 * 1024 * 1024) {
      const [oldest, entry] = this.entries.entries().next().value!;
      this.bytes -= entry.payload.markers.byteLength;
      this.entries.delete(oldest);
    }
    return id;
  }

  lookup(request: HookRequest, length: number): Uint32Array | undefined {
    const entry = request.maskVerificationId && this.entries.get(request.maskVerificationId);
    if (!entry || Date.now() >= entry.expires) return;
    const message = request.toolResponse as Record<string, unknown>;
    if (typeof message?.toolCallId !== 'string' || !Array.isArray(message.content)) return;
    const keys = Object.keys(message);
    if (Object.hasOwn(message, 'details')
      ? keys.at(-2) !== 'content' || keys.at(-1) !== 'details'
      : keys.at(-1) !== 'content') return;
    const identity = owner(request, message.toolCallId, message);
    if (!identity || identity.digest !== entry.digest) return;
    if (identity.keyHash && entry.keyHash && identity.keyHash !== entry.keyHash) return;
    entry.keyHash ??= identity.keyHash;
    return persistedMarkers(entry.payload, length);
  }
}
