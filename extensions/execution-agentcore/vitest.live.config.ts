import { defineConfig } from 'vitest/config';

// The opt-in live AgentCore suite (plan 08 Task 2.4). Never part of `pnpm test`: the root config
// matches `*.test.ts` only, and this file is `live.e2e.ts`. It skips itself unless
// ETHOS_LIVE_SANDBOX=agentcore, ETHOS_LIVE_AGENTCORE_REGION and the AWS key pair are set.
// Run: ETHOS_LIVE_SANDBOX=agentcore ETHOS_LIVE_AGENTCORE_REGION=us-east-1 \
//   ETHOS_LIVE_AGENTCORE_ACCESS_KEY_ID=... ETHOS_LIVE_AGENTCORE_SECRET_ACCESS_KEY=... \
//   pnpm --filter @ethosagent/execution-agentcore test:live
export default defineConfig({
  test: {
    include: ['src/__tests__/live.e2e.ts'],
    // Real sessions: start and stop take seconds each.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
