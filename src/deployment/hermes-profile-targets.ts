import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const HERMES_PILOT_PLUGIN = 'loongsuite-pilot';
export const HERMES_PILOT_MARKER = '.loongsuite-pilot-managed.json';
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Hermes uses these to distinguish live profiles from cache/heartbeat shells.
const PROFILE_IDENTITY = ['config.yaml', '.env', 'SOUL.md', 'profile.yaml', 'auth.json', 'state.db'];

export interface HermesProfileTarget {
  name: string;
  home: string;
  targetDir: string;
  /** Discovered beneath the configured root, not itself the configured home. */
  discovered: boolean;
}

async function entry(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function makeTarget(home: string, name: string, discovered: boolean): HermesProfileTarget {
  return { home, name, targetDir: path.join(home, 'plugins', HERMES_PILOT_PLUGIN), discovered };
}

/** Enumerate one declared Hermes installation; never follow implicit profile or plugin symlinks. */
export async function hermesProfileTargets(primaryDir: string, cleanup = false): Promise<{
  targets: HermesProfileTarget[];
  failures: string[];
}> {
  const targetDir = path.resolve(primaryDir);
  const plugins = path.dirname(targetDir);
  if (path.basename(plugins) !== 'plugins' || path.basename(targetDir) !== HERMES_PILOT_PLUGIN) {
    throw new Error('Hermes profile discovery requires a <home>/plugins/loongsuite-pilot target');
  }
  const home = path.dirname(plugins);
  const parent = path.dirname(home);
  const name = path.basename(home);
  const explicitNamed = path.basename(parent) === 'profiles' && name !== 'default' && name === name.trim() && PROFILE.test(name);
  const primary = makeTarget(home, explicitNamed ? name : 'default', false);
  const targets: HermesProfileTarget[] = [];
  const failures: string[] = [];

  async function include(target: HermesProfileTarget) {
    const pluginParent = await entry(path.dirname(target.targetDir));
    if (pluginParent && !pluginParent.isDirectory()) {
      failures.push(`${target.name}: plugins is not a regular directory`);
      return;
    }
    targets.push(target);
  }

  await include(primary);
  // An operator who has pointed Pilot at a single named home keeps that scope.
  if (explicitNamed) return { targets, failures };

  const profileRoot = path.join(home, 'profiles');
  try {
    const root = await entry(profileRoot);
    if (!root) return { targets, failures };
    if (!root.isDirectory()) return { targets, failures: [...failures, 'profiles is not a regular directory'] };
    const names = await fs.readdir(profileRoot, { withFileTypes: true });
    names.sort((a, b) => a.name.localeCompare(b.name));
    for (const dir of names) {
      if (!dir.isDirectory() || dir.name === 'default' || dir.name !== dir.name.trim() || !PROFILE.test(dir.name)) continue;
      const target = makeTarget(path.join(profileRoot, dir.name), dir.name, true);
      try {
        if (!(await entry(target.home))?.isDirectory()) continue;
        if (!cleanup) {
          if (await entry(path.join(profileRoot, '.deleted', dir.name))) continue;
          let identity = false;
          for (const marker of PROFILE_IDENTITY) {
            if ((await entry(path.join(target.home, marker)))?.isFile()) { identity = true; break; }
          }
          if (!identity) continue;
        }
        await include(target);
      } catch (error) {
        failures.push(`${dir.name}: ${(error as NodeJS.ErrnoException).code ?? 'cannot inspect profile'}`);
      }
    }
  } catch (error) {
    failures.push(`profiles: ${(error as NodeJS.ErrnoException).code ?? 'cannot enumerate'}`);
  }
  return { targets, failures };
}
