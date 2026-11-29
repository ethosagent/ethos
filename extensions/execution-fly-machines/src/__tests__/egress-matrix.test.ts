// Plan 08 Wave 2, fail-closed egress: every plan `egressPlan` can produce for this provider,
// against each config that changes the answer, ends in a create that RUNS or is REFUSED before
// any box exists. A provider never runs a plan it cannot enforce (the cloud metadata deny floor
// included) unless the operator opted in; narrower than asked (block-all) counts as enforced.
import { egressPlan, type NetworkPolicy } from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, silentLogger, specOf, TOKEN } from './helpers';
import { createMockFly } from './mock-fly';

const POLICIES: Record<string, NetworkPolicy | undefined> = {
  silent: undefined,
  open: { allow: ['*'] },
  hosts: { allow: ['github.com'] },
  cidrs: { allow: ['203.0.113.0/24'] },
  openHostDeny: { allow: ['*'], deny: ['evil.example'] },
};
type Outcome = 'run' | 'refuse';

async function outcome(
  provider: SandboxProvider,
  policy: NetworkPolicy | undefined,
  spec: (over: Partial<SandboxSpec>) => SandboxSpec,
): Promise<Outcome> {
  const egress = egressPlan(policy, provider.capabilities);
  try {
    await provider.create(spec({ egress }));
    return 'run';
  } catch (err) {
    if ((err as { code?: string }).code === 'unsupported') return 'refuse';
    throw err;
  }
}

function matrix(
  name: string,
  make: () => SandboxProvider,
  spec: (over: Partial<SandboxSpec>) => SandboxSpec,
  expected: Record<keyof typeof POLICIES, Outcome>,
): void {
  describe(name, () => {
    for (const [policy, want] of Object.entries(expected)) {
      it(`${policy} -> ${want}`, async () => {
        expect(await outcome(make(), POLICIES[policy], spec)).toBe(want);
      });
    }
  });
}

function over(config: Record<string, string>): SandboxProvider {
  return createFlyMachinesSandboxProvider(
    {
      config: { app: 'ethos-sandboxes', ...config },
      secrets: memorySecrets({ [FLY_API_TOKEN_REF]: TOKEN }),
      logger: silentLogger,
    },
    { client: createMockFly().factory },
  );
}

describe('Fly Machines egress matrix', () => {
  matrix('default (nothing is enforced)', () => over({}), specOf, {
    silent: 'refuse', // even block: Fly cannot enforce it
    open: 'refuse',
    hosts: 'refuse',
    cidrs: 'refuse',
    openHostDeny: 'refuse',
  });
  matrix('acceptUnfilteredEgress', () => over({ acceptUnfilteredEgress: 'true' }), specOf, {
    silent: 'run',
    open: 'run',
    hosts: 'run',
    cidrs: 'run',
    openHostDeny: 'run',
  });

  it('reports every plan honoured: false', () => {
    const caps = over({}).capabilities;
    for (const policy of Object.values(POLICIES)) {
      expect(egressPlan(policy, caps).honoured).toBe(false);
    }
  });
});
