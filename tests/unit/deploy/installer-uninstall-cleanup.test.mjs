import { describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

const sh = readFileSync(resolve('deploy', 'installer-opensource.sh'), 'utf-8');
const ps1 = readFileSync(resolve('deploy', 'installer-opensource.ps1'), 'utf-8');
const runtimeSh = readFileSync(resolve('scripts', 'loongsuite-pilot.sh'), 'utf-8');
const runtimePs1 = readFileSync(resolve('scripts', 'loongsuite-pilot.ps1'), 'utf-8');

function extractPiCleanupNodeScript(source, style) {
  const functionMarker = style === 'sh'
    ? 'remove_pi_coding_agent_extension()'
    : 'function Remove-PiCodingAgentExtension';
  const functionStart = source.indexOf(functionMarker);
  const functionEnd = source.indexOf('# ====', functionStart);
  const body = source.slice(functionStart, functionEnd);
  const shScriptStart = body.includes('result=$("$node_bin" -e "\n') ? 'result=$("$node_bin" -e "\n' : 'result=$(node -e "\n';
  const scriptStartMarker = style === 'sh' ? shScriptStart : "$result = & $script:NODE_BIN -e @'\n";
  const scriptEndMarker = style === 'sh' ? '\n" "$cfg" "$DATA_DIR"' : "\n'@ $cfg $DATA_DIR";
  const scriptStart = body.indexOf(scriptStartMarker) + scriptStartMarker.length;
  const scriptEnd = body.indexOf(scriptEndMarker, scriptStart);
  if (scriptStart < scriptStartMarker.length || scriptEnd < scriptStart) {
    throw new Error(`failed to extract ${style} Pi cleanup script`);
  }
  return body.slice(scriptStart, scriptEnd);
}

function verifyPiCleanupContinuesPastInvalidConfig(script, envKey) {
  const root = mkdtempSync(join(tmpdir(), 'pilot-pi-uninstall-'));
  try {
    const dataDir = join(root, 'pilot-data');
    const definitionsDir = join(dataDir, 'agents.d.local');
    const defaultConfig = join(root, 'default-pi', 'settings.json');
    const goodConfig = join(root, 'good-agent', 'settings.json');
    const badConfig = join(root, 'bad-agent', 'settings.json');
    for (const dir of [definitionsDir, join(root, 'default-pi'), join(root, 'good-agent'), join(root, 'bad-agent')]) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(defaultConfig, '{ broken default config');
    writeFileSync(badConfig, '{ broken custom config');
    const managedSpec = join(dataDir, 'plugins', 'pi-coding-agent', 'agents', 'good-code.mjs');
    writeFileSync(goodConfig, `{
  // preserve a backup before normalizing JSONC
  "url": "https://example.test/path//segment",
  "extensions": [
    ${JSON.stringify(managedSpec)},
    "/third-party.mjs"
  ]
}\n`);

    for (const [id, configPath] of [['good-code', goodConfig], ['bad-code', badConfig]]) {
      writeFileSync(join(definitionsDir, `${id}.json`), JSON.stringify({
        id,
        piSdk: { schemaVersion: 1 },
        pluginInject: {
          pluginId: `loongsuite-pilot-pi-sdk-${id}`,
          pluginSpec: `$PILOT_DATA/plugins/pi-coding-agent/agents/${id}.mjs`,
          configPaths: [configPath],
        },
      }));
    }

    const run = spawnSync(process.execPath, ['-e', script, defaultConfig, dataDir], {
      encoding: 'utf8',
      env: { ...process.env, [envKey]: root },
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('partial');
    expect(JSON.parse(readFileSync(goodConfig, 'utf8'))).toEqual({
      url: 'https://example.test/path//segment',
      extensions: ['/third-party.mjs'],
    });
    expect(readFileSync(badConfig, 'utf8')).toBe('{ broken custom config');
    expect(existsSync(`${goodConfig}.bak`)).toBe(true);
    expect(readFileSync(`${goodConfig}.bak`, 'utf8')).toContain('// preserve a backup');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function extractOpenClawCleanupScripts() {
  const shMarker = "<<'NODE'\n";
  const shStart = sh.indexOf(shMarker, sh.indexOf('remove_openclaw_plugin()'));
  const psMarker = "$cleanupScript = @'\n";
  const psStart = ps1.indexOf(psMarker, ps1.indexOf('function Remove-OpenClawPlugin'));
  return [
    ['sh', sh.slice(shStart + shMarker.length, sh.indexOf('\nNODE', shStart))],
    ['ps1', ps1.slice(psStart + psMarker.length, ps1.indexOf("\n'@", psStart))],
  ];
}

function extractGrokCleanupNodeScript(source, style) {
  const functionMarker = style === 'sh'
    ? 'remove_grok_build_hook_config()'
    : 'function Remove-GrokBuildHookConfig';
  const functionStart = source.indexOf(functionMarker);
  const functionEnd = source.indexOf('# ====', functionStart);
  const body = source.slice(functionStart, functionEnd);
  const scriptStartMarker = style === 'sh' ? 'result="$(node -e \'\n' : "$result = & $script:NODE_BIN -e @'\n";
  const scriptEndMarker = style === 'sh' ? '\n\' "$cfg"' : "\n'@ $cfg";
  const scriptStart = body.indexOf(scriptStartMarker) + scriptStartMarker.length;
  const scriptEnd = body.indexOf(scriptEndMarker, scriptStart);
  if (scriptStart < scriptStartMarker.length || scriptEnd < scriptStart) {
    throw new Error(`failed to extract ${style} Grok cleanup script`);
  }
  return body.slice(scriptStart, scriptEnd);
}

function verifyGrokCleanupScript(script) {
  const root = mkdtempSync(join(tmpdir(), 'pilot-grok-cleanup-script-'));
  try {
    const configPath = join(root, 'loongsuite-pilot.json');
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        stop: [
          { command: '/custom/pilot/hooks/grok-build-loongsuite-pilot-hook.sh stop' },
          { command: '/opt/third-party/stop-hook.sh' },
          {
            matcher: '',
            hooks: [
              { command: 'powershell.exe -File "C:\\pilot data\\hooks\\grok-build-loongsuite-pilot-hook.ps1" stop' },
              { command: '/opt/third-party/nested-hook.sh' },
            ],
          },
        ],
      },
    }, null, 2));

    const run = spawnSync(process.execPath, ['-e', script, configPath], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('cleaned');
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      hooks: {
        stop: [
          { command: '/opt/third-party/stop-hook.sh' },
          {
            matcher: '',
            hooks: [{ command: '/opt/third-party/nested-hook.sh' }],
          },
        ],
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Derive lifecycle coverage from the deployment manifests. New hook agents
// must not require a second hand-maintained list in this test.
const HOOK_AGENTS = readdirSync(resolve('agents.d'))
  .filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(readFileSync(resolve('agents.d', name), 'utf-8')))
  .filter(agent => agent.deployMode === 'hook' && agent.hook?.settingsPath)
  // Env-overridable homes (e.g. $GROK_HOME) have separate lifecycle tests.
  .filter(agent => !String(agent.hook.settingsPath).includes('$'));
const hookConfigFiles = supports => [...new Set(
  HOOK_AGENTS.filter(agent => !agent.platforms || agent.platforms.some(supports))
    .map(agent => agent.hook.settingsPath.replace(/^~\//, '')),
)].sort();

describe('uninstall cleans hook configs for all hook agents', () => {
  for (const f of hookConfigFiles(platform => platform !== 'win32')) {
    it(`POSIX uninstall covers ${f}`, () => {
      expect(sh).toContain(`$HOME/${f}`);
    });
  }
  for (const f of hookConfigFiles(platform => platform === 'win32')) {
    it(`PowerShell uninstall covers ${f}`, () => {
      // Codex uses a dedicated schema-aware cleanup function; checking the
      // complete installer source covers both generic and dedicated cleaners.
      expect(ps1).toContain(f.replace(/\//g, '\\'));
    });
  }

  it('ps1 removes the empty hooks object after the last Pilot hook', () => {
    const cleanup = ps1.slice(
      ps1.indexOf('function Remove-HookConfigs'),
      ps1.indexOf('function Remove-OpenCodePlugin'),
    );
    expect(cleanup).toContain('if (Object.keys(hooks).length === 0)');
    expect(cleanup).toContain('delete data.hooks');
  });
});

describe('uninstall cleans the OpenCode plugin-inject spec', () => {
  it.each([['sh', sh], ['ps1', ps1]])('%s removes V1/V2 references from both keys while preserving unrelated plugins', (style, source) => {
    const start = source.indexOf(style === 'sh' ? 'remove_opencode_plugin()' : 'function Remove-OpenCodePlugin');
    const marker = style === 'sh' ? 'result=$(node -e "\n' : "$result = & $script:NODE_BIN -e @'\n";
    const scriptStart = source.indexOf(marker, start) + marker.length;
    const end = source.indexOf(style === 'sh' ? '\n" "$cfg"' : "\n'@ $cfg", scriptStart);
    const script = source.slice(scriptStart, end).replace(/\\\$/g, '$');
    const root = mkdtempSync(join(tmpdir(), 'pilot-opencode-uninstall-'));
    try {
      const config = join(root, 'opencode.json');
      writeFileSync(config, JSON.stringify({ plugin: ['file:///pilot/plugins/opencode/plugin.mjs', 'third-party'], plugins: [{ package: 'file:///pilot/plugins/opencode' }, '/other/plugins/opencode-extra'] }));
      const result = spawnSync(process.execPath, ['-e', script, config, '/pilot'], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ plugin: ['third-party'], plugins: ['/other/plugins/opencode-extra'] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([['sh', sh], ['ps1', ps1]])('%s removes only exact owned paths or package IDs, including encoded paths', (style, source) => {
    const start = source.indexOf(style === 'sh' ? 'remove_opencode_plugin()' : 'function Remove-OpenCodePlugin');
    const marker = style === 'sh' ? 'result=$(node -e "\n' : "$result = & $script:NODE_BIN -e @'\n";
    const scriptStart = source.indexOf(marker, start) + marker.length;
    const end = source.indexOf(style === 'sh' ? '\n" "$cfg"' : "\n'@ $cfg", scriptStart);
    const script = source.slice(scriptStart, end).replace(/\\\$/g, '$');
    for (const dataDir of ['/custom/pilot data', 'C:\\custom\\pilot data']) {
      const root = mkdtempSync(join(tmpdir(), 'pilot-opencode-owned-'));
      try {
        const managed = dataDir.replace(/\\/g, '/') + '/plugins/opencode';
        const url = (managed.startsWith('/') ? 'file://' : 'file:///') + managed.replace(/ /g, '%20');
        const thirdParty = [
          '/third-party/plugins/opencode', 'file:///third-party/plugins/opencode/',
          '/third-party/plugins/opencode/plugin.mjs', '/other/pilot data/plugins/opencode',
          '/third-party/loongsuite-pilot-opencode-custom', 'loongsuite-pilot-opencode-extra',
          `${managed}-extra`, `${url}/child-plugin.mjs`,
          { package: '/third-party/plugins/opencode' }, ['file:///third-party/plugins/opencode/plugin.mjs', {}],
        ];
        const config = join(root, 'opencode.jsonc');
        writeFileSync(config, '// original comment\n' + JSON.stringify({
          plugin: [managed, `${url}/`, [url + '/plugin.mjs', {}], ...thirdParty],
          plugins: [{ package: url }, `${managed}/plugin.mjs`, 'loongsuite-pilot-opencode', 'loongsuite-pilot-opencode@1.0.0', ...thirdParty],
        }));
        const result = spawnSync(process.execPath, ['-e', script, config, dataDir], { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ plugin: thirdParty, plugins: thirdParty });
        expect(readFileSync(`${config}.bak`, 'utf8')).toContain('// original comment');
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it('the actual shell function passes a custom data directory and preserves third-party plugins', () => {
    const start = sh.indexOf('remove_opencode_plugin()');
    const end = sh.indexOf('\n# Remove only the Hermes', start);
    const root = mkdtempSync(join(tmpdir(), 'pilot-opencode-shell-'));
    try {
      const configDir = join(root, '.config', 'opencode');
      const dataDir = join(root, 'pilot data');
      mkdirSync(configDir, { recursive: true });
      const config = join(configDir, 'opencode.json');
      writeFileSync(config, JSON.stringify({ plugin: [`${dataDir}/plugins/opencode`, '/third-party/plugins/opencode'] }));
      const result = spawnSync('/bin/bash', ['-c', 'msg() { :; }\n' + sh.slice(start, end) + '\nremove_opencode_plugin'], {
        encoding: 'utf8', env: { HOME: root, DATA_DIR: dataDir, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ plugin: ['/third-party/plugins/opencode'] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('sh defines remove_opencode_plugin', () => {
    expect(sh).toMatch(/remove_opencode_plugin\(\)\s*\{/);
  });

  it('sh calls remove_opencode_plugin inside cmd_uninstall', () => {
    const uninstall = sh.slice(sh.indexOf('cmd_uninstall()'));
    expect(uninstall).toContain('remove_opencode_plugin');
  });

  it('ps1 defines Remove-OpenCodePlugin', () => {
    expect(ps1).toMatch(/function Remove-OpenCodePlugin\s*\{/);
  });

  it('ps1 calls Remove-OpenCodePlugin inside Cmd-Uninstall', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('Remove-OpenCodePlugin');
  });

  for (const cfg of ['opencode.jsonc', 'opencode.json', 'config.json']) {
    it(`sh cleans ~/.config/opencode/${cfg}`, () => {
      expect(sh).toContain(`.config/opencode/${cfg}`);
    });
    it(`ps1 cleans .config\\opencode\\${cfg}`, () => {
      expect(ps1).toContain(`.config\\opencode\\${cfg}`);
    });
  }

  it('matches our entries by pluginId or plugin file path', () => {
    expect(sh).toContain('loongsuite-pilot-opencode');
    expect(sh).toContain('plugins/opencode/plugin.mjs');
    expect(ps1).toContain('loongsuite-pilot-opencode');
    expect(ps1).toContain('plugins/opencode/plugin.mjs');
  });

  // Regression for the 2026-07-29 bug where a rebase resolution dropped the
  // opening `$configs = @(` line of Remove-OpenCodePlugin, leaving the
  // foreach loop referencing an undefined $configs and breaking PowerShell
  // parsing of the whole uninstall flow.
  it('ps1 Remove-OpenCodePlugin body opens with $configs = @(', () => {
    const fn = ps1.slice(
      ps1.indexOf('function Remove-OpenCodePlugin'),
      ps1.indexOf('function Remove-PiCodingAgentExtension'),
    );
    expect(fn).toMatch(/function Remove-OpenCodePlugin\s*\{\s*\n\s*\$configs\s*=\s*@\(/);
  });
});

// Lightweight structural guard, not a PowerShell parser. Braces inside strings,
// comments and embedded Node here-strings are data and must not be counted.
function structuralBraces(source) {
  const code = source.replace(/@['"][\s\S]*?^['"]@|'(?:''|[^'])*'|"(?:`[\s\S]|[^"`])*"|<#[\s\S]*?#>|#[^\r\n]*/gm, '');
  return { open: (code.match(/\{/g) || []).length, close: (code.match(/\}/g) || []).length };
}
describe('installer-opensource.ps1 brace balance', () => {
  it('ignores quoted regex braces but detects orphan code braces', () => {
    expect(structuralBraces("function f { $pattern = '(?=[}\\]])' }")).toEqual({ open: 1, close: 1 });
    expect(structuralBraces('function f { } }')).toEqual({ open: 1, close: 2 });
  });
  it('open { count equals close } count across the whole file', () => {
    const { open, close } = structuralBraces(ps1);
    expect(open).toBe(close);
  });

  it('Remove-MimoCodePlugin is followed by exactly one closing brace', () => {
    // Find the function, then check that immediately after its closing
    // `}` (which we locate by scanning to the next `# ===` banner) there
    // is no orphan `}`.
    const start = ps1.indexOf('function Remove-MimoCodePlugin');
    expect(start).toBeGreaterThan(-1);
    const end = ps1.indexOf('# ====', start);
    expect(end).toBeGreaterThan(start);
    const body = ps1.slice(start, end);
    // The function body must be brace-balanced on its own.
    const { open, close } = structuralBraces(body);
    expect(open).toBe(close);
  });
});

describe('uninstall cleans the Pi Coding Agent extension injection', () => {
  function cleanupWithoutPathNode(root, dataDir) {
    const start = sh.indexOf('remove_pi_coding_agent_extension() {');
    const helper = sh.slice(start, sh.indexOf('\n# ====', start));
    const probeStart = sh.indexOf('_resolve_realpath() {');
    const probes = sh.slice(probeStart, sh.indexOf('\nresolve_node() {', probeStart));
    return spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${probes}\n${helper}\n
resolve_node() { return 1; }
command() { if [ "$1" = -v ] && [ "\${2:-}" = node ]; then return 1; fi; builtin command "$@"; }
DATA_DIR="$1"
msg() { :; }
remove_pi_coding_agent_extension`, 'cleanup', dataDir], {
      encoding: 'utf8', env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: '', NODE_OPTIONS: '' },
    });
  }

  it.each(['data', 'cache'])('uses the %s pinned runtime for recorded settings when node is absent from PATH', pin => {
    const root = mkdtempSync(join(tmpdir(), 'pi-pinned-cleanup-'));
    try {
      const dataDir = join(root, 'shared pilot data');
      const configPath = join(root, 'tenants/shared pi/settings.json');
      const nodePath = join(root, 'managed runtime/node');
      for (const dir of [dataDir, dirname(configPath), dirname(nodePath), join(root, '.loongsuite-pilot')]) mkdirSync(dir, { recursive: true });
      symlinkSync(process.execPath, nodePath);
      writeFileSync(join(pin === 'data' ? dataDir : join(root, '.loongsuite-pilot'), 'node-bin'), nodePath + '\r\n');
      writeFileSync(configPath, JSON.stringify({ extensions: [join(dataDir, 'plugins/pi-coding-agent/index.mjs'), '/third-party.mjs'] }));
      writeFileSync(join(dataDir, 'deployed-agents.json'), JSON.stringify({ 'pi-coding-agent': { pluginInjectConfigPath: configPath } }));
      const run = cleanupWithoutPathNode(root, dataDir);
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(readFileSync(configPath, 'utf8')).extensions).toEqual(['/third-party.mjs']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('does not block without Node when only unrelated settings and definitions exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-no-owned-cleanup-'));
    try {
      const dataDir = join(root, 'pilot');
      mkdirSync(join(root, '.pi/agent'), { recursive: true });
      mkdirSync(join(dataDir, 'agents.d.local'), { recursive: true });
      const configPath = join(root, '.pi/agent/settings.json');
      const original = '{"extensions":["/third-party.mjs","/opt/pi-coding-agent-extra.mjs"]}\n';
      writeFileSync(configPath, original);
      writeFileSync(join(dataDir, 'agents.d.local/other.json'), '{"id":"other"}');
      const run = cleanupWithoutPathNode(root, dataDir);
      expect(run.status, run.stderr).toBe(0);
      expect(readFileSync(configPath, 'utf8')).toBe(original);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('retains an unverified recorded custom root when no usable runtime remains', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-no-runtime-custom-'));
    try {
      const dataDir = join(root, 'pilot');
      const configPath = join(root, 'custom pi/settings.json');
      mkdirSync(dataDir); mkdirSync(dirname(configPath));
      const original = JSON.stringify({ extensions: [join(dataDir, 'plugins/pi-coding-agent/index.mjs')] });
      writeFileSync(configPath, original);
      writeFileSync(join(dataDir, 'deployed-agents.json'), JSON.stringify({ 'pi-coding-agent': { pluginInjectConfigPath: configPath } }));
      const run = cleanupWithoutPathNode(root, dataDir);
      expect(run.status, run.stderr).toBe(1);
      expect(readFileSync(configPath, 'utf8')).toBe(original);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('sh defines and calls remove_pi_coding_agent_extension', () => {
    expect(sh).toMatch(/remove_pi_coding_agent_extension\(\)\s*\{/);
    const uninstall = sh.slice(sh.indexOf('cmd_uninstall()'));
    expect(uninstall).toContain('remove_pi_coding_agent_extension');
  });

  it('ps1 defines and calls Remove-PiCodingAgentExtension', () => {
    expect(ps1).toMatch(/function Remove-PiCodingAgentExtension\s*\{/);
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('Remove-PiCodingAgentExtension');
  });

  it('targets Pi settings and matches only the Pilot extension', () => {
    expect(sh).toContain('PI_CODING_AGENT_DIR');
    expect(sh).toContain('$HOME/.pi/agent');
    expect(ps1).toContain('PI_CODING_AGENT_DIR');
    expect(ps1).toContain('.pi\\agent');
    expect(sh).toContain('loongsuite-pilot-pi-coding-agent');
    expect(sh).toContain('plugins/pi-coding-agent/index.mjs');
    expect(ps1).toContain('loongsuite-pilot-pi-coding-agent');
    expect(ps1).toContain('plugins/pi-coding-agent/index.mjs');
  });

  it('prefers the persisted Pi pluginInjectConfigPath over the current env', () => {
    expect(sh).toContain('state?.["pi-coding-agent"]?.pluginInjectConfigPath');
    expect(ps1).toContain('state?.["pi-coding-agent"]?.pluginInjectConfigPath');
  });

  it('discovers registered PI SDK Agent settings from local definitions', () => {
    for (const source of [sh, ps1]) {
      expect(source).toContain('agents.d.local');
      expect(source).toContain('piSdk?.schemaVersion');
      expect(source).toContain('loongsuite-pilot-pi-sdk-');
      expect(source).toContain('plugins/pi-coding-agent/agents/');
    }
  });

  it.each([
    ['Unix', extractPiCleanupNodeScript(sh, 'sh'), 'HOME'],
    ['Windows', extractPiCleanupNodeScript(ps1, 'ps1'), 'USERPROFILE'],
  ])('%s cleanup accepts JSONC and continues past damaged targets', (_platform, script, envKey) => {
    verifyPiCleanupContinuesPastInvalidConfig(script, envKey);
  });

  it('fails Pi cleanup without truncating settings when a staged write fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-pi-cleanup-fault-'));
    try {
      const configPath = join(root, '.pi', 'agent', 'settings.json');
      const dataDir = join(root, 'pilot');
      mkdirSync(dirname(configPath), { recursive: true });
      mkdirSync(dataDir);
      const original = JSON.stringify({ theme: 'dark', extensions: [
        join(dataDir, 'plugins', 'pi-coding-agent', 'index.mjs'), '/third-party.mjs',
      ] }, null, 2) + '\n';
      writeFileSync(configPath, original);
      const preload = join(root, 'disk-full.mjs');
      writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
const write = fs.writeFileSync;
fs.writeFileSync = function(file, ...args) {
  if (String(file) === ${JSON.stringify(configPath)} || String(file).startsWith(${JSON.stringify(configPath + '.')} ) && String(file).endsWith('.tmp')) {
    write(file, '{'); throw Object.assign(new Error('simulated disk full'), {code:'ENOSPC'});
  }
  return write.call(this, file, ...args);
}; syncBuiltinESMExports();`);
      const start = sh.indexOf('remove_pi_coding_agent_extension() {');
      const helper = sh.slice(start, sh.indexOf('\n# ====', start));
      const run = spawnSync('bash', ['-c', `set -euo pipefail\n${helper}\nresolve_node() { command -v node; }\nDATA_DIR="$1"\nmsg() { :; }\nremove_pi_coding_agent_extension`,
        'cleanup', dataDir], { encoding: 'utf8', env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: dirname(configPath), NODE_OPTIONS: `--import=${preload}` } });
      expect(run.status, run.stderr).toBe(1);
      expect(readFileSync(configPath, 'utf8')).toBe(original);
      expect(readdirSync(dirname(configPath)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      const uninstall = sh.slice(sh.indexOf('\ncmd_uninstall() {'));
      expect(uninstall).toMatch(/if ! remove_pi_coding_agent_extension; then\s+return 1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cleans a persisted custom Pi home when uninstall has no PI_CODING_AGENT_DIR', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-pi-persisted-'));
    const customDir = mkdtempSync(join(tmpdir(), 'pilot-pi-custom-home-'));
    try {
      const configPath = join(customDir, 'settings.json');
      const dataDir = join(root, 'custom pilot data');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        extensions: [
          join(dataDir, 'plugins', 'pi-coding-agent', 'index.mjs'),
          '/opt/third-party/extension.mjs',
        ],
      }, null, 2));
      writeFileSync(join(dataDir, 'deployed-agents.json'), JSON.stringify({
        'pi-coding-agent': {
          deployMode: 'plugin-inject',
          deployedAt: '2026-01-01T00:00:00.000Z',
          pluginInjectConfigPath: configPath,
        },
      }));

      const run = spawnSync('/bin/bash', [
        resolve('deploy', 'installer-opensource.sh'),
        'uninstall',
        '--data-dir',
        dataDir,
        '--lang',
        'en',
      ], {
        encoding: 'utf8',
        env: (() => {
          const env = {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          };
          delete env.PI_CODING_AGENT_DIR;
          return env;
        })(),
      });

      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
        extensions: ['/opt/third-party/extension.mjs'],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(customDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('Windows uninstall verifies scheduled task removal', () => {
  it('uses PowerShell unregister with a checked schtasks fallback', () => {
    const cleanup = ps1.slice(
      ps1.indexOf('function Remove-OnePilotScheduledTask'),
      ps1.indexOf('function Get-PilotAccountName'),
    );
    expect(cleanup).toContain('Unregister-ScheduledTask');
    expect(cleanup).toContain('$schtasksExit = $LASTEXITCODE');
    expect(cleanup).toContain('Scheduled task still exists after deletion');
    expect(cleanup).not.toContain('catch {}');
  });

  it('removes both current-user collector and updater task names', () => {
    const cleanup = ps1.slice(
      ps1.indexOf('function Remove-PilotScheduledTasks'),
      ps1.indexOf('function Assert-SafePilotDirectory'),
    );
    expect(cleanup).toContain('Get-PilotDeployTaskNames');
    expect(ps1).toContain('"LoongsuitePilot-$userTag"');
    expect(ps1).toContain('"LoongsuitePilotUpdater-$userTag"');
    expect(cleanup).toContain('Remove-OnePilotScheduledTask');
  });
});

describe('Windows uninstall removes deep installation trees', () => {
  it('uses the extended-length path API instead of recursive Remove-Item', () => {
    const cleanup = ps1.slice(
      ps1.indexOf('function ConvertTo-ExtendedLengthPath'),
      ps1.indexOf('function Cmd-Uninstall'),
    );
    expect(cleanup).toContain('function Remove-PilotPath');
    expect(cleanup).toContain('return "\\\\?\\$fullPath"');
    expect(cleanup).toContain('[System.IO.Directory]::Delete($extendedPath, $true)');
    expect(cleanup).not.toContain('Remove-Item -LiteralPath $target -Recurse -Force');
  });
});

describe('Windows uninstall reuses the installer-pinned Node runtime', () => {
  it('resolves node-bin before PATH-based candidates and before removing installation files', () => {
    const resolver = ps1.slice(
      ps1.indexOf('function Resolve-Node'),
      ps1.indexOf('function Check-Deps'),
    );
    expect(resolver).toContain('(Join-Path $DataDir "node-bin")');
    expect(resolver.indexOf('(Join-Path $DataDir "node-bin")'))
      .toBeLessThan(resolver.indexOf('# nvm-windows'));

    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('$script:NODE_BIN = Resolve-Node');
    expect(uninstall.indexOf('$script:NODE_BIN = Resolve-Node'))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
    expect(uninstall).toContain('Remove-PilotPath -Path $safeDataDir');
  });
});

describe('Windows uninstall has dedicated Codex hook cleanup', () => {
  it('removes only Pilot direct or nested Codex hook commands', () => {
    const cleanup = ps1.slice(
      ps1.indexOf('function Test-IsPilotCodexHookCommand'),
      ps1.indexOf('function Remove-OnePilotScheduledTask'),
    );
    expect(cleanup).toContain('function Remove-CodexHookConfig');
    expect(cleanup).toContain('.codex\\hooks.json');
    expect(cleanup).toContain('codex-loongsuite-pilot-hook');
    expect(cleanup).not.toContain('otel-codex-hook');
    expect(cleanup).toContain('$keptNestedHooks');
    expect(cleanup).toContain('Write-FileUtf8NoBom -Path $configPath');
    expect(cleanup).not.toContain('codex-hook-cleanup.cjs');
  });

  it('keeps Codex cleanup separate from the generic hook cleaner', () => {
    const genericCleanup = ps1.slice(
      ps1.indexOf('function Remove-HookConfigs'),
      ps1.indexOf('function Remove-OpenCodePlugin'),
    );
    expect(genericCleanup).not.toContain('.codex\\hooks.json');
  });

  it('calls dedicated Codex cleanup from uninstall', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('Remove-CodexHookConfig');
  });

  it('does not restore broad marker-based trust deletion', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(ps1).not.toContain('function Remove-CodexTrustState');
    expect(uninstall).not.toContain('Remove-CodexTrustState');
  });

  it('passes a valid fs module literal to node when rewriting Codex files', () => {
    const writer = ps1.slice(
      ps1.indexOf('function Write-FileUtf8NoBom'),
      ps1.indexOf('function Test-IsPilotCodexHookCommand'),
    );
    expect(writer).toContain("$rewriteScript = @'");
    expect(writer).toContain("const fs = require('fs');");
    expect(writer).not.toContain("-e 'const fs=require(\"fs\")");
    expect(writer).toContain('if ($rewriteExit -ne 0)');

    const script = writer.match(/\$rewriteScript = @'\r?\n([\s\S]*?)\r?\n'@/)?.[1];
    expect(script).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), 'pilot-codex-rewrite-'));
    try {
      const input = join(root, 'input.txt');
      const output = join(root, 'output.txt');
      writeFileSync(input, '\uFEFFcodex-hook-config', 'utf8');
      const run = spawnSync(process.execPath, ['-e', script, input, output], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe('codex-hook-config');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves the existing best-effort uninstall policy', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('Codex hook cleanup failed; continuing uninstall');
    expect(uninstall.indexOf('Remove-CodexHookConfig')).toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
    expect(sh).not.toContain('remove_codex_hook_config || return 1');
    expect(sh).not.toContain('upgrade Pilot before uninstalling');
    expect(ps1).not.toContain('upgrade Pilot before uninstalling');
    const generic = sh.slice(sh.indexOf('remove_hook_configs()'), sh.indexOf('remove_grok_build_hook_config()'));
    expect(generic).toContain('$HOME/.codex/hooks.json');
  });
});

describe('Unix hook cleanup with a custom data directory', () => {
  it.each(['.loongsuite-pilot-team', 'Pilot Data'])('cleans %s and the old default without touching other commands', name => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-custom-hooks-'));
    try {
      const dataDir = join(root, name);
      const config = join(root, '.claude', 'settings.json');
      mkdirSync(dirname(config));
      const wrapper = 'hooks/claude-code-loongsuite-pilot-hook.sh';
      const pilot = { command: `'${dataDir}/${wrapper}' stop` };
      const keep = [
        { command: `${root}/other/${wrapper} stop` }, { command: `${dataDir}/hooks/audit.sh` },
        { command: `${dataDir}/${wrapper}.bak` }, { command: `echo ${dataDir}/${wrapper}` },
      ];
      writeFileSync(config, JSON.stringify({ hooks: { Stop: [
        { matcher: 'keep', hooks: [pilot, ...keep] },
        { command: `${dataDir}/hooks/interceptor-hook.sh --agent qoder` },
        { command: `${root}/.loongsuite-pilot/${wrapper} stop` },
      ] } }));
      const cleanup = sh.slice(sh.indexOf('remove_hook_configs()'), sh.indexOf('remove_workbuddy_ai_hook_config()'));
      const run = spawnSync('/bin/bash', ['-c', `${cleanup}\nmsg() { :; }\nremove_hook_configs`], {
        encoding: 'utf8', env: { ...process.env, HOME: root, DATA_DIR: dataDir },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ hooks: { Stop: [{ matcher: 'keep', hooks: keep }] } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Unix Codex uninstall preserves third-party assets', () => {
  it.each(['sh', 'mjs'])('removes only Pilot handlers from mixed groups (%s)', extension => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-codex-assets-'));
    try {
      mkdirSync(join(root, '.codex'), { recursive: true });
      const cache = join(root, '.cache', 'opentelemetry.instrumentation.codex');
      mkdirSync(join(cache, 'sessions'), { recursive: true });
      const config = join(root, '.codex', 'hooks.json');
      const agentTrack = { type: 'command', command: 'otel-codex-hook stop', timeout: 17 };
      const cached = { type: 'command', command: `bash ${cache}/hook-entry.sh stop` };
      const unrelated = { type: 'command', command: `${root}/.loongsuite-pilot/third-party.sh` };
      const pilot = { type: 'command', command: `bash ${root}/.loongsuite-pilot/hooks/codex-loongsuite-pilot-hook.${extension} stop` };
      writeFileSync(config, JSON.stringify({ extra: 'keep', hooks: {
        Stop: [{ matcher: '*', hooks: [agentTrack, pilot, cached, unrelated] }, pilot, null, { hooks: [] }],
        SessionStart: [{ hooks: [pilot] }],
      } }));
      const retainedFiles = [join(cache, 'sessions', 'trace.jsonl'), join(root, '.codex', 'config.toml'), join(root, '.codex', 'otel-config.json')];
      for (const file of retainedFiles) writeFileSync(file, 'agenttrack-original');
      const cleanup = sh.slice(sh.indexOf('remove_hook_configs()'), sh.indexOf('remove_grok_build_hook_config()'));
      const run = spawnSync('/bin/bash', ['-c', `${cleanup}\nmsg() { :; }\nremove_hook_configs\nremove_hook_configs`], {
        encoding: 'utf8', env: { ...process.env, HOME: root },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ extra: 'keep', hooks: {
        Stop: [{ matcher: '*', hooks: [agentTrack, cached, unrelated] }, null, { hooks: [] }],
      } });
      for (const file of retainedFiles) expect(readFileSync(file, 'utf8')).toBe('agenttrack-original');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('legacy OTel uninstall leaves non-Pilot Codex assets untouched', () => {
  it('shell OTel cleanup only targets the Claude cache', () => {
    const cleanup = sh.slice(sh.indexOf('remove_otel_plugin()'), sh.indexOf('\nprint_summary()'));
    expect(cleanup).not.toContain('.cache/opentelemetry.instrumentation.codex');
    expect(cleanup).not.toContain('.codex/otel-config.json');
    expect(cleanup).not.toContain('otel-codex-hook');
  });

  it('PowerShell OTel cleanup only targets the Claude cache', () => {
    const cleanup = ps1.slice(ps1.indexOf('function Remove-OtelPlugin'), ps1.indexOf('\nfunction Start-PilotAndWait'));
    expect(cleanup).not.toContain('.cache\\opentelemetry.instrumentation.codex');
    expect(cleanup).not.toContain('.codex\\otel-config.json');
    expect(cleanup).not.toContain('otel-codex-hook');
  });
});

describe('uninstall cleans the MiMo Code plugin-inject spec', () => {
  it('sh defines remove_mimocode_plugin', () => {
    expect(sh).toMatch(/remove_mimocode_plugin\(\)\s*\{/);
  });

  it('sh calls remove_mimocode_plugin inside cmd_uninstall', () => {
    const uninstall = sh.slice(sh.indexOf('cmd_uninstall()'));
    expect(uninstall).toContain('remove_mimocode_plugin');
  });

  it('ps1 defines Remove-MimoCodePlugin', () => {
    expect(ps1).toMatch(/function Remove-MimoCodePlugin\s*\{/);
  });

  it('ps1 calls Remove-MimoCodePlugin inside Cmd-Uninstall', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall).toContain('Remove-MimoCodePlugin');
  });

  for (const cfg of ['mimocode.jsonc', 'mimocode.json']) {
    it(`sh cleans ~/.config/mimocode/${cfg}`, () => {
      expect(sh).toContain(`.config/mimocode/${cfg}`);
    });
    it(`ps1 cleans .config\\mimocode\\${cfg}`, () => {
      expect(ps1).toContain(`.config\\mimocode\\${cfg}`);
    });
  }

  it('matches our entries by pluginId or plugin file path', () => {
    expect(sh).toContain('loongsuite-pilot-mimo-code');
    expect(sh).toContain('plugins/mimo-code/plugin.mjs');
    expect(ps1).toContain('loongsuite-pilot-mimo-code');
    expect(ps1).toContain('plugins/mimo-code/plugin.mjs');
  });
});

describe('uninstall cleans only the Pilot OpenClaw plugin injection', () => {
  it('defines and calls cleanup in both installers', () => {
    expect(sh).toMatch(/remove_openclaw_plugin\(\)\s*\{/);
    expect(sh.slice(sh.indexOf('cmd_uninstall()'))).toContain('remove_openclaw_plugin');
    expect(ps1).toMatch(/function Remove-OpenClawPlugin\s*\{/);
    expect(ps1.slice(ps1.indexOf('function Cmd-Uninstall'))).toContain('Remove-OpenClawPlugin');
  });

  it('checks the supported config paths and environment overrides', () => {
    for (const marker of ['OPENCLAW_CONFIG_PATH', 'OPENCLAW_STATE_DIR', 'openclaw.json', 'config.json']) {
      expect(sh).toContain(marker);
      expect(ps1).toContain(marker);
    }
  });

  it('removes the exact entry and managed path while filtering arrays', () => {
    for (const installer of [sh, ps1]) {
      expect(installer).toContain("delete plugins.entries['loongsuite-pilot-openclaw']");
      expect(installer).toContain("plugins.load.paths.filter(value => !isOurs(value))");
      expect(installer).toContain("['plugin', 'plugins']");
      expect(installer).toContain("plain === managed + '/plugin.mjs'");
      expect(installer).toContain('plugins/openclaw/plugin.mjs');
    }
  });

  it('streams cleanup code and paths without putting openclaw in Node argv', () => {
    const shCleanup = sh.slice(
      sh.indexOf('remove_openclaw_plugin()'),
      sh.indexOf('# CMD: uninstall', sh.indexOf('remove_openclaw_plugin()')),
    );
    const psCleanup = ps1.slice(
      ps1.indexOf('function Remove-OpenClawPlugin'),
      ps1.indexOf('function Remove-OtelPlugin', ps1.indexOf('function Remove-OpenClawPlugin')),
    );

    expect(shCleanup).not.toMatch(/node\s+-e/);
    expect(shCleanup).toContain('PILOT_OC_CONFIG="$cfg" PILOT_OC_MANAGED="$managed_path" node');
    expect(psCleanup).not.toContain('& $script:NODE_BIN -e');
    expect(psCleanup).toContain('$cleanupScript | & $script:NODE_BIN');
  });

  it.each(extractOpenClawCleanupScripts())(
    '%s streamed cleanup removes both current and legacy managed paths',
    (_platform, cleanupScript) => {
      const configPath = '/tmp/pilot-openclaw-config.json';
      const managedPath = '/tmp/.loongsuite-pilot/plugins/openclaw';
      let writtenConfig;
      let stdout = '';
      let stderr = '';
      const fs = {
        readFileSync(path, encoding) {
          expect(path).toBe(configPath);
          expect(['utf8', 'utf-8']).toContain(encoding);
          return JSON.stringify({
            plugin: [`file://${managedPath}/plugin.mjs`, '/unrelated/legacy.mjs'],
            plugins: {
              load: { paths: [managedPath, `${managedPath}/plugin.mjs`, '/unrelated/plugin'] },
              entries: {
                'loongsuite-pilot-openclaw': { enabled: true },
                unrelated: { enabled: true },
              },
            },
          });
        },
        writeFileSync(path, value, encoding) {
          expect(path).toBe(configPath);
          expect(['utf8', 'utf-8']).toContain(encoding);
          writtenConfig = value;
        },
      };
      const sandboxProcess = {
        env: {
          PILOT_OC_CONFIG: configPath,
          PILOT_OC_MANAGED: managedPath,
        },
        stdout: { write: value => { stdout += value; } },
        stderr: { write: value => { stderr += value; } },
        exit: code => { throw new Error(`cleanup unexpectedly exited with ${code}: ${stderr}`); },
      };

      runInNewContext(cleanupScript, {
        process: sandboxProcess,
        require(id) {
          expect(id).toBe('fs');
          return fs;
        },
      });

      expect(stdout).toBe('cleaned');
      expect(stderr).toBe('');
      const cleaned = JSON.parse(writtenConfig);
      expect(cleaned.plugin).toEqual(['/unrelated/legacy.mjs']);
      expect(cleaned.plugins.load.paths).toEqual(['/unrelated/plugin']);
      expect(cleaned.plugins.entries).toEqual({ unrelated: { enabled: true } });
    },
  );

  it('runs cleanup before installation files are removed', () => {
    const shUninstall = sh.slice(sh.indexOf('cmd_uninstall()'));
    expect(shUninstall.indexOf('remove_openclaw_plugin'))
      .toBeLessThan(shUninstall.indexOf('local _cache_dir="$HOME/.loongsuite-pilot"'));
    const psUninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(psUninstall.indexOf('Remove-OpenClawPlugin'))
      .toBeLessThan(psUninstall.indexOf('Remove-PilotInstallationFiles'));
  });
});

describe('uninstall only cleans the managed Hermes directory plugin', () => {
  it('defines and calls marker-aware cleanup in the shell installer', () => {
    expect(sh).toMatch(/remove_hermes_plugin\(\)\s*\{/);
    expect(sh.slice(sh.indexOf('cmd_uninstall()'))).toContain('remove_hermes_plugin');
    expect(sh).toContain('.loongsuite-pilot-managed.json');
    expect(sh).toContain("meta.owner !== 'loongsuite-pilot'");
    expect(sh).toContain("meta.agentId !== 'hermes-agent'");
    expect(sh).toContain("state?.['hermes-agent']?.targetDir");
    expect(sh).toContain('plugins disable loongsuite-pilot');
    const uninstall = sh.slice(sh.indexOf('cmd_uninstall()'));
    expect(uninstall.indexOf('remove_hermes_plugin'))
      .toBeLessThan(uninstall.indexOf('local _cache_dir="$HOME/.loongsuite-pilot"'));
  });

  it('defines and calls marker-aware cleanup in the PowerShell installer', () => {
    expect(ps1).toMatch(/function Remove-HermesPlugin\s*\{/);
    expect(ps1.slice(ps1.indexOf('function Cmd-Uninstall'))).toContain('Remove-HermesPlugin');
    expect(ps1).toContain('.loongsuite-pilot-managed.json');
    expect(ps1).toContain('$meta.owner -ne "loongsuite-pilot"');
    expect(ps1).toContain('$meta.agentId -ne "hermes-agent"');
    expect(ps1).toContain("$state.'hermes-agent'.targetDir");
    expect(ps1).toContain('plugins disable loongsuite-pilot');
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall.indexOf('Remove-HermesPlugin'))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
  });

  it.skipIf(process.platform === 'win32').each(['no Node', 'helper error', 'success'])(
    'keeps uninstall moving after Hermes cleanup (%s)', (scenario) => {
      const root = mkdtempSync(join(tmpdir(), 'pilot-hermes-uninstall-'));
      try {
        const dist = join(root, 'dist');
        mkdirSync(dist);
        writeFileSync(join(dist, 'hermes-cleanup.cjs'), scenario === 'helper error'
          ? 'process.exitCode = 7;'
          : 'console.log(process.argv.slice(2).join(":"));');
        const start = sh.indexOf('remove_hermes_plugin()');
        const end = sh.indexOf('\n# ===', start);
        expect(end).toBeGreaterThan(start);
        const run = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', [
          sh.slice(start, end), 'remove_hermes_plugin', 'printf "continued\\n"',
        ].join('\n')], {
          encoding: 'utf8',
          env: { HOME: root, LOONGSUITE_PILOT_CACHE_DIR: join(root, 'cache'),
            PERMANENT_DIR: root, DATA_DIR: join(root, 'data'), PATH: root,
            NODE_BIN: scenario === 'no Node' ? '' : process.execPath },
        });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toContain('continued');
        if (scenario === 'success') {
          expect(run.stderr).toBe('');
          expect(run.stdout).toContain(`${join(root, 'data')}:uninstall`);
        } else {
          expect(run.stderr).toMatch(/Hermes .*cleanup/i);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('keeps warnings in the PowerShell Hermes cleanup path nonfatal', () => {
    const start = ps1.indexOf('function Remove-HermesPlugin');
    const cleanup = ps1.slice(start, ps1.indexOf('\n# ===', start));
    expect(cleanup).toMatch(/if\s*\(-not \$nodeBin\)\s*\{\s*Write-Warning[\s\S]*?return/);
    expect(cleanup).toMatch(/if\s*\(\$cleanupExit -ne 0\)\s*\{\s*Write-Warning/);
    expect(cleanup).not.toMatch(/\bthrow\b/);
  });

  it('removes Hermes on rollback only when the target version lacks support', () => {
    expect(runtimeSh).toMatch(/cleanup_hermes_for_rollback\(\)\s*\{/);
    expect(runtimeSh).toContain('agents.d/hermes-agent.json');
    expect(runtimeSh.slice(runtimeSh.indexOf('cmd_rollback()')))
      .toContain('cleanup_hermes_for_rollback');
    expect(runtimePs1).toMatch(/function Remove-HermesPluginForRollback\s*\{/);
    expect(runtimePs1).toContain('agents.d\\hermes-agent.json');
    expect(runtimePs1.slice(runtimePs1.indexOf('function Cmd-Rollback')))
      .toContain('Remove-HermesPluginForRollback');
  });
});

describe('DSH uninstall smoke', () => {
  it('honours DSH_HOME when cleaning the YAML patch', () => {
    expect(sh).toContain('DSH_HOME:-$HOME/.dsh');
    expect(ps1).toContain('DSH_HOME');
    expect(ps1).toContain('.dsh');
  });
});

function isolatedServicePath(root) {
  const bin = join(root, 'test-bin');
  mkdirSync(bin);
  // HOME alone does not isolate the user's launchd or systemd session.
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 113\n', { mode: 0o755 });
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
}

describe('Grok Build uninstall smoke', () => {
  it('stops uninstall and retains assets when the TOML-aware helper fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-grok-system-uninstall-'));
    try {
      const dataDir = join(root, 'pilot data');
      mkdirSync(join(dataDir, 'dist'), { recursive: true });
      writeFileSync(join(dataDir, 'dist/scope-cleanup.cjs'), 'process.exitCode = 1;\n');
      writeFileSync(join(dataDir, 'deployed-agents.json'), JSON.stringify({
        'grok-build': { deployMode: 'hook', hookScope: 'system', hookSettingsPath: join(root, 'managed_config.toml') },
      }));
      writeFileSync(join(dataDir, 'retain-me'), 'runtime needed by managed config');
      const run = spawnSync('/bin/bash', [resolve('deploy/installer-opensource.sh'), 'uninstall', '--data-dir', dataDir, '--lang', 'en'], {
        encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root, PATH: isolatedServicePath(root) },
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('System hook cleanup failed');
      expect(readFileSync(join(dataDir, 'retain-me'), 'utf8')).toBe('runtime needed by managed config');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it('honours GROK_HOME when cleaning the hook file', () => {
    expect(sh).toContain('GROK_HOME:-$HOME/.grok');
    expect(ps1).toContain('GROK_HOME');
    expect(ps1).toContain('.grok');
  });

  it('prefers the persisted Grok hookSettingsPath over the current env', () => {
    expect(sh).toContain('state?.["grok-build"]?.hookSettingsPath');
    expect(ps1).toContain('state?.["grok-build"]?.hookSettingsPath');
  });

  it('cleans the Windows Grok config before deleting the pinned runtime and assets', () => {
    const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));
    expect(uninstall.indexOf('Remove-GrokBuildHookConfig'))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
    expect(uninstall.match(/Remove-GrokBuildHookConfig/g)).toHaveLength(1);
  });

  it.each([
    ['POSIX', extractGrokCleanupNodeScript(sh, 'sh')],
    ['PowerShell', extractGrokCleanupNodeScript(ps1, 'ps1')],
  ])('%s cleanup removes direct/nested Pilot hooks and preserves third-party hooks', (_platform, script) => {
    verifyGrokCleanupScript(script);
  });

  it('removes Pilot direct and nested hooks from an isolated HOME and preserves third-party hooks', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-grok-uninstall-'));
    try {
      const configDir = join(root, '.grok', 'hooks');
      const configPath = join(configDir, 'loongsuite-pilot.json');
      const dataDir = join(root, 'custom pilot data');
      mkdirSync(configDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        hooks: {
          stop: [
            { command: `\"${join(dataDir, 'hooks', 'grok-build-loongsuite-pilot-hook.sh')}\" stop` },
            { command: '/opt/third-party/stop-hook.sh' },
            {
              matcher: '',
              hooks: [
                { command: `powershell.exe -File \"${join(dataDir, 'hooks', 'grok-build-loongsuite-pilot-hook.ps1')}\" stop` },
                { command: '/opt/third-party/nested-hook.sh' },
              ],
            },
          ],
          session_end: [
            { command: `${join(dataDir, 'hooks', 'grok-build-loongsuite-pilot-hook.sh')} session_end` },
          ],
        },
      }, null, 2));

      const run = spawnSync('/bin/bash', [
        resolve('deploy', 'installer-opensource.sh'),
        'uninstall',
        '--data-dir',
        dataDir,
        '--lang',
        'en',
      ], {
        encoding: 'utf8',
        env: (() => {
          const env = {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            // Exclude a developer-machine Pilot binary while retaining Node and
            // standard system tools. The uninstall must stay inside this HOME.
            PATH: isolatedServicePath(root),
          };
          delete env.GROK_HOME;
          return env;
        })(),
      });

      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
        hooks: {
          stop: [
            { command: '/opt/third-party/stop-hook.sh' },
            {
              matcher: '',
              hooks: [{ command: '/opt/third-party/nested-hook.sh' }],
            },
          ],
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('cleans a persisted custom Grok home when uninstall has no GROK_HOME', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-grok-persisted-'));
    const customHome = mkdtempSync(join(tmpdir(), 'pilot-grok-custom-home-'));
    try {
      const configDir = join(customHome, 'hooks');
      const configPath = join(configDir, 'loongsuite-pilot.json');
      const dataDir = join(root, 'custom pilot data');
      mkdirSync(configDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(configPath, JSON.stringify({
        hooks: {
          stop: [
            { command: `${join(dataDir, 'hooks', 'grok-build-loongsuite-pilot-hook.sh')} stop` },
            { command: '/opt/third-party/stop-hook.sh' },
          ],
        },
      }, null, 2));
      writeFileSync(join(dataDir, 'deployed-agents.json'), JSON.stringify({
        'grok-build': {
          deployMode: 'hook',
          deployedAt: '2026-01-01T00:00:00.000Z',
          hookSettingsPath: configPath,
        },
      }));

      const run = spawnSync('/bin/bash', [
        resolve('deploy', 'installer-opensource.sh'),
        'uninstall',
        '--data-dir',
        dataDir,
        '--lang',
        'en',
      ], {
        encoding: 'utf8',
        env: (() => {
          const env = {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            PATH: isolatedServicePath(root),
          };
          delete env.GROK_HOME;
          return env;
        })(),
      });

      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
        hooks: {
          stop: [
            { command: '/opt/third-party/stop-hook.sh' },
          ],
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(customHome, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('Windows QoderWork-family runtime override lifecycle', () => {
  const runtimeSection = ps1.slice(
    ps1.indexOf('function Get-PilotRuntimeOverride'),
    ps1.indexOf('function Install-Command'),
  );
  const uninstall = ps1.slice(ps1.indexOf('function Cmd-Uninstall'));

  function psFunction(name) {
    const body = ps1.match(new RegExp(`^function ${name} \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
    expect(body, `missing function ${name}`).toBeDefined();
    return body;
  }

  it('unconditionally retires both overrides without any injection helpers', () => {
    const retire = psFunction('Retire-QoderworkRuntimeOverrides');
    expect(retire).toContain('Join-Path $DataDir "hooks\\qoderwork-runtime-wrapper.mjs"');
    expect(retire).toContain(
      "    Retire-PilotRuntimeOverride -Name 'QW_QODER_WORKER_RUNTIME_PATH' -WrapperPath $wrapperPath\n" +
      "    Retire-PilotRuntimeOverride -Name 'QODER_WORKER_RUNTIME_PATH' -WrapperPath $wrapperPath",
    );
    expect(retire.indexOf('Retire-PilotRuntimeOverride')).toBeLessThan(retire.indexOf('    if ('));
    expect(ps1).not.toMatch(/Inject-QoderworkRuntimeWrapper|Sync-PilotRuntimeOverride|Set-PilotRuntimeOverride|Test-AgentCollectionEnabled|RUNTIME_WRAPPER_MISSING/);
    expect(ps1.match(/Retire-QoderworkRuntimeOverrides/g)).toHaveLength(3);
  });

  it.each(['Install', 'Upgrade'])('Cmd-%s retires overrides after stopping the old collector and before starting the new one', command => {
    const body = psFunction(`Cmd-${command}`);
    expect(body.match(/^        Retire-QoderworkRuntimeOverrides$/gm)).toHaveLength(1);
    expect(body.indexOf('Retire-QoderworkRuntimeOverrides')).toBeGreaterThan(body.indexOf('Stop-PilotService'));
    expect(body.indexOf('Retire-QoderworkRuntimeOverrides')).toBeGreaterThan(body.indexOf('Deploy-Package'));
    expect(body.indexOf('Retire-QoderworkRuntimeOverrides')).toBeLessThan(body.indexOf('Enable-PilotScheduledTasksAfterDeploy'));
    expect(body.indexOf('Retire-QoderworkRuntimeOverrides')).toBeLessThan(body.indexOf('Start-PilotAndWait'));
    expect(body).toContain('        Install-Command\n        Retire-QoderworkRuntimeOverrides\n');
  });

  it('retires only exact custom-dataDir or legacy Pilot overrides and is a no-op when absent', () => {
    const retire = psFunction('Retire-PilotRuntimeOverride');
    expect(retire).toContain('$current = Get-PilotRuntimeOverride -Name $Name');
    expect(retire).toContain('if (-not $current) { return }');
    expect(retire).toContain("if (($current -ieq $WrapperPath) -or ($current -like '*loongsuite-pilot*')) {");
    expect(retire).toContain('Remove-PilotRuntimeOverride -Name $Name');
    expect(retire).toContain('if (-not $broadcasted) { $script:RUNTIME_ENV_BROADCAST_FAILED = $true }');
  });

  it('uses CLM-safe registry deletion and a guarded null Explorer broadcast, never setting a runtime path', () => {
    const remove = psFunction('Remove-PilotRuntimeOverride');
    expect(runtimeSection).toContain('reg.exe query "HKCU\\Environment"');
    expect(runtimeSection).not.toMatch(/reg\.exe\s+add/);
    expect(remove).toContain('reg.exe delete "HKCU\\Environment" /v $Name /f');
    expect(remove).toContain('if ($LASTEXITCODE -ne 0) { throw "Failed to remove $Name" }');
    expect(remove).toContain("[Environment]::SetEnvironmentVariable($Name, $null, 'User')");
    expect(remove.indexOf('reg.exe delete')).toBeLessThan(remove.indexOf('[Environment]::SetEnvironmentVariable'));
    expect(remove).toMatch(/try\s*\{[\s\S]*SetEnvironmentVariable[\s\S]*catch\s*\{\s*return \$false/);
    expect(runtimeSection.match(/SetEnvironmentVariable\([^\n]+/g))
      .toEqual(["SetEnvironmentVariable($Name, $null, 'User')"]);
    expect(runtimeSection).toContain('if ($script:RUNTIME_ENV_BROADCAST_FAILED)');
    expect(runtimeSection).toContain('sign out and back in');
  });

  it('treats a missing runtime override as absent instead of aborting under ErrorActionPreference Stop', () => {
    const getter = psFunction('Get-PilotRuntimeOverride');
    expect(getter).toContain('$prevEAP = $ErrorActionPreference');
    expect(getter).toContain('$ErrorActionPreference = "Continue"');
    expect(getter).toContain('$regExitCode = $LASTEXITCODE');
    expect(getter).toContain('$ErrorActionPreference = $prevEAP');
    expect(getter.indexOf('$ErrorActionPreference = $prevEAP'))
      .toBeLessThan(getter.indexOf('if ($regExitCode -ne 0)'));
  });

  it('has no app, config, selection or wrapper-existence gates and leaves wrapper files untouched', () => {
    expect(runtimeSection).not.toMatch(/Test-Path|config\.json|SELECTED_AGENTS|SelectedAgents|LOCALAPPDATA|Programs\\|NODE_BIN/);
    expect(runtimeSection).not.toMatch(/Remove-Item|Remove-PilotPath/);
  });

  it('uninstalls both overrides only when owned by the current dataDir', () => {
    expect(uninstall).toContain("@('QW_QODER_WORKER_RUNTIME_PATH', 'QODER_WORKER_RUNTIME_PATH')");
    expect(uninstall).toContain('$currentRuntime -ieq $wrapperPath');
    expect(uninstall).not.toContain("*\\hooks\\qoderwork-runtime-wrapper.mjs");
  });

  it('continues external cleanup but preserves retry assets when runtime env cleanup fails', () => {
    const envCleanup = uninstall.slice(
      uninstall.indexOf("foreach ($envName in @('QW_QODER_WORKER_RUNTIME_PATH', 'QODER_WORKER_RUNTIME_PATH'))"),
      uninstall.indexOf('if ($script:RUNTIME_ENV_BROADCAST_FAILED)'),
    );
    expect(envCleanup).toMatch(/foreach[\s\S]*try\s*\{[\s\S]*Remove-PilotRuntimeOverride[\s\S]*\}\s*catch\s*\{/);
    expect(envCleanup).toContain('$runtimeEnvCleanupFailed = $true');
    expect(uninstall.indexOf('Remove-MimoCodePlugin'))
      .toBeLessThan(uninstall.indexOf('if ($runtimeEnvCleanupFailed)'));
    expect(uninstall.indexOf('if ($runtimeEnvCleanupFailed)'))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
    expect(uninstall).toContain('installation files were preserved for retry');
  });

  it('cleans hook configs and runtime overrides before deleting their files and pinned node', () => {
    expect(uninstall.indexOf('Remove-HookConfigs'))
      .toBeLessThan(uninstall.indexOf("@('QW_QODER_WORKER_RUNTIME_PATH', 'QODER_WORKER_RUNTIME_PATH')"));
    expect(uninstall.indexOf("@('QW_QODER_WORKER_RUNTIME_PATH', 'QODER_WORKER_RUNTIME_PATH')"))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
    expect(uninstall.indexOf('Remove-MimoCodePlugin'))
      .toBeLessThan(uninstall.indexOf('Remove-PilotInstallationFiles'));
  });
});

// ============================================================
// CodeBuddy CLI hook cleanup (remove_codebuddy_hook_config /
// Remove-CodeBuddyHookConfig)
// ============================================================
function extractCodeBuddyCleanup(source, style) {
  const start = source.indexOf(style === 'sh'
    ? 'remove_codebuddy_hook_config()'
    : 'function Remove-CodeBuddyHookConfig');
  // sh embeds the script as a `<<'NODE'` heredoc; ps1 as a PowerShell
  // `@' ... '@` here-string.
  const openMarker = style === 'sh' ? "<<'NODE'" : "@'";
  const closeMarker = style === 'sh' ? '\nNODE' : "\n'@";
  const bodyStart = source.indexOf(openMarker, start);
  const jsStart = source.indexOf('\n', bodyStart) + 1;
  const jsEnd = source.indexOf(closeMarker, jsStart);
  if (bodyStart < 0 || jsEnd < jsStart) {
    throw new Error(`failed to extract ${style} CodeBuddy cleanup script`);
  }
  return source.slice(jsStart, jsEnd);
}

describe('CodeBuddy hook cleanup removes only owned commands', () => {
  it.each([
    ['sh', sh, 'sh'],
    ['ps1', ps1, 'ps1'],
  ])('%s: exact wrapper+subcommand is removed, wrapper-mentioning third-party hooks survive', (_label, source, style) => {
    const script = extractCodeBuddyCleanup(source, style);
    const root = mkdtempSync(join(tmpdir(), 'pilot-codebuddy-cleanup-'));
    try {
      const config = join(root, 'settings.json');
      // The manifest's hookCommand is the .sh wrapper on every platform and
      // formatHookCommand appends the kebab-case subcommand verbatim — even on
      // Windows (agents.d/codebuddy.json declares no winShell, and
      // wrapLegacyPs1Command leaves non-.ps1 commands alone). $PILOT_DATA
      // expands to a backslash path on Windows, so the installed command there
      // uses backslashes; the ps1 cleaner must remove both spellings.
      const wrapper = style === 'sh'
        ? '/pilot data/hooks/codebuddy-loongsuite-pilot-hook.sh'
        : 'C:\\pilot data\\hooks\\codebuddy-loongsuite-pilot-hook.sh';
      const kebab = (event) => event.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
      const ownedCommand = (event) => `${wrapper} ${kebab(event)}`;
      const thirdPartyMention = `third-party --like ${wrapper} session-start`;
      writeFileSync(config, JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ command: ownedCommand('SessionStart') }] }],
          UserPromptSubmit: [{ hooks: [{ command: thirdPartyMention }] }],
          PreToolUse: [{ hooks: [
            { command: ownedCommand('PreToolUse') },
            { command: `"${wrapper}" pre-tool-use` },
            { command: `${ownedCommand('PreToolUse')} --extra-flag` },
            { command: `${wrapper.replace(/\\/g, '/')} stop` },
          ] }],
          PostToolUse: [{ hooks: [{ command: 'unrelated-hook' }] }],
          Stop: [{ hooks: [{ command: ownedCommand('Stop') }] }],
        },
      }));
      // Both installers run the script as `node - <cfg> <wrapper> <<script`
      // (program from stdin, argv[2..] carrying config and wrapper). The
      // windows variant must clean both the installed backslash spelling and
      // its forward-slash twin.
      const result = spawnSync(process.execPath, ['-', config, wrapper, style === 'sh' ? 'posix' : 'win32'],
        { encoding: 'utf8', input: script });
      expect(result.status, result.stderr).toBe(0);
      const data = JSON.parse(readFileSync(config, 'utf8'));
      expect(data.hooks.SessionStart).toBeUndefined();
      expect(data.hooks.UserPromptSubmit).toHaveLength(1);
      expect(data.hooks.UserPromptSubmit[0].hooks[0].command).toBe(thirdPartyMention);
      // Only the exact owned commands are removed. The quoted variant, the
      // extra-flag variant and the wrong-subcommand wrapper invocation are
      // not ours to touch. On Windows both separator spellings of the
      // installed command go, so the forward-slash `stop` (which the ps1
      // cleaner deliberately treats as its own) is removed there too.
      const expectedKept = style === 'sh'
        ? [
            `"${wrapper}" pre-tool-use`,
            `${ownedCommand('PreToolUse')} --extra-flag`,
            `${wrapper} stop`,
          ]
        : [
            `"${wrapper}" pre-tool-use`,
            `${ownedCommand('PreToolUse')} --extra-flag`,
          ];
      expect(data.hooks.PreToolUse[0].hooks.map(h => h.command)).toEqual(expectedKept);
      expect(data.hooks.PostToolUse).toHaveLength(1);
      expect(data.hooks.Stop).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
