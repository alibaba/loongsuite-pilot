import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const processor = path.resolve('assets/hooks/workbuddy-hook-event-writer.mjs');

function runWriterAsync(input: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [processor, 'pre-tool-use'], { env }, error => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin?.end(input);
  });
}

async function readEventRecords(dataDir: string, client = 'workbuddy'): Promise<Array<Record<string, unknown>>> {
  const root = path.join(dataDir, 'state', client, 'hook-events');
  const sessionDirs = await readdir(root, { withFileTypes: true });
  const records: Array<Record<string, unknown>> = [];
  for (const sessionDir of sessionDirs) {
    if (!sessionDir.isDirectory()) continue;
    const dir = path.join(root, sessionDir.name);
    const eventFiles = (await readdir(dir)).filter(name => name.endsWith('.json'));
    for (const eventFile of eventFiles) {
      records.push(JSON.parse(await readFile(path.join(dir, eventFile), 'utf8')));
    }
  }
  return records;
}

describe('workbuddy hook event writer', () => {
  it.skipIf(process.platform === 'win32')('routes the installed POSIX wrapper by command, not by payload', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'WorkBuddy AI hook-'));
    const hooks = path.join(dataDir, 'hooks');
    const wrapper = path.join(hooks, 'workbuddy-loongsuite-pilot-hook.sh');
    try {
      await mkdir(path.join(hooks, 'shared'), { recursive: true });
      await copyFile(path.resolve('assets/hooks/workbuddy-loongsuite-pilot-hook.sh'), wrapper);
      await copyFile(processor, path.join(hooks, path.basename(processor)));
      await copyFile(path.resolve('assets/hooks/shared/decode-payload.mjs'), path.join(hooks, 'shared/decode-payload.mjs'));
      await writeFile(path.join(dataDir, 'node-bin'), process.execPath + '\n');
      const run = (args: string[], profile: string, proof: string) => execFileSync('bash', [wrapper, ...args], {
        input: JSON.stringify({ session_id: 'same-session', transcript_path: `/fixture/${profile}/same-session.jsonl`,
          agent_type: proof, prompt: 'PRIVATE_FIXTURE' }),
        encoding: 'utf8', env: { ...process.env, HOME: dataDir, LOONGSUITE_PILOT_DATA_DIR: dataDir },
      });
      expect(run(['stop'], '.workbuddy', 'workbuddy-ai')).toBe('{}\n');
      expect(run(['workbuddy-ai', 'stop'], '.workbuddy-ai', 'workbuddy')).toBe('{}\n');
      expect(await readEventRecords(dataDir)).toEqual([expect.objectContaining({ transcript_path: '/fixture/.workbuddy/same-session.jsonl', hook_event_name: 'Stop' })]);
      expect(await readEventRecords(dataDir, 'workbuddy-ai')).toEqual([expect.objectContaining({ transcript_path: '/fixture/.workbuddy-ai/same-session.jsonl', hook_event_name: 'Stop' })]);
      expect(JSON.stringify(await readEventRecords(dataDir, 'workbuddy-ai'))).not.toContain('PRIVATE_FIXTURE');
    } finally { await rm(dataDir, { recursive: true, force: true }); }
  });

  it('writes only structural fields to an immutable session event and fails open', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'workbuddy-hook-'));
    const input = JSON.stringify({
      session_id: 'safe-session',
      transcript_path: '/tmp/safe/session.jsonl',
      cwd: '/tmp/safe',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      call_id: 'safe-call',
      prompt: 'DO_NOT_PERSIST_PROMPT',
      tool_input: { command: 'DO_NOT_PERSIST_ARGUMENTS' },
      tool_response: 'DO_NOT_PERSIST_RESULT',
    });
    const output = execFileSync(process.execPath, [processor, 'pre-tool-use'], {
      input,
      encoding: 'utf8',
      env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir },
    });
    expect(output.trim()).toBe('{}');
    const records = await readEventRecords(dataDir);
    expect(records).toHaveLength(1);
    const text = JSON.stringify(records[0]);
    expect(text).toContain('safe-session');
    expect(text).toContain('safe-call');
    expect(text).not.toContain('DO_NOT_PERSIST');

    expect(() => execFileSync(process.execPath, [processor, 'stop'], {
      input: '{bad-json', encoding: 'utf8', env: { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir },
    })).not.toThrow();
  });

  it('derives the Pilot data directory from its installed hooks directory', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'workbuddy-hook-installed-'));
    const hooksDir = path.join(dataDir, 'hooks');
    const installedProcessor = path.join(hooksDir, 'workbuddy-hook-event-writer.mjs');
    await mkdir(hooksDir, { recursive: true });
    await copyFile(processor, installedProcessor);
    // The processor imports ./shared/decode-payload.mjs; a real install ships it alongside.
    await mkdir(path.join(hooksDir, 'shared'), { recursive: true });
    await copyFile(
      path.resolve('assets/hooks/shared/decode-payload.mjs'),
      path.join(hooksDir, 'shared', 'decode-payload.mjs'),
    );

    execFileSync(process.execPath, [installedProcessor, 'session-start'], {
      input: JSON.stringify({
        session_id: 'installed-session',
        transcript_path: '/tmp/installed-session.jsonl',
      }),
      encoding: 'utf8',
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key !== 'LOONGSUITE_PILOT_DATA_DIR'),
      ),
    });

    expect(await readEventRecords(dataDir)).toMatchObject([
      { session_id: 'installed-session' },
    ]);
  });

  it('does not share a writable file between concurrent Hook processes', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'workbuddy-hook-concurrent-'));
    const env = { ...process.env, LOONGSUITE_PILOT_DATA_DIR: dataDir };
    await Promise.all(Array.from({ length: 24 }, (_, index) =>
      runWriterAsync(
        JSON.stringify({
          session_id: 'parallel-session',
          transcript_path: '/tmp/parallel-session.jsonl',
          hook_event_name: 'PreToolUse',
          tool_name: 'ParallelTool',
          call_id: `call-${index}`,
        }),
        env,
      )));

    const records = await readEventRecords(dataDir);
    expect(records).toHaveLength(24);
    expect(new Set(records.map(record => record.tool_call_id)).size).toBe(24);
  });

  it('re-creates the session directory and retries the write on ENOENT', async () => {
    // A concurrent collector consumes hook events and removes the emptied
    // session directory. When that rmdir lands between the writer's mkdir and
    // its writeFileSync, the write fails with ENOENT and the outer catch would
    // silently swallow the Stop/prompt boundary (the hook fires once per
    // event — there is no second chance). The retry closes the window
    // deterministically; the interleaving itself cannot be timed from outside,
    // so the structure is pinned here instead of being raced in a fixture.
    const source = await readFile(processor, 'utf8');
    expect(source).toContain("if (error?.code !== 'ENOENT') throw error;");
    // The retry re-creates the directory before re-attempting the write, and
    // the retry is the only mkdirSync after the initial one.
    const mkdirCalls = source.match(/fs\.mkdirSync\(dir, \{ recursive: true, mode: 0o700 \}\)/g) ?? [];
    expect(mkdirCalls.length).toBe(2);
    const retryIndex = source.indexOf("if (error?.code !== 'ENOENT') throw error;");
    const secondMkdir = source.indexOf('fs.mkdirSync(dir, { recursive: true, mode: 0o700 })', retryIndex);
    expect(secondMkdir).toBeGreaterThan(retryIndex);
  });
});
