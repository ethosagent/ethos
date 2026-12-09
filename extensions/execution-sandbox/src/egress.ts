// Egress plan (plan 07 D15, plan 08 S9): the personality's `safety.network`
// mapped onto what one provider can enforce, then narrowed by the operator
// ceiling `execution.sandbox.egress.allow`. Fails safe exactly like docker
// (`resolveNetworkMode`, extensions/execution-docker/src/index.ts): anything
// the provider cannot honour becomes `block` with `honoured: false`. Pure.
// Pinned by `__tests__/egress.test.ts`.
//
// The metadata floor is never re-opened by an allow entry: on a provider whose
// allow rules take precedence over its deny rules (E2B's `allowOut` over
// `denyOut` is one), an allowed CIDR that overlaps the floor
// (169.254.0.0/16, 0.0.0.0/0, ::/0, 100.64.0.0/10 ∋ 100.100.100.200) or a
// metadata hostname would reach cloud metadata. Such a plan is refused
// (block-all, `honoured: false`, the entry named), not trimmed: dropping
// 0.0.0.0/0 would silently turn "everything" into "almost nothing", and the
// refusal is the fail-safe shape this file already uses. Enforced by
// `floorBreach` in `allowPlan`; pinned by `__tests__/egress.test.ts` and the
// kit case `egress-floor-never-allowed` (src/conformance.ts).

import { isIP } from 'node:net';
import {
  CLOUD_METADATA_CIDRS,
  cidrOverlapsMetadata,
  hostnameMatches,
  isCloudMetadataHost,
} from '@ethosagent/safety-network';
import type { EgressPlan, PersonalityConfig, SandboxCapabilities } from '@ethosagent/types';

/** Cloud metadata endpoints (safety-network's floor as CIDRs), denied on every plan whatever the personality says. */
export const METADATA_DENY: readonly string[] = CLOUD_METADATA_CIDRS;

/**
 * The first `deny` entry beyond the metadata floor, or `undefined`. An allowlist-only provider
 * (E2B, Modal) cannot carve such an entry out of an allowed range, so its adapter refuses it by name.
 */
export function denyBeyondFloor(plan: EgressPlan): string | undefined {
  const floor = new Set(METADATA_DENY);
  return (plan.deny ?? []).find((d) => !floor.has(d));
}

export type NetworkPolicy = NonNullable<NonNullable<PersonalityConfig['safety']>['network']>;

/** True for an IPv4/IPv6 address or CIDR (prefix within the family's width), false otherwise. */
export function isCidr(entry: string): boolean {
  const [addr = '', prefix, extra] = entry.split('/');
  const family = isIP(addr);
  if (family === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * True when a CIDR (or bare IP) shares any address with the metadata floor, in any IPv4 or
 * IPv6 spelling: safety-network's `cidrOverlapsMetadata`, the one definition beside the floor.
 */
export { cidrOverlapsMetadata as overlapsMetadataFloor } from '@ethosagent/safety-network';

/** The first allow entry that would re-open the metadata floor, if any. */
function floorBreach(allow: readonly string[]): string | undefined {
  return allow.find((a) => (isCidr(a) ? cidrOverlapsMetadata(a) : isCloudMetadataHost(a)));
}

export function takesHosts(flag: SandboxCapabilities['egress']): boolean {
  return flag === 'domain' || flag === 'cidr+domain';
}

export function takesCidrs(flag: SandboxCapabilities['egress']): boolean {
  return flag === 'cidr' || flag === 'cidr+domain';
}

/**
 * Whether the ceiling admits an allow entry (`hostnameMatches`, safety-network). A `*.x`
 * entry is matched as `x`, and only a wildcard ceiling can admit it: `github.com` must not
 * let `*.github.com` through.
 */
export function hostMatchesCeiling(host: string, ceiling: readonly string[]): boolean {
  const wildcard = host.startsWith('*.');
  const base = wildcard ? host.slice(2) : host;
  return ceiling.some(
    (c) => (!wildcard || c === '*' || c.startsWith('*.')) && hostnameMatches(base, c),
  );
}

/** What the provider can deny: `egressDeny`, which reads as `egress` when absent. */
function denyFlag(
  caps: Pick<SandboxCapabilities, 'egress' | 'egressDeny'>,
): SandboxCapabilities['egress'] {
  return caps.egressDeny ?? caps.egress;
}

/** The first deny entry the provider's deny side cannot express, as a refusal reason. */
function denyShortfall(
  deny: readonly string[],
  flag: SandboxCapabilities['egress'],
): string | undefined {
  const host = deny.find((d) => !isCidr(d));
  if (host !== undefined && !takesHosts(flag)) {
    return `provider deny support '${flag}' cannot deny hostname '${host}'; blocking all egress`;
  }
  const cidr = deny.find(isCidr);
  if (cidr !== undefined && !takesCidrs(flag)) {
    return `provider deny support '${flag}' cannot deny CIDR '${cidr}'; blocking all egress`;
  }
  return undefined;
}

function withFloor(deny: readonly string[]): string[] {
  return [...new Set([...deny, ...METADATA_DENY])];
}

function refuse(reason: string, deny: readonly string[] = []): EgressPlan {
  return { mode: 'block', deny: withFloor(deny), honoured: false, reason };
}

/** Map an allowlist onto the provider, `honoured: false` when it cannot carry it. */
function allowPlan(
  allow: readonly string[],
  flag: SandboxCapabilities['egress'],
  deny: readonly string[],
  dFlag: SandboxCapabilities['egress'],
): EgressPlan {
  const breach = floorBreach(allow);
  if (breach !== undefined) {
    return refuse(
      `allow entry '${breach}' overlaps the cloud metadata floor, which an allow would re-open; blocking all egress`,
      deny,
    );
  }
  const cidrs = allow.filter(isCidr);
  const hosts = allow.filter((a) => !isCidr(a));
  if (hosts.length > 0 && !takesHosts(flag)) {
    return refuse(`provider egress '${flag}' cannot allow hostnames; blocking all egress`, deny);
  }
  if (cidrs.length > 0 && !takesCidrs(flag)) {
    return refuse(`provider egress '${flag}' cannot allow CIDRs; blocking all egress`, deny);
  }
  // Decision (b′): under an allowlist a hostname deny that no allow entry overlaps denies nothing
  // the allowlist did not already, so it is dropped (the floor stays). Any CIDR allow entry, any
  // overlap, and every CIDR deny keep the deny, which then needs deny-side support.
  const kept = cidrs.length > 0 ? deny : deny.filter((d) => isCidr(d) || overlapsAny(d, hosts));
  const shortfall = denyShortfall(kept, dFlag);
  if (shortfall !== undefined) return refuse(shortfall, kept);
  if (hosts.length > 0) {
    return {
      mode: 'allowHosts',
      hosts,
      ...(cidrs.length ? { cidrs } : {}),
      deny: withFloor(kept),
      honoured: true,
    };
  }
  return { mode: 'allowCidrs', cidrs, deny: withFloor(kept), honoured: true };
}

/** Whether a hostname deny and any allow host match each other in either direction (`*.` stripped). */
function overlapsAny(deny: string, allow: readonly string[]): boolean {
  const base = (h: string) => (h.startsWith('*.') ? h.slice(2) : h);
  return allow.some((a) => hostnameMatches(base(deny), a) || hostnameMatches(base(a), deny));
}

/**
 * The egress one box gets. `policy` is the personality's `safety.network`
 * (absent → block); `ceiling` is the operator allowlist, which may narrow an
 * allowlist and turn `open` into `allowHosts(ceiling)` but never widens one.
 */
export function egressPlan(
  policy: NetworkPolicy | undefined,
  capabilities: Pick<SandboxCapabilities, 'egress' | 'egressDeny'>,
  ceiling?: readonly string[],
): EgressPlan {
  const flag = capabilities.egress;
  const dFlag = denyFlag(capabilities);
  if (flag === 'none') {
    return refuse('provider has no egress control; it cannot enforce any network policy');
  }
  // No block → block (docker parity: `none`). A silent personality stays
  // blocked whatever the ceiling says (S9: the ceiling is not a default).
  if (!policy) return { mode: 'block', deny: withFloor([]), honoured: true };

  const deny = policy.deny ?? [];
  const allow = policy.allow;

  if (allow !== undefined && allow.length === 0) {
    return { mode: 'block', deny: withFloor(deny), honoured: true };
  }

  const open = allow === undefined || allow.includes('*');
  if (open) {
    if (ceiling && !ceiling.includes('*')) return allowPlan(ceiling, flag, deny, dFlag);
    // An open box is protected from cloud metadata only by a CIDR deny of the floor. A provider
    // that cannot deny CIDRs (`onoff`, `domain`) would leave it open while reporting the plan
    // honoured, so the plan fails closed instead (plan 08 Wave 3, the egressPlan honesty fix).
    if (!takesCidrs(dFlag)) {
      return refuse(
        `provider deny support '${dFlag}' cannot deny the cloud metadata floor on an open plan; blocking all egress`,
        deny,
      );
    }
    const shortfall = denyShortfall(deny, dFlag);
    if (shortfall !== undefined) return refuse(shortfall, deny);
    return { mode: 'open', deny: withFloor(deny), honoured: true };
  }

  const narrowed = ceiling
    ? allow.filter((a) => isCidr(a) || hostMatchesCeiling(a, ceiling))
    : allow;
  if (narrowed.length === 0) {
    return {
      mode: 'block',
      deny: withFloor(deny),
      honoured: true,
      reason: 'the operator ceiling execution.sandbox.egress.allow removed every allowed host',
    };
  }
  return allowPlan(narrowed, flag, deny, dFlag);
}

/** The `reason` that marks an owner opt-in open plan (`ownerOpenEgress`); `isOwnerOpenEgress` compares it. */
const OWNER_OPEN_REASON =
  'owner opt-in (workspace.network: open): the box has the default network, the cloud metadata floor is NOT enforced';

/**
 * G-MSN-WSNET (ADR 0017): the ONE named way to an open network on a provider that cannot deny the
 * metadata floor. `egressPlan` never returns it (`egress-owner-open.test.ts`), so no personality policy
 * or ceiling reaches it; only wiring's `workspace.network` decision for one mission's docker box does.
 * `honoured: false` because the floor is not enforced.
 */
export function ownerOpenEgress(): EgressPlan {
  return { mode: 'open', deny: [], honoured: false, reason: OWNER_OPEN_REASON };
}

/** True only for a plan `ownerOpenEgress` made: the docker provider maps this marker, and no other open plan, to the bridge. */
export function isOwnerOpenEgress(plan: EgressPlan): boolean {
  return (
    plan.mode === 'open' &&
    !plan.honoured &&
    (plan.deny ?? []).length === 0 &&
    plan.reason === OWNER_OPEN_REASON
  );
}

/**
 * Whether the operator opted a provider whose egress cannot be enforced into running anyway
 * (`execution.sandbox.providers.<name>.acceptUnfilteredEgress: true`; agentcore on a PUBLIC or VPC
 * interpreter, fly-machines always).
 */
export function acceptsUnfilteredEgress(
  config: Readonly<Record<string, string>> | undefined,
): boolean {
  return config?.acceptUnfilteredEgress === 'true';
}

/** What an adapter logs each time it runs a box under that opt-in (prefixed with its name). */
export const UNFILTERED_EGRESS_WARNING =
  'running with UNFILTERED egress (acceptUnfilteredEgress); no network policy or metadata floor is enforced';
