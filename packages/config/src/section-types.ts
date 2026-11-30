/**
 * FW-16 / context-economy Phase 1 — user-defined `/name` shortcuts.
 * `exec` runs an operator-authored shell command; `reply` returns a canned
 * string with no shell involved. `gateway: true` (default false) exposes the
 * command to channel messages via the `gateway_message` claiming hook;
 * `channels` optionally restricts that exposure to the listed platforms.
 * Channel text is only ever exact-matched against `/name` — it is never
 * interpolated into `command`.
 */
export type QuickCommandConfig =
  | { type: 'exec'; command: string; gateway?: boolean; channels?: string[] }
  | { type: 'reply'; reply: string; gateway?: boolean; channels?: string[] };

/**
 * Auxiliary model wiring for non-primary work. Today the only consumer is
 * context compression: `semantic_summary` runs its summarizer on this
 * (typically cheap) model so a compacting turn costs ~one Haiku-tier call
 * instead of a full main-model re-prompt. `provider` / `apiKey` / `baseUrl`
 * default to the primary provider's values when unset.
 */
export interface AuxiliaryCompressionConfig {
  model: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * tools-vision P2 — auxiliary vision model wiring. `vision_analyze` uses this
 * (typically vision-capable) model when the active personality's primary
 * model can't handle images / PDFs, or when the user wants to route vision
 * traffic to a cheaper model. `provider` / `apiKey` / `baseUrl` default to
 * the primary provider's values when unset, same as compression.
 */
export interface AuxiliaryVisionConfig {
  model: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * tools-web — auxiliary model for web_extract summarization. Same shape as
 * compression/vision. When set, web_extract summarizes large pages via this
 * (typically cheap) model instead of returning truncated raw text.
 */
export interface AuxiliaryWebConfig {
  model: string;
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * tools-web — web search/extract backend selection, plus the web API
 * server's bind address, port, and CORS origins (`web.host` / `web.port` /
 * `web.corsOrigins`). Two unrelated features share this block because the
 * config-file key is `web.*` in both cases — do not split into two
 * top-level `web:` keys.
 */
export interface WebConfig {
  search_backend?: 'exa' | 'tavily' | 'brave';
  extract_backend?: 'htmltext';
  /** `--web-host` / `ETHOS_WEB_HOST` default when unset. */
  host?: string;
  /** `--web-port` / `ETHOS_WEB_PORT` default when unset. */
  port?: number;
  /** `ETHOS_API_CORS_ORIGINS` default when unset. Comma-separated origins or `*`. */
  corsOrigins?: string;
  /**
   * Self-hosted SearXNG metasearch endpoint (`web.searxng.url`) — an optional
   * extra rung for `web_search`. Absent means the rung is not offered. Taken
   * verbatim, like `host` and `corsOrigins`: every other string in this block
   * is unvalidated and a wrong endpoint fails loudly at the first search.
   */
  searxng?: { url: string };
}

/**
 * Remote model catalog configuration. Controls how Ethos fetches and caches
 * the centralized model metadata catalog (capabilities, context windows, pricing).
 */
export interface ModelCatalogConfig {
  /** Whether remote catalog fetching is enabled. Default true. */
  enabled?: boolean;
  /** URL of the catalog JSON endpoint. Default: https://ethos-agent.ai/api/model-catalog.json */
  url?: string;
  /** Cache TTL in hours. Default: 24. */
  ttlHours?: number;
  /** Per-provider URL overrides for catalog endpoints. */
  providers?: Record<string, { url: string }>;
}

export interface AwsSecretsConfig {
  enabled?: boolean;
  region?: string;
  prefix?: string;
  endpoint?: string;
}

export interface AwsConfig {
  secrets?: AwsSecretsConfig;
}

/**
 * Langfuse export target (analytics-observability plan, Part E / D7).
 * `secretKey` is a real credential and is vaulted like every other provider
 * secret in this codebase (see `SECRET_FIELD_NAMES`); `publicKey` is not —
 * Langfuse's own docs treat it the same as a client id.
 */
export interface TelemetryLangfuseExportConfig {
  /** Default false — export is opt-in. */
  enabled?: boolean;
  baseUrl?: string;
  publicKey?: string;
  secretKey?: string;
}

/**
 * OTLP/HTTP export target (otlp-export plan, §4.4 / D7 / D8). Every header
 * VALUE is a credential: header names are free (`Authorization`,
 * `x-honeycomb-team`, `api-key`), so there is no safe subset to leave
 * plaintext — each `headers.<Name>` value is vaulted as
 * `telemetry/export/otlp/headers/<Name>` on write and resolved on read.
 * OTel env vars override `endpoint`/`headers` but never enable export;
 * `resolveOtlpSettings` in `@ethosagent/export-otlp` applies that precedence.
 */
export interface TelemetryOtlpExportConfig {
  /** Default false — export is opt-in (env vars never enable it). */
  enabled?: boolean;
  /** Base URL; `/v1/traces` is appended by the exporter. */
  endpoint?: string;
  /** Collector headers by name. Every value is vaulted (D7). */
  headers?: Record<string, string>;
  /** Default false — tool args and event cause/details stay local (D6). */
  includeContent?: boolean;
  /** Poll interval. Default 15000ms. */
  intervalMs?: number;
  /** Unexported traces older than this are dropped, not shipped (D11).
   *  Default 86400000ms (24h). */
  backlogMaxAgeMs?: number;
}

export interface TelemetryExportConfig {
  langfuse?: TelemetryLangfuseExportConfig;
  otlp?: TelemetryOtlpExportConfig;
}

export interface TelemetryConfig {
  export?: TelemetryExportConfig;
}

/**
 * On-disk schema version for `~/.ethos/config.yaml`. Bump on a breaking
 * field rename, type change, or required-field addition; do NOT bump on
 * additive optional fields. The loader uses this to drive migrations in
 * future releases without guessing whether an unknown field is an
 * operator typo or an older shape.
 *
 * Current shape lives at version 1. Pre-versioned configs (created before
 * this field shipped) load with a one-line deprecation warning and are
 * treated as `1`; the writer always emits the current value going
 * forward.
 */
export const CURRENT_ETHOS_CONFIG_SCHEMA_VERSION = 1;

/** The personality `parseConfigYaml` falls back to when `personality:` is
 *  absent — surfaced by `resolveEffectiveConfig` as source `default`. */
export const DEFAULT_PERSONALITY_ID = 'researcher';

/** Scale-to-zero idle watcher (moved out of config-types.ts's inline member type, size ratchet). */
export interface IdleWatcherConfig {
  /** Arming gate 1. Default false — the watcher is not even constructed. */
  enabled?: boolean;
  /** Arming gate 5 — consecutive idle duration required before exit fires. */
  idleThresholdMs?: number;
  /** Arming gate 4 — no evaluation for this long after boot. */
  startupCooldownMs?: number;
  /** How often the idle predicate is sampled. */
  checkIntervalMs?: number;
  /** Arming gate 3 — operator attestation that a wake path exists. */
  wakePathConfirmed?: boolean;
}

/** Global share-link switch (plan share-links D11). Absent means off and nothing excluded. */
export interface ShareLinksConfig {
  /** Default false. Only a literal `true` turns share links on. */
  enabled?: boolean;
  /** Personality ids whose sessions cannot be shared (comma-separated in config.yaml). */
  excludePersonalities?: string[];
}

export interface NodesConfig {
  /** Operator switch for laptop tool nodes (plan laptop-tool-node D18). Default false: no /node routes, no node_* tools. */
  enabled?: boolean;
}

/** World model block (plan world-model 4.6). Absent means off. Read via `resolveWorld`. */
export interface WorldConfig {
  /** Default false. Off means no world tools, no injector and no extraction are composed. */
  enabled?: boolean;
  /** Default 2400, clamped to [0, 8000]. Budget of the world block in the dynamic tail. */
  contextMaxChars?: number;
  /** Default 2. Graph hops the injector expands from a seed entity. */
  contextHops?: 1 | 2;
  /** Default 'off'. 'propose' sends extracted facts to the proposal queue (plan P6). */
  extraction?: 'off' | 'propose';
  /** Defaults 500 / 30. */
  proposals?: { cap?: number; ttlDays?: number };
}

/**
 * `desktop.*` block (plan 08 Task 3.1): the computer-use desktop container. Absent means off.
 * Every field is optional and defaults per {@link ResolvedDesktopConfig}; read via `resolveDesktop`.
 * Flat keys, e.g. `desktop.resolution.width: 1280`. Validation: builders/desktop.ts `buildDesktop`.
 */
export interface DesktopConfig {
  /** Default false. Off registers no `desktop_*` tool. */
  enabled?: boolean;
  /** Default 'off'. Native provider toolsets stay off until the M7 A/B. */
  native?: 'auto' | 'off';
  /** `<image>@sha256:<64 hex>`. Required when `enabled`. */
  image?: string;
  variant?: 'base' | 'office';
  /** Default 1280x800; width 640-1920, height 480-1080. */
  resolution?: { width?: number; height?: number };
  /** Default 'none'. */
  network?: 'none' | 'proxy';
  limits?: { memoryMb?: number; cpus?: number; shmMb?: number; pids?: number };
  idleTimeoutMin?: number;
  maxStepsPerRun?: number;
  maxRunMinutes?: number;
  settle?: { pollMs?: number; maxMs?: number };
  /** `keepScreenshots` must stay below `ceiling`. */
  context?: { keepScreenshots?: number; ceiling?: number };
  takeover?: { waitMs?: number };
  recording?: { frames?: boolean; video?: boolean; retainDays?: number };
}

/** {@link DesktopConfig} with every default applied. `image` stays optional: it has none. */
export interface ResolvedDesktopConfig {
  enabled: boolean;
  native: 'auto' | 'off';
  image: string | undefined;
  variant: 'base' | 'office';
  resolution: { width: number; height: number };
  network: 'none' | 'proxy';
  limits: { memoryMb: number; cpus: number; shmMb: number; pids: number };
  idleTimeoutMin: number;
  maxStepsPerRun: number;
  maxRunMinutes: number;
  settle: { pollMs: number; maxMs: number };
  context: { keepScreenshots: number; ceiling: number };
  takeover: { waitMs: number };
  recording: { frames: boolean; video: boolean; retainDays: number };
}

/**
 * `execution.sandbox.*` and `execution.remote` (plan 08-sandbox-providers Task 0.10): the cloud
 * sandbox provider selection and its policy. Absent means defaults. Every field is optional;
 * read via `resolveSandbox`. Parsed and bounded by builders/sandbox.ts `buildSandbox`.
 */
export interface SandboxConfig {
  /** `execution.remote`: where a remote posture runs. Default 'ssh'. */
  remote?: 'ssh' | 'sandbox';
  /** `execution.sandbox.provider`: the deployment default provider, e.g. `e2b` or `acme/cloud`. */
  provider?: string;
  /** `execution.sandbox.for.<personalityId>`: per-personality provider override. */
  for?: Record<string, string>;
  /** Policy (live): idle minutes before hibernate. Default 5, 2-120. */
  idleMinutes?: number;
  /** Policy (live): minutes past `idleMinutes` for the provider-side backstop. Default 5, 1-60. */
  backstopExtraMinutes?: number;
  /** Policy (live): hours a finished workspace is kept. Default 24, 0-8760. */
  retainHours?: number;
  /** Policy (live): hours a snapshot lives. Default `retainHours` x 7, 1-8760. */
  snapshotTtlHours?: number;
  /** Policy (live): per-workspace compute cost cap in USD. Unset means no cap. */
  maxCostUsd?: number;
  /** Policy (live): activity feed lines kept per workspace. Default 500, 50-5000. */
  activity?: { bufferLines?: number };
  /** Operator egress ceiling; every personality's allowlist is narrowed to it. */
  egress?: { allow?: string[] };
  region?: string;
  template?: string;
  /** Default 2, 1-8. */
  cpu?: number;
  /** Default 4096, 512-65536. */
  memoryMb?: number;
  /** Env injected per exec. Every value is a `${secrets:execution/sandbox/env/<NAME>}` reference. */
  env?: Record<string, string>;
  /** `execution.sandbox.proxy.<NAME>.*` (routing, plan 08 Wave 4): inject `env.<NAME>` outside the box. */
  proxy?: Record<string, SandboxProxyConfig>;
  /**
   * `execution.sandbox.providers.<name>.<field>` (`SANDBOX_PROVIDER_FIELDS`). A credential
   * field holds a `${secrets:execution/<name>/<snake_field>}` reference. A plugin provider's
   * (`<pluginId>/<name>`) values are kept raw here; its declared fields check them later
   * (`pluginSandboxProviderConfig`); a secret one is `${secrets:execution/<pluginId>/<name>/<key>}`.
   */
  providers?: Record<string, Record<string, string>>;
  /** `execution.sandbox.workloads` (routing): kinds that run in the sandbox. Default all four. */
  workloads?: import('@ethosagent/types').SandboxWorkloadKind[];
  /** `execution.sandbox.trustedPlugins` (routing): plugin ids whose providers may resolve (S14). */
  trustedPlugins?: string[];
  /** `execution.sandbox.probe` (routing): also probe first-party providers at startup (S13). */
  probe?: boolean;
  /** `execution.sandbox.seed.*` (routing): seed a new workspace from git (plan 08 S7). */
  seed?: {
    /** `tokenSecret` holds `${secrets:execution/sandbox/git_token}`. Depth 1-1000. */
    git?: { url?: string; ref?: string; depth?: number; tokenSecret?: string };
    reuseSnapshot?: boolean;
  };
}

/** One `execution.sandbox.proxy.<NAME>` entry as parsed (builders/sandbox-proxy.ts). */
export interface SandboxProxyConfig {
  enabled?: boolean;
  /** Exact lowercase hostnames. */
  hosts?: string[];
  header?: string;
  prefix?: string;
  /** Set when a field was refused: the binding is refused, never put back in env. Not written. */
  invalid?: string;
}

/** A proxy entry with defaults applied (`resolveSandboxProxy`). */
export interface ResolvedSandboxProxy {
  enabled: boolean;
  hosts: string[];
  /** Default `Authorization`. */
  header: string;
  /** Default `Bearer ` for `Authorization`, else empty. */
  prefix: string;
  /** Why the binding is refused (a bad value, or enabled with no host). */
  error?: string;
}

/** The seed block with defaults applied; present only when `seed.git.url` is set. */
export interface ResolvedSandboxSeed {
  url: string;
  ref: string;
  depth: number;
  tokenSecret: string | undefined;
  reuseSnapshot: boolean;
}

/** {@link SandboxConfig} with every default applied. */
export interface ResolvedSandboxConfig {
  remote: 'ssh' | 'sandbox';
  provider: string | undefined;
  for: Record<string, string>;
  idleMinutes: number;
  backstopExtraMinutes: number;
  retainHours: number;
  snapshotTtlHours: number;
  maxCostUsd: number | undefined;
  activityBufferLines: number;
  egressAllow: string[] | undefined;
  region: string | undefined;
  template: string | undefined;
  cpu: number;
  memoryMb: number;
  env: Record<string, string>;
  proxy: Record<string, ResolvedSandboxProxy>;
  providers: Record<string, Record<string, string>>;
  workloads: import('@ethosagent/types').SandboxWorkloadKind[];
  /** Empty when unset: no plugin provider resolves (fail closed). */
  trustedPlugins: string[];
  probe: boolean;
  seed: ResolvedSandboxSeed | undefined;
}
