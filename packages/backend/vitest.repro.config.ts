import { defineConfig } from 'vitest/config';

/**
 * Repro-only config for branch `chore/sandbox-findings-repro` (not for merge).
 *
 * The repro tests are EXPECTED TO FAIL on current main. They are kept out of
 * `vitest.unit.config.ts` so `pnpm test:unit` (and the pre-push hook) stay green.
 *
 * Run: pnpm --filter @bugspotter/backend exec vitest run --config vitest.repro.config.ts
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/integrations/repro-*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks',
    setupFiles: ['./tests/setup-unit-env.ts'],
  },
});
