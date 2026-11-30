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
  if (typeof request !== 'string' || !FILE_ID.test(request)
    || typeof session !== 'string' || !FILE_ID.test(session)
    || typeof index !== 'string' || !path.isAbsolute(index) || index.length > 4096) throw new Error('not an IDE Stop');

  const root = process.env.LOONGSUITE_PILOT_DATA_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error('missing install root');
  const dir = path.join(root, 'state', 'codebuddy-ide', 'wakeups');
  const publish = (name, notice) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) return;
    const temporary = path.join(dir, `.wakeup-${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify(notice), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, path.join(dir, `${name}.json`));
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* not present after publish */ }
    }
  };

  // IDE 5.x uses the same project rollout layout as CodeBuddy Code. Only an
  // observed IDE Hook admits a request; a filename or native `agent=cli`
  // alone cannot identify which client started it. Capture no prompt text.
  if (payload.client === 'CodeBuddyIDE' && payload.agent_type === 'cli'
    && (payload.hook_event_name === 'UserPromptSubmit' || payload.hook_event_name === 'Stop')) {
    const [project, file, ...extra] = path.relative(path.join(os.homedir(), '.codebuddy', 'projects'), index).split(path.sep);
    if (!extra.length && /^[A-Za-z0-9_-]{1,255}$/.test(project) && file === `${session}.jsonl`) {
      const key = createHash('sha256').update(JSON.stringify([project, session, request])).digest('hex').slice(0, 32);
      publish(key, { schema: 2, project, session, request, at: Date.now(), stop: payload.hook_event_name === 'Stop' });
    }
  }
  if (payload.hook_event_name !== 'Stop' || payload.agent_type !== 'craft') throw new Error('not a Craft Stop');

  // CodeBuddy Code (CLI) shares the settings file. Only the observed Craft
  // IDE history layout is a source of wakeups; never open a path from stdin.
  const source = path.join(os.homedir(), 'Library', 'Application Support', 'CodeBuddyExtension', 'Data');
  const segments = path.relative(source, index).split(path.sep);
  const [account, product, owner, history, workspace, conversation, file] = segments;
  if (segments.length !== 7 || !FILE_ID.test(account) || product !== 'CodeBuddyIDE' || owner !== account
    || history !== 'history' || !WORKSPACE_ID.test(workspace) || conversation !== session || file !== 'index.json') {
    throw new Error('foreign transcript layout');
  }

  // Only a bounded, replaceable wakeup hint: no prompt, tool payload, token,
  // or completion is journalled here. Collisions are covered by native polling.
  const slot = createHash('sha256').update(JSON.stringify([account, workspace, session, request])).digest('hex').slice(0, 2);
  publish(slot, { schema: 1, account, workspace, session, request, at: Date.now() });
} catch { /* A wakeup never changes the CodeBuddy execution. */ }
