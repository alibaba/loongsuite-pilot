import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const platforms = ['darwin', 'linux', 'win32'];
const states = new Set(['supported', 'unsupported', 'unverified']);
const start = '<!-- BEGIN agent-platform-support -->';
const end = '<!-- END agent-platform-support -->';

export function renderMatrix(rows, definitions, header) {
  // Wukong is discovered at runtime. Several client variants share one definition.
  const agents = new Map(definitions.map(def => [def.id, def.platforms]));
  agents.set('wukong', undefined);
  const missing = new Set(agents.keys());
  const clients = new Set();
  const lines = [
    start,
    '| ' + header + ' | macOS | Linux | Windows |',
    '| --- | :---: | :---: | :---: |',
  ];
  for (const row of rows) {
    const { id, client, evidence } = row;
    if (!agents.has(id)) throw new Error('Unknown agent ID: ' + id);
    if (typeof client !== 'string' || !client.trim() || /[|\r\n]/.test(client) || clients.has(client)) {
      throw new Error('Invalid or duplicate client: ' + client);
    }
    if (typeof evidence !== 'string' || !evidence.trim()) throw new Error(client + ': missing evidence');
    clients.add(client);
    missing.delete(id);
    const cells = platforms.map(platform => {
      const status = row[platform];
      if (!states.has(status)) throw new Error(client + ': invalid or missing ' + platform);
      const allowed = agents.get(id);
      if (status === 'supported' && allowed && !allowed.includes(platform)) {
        throw new Error(client + ': ' + platform + ' excluded by agents.d');
      }
      return status === 'supported' ? '✅' : '❌';
    });
    lines.push('| ' + [client, ...cells].join(' | ') + ' |');
  }
  if (missing.size) throw new Error('Missing platform rows: ' + [...missing].join(', '));
  return [...lines, end].join('\n');
}

export function replaceMatrix(text, table) {
  const begin = text.indexOf(start);
  const finish = text.indexOf(end);
  if (begin < 0 || finish < begin || begin !== text.lastIndexOf(start) || finish !== text.lastIndexOf(end)) {
    throw new Error('Expected one agent-platform-support block');
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.slice(0, begin) + table.replaceAll('\n', eol) + text.slice(finish + end.length);
}

function main(check) {
  const root = dirname(dirname(script));
  const read = file => readFileSync(join(root, file), 'utf8');
  const definitions = readdirSync(join(root, 'agents.d'))
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(read(join('agents.d', name))));
  const rows = JSON.parse(read('docs/agent-platform-support.json'));
  for (const [file, header] of [['README.md', 'Agent / client'], ['README.zh-CN.md', 'Agent / 客户端']]) {
    const original = read(file);
    const updated = replaceMatrix(original, renderMatrix(rows, definitions, header));
    if (original === updated) continue;
    if (check) {
      console.error(file + ' is out of date. Run npm run docs:platforms');
      process.exitCode = 1;
    } else {
      writeFileSync(join(root, file), updated);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === script) {
  main(process.argv.includes('--check'));
}
