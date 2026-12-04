// Mirrors of the `execution.sandbox.*` definitions in @ethosagent/config (`SANDBOX_BOUNDS`,
// `SANDBOX_ENV_NAME`, `SANDBOX_MAX_COST_USD`, `SANDBOX_SEED_DEPTH`, `SANDBOX_PROVIDER_FIELDS`,
// packages/config/src/builders/sandbox.ts).
// web-contracts cannot import packages/config, so the values are repeated here once, for the
// `config.update` schema and the Settings pane. Pinned equal to the originals by
// apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts.

import { SANDBOX_WORKLOAD_KINDS, type SandboxCapabilities } from '@ethosagent/types';
import type { SandboxSettingField } from './sandbox-provider-schemas';

/** Integer bounds of every numeric `execution.sandbox.*` key. */
export const SandboxBounds = {
  idleMinutes: { min: 2, max: 120 },
  backstopExtraMinutes: { min: 1, max: 60 },
  retainHours: { min: 0, max: 8760 },
  snapshotTtlHours: { min: 1, max: 8760 },
  cpu: { min: 1, max: 8 },
  memoryMb: { min: 512, max: 65_536 },
} as const;

/** `execution.sandbox.maxCostUsd` ceiling; the value must also be above 0. */
export const SandboxMaxCostUsd = 1_000_000;

/** An `execution.sandbox.env.<NAME>` variable name. */
export const SandboxEnvNameRegex = /^[A-Z_][A-Z0-9_]*$/;

/** `execution.sandbox.activity.bufferLines` bounds (mirror of `SANDBOX_ACTIVITY_BUFFER_LINES`). */
export const SandboxActivityBufferLines = { min: 50, max: 5000 } as const;

/** `execution.sandbox.seed.git.depth` bounds. */
export const SandboxSeedDepth = { min: 1, max: 1000 } as const;

/** `execution.sandbox.workloads` kinds, in the default order (all four); the types constant. */
export const SandboxWorkloadKinds = SANDBOX_WORKLOAD_KINDS;

/** What kind of value one provider field holds (mirror of `SandboxProviderFieldKind`). */
export type SandboxProviderFieldKind =
  | 'secret'
  | 'host'
  | 'template'
  | 'text'
  | 'enum'
  | 'integer'
  | 'number'
  | 'boolean';

/** One `execution.sandbox.providers.<name>.<field>` key (`SandboxProviderField` minus its validator). */
export interface SandboxProviderFieldSpec {
  kind: SandboxProviderFieldKind;
  /** Write-only: `config.get` returns only a redacted preview (`providerPreviews`). */
  secret?: true;
  /** The values an `enum` field takes. */
  options?: readonly string[];
  /** Inclusive bounds of an `integer` or `number` field. */
  min?: number;
  max?: number;
  /** The adapter's value when unset, as config.yaml text (display only). */
  default?: string;
  /** Disabled (not hidden) when the selected provider's declared capability equals this value. */
  disabledWhen?: {
    capability: keyof SandboxCapabilities;
    equals: string | number | boolean | null;
  };
}

const ACCEPT_UNFILTERED_EGRESS: SandboxProviderFieldSpec = { kind: 'boolean', default: 'false' };

/**
 * Every per-provider key, by provider then field: the mirror of `SANDBOX_PROVIDER_FIELDS`. The
 * `config.get`/`config.update` provider blocks, the Settings form, patch, index rows, applies
 * badges and the provider pane are all driven from it, so a new provider is one entry here plus
 * its labels (apps/web `lib/sandbox-providers.ts`).
 */
export const SandboxProviderFields: Readonly<
  Record<string, Readonly<Record<string, SandboxProviderFieldSpec>>>
> = {
  e2b: {
    apiKey: { kind: 'secret', secret: true },
    domain: { kind: 'host' },
    template: { kind: 'template' },
  },
  modal: {
    tokenId: { kind: 'secret', secret: true },
    tokenSecret: { kind: 'secret', secret: true },
    app: { kind: 'text', default: 'ethos-sandbox' },
    environment: { kind: 'text' },
    template: { kind: 'template' },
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
    gpu: { kind: 'text', disabledWhen: { capability: 'gpu', equals: false } },
  },
  daytona: {
    apiKey: { kind: 'secret', secret: true },
    target: { kind: 'enum', options: ['us', 'eu'] },
    hibernate: { kind: 'enum', options: ['filesystem', 'memory'], default: 'filesystem' },
  },
  vercel: {
    token: { kind: 'secret', secret: true },
    teamId: { kind: 'text' },
    projectId: { kind: 'text' },
    plan: { kind: 'enum', options: ['hobby', 'pro'], default: 'hobby' },
    image: { kind: 'template' },
  },
  agentcore: {
    accessKeyId: { kind: 'secret', secret: true },
    secretAccessKey: { kind: 'secret', secret: true },
    sessionToken: { kind: 'secret', secret: true },
    region: { kind: 'text' },
    codeInterpreterId: { kind: 'text', default: 'aws.codeinterpreter.v1' },
    networkMode: { kind: 'enum', options: ['SANDBOX', 'PUBLIC', 'VPC'], default: 'SANDBOX' },
    workspaceMount: { kind: 'text' },
    acceptUnfilteredEgress: ACCEPT_UNFILTERED_EGRESS,
  },
  'fly-machines': {
    apiToken: { kind: 'secret', secret: true },
    app: { kind: 'text' },
    region: { kind: 'text' },
    volumeSizeGb: { kind: 'integer', min: 1, max: 500, default: '5' },
    image: { kind: 'template', default: 'docker.io/library/ubuntu:24.04' },
    acceptUnfilteredEgress: ACCEPT_UNFILTERED_EGRESS,
  },
  /** The dev fake (`ETHOS_SANDBOX_FAKE=1` only). */
  fake: {
    credentialProxy: { kind: 'boolean', default: 'false' },
  },
};

/**
 * Mirror of the kind check in `sandboxProviderFieldError` (@ethosagent/config): enum options,
 * integer/number bounds, boolean `true|false`, a `host` as a bare hostname (the e2b `domain`
 * field's `sandboxDomainError`). Every message equals the config side's word for word (pinned by
 * apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts). Any other field's own
 * grammar (`validate`) runs only server-side, in apps/web-api's `validateExecutionSandbox`.
 */
export function sandboxProviderFieldValueError(
  spec: SandboxProviderFieldSpec,
  value: string,
): string | null {
  if (spec.kind === 'enum') {
    const options = spec.options ?? [];
    return options.includes(value) ? null : `must be one of ${quotedList(options)}`;
  }
  if (spec.kind === 'integer' || spec.kind === 'number') {
    const n = Number(value);
    const ok =
      value.trim() !== '' && (spec.kind === 'integer' ? Number.isInteger(n) : Number.isFinite(n));
    if (
      !ok ||
      n < (spec.min ?? Number.NEGATIVE_INFINITY) ||
      n > (spec.max ?? Number.POSITIVE_INFINITY)
    ) {
      return `must be ${spec.kind === 'integer' ? 'an integer' : 'a number'} from ${spec.min} to ${spec.max}`;
    }
    return null;
  }
  if (spec.kind === 'boolean')
    return value === 'true' || value === 'false' ? null : 'must be true or false';
  if (spec.kind === 'host') {
    if (value.startsWith('*.')) return "must be a hostname like 'e2b.app', not a '*.' pattern";
    return value.length <= 253 && SandboxDomainRegex.test(value)
      ? null
      : "must be a hostname like 'e2b.app'";
  }
  return null;
}

/** `'a', 'b' or 'c'`: the mirror of @ethosagent/config's `quotedList`, so the messages agree. */
function quotedList(values: readonly string[]): string {
  const quoted = values.map((v) => `'${v}'`);
  const last = quoted[quoted.length - 1] ?? '';
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} or ${last}` : last;
}

/** Mirror of `sandboxDomainError`: a bare hostname, no `*.` pattern. */
export const SandboxDomainRegex =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * A plugin provider's declared field (`SandboxProviderSettingField`, plan 08 Task 3.4) as the
 * spec the ONE generic Settings renderer draws: `string`→`text`, `number`→`number`,
 * `boolean`→`boolean`, `select`→`enum`, `secret`→`secret` (write-only). Values are validated
 * server-side against the declaration (`pluginSettingValueError`, @ethosagent/config).
 */
export function pluginFieldSpec(field: SandboxSettingField): SandboxProviderFieldSpec {
  switch (field.kind) {
    case 'secret':
      return { kind: 'secret', secret: true };
    case 'select':
      return { kind: 'enum', options: field.options ?? [] };
    case 'number':
      return {
        kind: 'number',
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
      };
    case 'boolean':
      return { kind: 'boolean' };
    case 'string':
      return { kind: 'text' };
  }
}

/**
 * `execution.sandbox.proxy.<NAME>.*` (plan 08 Wave 4): mirrors of `SANDBOX_PROXY_*` and
 * `sandboxProxy{Host,Header,Prefix}Error` in @ethosagent/config (builders/sandbox-proxy.ts), word
 * for word (pinned by apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts). The
 * Settings pane checks a field as it is typed; config.update re-checks with the originals.
 */
export const SandboxProxyMaxHosts = 20;
export const SandboxProxyMaxPrefix = 64;
export const SandboxProxyDefaultHeader = 'Authorization';
export const SandboxProxyRefusedHeaders: readonly string[] = [
  'host',
  'content-length',
  'cookie',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
const PROXY_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const PROXY_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function sandboxProxyHostError(host: string): string | null {
  if (host.includes('*'))
    return "must be an exact hostname like 'api.github.com'; wildcards are refused";
  return host.length <= 253 && PROXY_HOST.test(host)
    ? null
    : "must be an exact hostname like 'api.github.com'";
}

export function sandboxProxyHeaderError(header: string): string | null {
  if (!PROXY_TOKEN.test(header)) return 'must be an HTTP header name (letters, digits, -)';
  if (SandboxProxyRefusedHeaders.includes(header.toLowerCase())) {
    return 'is a framing, hop-by-hop, host or cookie header and cannot be proxied';
  }
  return null;
}

export function sandboxProxyPrefixError(prefix: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the subject.
  if (/[\u0000-\u001f\u007f]/.test(prefix))
    return 'must not contain a line break or control character';
  return prefix.length <= SandboxProxyMaxPrefix
    ? null
    : `must be at most ${SandboxProxyMaxPrefix} characters`;
}

/** Mirror of `defaultSandboxProxyPrefix`: `Bearer ` for `Authorization`, else none. */
export function defaultSandboxProxyPrefix(header: string): string {
  return header.toLowerCase() === 'authorization' ? 'Bearer ' : '';
}
