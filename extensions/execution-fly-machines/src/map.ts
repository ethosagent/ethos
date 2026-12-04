// Pure mappings between the provider port and the Fly Machines REST API. Every endpoint,
// field and limit used here is in `fly-research.md` (docs.fly.io/machines/api and its OpenAPI
// spec, https://docs.fly.io/api/machines/openapi.json).

import {
  explicitTemplate,
  isGone as isGoneWith,
  type MappedError,
  providerErrorMapper,
} from '@ethosagent/execution-sandbox';
import {
  type EgressPlan,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { FlyMachineCreate } from './client-like';

/** A failed REST call; `status` 0 is a transport failure (the injected fetch threw). */
export class FlyApiError extends Error {
  readonly status: number;
  /** `ErrorResponse.status` (`insufficient_capacity`, `exec_output_too_large`, ...). */
  readonly flyCode: string | undefined;
  constructor(status: number, message: string, flyCode?: string) {
    super(message);
    this.name = 'FlyApiError';
    this.status = status;
    this.flyCode = flyCode;
  }
}

/** The image a box runs when neither `providers.fly-machines.image` nor the spec names one. */
export const DEFAULT_IMAGE = 'docker.io/library/ubuntu:24.04';
/** Fly's own default volume size is 3 GB; a workspace gets a little more room. */
export const DEFAULT_VOLUME_GB = 5;
/** Suspend needs <= 2 GB of memory (docs.fly.io/reference/suspend-resume). */
export const SUSPEND_MAX_MEMORY_MB = 2048;
/** Exec's documented maximum (`MachineExecRequest.timeout`, "at most 600"). */
export const EXEC_MAX_TIMEOUT_SEC = 600;
/** The metadata key holding the guest boot id taken just before a suspend. */
export const BOOT_ID_KEY = 'ethos.fly.boot_id';

/** `guest.cpus` for shared CPUs: 1, 2, 4, 6, 8 (`fly.MachineGuest.cpus`, up to 8 shared). */
const SHARED_CPUS = [1, 2, 4, 6, 8] as const;

/**
 * What Fly Machines and this adapter can do.
 * - hibernate `memory`: `suspend` snapshots memory, but "is not guaranteed" and needs <= 2 GB;
 *   the adapter downgrades to a stop (`performed: 'filesystem'`) when it cannot suspend.
 * - egress `none`: no outbound filtering is documented for a Machine.
 * - gpu false: `guest.gpu_kind` is "No longer supported. Requests that set it are rejected".
 * - idleBackstop `none`: autostop acts on proxy traffic only; a box with no service never stops.
 * - regions `operator`: pinned by `providers.fly-machines.region`, not per spec.
 */
export function flyCapabilities(): SandboxCapabilities {
  return {
    provider: 'fly-machines',
    hibernate: 'memory',
    resumeIdentity: 'same',
    snapshotTtlMs: null,
    snapshot: false,
    egress: 'none',
    egressDeny: 'none',
    egressLive: false,
    stdin: true,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: 'operator',
    selfHosted: false,
    maxSessionMs: null,
    idleBackstop: 'none',
    credentialProxy: false,
  };
}

/**
 * Fly documents no outbound filtering, so not even `block` can be enforced, nor the cloud
 * metadata deny floor (plan 08 Wave 2, fail-closed egress). `egressPlan`
 * (execution-sandbox/src/egress.ts) maps every policy to `block` with `honoured: false` for
 * `capabilities.egress: 'none'`, and this adapter refuses EVERY plan, block included, unless the
 * operator opted in with `execution.sandbox.providers.fly-machines.acceptUnfilteredEgress: true`;
 * then the plan runs unfiltered and the caller logs it. Pinned by `__tests__/map.test.ts` and
 * `__tests__/egress-matrix.test.ts`.
 */
export function assertEgress(plan: EgressPlan, acceptUnfilteredEgress = false): void {
  if (acceptUnfilteredEgress) return;
  throw new SandboxProviderError(
    'unsupported',
    false,
    `Fly Machines has no egress filtering, so this '${plan.mode}' plan (and the cloud metadata deny floor) cannot be enforced; opt in with execution.sandbox.providers.fly-machines.acceptUnfilteredEgress: true to run with unfiltered egress`,
  );
}

/** `config.guest` for a spec: shared CPUs, memory a multiple of 256 within 256..2048 per CPU. */
export function guestFor(spec: Pick<SandboxSpec, 'cpu' | 'memoryMb'>): {
  cpu_kind: 'shared';
  cpus: number;
  memory_mb: number;
} {
  const want = Math.max(1, Math.ceil(spec.cpu));
  const cpus = SHARED_CPUS.find((c) => c >= want);
  if (cpus === undefined) {
    throw new SandboxProviderError(
      'unsupported',
      false,
      `Fly Machines shared CPUs go up to ${SHARED_CPUS[SHARED_CPUS.length - 1]}; ${spec.cpu} requested`,
    );
  }
  const rounded = Math.ceil(spec.memoryMb / 256) * 256;
  return {
    cpu_kind: 'shared',
    cpus,
    memory_mb: Math.min(Math.max(rounded, 256 * cpus), 2048 * cpus),
  };
}

/** The create body for a box on an existing volume. */
export function machineBodyFor(
  spec: SandboxSpec,
  cfg: { image?: string; region?: string },
  names: { machine: string; volumeId: string; mountPath: string },
): FlyMachineCreate {
  const image = explicitTemplate(spec, cfg.image) ?? DEFAULT_IMAGE;
  return {
    name: names.machine,
    ...(cfg.region !== undefined ? { region: cfg.region } : {}),
    config: {
      image,
      guest: guestFor(spec),
      mounts: [{ volume: names.volumeId, path: names.mountPath }],
      metadata: { ...spec.tags },
      // The image's entrypoint would usually exit and stop the box; Ethos drives it with exec.
      init: { exec: ['/bin/sleep', 'inf'] },
      restart: { policy: 'no' },
      auto_destroy: false,
    },
  };
}

/** A pin conflicting with the operator's `region` key is refused; otherwise either one. */
export function regionFor(
  spec: Pick<SandboxSpec, 'region'>,
  cfgRegion?: string,
): string | undefined {
  if (spec.region !== undefined && cfgRegion !== undefined && spec.region !== cfgRegion) {
    throw new SandboxProviderError(
      'region',
      false,
      `Fly Machines is pinned to region '${cfgRegion}' by execution.sandbox.providers.fly-machines.region; '${spec.region}' requested`,
    );
  }
  return spec.region ?? cfgRegion;
}

export type PortState = 'running' | 'hibernated' | 'gone';

const RUNNING = new Set([
  'started',
  'starting',
  'restarting',
  'updating',
  'replacing',
  'migrating',
  'pending',
  'creating',
]);
// `failed` and `archived` are restartable with a start (docs.fly.io/machines/machine-states).
const HIBERNATED = new Set([
  'stopped',
  'suspended',
  'suspending',
  'stopping',
  'created',
  'archived',
  'failed',
  'launch_failed',
]);
const GONE = new Set(['destroyed', 'destroying', 'replaced', 'migrated']);

/** A Machine `state` as the port's status; an unlisted state is refused, not guessed. */
export function portState(state: string): PortState {
  if (RUNNING.has(state)) return 'running';
  if (HIBERNATED.has(state)) return 'hibernated';
  if (GONE.has(state)) return 'gone';
  throw new SandboxProviderError(
    'unknown',
    false,
    `Fly Machines reported unknown state '${state}'`,
  );
}

/** The exec `command` array: the API runs it directly, with no cwd or env field. */
export function execCommand(cmd: string, cwd: string, env: Record<string, string>): string[] {
  const kv = Object.entries(env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new SandboxProviderError(
        'unsupported',
        false,
        `invalid environment variable name '${k}'`,
      );
    }
    return `${k}=${v}`;
  });
  return [
    ...(kv.length > 0 ? ['env', ...kv] : []),
    'sh',
    '-c',
    'cd -- "$1" && eval "$2"',
    'sh',
    cwd,
    cmd,
  ];
}

const BY_FLY_CODE: Record<string, MappedError> = {
  insufficient_capacity: ['unavailable', true],
  volume_placement_capacity: ['unavailable', true],
  exec_request_too_large: ['unsupported', false],
  exec_output_too_large: ['unsupported', false],
};

const BY_STATUS: Record<number, MappedError> = {
  0: ['unavailable', true],
  401: ['auth', false],
  403: ['auth', false],
  404: ['not_found', false],
  408: ['unavailable', true],
  409: ['busy', true],
  412: ['unavailable', false],
  429: ['quota', true],
};

/** A REST failure as the port's typed error: Fly's own status code first, then HTTP status. */
export const toProviderError = providerErrorMapper<FlyApiError>({
  label: 'Fly Machines',
  parse: (err) => (err instanceof FlyApiError ? err : undefined),
  getName: (e) => e.flyCode,
  getStatus: (e) => e.status,
  byName: BY_FLY_CODE,
  byStatus: BY_STATUS,
  serverErrorsRetry: true,
  describe: (e) => `Fly Machines ${e.status}: ${e.message}`,
});

/** Whether a failure means the machine or volume does not exist. */
export function isGone(err: unknown): boolean {
  return isGoneWith(err, toProviderError);
}
