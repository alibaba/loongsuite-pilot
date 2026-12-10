// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SUPPORTED_AGENTS = new Set(['codex', 'claude-code', 'pi-coding-agent', 'qwen-work-cn', 'qoder', 'qoder-cli', 'qoder-app']);
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_GIT_ANCESTORS = 64;
const MAX_GIT_CACHE = 256;
const repoCache = new Map();

export function repositoryScopeSupportsAgent(agent) {
  return SUPPORTED_AGENTS.has(agent);
}

function repositoryKey(host, pathname) {
  const name = host.toLowerCase();
  const slug = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/.test(name)) return undefined;
  const segments = slug.split('/');
  if (segments.length < 2 || segments.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    return undefined;
  }
  return { key: name + '/' + slug, domain: name, repo: slug };
}

function keyFromRemote(value) {
  if (/^(https?|ssh):\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.search || url.hash) return undefined;
      const port = url.protocol === 'ssh:' && url.port === '22' ? '' : url.port;
      return repositoryKey(url.hostname + (port ? ':' + port : ''), url.pathname);
    } catch { return undefined; }
  }
  const scp = /^[a-zA-Z0-9_.-]+@([a-zA-Z0-9.-]+):(.+)$/.exec(value);
  return scp ? repositoryKey(scp[1], scp[2]) : undefined;
}

/** undefined preserves existing behavior; [] is an explicit deny-all rule. */
export function validateIncludedRepositories(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error('privacy.includeRepositories must be an array of at most 256 host/namespace/repo keys');
  }
  const keys = value.map(item => {
    const match = typeof item === 'string' && item.length <= 512
      ? /^([a-zA-Z0-9.-]+(?::[0-9]+)?)\/(.+)$/.exec(item)
      : null;
    const repo = match && repositoryKey(match[1], match[2]);
    if (!repo) throw new Error('privacy.includeRepositories requires host/namespace/repo keys (not paths or URLs)');
    return repo.key;
  });
  return [...new Set(keys)];
}

function localAbsolute(dir) {
  return typeof dir === 'string' && path.isAbsolute(dir)
    && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(dir));
}

function smallPointer(file, prefix) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('unsupported git pointer');
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!text.startsWith(prefix)) throw new Error('unsupported git pointer');
  const target = text.slice(prefix.length).trim();
  if (!target || /[\0\r\n]/.test(target)) throw new Error('unsupported git pointer');
  return path.resolve(path.dirname(file), target);
}

/** Follow Git's worktree layout; never treat an unrecognized inner .git as its parent's checkout. */
function resolveGitConfig(cwd) {
  let dir = fs.realpathSync(cwd);
  if (!localAbsolute(dir) || !fs.statSync(dir).isDirectory()) return undefined;
  for (let depth = 0; depth < MAX_GIT_ANCESTORS; depth++) {
    const marker = path.join(dir, '.git');
    let stat;
    try { stat = fs.lstatSync(marker); }
    catch (err) { if (err?.code !== 'ENOENT') throw err; }
    if (stat) {
      const gitDir = stat.isDirectory() ? marker : smallPointer(marker, 'gitdir:');
      if (!fs.lstatSync(path.join(gitDir, 'HEAD')).isFile()) return undefined;
      let common = gitDir;
      try { common = smallPointer(path.join(gitDir, 'commondir'), ''); }
      catch (err) { if (err?.code !== 'ENOENT') throw err; }
      // Per-worktree config may override origin. The PoC does not guess its effective identity.
      const config = path.join(common, 'config');
      if (fs.existsSync(path.join(gitDir, 'config.worktree'))) return undefined;
      return { dir, config };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function resolveCheckout(cwd) {
  if (!localAbsolute(cwd)) return undefined;
  try {
    const root = resolveGitConfig(cwd);
    if (!root) return undefined;
    const stat = fs.lstatSync(root.config, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_CONFIG_BYTES)) return undefined;
    const stamp = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
    let entry = repoCache.get(root.config);
    if (entry?.stamp !== stamp) {
      let repo;
      try {
        if (/^\s*\[\s*include(?:if)?\b/im.test(fs.readFileSync(root.config, 'utf8'))) return undefined;
        // Read only the repository-owned config. No includes, global config, network, or shell.
        const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
        const candidates = execFileSync('git', [
          'config', '--file', root.config, '--no-includes', '--null', '--get-all', 'remote.origin.url',
        ], { env, encoding: 'utf8', timeout: 500, maxBuffer: MAX_CONFIG_BYTES, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
          .replace(/\0$/, '').split('\0');
        if (candidates.length === 1) repo = keyFromRemote(candidates[0].trim());
      } catch { /* missing or ambiguous origin is not a repository proof */ }
      entry = { stamp, repo };
    }
    repoCache.delete(root.config);
    repoCache.set(root.config, entry);
    if (repoCache.size > MAX_GIT_CACHE) repoCache.delete(repoCache.keys().next().value);
    return entry.repo ? { ...entry.repo, root: root.dir } : undefined;
  } catch { return undefined; }
}

function qwenBoundDirectory(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return undefined;
  const home = os.homedir();
  const appData = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  const file = path.join(appData, 'QwenWorkCN', 'data', 'agents.db');
  let db;
  try {
    if (!fs.statSync(file).isFile()) return undefined;
    const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
    if (!DatabaseSync) return undefined;
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 0');
    const bindings = db.prepare(
      'SELECT lp.root_paths AS roots FROM sub_chats sc ' +
      'JOIN chats c ON c.id = sc.chat_id JOIN local_projects lp ON lp.id = c.local_project_id ' +
      'WHERE sc.session_id = ? AND c.deleted_at IS NULL AND lp.deleted_at IS NULL ' +
      'AND c.identity_key = lp.identity_key AND c.identity_key <> \'\' LIMIT 2'
    ).all(sessionId);
    if (bindings.length !== 1 || typeof bindings[0].roots !== 'string' || bindings[0].roots.length > 8192) return undefined;
    const roots = JSON.parse(bindings[0].roots);
    // Do not scan a parent folder for nested repositories or select one of several roots.
    if (Array.isArray(roots) && roots.length === 1 && localAbsolute(roots[0])) return roots[0];
  } catch { /* unavailable, legacy, or ambiguous project metadata is not proof */ }
  finally { try { db?.close(); } catch {} }
  return undefined;
}

export class RepositoryAllowlist {
  constructor(included) {
    this.keys = new Set(validateIncludedRepositories(included));
  }
  resolve(agent, session, directories) {
    if (!repositoryScopeSupportsAgent(agent) || !this.keys.size ||
        typeof session !== 'string' || !session || session.length > 512) return undefined;
    const bound = agent === 'qwen-work-cn' ? qwenBoundDirectory(session) : undefined;
    const sources = agent === 'qwen-work-cn' ? (bound ? [bound] : []) : directories;
    if (!sources.length || sources.length > 16) return undefined;
    let resolved;
    for (const cwd of new Set(sources)) {
      const repo = resolveCheckout(cwd);
      if (!repo || !this.keys.has(repo.key) || (resolved && resolved.key !== repo.key)) return undefined;
      resolved ??= repo;
    }
    // A desktop project must select the checkout itself; its parent repo is
    // not evidence of a binding. Coding-agent cwd may legitimately be nested.
    if (bound) {
      try { if (fs.realpathSync(bound) !== resolved?.root) return undefined; }
      catch { return undefined; }
    }
    return resolved;
  }
}
