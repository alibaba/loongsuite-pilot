// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

// Only process-wide operations emitted by Qoder before the first ACP session opens.
export const startupPhases = new Map([
  ['run.first_session', { name: 'open_first_session' }],
  ['main.command_tree', { name: 'build_command_tree', parent: 'run.first_session' }],
  ['command_tree.external_registry', { name: 'check_command_registry', parent: 'main.command_tree' }],
  ['main.create_framework', { name: 'create_framework', parent: 'run.first_session' }],
  ['builtin_plugins.initialize', { name: 'initialize_builtin_plugins', parent: 'run.first_session' }],
  ['sites.resources.materialize', { name: 'materialize_site_resources', parent: 'builtin_plugins.initialize' }],
]);

export function parseQoderStartup(log, sessionId, pid, runStart) {
  const pending = new Map();
  const phases = [];
  let owner;
  const blocks = /^(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)) INFO +debug\.message \[startup-trace\] (?:step=([\w.]+) state=(started|finished)|milestone=(session_opened)) \{\r?\n((?:  [^\r\n]*\r?\n){1,24})\}/gm;
  for (const [, iso, step, state, milestone, fields] of log.matchAll(blocks)) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) continue;
    if (milestone) {
      owner = /^  scope: '([^']+)'/m.exec(fields)?.[1];
      if (runStart > 0 && runStart < ts) phases.push({ step: 'run.first_session', start: runStart, end: ts, status: 'resolved' });
      break;
    }
    if (!startupPhases.has(step) || !/^  is_main_thread: true\b/m.test(fields)
      || Number(/^  pid: (\d+)/m.exec(fields)?.[1]) !== pid) continue;
    const id = /^  observation_id: (\d+)/m.exec(fields)?.[1];
    if (!id) continue;
    if (state === 'started') {
      pending.set(id, { step, start: ts });
    } else {
      const begin = pending.get(id);
      pending.delete(id);
      if (begin?.step !== step || ts <= begin.start) continue;
      const status = /^  status: '(resolved|rejected)'/m.exec(fields)?.[1];
      if (status) phases.push({ ...begin, end: ts, status });
    }
  }
  if (owner !== sessionId) return [];
  const root = phases.find(p => p.step === 'run.first_session');
  return root ? phases.filter(p => p.start >= root.start && p.end <= root.end) : [];
}

function readPrefix(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return '';
    const buf = Buffer.alloc(Math.min(stat.size, limit));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function readQoderStartup(transcript, sessionId, configDir) {
  if (typeof transcript !== 'string' || typeof sessionId !== 'string' || !/^[a-z\d-]{1,80}$/i.test(sessionId) || path.basename(transcript) !== sessionId + '.jsonl') return [];
  const project = path.dirname(transcript);
  if (path.basename(path.dirname(project)) !== 'projects') return [];
  for (const home of new Set([configDir, path.dirname(path.dirname(project))])) {
    if (!home || !path.isAbsolute(home)) continue;
    try {
      const logs = path.join(home, 'logs');
      const segments = path.join(logs, 'sessions', path.basename(project), sessionId, 'segments');
      const files = fs.readdirSync(segments, { withFileTypes: true })
        .filter(f => f.isFile() && f.name.endsWith('.jsonl'));
      if (files.length !== 1) continue; // Resumed or ambiguous process.
      const run = files[0].name.slice(0, -6);
      const match = /^[\w.+-]{1,120}-p(\d+)$/.exec(run);
      if (!match) continue;
      const runDir = path.join(logs, 'runs', run);
      const pid = Number(match[1]);
      const manifest = JSON.parse(readPrefix(path.join(runDir, 'manifest.json'), 64 * 1024));
      if (manifest.run_id !== run || manifest.pid !== pid || manifest.process_role !== 'main') continue;
      // A long conversation may have a large run log. Only its startup prefix is needed.
      const log = readPrefix(path.join(runDir, 'qodercli.log'), 1024 * 1024);
      const phases = parseQoderStartup(log, sessionId, pid, Date.parse(manifest.started_at));
      if (phases.length) return phases;
    } catch {
      // Native logs are optional across CLI versions and may have been rotated.
    }
  }
  return [];
}
