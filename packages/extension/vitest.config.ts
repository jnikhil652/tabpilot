import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Package-local Vitest config so `pnpm --filter @tabpilot/extension test` works
 * without a prior protocol build: the workspace package resolves to source, the
 * same way the root config does.
 *
 * Tests opt into JSDOM per file with `// @vitest-environment jsdom`.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@tabpilot/protocol': fileURLToPath(
        new URL('../protocol/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
});
