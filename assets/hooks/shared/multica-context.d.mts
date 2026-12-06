interface PipelineFile {
  pipeline?: { enabled?: boolean; multica?: { enabled?: boolean; mode?: string } };
  fileCollection?: { enabled?: boolean };
}

export function resolvePipelineActivation(
  file: PipelineFile | null | undefined,
  env: NodeJS.ProcessEnv,
  warnInvalidMode?: () => void,
): {
  enabled: boolean;
  multica: { enabled: boolean; mode: 'on' | 'off'; discoverLocalSources?: true };
};

export function multicaTaskAttributes(env: NodeJS.ProcessEnv, maxLength: number): Record<string, string>;
