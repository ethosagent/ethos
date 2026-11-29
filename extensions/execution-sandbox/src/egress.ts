// Egress plan (plan 07 D15, plan 08 S9): the personality's `safety.network`
// mapped onto what one provider can enforce, then narrowed by the operator
// ceiling `execution.sandbox.egress.allow`. Fails safe exactly like docker
// (`resolveNetworkMode`, extensions/execution-docker/src/index.ts): anything
// the provider cannot honour becomes `block` with `honoured: false`. Pure.
// Pinned by `__tests__/egress.test.ts`.

import { isIP } from 'node:net';
import { CLOUD_METADATA_CIDRS, hostnameMatches } from '@ethosagent/safety-network';
import type { EgressPlan, PersonalityConfig, SandboxCapabilities } from '@ethosagent/types';

/** Cloud metadata endpoints (safety-network's floor as CIDRs), denied on every plan whatever the personality says. */
export const METADATA_DENY: readonly string[] = CLOUD_METADATA_CIDRS;

export type NetworkPolicy = NonNullable<NonNullable<PersonalityConfig['safety']>['network']>;

/** True for an IPv4/IPv6 address or CIDR (prefix within the family's width), false otherwise. */
export function isCidr(entry: string): boolean {
  const [addr = '', prefix, extra] = entry.split('/');
  const family = isIP(addr);
  if (family === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

function takesHosts(flag: SandboxCapabilities['egress']): boolean {
  return flag === 'domain' || flag === 'cidr+domain';
}

function takesCidrs(flag: SandboxCapabilities['egress']): boolean {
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
): EgressPlan {
  const cidrs = allow.filter(isCidr);
  const hosts = allow.filter((a) => !isCidr(a));
  if (hosts.length > 0 && !takesHosts(flag)) {
    return refuse(`provider egress '${flag}' cannot allow hostnames; blocking all egress`, deny);
  }
  if (cidrs.length > 0 && !takesCidrs(flag)) {
    return refuse(`provider egress '${flag}' cannot allow CIDRs; blocking all egress`, deny);
  }
  if (hosts.length > 0) {
    return {
      mode: 'allowHosts',
      hosts,
      ...(cidrs.length ? { cidrs } : {}),
      deny: withFloor(deny),
      honoured: true,
    };
  }
  return { mode: 'allowCidrs', cidrs, deny: withFloor(deny), honoured: true };
}

/**
 * The egress one box gets. `policy` is the personality's `safety.network`
 * (absent → block); `ceiling` is the operator allowlist, which may narrow an
 * allowlist and turn `open` into `allowHosts(ceiling)` but never widens one.
 */
export function egressPlan(
  policy: NetworkPolicy | undefined,
  capabilities: Pick<SandboxCapabilities, 'egress'>,
  ceiling?: readonly string[],
): EgressPlan {
  const flag = capabilities.egress;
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
    if (ceiling && !ceiling.includes('*')) return allowPlan(ceiling, flag, deny);
    const hostDeny = deny.filter((d) => !isCidr(d));
    const cidrDeny = deny.filter(isCidr);
    if (hostDeny.length > 0 && !takesHosts(flag)) {
      return refuse(`provider egress '${flag}' cannot deny hostnames; blocking all egress`, deny);
    }
    if (cidrDeny.length > 0 && !takesCidrs(flag)) {
      return refuse(`provider egress '${flag}' cannot deny CIDRs; blocking all egress`, deny);
    }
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
  return allowPlan(narrowed, flag, deny);
}
