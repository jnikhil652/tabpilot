import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Root Vitest config.
 *
 * Tests live next to the package they cover (`packages/<name>/test/**\/*.test.ts`) or in
 * the cross-process E2E suite (`e2e/**\/*.test.ts`). Workspace packages are resolved
 * straight from source so a test run never needs a prior `pnpm build`.
 */
const protocolSrc = fileURLToPath(new URL('./packages/protocol/src/index.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@tabpilot/protocol': protocolSrc,
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'e2e/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
    globals: false,
    reporters: ['default'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
