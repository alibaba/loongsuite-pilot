// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE_ID = /^[a-f0-9]{32}$/;
const MAX_PAYLOAD = 64 * 1024;

try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PAYLOAD) break;
    chunks.push(chunk);
  }
  if (size > MAX_PAYLOAD) throw new Error('oversized notification');
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const { session_id: session, generation_id: request, transcript_path: index } = payload;
  if (payload.hook_event_name !== 'Stop' || payload.agent_type !== 'craft'
    || typeof request !== 'string' || !FILE_ID.test(request)
    || typeof session !== 'string' || !FILE_ID.test(session)
    || typeof index !== 'string' || !path.isAbsolute(index) || index.length > 4096) throw new Error('not an IDE Stop');

  // CodeBuddy Code (CLI) shares the settings file. Only the observed Craft
  // IDE history layout is a source of wakeups; never open a path from stdin.
  const source = path.join(os.homedir(), 'Library', 'Application Support', 'CodeBuddyExtension', 'Data');
  const segments = path.relative(source, index).split(path.sep);
  const [account, product, owner, history, workspace, conversation, file] = segments;
  if (segments.length !== 7 || !FILE_ID.test(account) || product !== 'CodeBuddyIDE' || owner !== account
    || history !== 'history' || !WORKSPACE_ID.test(workspace) || conversation !== session || file !== 'index.json') {
    throw new Error('foreign transcript layout');
  }
  const root = process.env.LOONGSUITE_PILOT_DATA_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error('missing install root');
  const dir = path.join(root, 'state', 'codebuddy-ide', 'wakeups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('invalid wakeup directory');

  // Only a bounded, replaceable wakeup hint: no prompt, tool payload, token,
  // or completion is journalled here. Collisions are covered by native polling.
  const slot = createHash('sha256').update(JSON.stringify([account, workspace, session, request])).digest('hex').slice(0, 2);
  const temporary = path.join(dir, `.wakeup-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify({ schema: 1, account, workspace, session, request, at: Date.now() }), {
      mode: 0o600, flag: 'wx',
    });
    fs.renameSync(temporary, path.join(dir, `${slot}.json`));
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* not present after publish */ }
  }
} catch { /* A wakeup never changes the CodeBuddy execution. */ }
