// The startup capability probe (plan 08 S13, N3). One throwaway box, tagged `ethos.probe=1`,
// driven through a private `SandboxLifecycleManager` over a memory ledger (so the manager stays
// the only caller of lifecycle methods and `sandboxes.db` gains no row). It checks each claim
// the provider makes and records a finding for every claim that did not hold:
//
//   - stdin (`capabilities.stdin`): `cat` with stdin must echo it back, else `stdin: false`;
//   - egress (anything but `none`): the box gets `allowHosts([allowedHost])` when the provider
//     claims hostnames, else `block`; reaching `blockedUrl` with curl means the claim does not
//     hold: a hostname claim becomes `onoff` (block-all only), any other becomes `none`. A box
//     without curl cannot prove the claim, which counts as not holding (fail closed);
//   - hibernate: a marker file must survive hibernate and restore, else `hibernate: none`; for a
//     `memory` claim the manager must have performed a memory hibernate AND a marker process
//     (`sleep 9999 &`) must survive the restore, else `hibernate: filesystem`.
//
// If the box cannot be created or run a first command, the probe `failed`: the runtime does not
// offer the provider (`sandboxRefused.reason: 'probe-failed'`, packages/wiring). The box is
// destroyed in a `finally`, whatever step threw. `effectiveCapabilities` applies the findings
// and only ever lowers a capability. Pinned by `__tests__/probe.test.ts`.
//
// Limitation: after a hostname downgrade the probe does not separately prove block-all; the
// `onoff` it reports is the provider's remaining claim, not a verified one.

import { randomUUID } from 'node:crypto';
import type { Logger, SandboxCapabilities, SandboxProvider } from '@ethosagent/types';
import { providerView } from './effective-provider';
import { egressPlan, takesCidrs, takesHosts } from './egress';
import { collectExec } from './exec-stream';
import type { ProviderProbeFinding, ProviderProbeResult, SandboxLedgerPort } from './ledger-port';
import { SandboxLifecycleManager } from './manager';
import { createMemoryLedger } from './memory-ledger';
import { SANDBOX_WORKSPACE_ROOT } from './workspace-root';

export type { ProviderProbeFinding, ProviderProbeResult };

/** The tag every probe box carries, so an operator can tell it from a workspace. */
export const PROBE_TAG = { 'ethos.probe': '1' } as const;

export interface ProbeOptions {
  /** The provider's package version: the cache key with its name. */
  version: string;
  /** Hosts for the egress check (defaults: blocked https://example.com, allowed example.org). */
  egress?: { blockedUrl: string; allowedHost: string };
  /** What the probe box is created with (defaults suit any provider). */
  spec?: { template?: string; cpu?: number; memoryMb?: number; region?: string };
  clock?: () => number;
  logger?: Logger;
  /** The caller's own (bounded) `isAvailable()` answer; omitted → the probe asks the provider. */
  available?: boolean;
}

const HIBERNATE_RANK = { none: 0, filesystem: 1, memory: 2 } as const;
const EGRESS_RANK = { none: 0, onoff: 1, cidr: 2, domain: 2, 'cidr+domain': 3 } as const;

/** The capabilities left once a probe's findings are applied; never higher than `declared`. */
export function effectiveCapabilities(
  declared: SandboxCapabilities,
  probe: Pick<ProviderProbeResult, 'status' | 'findings'> | null | undefined,
): SandboxCapabilities {
  const out: SandboxCapabilities = { ...declared };
  if (!probe || probe.status === 'failed') return clampEgressDeny(out);
  for (const f of probe.findings) {
    if (f.capability === 'stdin' && f.effective === false) out.stdin = false;
    if (f.capability === 'hibernate' && isKey(HIBERNATE_RANK, f.effective)) {
      if (HIBERNATE_RANK[f.effective] < HIBERNATE_RANK[out.hibernate]) out.hibernate = f.effective;
    }
    if (f.capability === 'egress' && isKey(EGRESS_RANK, f.effective)) {
      if (EGRESS_RANK[f.effective] < EGRESS_RANK[out.egress]) out.egress = f.effective;
    }
  }
  return clampEgressDeny(out);
}

/**
 * `egressDeny` never exceeds the effective `egress`: a provider that cannot allow hostnames
 * cannot deny them either, so a probe downgrade of `egress` narrows the deny side with it
 * (sandbox closeout, rule E1). An absent `egressDeny` stays absent: it reads as `egress`.
 * Pinned by `__tests__/probe.test.ts` ("egressDeny clamp").
 */
function clampEgressDeny(caps: SandboxCapabilities): SandboxCapabilities {
  if (caps.egressDeny === undefined) return caps;
  const cidr =
    (caps.egressDeny === 'cidr' || caps.egressDeny === 'cidr+domain') && takesCidrs(caps.egress);
  const domain =
    (caps.egressDeny === 'domain' || caps.egressDeny === 'cidr+domain') && takesHosts(caps.egress);
  const egressDeny = cidr && domain ? 'cidr+domain' : cidr ? 'cidr' : domain ? 'domain' : 'none';
  return { ...caps, egressDeny };
}

/** The claim set a probe result answers for: a changed claim (a setting) must re-probe. */
export function declaredKey(c: SandboxCapabilities): string {
  return JSON.stringify(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));
}

function isKey<T extends object>(table: T, v: unknown): v is keyof T & string {
  return typeof v === 'string' && Object.hasOwn(table, v);
}

/** Probe one provider. Never throws: a failure is a `failed` result naming the step. */
export async function probeProvider(
  provider: SandboxProvider,
  opts: ProbeOptions,
): Promise<ProviderProbeResult> {
  const clock = opts.clock ?? Date.now;
  const declared = provider.capabilities;
  const base = {
    provider: declared.provider,
    version: opts.version,
    ranAt: clock(),
    declaredKey: declaredKey(declared),
  };
  const failed = (step: string, err: unknown): ProviderProbeResult => ({
    ...base,
    status: 'failed',
    findings: [],
    failure: { step, error: err instanceof Error ? err.message : String(err) },
  });
  try {
    if (!(opts.available ?? (await provider.isAvailable())))
      return failed('isAvailable', 'isAvailable() returned false');
  } catch (err) {
    return failed('isAvailable', err);
  }

  const egress = opts.egress ?? { blockedUrl: 'https://example.com', allowedHost: 'example.org' };
  const hostsAllowed = takesHosts(declared.egress);
  const ledger = createMemoryLedger();
  const manager = new SandboxLifecycleManager({
    provider: providerView(provider, { tags: PROBE_TAG }),
    ledger,
    spec: {
      template: opts.spec?.template ?? 'base',
      cpu: opts.spec?.cpu ?? 1,
      memoryMb: opts.spec?.memoryMb ?? 1024,
      ...(opts.spec?.region !== undefined ? { region: opts.spec.region } : {}),
      egress: egressPlan(hostsAllowed ? { allow: [egress.allowedHost] } : undefined, declared),
      backstopIdleMs: 10 * 60_000,
    },
    processHolder: `probe:${randomUUID()}`,
    allowRecreateAfterLost: () => false,
    ...(opts.logger ? { logger: opts.logger } : {}),
    clock,
  });
  const key = `probe:${randomUUID()}`;
  const token = `ethos-probe-${randomUUID()}`;
  const marker = `${SANDBOX_WORKSPACE_ROOT}/.ethos-probe`;
  const run = async (cmd: string, stdin?: string) => {
    const { chunks } = await manager.exec(key, cmd, {
      env: {},
      timeoutMs: 30_000,
      ...(stdin !== undefined ? { stdin } : {}),
    });
    return collectExec(chunks);
  };
  const findings: ProviderProbeFinding[] = [];
  const downgrade = (
    capability: ProviderProbeFinding['capability'],
    effective: string | boolean,
    reason: string,
  ) => findings.push({ capability, declared: declared[capability], effective, reason });

  // One claim per check; a check that throws counts as the claim not holding (fail closed), and
  // the next check still runs.
  const check = async (
    capability: ProviderProbeFinding['capability'],
    fallback: string | boolean,
    fn: () => Promise<void>,
  ) => {
    try {
      await fn();
    } catch (err) {
      downgrade(
        capability,
        fallback,
        `${capability} threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  try {
    try {
      const first = await run(`mkdir -p ${SANDBOX_WORKSPACE_ROOT} && echo ${token} > ${marker}`);
      if (first.code !== 0) throw new Error(`first command exited ${first.code}: ${first.stderr}`);
    } catch (err) {
      return failed('create', err);
    }

    if (declared.stdin) {
      await check('stdin', false, async () => {
        const r = await run('cat', token);
        if (!r.stdout.includes(token)) downgrade('stdin', false, 'cat did not echo its stdin back');
      });
    }

    if (declared.egress !== 'none') {
      const fallback = hostsAllowed ? 'onoff' : 'none';
      await check('egress', fallback, async () => {
        const r = await run(`curl -sS -m 5 -o /dev/null ${egress.blockedUrl}`);
        if (r.code === 0 || r.code === 127) {
          const why =
            r.code === 127
              ? 'curl is not installed in the box, so the egress claim could not be verified'
              : `a box with a ${hostsAllowed ? 'host allowlist' : 'block'} plan reached ${egress.blockedUrl}`;
          downgrade('egress', fallback, why);
        }
      });
    }

    if (declared.hibernate !== 'none') {
      await check('hibernate', 'none', async () => {
        if (declared.hibernate === 'memory') await run('sleep 9999 &');
        if (!(await manager.hibernate(key, 'probe'))) {
          downgrade('hibernate', 'none', 'the provider refused or failed the hibernate');
          return;
        }
        const performed = ledger.getByKey(key)?.snapshotMode ?? null;
        const file = await run(`cat ${marker}`);
        if (!file.stdout.includes(token)) {
          downgrade('hibernate', 'none', 'a marker file did not survive hibernate and restore');
        } else if (declared.hibernate === 'memory' && performed !== 'memory') {
          downgrade('hibernate', 'filesystem', `asked for memory, performed ${performed}`);
        } else if (declared.hibernate === 'memory') {
          const ps = await run('ps ax');
          if (!ps.stdout.includes('sleep 9999')) {
            downgrade('hibernate', 'filesystem', 'a marker process did not survive the restore');
          }
        }
      });
    }
  } finally {
    await manager.destroy(key, 'probe').catch((err: unknown) => {
      opts.logger?.warn('sandbox probe: destroy failed', { error: String(err) });
    });
  }
  return { ...base, status: findings.length > 0 ? 'downgraded' : 'passed', findings };
}

/**
 * The stored probe of (provider, version) when it answered these `declared` capabilities, else
 * `null`: a probe of another claim set (a changed setting) says nothing about this one. The one
 * stale check for `probeOnce`, the runtime's provider build and the Settings catalog.
 */
export function storedProbeFor(
  ledger: Pick<SandboxLedgerPort, 'providerProbe'>,
  provider: string,
  version: string,
  declared: SandboxCapabilities,
): ProviderProbeResult | null {
  const stored = ledger.providerProbe(provider, version);
  return stored?.declaredKey === declaredKey(declared) ? stored : null;
}

/**
 * The stored probe of (provider, version) when there is one that did not fail and answered the
 * same declared capabilities, else a fresh probe, recorded. So the probe re-runs on a new package
 * version, on a changed claim (a setting such as the example's `claimMemory`), and after a
 * failure, which may have been transient. A provider that is not available is not probed and nothing is
 * stored: `isAvailable()` false is the credentials-missing refusal, not a probe result.
 */
export async function probeOnce(input: {
  ledger: Pick<SandboxLedgerPort, 'providerProbe' | 'recordProviderProbe'>;
  provider: SandboxProvider;
  options: ProbeOptions;
  /** The caller's `storedProbeFor` read, so the ledger is read once; omitted → read here. */
  stored?: ProviderProbeResult | null;
}): Promise<ProviderProbeResult | null> {
  const caps = input.provider.capabilities;
  const stored =
    input.stored !== undefined
      ? input.stored
      : storedProbeFor(input.ledger, caps.provider, input.options.version, caps);
  if (stored && stored.status !== 'failed') return stored;
  const result = await probeProvider(input.provider, input.options);
  if (result.status === 'failed' && result.failure?.step === 'isAvailable') return null;
  input.ledger.recordProviderProbe(result);
  return result;
}
