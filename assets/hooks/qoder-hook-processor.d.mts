export function buildLlmBoundaries(progress: unknown[], content: unknown[]): unknown[];
export function buildEventsFromBoundaries(boundaries: unknown[], content: unknown[], rows: unknown[],
  turnId: string, sessionId: string, agentId: string, config: Record<string, unknown>, cwd?: string,
  contextWindowBeforeTurn?: number | null): Record<string, unknown>[];
