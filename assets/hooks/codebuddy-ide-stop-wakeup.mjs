// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// IDE 5.x preserves interior dots when encoding workspace paths. Only
// accept a single project component, never "." or "..".
const PROJECT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,254}$/;
const WORKSPACE_ID = /^[a-f0-9]{32}$/;
const MAX_PAYLOAD = 64 * 1024;
const ROUTE_IDS = { cn: 'codebuddy-ide', intl: 'codebuddy-ide-intl' };

/** ps comm on macOS is the executable path, not the shell command line.
 * Select only the nearest matching IDE in this Hook's actual parent chain. */
export function codeBuddyEditionFromParents(rows, startPid) {
  const processes = new Map();
  for (const row of rows.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
    if (m) processes.set(Number(m[1]), { parent: Number(m[2]), executable: m[3] });
  }
  let pid = startPid;
  for (let hops = 0; pid > 1 && hops < 12; hops++) {
    const process = processes.get(pid);
    if (!process) return undefined;
    const app = process.executable.startsWith('/') && /\/(CodeBuddy(?: CN)?)\.app\/Contents\/(.+)$/.exec(process.executable);
    if (app) {
      const name = app[1];
      if (app[2] === 'MacOS/Electron' || app[2] === `Frameworks/${name} Helper (Plugin).app/Contents/MacOS/${name} Helper (Plugin)`
        || app[2] === `Frameworks/${name} Helper.app/Contents/MacOS/${name} Helper`) {
        return name === 'CodeBuddy CN' ? 'cn' : 'intl';
      }
    }
    pid = process.parent;
  }
  return undefined;
}

function detectEdition() {
  if (process.platform !== 'darwin') return undefined;
  try {
    const snapshot = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm='], {
      encoding: 'utf8', timeout: 350, maxBuffer: 256 * 1024, env: { LC_ALL: 'C' },
    });
    return codeBuddyEditionFromParents(snapshot, process.ppid);
  } catch { return undefined; }
}

function routeAllowed(root, edition) {
  const policy = path.join(root, 'state', 'codebuddy-ide', 'routes.json');
  const stat = fs.lstatSync(policy);
  if (!stat.isFile() || stat.size > 1024) return false;
  const routes = JSON.parse(fs.readFileSync(policy, 'utf8'));
  return routes?.schema === 1 && routes[edition] === true;
}

export function saveCodeBuddyWakeup(payload, { root, home, edition }) {
  const { session_id: session, generation_id: request, transcript_path: index, hook_event_name: event } = payload ?? {};
  if (typeof request !== 'string' || !FILE_ID.test(request)
    || typeof session !== 'string' || !FILE_ID.test(session)
    || typeof index !== 'string' || !path.isAbsolute(index) || index.length > 4096
    || (event !== 'Stop' && event !== 'UserPromptSubmit')
    || typeof root !== 'string' || !path.isAbsolute(root)) return false;

  let note;
  let identity;
  if (payload.client === 'CodeBuddyIDE' && payload.agent_type === 'cli') {
    // A native CLI rollout and an IDE 5.x rollout can live in the same dir.
    const [project, file, ...extra] = path.relative(path.join(home, '.codebuddy', 'projects'), index).split(path.sep);
    if (extra.length || !PROJECT.test(project) || file !== `${session}.jsonl`) return false;
    note = { project, session, request, stop: event === 'Stop' };
    identity = [project, session, request];
  } else if (payload.agent_type === 'craft' && (payload.client === undefined || payload.client === 'CodeBuddyIDE')) {
    const data = path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data');
    const parts = path.relative(data, index).split(path.sep);
    const [account, product, owner, history, workspace, conversation, file] = parts;
    if (parts.length !== 7 || !FILE_ID.test(account) || product !== 'CodeBuddyIDE' || owner !== account
      || history !== 'history' || !WORKSPACE_ID.test(workspace) || conversation !== session || file !== 'index.json') return false;
    note = { account, workspace, session, request };
    identity = [account, workspace, session, request];
  } else return false;

  edition ??= detectEdition();
  if (!Object.hasOwn(ROUTE_IDS, edition) || !routeAllowed(root, edition)) return false;
  const dir = path.join(root, 'state', ROUTE_IDS[edition], 'wakeups');
  const name = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) return false;
  const temporary = path.join(dir, `.wakeup-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify({ schema: 3, edition, ...note, at: Date.now() }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, path.join(dir, `${name}.json`));
    return true;
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* not present after publish */ }
  }
}

async function run() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PAYLOAD) break;
    chunks.push(chunk);
  }
  if (size > MAX_PAYLOAD) return;
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  saveCodeBuddyWakeup(payload, { root: process.env.LOONGSUITE_PILOT_DATA_DIR, home: os.homedir() });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch(() => { /* A wakeup never changes the CodeBuddy execution. */ });
}
