import { defineConfig } from 'vitest/config';

// The opt-in live Modal suite (plan 08 Task 2.1). Never part of `pnpm test`: the root config
// matches `*.test.ts` only, and this file is `live.e2e.ts`. It skips itself unless
// ETHOS_LIVE_SANDBOX=modal, MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are all set.
// Run: ETHOS_LIVE_SANDBOX=modal MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=... \
//        pnpm --filter @ethosagent/execution-modal test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real boxes: create (first image build), snapshot and restore take seconds to minutes.
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
});
