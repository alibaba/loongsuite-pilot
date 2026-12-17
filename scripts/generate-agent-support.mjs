import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilities } from './agent-capabilities.mjs';

const script = fileURLToPath(import.meta.url);
const platforms = ['darwin', 'linux', 'win32'];
const states = new Set(['supported', 'unsupported', 'unverified']);
const platformBlock = 'agent-platform-support';
const capabilityBlock = 'agent-collection-capabilities';
const start = name => `<!-- BEGIN ${name} -->`;
const end = name => `<!-- END ${name} -->`;

export function renderMatrix(rows, definitions, header) {
  // Wukong is discovered at runtime. Several client variants share one definition.
  const agents = new Map(definitions.map(def => [def.id, def.platforms]));
  agents.set('wukong', undefined);
  const missing = new Set(agents.keys());
  const clients = new Set();
  const lines = [
    start(platformBlock),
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
  return [...lines, end(platformBlock)].join('\n');
}

export function renderCapabilities(rows, features, zh) {
  const localize = value => Array.isArray(value) ? value[zh ? 1 : 0] : value;
  const remaining = new Set(Object.keys(features));
  const lines = [
    start(capabilityBlock),
    zh ? '| Agent | 集成方式 | Trace 上报 | 日志上报 | Token 用量 | 对话 / 工具调用 | 多模态 |'
      : '| Agent | Integration | Trace Export | Log Export | Token Usage | Conversation / Tool Calls | Multimodal |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const { client } of rows) {
    if (!remaining.delete(client)) throw new Error('Missing collection capabilities for ' + client);
    const feature = features[client];
    const label = zh && feature.zh ? feature.zh : client;
    const link = localize(feature.link);
    const name = link ? `[${label}](docs/${zh ? 'zh-CN/' : ''}${link})` : label;
    const cells = feature.cells.map(localize);
    if (cells.length !== 6 || cells.some(cell => typeof cell !== 'string' || !cell.trim() || /[|\r\n]/.test(cell))) {
      throw new Error(client + ': expected six non-empty collection capability cells in both languages');
    }
    lines.push('| ' + [name, ...cells].join(' | ') + ' |');
  }
  if (remaining.size) throw new Error('Missing platform rows for clients: ' + [...remaining].join(', '));
  return [...lines, end(capabilityBlock)].join('\n');
}

export function replaceMatrix(text, table, block = platformBlock) {
  const open = start(block);
  const close = end(block);
  const begin = text.indexOf(open);
  const finish = text.indexOf(close);
  if (begin < 0 || finish < begin || begin !== text.lastIndexOf(open) || finish !== text.lastIndexOf(close)) {
    throw new Error(`Expected one ${block} block`);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.slice(0, begin) + table.replaceAll('\n', eol) + text.slice(finish + close.length);
}

function main(check) {
  const root = dirname(dirname(script));
  const read = file => readFileSync(join(root, file), 'utf8');
  const definitions = readdirSync(join(root, 'agents.d'))
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(read(join('agents.d', name))));
  const rows = JSON.parse(read('docs/agent-platform-support.json'));
  const updates = new Map();
  for (const [file, zh] of [['README.md', false], ['README.zh-CN.md', true]]) {
    const original = read(file);
    const matrix = renderMatrix(rows, definitions, zh ? 'Agent / 客户端' : 'Agent / client');
    const withPlatforms = replaceMatrix(original, matrix);
    const updated = replaceMatrix(withPlatforms, renderCapabilities(rows, capabilities, zh), capabilityBlock);
    if (original !== updated) updates.set(file, updated);
  }
  for (const [file, updated] of updates) {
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
