// G-MSN-WSNET (ADR 0017): `ownerOpenEgress` is the ONE named way to an open network on a provider that cannot
// deny the cloud metadata floor. `egressPlan` itself never produces it, so no personality policy reaches it.
import type { SandboxCapabilities } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { egressPlan, isOwnerOpenEgress, ownerOpenEgress } from '../egress';

const flags: SandboxCapabilities['egress'][] = ['none', 'onoff', 'cidr', 'domain', 'cidr+domain'];

describe('ownerOpenEgress', () => {
  it('is an open plan with no deny that says it is not honoured and why', () => {
    const p = ownerOpenEgress();
    expect(p).toMatchObject({ mode: 'open', honoured: false });
    expect(p.deny ?? []).toEqual([]);
    expect(p.reason).toMatch(/owner/);
    expect(isOwnerOpenEgress(p)).toBe(true);
  });

  it('is recognised only by its own marker, not by shape', () => {
    expect(isOwnerOpenEgress({ mode: 'open', honoured: true })).toBe(false);
    expect(isOwnerOpenEgress({ mode: 'open', honoured: false })).toBe(false);
    expect(isOwnerOpenEgress({ ...ownerOpenEgress(), deny: ['169.254.169.254/32'] })).toBe(false);
    expect(isOwnerOpenEgress({ mode: 'block', honoured: true })).toBe(false);
  });

  it.each(flags)(
    'egressPlan never yields it on %s, with or without a policy or ceiling',
    (flag) => {
      const caps = { egress: flag };
      for (const policy of [undefined, { allow: ['*'] }, { allow: ['a.com'] }, { allow: [] }]) {
        for (const ceiling of [undefined, ['*'], ['a.com']]) {
          expect(isOwnerOpenEgress(egressPlan(policy, caps, ceiling))).toBe(false);
        }
      }
    },
  );

  it('an open policy on an onoff provider still refuses (the metadata floor is not loosened)', () => {
    const p = egressPlan({ allow: ['*'] }, { egress: 'onoff' });
    expect(p).toMatchObject({ mode: 'block', honoured: false });
    expect(p.reason).toMatch(/metadata/);
  });
});
