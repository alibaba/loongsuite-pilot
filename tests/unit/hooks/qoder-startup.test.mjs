import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readQoderStartup } from '../../../assets/hooks/shared/qoder-startup.mjs';

const session = '2a5b12dc-cef4-4f0e-862a-5890650fe9f8';
const date = '2026-12-11T12:00:';
const run = '2026-12-11T12-00-00-000+08-00-example-p123';
function step(state, time, observation = 1) {
  return date + time + '+08:00 INFO  debug.message [startup-trace] step=main.command_tree state=' + state
    + ' {\n  observation_id: ' + observation + ',\n  pid: 123,\n  is_main_thread: true,\n  duration_ms: 3000,\n  status: \'resolved\'\n}\n';
}
function ready(id) {
  return date + '05.000+08:00 INFO  debug.message [startup-trace] milestone=session_opened {\n  scope: \'' + id + '\'\n}\n';
}
let root;
function fixture(log) {
  root = mkdtempSync(path.join(os.tmpdir(), 'pilot-qoder-startup-'));
  const segments = path.join(root, 'logs', 'sessions', 'work', session, 'segments');
  const runDir = path.join(root, 'logs', 'runs', run);
  mkdirSync(runDir, { recursive: true });
  mkdirSync(segments, { recursive: true });
  writeFileSync(path.join(segments, run + '.jsonl'), '');
  writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({ run_id: run, pid: 123, process_role: 'main', started_at: date + '00.000+08:00' }));
  writeFileSync(path.join(runDir, 'qodercli.log'), log);
  return { read: () => readQoderStartup(path.join(root, 'projects/work', session + '.jsonl'), session, root), segments };
}
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

describe('native Qoder launch timing', () => {
  it('uses both wall-clock boundaries and requires the exact first session and run', () => {
    const f = fixture(step('started', '01.000') + step('finished', '04.002') + ready(session));
    expect(f.read().map(p => [p.step, p.end - p.start])).toEqual([['main.command_tree', 3002], ['run.first_session', 5000]]);
    writeFileSync(path.join(f.segments, 'resumed-p124.jsonl'), '');
    expect(f.read()).toEqual([]);
  });
  it('does not attach a shared process startup to a later session', () => {
    const f = fixture(step('started', '01.000') + step('finished', '04.000') + ready('other') + ready(session));
    expect(f.read()).toEqual([]);
  });
  it('drops missing, mismatched or zero-length pairs', () => {
    const f = fixture(step('started', '01.000') + step('finished', '02.000', 2)
      + step('finished', '01.000') + ready(session));
    expect(f.read().map(p => p.step)).toEqual(['run.first_session']);
  });
});
