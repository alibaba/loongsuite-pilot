// Run only against a freshly unpacked Pilot release, before installing its files.
import { access, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
await access(path.join(root, 'VERSION'));
const windows = process.platform === 'win32';
const extensions = windows ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
const definition = path.join('agents.d', 'trae-agent.json');
const roots = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
const candidates = roots.flatMap(dir => extensions.map(ext =>
  path.resolve(dir.replace(/^"|"$/g, ''), 'trae-cli' + ext)));

// Updaters and services often have a narrower PATH than the install shell.
const cacheDir = process.argv[3];
if (cacheDir) {
  try {
    const version = (await readFile(path.join(cacheDir, 'current'), 'utf8')).trim();
    if (version && !version.startsWith('.') && path.basename(version) === version) {
      const prior = JSON.parse(await readFile(path.join(cacheDir, 'versions', version, definition), 'utf8'));
      for (const cli of prior?.detection?.paths ?? []) {
        if (typeof cli === 'string' && path.isAbsolute(cli) && extensions.some(ext =>
          path.basename(cli).toLowerCase() === 'trae-cli' + ext.toLowerCase())) candidates.push(cli);
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Could not reuse previous trae-agent detection; checking PATH.');
  }
}

const file = path.join(root, definition);
for (const cli of candidates) {
  try {
    if (!(await stat(cli)).isFile()) continue;
    await access(cli, constants.X_OK);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) continue;
    throw err;
  }
  const def = JSON.parse(await readFile(file, 'utf8'));
  def.detection.paths = [cli];
  await writeFile(file, JSON.stringify(def, null, 2) + '\n');
  process.exit(0);
}
await rm(file, { force: true });
await rm(path.join(root, 'assets', 'collectors', 'trae-agent'), { recursive: true, force: true });
