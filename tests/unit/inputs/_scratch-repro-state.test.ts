import { describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../../../src/checkpoints/state-store.js';
import { CodeBuddyRolloutInput } from '../../../src/inputs/codebuddy/codebuddy-rollout-input.js';

const SESSION = '01a23fb7-9f34-7e77-b40c-14f07bbfb4e5';
const REAL_STATE = 'C:/Users/XMGLB-WANGZHAN/.loongsuite-pilot/logs/input-state.json';
const REAL_PROJ = 'C:/Users/XMGLB-WANGZHAN/.codebuddy/projects/c-Users-XMGLB-WANGZHAN';
const collectOf = (input: CodeBuddyRolloutInput) =>
  (input as unknown as { collect(): Promise<Array<Record<string, unknown>>> }).collect();

describe('REPRO daemon collect with real state (poisoned id stripped)', () => {
  it('collects the incident turn after the processed entry is stripped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repro-real-'));
    try {
      const projDir = join(root, 'projects', 'c-Users-XMGLB-WANGZHAN');
      mkdirSync(join(projDir, SESSION, 'subagents'), { recursive: true });
      writeFileSync(join(projDir, `${SESSION}.jsonl`), readFileSync(join(REAL_PROJ, `${SESSION}.jsonl`), 'utf8'));
      cpSync(join(REAL_PROJ, SESSION, 'subagents'), join(projDir, SESSION, 'subagents'), { recursive: true });
      // same mtimes as production (file quiet since 11:17)
      const stat = statSync(join(REAL_PROJ, `${SESSION}.jsonl`));
      utimesSync(join(projDir, `${SESSION}.jsonl`), stat.atime, stat.mtime);

      const realState = JSON.parse(readFileSync(REAL_STATE, 'utf8'));
      const store = new StateStore(join(root, 'state.json'));
      store.update('codebuddy', realState['codebuddy']);
      const rolloutState = JSON.parse(JSON.stringify(realState['codebuddy-rollout']));
      const proc = rolloutState.extra.codebuddyRolloutProcessed[SESSION] as string[];
      rolloutState.extra.codebuddyRolloutProcessed[SESSION] = proc.filter(id => !id.includes('01a24e7bb6'));
      console.log('seeded processed:', JSON.stringify(rolloutState.extra.codebuddyRolloutProcessed[SESSION]));
      store.update('codebuddy-rollout', rolloutState);

      const input = new CodeBuddyRolloutInput({ stateStore: store, rolloutRoot: join(root, 'projects') });
      const entries = await collectOf(input);
      const incident = entries.filter(e => e['gen_ai.turn.id'] === '01a24e7bb6917f7fa58bd18319523479');
      console.log('collect entries =', entries.length,
        '| incident turn =', incident.length,
        '| responses =', incident.filter(e => e['event.name'] === 'llm.response').length,
        '| usage =', incident.filter(e => e['gen_ai.usage.input_tokens'] !== undefined).length,
        '| tool.call =', incident.filter(e => e['event.name'] === 'tool.call').length,
        '| cancelled =', incident.filter(e => (e['gen_ai.response.finish_reasons'] || []).includes('cancelled')).length);
      expect(incident.length).toBeGreaterThanOrEqual(20);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
