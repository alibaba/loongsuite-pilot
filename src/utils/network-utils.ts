import * as os from 'node:os';
import { readInstalledVersion } from './fs-utils.js';

export function selectPrimaryIpv4(
  interfaces: ReturnType<typeof os.networkInterfaces>,
): { address: string; mac: string } {
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] ?? []) {
      if (!iface.internal && iface.family === 'IPv4') {
        const mac = iface.mac.trim().toLowerCase();
        return { address: iface.address, mac: mac === '00:00:00:00:00:00' ? '' : mac };
      }
    }
  }
  return { address: '127.0.0.1', mac: '' };
}

export function resolveLocalIp(): string {
  return selectPrimaryIpv4(os.networkInterfaces()).address;
}

const primaryIpv4 = selectPrimaryIpv4(os.networkInterfaces());
export const LOCAL_IP = primaryIpv4.address;
export const LOCAL_MAC = primaryIpv4.mac;

const MAX_OS_USER_BYTES = 128;

/** Login name of the collector process. */
export function readOsUser(): string {
  try {
    const value = os.userInfo().username.trim();
    if (!value) return '';
    if (/[\u0000-\u001F\u007F]/.test(value)) return '';
    if (Buffer.byteLength(value, 'utf8') > MAX_OS_USER_BYTES) return '';
    return value;
  } catch {
    return '';
  }
}

export const OS_USER = readOsUser();

export function buildUserAgent(dataDir: string): string {
  const version = readInstalledVersion(dataDir);
  return `loongsuite-pilot/${version} (${os.type()}; ${os.release()}; ${os.arch()}) ip/${LOCAL_IP}`;
}
