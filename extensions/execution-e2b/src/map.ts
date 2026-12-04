// Pure mappings between the provider port and the E2B SDK (plan 08 Task 1.1).
// Every SDK name used here was read from the pinned `e2b@2.64.0`
// dist/index.d.ts; line numbers are in the README and the plan's research
// table.

import { denyBeyondFloor, isCidr, rulesByHost } from '@ethosagent/execution-sandbox';
import {
  type CredentialProxyRule,
  type EgressPlan,
  type HibernateMode,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { SandboxNetworkRules, SandboxNetworkUpdate, SnapshotMode } from 'e2b';
import type { E2BCreateOpts } from './client-like';
import { ErrorShapeSchema } from './schemas';

/** The SDK's `ALL_TRAFFIC` (d.ts:10962), repeated so this module never loads the SDK. */
export const E2B_ALL_TRAFFIC = '0.0.0.0/0';

/** The deployment's template placeholder when none is configured (compose-sandbox.ts). */
const DEPLOYMENT_DEFAULT_TEMPLATE = 'default';

/** The longest a box runs between pauses on E2B Pro (`SandboxOpts.timeoutMs`, d.ts:10274). */
const E2B_MAX_RUN_MS = 86_400_000;

/**
 * What E2B and this adapter can do. `snapshot` is `createSnapshot` (d.ts:11927) used as a
 * create source; `fork` (d.ts:11744) and `getHost` (d.ts:11814) exist in the SDK but are not
 * implemented here, so `fork` and `ports` say no. `updateNetwork` (d.ts:10673) is used only to
 * bind the credential proxy and to re-apply egress on restore (`networkUpdateFor`), not to change
 * egress live (`egressLive: false`).
 * `credentialProxy`: E2B's egress proxy injects headers per host (`SandboxNetworkRules`,
 * d.ts:9728), HTTPS only; unverified until a `test:live` run (`E2B_LIVE_VERIFIED`).
 * No per-sandbox region exists in `SandboxOpts`: a pin is honoured only on an endpoint the
 * operator vouches for (`providers.e2b.domain`, plan 08 D12).
 */
export function e2bCapabilities(opts: { domain: boolean }): SandboxCapabilities {
  return {
    provider: 'e2b',
    hibernate: 'memory',
    resumeIdentity: 'same',
    snapshotTtlMs: null,
    snapshot: true,
    egress: 'cidr+domain',
    egressDeny: 'cidr',
    egressLive: false,
    stdin: true,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: opts.domain ? 'operator' : 'unpinnable',
    selfHosted: opts.domain,
    maxSessionMs: E2B_MAX_RUN_MS,
    idleBackstop: 'pause',
    credentialProxy: true,
  };
}

/**
 * `denyOut` takes CIDRs only (d.ts:3198: "Domain names are not supported for deny rules"), which
 * `e2bCapabilities` says as `egressDeny: 'cidr'`; `egressPlan` therefore never lets a hostname
 * deny through. This is the second wall (rule E1): a hostname that arrives anyway throws
 * `unsupported` rather than being dropped. Pinned by `__tests__/map.test.ts`.
 */
function denyOutFor(deny: readonly string[]): string[] {
  const host = deny.find((d) => !isCidr(d));
  if (host !== undefined) {
    throw new SandboxProviderError(
      'unsupported',
      false,
      `E2B cannot deny the hostname '${host}' (deny rules take CIDRs only)`,
    );
  }
  return [...deny];
}

/**
 * The allowlist and its deny entries. E2B lets an allowed entry beat a denied one (d.ts:9928), so
 * under an allowlist the only deny is `denyOut: [ALL_TRAFFIC]`; a user deny entry beyond the
 * metadata floor (which `egressPlan` keeps off every allowed entry, `floorBreach`) could overlap
 * an allowed CIDR or host and silently not apply. It is refused here rather than dropped, as
 * Modal does (execution-modal/src/map.ts `networkFor`). Pinned by `__tests__/map.test.ts`.
 */
function assertNoCarvedDeny(plan: EgressPlan): void {
  const extra = denyBeyondFloor(plan);
  if (extra !== undefined) {
    throw new SandboxProviderError(
      'unsupported',
      false,
      `E2B cannot enforce the deny entry '${extra}' under an allowlist (an allowed entry beats a denied one, so it cannot be carved out)`,
    );
  }
}

/**
 * The egress plan as `SandboxOpts` network fields (d.ts:9853). Allowed entries win over
 * denied ones on E2B, so an allowlist is `allowOut` plus `denyOut: [ALL_TRAFFIC]` (the
 * SDK's own example, d.ts:9928). An allowlist with no entries blocks everything.
 */
export function networkFor(
  plan: EgressPlan,
): Pick<E2BCreateOpts, 'allowInternetAccess' | 'network'> {
  if (plan.mode === 'open') {
    return plan.deny && plan.deny.length > 0 ? { network: { denyOut: denyOutFor(plan.deny) } } : {};
  }
  // Both allow modes carry hosts and CIDRs (`egressPlan` keeps mixed entries): E2B `allowOut` takes
  // either kind, so dropping one would narrow egress silently (rule E1).
  const allow = [...(plan.hosts ?? []), ...(plan.cidrs ?? [])];
  if (allow.length === 0) return { allowInternetAccess: false };
  assertNoCarvedDeny(plan);
  return { network: { allowOut: [...allow], denyOut: [E2B_ALL_TRAFFIC] } };
}

/**
 * The egress plan plus credential-proxy rules as one `updateNetwork` payload
 * (`SandboxNetworkUpdate`, d.ts:10023). The update REPLACES the whole config (d.ts:11843), so
 * the plan's allow/deny is rebuilt here exactly as `networkFor` builds it at create. A rule host
 * must also appear in `allowOut` (d.ts:9724-9727): on an `open` plan the rule hosts are listed
 * there (open already allows them, so nothing widens); on an allowlist they are already allowed
 * (`proxyHostsAllowed`, execution-sandbox credential-proxy.ts) and are listed exactly. A `block`
 * plan has no allowOut a rule could ride on: refused. `[]` rules clear every header rule.
 */
export function networkUpdateFor(
  plan: EgressPlan,
  rules: readonly CredentialProxyRule[],
): SandboxNetworkUpdate {
  const byHost = rulesByHost(rules);
  const ruleHosts = Object.keys(byHost);
  const ruleSet: SandboxNetworkRules = Object.fromEntries(
    Object.entries(byHost).map(([host, headers]) => [host, [{ transform: { headers } }]]),
  );
  const withRules = ruleHosts.length > 0 ? { rules: ruleSet } : {};
  if (plan.mode === 'open') {
    return {
      ...(ruleHosts.length > 0 ? { allowOut: ruleHosts } : {}),
      ...(plan.deny && plan.deny.length > 0 ? { denyOut: denyOutFor(plan.deny) } : {}),
      ...withRules,
    };
  }
  // Both allow modes carry hosts and CIDRs (`egressPlan` keeps mixed entries): E2B `allowOut` takes
  // either kind, so dropping one would narrow egress silently (rule E1).
  const allow = [...(plan.hosts ?? []), ...(plan.cidrs ?? [])];
  if (allow.length === 0) {
    if (ruleHosts.length > 0) {
      throw new SandboxProviderError(
        'unsupported',
        false,
        `E2B cannot proxy credentials for ${ruleHosts.join(', ')} on a box whose egress is blocked`,
      );
    }
    return { denyOut: [E2B_ALL_TRAFFIC] };
  }
  assertNoCarvedDeny(plan);
  return {
    allowOut: [...new Set([...allow, ...ruleHosts])],
    denyOut: [E2B_ALL_TRAFFIC],
    ...withRules,
  };
}

/** `memory` is the SDK's `full` snapshot (`SnapshotMode`, d.ts:10105). */
export function pauseModeFor(mode: HibernateMode): SnapshotMode {
  return mode === 'memory' ? 'full' : 'filesystem';
}

/**
 * `Sandbox.create` options for a spec. Never an `envs` key: a secret reaches a box only
 * through one command's env (plan 07 D8). Template precedence: a seed snapshot, then
 * `providers.e2b.template`, then the deployment template; the deployment's `default`
 * placeholder leaves the SDK default (`base`, d.ts:10254). A region pin without a vouched
 * endpoint is refused here, before any call.
 */
export function createOptsFor(
  spec: SandboxSpec,
  cfg: { template?: string; domain?: string },
): E2BCreateOpts {
  if (spec.region !== undefined && cfg.domain === undefined) {
    throw new SandboxProviderError(
      'region',
      false,
      `E2B cannot pin a sandbox to region '${spec.region}'; set execution.sandbox.providers.e2b.domain to an endpoint in that region, or clear execution.sandbox.region`,
    );
  }
  const template =
    spec.fromSnapshot ??
    cfg.template ??
    (spec.template === DEPLOYMENT_DEFAULT_TEMPLATE ? undefined : spec.template);
  return {
    ...(template !== undefined ? { template } : {}),
    metadata: { ...spec.tags },
    timeoutMs: spec.backstopIdleMs,
    cpuCount: spec.cpu,
    // Pause, never kill, at the backstop; never resume on inbound traffic behind the manager.
    lifecycle: { onTimeout: 'pause', autoResume: false },
    ...networkFor(spec.egress),
  };
}

const BY_NAME: Record<string, [SandboxProviderError['code'], boolean]> = {
  ServiceBusyError: ['busy', true],
  RateLimitError: ['quota', true],
  AuthenticationError: ['auth', false],
  SandboxNotFoundError: ['not_found', false],
  NotFoundError: ['not_found', false],
  FileNotFoundError: ['not_found', false],
  SandboxNotRunningError: ['not_found', false],
  SandboxUnreachableError: ['unavailable', true],
  TimeoutError: ['unavailable', true],
};

const BY_STATUS: Record<number, [SandboxProviderError['code'], boolean]> = {
  401: ['auth', false],
  403: ['auth', false],
  404: ['not_found', false],
  429: ['quota', true],
  503: ['busy', true],
};

/** An SDK failure as the port's typed error, by the SDK's error class name, then HTTP status. */
export function toProviderError(err: unknown): SandboxProviderError {
  if (err instanceof SandboxProviderError) return err;
  const shape = ErrorShapeSchema.safeParse(err);
  if (!shape.success) return new SandboxProviderError('unknown', false, `E2B: ${String(err)}`);
  const { name, message, statusCode } = shape.data;
  const hit = BY_NAME[name] ?? (statusCode !== undefined ? BY_STATUS[statusCode] : undefined);
  const [code, retryable] = hit ?? ['unknown', false];
  return new SandboxProviderError(code, retryable, `E2B ${name}: ${message}`);
}

/** Whether an SDK failure means the box (or file) does not exist. */
export function isGone(err: unknown): boolean {
  return toProviderError(err).code === 'not_found';
}

/** The SDK's `GuestUnresponsiveError` (d.ts:4358): resume with `onResume: 'reboot'`. */
export function isGuestUnresponsive(err: unknown): boolean {
  const shape = ErrorShapeSchema.safeParse(err);
  return shape.success && shape.data.name === 'GuestUnresponsiveError';
}
