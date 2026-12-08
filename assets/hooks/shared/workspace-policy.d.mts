export declare function validateExcludedWorkspaces(value: unknown): string[];
export declare function validateIncludedRepositories(value: unknown): string[] | undefined;
export declare function repositoryScopeSupportsAgent(agent: string): boolean;
export declare class WorkspacePolicy {
  constructor(excluded?: string[], stateDirectory?: string, includedRepositories?: string[]);
  readonly enabled: boolean;
  readonly repositoryEnabled: boolean;
  excludes(directory: string): boolean;
  allows(record: Record<string, unknown>, fallbackAgent?: string): boolean;
  resolveRepository(record: Record<string, unknown>, fallbackAgent?: string):
    { key: string; root: string; domain: string; repo: string } | undefined;
  filter<T extends Record<string, unknown>>(records: T[], agent?: string): T[];
}
