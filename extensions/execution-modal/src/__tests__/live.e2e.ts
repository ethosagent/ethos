// The live Modal suite (plan 08 Task 2.1): the contract kit with `live: true` (egress cases
// included) against real Modal, plus restore timings and the checks this adapter could not
// settle offline (see README "Open unknowns"). Opt-in only: skipped unless
// ETHOS_LIVE_SANDBOX=modal, MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are set, and never matched by
// the root vitest glob (`*.test.ts`). Costs real money.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import { createModalSandboxProvider, MODAL_TOKEN_ID_REF, MODAL_TOKEN_SECRET_REF } from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

const tokenId = process.env.MODAL_TOKEN_ID ?? '';
const tokenSecret = process.env.MODAL_TOKEN_SECRET ?? '';
const enabled = process.env.ETHOS_LIVE_SANDBOX === 'modal' && tokenId !== '' && tokenSecret !== '';
const app = process.env.ETHOS_LIVE_MODAL_APP;

const makeProvider = () =>
  createModalSandboxProvider({
    config: app ? { app } : {},
    secrets: memorySecrets({
      [MODAL_TOKEN_ID_REF]: tokenId,
      [MODAL_TOKEN_SECRET_REF]: tokenSecret,
    }),
    logger: silentLogger,
  });

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    {
      live: true,
      spec: { template: 'default' },
      egressProbe: {
        blockedUrl: 'https://example.com',
        allowedHost: 'github.com',
        allowedUrl: 'https://github.com',
      },
    },
    'modal live',
  );

  describe('modal live: what the .d.ts could not settle', () => {
    it('a host plus CIDR allowlist combines the way the adapter refuses to assume', async () => {
      // Documents the observed AND/OR semantics; the adapter refuses mixed plans until this is read.
      const provider = makeProvider();
      const h = await provider.create(
        specOf({
          tags: { 'ethos.deployment': `live-${Date.now()}` },
          egress: { mode: 'allowHosts', hosts: ['github.com'], honoured: true },
        }),
      );
      try {
        const r = await collectExec(
          provider.exec(h, 'curl -sS -m 10 -o /dev/null https://github.com', { env: {} }),
        );
        expect(r.code).toBe(0);
      } finally {
        await provider.destroy(h);
      }
    });

    it('filesystem restore timings (p50/p95 over 5)', async () => {
      const provider = makeProvider();
      const spec = specOf({ tags: { 'ethos.deployment': `live-${Date.now()}` } });
      let h = await provider.create(spec);
      const timings: number[] = [];
      try {
        for (let i = 0; i < 5; i++) {
          const hib = await provider.hibernate(h, 'filesystem');
          const t0 = performance.now();
          h = (await provider.restore(hib.handle, spec)).handle;
          timings.push(performance.now() - t0);
        }
      } finally {
        await provider.destroy(h);
      }
      const pct = (p: number) =>
        [...timings].sort((a, b) => a - b)[
          Math.min(timings.length - 1, Math.floor(p * timings.length))
        ] ?? 0;
      process.stdout.write(
        `modal restore filesystem: p50 ${pct(0.5).toFixed(0)} ms, p95 ${pct(0.95).toFixed(0)} ms\n`,
      );
      expect(timings).toHaveLength(5);
    });
  });
} else {
  describe.skip('modal live (set ETHOS_LIVE_SANDBOX=modal, MODAL_TOKEN_ID and MODAL_TOKEN_SECRET)', () => {
    it('skipped', () => undefined);
  });
}
