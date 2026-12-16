import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { queryReadonly } from '../../utils/node-sqlite.js';
import { isQoderModelKey, qoderModelLabel } from '../../../assets/hooks/qoder/hook-wakeup.mjs';

export type Edition = 'global' | 'cn';
export type ModelNames = ReadonlyMap<string, string>;

const MAX_CATALOG_BYTES = 512 * 1024;
const MAX_ASAR_HEADER = 4 * 1024 * 1024;

function add(names: Map<string, string>, key: unknown, label: unknown): void {
  const name = qoderModelLabel(label);
  if (isQoderModelKey(key) && name) names.set(key, name);
}

function locations(edition: Edition) {
  const cn = edition === 'cn';
  const home = os.homedir();
  const app = cn ? 'Qoder CN' : 'Qoder';
  const name = cn ? 'QoderCN' : 'Qoder';
  const config = process.platform === 'darwin' ? path.join(home, 'Library/Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData/Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const db = path.join(config, name, 'User/globalStorage/state.vscdb');
  const archives = process.platform === 'darwin'
    ? [path.join(home, 'Applications'), '/Applications'].map(root => path.join(root, app + '.app/Contents/Resources/app.asar'))
    : process.platform === 'win32'
      ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Programs'), process.env.ProgramFiles]
        .filter((root): root is string => !!root)
        .flatMap(root => [...new Set([app, name])].map(dir => path.join(root, dir, 'resources/app.asar')))
      : [path.join('/opt', app, 'resources/app.asar'), path.join('/opt', cn ? 'qoder-cn' : 'qoder', 'resources/app.asar')];
  return { db, archives };
}

async function ideNames(db: string): Promise<ModelNames> {
  const names = new Map<string, string>();
  if (!(await fs.stat(db)).isFile()) return names;
  const rows = await queryReadonly<{ value: string }>(db,
    "SELECT CAST(value AS TEXT) AS value FROM ItemTable WHERE key = ? AND length(CAST(value AS BLOB)) <= ? LIMIT 1",
    ['aicoding.modelConfigs.cache.assistant', MAX_CATALOG_BYTES]);
  if (!rows.length) return names;
  const models = JSON.parse(rows[0].value);
  if (!Array.isArray(models)) return names;
  for (const model of models) {
    if (model?.source === 'system') add(names, model.name, model.displayName);
  }
  return names;
}

// Read just the Electron ASAR index and one public localization resource.
// Never load application code, follow archive links or unpack the whole app.
async function appNames(file: string, edition: Edition): Promise<ModelNames> {
  const handle = await fs.open(file, 'r');
  try {
    const read = async (position: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead !== length) throw new Error('Truncated Qoder resource');
      return buffer;
    };
    const prefix = await read(0, 16);
    const headerBytes = prefix.readUInt32LE(4);
    const jsonBytes = prefix.readUInt32LE(12);
    if (prefix.readUInt32LE(0) !== 4 || prefix.readUInt32LE(8) + 4 !== headerBytes
      || headerBytes > MAX_ASAR_HEADER || jsonBytes + 8 > headerBytes || !jsonBytes) {
      throw new Error('Invalid Qoder resource index');
    }
    let entry = JSON.parse((await read(16, jsonBytes)).toString('utf8'));
    for (const key of ['out', 'qoder-text', edition + '-prod', 'bundle.json']) {
      entry = entry.files[key];
    }
    const offset = Number(entry.offset);
    const position = 8 + headerBytes + offset;
    if (entry.unpacked || entry.link || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_CATALOG_BYTES
      || !Number.isSafeInteger(position + entry.size)) throw new Error('Invalid Qoder resource range');
    const bundle = JSON.parse((await read(position, entry.size)).toString('utf8'));
    const models = bundle?.values?.modelPresentations?.models;
    const names = new Map<string, string>();
    for (const key of Object.keys(models ?? {})) add(names, key, models[key]?.label?.en);
    return names;
  } finally {
    await handle.close();
  }
}

export class QoderModelCatalog {
  private readonly bundles = new Map<Edition, { identity: string; names: ModelNames }>();

  constructor(private readonly locate = locations) {}

  async read(edition: Edition): Promise<ModelNames> {
    const { db, archives } = this.locate(edition);
    const names = new Map<string, string>();
    for (const archive of archives) {
      try {
        const stat = await fs.stat(archive);
        if (!stat.isFile()) continue;
        const identity = [archive, stat.ino, stat.size, stat.mtimeMs].join(':');
        let bundle = this.bundles.get(edition);
        if (bundle?.identity !== identity) {
          bundle = { identity, names: await appNames(archive, edition) };
          this.bundles.set(edition, bundle);
        }
        for (const [key, value] of bundle.names) names.set(key, value);
        break;
      } catch { /* Missing, updating or unsupported App installation. */ }
    }
    // Re-query even when the DB mtime hasn't changed: the IDE may use WAL.
    try {
      for (const [key, value] of await ideNames(db)) names.set(key, value);
    } catch { /* IDE cache unavailable. Keep any App labels. */ }
    return names;
  }
}
