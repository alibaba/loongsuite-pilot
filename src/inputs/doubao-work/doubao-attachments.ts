export const MAX_DOUBAO_ATTACHMENTS = 32;

/** Only explicit display names belong in Input, never a path or download URL. */
export function doubaoAttachmentNames(values: Iterable<unknown>): string[] {
  const names = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 255) continue;
    const name = value.trim();
    if (!name || name === '.' || name === '..' || /^[a-z]:/i.test(name) || /[\\/\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) continue;
    names.add(name);
    if (names.size >= MAX_DOUBAO_ATTACHMENTS) break;
  }
  return [...names];
}

export function doubaoUserInput(text: string, names: readonly string[] = []) {
  return [{ role: 'user' as const, parts: [
    ...names.map(name => ({ type: 'text', content: `附件：${name}` })),
    { type: 'text', content: text },
  ] }];
}
