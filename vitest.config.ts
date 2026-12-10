import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const ciWorkers = Math.max(1, Math.ceil(availableParallelism() / 2));

export default defineConfig({
  define: {
    '__INTERNAL_BUILD__': 'false',
    '__PROPRIETARY_BUILD__': 'false',
  },
  test: {
    globals: true,
    environment: 'node',
    globalSetup: ['tests/helpers/trace-context-global-setup.ts', 'tests/helpers/isolated-home-global-setup.ts'],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.mjs'],
    coverage: {
      provider: 'v8',
      include: [
        'src/inputs/**',
        'src/checkpoints/**',
        'src/normalization/**',
        'src/flushers/**',
        'src/core/**',
      ],
      exclude: [
        'src/inputs/base/base-cli-forwarder.ts',
        'src/inputs/base/base-sqlite-input.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
      reporter: ['text', 'lcov'],
    },
    testTimeout: 15_000,
    // Shared self-hosted runners oversubscribe their node; the default worker
    // count starves timing-sensitive tests there. vitest 1 defaults the
    // minimum to every thread, so both bounds have to be set.
    maxWorkers: process.env.CI ? ciWorkers : undefined,
    minWorkers: process.env.CI ? ciWorkers : undefined,
    server: {
      deps: {
        // node: builtins（如 node:sqlite）应直接透传，不进 vite transform
        external: [/^node:/],
      },
    },
  },
});
