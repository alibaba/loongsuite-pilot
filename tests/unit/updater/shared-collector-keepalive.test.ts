import { describe, expect, it } from 'vitest';
import {
  decodeCommandOutput,
  keepSharedCollectorsAlive,
  parseKeepaliveSnapshot,
  parseLoggedOnAccounts,
  profileForAccount,
  selectCollectorTasksToStart,
  type KeepaliveSnapshot,
} from '../../../src/updater/shared-collector-keepalive.js';

const queryLines = [
  ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
  '>administrator         console             1  Active      none   2026/11/26',
  ' taiye                                     2  Disc        1:00   2026/11/12',
  ' ghost                                     0  Disc        1:00   2026/11/12',
];

function snapshot(overrides: Partial<KeepaliveSnapshot> = {}): KeepaliveSnapshot {
  return {
    queryExit: 0,
    queryLines,
    tasks: [
      { name: 'LoongsuitePilot-box_administrator', user: 'BOX\\Administrator', state: 'Ready' },
      { name: 'LoongsuitePilot-box_taiye', user: 'BOX\\taiye', state: 'Running' },
      { name: 'LoongsuitePilot-box_ghost', user: 'BOX\\ghost', state: 'Ready' },
      { name: 'LoongsuitePilot-box_away', user: 'BOX\\away', state: 'Ready' },
    ],
    profiles: [
      'C:\\Users\\Administrator',
      'C:\\Users\\taiye',
      'C:\\Windows\\System32\\config\\systemprofile',
    ],
    ...overrides,
  };
}

describe('shared collector keepalive', () => {
  it('lists active and disconnected sessions and skips session 0', () => {
    expect(parseLoggedOnAccounts(queryLines)).toEqual(['administrator', 'taiye']);
  });

  it('matches a profile folder to the account', () => {
    expect(profileForAccount('BOX\\Administrator', ['C:\\Users\\Administrator'])).toBe('C:\\Users\\Administrator');
    expect(profileForAccount('alice', ['C:\\Users\\alice.CONTOSO'])).toBe('C:\\Users\\alice.CONTOSO');
    expect(profileForAccount('SYSTEM', ['C:\\Windows\\System32\\config\\systemprofile'])).toBeUndefined();
  });

  it('starts only a logged-on collector whose process is down', () => {
    const tasks = selectCollectorTasksToStart(snapshot(), profile => {
      if (profile.endsWith('Administrator')) return 100;
      if (profile.endsWith('taiye')) return 200;
      return null;
    }, pid => pid === 200);
    expect(tasks).toEqual(['LoongsuitePilot-box_administrator']);
  });

  it('leaves a logged-on collector alone when its pid is alive', () => {
    const tasks = selectCollectorTasksToStart(snapshot(), () => 100, () => true);
    expect(tasks).toEqual([]);
  });

  it('parses the powershell snapshot', () => {
    const parsed = parseKeepaliveSnapshot([
      'QUERY\t0',
      'QLINE\t>administrator console 1 Active',
      'TASK\tLoongsuitePilot-box_administrator\tBOX\\Administrator\tReady',
      'PROFILE\tC:\\Users\\Administrator',
    ].join('\n'));
    expect(parsed.queryExit).toBe(0);
    expect(parsed.tasks[0]).toEqual({
      name: 'LoongsuitePilot-box_administrator',
      user: 'BOX\\Administrator',
      state: 'Ready',
    });
    expect(parsed.profiles).toEqual(['C:\\Users\\Administrator']);
  });

  it('decodes powershell utf-16 pipe output', () => {
    expect(decodeCommandOutput(Buffer.from('QUERY\t0', 'utf16le'))).toBe('QUERY\t0');
  });

  it('runs the collector task for a dead pid and skips a live one', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const calls: string[][] = [];
    const script = [
      'QUERY\t0',
      'QLINE\t administrator console 1 Active',
      'QLINE\t taiye rdp-tcp 2 Disc',
      'TASK\tLoongsuitePilot-box_administrator\tBOX\\Administrator\tReady',
      'TASK\tLoongsuitePilot-box_taiye\tBOX\\taiye\tReady',
      'PROFILE\tC:\\Users\\Administrator',
      'PROFILE\tC:\\Users\\taiye',
    ].join('\n');
    try {
      await keepSharedCollectorsAlive(async (file, args) => {
        calls.push([file, ...args]);
        if (file === 'powershell.exe') return { stdout: Buffer.from(script), stderr: Buffer.alloc(0), code: 0 };
        return { stdout: Buffer.from('SUCCESS'), stderr: Buffer.alloc(0), code: 0 };
      }, profile => profile.endsWith('taiye') ? 200 : 100, pid => pid === 200);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
    expect(calls.some(call => call[0] === 'schtasks.exe' && call.join(' ').includes('LoongsuitePilot-box_administrator'))).toBe(true);
    expect(calls.some(call => call.join(' ').includes('LoongsuitePilot-box_taiye'))).toBe(false);
  });
});
