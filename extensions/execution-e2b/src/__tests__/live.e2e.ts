// The live E2B suite (plan 08 Task 1.1): the contract kit with `live: true`
// (egress cases included) against real E2B, plus restore timings for the PR.
// Opt-in only: skipped unless ETHOS_LIVE_SANDBOX=e2b and E2B_API_KEY are set,
// and never matched by the root vitest glob (`*.test.ts`). Costs real money.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { describe, expect, it } from 'vitest';
import { createE2BSandboxProvider, E2B_API_KEY_REF } from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

const key = process.env.E2B_API_KEY ?? '';
const enabled = process.env.ETHOS_LIVE_SANDBOX === 'e2b' && key !== '';
const domain = process.env.ETHOS_LIVE_E2B_DOMAIN;
// `proxy-secret-never-inside` (plan 08 Wave 4) needs two hosts that echo request headers at
// `echoPath` (e.g. an httpbin-style `/headers`); without them the case skips.
const proxyAllowed = process.env.ETHOS_LIVE_PROXY_ALLOWED_HOST;
const proxyOther = process.env.ETHOS_LIVE_PROXY_OTHER_HOST;
const proxy =
  proxyAllowed && proxyOther
    ? {
        allowedHost: proxyAllowed,
        otherHost: proxyOther,
        echoPath: process.env.ETHOS_LIVE_PROXY_ECHO_PATH ?? '/headers',
      }
    : undefined;

const makeProvider = () =>
  createE2BSandboxProvider({
    config: domain ? { domain } : {},
    secrets: memorySecrets({ [E2B_API_KEY_REF]: key }),
    logger: silentLogger,
  });

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    {
      live: true,
      spec: { template: 'base' },
      egressProbe: {
        blockedUrl: 'https://example.com',
        allowedHost: 'github.com',
        allowedUrl: 'https://github.com',
      },
      ...(proxy ? { proxy } : {}),
    },
    'e2b live',
  );

  describe('e2b live restore timings', () => {
    it('memory and filesystem restores (p50/p95 over 5 each)', async () => {
      const provider = makeProvider();
      const spec = specOf({ tags: { 'ethos.deployment': `live-${Date.now()}` } });
      const h = await provider.create(spec);
      const timings: Record<'memory' | 'filesystem', number[]> = { memory: [], filesystem: [] };
      try {
        for (const mode of ['memory', 'filesystem'] as const) {
          for (let i = 0; i < 5; i++) {
            await provider.hibernate(h, mode);
            const t0 = performance.now();
            await provider.restore(h, spec);
            timings[mode].push(performance.now() - t0);
          }
        }
      } finally {
        await provider.destroy(h);
      }
      const pct = (xs: number[], p: number) =>
        [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? 0;
      for (const mode of ['memory', 'filesystem'] as const) {
        const xs = timings[mode];
        process.stdout.write(
          `e2b restore ${mode}: p50 ${pct(xs, 0.5).toFixed(0)} ms, p95 ${pct(xs, 0.95).toFixed(0)} ms\n`,
        );
        expect(xs).toHaveLength(5);
      }
    });
  });
} else {
  describe.skip('e2b live (set ETHOS_LIVE_SANDBOX=e2b and E2B_API_KEY)', () => {
    it('skipped', () => undefined);
  });
}
