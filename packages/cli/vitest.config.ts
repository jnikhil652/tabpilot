import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Local Vitest config so `pnpm --filter @tabpilot/cli test` resolves the
 * workspace protocol package straight from source, matching the root config.
 */
const protocolSrc = fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@tabpilot/protocol': protocolSrc,
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
