import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadClients, renderTables, replaceTables } from '../../../scripts/generate-agent-support.mjs';
import { Orchestrator } from '../../../src/core/orchestrator.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const catalog = loadClients(root);

it('covers the agents registered in the runtime listener map', () => {
  const documented = new Set(catalog.map(row => row.listenerAgentId ?? row.id));
  const registered = new Set(Object.values(Orchestrator.LISTENER_AGENT_MAP));
  expect([...registered].filter(id => !documented.has(id))).toEqual([]);
});

it.each([
  ['codex', ['Codex CLI', 'Codex Desktop', 'Codex IDE extension']],
  ['qoder', ['Qoder IDE', 'Qoder CLI', 'Qoder Desktop']],
  ['qoder-cn', ['Qoder CN IDE', 'Qoder CN CLI', 'Qoder CN Desktop']],
  ['antigravity', ['Antigravity App', 'Antigravity IDE (new)']],
  ['codebuddy-ide', ['CodeBuddy IDE (CN)', 'CodeBuddy IDE (International)']],
])('keeps shared %s clients separate', (id, clients) => {
  expect(catalog.filter(row => row.id === id).map(row => row.client)).toEqual(expect.arrayContaining(clients));
});

it('checks both READMEs read-only and restores stale tables on regeneration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-support-'));
  const script = 'scripts/generate-agent-support.mjs';
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { cwd: dir, stdio: 'pipe' });
  try {
    for (const file of [script, 'agents.d', 'README.md', 'README.zh-CN.md']) {
      cpSync(join(root, file), join(dir, file), { recursive: true });
    }
    run('--check');
    const en = join(dir, 'README.md');
    const zh = join(dir, 'README.zh-CN.md');
    const staleEn = readFileSync(en, 'utf8').replace('| Codex CLI | ✅', '| Codex CLI | ❌');
    const staleZh = readFileSync(zh, 'utf8').replace(/^\| Qoder CLI \| Hook .*\n/m, '');
    writeFileSync(en, staleEn);
    writeFileSync(zh, staleZh);
    expect(() => run('--check')).toThrow(/README.md is out of date[\s\S]*README.zh-CN.md is out of date/);
    expect(readFileSync(en, 'utf8')).toBe(staleEn);
    expect(readFileSync(zh, 'utf8')).toBe(staleZh);
    run();
    for (const file of ['README.md', 'README.zh-CN.md']) {
      expect(readFileSync(join(dir, file), 'utf8')).toBe(readFileSync(join(root, file), 'utf8'));
    }
    writeFileSync(join(dir, 'agents.d/new-client.json'), JSON.stringify({ id: 'new-client' }));
    expect(() => run('--check')).toThrow(/Missing documentation: new-client/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const support = {
  platforms: { darwin: 'supported', linux: 'unverified', win32: 'unsupported' },
  evidence: 'test', integration: { en: 'Hook', zh: '钩子' },
  capabilities: { trace: true, logs: true, tokens: false, conversation: true, multimodal: false },
};

function withDefinitions(test) {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-agent-defs-'));
  try {
    cpSync(join(root, 'agents.d'), join(dir, 'agents.d'), { recursive: true });
    const write = def => writeFileSync(join(dir, 'agents.d', def.id + '.json'), JSON.stringify(def));
    return test(dir, write);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('single-source agent documentation', () => {
  it('adds one definition to both tables in both languages and ignores local runtime wrappers', () => {
    withDefinitions((dir, write) => {
      write({ id: 'editor', displayName: 'Editor CLI', documentation: [support] });
      write({ id: 'local-worker', localWorkerRuntime: 'editor' });
      const rows = loadClients(dir);
      expect(rows).toHaveLength(catalog.length + 1);
      expect(rows.some(row => row.id === 'wukong')).toBe(true);
      for (const locale of ['en', 'zh']) {
        const tables = renderTables(rows, locale);
        expect(tables['agent-platform-support']).toContain('| Editor CLI | ✅ | ❌ | ❌ |');
        const label = locale === 'zh' ? '钩子' : 'Hook';
        expect(tables['agent-collection-capabilities']).toContain('| Editor CLI | ' + label + ' | Yes | Yes | No | Yes | No |');
      }
    });
  });

  it('requires evidence, unique clients and explicit support within deployment limits', () => {
    withDefinitions((dir, write) => {
      const load = (...documentation) => {
        write({ id: 'editor', displayName: 'Editor', platforms: ['darwin'], documentation });
        return loadClients(dir);
      };
      expect(() => load({ ...support, evidence: '' })).toThrow('evidence');
      expect(() => load({ ...support, platforms: {} })).toThrow('darwin');
      expect(() => load({ ...support, platforms: { ...support.platforms, linux: 'yes' } })).toThrow('linux');
      expect(() => load({ ...support, platforms: { ...support.platforms, win32: 'supported' } })).toThrow('excluded');
      expect(() => load({ ...support, client: 'Codex CLI' })).toThrow('Duplicate client');
      expect(() => load(support, support)).toThrow('client');
    });
  });

  it('validates localized fields and capability coverage', () => {
    const render = overrides => renderTables([{ client: 'Editor', ...support, ...overrides }], 'zh');
    expect(() => render({ integration: { en: 'Hook' } })).toThrow('Editor integration');
    expect(() => render({ capabilities: { ...support.capabilities, tokens: undefined } })).toThrow('Editor tokens');
    expect(() => render({ clientZh: 'bad|name' })).toThrow('clientZh');
    const link = { en: 'agents.md#editor', zh: 'agents.md#编辑器' };
    expect(render({ link })['agent-collection-capabilities']).toContain('[Editor](docs/zh-CN/agents.md#编辑器)');
  });

  it('preserves CRLF and requires both generated blocks exactly once', () => {
    const tables = renderTables(catalog, 'en');
    const original = 'intro\r\n' + Object.values(tables).join('\n').replaceAll('\n', '\r\n') + '\r\nnotes';
    expect(replaceTables(original.replace('Codex CLI', 'old'), tables)).toBe(original);
    expect(() => replaceTables(original + original, tables)).toThrow('Expected one');
    expect(() => replaceTables(tables['agent-platform-support'], tables)).toThrow('agent-collection-capabilities');
  });
});
