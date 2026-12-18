// Copyright 2026 Alibaba Group Holding Limited
// SPDX-License-Identifier: Apache-2.0
import * as path from 'node:path';
import { AgentDefLoader } from './deployment/agent-def-loader.js';
import { DirectoryPluginStrategy } from './deployment/directory-plugin-strategy.js';
import { withDeployedStateLock } from './deployment/deployed-state-merge.js';
import type { DeployedAgentsState } from './types/index.js';
import { readJsonFile, writeJsonFile } from './utils/fs-utils.js';

async function main(): Promise<void> {
  const [dataDir, mode] = process.argv.slice(2);
  if (!dataDir || !path.isAbsolute(dataDir) || !['uninstall', 'rollback-all', 'rollback-profiles'].includes(mode)) {
    throw new Error('Expected an absolute Pilot data directory and a Hermes cleanup mode');
  }
  const pilotDir = path.resolve(__dirname, '..');
  const [definition] = await new AgentDefLoader({
    pilotDir, dataDir, builtinDir: path.join(pilotDir, 'agents.d'), localDir: path.join(dataDir, 'agents.d.local'),
  }).load().then(defs => defs.filter(def => def.id === 'hermes-agent'));
  if (!definition?.directoryPlugin) throw new Error('Hermes directory plugin definition unavailable');
  const file = path.join(dataDir, 'deployed-agents.json');
  const before = await readJsonFile<DeployedAgentsState>(file);
  const strategy = new DirectoryPluginStrategy(dataDir);
  const ok = await strategy.undeployHermesProfiles(definition, before?.['hermes-agent']?.targetDir, mode === 'rollback-profiles');
  if (!ok) throw new Error('Hermes plugin cleanup incomplete');
  if (mode !== 'rollback-all' || !before?.['hermes-agent']) return;
  await withDeployedStateLock(`${file}.lock`, async () => {
    const state = await readJsonFile<DeployedAgentsState>(file);
    if (!state || JSON.stringify(state['hermes-agent']) !== JSON.stringify(before['hermes-agent'])) return;
    delete state['hermes-agent'];
    await writeJsonFile(file, state);
  });
}

void main().catch(error => {
  process.stderr.write(`Hermes cleanup: ${String(error)}\n`);
  process.exitCode = 1;
});
