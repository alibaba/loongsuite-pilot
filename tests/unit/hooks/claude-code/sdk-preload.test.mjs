import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test.each(['claude-code-sdk-preload.cjs', 'claude-code-fetch-intercept.mjs'])(
  'legacy --preload path %s still resolves and never modifies the runtime', file => {
    const code = readFileSync(new URL('../../../../assets/hooks/' + file, import.meta.url), 'utf8');
    const fetch = () => {};
    const FetchSession = class {};
    const context = { fetch, Bun: { FetchSession } };
    runInNewContext(code, context);
    expect(context.fetch).toBe(fetch);
    expect(context.Bun.FetchSession).toBe(FetchSession);
  },
);
