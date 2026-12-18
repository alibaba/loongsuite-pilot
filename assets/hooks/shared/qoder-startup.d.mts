export interface QoderStartupPhase {
  step: string;
  start: number;
  end: number;
  status: 'resolved' | 'rejected';
}

export const startupPhases: ReadonlyMap<string, { name: string; parent?: string }>;
export function parseQoderStartup(log: string, sessionId: string, pid: number, runStart: number): QoderStartupPhase[];
export function readQoderStartup(transcript: string, sessionId: string, configDir?: string): QoderStartupPhase[];
