// Contract-kit cases added by the sandbox closeout (plan sandbox-closeout T10), registered from
// conformance.ts. Three cases:
//   - `snapshot-delete-idempotent`: snapshot, `deleteSnapshot` twice (both resolve), then a create
//     `fromSnapshot` of the deleted ref rejects `snapshot_expired` or `not_found`.
//   - `egress-deny-honest`: pure. A plan that is `honoured` with a deny entry means the provider's
//     deny side (`egressDeny`, else `egress`) can express that entry's kind.
//   - `restore-applies-changed-egress`: create allowing only a decoy host, hibernate, restore allowing
//     the probe host. Either the restore rejects `unsupported`, or the new plan applies: the probe
//     host is reachable and the decoy is not.
// The negative controls are `__tests__/conformance-closeout-negative.test.ts`: the fake's faults
// `deleteSnapshotNoop` and `restoreKeepsEgress` fail cases 1 and 3, and `denyClaimProblem` fails on a
// hand-built plan that claims a deny the capabilities cannot make. Like conformance.ts, this file
// calls provider lifecycle methods directly by design (`__tests__/single-owner.test.ts`).

import {
  type EgressPlan,
  type SandboxCapabilities,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { ConformanceCase } from './conformance';
import { egressPlan, takesCidrs, takesHosts } from './egress';
import { collectExec } from './exec-stream';

export interface CloseoutProbe {
  blockedUrl: string;
  allowedHost: string;
  allowedUrl: string;
}

/** The hosts the fake's `curl` cases use when no live probe is given. */
export const FAKE_PROBE: CloseoutProbe = {
  blockedUrl: 'https://blocked.example.test/',
  allowedHost: 'allowed.example.test',
  allowedUrl: 'https://allowed.example.test/',
};

export type CloseoutCase = ConformanceCase;

export interface CloseoutEnv {
  make: () => SandboxProvider | Promise<SandboxProvider>;
  live: boolean;
  /** The provider has the fake's `curl`, so the egress restore case can run without a live probe. */
  fakeNetwork: boolean;
  probe?: CloseoutProbe;
  /** A fresh box spec, optionally with another egress plan. */
  spec: (egress?: EgressPlan) => SandboxSpec;
  fail: (name: string, msg: string) => never;
}

/**
 * Why `plan` over-claims, or `undefined`: a `honoured` plan whose `deny` carries `entry` while the
 * provider's deny side (`egressDeny`, else `egress`) cannot express that kind of entry.
 */
export function denyClaimProblem(
  plan: EgressPlan,
  caps: Pick<SandboxCapabilities, 'egress' | 'egressDeny'>,
  entry: string,
  kind: 'host' | 'cidr',
): string | undefined {
  if (!plan.honoured || !(plan.deny ?? []).includes(entry)) return undefined;
  const flag = caps.egressDeny ?? caps.egress;
  if (kind === 'host' ? takesHosts(flag) : takesCidrs(flag)) return undefined;
  return `a ${kind} deny of ${entry} was honoured (${plan.mode}) but the deny side is '${flag}'`;
}

const stopped = async (p: SandboxProvider, h: Parameters<SandboxProvider['destroy']>[0]) => {
  await p.destroy(h).catch(() => {
    // Cleanup is best effort; the case's own result is what counts.
  });
};

export function closeoutCases(env: CloseoutEnv): CloseoutCase[] {
  const fail = (name: string) => (msg: string) => env.fail(name, msg);
  const probe = env.probe ?? FAKE_PROBE;

  const snapshotDelete: CloseoutCase = {
    name: 'snapshot-delete-idempotent',
    when: (c, p) => c.snapshot && p?.snapshot !== undefined && p.deleteSnapshot !== undefined,
    run: async () => {
      const f = fail('snapshot-delete-idempotent');
      const p = await env.make();
      const snapshot = p.snapshot?.bind(p);
      const deleteSnapshot = p.deleteSnapshot?.bind(p);
      if (!snapshot || !deleteSnapshot) return f('the provider has no snapshot or deleteSnapshot');
      const h = await p.create(env.spec());
      try {
        const { snapshotRef } = await snapshot(h, null);
        await deleteSnapshot(snapshotRef);
        await deleteSnapshot(snapshotRef).catch((e: unknown) => {
          f(`a second deleteSnapshot threw: ${String(e)}`);
        });
        try {
          const again = await p.create({ ...env.spec(), fromSnapshot: snapshotRef });
          await stopped(p, again);
        } catch (e) {
          const code = e instanceof SandboxProviderError ? e.code : undefined;
          if (code === 'snapshot_expired' || code === 'not_found') return;
          f(`a create from a deleted snapshot failed with ${code ?? String(e)}`);
        }
        f('a create from a deleted snapshot succeeded');
      } finally {
        await stopped(p, h);
      }
    },
  };

  const denyHonest: CloseoutCase = {
    name: 'egress-deny-honest',
    when: () => true,
    run: async () => {
      const f = fail('egress-deny-honest');
      const caps = (await env.make()).capabilities;
      const checks = [
        { entry: 'deny.example', kind: 'host' as const, allow: 'allowed.example' },
        { entry: '203.0.113.0/24', kind: 'cidr' as const, allow: 'allowed.example' },
        // A deny hostname that sits under an allowed one: the plan must not claim a carve-out it cannot make.
        { entry: 'sub.allowed.example', kind: 'host' as const, allow: 'allowed.example' },
      ];
      for (const { entry, kind, allow } of checks) {
        for (const policy of [{ deny: [entry] }, { allow: [allow], deny: [entry] }]) {
          const problem = denyClaimProblem(egressPlan(policy, caps), caps, entry, kind);
          if (problem) f(problem);
        }
      }
    },
  };

  const restoreEgress: CloseoutCase = {
    name: 'restore-applies-changed-egress',
    when: (c) =>
      c.hibernate !== 'none' &&
      (c.egress === 'domain' || c.egress === 'cidr+domain') &&
      (env.live ? env.probe !== undefined : env.fakeNetwork),
    run: async () => {
      const f = fail('restore-applies-changed-egress');
      const p = await env.make();
      const decoy = new URL(probe.blockedUrl).hostname;
      const before: EgressPlan = { mode: 'allowHosts', hosts: [decoy], honoured: true };
      const after: EgressPlan = { mode: 'allowHosts', hosts: [probe.allowedHost], honoured: true };
      let h = await p.create(env.spec(before));
      try {
        h = (await p.hibernate(h, p.capabilities.hibernate === 'memory' ? 'memory' : 'filesystem'))
          .handle;
        try {
          h = (await p.restore(h, env.spec(after))).handle;
        } catch (e) {
          if (e instanceof SandboxProviderError && e.code === 'unsupported') return;
          f(`restore failed: ${String(e)}`);
        }
        const curl = (url: string) =>
          collectExec(p.exec(h, `curl -sS -m 10 -o /dev/null ${url}`, { env: {} }));
        if ((await curl(probe.allowedUrl)).code !== 0) {
          f(`${probe.allowedHost} was not reachable after a restore that allowed it`);
        }
        if ((await curl(probe.blockedUrl)).code === 0) {
          f(`${decoy} stayed reachable after a restore that no longer allowed it`);
        }
      } finally {
        await stopped(p, h);
      }
    },
  };

  return [snapshotDelete, denyHonest, restoreEgress];
}
