// Sandbox provider contract (plan 08-sandbox-providers S2, S3; ADR 0013).
//
// A provider is one thin adapter over a cloud sandbox vendor (E2B, Modal,
// Daytona, ...) or a plugin. It only creates, runs in, hibernates, restores and
// destroys boxes. Hibernation policy, the lease-fenced ledger, the reapers,
// egress mapping, per-exec secrets and their scrub, and compute pricing stay in
// `@ethosagent/execution-sandbox`, which is the only caller of the lifecycle
// methods (plan 08 S4; pinned once that package lands by its
// `single-owner.test.ts`).
//
// Frozen schema: ARCHITECTURE.md §VII roster row "Sandbox provider contract" and
// §IX `frozen_schemas.sandbox_provider`. The drift gate is
// `packages/types/src/__tests__/sandbox-provider-method-count.test.ts`: it pins
// the ten required methods, the six optional ones, the sixteen required capability
// fields and the one optional capability field (`egressDeny`) against both this
// file and the manifest. A new method or capability flag must be optional, or it
// breaks every plugin provider.

import type { ExecChunk } from './execution';
import type { Logger } from './logger';
import type { SecretsResolver } from './secrets';

/** What a hibernate keeps: the running processes too, or only the filesystem. */
export type HibernateMode = 'memory' | 'filesystem';

/**
 * What a provider can do, as data the lifecycle manager reads before acting.
 * Declared statically by the adapter; a startup probe (plan 08 S13, Wave 3)
 * may downgrade an over-claim.
 */
export interface SandboxCapabilities {
  /** Registered provider name: `e2b`, or `<pluginId>/<name>` for a plugin. */
  readonly provider: string;
  /** The best hibernate mode the provider can perform. */
  hibernate: 'none' | 'filesystem' | 'memory';
  /** Whether a restore keeps the same `providerId` (`new` for Vercel, AgentCore). */
  resumeIdentity: 'same' | 'new';
  /** How long a hibernated box's snapshot is kept; `null` = until deleted. */
  snapshotTtlMs: number | null;
  /** Can capture a running box as a reusable snapshot and create from one (O7 seeding). */
  snapshot: boolean;
  /** Which egress controls the provider honours. */
  egress: 'none' | 'onoff' | 'cidr' | 'domain' | 'cidr+domain';
  /** Whether egress can change on a running box. */
  egressLive: boolean;
  /** Whether `exec` accepts stdin. */
  stdin: boolean;
  /** How a port inside the box is reached, if at all. */
  ports: 'none' | 'tunnel' | 'public-url';
  /** Whether `fork` is implemented. */
  fork: boolean;
  /** Whether a GPU can be requested. */
  gpu: boolean;
  /** Regions a box can be pinned to; `unpinnable` refuses a pin, `operator` = self-hosted choice. */
  regions: readonly string[] | 'unpinnable' | 'operator';
  /** The operator runs the provider's control plane. */
  selfHosted: boolean;
  /** Hard cap on one box's life; `null` = none. */
  maxSessionMs: number | null;
  /** What the provider does to an idle box on its own (the backstop behind Ethos's idle reaper). */
  idleBackstop: 'pause' | 'stop' | 'terminate' | 'none';
  /**
   * The provider's own egress proxy injects a header outside the box (plan 08 S16, Wave 4).
   * Requires `bindCredentialProxy`: the effective flag is both (`credentialProxySupported`,
   * @ethosagent/execution-sandbox credential-proxy.ts).
   */
  credentialProxy: boolean;
  /**
   * What the provider can deny, as `egress` says what it can allow (sandbox closeout, §VI
   * Substantive amendment, PENDING MAINTAINER APPROVAL). Absent reads as `egress`, today's
   * behaviour. Enforced by `egressPlan` (@ethosagent/execution-sandbox egress.ts, `denyShortfall`),
   * which downgrades a plan whose deny entries this cannot express to `block` with
   * `honoured: false` (`egress.test.ts`, "egressPlan: egressDeny"), and by `effectiveCapabilities`
   * (probe.ts, `clampEgressDeny`), which clamps it to the effective `egress`
   * (`probe.test.ts`, "egressDeny clamp").
   */
  egressDeny?: 'none' | 'cidr' | 'domain' | 'cidr+domain';
}

/** The egress the manager asks a provider to enforce for one box. */
export interface EgressPlan {
  mode: 'block' | 'open' | 'allowHosts' | 'allowCidrs';
  hosts?: readonly string[];
  cidrs?: readonly string[];
  /** Denied destinations; the manager always includes the cloud metadata IPs. */
  deny?: readonly string[];
  /** False when the provider cannot honour the policy and the plan fell back to `block`. */
  honoured: boolean;
  reason?: string;
}

/**
 * What a provider needs to create a box. It has no environment or secret field
 * on purpose: a secret reaches a box only through one `exec` call's
 * `ProviderExecOpts.env` (plan 07 D8). Enforced by this type, pinned by the
 * `SandboxSpec carries no secret` cases in `sandbox-provider-method-count.test.ts`.
 */
export interface SandboxSpec {
  /** The workspace this box belongs to (`deriveWorkspaceKey`); hashed into tags, never a secret. */
  workspaceKey: string;
  template: string;
  cpu: number;
  memoryMb: number;
  region?: string;
  egress: EgressPlan;
  /** `ethos.deployment`, `ethos.workspace`, `ethos.row`. */
  tags: Record<string, string>;
  /** Idle time after which the provider's own backstop may act. */
  backstopIdleMs: number;
  /** Start from a seed snapshot; set only when `capabilities.snapshot` is true. */
  fromSnapshot?: string;
  /**
   * A provider with a colder storage tier may move a stopped box there after this long (sandbox
   * closeout amendment). Absent: the provider default applies. `boxSpec` (@ethosagent/execution-sandbox
   * box-spec.ts) copies it from the manager's `spec.archiveAfterMs`, which composeSandbox
   * (packages/wiring compose-sandbox.ts) derives from `execution.sandbox.retainHours`; pinned by
   * `box-spec.test.ts` and `sandbox-checkpoint-wiring.test.ts`.
   */
  archiveAfterMs?: number;
}

/** A provider's reference to one box. */
export interface SandboxHandle {
  providerId: string;
  region?: string;
  snapshotRef?: string;
}

/** Options for one command inside a box. */
export interface ProviderExecOpts {
  cwd?: string;
  /** Environment for this call only; never persisted on the box by the contract. */
  env: Record<string, string>;
  /** Refused by the manager first when `capabilities.stdin` is false. */
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * One header the provider's egress proxy adds to the box's outbound HTTPS requests for `hosts`
 * (plan 08 Task 4.0; §VI Substantive amendment, PENDING MAINTAINER APPROVAL). Rules never ride on
 * `SandboxSpec`; they reach a provider only through `bindCredentialProxy`.
 */
export interface CredentialProxyRule {
  /** The `execution.sandbox.env` binding name: for errors and the UI, never the value. */
  name: string;
  /** Exact lowercase hostnames (no wildcards); each must already be allowed by the egress plan. */
  hosts: readonly string[];
  /** Header name, e.g. `authorization`. */
  header: string;
  /** The full header value (`prefix + secret`). Never logged, never placed in the box. */
  value: string;
}

export interface SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  isAvailable(): Promise<boolean>;
  create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle>;
  exec(h: SandboxHandle, cmd: string, o: ProviderExecOpts): AsyncIterable<ExecChunk>;
  hibernate(
    h: SandboxHandle,
    mode: HibernateMode,
  ): Promise<{ handle: SandboxHandle; performed: HibernateMode }>;
  restore(
    h: SandboxHandle,
    spec: SandboxSpec,
  ): Promise<{ handle: SandboxHandle; processesPreserved: boolean }>;
  /** Idempotent: a box that is already gone is a success. */
  destroy(h: SandboxHandle): Promise<void>;
  status(h: SandboxHandle): Promise<'running' | 'hibernated' | 'gone'>;
  /** Boxes carrying every given tag, with the tags they were created with. */
  list(tags: Record<string, string>): Promise<
    Array<{
      handle: SandboxHandle;
      tags: Record<string, string>;
      state: 'running' | 'hibernated';
      createdAt: number;
    }>
  >;
  readFile(h: SandboxHandle, path: string): Promise<Uint8Array>;
  writeFile(h: SandboxHandle, path: string, data: Uint8Array): Promise<void>;
  /** Present when `capabilities.ports` is not `none`. */
  exposePort?(
    h: SandboxHandle,
    port: number,
  ): Promise<{ url: string; headers: Record<string, string> }>;
  /** Present when `capabilities.fork` is true. */
  fork?(h: SandboxHandle, spec: SandboxSpec): Promise<SandboxHandle>;
  /** Push the provider's idle backstop out by `backstopIdleMs`. */
  touch?(h: SandboxHandle, backstopIdleMs: number): Promise<void>;
  /** Present when `capabilities.snapshot` is true (O7 seeding). */
  snapshot?(
    h: SandboxHandle,
    ttlMs: number | null,
  ): Promise<{ snapshotRef: string; expiresAt: number | null }>;
  /**
   * Present when `capabilities.credentialProxy` is true (plan 08 Task 4.1). Replaces the box's
   * whole rule set (`[]` clears it); never widens `egress`; idempotent; throws
   * `SandboxProviderError('unsupported')` when it cannot. Never logs or returns a rule's value.
   */
  bindCredentialProxy?(
    h: SandboxHandle,
    egress: EgressPlan,
    rules: readonly CredentialProxyRule[],
  ): Promise<void>;
  /**
   * Present when `capabilities.snapshot` is true (sandbox closeout amendment, PENDING MAINTAINER
   * APPROVAL). Deletes a snapshot made by `snapshot()` or `hibernate()`. Idempotent: an unknown or
   * already-deleted ref resolves. `SandboxLifecycleManager` is its only caller
   * (@ethosagent/execution-sandbox manager.ts); `single-owner.test.ts` scans for the call.
   */
  deleteSnapshot?(snapshotRef: string): Promise<void>;
}

export type SandboxProviderErrorCode =
  | 'busy'
  | 'not_found'
  | 'snapshot_expired'
  | 'auth'
  | 'quota'
  | 'region'
  | 'unsupported'
  | 'unavailable'
  | 'unknown';

/** A typed provider failure the manager branches on (`code`, `retryable`). */
export class SandboxProviderError extends Error {
  readonly code: SandboxProviderErrorCode;
  readonly retryable: boolean;
  constructor(code: SandboxProviderErrorCode, retryable: boolean, message: string) {
    super(message);
    this.name = 'SandboxProviderError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * One Settings field a plugin provider declares (plan 08 Task 3.4; §VI Substantive amendment,
 * pending maintainer approval). Its value lives at
 * `execution.sandbox.providers.<pluginId>/<name>.<key>` and reaches the factory as
 * `ctx.config[key]`; a `secret` field never does: config.yaml holds
 * `${secrets:execution/<pluginId>/<name>/<key>}` and the provider reads the value through
 * `ctx.secrets`. Shape checked at registration by `sandboxProviderOptionsError`
 * (./sandbox-provider-options.ts); values checked server-side by
 * `pluginSandboxProviderConfig` (@ethosagent/config).
 */
export interface SandboxProviderSettingField {
  /** `[A-Za-z][A-Za-z0-9_]{0,63}`; unique within the provider. */
  key: string;
  label: string;
  kind: 'string' | 'number' | 'boolean' | 'select' | 'secret';
  /** The values a `select` field takes (required for `select`, refused otherwise). */
  options?: readonly string[];
  /** Inclusive bounds of a `number` field. */
  min?: number;
  max?: number;
  help?: string;
}

/**
 * A plugin's own compute rate (plan 08 Task 3.6), shown as "plugin-declared". Without one the
 * provider is priced `basis: 'unknown'`. Bounds: `sandboxProviderOptionsError`.
 */
export interface SandboxProviderPricing {
  vcpuSecondUsd: number;
  gibSecondUsd: number;
  /** Where the rate comes from (a URL or a short note). */
  source: string;
  /** `YYYY-MM-DD`. */
  asOf: string;
}

/** `registerSandboxProvider(name, factory, opts?)`'s third argument. */
export interface SandboxProviderOptions {
  settings?: readonly SandboxProviderSettingField[];
  pricing?: SandboxProviderPricing;
}

/** What a registry keeps beside a factory: the plugin's options and its package version. */
export interface SandboxProviderRegistration extends SandboxProviderOptions {
  /** The registering plugin's package version (the probe re-runs when it changes). */
  version?: string;
}

export type SandboxProviderFactory = (ctx: {
  /** `execution.sandbox.providers.<name>.*`, minus credential keys. */
  config: Readonly<Record<string, string>>;
  secrets: SecretsResolver;
  logger: Logger;
}) => SandboxProvider | Promise<SandboxProvider>;

export interface SandboxProviderRegistry {
  register(
    name: string,
    factory: SandboxProviderFactory,
    registration?: SandboxProviderRegistration,
  ): void;
  unregister(name: string): void;
  get(name: string): SandboxProviderFactory | undefined;
  list(): string[];
  /** The registration options a provider was registered with (settings, pricing, version). */
  describe?(name: string): SandboxProviderRegistration | undefined;
}
