import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPilotConfig } from './pilot-config.mjs';

// Only the SDK-owned install layout opts in. A missing or invalid control
// file disables this plug-in instance; it must never fall back to another
// Pilot's production configuration. A short cache bounds hot-path reads.
export function embeddedSdkContext(moduleUrl) {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  const plugins = path.dirname(dir);
  const managed = path.dirname(plugins);
  if (path.basename(plugins) !== 'plugins' || path.basename(managed) !== 'sdk-managed') return undefined;
  const dataDir = path.dirname(managed);
  const controlPath = path.join(dir, 'pilot-sdk-instance.json');
  let expiresAt = 0;
  let current = { enabled: false };
  function readFresh() {
    const config = readPilotConfig(controlPath);
    current = config.schema === 1 ? config : { enabled: false };
    expiresAt = Date.now() + 250;
    return current;
  }
  function read() {
    return Date.now() >= expiresAt ? readFresh() : current;
  }
  return { dataDir, read, readFresh };
}
