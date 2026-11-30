// Negative controls for the contract kit (plan 08 S6, Task 0.9): each case is
// run against a deliberately broken provider or seeder and must FAIL, for the
// reason it names. The same case passes against the honest fake (the control
// of the control), so a failure here is the break, not the harness.
import type { SandboxProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type ConformanceOptions,
  SandboxConformanceError,
  sandboxProviderConformanceCases,
} from '../conformance';
import { createFakeSandboxProvider } from '../testing';
import { fakeFactory, remotes, SEED_TOKEN, seedFixture } from './conformance-fixtures';

function caseOf(
  make: () => SandboxProvider,
  name: string,
  opts: ConformanceOptions = { live: false },
) {
  const c = sandboxProviderConformanceCases(make, opts).find((x) => x.name === name);
  if (!c) throw new Error(`no case ${name}`);
  return c;
}

describe('negative control: seed-no-credential-persists', () => {
  const make = fakeFactory({ mode: 'filesystem', snapshot: true });

  it('passes with the shipped seeder', async () => {
    await expect(
      caseOf(make, 'seed-no-credential-persists', { live: false, seed: seedFixture() }).run(),
    ).resolves.toBeUndefined();
  });

  it('fails when the seeder puts the token in the clone URL', async () => {
    const broken = seedFixture({
      commands: {
        clone: ({ url, depth, dir }) =>
          `git clone --depth ${depth} -- ${url.replace('https://', `https://x-access-token:${SEED_TOKEN}@`)} ${dir}`,
      },
    });
    const err = await caseOf(make, 'seed-no-credential-persists', { live: false, seed: broken })
      .run()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxConformanceError);
    // The token is on disk in .git/config: check (b) catches it first.
    expect(String((err as Error).message)).toMatch(
      /\[seed-no-credential-persists\] \(b\) the token is in the workspace filesystem: \/workspace\/repo\/\.git\/config/,
    );
  });
});

describe('negative control: performed-mode-is-honest', () => {
  it('passes for the honest filesystem fake', async () => {
    await expect(
      caseOf(fakeFactory({ mode: 'filesystem' }), 'performed-mode-is-honest').run(),
    ).resolves.toBeUndefined();
  });

  it("fails for a provider that reports performed: 'memory' from a filesystem hibernate", async () => {
    const liar = (): SandboxProvider => {
      const inner = createFakeSandboxProvider({ mode: 'filesystem', gitRemotes: remotes() });
      return {
        ...inner,
        hibernate: async (h, mode) => ({
          ...(await inner.hibernate(h, mode)),
          performed: 'memory' as const,
        }),
      };
    };
    const err = await caseOf(liar, 'performed-mode-is-honest')
      .run()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxConformanceError);
    expect(String((err as Error).message)).toBe(
      '[performed-mode-is-honest] a filesystem hibernate performed memory',
    );
  });
});

describe('negative control: create-carries-no-secrets', () => {
  it('passes for the fake', async () => {
    await expect(
      caseOf(fakeFactory({ mode: 'memory' }), 'create-carries-no-secrets').run(),
    ).resolves.toBeUndefined();
  });

  it('fails for a provider whose create reads an env key from the spec', async () => {
    const reader = (): SandboxProvider => {
      const inner = createFakeSandboxProvider({ mode: 'memory' });
      return {
        ...inner,
        create: (spec, signal) => {
          const leaked = (spec as unknown as Record<string, unknown>).env;
          void leaked;
          return inner.create(spec, signal);
        },
      };
    };
    const err = await caseOf(reader, 'create-carries-no-secrets')
      .run()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxConformanceError);
    expect(String((err as Error).message)).toBe(
      '[create-carries-no-secrets] the provider read spec.env at create/restore',
    );
  });
});

describe('negative control: proxy-secret-never-inside', () => {
  it('passes for the honest proxying fake', async () => {
    await expect(
      caseOf(
        fakeFactory({ mode: 'filesystem', credentialProxy: true }),
        'proxy-secret-never-inside',
      ).run(),
    ).resolves.toBeUndefined();
  });

  it('fails step 3 for a bind that also writes the value into the box env', async () => {
    const leaky = fakeFactory({
      mode: 'filesystem',
      credentialProxy: true,
      faults: { proxyLeaksEnv: true },
    });
    const err = await caseOf(leaky, 'proxy-secret-never-inside')
      .run()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxConformanceError);
    expect(String((err as Error).message)).toContain('(3) the value is in the box env');
  });

  it('fails step 6 for a proxy that ignores the rule hosts', async () => {
    const sloppy = fakeFactory({
      mode: 'filesystem',
      credentialProxy: true,
      faults: { proxyIgnoresHosts: true },
    });
    const err = await caseOf(sloppy, 'proxy-secret-never-inside')
      .run()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxConformanceError);
    expect(String((err as Error).message)).toContain('(6) other.example.test received');
  });
});
