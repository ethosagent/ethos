// Pure mappings between the provider port and the Daytona v0 client (plan 08 Task 2.2). Every SDK
// name used here was read from the pinned `@daytona/sdk@2.0.0`; the file and symbol each came from
// are in plan 08 §Research and the research note's table. `@daytona/sdk` 2.x ships two clients:
// `.v2` (ephemeral Linux sandboxes, `lifecyclePolicy`, `networkPolicy`) and `.v0` (the 0.x client:
// stop/start/pause/archive, `autoStopInterval`, `networkAllowList`, `target`). This adapter binds
// `.v0`, the one that has stop with a kept disk, auto-archive and auto-delete; `.v2` cannot stop a
// non-persistent (Linux) sandbox (`@daytona/sdk` dist/esm/v2/gen/api.d.ts:2652).

import {
  explicitTemplate,
  isGone as isGoneWith,
  type MappedError,
  openAsV4Allowlist,
  overlapsMetadataFloor,
  parseV4,
  providerErrorMapper,
  type V4Range,
} from '@ethosagent/execution-sandbox';
import {
  type EgressPlan,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { DaytonaCreateOpts } from './client-like';
import { ErrorShapeSchema } from './schemas';

/** The regions this adapter lets an operator pin to (plan 08 Task 2.2; not enumerable in the d.ts). */
export const DAYTONA_REGIONS: readonly string[] = ['us', 'eu'];

/** `providers.daytona.hibernate` when unset: stop with the disk kept. */
export const DAYTONA_DEFAULT_HIBERNATE = 'filesystem';

/** `Sandbox.sandboxClass` of a box that can pause (`@daytona/api-client` sandbox-class.d.ts). */
export const VM_CLASS = 'linux-vm';

/**
 * What Daytona and this adapter can do. `memory` is the operator's opt-in
 * (`providers.daytona.hibernate: memory`) for `linux-vm` snapshots, the only class that can
 * `pause()` (Sandbox.d.ts:341-359: "Only supported for sandbox classes that support pausing"); a
 * container (and any VM when the opt-in is off) stops with its disk kept. `egress` is `cidr`:
 * the SDK also has `domainAllowList` (v0 Daytona.d.ts:146), but how it enforces and whether it
 * beats the metadata floor is not in the d.ts, so a hostname allowlist is not claimed.
 * `fork`, `ports` and `gpu` exist in the SDK but are not implemented here. `egressLive` stays false:
 * `updateNetworkSettings` is used only to re-apply the spec's plan on `restore` (index.ts), not to
 * change a running box's egress. `maxSessionMs` is null: nothing here sets `ttlMinutes`.
 */
export function daytonaCapabilities(opts: { memory: boolean }): SandboxCapabilities {
  return {
    provider: 'daytona',
    hibernate: opts.memory ? 'memory' : 'filesystem',
    resumeIdentity: 'same',
    snapshotTtlMs: null,
    snapshot: true,
    egress: 'cidr',
    egressDeny: 'cidr',
    egressLive: false,
    stdin: false,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: DAYTONA_REGIONS,
    selfHosted: false,
    maxSessionMs: null,
    idleBackstop: opts.memory ? 'pause' : 'stop',
    credentialProxy: false,
  };
}

/** Daytona's longest auto-archive interval: 30 days in minutes (the plan's clamp; v0 Daytona.d.ts:138). */
const MAX_ARCHIVE_MINUTES = 43_200;

/** Whole minutes for an interval the SDK counts in minutes; 0 would disable it, so at least 1. */
export function minutesFor(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000));
}

export interface EgressMapping {
  opts: Pick<DaytonaCreateOpts, 'networkBlockAll' | 'networkAllowList'>;
}

/** Rule E1: a plan Daytona cannot carry exactly is refused, never run narrower or wider. */
function unsupported(why: string): SandboxProviderError {
  return new SandboxProviderError(
    'unsupported',
    false,
    `Daytona cannot enforce this egress plan: ${why}`,
  );
}

const BLOCK_ALL: EgressMapping['opts'] = { networkBlockAll: true };

/**
 * The egress plan as `networkBlockAll` / `networkAllowList` (v0 Daytona.d.ts:144-145). Daytona has
 * no deny list, so the allowed ranges (the whole IPv4 space for `open`) minus every denied range
 * (the plan's `deny` and `METADATA_DENY`, always) are sent as the allow list: the metadata floor
 * is a structural gap in what is allowed, not a rule that could lose to an allow. Anything the
 * SDK cannot carry (a hostname allow, an IPv6 entry, a floor-overlapping allow, a hostname deny)
 * throws `unsupported` naming the entry (rule E1), before a box exists or a restore runs anything.
 * Pinned by `__tests__/map.test.ts` and `__tests__/index.test.ts`.
 * Limitation: the list is IPv4 only; an IPv6 deny entry is not enforceable and is not applied.
 */
export function networkFor(plan: EgressPlan): EgressMapping {
  if (plan.mode === 'block') return { opts: BLOCK_ALL };
  if (plan.mode === 'allowHosts') {
    throw unsupported(
      'Daytona egress is CIDR-only here, so a hostname allowlist cannot be carried',
    );
  }
  let allow: V4Range[] | undefined;
  if (plan.mode !== 'open') {
    allow = [];
    for (const c of plan.cidrs ?? []) {
      const r = parseV4(c);
      if (!r) {
        throw unsupported(`allow entry '${c}' is not an IPv4 CIDR`);
      }
      if (overlapsMetadataFloor(c)) {
        throw unsupported(`allow entry '${c}' overlaps the cloud metadata floor`);
      }
      allow.push(r);
    }
  }
  // `open` is the whole IPv4 space; the floor and every IPv4 deny are carved out of the allow.
  const left = openAsV4Allowlist(plan.deny ?? [], allow);
  if ('refuse' in left) throw unsupported(left.refuse);
  if (left.cidrs.length === 0) return { opts: BLOCK_ALL };
  return { opts: { networkAllowList: left.cidrs.join(',') } };
}

/**
 * `Daytona.create` params for a spec. Never an `envVars`/`secrets` key: a secret reaches a box
 * only through one command's env (plan 07 D8). The create source is a seed snapshot, else the
 * deployment template as a Daytona snapshot name (the placeholder `default` leaves the account's
 * default snapshot). cpu and memory are not sent: Daytona sizes a snapshot-created box by the
 * snapshot (`resources` exists only for image creates, v0 Daytona.d.ts:190-193).
 *
 * Lifecycle: the backstop is `autoStopInterval`, or `autoPauseInterval` when `memory` (at most one
 * may be non-zero, Sandbox.d.ts:464-466); `autoDeleteInterval: -1` because Ethos owns deletion
 * (Sandbox.d.ts:523: a negative value disables it); `autoArchiveInterval` (minutes, v0
 * Daytona.d.ts:138,164) is `spec.archiveAfterMs` rounded up and clamped to 1..43200 (0 would mean
 * "the maximum"), and omitted when the spec has none so Daytona's 7-day default stays. Pinned by
 * `__tests__/archive.test.ts`.
 */
export function createOptsFor(
  spec: SandboxSpec,
  cfg: { target?: string; memory: boolean },
): { opts: DaytonaCreateOpts; egress: EgressMapping } {
  const target = spec.region ?? cfg.target;
  if (target !== undefined && !DAYTONA_REGIONS.includes(target)) {
    throw new SandboxProviderError(
      'region',
      false,
      `Daytona cannot pin a sandbox to region '${target}'; use one of ${DAYTONA_REGIONS.join(', ')}, or clear execution.sandbox.region`,
    );
  }
  const snapshot = spec.fromSnapshot ?? explicitTemplate(spec);
  const minutes = minutesFor(spec.backstopIdleMs);
  const egress = networkFor(spec.egress);
  return {
    egress,
    opts: {
      ...(snapshot !== undefined ? { snapshot } : {}),
      ...(target !== undefined ? { target } : {}),
      labels: { ...spec.tags },
      ...(cfg.memory
        ? { autoPauseInterval: minutes, autoStopInterval: 0 }
        : { autoStopInterval: minutes }),
      autoDeleteInterval: -1,
      ...(spec.archiveAfterMs !== undefined
        ? { autoArchiveInterval: Math.min(minutesFor(spec.archiveAfterMs), MAX_ARCHIVE_MINUTES) }
        : {}),
      ...egress.opts,
    },
  };
}

// The v0 SDK sets `name = new.target.name` per class (dist/cjs/v0/errors/DaytonaError.js:31).
const BY_NAME: Record<string, MappedError> = {
  DaytonaAuthenticationError: ['auth', false],
  DaytonaForbiddenError: ['auth', false],
  DaytonaNotFoundError: ['not_found', false],
  DaytonaFileNotFoundError: ['not_found', false],
  DaytonaGoneError: ['not_found', false],
  DaytonaConflictError: ['busy', true],
  DaytonaRateLimitError: ['quota', true],
  DaytonaTimeoutError: ['unavailable', true],
  DaytonaConnectionTimeoutError: ['unavailable', true],
  DaytonaQueueTimeoutError: ['unavailable', true],
  DaytonaConnectionError: ['unavailable', true],
  DaytonaServiceUnavailableError: ['unavailable', true],
  DaytonaBadGatewayError: ['unavailable', true],
  DaytonaInternalServerError: ['unavailable', true],
  V0NamespaceUnavailableError: ['unavailable', false],
  V0NamespaceLoadError: ['unavailable', false],
};

const BY_STATUS: Record<number, MappedError> = {
  401: ['auth', false],
  403: ['auth', false],
  404: ['not_found', false],
  409: ['busy', true],
  410: ['not_found', false],
  429: ['quota', true],
  502: ['unavailable', true],
  503: ['unavailable', true],
  504: ['unavailable', true],
};

/** An SDK failure as the port's typed error, by the SDK's error class name, then HTTP status. */
export const toProviderError = providerErrorMapper({
  label: 'Daytona',
  parse: (err) => {
    const shape = ErrorShapeSchema.safeParse(err);
    return shape.success ? shape.data : undefined;
  },
  getName: (e) => e.name,
  getStatus: (e) => e.statusCode,
  byName: BY_NAME,
  byStatus: BY_STATUS,
  describe: (e) => `Daytona ${e.name}: ${e.message}`,
});

/** Whether an SDK failure means the box (or file) does not exist. */
export function isGone(err: unknown): boolean {
  return isGoneWith(err, toProviderError);
}

const RUNNING = new Set([
  'creating',
  'restoring',
  'started',
  'starting',
  'resuming',
  'pending_build',
  'building_snapshot',
  'pulling_snapshot',
  'resizing',
  'snapshotting',
  'forking',
]);
const HIBERNATED = new Set(['stopped', 'stopping', 'archived', 'archiving', 'paused', 'pausing']);
const GONE = new Set(['destroyed', 'destroying']);

/**
 * A `SandboxState` (`@daytona/api-client` sandbox-state.d.ts) as the port's status. A box in
 * `error`, `build_failed` or a state this table does not know is refused as `unavailable` rather
 * than reported as gone, so the manager never discards a workspace over a state it cannot read.
 */
export function statusOf(state: string | undefined): 'running' | 'hibernated' | 'gone' {
  if (state !== undefined) {
    if (RUNNING.has(state)) return 'running';
    if (HIBERNATED.has(state)) return 'hibernated';
    if (GONE.has(state)) return 'gone';
  }
  throw new SandboxProviderError(
    'unavailable',
    false,
    `Daytona sandbox is in state '${state ?? 'unknown'}'`,
  );
}

/** A hibernated box was frozen with its memory (`paused`/`pausing`), or only stopped. */
export function pausedState(state: string | undefined): boolean {
  return state === 'paused' || state === 'pausing';
}
