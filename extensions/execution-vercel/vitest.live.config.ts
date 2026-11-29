import { defineConfig } from 'vitest/config';

// The opt-in live Vercel suite (plan 08 Task 2.3). Never part of `pnpm test`: the root config
// matches `*.test.ts` only, and this file is `live.e2e.ts`. It skips itself unless
// ETHOS_LIVE_SANDBOX=vercel and VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID are all set.
// Run: ETHOS_LIVE_SANDBOX=vercel VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
//   pnpm --filter @ethosagent/execution-vercel test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real sandboxes: create, stop (with a snapshot) and resume take seconds each.
    testTimeout: 240_000,
    hookTimeout: 90_000,
  },
});
