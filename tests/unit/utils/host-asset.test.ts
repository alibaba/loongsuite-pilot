import { afterEach, describe, expect, it, vi } from 'vitest';

const userInfo = vi.hoisted(() => vi.fn(() => ({
  username: 'bootstrap',
  uid: -1,
  gid: -1,
  shell: null,
  homedir: '',
})));

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, userInfo };
});

import { readOsUser, selectPrimaryIpv4 } from '../../../src/utils/network-utils.js';
import type * as os from 'node:os';

function ipv4(address: string, mac: string, internal = false): os.NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac, internal, cidr: null };
}

function ipv6(address: string, mac: string): os.NetworkInterfaceInfo {
  return { address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac, internal: false, cidr: null, scopeid: 0 };
}

describe('selectPrimaryIpv4', () => {
  it('uses the MAC of the same NIC as the first non-internal IPv4', () => {
    expect(selectPrimaryIpv4({
      lo0: [ipv4('127.0.0.1', '00:00:00:00:00:00', true)],
      en0: [ipv4('10.0.0.8', 'AA:BB:CC:DD:EE:02'), ipv6('fe80::1', 'aa:bb:cc:dd:ee:02')],
      en1: [ipv4('192.168.1.9', '11:22:33:44:55:66')],
    })).toEqual({ address: '10.0.0.8', mac: 'aa:bb:cc:dd:ee:02' });
  });

  it('uses the loopback address when no external IPv4 exists', () => {
    expect(selectPrimaryIpv4({})).toEqual({ address: '127.0.0.1', mac: '' });
  });

  it('keeps the IP and drops a zero MAC on that NIC', () => {
    expect(selectPrimaryIpv4({
      en0: [ipv4('10.0.0.8', '00:00:00:00:00:00')],
      en1: [ipv4('192.168.1.9', '11:22:33:44:55:66')],
    })).toEqual({ address: '10.0.0.8', mac: '' });
  });
});

function username(value: string): void {
  userInfo.mockReturnValue({ username: value, uid: -1, gid: -1, shell: null, homedir: '' });
}

describe('readOsUser', () => {
  afterEach(() => {
    userInfo.mockReset();
  });

  it('reads the login name, including non-ASCII', () => {
    username('alice');
    expect(readOsUser()).toBe('alice');
    username('  张三  ');
    expect(readOsUser()).toBe('张三');
  });

  it('returns empty when os.userInfo throws or the name is blank', () => {
    userInfo.mockImplementation(() => {
      throw new Error('no passwd entry');
    });
    expect(readOsUser()).toBe('');
    username('   ');
    expect(readOsUser()).toBe('');
  });

  it('returns empty when the name contains a control character', () => {
    username('ali\nce');
    expect(readOsUser()).toBe('');
    username('a\u0000b');
    expect(readOsUser()).toBe('');
  });

  it('returns empty when the name is longer than 128 UTF-8 bytes', () => {
    username('a'.repeat(128));
    expect(readOsUser()).toBe('a'.repeat(128));
    username('a'.repeat(129));
    expect(readOsUser()).toBe('');
    username('你'.repeat(42));
    expect(readOsUser()).toBe('你'.repeat(42));
    username('你'.repeat(43));
    expect(readOsUser()).toBe('');
  });
});
