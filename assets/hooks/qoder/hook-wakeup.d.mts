export function isQoderModelKey(value: unknown): value is string;
export function qoderModelLabel(value: unknown): string | undefined;

export interface QoderAppNotice {
  key: string;
  sessionId: string;
  inode: number;
  observedSize: number;
  requestSetId: string;
  cwd?: string;
  event: 'UserPromptSubmit';
  appDatabase: true;
  desktop?: true;
}

export function publishQoderWakeup(payload: Record<string, unknown>, options: {
  dataDir: string;
  agentId: 'qoder' | 'qoder-cn';
  userIdentity?: unknown;
  repositoryScoped?: boolean;
  appDatabase?: boolean;
  onAppCapacity?: (notice: QoderAppNotice) => void;
}): boolean;
