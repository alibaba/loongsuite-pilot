import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClientType } from '../../types/client-type.js';
import { writeJsonFile } from '../../utils/fs-utils.js';

export const CODEBUDDY_IDE_CLIENTS = [ClientType.CodeBuddyIde, ClientType.CodeBuddyIdeIntl] as const;
export type CodeBuddyIdeClient = (typeof CODEBUDDY_IDE_CLIENTS)[number];
export type CodeBuddyEdition = 'cn' | 'intl';

export function isCodeBuddyIde(value: unknown): value is CodeBuddyIdeClient {
  return value === ClientType.CodeBuddyIde || value === ClientType.CodeBuddyIdeIntl;
}

export const codeBuddyAppName = (client: CodeBuddyIdeClient) =>
  client === ClientType.CodeBuddyIdeIntl ? 'CodeBuddy' : 'CodeBuddy CN';
export const codeBuddyEdition = (client: CodeBuddyIdeClient): CodeBuddyEdition =>
  client === ClientType.CodeBuddyIdeIntl ? 'intl' : 'cn';

export function codeBuddyAppPaths(client: CodeBuddyIdeClient, home = os.homedir()): string[] {
  const name = `${codeBuddyAppName(client)}.app`;
  return [path.join('/Applications', name), path.join(home, 'Applications', name)];
}

export function codeBuddyAppData(client: CodeBuddyIdeClient, home = os.homedir()): string {
  return path.join(home, 'Library', 'Application Support', codeBuddyAppName(client));
}

export function hasCodeBuddyApp(client: CodeBuddyIdeClient): boolean {
  return codeBuddyAppPaths(client).some(candidate => existsSync(path.join(candidate, 'Contents', 'Info.plist')));
}

/** Historical indexes have the same producer label in both editions. Do not
 * take ownership of unlabelled records after another edition has used this home. */
export function canReadUnattributedCodeBuddyCnHistory(): boolean {
  return !hasCodeBuddyApp(ClientType.CodeBuddyIdeIntl)
    && !existsSync(path.join(codeBuddyAppData(ClientType.CodeBuddyIdeIntl), 'User'));
}

/** The shared command stays installed while either edition needs it. These
 * content-free gates survive a collector outage, allowing prompt recovery. */
export async function writeCodeBuddyHookRoutes(
  dataDir: string, routes: Readonly<Record<CodeBuddyEdition, boolean>>,
): Promise<void> {
  await writeJsonFile(path.join(dataDir, 'state', 'codebuddy-ide', 'routes.json'), { schema: 1, ...routes });
}
