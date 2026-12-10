import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DirectoryPluginStrategy } from '../../../src/deployment/directory-plugin-strategy.js';
import type { AgentDefinition } from '../../../src/types/index.js';

vi.mock('../../../src/utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../../src/deployment/detect-utils.js', () => ({
  detectAgent: vi.fn(),
}));

import { detectAgent } from '../../../src/deployment/detect-utils.js';

const MARKER_FILE = '.loongsuite-pilot-managed.json';

describe('DirectoryPluginStrategy', () => {
  let tmpDir: string;
  let sourceDir: string;
  let targetDir: string;
  let strategy: DirectoryPluginStrategy;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'directory-plugin-'));
    sourceDir = path.join(tmpDir, 'source');
    targetDir = path.join(tmpDir, 'plugins', 'loongsuite-pilot');
    strategy = new DirectoryPluginStrategy(path.join(tmpDir, 'pilot-data'));

    await fs.mkdir(path.join(sourceDir, 'nested'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'plugin.yaml'), 'name: loongsuite-pilot\n');
    await fs.writeFile(path.join(sourceDir, 'nested', 'plugin.py'), 'VERSION = 1\n');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeDef(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
    return {
      id: 'hermes-agent',
      displayName: 'Hermes Agent',
      deployMode: 'directory-plugin',
      detection: { paths: ['/tmp/hermes'], commands: ['hermes'] },
      directoryPlugin: { sourceDir, targetDir },
      ...overrides,
    };
  }

  async function readMarker(): Promise<Record<string, unknown>> {
    return JSON.parse(
      await fs.readFile(path.join(targetDir, MARKER_FILE), 'utf8'),
    ) as Record<string, unknown>;
  }

  function withActivation(def: AgentDefinition): AgentDefinition {
    return {
      ...def,
      directoryPlugin: {
        ...def.directoryPlugin!,
        activation: {
          command: '/opt/hermes/bin/hermes',
          probeArgs: ['plugins', 'enable', '--help'],
          enableArgs: ['plugins', 'enable', 'loongsuite-pilot'],
          disableArgs: ['plugins', 'disable', 'loongsuite-pilot'],
        },
      },
    };
  }

  function deployUnderRestrictiveUmask(dataDir: string, definition: AgentDefinition, pretendRoot: boolean) {
    return spawnSync(process.execPath, [
      path.resolve('node_modules/vite-node/vite-node.mjs'),
      path.resolve('tests/fixtures/directory-plugin-umask-child.ts'),
    ], {
      encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, NODE_OPTIONS: '', BUN_OPTIONS: '', NODE_PATH: '',
        PILOT_TEST_DIRECTORY_OPTIONS: JSON.stringify({ dataDir, definition, pretendRoot }) },
    });
  }

  it('delegates detection and returns false when the agent is absent', async () => {
    vi.mocked(detectAgent).mockResolvedValue(false);
    const def = makeDef();

    await expect(strategy.detect(def)).resolves.toBe(false);
    expect(detectAgent).toHaveBeenCalledWith(def.detection);
  });

  it('detects the resolved native entry before the first configuration directory exists', async () => {
    vi.mocked(detectAgent).mockResolvedValue(false);
    const executable = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
    const entry = path.join(tmpDir, executable);
    await fs.writeFile(entry, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const def = withActivation(makeDef());
    def.detection = { paths: [path.join(tmpDir, '.hermes')], commands: [executable] };
    def.directoryPlugin!.activation!.command = entry;
    expect(await strategy.detect(def)).toBe(true);
    expect(await fs.stat(targetDir).then(() => true, () => false)).toBe(false);
    if (process.platform !== 'win32') {
      await fs.chmod(entry, 0o644);
      expect(await strategy.detect(def)).toBe(false);
    }
    await fs.unlink(entry);
    // The default command must be absent from every fallback location used by
    // the fixture, including the test runner's user installs.
    vi.stubEnv('HOME', tmpDir);
    vi.stubEnv('USERPROFILE', tmpDir);
    vi.stubEnv('HERMES_CLI', '');
    vi.stubEnv('PATH', tmpDir);
    try {
      def.directoryPlugin!.activation!.command = executable;
      expect(await strategy.detect(def)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('requires the activation executable even when the home directory detects Hermes', async () => {
    const actual = await vi.importActual<typeof import('../../../src/deployment/detect-utils.js')>(
      '../../../src/deployment/detect-utils.js',
    );
    vi.mocked(detectAgent).mockImplementation(actual.detectAgent);
    const hermesHome = path.join(tmpDir, '.hermes');
    await fs.mkdir(hermesHome);
    const command = path.join(tmpDir, 'hermes-cli');
    const def = withActivation(makeDef());
    def.detection = { paths: [hermesHome], commands: ['hermes'] };
    def.directoryPlugin!.activation!.command = command;

    await expect(detectAgent(def.detection)).resolves.toBe(true);
    await expect(strategy.detect(def)).resolves.toBe(false);
    await fs.writeFile(command, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await expect(strategy.detect(def)).resolves.toBe(true);

    if (process.platform !== 'win32') {
      await fs.chmod(command, 0o644);
      await expect(strategy.detect(def)).resolves.toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('notices a CLI installed on PATH after an earlier miss', async () => {
    vi.mocked(detectAgent).mockResolvedValue(true);
    const command = `hermes-test-${path.basename(tmpDir)}`;
    const def = withActivation(makeDef());
    def.directoryPlugin!.activation!.command = command;
    const previousPath = process.env.PATH;
    process.env.PATH = `${tmpDir}${path.delimiter}${previousPath ?? ''}`;
    try {
      await expect(strategy.detect(def)).resolves.toBe(false);
      await fs.writeFile(path.join(tmpDir, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await expect(strategy.detect(def)).resolves.toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('finds a later Hermes venv install outside PATH and uses it for activation', async () => {
    const actual = await vi.importActual<typeof import('../../../src/deployment/detect-utils.js')>(
      '../../../src/deployment/detect-utils.js',
    );
    vi.mocked(detectAgent).mockImplementation(actual.detectAgent);
    const previous = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      HERMES_CLI: process.env.HERMES_CLI,
    };
    const hermesHome = path.join(tmpDir, '.hermes');
    const executable = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
    const cli = path.join(
      hermesHome, 'hermes-agent', 'venv',
      process.platform === 'win32' ? 'Scripts' : 'bin', executable,
    );
    const commands: string[] = [];
    class RecordingStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(command: string): Promise<{ stdout: string; stderr: string }> {
        commands.push(command);
        return { stdout: '', stderr: '' };
      }
    }
    const recordingStrategy = new RecordingStrategy();
    const def = withActivation(makeDef());
    def.detection = { paths: [hermesHome], commands: [executable] };
    def.directoryPlugin!.activation!.command = executable; // value resolved when the daemon started
    process.env.PATH = tmpDir;
    process.env.HOME = tmpDir;
    process.env.USERPROFILE = tmpDir;
    delete process.env.HERMES_CLI;
    try {
      await fs.mkdir(hermesHome);
      await expect(recordingStrategy.detect(def)).resolves.toBe(false);

      await fs.mkdir(path.dirname(cli), { recursive: true });
      await fs.writeFile(cli, 'Hermes CLI fixture\n', { mode: 0o755 });
      await expect(recordingStrategy.detect(def)).resolves.toBe(true);
      await expect(recordingStrategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(commands).toEqual([cli, cli]); // probe and enable

      await expect(recordingStrategy.undeploy(def)).resolves.toBe(true);
      expect(commands).toEqual([cli, cli, cli, cli]); // probe and disable

      // An earlier load may also have frozen the now-removed venv path.
      def.directoryPlugin!.activation!.command = process.platform === 'win32'
        ? cli.replace(/\\/g, '/')
        : cli;
      await fs.rm(hermesHome, { recursive: true });
      const userCli = path.join(tmpDir, '.local', 'bin', executable);
      await fs.mkdir(path.dirname(userCli), { recursive: true });
      await fs.writeFile(userCli, 'Hermes CLI fixture\n', { mode: 0o755 });
      await expect(recordingStrategy.detect(def)).resolves.toBe(true);
      await expect(recordingStrategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(commands.slice(4)).toEqual([userCli, userCli]);

      process.env.HERMES_CLI = path.join(tmpDir, 'missing-override');
      def.directoryPlugin!.activation!.command = process.env.HERMES_CLI;
      await expect(recordingStrategy.detect(def)).resolves.toBe(false);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('copies a plugin directory and writes its ownership marker', async () => {
    const def = makeDef();
    await expect(strategy.needsDeploy(def)).resolves.toBe(true);

    await expect(strategy.deploy(def)).resolves.toMatchObject({
      success: true,
      agentId: 'hermes-agent',
      deployMode: 'directory-plugin',
    });

    await expect(fs.readFile(path.join(targetDir, 'plugin.yaml'), 'utf8'))
      .resolves.toBe('name: loongsuite-pilot\n');
    await expect(fs.readFile(path.join(targetDir, 'nested', 'plugin.py'), 'utf8'))
      .resolves.toBe('VERSION = 1\n');
    expect(await readMarker()).toMatchObject({
      schemaVersion: 1,
      owner: 'loongsuite-pilot',
      agentId: 'hermes-agent',
      sourceHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      dataDir: path.join(tmpDir, 'pilot-data'),
    });
  });

  it('activates supported target plugins and records the activation contract', async () => {
    const commands: string[][] = [];
    class RecordingStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(
        _command: string,
        args: string[],
      ): Promise<{ stdout: string; stderr: string }> {
        commands.push(args);
        return { stdout: '', stderr: '' };
      }
    }
    const activatedStrategy = new RecordingStrategy();
    const def = withActivation(makeDef());

    await expect(activatedStrategy.deploy(def)).resolves.toMatchObject({ success: true });
    expect(commands).toEqual([
      ['plugins', 'enable', '--help'],
      ['plugins', 'enable', 'loongsuite-pilot'],
    ]);
    expect(await readMarker()).toMatchObject({
      activationHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    await expect(activatedStrategy.needsDeploy(def)).resolves.toBe(false);

    await expect(activatedStrategy.undeploy(def)).resolves.toBe(true);
    expect(commands.slice(-2)).toEqual([
      ['plugins', 'enable', '--help'],
      ['plugins', 'disable', 'loongsuite-pilot'],
    ]);
  });

  it.skipIf(process.platform === 'win32')('keeps the managed marker readable after root deployment and activation with umask 077', async () => {
    await fs.mkdir(path.dirname(targetDir), { recursive: true });
    const child = deployUnderRestrictiveUmask(path.join(tmpDir, 'pilot-data'), withActivation(makeDef()), true);
    expect(child.status, child.stderr).toBe(0);
    expect((await fs.stat(targetDir)).mode & 0o777).toBe(0o755);
    expect((await fs.stat(path.join(targetDir, MARKER_FILE))).mode & 0o777).toBe(0o644);
    expect(await readMarker()).toMatchObject({ dataDir: path.join(tmpDir, 'pilot-data'), activationStatus: 'activated' });
  });

  it.skipIf(process.platform !== 'linux' || process.getuid?.() !== 0)(
    'lets the real Hermes plugin resolve the managed data root after dropping to uid 1000', async () => {
      const home = path.join(tmpDir, 'user');
      const hermesHome = path.join(home, '.hermes');
      const managedData = path.join(tmpDir, 'shared-pilot');
      await fs.chmod(tmpDir, 0o755);
      await fs.mkdir(hermesHome, { recursive: true, mode: 0o755 });
      await fs.chown(home, 1000, 1000);
      await fs.chown(hermesHome, 1000, 1000);
      await fs.mkdir(managedData, { mode: 0o755 });
      await fs.writeFile(path.join(managedData, 'config.json'), '{}\n', { mode: 0o644 });
      const target = path.join(hermesHome, 'plugins', 'loongsuite-pilot');
      const def = withActivation(makeDef({
        detection: { paths: [hermesHome], commands: [] },
        directoryPlugin: { sourceDir: path.resolve('assets/plugins/hermes-agent/loongsuite-pilot'), targetDir: target },
      }));
      {
        const activated = deployUnderRestrictiveUmask(managedData, def, false);
        expect(activated.status, activated.stderr).toBe(0);
        const plugin = path.join(target, '__init__.py');
        const python = spawnSync('python3', ['-c', [
          'import importlib.util, json, sys',
          'spec = importlib.util.spec_from_file_location("pilot_hermes", sys.argv[1])',
          'module = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(module)',
          'print(json.dumps({"data": str(module._data_dir()), "config": str(module._config_path())}))',
        ].join('\n'), plugin], {
          uid: 1000, gid: 1000, encoding: 'utf8',
          env: { ...process.env, HOME: home, LOONGSUITE_PILOT_DATA_DIR: '', AGENT_DATA_COLLECTION_CONFIG: '', PYTHONDONTWRITEBYTECODE: '1' },
        });
        expect(python.status, python.stderr).toBe(0);
        expect(JSON.parse(python.stdout)).toEqual({ data: managedData, config: path.join(managedData, 'config.json') });
      }
    },
  );

  it('only appends optional enable arguments advertised by the target CLI', async () => {
    const commands: string[][] = [];
    class RecordingStrategy extends DirectoryPluginStrategy {
      constructor(private readonly help: string) {
        super();
      }

      protected override async runActivationCommand(
        _command: string,
        args: string[],
      ): Promise<{ stdout: string; stderr: string }> {
        commands.push(args);
        return {
          stdout: args.includes('--help') ? this.help : '',
          stderr: '',
        };
      }
    }
    const def = withActivation(makeDef());
    def.directoryPlugin!.activation!.optionalEnableArgs = ['--no-allow-tool-override'];

    await expect(new RecordingStrategy(
      'usage: hermes plugins enable [--no-allow-tool-override] name',
    ).deploy(def)).resolves.toMatchObject({ success: true });
    expect(commands.slice(-1)).toEqual([[
      'plugins', 'enable', 'loongsuite-pilot', '--no-allow-tool-override',
    ]]);

    commands.length = 0;
    await expect(new RecordingStrategy(
      'usage: hermes plugins enable [-h] name',
    ).deploy(def)).resolves.toMatchObject({ success: true });
    expect(commands.slice(-1)).toEqual([['plugins', 'enable', 'loongsuite-pilot']]);
  });

  it('keeps compatibility with targets that do not expose activation commands', async () => {
    const commands: string[][] = [];
    class LegacyStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(
        _command: string,
        args: string[],
      ): Promise<{ stdout: string; stderr: string }> {
        commands.push(args);
        if (args.includes('--help')) {
          throw Object.assign(new Error('unknown command: plugins'), {
            code: 2,
            stderr: 'unknown command: plugins',
          });
        }
        return { stdout: '', stderr: '' };
      }
    }
    const legacyStrategy = new LegacyStrategy();
    const def = withActivation(makeDef());

    await expect(legacyStrategy.deploy(def)).resolves.toMatchObject({ success: true });
    expect(commands).toEqual([['plugins', 'enable', '--help']]);
    expect(await readMarker()).toMatchObject({
      activationHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      activationStatus: 'unsupported',
    });
    await expect(legacyStrategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('keeps activation pending when the probe times out', async () => {
    class TimedOutProbeStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(): Promise<{ stdout: string; stderr: string }> {
        throw Object.assign(new Error('probe timed out'), {
          code: 'ETIMEDOUT',
          killed: true,
        });
      }
    }
    const timedOutStrategy = new TimedOutProbeStrategy();
    const def = withActivation(makeDef());

    const result = await timedOutStrategy.deploy(def);
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('probe timed out');
    expect(await readMarker()).not.toHaveProperty('activationHash');
    await expect(timedOutStrategy.needsDeploy(def)).resolves.toBe(true);
  });

  it('passes the configured activation timeout to probe and enable commands', async () => {
    const calls: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
    class TimeoutRecordingStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(
        _command: string,
        args: string[],
        timeoutMs?: number,
      ): Promise<{ stdout: string; stderr: string }> {
        calls.push({ args, timeoutMs });
        return { stdout: '', stderr: '' };
      }
    }
    const def = withActivation(makeDef());
    def.directoryPlugin!.activation!.timeoutMs = 45_000;

    await expect(new TimeoutRecordingStrategy().deploy(def))
      .resolves.toMatchObject({ success: true });
    expect(calls).toEqual([
      { args: ['plugins', 'enable', '--help'], timeoutMs: 45_000 },
      { args: ['plugins', 'enable', 'loongsuite-pilot'], timeoutMs: 45_000 },
    ]);
  });

  it('leaves activation pending when a supported target rejects enablement', async () => {
    class FailingActivationStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(
        _command: string,
        args: string[],
      ): Promise<{ stdout: string; stderr: string }> {
        if (!args.includes('--help')) throw Object.assign(new Error('enable failed'), { code: 1 });
        return { stdout: '', stderr: '' };
      }
    }
    const failingStrategy = new FailingActivationStrategy();
    const def = withActivation(makeDef());

    const result = await failingStrategy.deploy(def);
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('enable failed');
    expect(await readMarker()).not.toHaveProperty('activationHash');
    await expect(failingStrategy.needsDeploy(def)).resolves.toBe(true);
  });

  it('is idempotent when source and managed target are unchanged', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);
    const firstMarker = await readMarker();

    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
    expect((await strategy.deploy(def)).success).toBe(true);
    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
    expect(await readMarker()).toEqual(firstMarker);
  });

  it('redeploys when the Pilot data directory changes', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    const newDataDir = path.join(tmpDir, 'other-pilot-data');
    const movedStrategy = new DirectoryPluginStrategy(newDataDir);

    await expect(movedStrategy.needsDeploy(def)).resolves.toBe(true);
    expect((await movedStrategy.deploy(def)).success).toBe(true);
    expect(await readMarker()).toMatchObject({ dataDir: newDataDir });
    await expect(movedStrategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('ignores Python runtime artifacts added to the managed target', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    const pycacheDir = path.join(targetDir, 'nested', '__pycache__');
    await fs.mkdir(pycacheDir, { recursive: true });
    await fs.writeFile(path.join(pycacheDir, 'plugin.cpython-312.pyc'), 'bytecode\n');
    await fs.writeFile(path.join(targetDir, 'legacy.pyc'), 'legacy bytecode\n');
    await fs.writeFile(path.join(targetDir, 'optimized.pyo'), 'optimized bytecode\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('detects an ordinary extra file even inside a runtime cache directory', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    const pycacheDir = path.join(targetDir, 'nested', '__pycache__');
    await fs.mkdir(pycacheDir, { recursive: true });
    await fs.writeFile(path.join(pycacheDir, 'unexpected.txt'), 'unexpected\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
  });

  it('still detects tampering of a source-managed Python runtime artifact', async () => {
    await fs.writeFile(path.join(sourceDir, 'managed.pyc'), 'managed bytecode\n');
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    await fs.writeFile(path.join(targetDir, 'managed.pyc'), 'tampered bytecode\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
  });

  it('updates a managed target when the source version changes', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);
    const oldHash = (await readMarker()).sourceHash;

    await fs.writeFile(path.join(sourceDir, 'nested', 'plugin.py'), 'VERSION = 2\n');
    await fs.writeFile(path.join(sourceDir, 'new-module.py'), 'ENABLED = True\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
    expect((await strategy.deploy(def)).success).toBe(true);
    await expect(fs.readFile(path.join(targetDir, 'nested', 'plugin.py'), 'utf8'))
      .resolves.toBe('VERSION = 2\n');
    await expect(fs.readFile(path.join(targetDir, 'new-module.py'), 'utf8'))
      .resolves.toBe('ENABLED = True\n');
    expect((await readMarker()).sourceHash).not.toBe(oldHash);
    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('detects managed content tampering and self-heals from source', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    await fs.writeFile(path.join(targetDir, 'nested', 'plugin.py'), 'TAMPERED = True\n');
    await fs.writeFile(path.join(targetDir, 'unexpected.py'), 'unexpected\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
    expect((await strategy.deploy(def)).success).toBe(true);
    await expect(fs.readFile(path.join(targetDir, 'nested', 'plugin.py'), 'utf8'))
      .resolves.toBe('VERSION = 1\n');
    await expect(fs.stat(path.join(targetDir, 'unexpected.py'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('refuses to overwrite an unmanaged non-empty target', async () => {
    const def = makeDef();
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'user-plugin.py'), 'keep me\n');

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
    const result = await strategy.deploy(def);
    expect(result).toMatchObject({
      success: false,
      agentId: 'hermes-agent',
      deployMode: 'directory-plugin',
    });
    expect(result.error).toContain('refusing to overwrite unmanaged non-empty directory');
    await expect(fs.readFile(path.join(targetDir, 'user-plugin.py'), 'utf8'))
      .resolves.toBe('keep me\n');
  });

  it('only undeploys a directory managed for the same agent', async () => {
    const def = makeDef();
    expect((await strategy.deploy(def)).success).toBe(true);

    const otherAgent = makeDef({ id: 'other-agent' });
    await expect(strategy.undeploy(otherAgent)).resolves.toBe(false);
    await expect(fs.stat(targetDir)).resolves.toMatchObject({});

    await expect(strategy.undeploy(def)).resolves.toBe(true);
    await expect(fs.stat(targetDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(strategy.undeploy(def)).resolves.toBe(true);
  });

  it('treats an invalid marker as unmanaged and preserves the target', async () => {
    const def = makeDef();
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'user-plugin.py'), 'keep me\n');
    await fs.writeFile(path.join(targetDir, MARKER_FILE), JSON.stringify({
      schemaVersion: 99,
      owner: 'loongsuite-pilot',
      agentId: 'hermes-agent',
      sourceHash: `sha256:${'0'.repeat(64)}`,
    }));

    await expect(strategy.needsDeploy(def)).resolves.toBe(true);
    await expect(strategy.deploy(def)).resolves.toMatchObject({ success: false });
    await expect(strategy.undeploy(def)).resolves.toBe(false);
    await expect(fs.readFile(path.join(targetDir, 'user-plugin.py'), 'utf8'))
      .resolves.toBe('keep me\n');
  });

  it('allows first deployment into an existing empty target', async () => {
    const def = makeDef();
    await fs.mkdir(targetDir, { recursive: true });

    await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
    await expect(strategy.needsDeploy(def)).resolves.toBe(false);
  });

  it('cleans the staging directory when copying fails', async () => {
    class FailingCopyStrategy extends DirectoryPluginStrategy {
      protected override async copyDirectoryContents(
        _sourceDir: string,
        _targetDir: string,
      ): Promise<void> {
        throw new Error('copy failed');
      }
    }

    const result = await new FailingCopyStrategy().deploy(makeDef());
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('copy failed');

    const pluginParent = path.dirname(targetDir);
    const entries = await fs.readdir(pluginParent);
    expect(entries.filter(name => name.startsWith('.loongsuite-pilot.loongsuite-pilot-')))
      .toEqual([]);
  });

  describe('Hermes profile deployment', () => {
    const calls: Array<{ home: string | undefined; args: string[] }> = [];
    let failHome: string | undefined;
    let rejectProfileOption: boolean;
    let home: string;
    let def: AgentDefinition;
    class ScopedStrategy extends DirectoryPluginStrategy {
      protected override async runActivationCommand(
        _command: string, args: string[], _timeout?: number, _identity?: unknown, env?: NodeJS.ProcessEnv,
      ) {
        calls.push({ home: env?.HERMES_HOME, args });
        if (rejectProfileOption && args.includes('--profile')) {
          throw Object.assign(new Error('unrecognized arguments: --profile default'), { code: 2 });
        }
        if (failHome && env?.HERMES_HOME === failHome && !args.includes('--help') && args.includes('enable')) {
          throw new Error('test profile enable failed');
        }
        return { stdout: '--no-allow-tool-override', stderr: '' };
      }
    }
    const installed = (profileHome: string) => path.join(profileHome, 'plugins', 'loongsuite-pilot');
    async function makeProfile(name: string, identity = true) {
      const dir = path.join(home, 'profiles', name);
      await fs.mkdir(dir, { recursive: true });
      if (identity) await fs.writeFile(path.join(dir, 'config.yaml'), 'plugins:\n  enabled: [another-plugin]\n');
      return dir;
    }

    beforeEach(async () => {
      calls.length = 0;
      failHome = undefined;
      rejectProfileOption = false;
      home = path.join(tmpDir, 'custom Hermes');
      await fs.mkdir(home);
      def = withActivation(makeDef({
        detection: { paths: [home], commands: ['hermes'] },
        directoryPlugin: { sourceDir, targetDir: installed(home), hermesProfiles: true },
      }));
      strategy = new ScopedStrategy(path.join(tmpDir, 'pilot-data'));
    });

    it('enables the root and each real profile, scopes the sticky default, and repairs only missing copies', async () => {
      const ops = await makeProfile('ops');
      const support = await makeProfile('support');
      const ghost = await makeProfile('ghost', false);
      const deleted = await makeProfile('deleted');
      await fs.mkdir(path.join(home, 'profiles/.deleted'));
      await fs.writeFile(path.join(home, 'profiles/.deleted/deleted'), '{}');
      await fs.writeFile(path.join(home, 'active_profile'), 'support\n');
      expect(await strategy.deploy(def)).toMatchObject({ success: true });
      expect(calls.filter(c => !c.args.includes('--help'))).toEqual([
        { home, args: ['--profile', 'default', 'plugins', 'enable', 'loongsuite-pilot'] },
        { home: ops, args: ['plugins', 'enable', 'loongsuite-pilot'] },
        { home: support, args: ['plugins', 'enable', 'loongsuite-pilot'] },
      ]);
      for (const [dir, name] of [[home, 'default'], [ops, 'ops'], [support, 'support']]) {
        const marker = JSON.parse(await fs.readFile(path.join(installed(dir), MARKER_FILE), 'utf8'));
        expect(marker).toMatchObject({ hermesProfile: name, activationStatus: 'activated' });
      }
      await expect(fs.stat(installed(ghost))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(installed(deleted))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(strategy.needsDeploy(def)).resolves.toBe(false);
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true, skipped: true });

      calls.length = 0;
      const late = await makeProfile('late');
      await fs.rm(installed(support), { recursive: true });
      await expect(strategy.needsDeploy(def)).resolves.toBe(true);
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(calls.filter(c => !c.args.includes('--help')).map(c => c.home)).toEqual([late, support]);
      await expect(strategy.needsDeploy(def)).resolves.toBe(false);
    });

    it('does not hide partial activation and retries only the failed profile', async () => {
      const first = await makeProfile('first');
      const healthy = await makeProfile('healthy');
      failHome = first;
      const result = await strategy.deploy(def);
      expect(result).toMatchObject({ success: false, cleanupRequired: true });
      expect(result.error).toContain('first: Error: test profile enable failed');
      expect(JSON.parse(await fs.readFile(path.join(installed(first), MARKER_FILE), 'utf8'))).not.toHaveProperty('activationStatus');
      expect(JSON.parse(await fs.readFile(path.join(installed(healthy), MARKER_FILE), 'utf8'))).toHaveProperty('activationStatus', 'activated');
      expect(await strategy.needsDeploy(def)).toBe(true);
      calls.length = 0;
      failHome = undefined;
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(calls.map(c => c.home)).toEqual([first, first]);
    });

    it('keeps a directly configured named home single-profile', async () => {
      const ops = await makeProfile('ops');
      const support = await makeProfile('support');
      def.directoryPlugin!.targetDir = installed(ops);
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(calls.map(c => c.home)).toEqual([ops, ops]);
      await expect(fs.stat(installed(home))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(installed(support))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('works with a legacy CLI only when unscoped activation will not use the sticky profile', async () => {
      rejectProfileOption = true;
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
      expect(calls.map(c => c.args)).toEqual([
        ['--profile', 'default', 'plugins', 'enable', '--help'],
        ['plugins', 'enable', '--help'],
        ['plugins', 'enable', 'loongsuite-pilot'],
      ]);
      await fs.rm(installed(home), { recursive: true });
      await fs.writeFile(path.join(home, 'active_profile'), 'support');
      calls.length = 0;
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: false });
      expect(calls).toHaveLength(1);
    });

    it('cleans only Pilot copies, including a recorded root after env drift and retired profiles', async () => {
      const support = await makeProfile('support');
      await expect(strategy.deploy(def)).resolves.toMatchObject({ success: true });
      // A profile may have lost the identity files by the time Pilot uninstalls.
      await fs.rm(path.join(support, 'config.yaml'));
      const user = await makeProfile('user');
      await fs.mkdir(installed(user), { recursive: true });
      await fs.writeFile(path.join(installed(user), 'owner.py'), 'preserve');
      const newPrimary = installed(path.join(tmpDir, 'new-home'));
      const moved = { ...def, directoryPlugin: { ...def.directoryPlugin!, targetDir: newPrimary } };
      await expect(strategy.undeployHermesProfiles(moved, installed(home), true)).resolves.toBe(true);
      await expect(fs.stat(installed(support))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(installed(home))).resolves.toMatchObject({});
      await expect(strategy.undeployHermesProfiles(moved, installed(home))).resolves.toBe(true);
      await expect(fs.stat(installed(home))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(path.join(installed(user), 'owner.py'), 'utf8')).resolves.toBe('preserve');
    });

    it.skipIf(process.platform === 'win32')('does not deploy or clean through an implicit symlink', async () => {
      const profile = await makeProfile('support');
      const outside = path.join(tmpDir, 'outside');
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(profile, 'plugins'), 'dir');
      await fs.symlink(profile, path.join(home, 'profiles', 'alias'), 'dir');
      const result = await strategy.deploy(def);
      expect(result).toMatchObject({ success: false });
      expect(result.error).toContain('support: plugins is not a regular directory');
      expect(calls.map(c => c.home)).toEqual([home, home]);
      await expect(fs.readdir(outside)).resolves.toEqual([]);
      await expect(strategy.undeploy(def)).resolves.toBe(false);
      await expect(fs.readdir(outside)).resolves.toEqual([]);
    });
  });
});
