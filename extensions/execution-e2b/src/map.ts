// Pure mappings between the provider port and the E2B SDK (plan 08 Task 1.1).
// Every SDK name used here was read from the pinned `e2b@2.64.0`
// dist/index.d.ts; line numbers are in the README and the plan's research
// table.

import {
  type EgressPlan,
  type HibernateMode,
  type SandboxCapabilities,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import type { SnapshotMode } from 'e2b';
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
 * create source; `fork` (d.ts:11744), `updateNetwork` (d.ts:11849) and `getHost` (d.ts:11814)
 * exist in the SDK but are not implemented here, so `fork`, `egressLive` and `ports` say no.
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
    egressLive: false,
    stdin: true,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: opts.domain ? 'operator' : 'unpinnable',
    selfHosted: opts.domain,
    maxSessionMs: E2B_MAX_RUN_MS,
    idleBackstop: 'pause',
    credentialProxy: false,
  };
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
    return plan.deny && plan.deny.length > 0 ? { network: { denyOut: [...plan.deny] } } : {};
  }
  const allow =
    plan.mode === 'allowHosts' ? plan.hosts : plan.mode === 'allowCidrs' ? plan.cidrs : [];
  if (!allow || allow.length === 0) return { allowInternetAccess: false };
  return { network: { allowOut: [...allow], denyOut: [E2B_ALL_TRAFFIC] } };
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
