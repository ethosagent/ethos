import { defineConfig } from 'vitest/config';

// The opt-in live Daytona suite (plan 08 Task 2.2). Never part of `pnpm test`: the root config
// matches `*.test.ts` only, and this file is `live.e2e.ts`. It skips itself unless
// ETHOS_LIVE_SANDBOX=daytona and DAYTONA_API_KEY are both set.
// Run: ETHOS_LIVE_SANDBOX=daytona DAYTONA_API_KEY=... pnpm --filter @ethosagent/execution-daytona test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real boxes: create, stop and start take seconds each.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
