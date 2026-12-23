// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { RepositoryAllowlist } from './repository-allowlist.mjs';
import { repositorySource } from './repository-sources.mjs';
export { validateIncludedRepositories, repositoryScopeSupportsAgent } from './repository-allowlist.mjs';
/** Only explicit workspace metadata is accepted, never tool arguments or text. */
function strings(value) {
  if (Array.isArray(value))
    return value.filter((v) => typeof v === 'string');
  if (typeof value !== 'string' || !value)
    return [];
  if (value.startsWith('[')) {
    try {
      return strings(JSON.parse(value));
    }
    catch {
      return [];
    }
  }
  return [value];
}
export function validateExcludedWorkspaces(value) {
  if (value === undefined)
    return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !path.isAbsolute(v))) {
    throw new Error('privacy.excludeWorkspaces must be an array of absolute local directories');
  }
  return [...new Set(value)];
}
function normalize(value) {
  const expanded = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(expanded))
    return undefined;
  const normalized = path.normalize(expanded);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
// Resolve existing ancestors too: a workspace may have been removed since the event.
function real(value) {
  try {
    return normalize(fs.realpathSync.native(value)) ?? value;
  }
  catch {
    const parent = path.dirname(value);
    return parent === value ? value : path.join(real(parent), path.basename(value));
  }
}
function within(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function workspaceDirectories(record) {
  const directories = [
    ...strings(record['workspace.path']), ...strings(record.cwd), ...strings(record.workspace_roots),
  ];
  for (const [name, value] of Object.entries(record)) {
    if (/^agent\.[^.]+\.(cwd|workspace_roots)$/.test(name)) directories.push(...strings(value));
  }
  return directories;
}
function nativeSession(record) {
  return record['gen_ai.session.id'] ?? record.session_id ?? record.sessionId ?? record.conversation_id;
}
/** Shared by inputs and output dispatch. Trae trajectories require source provenance. */
export class WorkspacePolicy {
  stateDirectory;
  roots;
  repositoryAllowlist;
  blocked = new Set();
  fingerprint;
  pendingMarkers = new Set();
  nextRetryAt = 0;
  nextWarningAt = 0;
  constructor(excluded = [], stateDirectory, includedRepositories) {
    this.stateDirectory = stateDirectory;
    this.roots = validateExcludedWorkspaces(excluded).map(v => normalize(v));
    this.fingerprint = this.hash(JSON.stringify([...this.roots].sort()));
    this.repositoryAllowlist = includedRepositories === undefined ? undefined : new RepositoryAllowlist(includedRepositories);
  }
  get repositoryEnabled() { return this.repositoryAllowlist !== undefined; }
  get enabled() { return this.roots.length > 0 || this.repositoryEnabled; }
  hash(value) { return createHash('sha256').update(value).digest('hex'); }
  excludes(directory) {
    const candidate = normalize(directory);
    if (!candidate)
      return false;
    return this.roots.some(root => within(candidate, root) || within(real(candidate), real(root)));
  }
  persistMarker(marker) {
    try {
      // One immutable marker per session; independent writers never overwrite
      // other sessions' decisions. The marker contains no user content.
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, '', { mode: 0o600 });
      this.pendingMarkers.delete(marker);
    } catch {
      this.pendingMarkers.add(marker);
      const now = Date.now();
      this.nextRetryAt = now + 5000;
      if (now >= this.nextWarningAt) {
        this.nextWarningAt = now + 60000;
        try {
          process.stderr.write('[workspace-privacy] Cannot persist session exclusions; blocked in this process, restart/other-process protection may be unavailable. Retrying on subsequent events.\n');
        } catch { /* Diagnostics must not discard an otherwise valid batch. */ }
      }
    }
  }
  retryPendingMarkers() {
    if (!this.pendingMarkers.size || Date.now() < this.nextRetryAt) return;
    this.nextRetryAt = Date.now() + 5000;
    // Bounded work without a background timer that would keep hook processes alive.
    const batch = [];
    for (const marker of this.pendingMarkers) {
      batch.push(marker);
      if (batch.length === 8) break;
    }
    for (const marker of batch) {
      this.pendingMarkers.delete(marker);
      this.persistMarker(marker);
    }
  }
  resolveRepository(record, fallbackAgent = '') {
    return this.repositoryAllowlist?.resolve(
      String(record['gen_ai.agent.type'] ?? fallbackAgent),
      nativeSession(record),
      workspaceDirectories(record),
    );
  }
  allows(record, fallbackAgent = '') {
    if (!this.allowsDirectories(record, fallbackAgent)) return false;
    if (!this.repositoryEnabled) return true;
    const repo = this.resolveRepository(record, fallbackAgent);
    return !!repo && this.allowsDirectories(record, fallbackAgent, repo.root);
  }
  allowsDirectories(record, fallbackAgent = '', additionalRoot) {
    if (!this.roots.length)
      return true;
    this.retryPendingMarkers();
    const agent = String(record['gen_ai.agent.type'] ?? fallbackAgent);
    const session = nativeSession(record);
    const key = typeof session === 'string' && session ? this.hash(`${agent}\0${session}`) : undefined;
    const marker = key && this.stateDirectory ? path.join(this.stateDirectory, this.fingerprint, key) : undefined;
    if (key && (this.blocked.has(key) || (marker && fs.existsSync(marker))))
      return false;
    const directories = workspaceDirectories(record);
    if (additionalRoot) directories.push(additionalRoot);
    const workspace = record['workspace.path'];
    const source = agent === 'trae-agent' ? record['agent.trajectory.source.path'] : undefined;
    const unprovenTrajectory = agent === 'trae-agent' && (
      typeof workspace !== 'string' || !path.isAbsolute(workspace)
      || typeof source !== 'string' || !path.isAbsolute(source)
    );
    if (typeof source === 'string') directories.push(source);
    if (!unprovenTrajectory && !directories.some(directory => this.excludes(directory)))
      return true;
    if (key) {
      this.blocked.add(key);
      if (marker) this.persistMarker(marker);
    }
    return false;
  }
  filter(records, agent = '') {
    if (!this.enabled) return records;
    // Preflight the whole batch so a trailing metadata-bearing event can suppress
    // earlier events of the same session before any side effects occur.
    if (this.roots.length) {
      for (const record of records) {
        this.allowsDirectories(record, agent,
          repositorySource(agent) === 'bound-project' || repositorySource(record['gen_ai.agent.type']) === 'bound-project'
            ? this.resolveRepository(record, agent)?.root : undefined);
      }
    }
    return records.filter(record => this.allows(record, agent));
  }
}
