// The live Daytona suite (plan 08 Task 2.2): the contract kit with `live: true` (egress cases
// included) against real Daytona, plus restore timings for the PR. Opt-in only: skipped unless
// ETHOS_LIVE_SANDBOX=daytona and DAYTONA_API_KEY are set, and never matched by the root vitest glob
// (`*.test.ts`). Costs real money. ETHOS_LIVE_DAYTONA_HIBERNATE=memory runs it against a linux-vm
// snapshot (set `template` to that snapshot's name in ETHOS_LIVE_DAYTONA_TEMPLATE).
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { describe, expect, it } from 'vitest';
import { createDaytonaSandboxProvider, DAYTONA_API_KEY_REF } from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

const key = process.env.DAYTONA_API_KEY ?? '';
const enabled = process.env.ETHOS_LIVE_SANDBOX === 'daytona' && key !== '';
const memory = process.env.ETHOS_LIVE_DAYTONA_HIBERNATE === 'memory';
const template = process.env.ETHOS_LIVE_DAYTONA_TEMPLATE ?? 'default';

const makeProvider = () =>
  createDaytonaSandboxProvider({
    config: memory ? { hibernate: 'memory' } : {},
    secrets: memorySecrets({ [DAYTONA_API_KEY_REF]: key }),
    logger: silentLogger,
  });

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    {
      live: true,
      spec: { template },
      egressProbe: {
        blockedUrl: 'https://example.com',
        allowedHost: 'github.com',
        allowedUrl: 'https://github.com',
      },
    },
    `daytona live (${memory ? 'pause' : 'stop'})`,
  );

  describe('daytona live restore timings', () => {
    it('restores (p50/p95 over 5)', async () => {
      const provider = makeProvider();
      const spec = specOf({ template, tags: { 'ethos.deployment': `live-${Date.now()}` } });
      const h = await provider.create(spec);
      const timings: number[] = [];
      try {
        for (let i = 0; i < 5; i++) {
          await provider.hibernate(h, memory ? 'memory' : 'filesystem');
          const t0 = performance.now();
          await provider.restore(h, spec);
          timings.push(performance.now() - t0);
        }
      } finally {
        await provider.destroy(h);
      }
      const pct = (xs: number[], p: number) =>
        [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? 0;
      process.stdout.write(
        `daytona restore ${memory ? 'memory' : 'filesystem'}: p50 ${pct(timings, 0.5).toFixed(0)} ms, p95 ${pct(timings, 0.95).toFixed(0)} ms\n`,
      );
      expect(timings).toHaveLength(5);
    });
  });
} else {
  describe.skip('daytona live (set ETHOS_LIVE_SANDBOX=daytona and DAYTONA_API_KEY)', () => {
    it('skipped', () => undefined);
  });
}
