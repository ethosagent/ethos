// Plan 08 Wave 2, fail-closed egress: every plan `egressPlan` can produce for this provider,
// against each config that changes the answer, ends in a create that RUNS or is REFUSED before
// any box exists. A provider never runs a plan it cannot enforce (the cloud metadata deny floor
// included) unless the operator opted in; narrower than asked (block-all) counts as enforced.
import { egressPlan, type NetworkPolicy } from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { agentcoreOver, specOf } from './helpers';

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

const ALL_REFUSED = {
  silent: 'refuse',
  open: 'refuse',
  hosts: 'refuse',
  cidrs: 'refuse',
  openHostDeny: 'refuse',
} as const;
const ALL_RUN = {
  silent: 'run',
  open: 'run',
  hosts: 'run',
  cidrs: 'run',
  openHostDeny: 'run',
} as const;

function over(config: Record<string, string>, mode: 'SANDBOX' | 'PUBLIC' | 'VPC') {
  const { provider, mock } = agentcoreOver({ config: { networkMode: mode, ...config } });
  mock.interpreter.mode = mode;
  return provider;
}

describe('AgentCore egress matrix', () => {
  matrix('SANDBOX', () => over({}, 'SANDBOX'), specOf, {
    silent: 'run',
    open: 'run', // runs narrower (no network), logged
    hosts: 'run', // egressPlan blocks it (egress 'onoff'): enforced block-all
    cidrs: 'run',
    openHostDeny: 'run',
  });
  matrix('PUBLIC', () => over({}, 'PUBLIC'), specOf, ALL_REFUSED);
  matrix('VPC', () => over({}, 'VPC'), specOf, ALL_REFUSED);
  matrix(
    'PUBLIC + acceptUnfilteredEgress',
    () => over({ acceptUnfilteredEgress: 'true' }, 'PUBLIC'),
    specOf,
    ALL_RUN,
  );
  matrix(
    'VPC + acceptUnfilteredEgress',
    () => over({ acceptUnfilteredEgress: 'true' }, 'VPC'),
    specOf,
    ALL_RUN,
  );
  matrix(
    'SANDBOX + acceptUnfilteredEgress (no effect)',
    () => over({ acceptUnfilteredEgress: 'true' }, 'SANDBOX'),
    specOf,
    { silent: 'run', open: 'run', hosts: 'run', cidrs: 'run', openHostDeny: 'run' },
  );

  it('PUBLIC and VPC report every plan honoured: false', () => {
    for (const mode of ['PUBLIC', 'VPC'] as const) {
      const caps = over({}, mode).capabilities;
      for (const policy of Object.values(POLICIES)) {
        expect(egressPlan(policy, caps).honoured).toBe(false);
      }
    }
  });
});
