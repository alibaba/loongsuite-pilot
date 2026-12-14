export function publishQoderWakeup(payload: Record<string, unknown>, options: {
  dataDir: string;
  agentId: 'qoder' | 'qoder-cn';
  userIdentity?: unknown;
  repositoryScoped?: boolean;
  appDatabase?: boolean;
}): boolean;
