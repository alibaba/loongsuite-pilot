import { ClientType } from '../../types/index.js';
import type { AgentActivityEntry } from '../../types/index.js';
import { BaseHookInput, type HookInputOptions } from '../base/base-hook-input.js';
import { resolveHome, directoryExists } from '../../utils/fs-utils.js';
import { transformHookRecord } from '../base/hook-record-transform.js';
import { DEFAULT_POLL_INTERVAL_MS } from '../../utils/poll-interval.js';
import {
  INVOCATION_ATTRIBUTES_FIELD,
  projectNativeRequestInvocationAttributes,
} from '../../../assets/hooks/shared/invocation-attributes.mjs';

export class OpenCodeLogInput extends BaseHookInput {
  readonly id = 'opencode-log';
  readonly agentType = ClientType.OpenCode;

  constructor(opts?: Partial<HookInputOptions> & { stateStore: HookInputOptions['stateStore'] }) {
    super({
      stateStore: opts!.stateStore,
      logDir: opts?.logDir ?? resolveHome('~/.loongsuite-pilot/logs/opencode'),
      logPrefix: opts?.logPrefix ?? 'opencode',
      pollIntervalMs: opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      historyReplay: opts?.historyReplay ?? {},
    });
  }

  static async checkAvailability(): Promise<boolean> {
    return directoryExists(resolveHome('~/.loongsuite-pilot/logs/opencode'));
  }

  static getWatchPaths(): string[] {
    return [resolveHome('~/.loongsuite-pilot/logs/opencode')];
  }

  protected async transformRecord(
    record: Record<string, unknown>,
  ): Promise<AgentActivityEntry | null> {
    // V1 serializes structured tool payloads into JSON strings; V2 emits
    // native JSON. Preserve their content with one canonical representation.
    const normalized = { ...record };
    const nativeMessageId = normalized['pilot.opencode.user_message_id'];
    delete normalized['pilot.opencode.user_message_id'];
    for (const key of ['gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']) {
      const value = normalized[key];
      if (typeof value !== 'string' || !/^\s*[\[{]/.test(value)) continue;
      try { normalized[key] = JSON.parse(value); } catch { /* Plain/truncated tool text is retained verbatim. */ }
    }
    const entry = await transformHookRecord(normalized, ClientType.OpenCode, 'opencode', {
      nativeRequest: { id: nativeMessageId, format: 'opencode-message', legacyMessageSelector: true },
    });
    const attrs = record[INVOCATION_ATTRIBUTES_FIELD];
    if (entry?.['gen_ai.turn.id'] && record['agent.opencode.collection'] === 'v2' && attrs !== undefined) {
      projectNativeRequestInvocationAttributes(entry, attrs);
    }
    return entry;
  }
}
