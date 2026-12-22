import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const preload = fileURLToPath(new URL('../../../assets/hooks/qodercli-token-intercept.mjs', import.meta.url));

describe('retired Qoder CLI preload', () => {
  it.each([false, true])('is importable without recording anything (repository scope: %s)', async repositoryScoped => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-qoder-retired-preload-'));
    try {
      const config = path.join(home, 'config.json');
      if (repositoryScoped) await fs.writeFile(config, JSON.stringify({ privacy: { includeRepositories: ['*/repo.git'] } }));
      const script = `
        const response = {
          id: 'chatcmpl-test', model: 'test-model', choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
        };
        console.log(JSON.parse(JSON.stringify(response)).id);
        JSON.stringify({ messages: [{ role: 'system', content: 'x'.repeat(120) }] });
      `;
      const result = spawnSync(process.execPath, ['--import', preload, '-e', script], {
        env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_DATA_COLLECTION_CONFIG: config,
          LOONGSUITE_PILOT_DATA_DIR: path.join(home, '.loongsuite-pilot'), NODE_OPTIONS: '' },
        encoding: 'utf-8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('chatcmpl-test');
      await expect(fs.access(path.join(home, '.loongsuite-pilot', 'logs', 'qodercli-intercept.jsonl')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
