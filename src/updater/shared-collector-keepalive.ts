import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { readPidFile } from '../utils/pid-utils.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('SharedCollectorKeepalive');
const execFileAsync = promisify(execFile);

const SNAPSHOT_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 30_000;

export interface CollectorTaskSnapshot {
  name: string;
  user: string;
  state: string;
}

export interface KeepaliveSnapshot {
  queryExit: number;
  queryLines: string[];
  tasks: CollectorTaskSnapshot[];
  profiles: string[];
  taskError?: string;
}

/**
 * Active and disconnected sessions are present. Session 0 is not.
 * Same rule as Get-AllUsersLoggedOnAccounts.
 */
export function parseLoggedOnAccounts(lines: string[]): string[] {
  const names: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    const text = line.trim();
    if (/^(?:USERNAME|用户名)\b/i.test(text)) continue;
    if (!/(?:^|\s)(?:Active|Disc|运行中|断开)(?:\s|$)/i.test(text)) continue;
    if (/\s0\s+(?:Active|Disc|运行中|断开)(?:\s|$)/i.test(text)) continue;
    const user = text.replace(/^>/, '').trim().split(/\s+/)[0];
    if (user) names.push(user);
  }
  return names;
}

function samName(account: string): string {
  const trimmed = account.trim().replace(/^>/, '');
  const parts = trimmed.split('\\');
  return (parts[parts.length - 1] || '').toLowerCase();
}

function sameAccount(loggedOn: string, runAs: string): boolean {
  const left = loggedOn.trim().toLowerCase();
  const right = runAs.trim().toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const sam = samName(left);
  return sam.length > 0 && sam === samName(right);
}

function isTaskRunning(state: string): boolean {
  const value = state.trim().toLowerCase();
  return value === 'running' || value === '4';
}

function isTaskStartable(state: string): boolean {
  const value = state.trim().toLowerCase();
  return value === 'ready' || value === '3' || value === 'queued' || value === '2';
}

/** Profile directory for a logged-on account. Exact folder name wins over `name.DOMAIN`. */
export function profileForAccount(account: string, profiles: string[]): string | undefined {
  const sam = samName(account);
  if (!sam) return undefined;
  const usable = profiles.filter(profile => {
    const leaf = path.win32.basename(profile).toLowerCase();
    return leaf !== 'systemprofile' && leaf !== 'localservice' && leaf !== 'networkservice';
  });
  const exact = usable.filter(profile => path.win32.basename(profile).toLowerCase() === sam);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const prefixed = usable.filter(profile => path.win32.basename(profile).toLowerCase().startsWith(`${sam}.`));
  if (prefixed.length === 1) return prefixed[0];
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Collector tasks for logged-on accounts whose process is not running.
 * A task still in the Running state is left alone: its launcher is waiting on node.
 */
export function selectCollectorTasksToStart(
  snapshot: KeepaliveSnapshot,
  readPid: (profile: string) => number | null = profile => readPidFile(path.join(profile, '.loongsuite-pilot', 'loongsuite-pilot.pid')),
  alive: (pid: number) => boolean = pidAlive,
): string[] {
  const loggedOn = parseLoggedOnAccounts(snapshot.queryLines);
  const names: string[] = [];
  for (const task of snapshot.tasks) {
    if (!loggedOn.some(account => sameAccount(account, task.user))) continue;
    if (isTaskRunning(task.state) || !isTaskStartable(task.state)) continue;
    const profile = profileForAccount(task.user, snapshot.profiles);
    if (profile) {
      const pid = readPid(profile);
      if (pid !== null && alive(pid)) continue;
    }
    names.push(task.name);
  }
  return names;
}

const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Continue'",
  "$lines = @(query.exe user 2>&1 | ForEach-Object { \"$_\" })",
  '$code = 1',
  'if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE }',
  'Write-Output ("QUERY`t" + $code)',
  'foreach ($line in $lines) {',
  '  if ($null -eq $line) { continue }',
  '  $text = ([string]$line).Replace("`t", " ")',
  '  if ($text) { Write-Output ("QLINE`t" + $text) }',
  '}',
  'try {',
  "  $tasks = @(Get-ScheduledTask -TaskPath '\\LoongsuitePilot\\' -ErrorAction SilentlyContinue)",
  '} catch {',
  '  Write-Output ("TASKERR`t" + $_.Exception.Message)',
  '  $tasks = @()',
  '}',
  'foreach ($task in $tasks) {',
  '  if (-not $task) { continue }',
  '  $name = [string]$task.TaskName',
  "  if (-not $name.StartsWith('LoongsuitePilot-')) { continue }",
  "  $user = ''",
  '  if ($task.Principal) { $user = [string]$task.Principal.UserId }',
  '  $state = [string]$task.State',
  '  $user = $user.Replace("`t", " ")',
  '  $name = $name.Replace("`t", " ")',
  '  $state = $state.Replace("`t", " ")',
  '  Write-Output ("TASK`t" + $name + "`t" + $user + "`t" + $state)',
  '}',
  "$root = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList'",
  'foreach ($item in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {',
  '  if (-not $item) { continue }',
  '  $props = Get-ItemProperty -LiteralPath $item.PSPath -Name ProfileImagePath -ErrorAction SilentlyContinue',
  '  if (-not $props) { continue }',
  '  $path = [string]$props.ProfileImagePath',
  '  if ($path) { Write-Output ("PROFILE`t" + $path.Replace("`t", " ")) }',
  '}',
].join('\n');

export function decodeCommandOutput(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return buffer.toString('utf16le').replace(/^\uFEFF/, '');
  }
  const sample = buffer.subarray(0, Math.min(buffer.length, 64));
  if (sample.includes(0)) return buffer.toString('utf16le').replace(/^\uFEFF/, '');
  return buffer.toString('utf8');
}

export function parseKeepaliveSnapshot(text: string): KeepaliveSnapshot {
  const snapshot: KeepaliveSnapshot = { queryExit: 1, queryLines: [], tasks: [], profiles: [] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, '');
    if (!line) continue;
    if (line.startsWith('QUERY\t')) {
      const exit = Number(line.slice('QUERY\t'.length).trim());
      snapshot.queryExit = Number.isInteger(exit) ? exit : 1;
      continue;
    }
    if (line.startsWith('QLINE\t')) {
      snapshot.queryLines.push(line.slice('QLINE\t'.length));
      continue;
    }
    if (line.startsWith('TASKERR\t')) {
      snapshot.taskError = line.slice('TASKERR\t'.length);
      continue;
    }
    if (line.startsWith('PROFILE\t')) {
      const profile = line.slice('PROFILE\t'.length).trim();
      if (profile) snapshot.profiles.push(profile);
      continue;
    }
    if (line.startsWith('TASK\t')) {
      const parts = line.split('\t');
      const name = parts[1]?.trim() ?? '';
      const user = parts[2]?.trim() ?? '';
      const state = parts[3]?.trim() ?? '';
      if (name && user) snapshot.tasks.push({ name, user, state });
    }
  }
  return snapshot;
}

type CommandResult = { stdout: Buffer; stderr: Buffer; code: number };
type CommandRunner = (file: string, args: string[]) => Promise<CommandResult>;

function asBuffer(value: Buffer | string | undefined): Buffer {
  if (Buffer.isBuffer(value)) return value;
  return Buffer.from(value ?? '');
}

async function defaultRunner(file: string, args: string[]): Promise<CommandResult> {
  const timeout = file.toLowerCase().includes('schtasks') ? START_TIMEOUT_MS : SNAPSHOT_TIMEOUT_MS;
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout,
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: asBuffer(stdout), stderr: asBuffer(stderr), code: 0 };
  } catch (err) {
    const error = err as { stdout?: Buffer | string; stderr?: Buffer | string; code?: unknown };
    return {
      stdout: asBuffer(error.stdout),
      stderr: asBuffer(error.stderr),
      code: typeof error.code === 'number' ? error.code : 1,
    };
  }
}

/** Start each logged-on account's collector task when that account's process is down. */
export async function keepSharedCollectorsAlive(
  run: CommandRunner = defaultRunner,
  readPid?: (profile: string) => number | null,
  alive?: (pid: number) => boolean,
): Promise<void> {
  if (process.platform !== 'win32') return;
  const snapshotResult = await run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SNAPSHOT_SCRIPT,
  ]);
  const snapshot = parseKeepaliveSnapshot(decodeCommandOutput(snapshotResult.stdout));
  if (snapshot.taskError) {
    logger.warn('shared collector task list failed', { error: snapshot.taskError });
    return;
  }
  const loggedOn = parseLoggedOnAccounts(snapshot.queryLines);
  if (loggedOn.length === 0 && snapshot.queryExit !== 0) {
    const detail = decodeCommandOutput(snapshotResult.stderr).trim()
      || snapshot.queryLines.join(' ').trim();
    if (!/No User exists|不存在用户|没有用户/i.test(detail)) {
      logger.warn('shared collector session list failed', { exit: snapshot.queryExit });
      return;
    }
  }
  const tasks = selectCollectorTasksToStart(snapshot, readPid, alive);
  for (const name of tasks) {
    const started = await run('schtasks.exe', ['/Run', '/TN', `\\LoongsuitePilot\\${name}`]);
    if (started.code !== 0) {
      const error = decodeCommandOutput(started.stderr).trim() || decodeCommandOutput(started.stdout).trim();
      logger.warn('shared collector start failed', { task: name, error });
      continue;
    }
    logger.info('shared collector started', { task: name });
  }
}
