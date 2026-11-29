// Pure mappings between the provider port and the Modal SDK (plan 08 Task 2.1). Every SDK
// name used here was read from the pinned `modal@0.11.1` dist/index.d.ts (line numbers in
// the README and in the research note); the few facts only the JS bundle states are marked.

import {
  explicitTemplate,
  isCidr,
  isGone as isGoneWith,
  type MappedError,
  METADATA_DENY,
  openAsV4Allowlist,
  overlapsMetadataFloor,
  providerErrorMapper,
} from '@ethosagent/execution-sandbox';
import {
  type EgressPlan,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { ModalCreateOpts } from './client-like';
import { ErrorShapeSchema } from './schemas';

/** The image a box starts from when no template is set: Debian plus the tools seeding needs. */
export const MODAL_DEFAULT_REGISTRY_IMAGE = 'debian:bookworm-slim';

/** The default snapshot lifetime: Modal's own default for `ttlMs` is 30 days (d.ts:10296). */
export const MODAL_DEFAULT_SNAPSHOT_TTL_MS = 30 * 24 * 3_600_000;

/** The longest one box runs (`timeoutMs` ceiling: 24 h, plan 08 research table; docs-sourced). */
export const MODAL_MAX_RUN_MS = 86_400_000;

/**
 * An adapter-private tag holding the creation time in epoch ms. The SDK's `Sandbox` handle has
 * no `createdAt` (d.ts:10389-10630), and the orphan reaper's grace window needs one.
 */
export const CREATED_TAG = 'ethos.created_ms';

/** One physical Modal core is two vCPUs (the pricing row `modal` in @ethosagent/pricing). */
const VCPU_PER_CORE = 2;

/**
 * What Modal and this adapter can do.
 * - `hibernate: 'filesystem'`: `snapshotFilesystem` then `terminate`; memory snapshots are
 *   alpha (`experimentalSnapshot`, d.ts:10560) and stay off (plan 08 D6).
 * - `resumeIdentity: 'new'`: a restore creates a new box from the image.
 * - `regions: 'operator'`: `regions?: string[]` (d.ts:10095) is free-form and the .d.ts lists no
 *   valid names, so the operator's string passes through and Modal rejects a bad one.
 * - `egress: 'cidr+domain'`: `outboundCidrAllowlist` / `outboundDomainAllowlist` (d.ts:10078-10080);
 *   there is no deny list, so an `open` plan becomes the IPv4 space minus its denies (`networkFor`).
 * - `egressLive: false`: `updateNetworkPolicy` (d.ts:10584) exists but is not wired.
 * - `idleBackstop: 'terminate'`: `idleTimeoutMs` terminates the box (d.ts:10050).
 * - `fork`, `ports`: the SDK has tunnels (d.ts:10523) but this adapter does not expose them.
 */
export function modalCapabilities(opts: { snapshotTtlMs: number }): SandboxCapabilities {
  return {
    provider: 'modal',
    hibernate: 'filesystem',
    resumeIdentity: 'new',
    snapshotTtlMs: opts.snapshotTtlMs,
    snapshot: true,
    egress: 'cidr+domain',
    egressLive: false,
    stdin: true,
    ports: 'none',
    fork: false,
    gpu: true,
    regions: 'operator',
    selfHosted: false,
    maxSessionMs: MODAL_MAX_RUN_MS,
    idleBackstop: 'terminate',
    credentialProxy: false,
  };
}

type NetworkFields = Pick<
  ModalCreateOpts,
  'blockNetwork' | 'outboundCidrAllowlist' | 'outboundDomainAllowlist'
>;

function unsupported(why: string): SandboxProviderError {
  return new SandboxProviderError(
    'unsupported',
    false,
    `Modal cannot enforce this egress plan: ${why}`,
  );
}

/**
 * The egress plan as `SandboxCreateParams` network fields. Fails closed: a plan Modal cannot
 * carry exactly is refused before any call, never narrowed or widened.
 *
 * - `block` (and an empty allowlist) -> `blockNetwork: true`.
 * - `allowHosts` -> `outboundDomainAllowlist`; `allowCidrs` -> `outboundCidrAllowlist`. Modal has
 *   only allowlists, so the metadata floor holds because no allowed entry overlaps it; that is
 *   re-checked here (`overlapsMetadataFloor`) on top of the manager's `floorBreach`.
 * - `open` -> `outboundCidrAllowlist` = the whole IPv4 space minus every IPv4 deny entry (the
 *   metadata floor always, `subtractV4` from @ethosagent/execution-sandbox), so the floor is a gap
 *   in what is allowed. IPv6 is in no allowed range, so it stays blocked: narrower than `open`,
 *   never wider. A hostname deny cannot be carved out of a CIDR allowlist and is refused.
 * - a plan with both hosts and CIDRs is refused: how Modal combines two allowlists (AND or OR)
 *   is not stated in the .d.ts.
 * - a deny entry beyond the metadata floor is refused: an allowlist cannot carve an exception.
 */
export function networkFor(plan: EgressPlan): NetworkFields {
  if (plan.mode === 'block') return { blockNetwork: true };
  if (plan.mode === 'open') return openAsAllowlist(plan.deny ?? []);
  const floor = new Set(METADATA_DENY);
  const extra = (plan.deny ?? []).find((d) => !floor.has(d));
  if (extra !== undefined) {
    throw unsupported(`deny entry '${extra}' cannot be carved out of an allowlist`);
  }
  const hosts = plan.hosts ?? [];
  const cidrs = plan.cidrs ?? [];
  if (hosts.length > 0 && cidrs.length > 0) {
    throw unsupported('hosts and CIDRs together have unverified combination semantics');
  }
  const bad = cidrs.find((c) => !isCidr(c) || overlapsMetadataFloor(c));
  if (bad !== undefined) {
    throw unsupported(`allow entry '${bad}' is not a CIDR or overlaps the cloud metadata floor`);
  }
  if (plan.mode === 'allowHosts') {
    return hosts.length > 0 ? { outboundDomainAllowlist: [...hosts] } : { blockNetwork: true };
  }
  return cidrs.length > 0 ? { outboundCidrAllowlist: [...cidrs] } : { blockNetwork: true };
}

/**
 * An `open` plan on an allowlist-only provider: every IPv4 address except the denied ones. An
 * IPv6 deny entry needs no carving (no IPv6 range is allowed); a hostname deny is refused.
 */
function openAsAllowlist(planDeny: readonly string[]): NetworkFields {
  const r = openAsV4Allowlist(planDeny);
  if ('refuse' in r) throw unsupported(`${r.refuse}, which a CIDR allowlist cannot carve out`);
  return r.cidrs.length > 0 ? { outboundCidrAllowlist: r.cidrs } : { blockNetwork: true };
}

/**
 * `sandboxes.create` options for a spec. Never an `env`/`secrets` key: a secret reaches a box
 * only through one command's env (plan 07 D8). Image precedence: a seed snapshot, then
 * `providers.modal.template`, then the deployment template; the deployment's `default`
 * placeholder selects the built-in image.
 */
export function createOptsFor(
  spec: SandboxSpec,
  cfg: { template?: string; gpu?: string; now: number },
): ModalCreateOpts {
  const template = explicitTemplate(spec, cfg.template);
  const image: ModalCreateOpts['image'] =
    spec.fromSnapshot !== undefined
      ? { imageId: spec.fromSnapshot }
      : template !== undefined
        ? { registry: template, withTools: false }
        : { registry: MODAL_DEFAULT_REGISTRY_IMAGE, withTools: true };
  return {
    image,
    // `cpu` is physical cores (d.ts:10036); the port's `cpu` is vCPUs, as the pricing row assumes.
    cpu: spec.cpu / VCPU_PER_CORE,
    memoryMiB: spec.memoryMb,
    ...(cfg.gpu !== undefined ? { gpu: cfg.gpu } : {}),
    // `timeoutMs` defaults to 5 minutes (d.ts:10048): always set it to the ceiling.
    timeoutMs: MODAL_MAX_RUN_MS,
    idleTimeoutMs: spec.backstopIdleMs,
    ...(spec.region !== undefined ? { regions: [spec.region] } : {}),
    tags: { ...spec.tags, [CREATED_TAG]: String(cfg.now) },
    ...networkFor(spec.egress),
  };
}

const BY_NAME: Record<string, MappedError> = {
  NotFoundError: ['not_found', false],
  SandboxFilesystemNotFoundError: ['not_found', false],
  ResourceExhaustedError: ['quota', true],
  ConflictError: ['busy', true],
  InvalidError: ['unsupported', false],
  TimeoutError: ['unavailable', true],
  SandboxTimeoutError: ['unavailable', true],
  SnapshotCreationError: ['unknown', false],
  ClientClosedError: ['unavailable', false],
  InternalFailure: ['unavailable', true],
};

// Standard gRPC status numbers; the SDK's raw `ClientError` carries one in `code`
// (dist/index.js:68885-68890 compares it to `Status.NOT_FOUND`).
const BY_GRPC: Record<number, MappedError> = {
  4: ['unavailable', true],
  5: ['not_found', false],
  7: ['auth', false],
  8: ['quota', true],
  14: ['unavailable', true],
  16: ['auth', false],
};

/** An SDK failure as the port's typed error, by the SDK's error class name, then gRPC code. */
export const toProviderError = providerErrorMapper({
  label: 'Modal',
  parse: (err) => {
    const shape = ErrorShapeSchema.safeParse(err);
    return shape.success ? shape.data : undefined;
  },
  getName: (e) => e.name,
  getStatus: (e) => e.code,
  byName: BY_NAME,
  byStatus: BY_GRPC,
  describe: (e) => `Modal ${e.name}: ${e.message}`,
});

/** Whether an SDK failure means the box (or file, or image) does not exist. */
export function isGone(err: unknown): boolean {
  return isGoneWith(err, toProviderError);
}
