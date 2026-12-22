import path from 'node:path';
import { StateStore } from './checkpoints/state-store.js';
import { acquireSingleInstanceLock } from './utils/single-instance-lock.js';

async function main(): Promise<void> {
  const dataDir = process.argv[2];
  if (!dataDir || !path.isAbsolute(dataDir)) throw new Error('Expected an absolute Pilot data directory');
  const { lock } = acquireSingleInstanceLock(path.join(dataDir, 'collector.lock'));
  if (!lock) throw new Error('Stop the collector before exporting input-state.json');
  try {
    const store = new StateStore(path.join(dataDir, 'logs', 'input-state.json'), { incremental: true });
    await store.load();
    await store.compact();
  } finally {
    lock.release();
  }
}

main().catch(error => {
  console.error('Failed to export Pilot checkpoint:', error.message);
  process.exitCode = 1;
});
