import { defineConfig } from 'vitest/config';

// The opt-in live E2B suite (plan 08 Task 1.1). Never part of `pnpm test`: the
// root config matches `*.test.ts` only, and this file is `live.e2e.ts`. It
// skips itself unless ETHOS_LIVE_SANDBOX=e2b and E2B_API_KEY are both set.
// Run: ETHOS_LIVE_SANDBOX=e2b E2B_API_KEY=... pnpm --filter @ethosagent/execution-e2b test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real boxes: create, pause and resume take seconds each.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
