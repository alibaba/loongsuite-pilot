import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const platforms = ['darwin', 'linux', 'win32'];
const states = new Set(['supported', 'unsupported', 'unverified']);
const columns = ['trace', 'logs', 'tokens', 'conversation', 'multimodal'];
const platformBlock = 'agent-platform-support';
const capabilityBlock = 'agent-collection-capabilities';
const start = name => '<!-- BEGIN ' + name + ' -->';
const end = name => '<!-- END ' + name + ' -->';

function text(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[|\r\n<>]/.test(value)) {
    throw new Error('Missing or invalid ' + field);
  }
  return value;
}

function localized(value, locale, field) {
  return text(typeof value === 'string' ? value : value?.[locale], field + ' (' + locale + ')');
}

export function loadClients(root) {
  const dir = join(root, 'agents.d');
  // Runtime-only clients have no deployable definition. Pilot reads top-level JSON files only.
  const definitions = [dir, join(dir, 'runtime')].flatMap(folder =>
    readdirSync(folder, { withFileTypes: true })
      .filter(file => file.name.endsWith('.json') && !file.name.startsWith('._'))
      .map(file => {
        if (!file.isFile()) throw new Error('Expected a regular file: ' + file.name);
        const def = JSON.parse(readFileSync(join(folder, file.name), 'utf8'));
        if (file.name !== def.id + '.json') throw new Error('Agent ID does not match ' + file.name);
        return def;
      }));
  const ids = new Set();
  const clients = new Set();
  return definitions.sort((a, b) => a.id.localeCompare(b.id, 'en')).flatMap(def => {
    const { id, documentation } = def;
    if (ids.has(id)) throw new Error('Duplicate agent ID: ' + id);
    ids.add(id);
    // Local runtime wrappers do not introduce a public client.
    if (def.localWorkerRuntime && !documentation) return [];
    if (!Array.isArray(documentation) || !documentation.length) throw new Error('Missing documentation: ' + id);
    return documentation.map(row => {
      const client = text(row.client ?? (documentation.length === 1 ? def.displayName : undefined), id + ' client');
      if (clients.has(client)) throw new Error('Duplicate client: ' + client);
      clients.add(client);
      text(row.evidence, client + ' evidence');
      for (const platform of platforms) {
        const status = row.platforms?.[platform];
        if (!states.has(status)) throw new Error(client + ': invalid or missing ' + platform);
        if (status === 'supported' && def.platforms && !def.platforms.includes(platform)) {
          throw new Error(client + ': ' + platform + ' excluded by agents.d');
        }
      }
      return { ...row, id, client };
    });
  });
}

function table(block, header, rows) {
  return [start(block), '| ' + header.join(' | ') + ' |',
    '| ' + header.map((_, i) => block === platformBlock && i ? ':---:' : '---').join(' | ') + ' |',
    ...rows.map(cells => '| ' + cells.join(' | ') + ' |'), end(block)].join('\n');
}

export function renderTables(rows, locale) {
  const zh = locale === 'zh';
  const matrix = table(platformBlock, [zh ? 'Agent / 客户端' : 'Agent / client', 'macOS', 'Linux', 'Windows'],
    rows.map(row => [row.client, ...platforms.map(p => row.platforms[p] === 'supported' ? '✅' : '❌')]));
  const header = zh
    ? ['Agent', '集成方式', 'Trace 上报', '日志上报', 'Token 用量', '对话 / 工具调用', '多模态']
    : ['Agent', 'Integration', 'Trace Export', 'Log Export', 'Token Usage', 'Conversation / Tool Calls', 'Multimodal'];
  const features = table(capabilityBlock, header, rows.map(row => {
    const label = zh && row.clientZh !== undefined ? text(row.clientZh, row.client + ' clientZh') : row.client;
    const link = row.link === undefined ? '' : localized(row.link, locale, row.client + ' link');
    const name = link ? '[' + label + '](docs/' + (zh ? 'zh-CN/' : '') + link + ')' : label;
    const cells = columns.map(key => {
      const value = row.capabilities?.[key];
      if (typeof value === 'boolean') return value ? 'Yes' : 'No';
      return localized(value, locale, row.client + ' ' + key);
    });
    return [name, localized(row.integration, locale, row.client + ' integration'), ...cells];
  }));
  return { [platformBlock]: matrix, [capabilityBlock]: features };
}

export function replaceTables(original, tables) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let updated = original;
  for (const [block, content] of Object.entries(tables)) {
    const open = start(block);
    const close = end(block);
    const begin = updated.indexOf(open);
    const finish = updated.indexOf(close);
    if (begin < 0 || finish < begin || begin !== updated.lastIndexOf(open) || finish !== updated.lastIndexOf(close)) {
      throw new Error('Expected one ' + block + ' block');
    }
    updated = updated.slice(0, begin) + content.replaceAll('\n', eol) + updated.slice(finish + close.length);
  }
  return updated;
}

function main(check) {
  const root = dirname(dirname(script));
  const rows = loadClients(root);
  const updates = new Map();
  for (const [file, locale] of [['README.md', 'en'], ['README.zh-CN.md', 'zh']]) {
    const original = readFileSync(join(root, file), 'utf8');
    const updated = replaceTables(original, renderTables(rows, locale));
    if (original !== updated) updates.set(file, updated);
  }
  for (const [file, updated] of updates) {
    if (check) {
      console.error(file + ' is out of date. Run npm run docs:platforms or use the patch from Sync agent documentation.');
      process.exitCode = 1;
    } else {
      writeFileSync(join(root, file), updated);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === script) {
  main(process.argv.includes('--check'));
}
