import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateIncludedRepositories } from '../assets/hooks/shared/repository-allowlist.mjs';

const option = '--include-repository';
const usage = `usage: loongsuite-pilot start [${option} NAME ...]`;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

export function repositoryStartArgs(args) {
  const names = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === option && args[i + 1] && !args[i + 1].startsWith('--')) names.push(args[++i]);
    else if (arg.startsWith(option + '=')) names.push(arg.slice(option.length + 1));
    else throw new Error(usage);
  }
  if (!names.length) throw new Error(usage);
  return validateIncludedRepositories(names);
}

export async function configureRepositoryScope(file, args) {
  const names = repositoryStartArgs(args);
  let config = {};
  let mode = 0o600;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error('not a regular file');
    mode = stat.mode & 0o777;
    config = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Cannot update a non-regular, unreadable or invalid config.json');
  }
  if (!object(config) || (config.privacy !== undefined && !object(config.privacy))) {
    throw new Error('Cannot update config.json: expected JSON objects for config and privacy');
  }
  // A service manager need not inherit the caller's environment. Do not
  // rely on an environment override to turn off interception in its process.
  if (config.interceptor?.mode === 'all' || process.env.LOONGSUITE_PILOT_INTERCEPTOR_MODE?.trim() === 'all') {
    throw new Error('Repository allowlist requires interceptor.mode to be none');
  }
  config.privacy = { ...config.privacy, includeRepositories: names };
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode, flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, ...args] = process.argv.slice(2);
  configureRepositoryScope(file, args).catch(error => {
    // Do not echo arguments or malformed JSON, which can contain credentials.
    console.error('loongsuite-pilot start: ' + (error.code ? 'Could not save config.json' : error.message));
    process.exitCode = 1;
  });
}
