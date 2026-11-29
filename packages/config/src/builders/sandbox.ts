import type { EthosConfig } from '../config-types';
import { parseConfigScalar } from '../scalar';
import type { ResolvedSandboxConfig, SandboxConfig } from '../section-types';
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

/** `execution.sandbox.maxCostUsd` ceiling; the value must also be above 0. */
export const SANDBOX_MAX_COST_USD = 1_000_000;

/** Documented defaults (plan 08-sandbox-providers S15). `snapshotTtlHours` derives from `retainHours`. */
export const SANDBOX_DEFAULTS = {
  remote: 'ssh',
  idleMinutes: 5,
  backstopExtraMinutes: 5,
  retainHours: 24,
  cpu: 2,
  memoryMb: 4096,
} as const;

/** A provider name: `e2b`, or `<pluginId>/<name>` for a plugin provider. */
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/;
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

/** `execution.remote` or `execution.sandbox.<field>`; group 1 is the key after `execution.`. */
export const SANDBOX_LINE = new RegExp(
  `^execution\\.(remote|sandbox\\.(?:provider|idleMinutes|backstopExtraMinutes|retainHours|` +
    `snapshotTtlHours|maxCostUsd|egress\\.allow|region|template|cpu|memoryMb|` +
    `for\\.[A-Za-z0-9][\\w-]*|env\\.[A-Z_][A-Z0-9_]*)):\\s*(.+)$`,
);

/** Whether a flat config key (`execution.sandbox.cpu`, `execution.remote`, ...) is one `buildSandbox` reads. */
export function isSandboxConfigKey(key: string): boolean {
  return SANDBOX_LINE.test(`${key}: x`);
}

/** The one definition of a provider name, for the config parser and the web write path. */
export function sandboxProviderNameError(value: string): string | null {
  return PROVIDER_NAME.test(value) ? null : "must be a provider name like 'e2b' or 'acme/cloud'";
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
    egressAllow: c?.egress?.allow,
    region: c?.region,
    template: c?.template,
    cpu: c?.cpu ?? SANDBOX_DEFAULTS.cpu,
    memoryMb: c?.memoryMb ?? SANDBOX_DEFAULTS.memoryMb,
    env: c?.env ?? {},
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

  const int = (field: keyof typeof SANDBOX_BOUNDS): number | undefined => {
    const key = `sandbox.${field}`;
    const raw = kv[key];
    if (raw === undefined) return undefined;
    const { min, max } = SANDBOX_BOUNDS[field];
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
  for (const key of Object.keys(kv)) {
    const raw = kv[key] ?? '';
    if (key.startsWith('sandbox.for.')) {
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
  put('idleMinutes', int('idleMinutes'));
  put('backstopExtraMinutes', int('backstopExtraMinutes'));
  put('retainHours', int('retainHours'));
  put('snapshotTtlHours', int('snapshotTtlHours'));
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
  put('region', text('sandbox.region', sandboxRegionError));
  put('template', text('sandbox.template', sandboxTemplateError));
  put('cpu', int('cpu'));
  put('memoryMb', int('memoryMb'));
  return { sandbox: Object.keys(out).length > 0 ? out : undefined, warnings };
}

/**
 * Claim one `execution.remote` / `execution.sandbox.*` config line into `kv`, keyed by the
 * part after `execution.`. A line the allowlist does not name matches nothing and is
 * reported as unread by `ConfigKeyUse.unclaimed`, like every other stray dotted key.
 */
export function takeSandboxLine(line: string, kv: Record<string, string>): boolean {
  const m = line.match(SANDBOX_LINE);
  if (!m?.[1] || m[2] === undefined) return false;
  kv[m[1]] = parseConfigScalar(m[2]);
  return true;
}
