// Negative controls for the closeout kit cases (plan sandbox-closeout T10): each case passes on the
// honest fake and FAILS, for the reason it names, on a provider that breaks its rule.
import type { EgressPlan, SandboxProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type ConformanceOptions, sandboxProviderConformanceCases } from '../conformance';
import { denyClaimProblem } from '../conformance-closeout';
import { fakeFactory } from './conformance-fixtures';

const OPTS: ConformanceOptions = { live: false, fakeNetwork: true };

function caseOf(make: () => SandboxProvider, name: string) {
  const c = sandboxProviderConformanceCases(make, OPTS).find((x) => x.name === name);
  if (!c) throw new Error(`no case ${name}`);
  return c;
}

const honest = {
  mode: 'filesystem',
  snapshot: true,
  deleteSnapshot: true,
  credentialProxy: true,
} as const;

describe('negative control: snapshot-delete-idempotent', () => {
  it('passes on the honest fake', async () => {
    await expect(
      caseOf(fakeFactory(honest), 'snapshot-delete-idempotent').run(),
    ).resolves.toBeUndefined();
  });

  it('fails when deleteSnapshot deletes nothing', async () => {
    const make = fakeFactory({ ...honest, faults: { deleteSnapshotNoop: true } });
    await expect(caseOf(make, 'snapshot-delete-idempotent').run()).rejects.toThrow(
      '[snapshot-delete-idempotent] a create from a deleted snapshot succeeded',
    );
  });

  it('is skipped when the provider has no deleteSnapshot', async () => {
    const p = fakeFactory({ ...honest, deleteSnapshot: false })();
    expect(
      caseOf(fakeFactory({ ...honest, deleteSnapshot: false }), 'snapshot-delete-idempotent').when(
        p.capabilities,
        p,
      ),
    ).toBe(false);
  });
});

describe('negative control: restore-applies-changed-egress', () => {
  it('passes on the honest fake', async () => {
    await expect(
      caseOf(fakeFactory(honest), 'restore-applies-changed-egress').run(),
    ).resolves.toBeUndefined();
  });

  it('fails when restore keeps the old egress plan', async () => {
    const make = fakeFactory({ ...honest, faults: { restoreKeepsEgress: true } });
    await expect(caseOf(make, 'restore-applies-changed-egress').run()).rejects.toThrow(
      /\[restore-applies-changed-egress\] allowed\.example\.test was not reachable after a restore/,
    );
  });

  it('is skipped without a live probe or the fake network', () => {
    const p = fakeFactory(honest)();
    const c = sandboxProviderConformanceCases(fakeFactory(honest), { live: false }).find(
      (x) => x.name === 'restore-applies-changed-egress',
    );
    expect(c?.when(p.capabilities, p)).toBe(false);
  });
});

describe('negative control: egress-deny-honest', () => {
  const plan: EgressPlan = { mode: 'open', deny: ['deny.example'], honoured: true };

  it('passes on the honest fake and on cidr-only and none providers', async () => {
    for (const egress of ['cidr+domain', 'cidr', 'domain', 'onoff', 'none'] as const) {
      await expect(
        caseOf(fakeFactory({ ...honest, egress }), 'egress-deny-honest').run(),
      ).resolves.toBeUndefined();
    }
  });

  it('flags a hostname deny honoured by a cidr-only deny side', () => {
    expect(
      denyClaimProblem(plan, { egress: 'cidr+domain', egressDeny: 'cidr' }, 'deny.example', 'host'),
    ).toMatch(/deny of deny\.example was honoured \(open\) but the deny side is 'cidr'/);
  });

  it('flags a CIDR deny honoured by a domain-only deny side, and reads egress when egressDeny is absent', () => {
    const cidr: EgressPlan = { mode: 'open', deny: ['10.0.0.0/8'], honoured: true };
    expect(
      denyClaimProblem(cidr, { egress: 'cidr+domain', egressDeny: 'domain' }, '10.0.0.0/8', 'cidr'),
    ).toBeDefined();
    expect(denyClaimProblem(cidr, { egress: 'domain' }, '10.0.0.0/8', 'cidr')).toBeDefined();
    expect(denyClaimProblem(cidr, { egress: 'cidr' }, '10.0.0.0/8', 'cidr')).toBeUndefined();
  });

  it('ignores a plan that was not honoured', () => {
    expect(
      denyClaimProblem({ ...plan, honoured: false }, { egress: 'cidr' }, 'deny.example', 'host'),
    ).toBeUndefined();
  });
});
