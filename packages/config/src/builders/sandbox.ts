import type { SandboxProviderSettingField } from '@ethosagent/types';
import {
  PLUGIN_PROVIDER_NAME_RE,
  SANDBOX_SETTING_KEY,
  SANDBOX_WORKLOAD_KINDS,
  type SandboxCapabilities,
  type SandboxWorkloadKind,
} from '@ethosagent/types';
import type { EthosConfig } from '../config-types';
import { parseConfigScalar } from '../scalar';
import { secretRefForConfigKey, secretRefFromValue } from '../secrets';
import type { ResolvedSandboxConfig, SandboxConfig } from '../section-types';
import {
  isPluginSettingKey,
  parseTrustedPluginIds,
  pluginSandboxProviderConfig,
  sandboxPluginOf,
} from './sandbox-plugin';
import { buildSandboxProxy, resolveSandboxProxy } from './sandbox-proxy';
import { isOneOf, quotedList, splitList } from './utils';

/** The `execution.remote` values. `ssh` is the default and the pre-sandbox behaviour. */
export const SANDBOX_REMOTES = ['ssh', 'sandbox'] as const;

/** Bounds of every numeric Wave 0 key, shared with apps/web-api's write-side validation. */
export const SANDBOX_BOUNDS = {
  idleMinutes: { min: 2, max: 120 },
  backstopExtraMinutes: { min: 1, max: 60 },
  retainHours: { min: 0, max: 8760 },
  snapshotTtlHours: { min: 1, max: 8760 },
  cpu: { min: 1, max: 8 },
  memoryMb: { min: 512, max: 65_536 },
} as const;

/** `execution.sandbox.activity.bufferLines` bounds (plan 08 Task 1.5.1), shared with apps/web-api. */
export const SANDBOX_ACTIVITY_BUFFER_LINES = { min: 50, max: 5000 } as const;

/** `execution.sandbox.seed.git.depth` bounds (plan 08 Task 1.3), shared with apps/web-api. */
export const SANDBOX_SEED_DEPTH = { min: 1, max: 1000 } as const;

/** `execution.sandbox.workloads` values and default (plan 08 S8: all four). */
export const SANDBOX_WORKLOADS: readonly SandboxWorkloadKind[] = SANDBOX_WORKLOAD_KINDS;

/** Where `execution.sandbox.seed.git.tokenSecret` is vaulted (plan 08 Task 1.3). */
export const SANDBOX_SEED_TOKEN_REF = 'execution/sandbox/git_token';

/**
 * Why `execution.sandbox.seed.git.url` is refused, or `null`. The ONE definition for the
 * parser and apps/web-api's write path: `https://` without userinfo, `ssh://`, or scp form
 * (`user@host:path`); never a leading `-` (git would read it as an option), never `file://`,
 * `ext::` or a local path. Pinned by `__tests__/config-sandbox-seed.test.ts`.
 */
export function sandboxSeedUrlError(url: string): string | null {
  if (/^https:\/\/[^/]*@/i.test(url)) {
    return 'must not carry credentials; bind tokenSecret instead';
  }
  if (/^(?:https|ssh):\/\/[A-Za-z0-9][^\s]*$/i.test(url)) return null;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[^\s-][^\s]*$/.test(url)) return null;
  return 'must be an https:// or ssh:// URL, or scp form (user@host:path)';
}

/** Why `execution.sandbox.seed.git.ref` is refused, or `null`: a branch, tag or 40-hex commit. */
export function sandboxSeedRefError(ref: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..')) {
    return 'must be a branch, tag or commit: letters, digits, ".", "_", "/", "-", not starting with "-"';
  }
  return null;
}

/** `execution.sandbox.maxCostUsd` ceiling; the value must also be above 0. */
export const SANDBOX_MAX_COST_USD = 1_000_000;

/** Documented defaults (plan 08-sandbox-providers S15). `snapshotTtlHours` derives from `retainHours`. */
export const SANDBOX_DEFAULTS = {
  remote: 'ssh',
  idleMinutes: 5,
  backstopExtraMinutes: 5,
  retainHours: 24,
  activityBufferLines: 500,
  cpu: 2,
  memoryMb: 4096,
} as const;

/** One segment of a provider name (a built-in name, a plugin id, a plugin's provider name). */
const NAME_SEGMENT = '[a-z0-9][a-z0-9-]*';
/** An env var name the sandbox exec env accepts. */
export const SANDBOX_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Env names an operator binding may not set, because the value would change WHAT the sandbox
 * runs rather than hand a command a credential. Exact names: */
const RESERVED_ENV_NAMES = new Set([
  'PATH', // which binary `git`, `node`, `sh` resolve to
  'HOME', // where shells, git and package managers read their rc/config files
  'SHELL', // the shell tools spawn
  'IFS', // shell word splitting of every command
  'PROMPT_COMMAND', // run by bash before each prompt
  'PS4', // expanded (and can run code) under `set -x`
  'BASH_ENV', // sourced by every non-interactive bash
  'ENV', // sourced by sh/dash at startup
  'NODE_OPTIONS', // `--require` loads code into every node process
  'PYTHONPATH', // module search path: shadows stdlib imports
  'PYTHONSTARTUP', // file executed by every interactive python
  'PYTHONHOME', // replaces the python standard library
  'PERL5OPT', // `-M` loads code into every perl process
  'RUBYOPT', // `-r` loads code into every ruby process
  'GIT_SSH_COMMAND', // the command git runs for every ssh remote
  'GIT_SSH', // same, older spelling
  'GIT_EXEC_PATH', // where git finds its sub-commands
  'GIT_ASKPASS', // the program git runs to ask for credentials
  'GIT_TEMPLATE_DIR', // hooks copied into every clone
]);
/** Prefixes: dynamic-loader injection (LD_PRELOAD, LD_AUDIT, DYLD_INSERT_LIBRARIES, ...);
 *  git's env-supplied config (GIT_CONFIG_GLOBAL, GIT_CONFIG_COUNT/KEY_n/VALUE_n set
 *  `core.sshCommand` or `credential.helper`); and ETHOS_, which the seed engine and the contract
 *  kit use for their own per-exec vars (`ETHOS_GIT_TOKEN`, `ETHOS_PROBE`,
 *  extensions/execution-sandbox/src/seed.ts) — an operator binding must not shadow them. */
const RESERVED_ENV_PREFIXES = ['LD_', 'DYLD_', 'GIT_CONFIG', 'ETHOS_'];

/**
 * Why `execution.sandbox.env.<name>` is refused, or `null` when the name is allowed. The ONE
 * definition: `buildSandbox` drops a refused name with a warning, and apps/web-api's
 * `validateExecutionSandbox` (services/config/validate.ts) rejects it before any write. Pinned by
 * `__tests__/config-execution-sandbox.test.ts` ("drops the reserved env name") and
 * apps/web-api/src/__tests__/services/config-sandbox.service.test.ts ("refuses the reserved env name").
 */
export function sandboxEnvNameError(name: string): string | null {
  if (!SANDBOX_ENV_NAME.test(name)) return 'must be an UPPER_SNAKE_CASE variable name';
  if (RESERVED_ENV_NAMES.has(name) || RESERVED_ENV_PREFIXES.some((p) => name.startsWith(p))) {
    return 'is reserved: it would change what the sandbox runs, not pass a credential';
  }
  return null;
}
const REGION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TEMPLATE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_EGRESS_HOSTS = 100;

/** What kind of value one `execution.sandbox.providers.<name>.<field>` key holds. */
export type SandboxProviderFieldKind =
  | 'secret'
  | 'host'
  | 'template'
  | 'text'
  | 'enum'
  | 'integer'
  | 'number'
  | 'boolean';

/**
 * One `execution.sandbox.providers.<name>.<field>` key: its kind, whether it is vaulted, its
 * grammar. Every value is config.yaml text; `sandboxProviderFieldError` checks it by `kind`
 * (enum `options`, integer/number `min`..`max`, boolean `true|false`) and then `validate`.
 */
export interface SandboxProviderField {
  /**
   * `secret` a credential, `host` a bare hostname, `template` an image or template name,
   * `text` a free string (`validate` narrows it), `enum` one of `options`, `integer`/`number`
   * within `min`..`max`, `boolean` `true` or `false`.
   */
  kind: SandboxProviderFieldKind;
  /** Vaulted at `execution/<provider>/<snake_field>`; write-only in Settings; never in the factory `config`. */
  secret?: true;
  /** The values an `enum` field takes. */
  options?: readonly string[];
  /** Inclusive bounds of an `integer` or `number` field. */
  min?: number;
  max?: number;
  /** What the adapter uses when the key is unset, as config.yaml text (display only; never written). */
  default?: string;
  /**
   * The control is disabled (not hidden) when the provider's declared capability equals this
   * value, e.g. `{ capability: 'gpu', equals: false }`. Read by the Settings pane from
   * `execution.sandboxProviders`.
   */
  disabledWhen?: {
    capability: keyof SandboxCapabilities;
    equals: string | number | boolean | null;
  };
  /** Why a value is refused, or `null`; runs after the kind check. Absent = the kind check only. */
  validate?: (value: string) => string | null;
}

/** A provider-side name (an app, environment, team, project or interpreter id). */
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const providerIdError = (v: string): string | null =>
  PROVIDER_ID.test(v)
    ? null
    : 'must be letters, digits, ".", "_" or "-", not starting with a symbol';
/** A Fly app name: lowercase letters, digits and dashes. */
const FLY_APP = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A Modal GPU spec, `T4` or `A100:2` (the adapter's own check, extensions/execution-modal). */
const MODAL_GPU = /^[A-Za-z0-9-]+(:[1-9]\d*)?$/;
/** `<efs|s3files>|<fileSystemArn>|<accessPointArn>|/workspace` (`parseWorkspaceMount`, execution-agentcore). */
const AGENTCORE_MOUNT = /^(?:efs|s3files)\|arn:[^|\s]+\|arn:[^|\s]+\|\/workspace$/;

/** Shared by the two providers whose egress control cannot enforce every plan (plan 08 Wave 2). */
const ACCEPT_UNFILTERED_EGRESS: SandboxProviderField = { kind: 'boolean', default: 'false' };

/**
 * The per-provider keys `execution.sandbox.providers.<name>.<field>` (plan 08 Tasks 1.2, 2.1-2.5):
 * the ONE table the parser, the vault externaliser, apps/web-api's read/write/validate paths and
 * (through the web-contracts mirror `SandboxProviderFields`, pinned by
 * apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts) the Settings pane are driven
 * from. A `secret` field's ref is `secretRefForConfigKey` (secrets.ts). A field not listed is not
 * claimed, so it surfaces as an unread-key notice.
 */
export const SANDBOX_PROVIDER_FIELDS: Readonly<
  Record<string, Readonly<Record<string, SandboxProviderField>>>
> = {
  e2b: {
    apiKey: { kind: 'secret', secret: true },
    domain: { kind: 'host', validate: (v) => sandboxDomainError(v) },
    template: { kind: 'template', validate: (v) => sandboxTemplateError(v) },
  },
  modal: {
    tokenId: { kind: 'secret', secret: true },
    tokenSecret: { kind: 'secret', secret: true },
    app: { kind: 'text', default: 'ethos-sandbox', validate: providerIdError },
    environment: { kind: 'text', validate: providerIdError },
    template: { kind: 'template', validate: (v) => sandboxTemplateError(v) },
    snapshotTtlHours: {
      kind: 'number',
      min: 1,
      max: 8760,
      default: '720',
      disabledWhen: { capability: 'snapshot', equals: false },
    },
    snapshotOnExecEnd: {
      kind: 'boolean',
      default: 'true',
      disabledWhen: { capability: 'snapshot', equals: false },
    },
    gpu: {
      kind: 'text',
      disabledWhen: { capability: 'gpu', equals: false },
      validate: (v) => (MODAL_GPU.test(v) ? null : "must be a GPU spec such as 'T4' or 'A100:2'"),
    },
  },
  daytona: {
    apiKey: { kind: 'secret', secret: true },
    target: { kind: 'enum', options: ['us', 'eu'] },
    hibernate: { kind: 'enum', options: ['filesystem', 'memory'], default: 'filesystem' },
  },
  vercel: {
    token: { kind: 'secret', secret: true },
    teamId: { kind: 'text', validate: providerIdError },
    projectId: { kind: 'text', validate: providerIdError },
    plan: { kind: 'enum', options: ['hobby', 'pro'], default: 'hobby' },
    image: { kind: 'template', validate: (v) => sandboxTemplateError(v) },
  },
  agentcore: {
    accessKeyId: { kind: 'secret', secret: true },
    secretAccessKey: { kind: 'secret', secret: true },
    sessionToken: { kind: 'secret', secret: true },
    region: { kind: 'text', validate: (v) => sandboxRegionError(v) },
    codeInterpreterId: {
      kind: 'text',
      default: 'aws.codeinterpreter.v1',
      validate: providerIdError,
    },
    networkMode: { kind: 'enum', options: ['SANDBOX', 'PUBLIC', 'VPC'], default: 'SANDBOX' },
    workspaceMount: {
      kind: 'text',
      validate: (v) =>
        AGENTCORE_MOUNT.test(v)
          ? null
          : "must be '<efs|s3files>|<fileSystemArn>|<accessPointArn>|/workspace'",
    },
    acceptUnfilteredEgress: ACCEPT_UNFILTERED_EGRESS,
  },
  'fly-machines': {
    apiToken: { kind: 'secret', secret: true },
    app: {
      kind: 'text',
      validate: (v) =>
        FLY_APP.test(v) ? null : 'must be a Fly app name: lowercase letters, digits, dashes',
    },
    region: { kind: 'text', validate: (v) => sandboxRegionError(v) },
    volumeSizeGb: { kind: 'integer', min: 1, max: 500, default: '5' },
    image: {
      kind: 'template',
      default: 'docker.io/library/ubuntu:24.04',
      validate: (v) => sandboxTemplateError(v),
    },
    acceptUnfilteredEgress: ACCEPT_UNFILTERED_EGRESS,
  },
  // The dev fake (ETHOS_SANDBOX_FAKE=1 only; plan 08 Wave 4): whether it declares a credential
  // proxy, so a local drill can show both the proxied and the refused path.
  fake: {
    credentialProxy: { kind: 'boolean', default: 'false' },
  },
};

/**
 * Why `value` is refused for a provider field, or `null`: the kind check (enum `options`,
 * integer/number bounds, boolean `true|false`), then the field's own `validate`. A secret's value
 * is the operator's (its reference shape is `sandboxSecretRefError`'s). The ONE definition for
 * `buildSandbox` and apps/web-api's `validateExecutionSandbox`; web-contracts mirrors the kind
 * check as `sandboxProviderFieldValueError`. Pinned by `__tests__/config-sandbox-providers.test.ts`.
 */
export function sandboxProviderFieldError(
  spec: SandboxProviderField,
  value: string,
): string | null {
  if (spec.kind === 'enum') {
    const options = spec.options ?? [];
    if (!options.includes(value)) return `must be one of ${quotedList(options)}`;
  } else if (spec.kind === 'integer' || spec.kind === 'number') {
    const n = Number(value);
    const ok =
      value.trim() !== '' && (spec.kind === 'integer' ? Number.isInteger(n) : Number.isFinite(n));
    const lo = spec.min ?? Number.NEGATIVE_INFINITY;
    const hi = spec.max ?? Number.POSITIVE_INFINITY;
    if (!ok || n < lo || n > hi) {
      return `must be ${spec.kind === 'integer' ? 'an integer' : 'a number'} from ${spec.min} to ${spec.max}`;
    }
  } else if (spec.kind === 'boolean' && value !== 'true' && value !== 'false') {
    return 'must be true or false';
  }
  return spec.validate?.(value) ?? null;
}

/**
 * Why a write-only sandbox secret value for `key` (an `env.<NAME>`, a provider credential, the
 * seed token) is refused, or `null`. A plain value is the secret itself; a `${secrets:…}`
 * reference is accepted only when it is the key's own vault ref (a round-tripped line), so a
 * Settings write cannot point a sandbox at another secret. Used by apps/web-api's
 * `validateExecutionSandbox`; pinned by `__tests__/config-sandbox-providers.test.ts`.
 */
export function sandboxSecretRefError(
  value: string,
  key: string,
  /** The key's own vault ref; default `secretRefForConfigKey(key)` (a plugin passes its own). */
  ownRef: string | null = secretRefForConfigKey(key),
): string | null {
  if (!value.includes('${secrets:')) return null;
  return secretRefFromValue(value) === ownRef
    ? null
    : 'must be the value itself; a reference to another secret is refused';
}

/** Whether `execution.sandbox.providers.<name>.<field>` is a vaulted credential. */
export function isSandboxProviderSecret(name: string, field: string): boolean {
  return SANDBOX_PROVIDER_FIELDS[name]?.[field]?.secret === true;
}

const PROVIDER_KEYS = Object.entries(SANDBOX_PROVIDER_FIELDS)
  .map(([name, fields]) => `${name}\\.(?:${Object.keys(fields).join('|')})`)
  .join('|');

/** A plugin provider's key, `<pluginId>/<name>.<key>`; its fields are applied later (sandbox-plugin.ts). */
const PLUGIN_PROVIDER_KEY = `${NAME_SEGMENT}\\/${NAME_SEGMENT}\\.${SANDBOX_SETTING_KEY.source.slice(1, -1)}`;

/** `execution.remote` or `execution.sandbox.<field>`; group 1 is the key after `execution.`. */
export const SANDBOX_LINE = new RegExp(
  `^execution\\.(remote|sandbox\\.(?:provider|idleMinutes|backstopExtraMinutes|retainHours|` +
    `snapshotTtlHours|maxCostUsd|egress\\.allow|region|template|cpu|memoryMb|workloads|` +
    `seed\\.git\\.(?:url|ref|depth|tokenSecret)|seed\\.reuseSnapshot|activity\\.bufferLines|` +
    `trustedPlugins|probe|for\\.[A-Za-z0-9][\\w-]*|env\\.[A-Z_][A-Z0-9_]*|` +
    `proxy\\.[A-Z_][A-Z0-9_]*\\.(?:enabled|hosts|header|prefix)|` +
    `providers\\.(?:${PROVIDER_KEYS}|${PLUGIN_PROVIDER_KEY}))):\\s*(.+)$`,
);

/** Whether a flat config key (`execution.sandbox.cpu`, `execution.remote`, ...) is one `buildSandbox` reads. */
export function isSandboxConfigKey(key: string): boolean {
  return SANDBOX_LINE.test(`${key}: x`);
}

/** The one definition of a provider name, for the config parser and the web write path. */
export function sandboxProviderNameError(value: string): string | null {
  return PLUGIN_PROVIDER_NAME_RE.test(value)
    ? null
    : "must be a provider name like 'e2b' or 'acme/cloud'";
}

/** Why `execution.sandbox.region` is refused, or `null`; shared with the web write path. */
export function sandboxRegionError(value: string): string | null {
  return REGION.test(value) ? null : 'must be a region name: letters, digits, dots, dashes';
}

/** Why `execution.sandbox.template` is refused, or `null`; shared with the web write path. */
export function sandboxTemplateError(value: string): string | null {
  return TEMPLATE.test(value) ? null : 'must be an image or template name';
}

/** Why one `execution.sandbox.egress.allow` entry is refused, or `null` for a hostname or `*.suffix`. */
export function sandboxHostError(host: string): string | null {
  if (host.length === 0 || host.length > 253) return 'must be 1-253 characters';
  const body = host.startsWith('*.') ? host.slice(2) : host;
  const labels = body.split('.');
  if (labels.length === 0 || !labels.every((l) => HOST_LABEL.test(l))) {
    return "must be a hostname like 'github.com' or a '*.' suffix like '*.npmjs.org'";
  }
  return null;
}

/** Why `execution.sandbox.providers.<name>.domain` is refused, or `null` for a bare hostname. */
export function sandboxDomainError(value: string): string | null {
  if (value.startsWith('*.')) return "must be a hostname like 'e2b.app', not a '*.' pattern";
  return sandboxHostError(value) === null ? null : "must be a hostname like 'e2b.app'";
}

/**
 * What a provider factory receives as `ctx.config` (`SandboxProviderFactory`, packages/types):
 * the provider's block minus every `secret` field. The provider reads its credential from the
 * vault itself. A plugin provider (`<pluginId>/<name>`) gets only the valid values of the fields
 * it declared (`settings`; none declared, nothing passed): `pluginSandboxProviderConfig`. Pinned
 * by `__tests__/config-sandbox-providers.test.ts` and `__tests__/config-sandbox-plugin.test.ts`.
 */
export function sandboxProviderFactoryConfig(
  r: ResolvedSandboxConfig,
  name: string,
  settings?: readonly SandboxProviderSettingField[],
): Record<string, string> {
  if (sandboxPluginOf(name) !== undefined) {
    return pluginSandboxProviderConfig(name, settings, r.providers[name]).config;
  }
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(r.providers[name] ?? {})) {
    if (!isSandboxProviderSecret(name, field)) out[field] = value;
  }
  return out;
}

/** Defaults applied. The snapshot TTL follows `retainHours` x 7 unless set. */
export function resolveSandbox(c: SandboxConfig | undefined): ResolvedSandboxConfig {
  const retainHours = c?.retainHours ?? SANDBOX_DEFAULTS.retainHours;
  const { min, max } = SANDBOX_BOUNDS.snapshotTtlHours;
  return {
    remote: c?.remote ?? SANDBOX_DEFAULTS.remote,
    provider: c?.provider,
    for: c?.for ?? {},
    idleMinutes: c?.idleMinutes ?? SANDBOX_DEFAULTS.idleMinutes,
    backstopExtraMinutes: c?.backstopExtraMinutes ?? SANDBOX_DEFAULTS.backstopExtraMinutes,
    retainHours,
    snapshotTtlHours: c?.snapshotTtlHours ?? Math.min(max, Math.max(min, retainHours * 7)),
    maxCostUsd: c?.maxCostUsd,
    activityBufferLines: c?.activity?.bufferLines ?? SANDBOX_DEFAULTS.activityBufferLines,
    egressAllow: c?.egress?.allow,
    region: c?.region,
    template: c?.template,
    cpu: c?.cpu ?? SANDBOX_DEFAULTS.cpu,
    memoryMb: c?.memoryMb ?? SANDBOX_DEFAULTS.memoryMb,
    env: c?.env ?? {},
    proxy: resolveSandboxProxy(c?.proxy),
    providers: c?.providers ?? {},
    workloads: c?.workloads ?? [...SANDBOX_WORKLOADS],
    // Fail closed: an absent or unparsable list trusts no plugin (plan 08 S14).
    trustedPlugins: c?.trustedPlugins ?? [],
    probe: c?.probe ?? false,
    seed:
      c?.seed?.git?.url === undefined
        ? undefined
        : {
            url: c.seed.git.url,
            ref: c.seed.git.ref ?? 'main',
            depth: c.seed.git.depth ?? 1,
            tokenSecret: c.seed.git.tokenSecret,
            reuseSnapshot: c.seed.reuseSnapshot ?? true,
          },
  };
}

/**
 * The `execution.sandbox.*` block and `execution.remote`, from the flat keys
 * `takeExecutionLine` collected (key = the config key without `execution.`).
 *
 * Warnings, never errors: the gateway exits on a parse error, and a bad sandbox
 * value must not take down personalities that never use a sandbox. An integer
 * outside its bounds is clamped to the nearest bound; anything else that does
 * not parse is dropped, so the default applies. Every warning names the key
 * exactly as it appears in config.yaml. Pinned by
 * `__tests__/config-execution-sandbox.test.ts`.
 */
export function buildSandbox(kv: Record<string, string>): {
  sandbox?: EthosConfig['executionSandbox'];
  warnings: string[];
} {
  const warnings: string[] = [];
  const out: SandboxConfig = {};
  const warn = (key: string, raw: string, why: string) =>
    warnings.push(`execution.${key}: invalid value '${raw}' (${why}); ignored.`);

  const int = (
    field: keyof typeof SANDBOX_BOUNDS | 'seed.git.depth' | 'activity.bufferLines',
    bounds: { min: number; max: number } = field === 'seed.git.depth'
      ? SANDBOX_SEED_DEPTH
      : field === 'activity.bufferLines'
        ? SANDBOX_ACTIVITY_BUFFER_LINES
        : SANDBOX_BOUNDS[field],
  ): number | undefined => {
    const key = `sandbox.${field}`;
    const raw = kv[key];
    if (raw === undefined) return undefined;
    const { min, max } = bounds;
    const n = Number(raw);
    if (!Number.isInteger(n)) {
      warn(key, raw, `expected an integer between ${min} and ${max}`);
      return undefined;
    }
    const clamped = Math.min(max, Math.max(min, n));
    if (clamped !== n) {
      warnings.push(`execution.${key}: ${n} is outside ${min}-${max}; using ${clamped}.`);
    }
    return clamped;
  };
  const text = (key: string, error: (v: string) => string | null): string | undefined => {
    const raw = kv[key];
    if (raw === undefined) return undefined;
    const why = error(raw);
    if (why === null) return raw;
    warn(key, raw, why);
    return undefined;
  };
  const put = <K extends keyof SandboxConfig>(k: K, v: SandboxConfig[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };

  const remote = kv.remote;
  if (remote !== undefined) {
    if (isOneOf(SANDBOX_REMOTES, remote)) out.remote = remote;
    else warn('remote', remote, `expected ${quotedList(SANDBOX_REMOTES)}`);
  }
  put('provider', text('sandbox.provider', sandboxProviderNameError));
  const forMap: Record<string, string> = {};
  const env: Record<string, string> = {};
  const providers: Record<string, Record<string, string>> = {};
  for (const key of Object.keys(kv)) {
    const raw = kv[key] ?? '';
    if (key.startsWith('sandbox.providers.')) {
      const [name = '', field = ''] = key.slice('sandbox.providers.'.length).split('.');
      const spec = SANDBOX_PROVIDER_FIELDS[name]?.[field];
      // A plugin's value is kept raw; its declared fields check it once the plugin is loaded.
      const plugin = sandboxPluginOf(name) !== undefined && isPluginSettingKey(field);
      const value = spec
        ? text(key, (v) => sandboxProviderFieldError(spec, v))
        : plugin
          ? raw
          : undefined;
      if (value !== undefined) providers[name] = { ...providers[name], [field]: value };
    } else if (key.startsWith('sandbox.for.')) {
      const provider = text(key, sandboxProviderNameError);
      if (provider !== undefined) forMap[key.slice('sandbox.for.'.length)] = provider;
    } else if (key.startsWith('sandbox.env.')) {
      const name = key.slice('sandbox.env.'.length);
      const why = sandboxEnvNameError(name);
      if (why === null) env[name] = raw;
      else warnings.push(`execution.${key}: ${why}; ignored.`);
    }
  }
  if (Object.keys(forMap).length > 0) out.for = forMap;
  if (Object.keys(env).length > 0) out.env = env;
  const proxy = buildSandboxProxy(kv, new Set(Object.keys(env)), warnings);
  if (proxy) out.proxy = proxy;
  if (Object.keys(providers).length > 0) out.providers = providers;
  put('idleMinutes', int('idleMinutes'));
  put('backstopExtraMinutes', int('backstopExtraMinutes'));
  put('retainHours', int('retainHours'));
  put('snapshotTtlHours', int('snapshotTtlHours'));
  const bufferLines = int('activity.bufferLines');
  if (bufferLines !== undefined) out.activity = { bufferLines };
  const rawCost = kv['sandbox.maxCostUsd'];
  if (rawCost !== undefined) {
    const n = Number(rawCost);
    if (Number.isFinite(n) && n > 0 && n <= SANDBOX_MAX_COST_USD) out.maxCostUsd = n;
    else warn('sandbox.maxCostUsd', rawCost, 'expected a number above 0');
  }
  const rawAllow = kv['sandbox.egress.allow'];
  if (rawAllow !== undefined) {
    const hosts: string[] = [];
    for (const host of splitList(rawAllow).map((h) => h.toLowerCase())) {
      const why = sandboxHostError(host);
      if (why === null) hosts.push(host);
      else warn('sandbox.egress.allow', host, why);
    }
    if (hosts.length > MAX_EGRESS_HOSTS) {
      warn('sandbox.egress.allow', `${hosts.length} hosts`, `at most ${MAX_EGRESS_HOSTS}`);
    } else if (hosts.length > 0) out.egress = { allow: hosts };
  }
  const rawTrusted = kv['sandbox.trustedPlugins'];
  if (rawTrusted !== undefined) {
    out.trustedPlugins = parseTrustedPluginIds(
      'execution.sandbox.trustedPlugins',
      rawTrusted,
      warnings,
    );
  }
  const rawProbe = kv['sandbox.probe'];
  if (rawProbe === 'true' || rawProbe === 'false') out.probe = rawProbe === 'true';
  else if (rawProbe !== undefined) warn('sandbox.probe', rawProbe, 'expected true or false');
  put('region', text('sandbox.region', sandboxRegionError));
  put('template', text('sandbox.template', sandboxTemplateError));
  put('cpu', int('cpu'));
  put('memoryMb', int('memoryMb'));
  const rawWorkloads = kv['sandbox.workloads'];
  if (rawWorkloads !== undefined) {
    const kinds: SandboxWorkloadKind[] = [];
    for (const kind of splitList(rawWorkloads)) {
      if (isOneOf(SANDBOX_WORKLOADS, kind)) kinds.push(kind);
      else warn('sandbox.workloads', kind, `expected ${quotedList(SANDBOX_WORKLOADS)}`);
    }
    if (kinds.length > 0) out.workloads = [...new Set(kinds)];
  }
  const git: NonNullable<NonNullable<SandboxConfig['seed']>['git']> = {};
  const url = text('sandbox.seed.git.url', sandboxSeedUrlError);
  if (url !== undefined) git.url = url;
  const ref = text('sandbox.seed.git.ref', sandboxSeedRefError);
  if (ref !== undefined) git.ref = ref;
  const depth = int('seed.git.depth');
  if (depth !== undefined) git.depth = depth;
  const token = kv['sandbox.seed.git.tokenSecret'];
  if (token !== undefined) git.tokenSecret = token;
  const rawReuse = kv['sandbox.seed.reuseSnapshot'];
  const reuse = rawReuse === 'true' ? true : rawReuse === 'false' ? false : undefined;
  if (rawReuse !== undefined && reuse === undefined) {
    warn('sandbox.seed.reuseSnapshot', rawReuse, 'expected true or false');
  }
  if (Object.keys(git).length > 0 || reuse !== undefined) {
    out.seed = {
      ...(Object.keys(git).length > 0 ? { git } : {}),
      ...(reuse !== undefined ? { reuseSnapshot: reuse } : {}),
    };
  }
  return { sandbox: Object.keys(out).length > 0 ? out : undefined, warnings };
}

/**
 * Claim one `execution.remote` / `execution.sandbox.*` config line into `kv`, keyed by the
 * part after `execution.`. A line the allowlist does not name matches nothing and is
 * reported as unread by `ConfigKeyUse.unclaimed`, like every other stray dotted key.
 */
export function takeSandboxLine(line: string, kv: Record<string, string>): boolean {
  // A bare `…proxy.<NAME>.prefix:` is an empty prefix (the web writer's spelling of '').
  const empty = line.match(/^execution\.(sandbox\.proxy\.[A-Z_][A-Z0-9_]*\.prefix):\s*$/);
  if (empty?.[1]) {
    kv[empty[1]] = '';
    return true;
  }
  const m = line.match(SANDBOX_LINE);
  if (!m?.[1] || m[2] === undefined) return false;
  kv[m[1]] = parseConfigScalar(m[2]);
  return true;
}
