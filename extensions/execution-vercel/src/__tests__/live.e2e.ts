// The live Vercel suite (plan 08 Task 2.3): the contract kit with `live: true` (egress cases
// included) against real Vercel Sandbox, plus restore timings and the U rows the research left
// open. Opt-in only: skipped unless ETHOS_LIVE_SANDBOX=vercel and VERCEL_TOKEN, VERCEL_TEAM_ID
// and VERCEL_PROJECT_ID are set, and never matched by the root vitest glob (`*.test.ts`).
// Costs real money.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import { createVercelSandboxProvider, VERCEL_TOKEN_REF } from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

const token = process.env.VERCEL_TOKEN ?? '';
const teamId = process.env.VERCEL_TEAM_ID ?? '';
const projectId = process.env.VERCEL_PROJECT_ID ?? '';
const enabled =
  process.env.ETHOS_LIVE_SANDBOX === 'vercel' && token !== '' && teamId !== '' && projectId !== '';
const plan = process.env.ETHOS_LIVE_VERCEL_PLAN === 'pro' ? 'pro' : 'hobby';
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
  createVercelSandboxProvider({
    config: { teamId, projectId, plan },
    secrets: memorySecrets({ [VERCEL_TOKEN_REF]: token }),
    logger: silentLogger,
  });

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    {
      live: true,
      egressProbe: {
        blockedUrl: 'https://example.com',
        allowedHost: 'github.com',
        allowedUrl: 'https://github.com',
      },
      ...(proxy ? { proxy } : {}),
    },
    'vercel live',
  );

  describe('vercel live: the research U rows', () => {
    it('hibernate, restore, files and the metadata floor on an open plan', async () => {
      const provider = makeProvider();
      const spec = specOf({
        tags: { 'ethos.deployment': `live-${Date.now()}` },
        egress: { mode: 'open', deny: ['169.254.0.0/16', 'fd00:ec2::254/128'], honoured: true },
      });
      const h = await provider.create(spec);
      try {
        // U: writeFiles creates parent directories.
        await provider.writeFile(h, '/workspace/deep/dir/a.txt', new TextEncoder().encode('x'));
        // U: the floor is denied on an `open` plan and a normal address is still reachable.
        const meta = await collectExec(
          provider.exec(h, 'curl -sS -m 5 -o /dev/null http://169.254.169.254/', { env: {} }),
        );
        expect(meta.code).not.toBe(0);
        const open = await collectExec(
          provider.exec(h, 'curl -sS -m 10 -o /dev/null https://example.com', { env: {} }),
        );
        expect(open.code).toBe(0);
        const hib = await provider.hibernate(h, 'filesystem');
        expect(hib.performed).toBe('filesystem');
        const res = await provider.restore(hib.handle, spec);
        expect(res.handle.providerId).toBe(h.providerId);
        expect(
          new TextDecoder().decode(
            await provider.readFile(res.handle, '/workspace/deep/dir/a.txt'),
          ),
        ).toBe('x');
      } finally {
        await provider.destroy(h);
      }
    });

    it('restore timings (p50/p95 over 5)', async () => {
      const provider = makeProvider();
      const spec = specOf({ tags: { 'ethos.deployment': `live-${Date.now()}` } });
      const h = await provider.create(spec);
      const timings: number[] = [];
      try {
        for (let i = 0; i < 5; i++) {
          const hib = await provider.hibernate(h, 'filesystem');
          const t0 = performance.now();
          await provider.restore(hib.handle, spec);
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
        `vercel restore filesystem: p50 ${pct(0.5).toFixed(0)} ms, p95 ${pct(0.95).toFixed(0)} ms\n`,
      );
      expect(timings).toHaveLength(5);
    });
  });
} else {
  describe('vercel live', () => {
    it.skip('set ETHOS_LIVE_SANDBOX=vercel, VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID', () =>
      undefined);
  });
}
