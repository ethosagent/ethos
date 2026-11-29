import { defineConfig } from 'vitest/config';

// The opt-in live Fly Machines suite and exec spike (plan 08 Task 2.5 Step 4). Never part of
// `pnpm test`: the root config matches `*.test.ts` only, and this file is `live.e2e.ts`. It skips
// itself unless ETHOS_LIVE_SANDBOX=fly-machines, FLY_API_TOKEN and ETHOS_LIVE_FLY_APP are set.
// Run: ETHOS_LIVE_SANDBOX=fly-machines FLY_API_TOKEN=... ETHOS_LIVE_FLY_APP=... \
//   pnpm --filter @ethosagent/execution-fly-machines test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real machines and volumes: create, suspend and start take seconds each.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
