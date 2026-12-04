// Pure mappings between the provider port and `@vercel/sandbox@4.0.0` (plan 08 Task 2.3).
// Every SDK name used here was read from the pinned dist/*.d.ts; line numbers are in
// research notes (plan 08 §Research) and the comments below.

import { isIP } from 'node:net';
import {
  explicitTemplate,
  isCidr,
  isGone as isGoneWith,
  type MappedError,
  METADATA_DENY,
  overlapsMetadataFloor,
  providerErrorMapper,
  rulesByHost,
} from '@ethosagent/execution-sandbox';
import {
  type CredentialProxyRule,
  type EgressPlan,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { NetworkPolicy, NetworkPolicyRule } from '@vercel/sandbox';
import type { VercelCreateOpts } from './client-like';
import { ApiErrorCodeSchema, ErrorShapeSchema, type VercelStatus } from './schemas';

/** The `SandboxRegion` literals (dist/constants.d.ts:8): "19 regions" in the plan's page. */
export const VERCEL_REGIONS: readonly string[] = [
  'iad1',
  'sfo1',
  'cle1',
  'cdg1',
  'fra1',
  'arn1',
  'sin1',
  'pdx1',
  'lhr1',
  'icn1',
  'bom1',
  'cpt1',
  'dub1',
  'gru1',
  'hkg1',
  'syd1',
  'yul1',
  'hnd1',
  'kix1',
];

/** Vercel's memory is fixed at 2048 MB per vCPU (`BaseCreateSandboxParams.resources`, dist/sandbox.d.ts:60-67). */
const MB_PER_VCPU = 2048;

/** A box can hold at most 5 tags (dist/sandbox.d.ts:92). */
const MAX_TAGS = 5;

/** How long a hibernated box's filesystem snapshot lives: set at create, never assumed (dist/sandbox.d.ts:143). */
export const VERCEL_SNAPSHOT_TTL_MS = 30 * 86_400_000;

/**
 * The plan's longest session. The SDK cannot tell the plan (`extendTimeout` only says "the
 * maximum execution timeout for your plan", dist/sandbox.d.ts:969), so it is operator config:
 * Hobby 45 min, Pro 24 h (plan 08 Task 2.3). `hobby` is the safe default.
 */
export const VERCEL_PLAN_MAX_MS = { hobby: 2_700_000, pro: 86_400_000 } as const;
export type VercelPlan = keyof typeof VERCEL_PLAN_MAX_MS;
/** `providers.vercel.plan` when unset or unknown: the shorter session cap. */
export const VERCEL_DEFAULT_PLAN: VercelPlan = 'hobby';

export function isVercelPlan(v: string): v is VercelPlan {
  return v === 'hobby' || v === 'pro';
}

/**
 * What Vercel and this adapter can do. A persistent sandbox (`persistent: true`,
 * dist/sandbox.d.ts:130) snapshots its filesystem on `stop()` (:924) and `Sandbox.get({ resume })`
 * starts a new session of the SAME named sandbox (:250-260), so `hibernate` is `filesystem` and
 * `resumeIdentity` is `same` (the contract kit pins `same` against an unchanged id,
 * conformance.ts `resume-identity`). `snapshot` is `Sandbox.snapshot` (:1100) used as a create
 * source (:218-225). Egress is `networkPolicy` (network-policy.d.ts:171), changeable on a
 * running session by `update` (:1113). `fork` (:697) and `domain(port)` (:916) exist but are
 * not implemented here. `credentialProxy`: a record-form `allow` domain carries
 * `transform: [{ headers }]` (network-policy.d.ts:10-13, :70-113), injected by Vercel's proxy
 * outside the box; unverified until a `test:live` run (`VERCEL_LIVE_VERIFIED`).
 */
export function vercelCapabilities(opts: { plan: VercelPlan }): SandboxCapabilities {
  return {
    provider: 'vercel',
    hibernate: 'filesystem',
    resumeIdentity: 'same',
    snapshotTtlMs: VERCEL_SNAPSHOT_TTL_MS,
    snapshot: true,
    egress: 'cidr+domain',
    egressDeny: 'cidr',
    egressLive: true,
    stdin: true,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: VERCEL_REGIONS,
    selfHosted: false,
    maxSessionMs: VERCEL_PLAN_MAX_MS[opts.plan],
    idleBackstop: 'stop',
    credentialProxy: true,
  };
}

/** A bare IP as a host route; a CIDR is unchanged. */
function asCidr(entry: string): string {
  if (entry.includes('/')) return entry;
  return `${entry}/${isIP(entry) === 6 ? 128 : 32}`;
}

function unsupported(message: string): SandboxProviderError {
  return new SandboxProviderError('unsupported', false, message);
}

/**
 * The egress plan as a Vercel `NetworkPolicy` (network-policy.d.ts:171-197), or a refusal.
 *
 * - The cloud-metadata floor is ALWAYS in `subnets.deny`, whatever the plan says. A subnet deny
 *   "take[s] precedence over allowed domains and CIDRs" (network-policy.d.ts:191-194), so an
 *   allow can never re-open it.
 * - `block` or an unhonoured plan is `deny-all` (checked first: a deny is moot under deny-all);
 *   an allowlist with no entries is `deny-all`.
 * - `open` is every domain (`{ '*': [] }`, the SDK's own catch-all, :167) minus the denied CIDRs.
 * - Vercel has no domain deny list, so a hostname in `deny` cannot be represented exactly: it is
 *   refused (`unsupported`), never dropped. An allow entry that overlaps the floor is refused too
 *   (`egressPlan` never emits one; this is the second wall).
 */
export function networkPolicyFor(plan: EgressPlan): NetworkPolicy {
  if (plan.mode === 'block' || !plan.honoured) return 'deny-all';
  const deny = [...new Set([...(plan.deny ?? []), ...METADATA_DENY])];
  const hostDeny = deny.find((d) => !isCidr(d));
  if (hostDeny !== undefined) {
    throw unsupported(
      `Vercel cannot deny the hostname '${hostDeny}' (its network policy denies subnets only); remove it from safety.network.deny or use a provider with domain deny`,
    );
  }
  const subnetDeny = deny.map(asCidr);
  if (plan.mode === 'open') return { allow: { '*': [] }, subnets: { deny: subnetDeny } };

  const hosts = plan.mode === 'allowHosts' ? (plan.hosts ?? []) : [];
  const cidrs = (plan.cidrs ?? []).map(asCidr);
  const breach = cidrs.find((c) => overlapsMetadataFloor(c));
  if (breach !== undefined) {
    throw unsupported(
      `allow entry '${breach}' overlaps the cloud metadata floor; refusing the plan`,
    );
  }
  if (hosts.length === 0 && cidrs.length === 0) return 'deny-all';
  return {
    ...(hosts.length > 0 ? { allow: [...hosts] } : {}),
    subnets: { ...(cidrs.length > 0 ? { allow: cidrs } : {}), deny: subnetDeny },
  };
}

/**
 * The plan's policy (`networkPolicyFor`, deny and subnets kept) in the record form of `allow`
 * (network-policy.d.ts:171-180) with each rule host's headers as a `transform` rule (:70-113);
 * every other allowed domain gets `[]` (allowed, no rule). `update({ networkPolicy })` replaces
 * the policy (dist/sandbox.d.ts:1113-1134), so `[]` rules clear them. A `deny-all` plan has no
 * domain a rule could ride on: refused. Rule hosts are already inside the plan
 * (`proxyHostsAllowed`, execution-sandbox credential-proxy.ts), so listing one never widens.
 */
export function proxyNetworkPolicyFor(
  plan: EgressPlan,
  rules: readonly CredentialProxyRule[],
): NetworkPolicy {
  const base = networkPolicyFor(plan);
  const byHost = rulesByHost(rules);
  const ruleHosts = Object.keys(byHost);
  if (typeof base === 'string') {
    if (ruleHosts.length === 0) return base;
    throw unsupported(
      `Vercel cannot proxy credentials for ${ruleHosts.join(', ')} on a box whose egress is ${base}`,
    );
  }
  const allow: Record<string, NetworkPolicyRule[]> = {};
  const listed = base.allow ?? [];
  for (const domain of Array.isArray(listed) ? listed : Object.keys(listed)) allow[domain] = [];
  for (const [host, headers] of Object.entries(byHost))
    allow[host] = [{ transform: [{ headers }] }];
  return { ...base, ...(Object.keys(allow).length > 0 ? { allow } : {}) };
}

/**
 * `Sandbox.create` options for a spec. Never an `env` key: a secret reaches a box only through
 * one command's env (plan 07 D8). Always `persistent` (the facade sets it) so a stop keeps the
 * filesystem. Image precedence: a seed snapshot (no image), then `providers.vercel.image`, then
 * the deployment template; the deployment's `default` placeholder leaves the SDK default
 * (`vercel/sandbox/universal:latest`, dist/sandbox.d.ts:208). Memory is `2048 MB x vCPUs`, so
 * the vCPU count covers the larger of the cpu and memory asks.
 */
export function createOptsFor(
  spec: SandboxSpec,
  cfg: { image?: string; maxSessionMs: number },
): VercelCreateOpts {
  if (spec.region !== undefined && !VERCEL_REGIONS.includes(spec.region)) {
    throw new SandboxProviderError(
      'region',
      false,
      `Vercel has no region '${spec.region}' (one of ${VERCEL_REGIONS.join(', ')}); change execution.sandbox.region`,
    );
  }
  if (Object.keys(spec.tags).length > MAX_TAGS) {
    throw unsupported(
      `Vercel allows ${MAX_TAGS} tags per sandbox; the spec has ${Object.keys(spec.tags).length}`,
    );
  }
  const image = explicitTemplate(spec, cfg.image);
  return {
    ...(spec.fromSnapshot !== undefined
      ? { snapshotId: spec.fromSnapshot }
      : image !== undefined
        ? { image }
        : {}),
    ...(spec.region !== undefined ? { region: spec.region } : {}),
    vcpus: Math.max(1, spec.cpu, Math.ceil(spec.memoryMb / MB_PER_VCPU)),
    // A wall-clock deadline from session start, never past the plan's longest session.
    timeoutMs: Math.min(spec.backstopIdleMs, cfg.maxSessionMs),
    tags: { ...spec.tags },
    networkPolicy: networkPolicyFor(spec.egress),
    snapshotExpirationMs: VERCEL_SNAPSHOT_TTL_MS,
  };
}

/** Running now (or about to be) vs a stopped box whose filesystem is kept. */
export function hibernationOf(status: VercelStatus): 'running' | 'hibernated' {
  return status === 'running' || status === 'pending' ? 'running' : 'hibernated';
}

// API error codes (`json.error.code`), plus `StreamError` by class name (it carries no status).
const BY_CODE: Record<string, MappedError> = {
  snapshot_not_found: ['snapshot_expired', false],
  sandbox_stopping: ['busy', true],
  sandbox_snapshotting: ['busy', true],
  StreamError: ['unavailable', true],
};

const BY_STATUS: Record<number, MappedError> = {
  400: ['unsupported', false],
  401: ['auth', false],
  402: ['quota', false],
  403: ['auth', false],
  404: ['not_found', false],
  408: ['unavailable', true],
  410: ['unavailable', true],
  422: ['unsupported', false],
  429: ['quota', true],
};

/** An SDK failure as the port's typed error: by the API error code, then HTTP status. */
export const toProviderError = providerErrorMapper({
  label: 'Vercel',
  parse: (err) => {
    const shape = ErrorShapeSchema.safeParse(err);
    if (!shape.success) return undefined;
    const apiCode = ApiErrorCodeSchema.safeParse(shape.data.json);
    return { ...shape.data, apiCode: apiCode.success ? apiCode.data.error.code : undefined };
  },
  getName: (e) => e.apiCode ?? (e.name === 'StreamError' ? e.name : undefined),
  getStatus: (e) => e.response?.status,
  byName: BY_CODE,
  byStatus: BY_STATUS,
  serverErrorsRetry: true,
  describe: (e) => {
    const status = e.response?.status;
    const detail = e.apiCode ?? e.code ?? e.message;
    return `Vercel ${status ?? e.name}${detail ? ` ${detail}` : ''}${e.message && e.message !== detail ? `: ${e.message}` : ''}`;
  },
});

/** Whether an SDK failure means the sandbox (or file) does not exist. */
export function isGone(err: unknown): boolean {
  return isGoneWith(err, toProviderError);
}
