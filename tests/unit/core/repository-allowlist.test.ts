// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspacePolicy, validateIncludedRepositories } from '../../../src/core/workspace-policy.js';

const nameRule = '*/pay.git';
const key = 'scm.example.test/eng/pay';
const https = 'https://scm.example.test/eng/pay.git';
let dir: string;

function git(...args: string[]): void {
  const localEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  execFileSync('git', args, {
    env: { ...localEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull },
    stdio: 'ignore',
  });
}

function checkout(name: string, remote?: string): string {
  const cwd = path.join(dir, name);
  git('init', '-q', '--template=', cwd);
  if (remote) git('-C', cwd, 'remote', 'add', 'origin', remote);
  return cwd;
}

const event = (cwd?: string) => ({ 'gen_ai.session.id': 'test-session', ...(cwd ? { cwd } : {}) });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-allowlist-')); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { force: true, recursive: true });
});

describe('repository allowlist', () => {
  it('matches differently named checkout roots and remote protocols without searching ancestors or children', () => {
    const first = checkout('alice/支付', 'git@scm.example.test:eng/pay.git');
    const second = checkout('bob/copy', 'https://SCM.EXAMPLE.TEST:443/eng/pay.git');
    const child = path.join(second, 'packages', 'client');
    fs.mkdirSync(child, { recursive: true });
    const policy = new WorkspacePolicy([], undefined, [nameRule]);
    for (const agent of ['qoder-cli', 'codex', 'claude-code', 'pi-coding-agent']) {
      expect(policy.resolveRepository(event(first), agent)?.key).toBe(key);
      expect(policy.resolveRepository(event(second), agent)?.key).toBe(key);
      expect(policy.allows(event(child), agent)).toBe(false);
      expect(policy.allows(event(path.dirname(second)), agent)).toBe(false);
      expect(policy.allows({ ...event(child), workspace_roots: [second] }, agent)).toBe(false);
      expect(policy.allows({ ...event(first), workspace_roots: [first, second] }, agent)).toBe(false);
    }
  });

  it('matches the last origin segment regardless of host or namespace, not the local folder name', () => {
    const policy = new WorkspacePolicy([], undefined, [nameRule]);
    for (const [dir, remote, expected] of [
      ['other-host', 'https://other.example.test/eng/pay.git', 'other.example.test/eng/pay'],
      ['other-namespace', 'ssh://git@scm.example.test:22/other/research/pay.git', 'scm.example.test/other/research/pay'],
      ['no-namespace', 'https://scm.example.test/pay.git', 'scm.example.test/pay'],
    ]) {
      expect(policy.resolveRepository(event(checkout(dir, remote)), 'qoder-cli')?.key).toBe(expected);
    }
    expect(policy.allows(event(checkout('pay', 'https://scm.example.test/eng/inventory.git')), 'qoder-cli')).toBe(false);
    expect(policy.allows(event(checkout('mixed-case', 'https://scm.example.test/eng/Pay.git')), 'qoder-cli')).toBe(false);
  });

  it('denies unrelated, ambiguous, unsupported and sessionless sources; retains the old opt-out', () => {
    const approved = checkout('approved', https);
    const other = checkout('other', 'https://scm.example.test/eng/inventory.git');
    const localOrigin = checkout('local-origin', '/eng/pay.git');
    const noOrigin = checkout('no-origin');
    const noGit = path.join(dir, 'loose');
    fs.mkdirSync(noGit);
    const policy = new WorkspacePolicy([], undefined, [nameRule, '*/inventory']);
    for (const cwd of [localOrigin, noOrigin, noGit, undefined]) {
      expect(policy.allows({ ...event(cwd), 'git.repo': 'eng/pay', 'git.domain': 'scm.example.test' }, 'codex')).toBe(false);
    }
    expect(policy.allows({ ...event(approved), workspace_roots: [approved, other] }, 'claude-code')).toBe(false);
    expect(policy.allows(event(approved), 'qoder-work')).toBe(false);
    expect(policy.allows({ cwd: approved }, 'pi-coding-agent')).toBe(false);
    expect(new WorkspacePolicy([], undefined, []).allows(event(approved), 'codex')).toBe(false);
    expect(new WorkspacePolicy().allows(event(), 'codex')).toBe(true);
    expect(new WorkspacePolicy([approved], undefined, [nameRule]).allows(event(approved), 'codex')).toBe(false);
  });

  it('resolves a linked Git worktree and invalidates cached identity on origin changes', () => {
    const root = checkout('root', https);
    git('-C', root, '-c', 'user.name=Pilot', '-c', 'user.email=pilot@example.test', 'commit', '--allow-empty', '--no-verify', '-qm', 'fixture');
    const worktree = path.join(dir, 'worktree');
    git('-C', root, 'worktree', 'add', '-q', '--detach', worktree);
    const policy = new WorkspacePolicy([], undefined, [nameRule]);
    expect(policy.allows(event(worktree), 'codex')).toBe(true);
    git('-C', root, 'config', '--add', 'remote.origin.url', '');
    expect(policy.allows(event(worktree), 'codex')).toBe(false);
    git('-C', root, 'config', '--replace-all', 'remote.origin.url', 'https://other.example.test/eng/pay.git');
    expect(policy.resolveRepository(event(worktree), 'codex')?.key).toBe('other.example.test/eng/pay');
    git('-C', root, 'remote', 'set-url', 'origin', 'https://other.example.test/eng/inventory.git');
    expect(policy.allows(event(worktree), 'codex')).toBe(false);
    git('-C', root, 'remote', 'set-url', 'origin', https);
    expect(policy.allows(event(worktree), 'codex')).toBe(true);
    git('-C', root, 'config', '--add', 'include.path', 'unproven.inc');
    expect(policy.allows(event(worktree), 'codex')).toBe(false);
  });

  it('matches normalized remote identities at host, group and repository boundaries', () => {
    const roots = [
      'git@scm.example.test:eng/pay.git',
      'https://SCM.EXAMPLE.TEST:443/eng/sub/other.git',
      'ssh://git@scm.example.test:22/eng-copy/pay',
      'https://another.scm.example.test/eng/pay.git',
      'https://example.test/eng/pay.git',
      'https://notexample.test/eng/pay.git',
      'https://scm.example.test.evil.test/eng/pay.git',
      'ssh://git@scm.example.test:2222/eng/pay.git',
      'https://scm.example.test/Eng/pay.git',
      'https://scm.example.test/eng/Pay.git',
      'https://scm.example.test/eng/pay.git.git',
    ].map((url, i) => checkout(String(i), url));
    const matched = (...rules: string[]) => {
      const policy = new WorkspacePolicy([], undefined, rules);
      return roots.flatMap((cwd, i) => policy.allows(event(cwd), 'codex') ? [i] : []);
    };
    expect(matched('*.example.test/*')).toEqual([0, 1, 2, 3, 8, 9, 10]);
    expect(matched('SCM.EXAMPLE.TEST/*')).toEqual([0, 1, 2, 8, 9, 10]);
    expect(matched('scm.example.test/eng/*')).toEqual([0, 1, 9, 10]);
    expect(matched('scm.example.test/eng/sub/*')).toEqual([1]);
    expect(matched('scm.example.test:2222/eng/*')).toEqual([7]);
    expect(matched(key)).toEqual([0]);
    expect(matched(key + '.git')).toEqual([0]);
    expect(matched('*/pay.git')).toEqual([0, 2, 3, 4, 5, 6, 7, 8]);
    expect(matched('*/pay')).toEqual(matched('*/pay.git'));
    expect(matched('*/pay.git.git')).toEqual([10]);
    expect(matched(key, '*/other', 'example.test/*')).toEqual([0, 1, 4]);
  });

  it('rechecks the group after origin changes and never trusts event Git fields', () => {
    const cwd = checkout('root', https);
    const policy = new WorkspacePolicy([], undefined, ['scm.example.test/eng/*']);
    const row = { ...event(cwd), 'git.domain': 'scm.example.test', 'git.repo': 'eng/pay' };
    expect(policy.allows(row, 'pi-coding-agent')).toBe(true);
    git('-C', cwd, 'remote', 'set-url', 'origin', 'https://scm.example.test/other/pay.git');
    expect(policy.allows(row, 'pi-coding-agent')).toBe(false);
    git('-C', cwd, 'config', '--add', 'remote.origin.url', https);
    expect(policy.allows(row, 'pi-coding-agent')).toBe(false);
  });

  it('rejects ambiguous origins before URL normalization could select an allowed group', () => {
    const policy = new WorkspacePolicy([], undefined, ['*.example.test/*']);
    for (const [i, remote] of [
      'https://scm.example.test/other/../eng/pay.git',
      'https://scm.example.test/other/%2e%2e/eng/pay.git',
      'https://scm.example.test\\@outside.test/eng/pay.git',
      'git@scm..example.test:eng/pay.git',
    ].entries()) {
      expect(policy.allows(event(checkout(String(i), remote)), 'qoder-cli')).toBe(false);
    }
  });

  it('distinguishes opt-in [] from absence and rejects malformed or overly broad rules', () => {
    expect(validateIncludedRepositories(undefined)).toBeUndefined();
    expect(validateIncludedRepositories([])).toEqual([]);
    expect(validateIncludedRepositories(['*/robin.git', 'scm.test/team/*', '*/robin.git'])).toEqual(['*/robin.git', 'scm.test/team/*']);
    for (const value of [null, '', [4], ['.'], ['..'], ['pay '], ['../../eng/pay'], [https]]) {
      expect(() => validateIncludedRepositories(value)).toThrow('privacy.includeRepositories');
    }
    for (const rule of ['pay', 'pay.git', '*', '*/*', '**/pay', '*/.git', 'owner/pay', '*.test/*', 'scm..test/*',
      'scm.test:99999/*', 'scm.test/../pay', 'scm.test/team/', 'scm.test/team//pay', 'scm.test/.git',
      'scm.test/team*', 'scm.test/team/*/pay', 'scm.test/**', '*.scm.test/eng/*', 'scm.test/.*',
      'git@scm.test:eng/pay', '*/' + 'a'.repeat(511)]) {
      expect(() => validateIncludedRepositories([nameRule, rule]), rule).toThrow('privacy.includeRepositories');
    }
  });

  const sqlite = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
  it.skipIf(!sqlite)('requires a unique, active Qwen native project pointing at the checkout itself', () => {
    const { DatabaseSync } = sqlite!;
    vi.spyOn(os, 'homedir').mockReturnValue(dir);
    vi.stubEnv('APPDATA', dir);
    vi.stubEnv('XDG_CONFIG_HOME', dir);
    const appData = process.platform === 'darwin' ? path.join(dir, 'Library', 'Application Support') : dir;
    const dbPath = path.join(appData, 'QwenWorkCN', 'data', 'agents.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const approved = checkout('bound', https);
    const subdir = path.join(approved, 'my-private-directory');
    const sandbox = path.join(dir, 'sandbox');
    fs.mkdirSync(subdir);
    fs.mkdirSync(sandbox);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec([
        'CREATE TABLE local_projects (id TEXT, root_paths TEXT, deleted_at INTEGER, identity_key TEXT)',
        'CREATE TABLE chats (id TEXT, local_project_id TEXT, deleted_at INTEGER, identity_key TEXT)',
        'CREATE TABLE sub_chats (chat_id TEXT, session_id TEXT)',
        "INSERT INTO chats VALUES ('chat','project',NULL,'account')",
        "INSERT INTO sub_chats VALUES ('chat','test-session')",
      ].join(';'));
      const update = db.prepare('UPDATE local_projects SET root_paths = ?');
      db.prepare("INSERT INTO local_projects VALUES ('project',?,NULL,'account')").run(JSON.stringify([approved]));
      const policy = new WorkspacePolicy([], undefined, [nameRule]);
      expect(policy.resolveRepository(event(sandbox), 'qwen-work-cn')?.key).toBe(key);
      expect(policy.allows({ ...event(approved), 'gen_ai.session.id': 'no-project' }, 'qwen-work-cn')).toBe(false);
      update.run(JSON.stringify([approved, sandbox]));
      expect(policy.allows(event(approved), 'qwen-work-cn')).toBe(false);
      update.run(JSON.stringify([subdir]));
      expect(policy.allows(event(approved), 'qwen-work-cn')).toBe(false);
      update.run(JSON.stringify([approved]));
      db.exec("INSERT INTO sub_chats VALUES ('chat','test-session')");
      expect(policy.allows(event(approved), 'qwen-work-cn')).toBe(false);
    } finally {
      db.close();
    }
  });
});
