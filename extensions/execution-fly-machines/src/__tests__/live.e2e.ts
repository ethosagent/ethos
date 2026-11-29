// The live Fly Machines suite (plan 08 Task 2.5 Step 4): the contract kit with `live: true`
// against the real Machines API, plus the exec spike that decides whether this adapter may be
// offered in Settings (flip `FLY_MACHINES_MANIFEST.offeredInSettings` only after it passes).
// Opt-in only: skipped unless ETHOS_LIVE_SANDBOX=fly-machines, FLY_API_TOKEN and
// ETHOS_LIVE_FLY_APP are set, and never matched by the root vitest glob (`*.test.ts`). Costs
// real money (a machine and a volume per case); every box is destroyed afterwards.
//
// The spike also prints what the docs leave open (research file, "Unknowns"): exec timeout
// behaviour, dotted metadata keys, and whether a suspend/start kept the boot id.
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, silentLogger, specOf } from './helpers';

// Host env is read here, in a test, and handed to the adapter as vault entries and config.
const token = process.env.FLY_API_TOKEN ?? '';
const app = process.env.ETHOS_LIVE_FLY_APP ?? '';
const region = process.env.ETHOS_LIVE_FLY_REGION;
const image = process.env.ETHOS_LIVE_FLY_IMAGE;
const enabled = process.env.ETHOS_LIVE_SANDBOX === 'fly-machines' && token !== '' && app !== '';

const makeProvider = () =>
  createFlyMachinesSandboxProvider(
    {
      // Fly filters no egress, so every create needs the operator opt-in (`assertEgress`, src/map.ts).
      config: {
        app,
        acceptUnfilteredEgress: 'true',
        ...(region ? { region } : {}),
        ...(image ? { image } : {}),
      },
      secrets: memorySecrets({ [FLY_API_TOKEN_REF]: token }),
      logger: silentLogger,
    },
    // The global fetch, injected here and nowhere in the adapter.
    { fetch: (url, init) => fetch(url, init) },
  );

async function drain(it: AsyncIterable<{ stream: string; data?: string; code?: number }>) {
  let out = '';
  let code: number | undefined;
  for await (const c of it) {
    if (c.stream === 'stdout') out += c.data ?? '';
    if (c.stream === 'exit') code = c.code;
  }
  return { out, code };
}

if (enabled) {
  runSandboxProviderConformance(
    makeProvider,
    { live: true, spec: { template: 'default' } },
    'fly-machines live',
  );

  describe('fly-machines live exec spike (Task 2.5 Step 4)', () => {
    it('exec: cwd, per-call env, stdin, exit codes, stderr, files, tag round trip', async () => {
      const provider = makeProvider();
      const spec = specOf({ tags: { 'ethos.deployment': `live-${Date.now()}` } });
      const h = await provider.create(spec);
      try {
        const a = await drain(
          provider.exec(h, 'pwd; echo "v=$ETHOS_SPIKE"; cat; exit 7', {
            env: { ETHOS_SPIKE: 'one' },
            stdin: 'from-stdin',
          }),
        );
        expect(a.out).toContain('/workspace');
        expect(a.out).toContain('v=one');
        expect(a.out).toContain('from-stdin');
        expect(a.code).toBe(7);

        await provider.writeFile(h, 'spike/blob.bin', new Uint8Array([0, 1, 2, 254, 255]));
        expect([...(await provider.readFile(h, 'spike/blob.bin'))]).toEqual([0, 1, 2, 254, 255]);

        const listed = await provider.list({
          'ethos.deployment': spec.tags['ethos.deployment'] ?? '',
        });
        expect(listed.map((b) => b.handle.providerId)).toContain(h.providerId);
        const missing = await drain(provider.exec(h, 'ls /nonexistent-ethos-path', { env: {} }));
        process.stdout.write(`fly exec spike: nonzero exit code ${missing.code}\n`);

        // What happens past the exec timeout is undocumented: report it, do not assert it.
        const t0 = performance.now();
        const timed = await drain(
          provider.exec(h, 'sleep 5; echo done', { env: {}, timeoutMs: 2000 }),
        ).then(
          (r) => `result ${JSON.stringify(r)}`,
          (e: unknown) => `threw ${String(e)}`,
        );
        process.stdout.write(
          `fly exec spike: 2 s timeout on a 5 s command -> ${timed} after ${(performance.now() - t0).toFixed(0)} ms\n`,
        );
      } finally {
        await provider.destroy(h);
      }
    });

    it('memory hibernate and restore: processes survive or the downgrade is reported', async () => {
      const provider = makeProvider();
      const spec = specOf({ tags: { 'ethos.deployment': `live-${Date.now()}` } });
      const h = await provider.create(spec);
      try {
        await drain(provider.exec(h, 'echo kept > spike.txt; (sleep 9999 &) ; true', { env: {} }));
        const hib = await provider.hibernate(h, 'memory');
        const t0 = performance.now();
        const res = await provider.restore(hib.handle, spec);
        const ms = performance.now() - t0;
        const ps = await drain(provider.exec(res.handle, 'cat spike.txt; ps', { env: {} }));
        expect(ps.out).toContain('kept');
        process.stdout.write(
          `fly restore: performed ${hib.performed}, processesPreserved ${res.processesPreserved}, ${ms.toFixed(0)} ms, sleep survived ${ps.out.includes('sleep 9999')}\n`,
        );
        // The adapter's claim must match what the box shows.
        expect(res.processesPreserved).toBe(ps.out.includes('sleep 9999'));
      } finally {
        await provider.destroy(h);
      }
    });
  });
} else {
  describe.skip('fly-machines live (set ETHOS_LIVE_SANDBOX=fly-machines, FLY_API_TOKEN, ETHOS_LIVE_FLY_APP)', () => {
    it('skipped', () => undefined);
  });
}
