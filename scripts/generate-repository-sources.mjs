// Standalone Hooks do not have agents.d. Bundle only the built-in source contracts,
// without loading definitions or scanning directories on each Hook invocation.
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function repositorySources(definitions) {
  const result = new Map();
  const ids = new Set(definitions.map(def => def.id));
  for (const { id, repositoryScope } of definitions) {
    if (!repositoryScope) continue;
    const { source, variants = [] } = repositoryScope;
    if (!['checkout', 'bound-project'].includes(source) || !Array.isArray(variants)) {
      throw new Error('Invalid repository source for ' + id);
    }
    for (const key of [id, ...variants]) {
      if (typeof key !== 'string' || !key || result.has(key) || (key !== id && ids.has(key))) {
        throw new Error('Invalid or conflicting repository variant for ' + id);
      }
      result.set(key, source);
    }
  }
  return result;
}

export function renderRepositorySources() {
  const dir = new URL('../agents.d/', import.meta.url);
  const definitions = readdirSync(dir).filter(file => file.endsWith('.json')).sort()
    .map(file => JSON.parse(readFileSync(new URL(file, dir), 'utf8')));
  const rows = [...repositorySources(definitions)].map(row => '  ' + JSON.stringify(row) + ',');
  return ['// Generated from agents.d by node scripts/generate-repository-sources.mjs.',
    'const sources = new Map([', ...rows, ']);', 'export const repositorySource = agent => sources.get(agent);', ''].join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../assets/hooks/shared/repository-sources.mjs', import.meta.url), renderRepositorySources());
}
