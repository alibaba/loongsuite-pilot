export const DSH_PRESET = 'agent.dsh.preset';

// DSH stores the selected preset as an opaque registry ID.
// Reject malformed identities instead of truncating or coalescing distinct names.
export function isDshPreset(value: unknown): value is string {
  return isDshPresetLabel(value) && value.length <= 512;
}

// Masking can expand a valid raw ID before log projection.
export function isDshPresetLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && !/[\u0000-\u001f\u007f]/u.test(value);
}
