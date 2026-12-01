import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MimoCodeLogInput } from '../../../src/inputs/mimo-code-log/mimo-code-log-input.js';
import { ClientType, type AgentActivityEntry } from '../../../src/types/index.js';
import { MockStateStore } from '../../helpers/mock-state-store.js';
import {
  hasNativeRequestInvocationAttributes,
  nativeInvocationMessageId,
  projectedInvocationAttributeKeys,
} from '../../../assets/hooks/shared/invocation-attributes.mjs';

class TestInput extends MimoCodeLogInput {
  normalize(record: Record<string, unknown>) { return this.transformRecord(record); }
}

describe('MimoCodeLogInput', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mimo-code-input-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('normalizes plugin cwd into canonical workspace and Git fields', async () => {
    const today = new Date();
    const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    await fs.writeFile(path.join(tmpDir, `mimo-code-${date}.jsonl`), `${JSON.stringify({
      time_unix_nano: '1784188800000000000',
      'event.id': 'mimo-event-1',
      'event.name': 'llm.response',
      'gen_ai.session.id': 'mimo-session-1',
      'gen_ai.agent.type': ClientType.MimoCode,
      'agent.mimo-code.cwd': tmpDir,
    })}\n`);

    const input = new MimoCodeLogInput({
      stateStore: new MockStateStore() as never,
      logDir: tmpDir,
      pollIntervalMs: 60_000,
    });
    const entries: AgentActivityEntry[] = [];
    input.on('entries', batch => entries.push(...batch));

    await input.start();
    await input.stop();

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      'event.id': 'mimo-event-1',
      'gen_ai.agent.type': ClientType.MimoCode,
      'agent.mimo-code.cwd': tmpDir,
      'workspace.path': tmpDir,
    });
  });

  it('projects the plugin-observed message ID and never reuses it for the next turn', async () => {
    const input = new TestInput({ stateStore: new MockStateStore() as never, logDir: tmpDir });
    const field = 'pilot.invocation.native_message_id';
    const id = 'msg_g0123456789abcdef0123456789';
    const attributes = { 'memory.user_id': 'tenant:a', 'memory.sampled': true };
    const payload = Buffer.from(JSON.stringify(attributes)).toString('base64url');
    const row = { 'event.name': 'llm.response', 'gen_ai.session.id': 'session-a' };
    const a = await input.normalize({ ...row, [field]: id + '~pilot-v1~' + payload });
    const b = await input.normalize({ ...row, [field]: id });
    const malformed = await input.normalize({ ...row, [field]: id + '~pilot-v1~invalid=' });

    expect(a).toMatchObject(attributes);
    expect(projectedInvocationAttributeKeys(a!)).toEqual(Object.keys(attributes));
    expect(nativeInvocationMessageId(a!)).toBeUndefined();
    expect(JSON.stringify(a)).not.toContain('~pilot-v1~');
    expect(nativeInvocationMessageId(b!)).toBe(id);
    expect(b?.['memory.user_id']).toBeUndefined();
    expect(hasNativeRequestInvocationAttributes(malformed!)).toBe(true);
    expect(projectedInvocationAttributeKeys(malformed!)).toEqual([]);
  });
});
