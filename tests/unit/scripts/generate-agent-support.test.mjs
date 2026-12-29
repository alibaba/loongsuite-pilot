import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderMatrix, replaceMatrix } from '../../../scripts/generate-agent-support.mjs';
import { renderRepositorySources, repositorySources } from '../../../scripts/generate-repository-sources.mjs';

it('keeps standalone repository sources in sync with explicit built-in capabilities', () => {
  const file = new URL('../../../assets/hooks/shared/repository-sources.mjs', import.meta.url);
  expect(readFileSync(file, 'utf8').replaceAll('\r\n', '\n')).toBe(renderRepositorySources());
  const adapter = { id: 'future', repositoryScope: { source: 'checkout', variants: ['future-cli'] } };
  expect([...repositorySources([adapter, { id: 'not-adapted' }])])
    .toEqual([['future', 'checkout'], ['future-cli', 'checkout']]);
  expect(() => repositorySources([adapter, { id: 'future-cli' }])).toThrow('conflicting');
  expect(() => repositorySources([{ id: 'typo', repositoryScope: { source: 'unknown' } }])).toThrow('Invalid');
});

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

it('checks both READMEs against the platform catalog in CI', () => {
  const script = fileURLToPath(new URL('../../../scripts/generate-agent-support.mjs', import.meta.url));
  execFileSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
});

it('keeps the Codex variants separate in the platform catalog', () => {
  const catalog = new URL('../../../docs/agent-platform-support.json', import.meta.url);
  const rows = JSON.parse(readFileSync(catalog, 'utf8'));
  expect(rows.filter(row => row.id === 'codex').map(row => row.client)).toEqual(
    expect.arrayContaining(['Codex CLI', 'Codex Desktop', 'Codex IDE extension']),
  );
});
