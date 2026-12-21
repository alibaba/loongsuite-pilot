// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SUPPORTED_AGENTS = new Set(['codex', 'claude-code', 'pi-coding-agent', 'qwen-work-cn', 'qoder', 'qoder-cli', 'qoder-app']);
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_GIT_CACHE = 256;
const repoCache = new Map();

export function repositoryScopeSupportsAgent(agent) {
  return SUPPORTED_AGENTS.has(agent);
}

function isRepositorySegment(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]+$/.test(value) && value !== '.' && value !== '..';
}

function validHost(host) {
  const [name, port, extra] = host.split(':');
  if (extra !== undefined) return false;
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return false;
  return name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function repositoryKey(host, pathname) {
  const name = host.toLowerCase();
  const slug = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!validHost(name)) return undefined;
  const segments = slug.split('/');
  if (!segments.every(isRepositorySegment)) return undefined;
  return { key: name + '/' + slug, domain: name, repo: slug };
}

function keyFromRemote(value) {
  if (/^(https?|ssh):\/\//i.test(value)) {
    try {
      // URL normalizes backslashes and dot segments before exposing hostname
      // and pathname. Do not turn ambiguous Git paths into an allowed group.
      if (/[\\\x00-\x20]/.test(value) || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value)) return undefined;
      const url = new URL(value);
      if (url.search || url.hash) return undefined;
      const port = url.protocol === 'ssh:' && url.port === '22' ? '' : url.port;
      return repositoryKey(url.hostname + (port ? ':' + port : ''), url.pathname);
    } catch { return undefined; }
  }
  const scp = /^[a-zA-Z0-9_.-]+@([a-zA-Z0-9.-]+):(.+)$/.exec(value);
  return scp ? repositoryKey(scp[1], scp[2]) : undefined;
}

function invalidRule() {
  throw new Error('Invalid privacy.includeRepositories rule: expected a short name, host/path, host/group/*, host/*, *.domain/* or */name');
}

function compileRepositoryRules(value) {
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error('privacy.includeRepositories must be an array of at most 256 repository rules');
  }
  const rules = [...new Set(value)];
  const names = new Set(), keys = new Set();
  const prefixes = [], suffixes = [];
  for (const item of rules) {
    if (typeof item !== 'string' || item.length > 512) invalidRule();
    // Bare names are literal, including an existing name ending in ".git".
    if (isRepositorySegment(item)) {
      names.add(item);
      continue;
    }
    const [rawHost, ...parts] = item.split('/');
    const host = rawHost.toLowerCase();
    const leaf = parts.pop();
    if (!leaf || !parts.every(isRepositorySegment)) invalidRule();
    const name = leaf.replace(/\.git$/, '');
    if (leaf !== '*' && !isRepositorySegment(name)) invalidRule();
    if (host === '*') {
      if (parts.length || leaf === '*') invalidRule();
      names.add(name);
      continue;
    }
    // A dotted hostname distinguishes a remote rule from owner/repo.
    const subdomains = host.startsWith('*.');
    const domain = subdomains ? host.slice(2) : host;
    if (!domain.includes('.') || !validHost(domain)) invalidRule();
    if (subdomains) {
      if (parts.length || leaf !== '*') invalidRule();
      suffixes.push('.' + domain); // match a DNS label boundary, never the apex
    } else {
      const prefix = [host, ...parts].join('/') + '/';
      if (leaf === '*') prefixes.push(prefix);
      else keys.add(prefix + name);
    }
  }
  return {
    rules,
    matches({ key, domain, repo }) {
      return names.has(repo.slice(repo.lastIndexOf('/') + 1)) || keys.has(key)
        || prefixes.some(prefix => key.startsWith(prefix))
        || suffixes.some(suffix => domain.endsWith(suffix));
    },
  };
}

/** undefined preserves existing behavior; [] is an explicit deny-all rule. */
export function validateIncludedRepositories(value) {
  return value === undefined ? undefined : compileRepositoryRules(value).rules;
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

/** Require the launch directory itself to be a Git checkout root. */
function resolveGitRootConfig(cwd) {
  const dir = fs.realpathSync(cwd);
  if (!localAbsolute(dir) || !fs.statSync(dir).isDirectory()) return undefined;
  const marker = path.join(dir, '.git');
  const stat = fs.lstatSync(marker);
  // Git worktrees keep a .git file at the checkout root, not a directory.
  const gitDir = stat.isDirectory() ? marker : smallPointer(marker, 'gitdir:');
  if (!fs.lstatSync(path.join(gitDir, 'HEAD')).isFile()) return undefined;
  let common = gitDir;
  try { common = smallPointer(path.join(gitDir, 'commondir'), ''); }
  catch (err) { if (err?.code !== 'ENOENT') throw err; }
  if (fs.existsSync(path.join(gitDir, 'config.worktree'))) return undefined;
  return { dir, gitDir, common, linked: stat.isFile() && common !== gitDir, config: path.join(common, 'config') };
}

/** Verify a registered Git worktree relationship, not just a shared remote. */
export function isLinkedWorktreeOf(checkout, original) {
  if (!localAbsolute(checkout) || !localAbsolute(original)) return false;
  try {
    const linked = resolveGitRootConfig(checkout);
    const base = resolveGitRootConfig(original);
    if (!linked?.linked || !base || linked.dir === base.dir) return false;
    const common = fs.realpathSync(linked.common);
    const admin = fs.realpathSync(linked.gitDir);
    if (common !== fs.realpathSync(base.common) || path.dirname(admin) !== path.join(common, 'worktrees')) return false;
    // A .git file copied from another checkout is not that registered worktree.
    return fs.realpathSync(smallPointer(path.join(admin, 'gitdir'), '')) === path.join(linked.dir, '.git');
  } catch {
    return false;
  }
}

function resolveCheckout(cwd) {
  if (!localAbsolute(cwd)) return undefined;
  try {
    const root = resolveGitRootConfig(cwd);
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
    this.selection = compileRepositoryRules(included);
  }
  resolve(agent, session, directories) {
    if (!repositoryScopeSupportsAgent(agent) || !this.selection.rules.length ||
        typeof session !== 'string' || !session || session.length > 512) return undefined;
    const bound = agent === 'qwen-work-cn' ? qwenBoundDirectory(session) : undefined;
    const sources = agent === 'qwen-work-cn' ? (bound ? [bound] : []) : directories;
    if (!sources.length || sources.length > 16) return undefined;
    let resolved;
    for (const cwd of new Set(sources)) {
      const repo = resolveCheckout(cwd);
      if (!repo || !this.selection.matches(repo)) return undefined;
      // Independent sessions can use different clones, but a single admitted
      // scope must not combine multiple checkout roots, even of the same repo.
      if (resolved && (resolved.root !== repo.root || resolved.key !== repo.key)) return undefined;
      resolved ??= repo;
    }
    return resolved;
  }
}
