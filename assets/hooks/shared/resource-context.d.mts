export const DEFAULT_RESOURCE_ENV_FIELD_MAP: Record<string, string>;
export const INVOCATION_SESSION_ID_FIELD: string;
export const INVOCATION_USER_ID_FIELD: string;
export const INVOCATION_SPAN_KEYS: string;
export function taskAttributes(fields: unknown): Record<string, string | string[]>;
export function parseSpanAttributesFromEnv(
  env?: NodeJS.ProcessEnv,
  opts?: { agentId?: string; envName?: string; allowInvocationIdentity?: boolean; allowInvocationUserId?: boolean; allowTaskAttributes?: boolean },
): Record<string, string | string[]>;
export function collectResourceAttributesFromEnv(
  env?: NodeJS.ProcessEnv,
  opts?: { agentId?: string; fieldMap?: Record<string, string> },
): Record<string, string>;
export function agentBaseFieldPatch(
  attributes?: Record<string, string>, opts?: { nameField?: string },
): Record<string, string>;
