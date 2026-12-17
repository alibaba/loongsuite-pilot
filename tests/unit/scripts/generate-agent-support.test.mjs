import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderCapabilities, renderMatrix, replaceMatrix } from '../../../scripts/generate-agent-support.mjs';
import { Orchestrator } from '../../../src/core/orchestrator.ts';

const definitions = [{ id: 'editor', platforms: ['darwin', 'linux'] }];
const row = {
  id: 'editor', client: 'Editor IDE', evidence: 'test',
  darwin: 'supported', linux: 'unverified', win32: 'unsupported',
};
const runtime = { ...row, id: 'wukong', client: 'Wukong' };
const render = (...rows) => renderMatrix([...rows, runtime], definitions, 'Agent / client');

describe('Agent platform support', () => {
  it('allows distinct clients for one definition and publishes only the two support values', () => {
    const matrix = render(row, { ...row, client: 'Editor CLI', linux: 'supported' });
    expect(matrix).toContain('| Editor IDE | ✅ | ❌ | ❌ |');
    expect(matrix).toContain('| Editor CLI | ✅ | ✅ | ❌ |');
    expect(matrix).toContain('| Wukong | ✅ | ❌ | ❌ |');
  });

  it('requires complete coverage including runtime discovery', () => {
    expect(() => render()).toThrow('Missing platform rows: editor');
    expect(() => renderMatrix([row], definitions, 'Client')).toThrow('Missing platform rows: wukong');
    expect(() => render(row, row)).toThrow('duplicate client');
    expect(() => render({ ...row, id: 'typo' })).toThrow('Unknown agent');
    expect(() => render({ ...row, evidence: '' })).toThrow('missing evidence');
    expect(() => render({ ...row, linux: undefined })).toThrow('invalid or missing linux');
    expect(() => render({ ...row, win32: 'yes' })).toThrow('invalid or missing win32');
    expect(() => render({ ...row, win32: 'supported' })).toThrow('excluded by agents.d');
  });

  it('replaces only the generated block and preserves line endings on repeated runs', () => {
    const table = render(row);
    const original = 'intro\r\n' + table.replaceAll('\n', '\r\n') + '\r\nnotes';
    expect(replaceMatrix(original.replace('Editor IDE', 'stale'), table)).toBe(original);
    expect(replaceMatrix(original, table)).toBe(original);
    expect(() => replaceMatrix('no markers', table)).toThrow('Expected one');
    expect(() => replaceMatrix(original + original, table)).toThrow('Expected one');
  });
});

const root = fileURLToPath(new URL('../../../', import.meta.url));
const catalog = JSON.parse(readFileSync(join(root, 'docs/agent-platform-support.json'), 'utf8'));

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

it('requires matching clients and complete translations for both tables', () => {
  const feature = { link: ['agents.md#editor', 'agents.md#编辑器'], cells: [['Hook', '钩子'], 'Yes', 'Yes', 'No', 'Yes', 'No'] };
  const features = { [row.client]: feature };
  expect(renderCapabilities([row], features, true)).toContain('| [Editor IDE](docs/zh-CN/agents.md#编辑器) | 钩子 | Yes | Yes | No | Yes | No |');
  expect(renderCapabilities([row], features, false)).toContain('[Editor IDE](docs/agents.md#editor) | Hook |');
  expect(() => renderCapabilities([row, { ...row, client: 'Editor CLI' }], features, false)).toThrow('Editor CLI');
  expect(() => renderCapabilities([], features, false)).toThrow('Missing platform rows for clients: Editor IDE');
  feature.cells[0] = ['Hook'];
  expect(() => renderCapabilities([row], features, true)).toThrow('Editor IDE');
});

it('checks both READMEs read-only and restores stale tables on regeneration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-support-'));
  const script = 'scripts/generate-agent-support.mjs';
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { cwd: dir, stdio: 'pipe' });
  try {
    for (const file of [script, 'scripts/agent-capabilities.mjs', 'agents.d', 'docs/agent-platform-support.json', 'README.md', 'README.zh-CN.md']) {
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
    expect(() => run('--check')).toThrow(/Missing platform rows: new-client/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
