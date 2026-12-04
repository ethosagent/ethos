import type { EthosConfig } from '../config-types';
import { parseConfigScalar } from '../scalar';
import { dockerImageRefError } from './execution';
import { bad, SAFE_ID, splitList } from './utils';

/**
 * Verifier-first goals (plan 03-verifier-first-goals). Deployment settings, never identity: not a
 * `PersonalityConfig` field. Read through `resolveGoalVerifier` (`GOAL_VERIFIER_DEFAULTS` owns the
 * numbers). Config keys, all under `goals.verifier.`:
 *   mode: off | optional | required         (default off: today's behaviour)
 *   personalities: coder,engineer           (empty = every personality that holds `terminal`)
 *   smallGoalUsd: 0.50
 *   skipOrigins: cron,watcher
 *   autoApprove: never | t0
 *   image: <image>@sha256:<64 hex>           (the check sandbox image; required once mode is not off)
 *   images.<driver>: <image>@sha256:<64 hex> (postgres, sqlite, clickhouse, mysql)
 *   memoryMb: 2048
 *   diskMb: 8192                             (0 = no disk quota)
 *   maxVerifySec: 1800
 *   judge.models: gpt-review,gemini-review   (modelRegistry aliases, ordered)
 *   judge.sameFamily: review | allow
 *   families.<alias>: meta                   (overrides the inferred model family of an alias)
 *   channelApprovers.<platform>: U012ABC,U034DEF
 *   evidenceRetentionDays: 180
 *   limits.listingBytes | fileBytes | utilityTimeoutSec | preludeTimeoutSec | cpTimeoutSec
 *
 * A bad value fails the config parse, the same fail-closed behaviour as `experience.*` and
 * `learningReplay.*`. An image without `@sha256:<64 hex>` is a config error here (the parser is
 * the enforcer; `buildDockerArgs` would only throw `InvalidImageRefError` at run time).
 */
export interface GoalVerifierConfig {
  mode?: 'off' | 'optional' | 'required';
  personalities?: string[];
  smallGoalUsd?: number;
  skipOrigins?: string[];
  autoApprove?: 'never' | 't0';
  image?: string;
  images?: Record<string, string>;
  memoryMb?: number;
  diskMb?: number;
  maxVerifySec?: number;
  judge?: { models?: string[]; sameFamily?: 'review' | 'allow' };
  families?: Record<string, string>;
  channelApprovers?: Record<string, string[]>;
  evidenceRetentionDays?: number;
  limits?: {
    listingBytes?: number;
    fileBytes?: number;
    utilityTimeoutSec?: number;
    preludeTimeoutSec?: number;
    cpTimeoutSec?: number;
  };
}

export const GOAL_VERIFIER_DEFAULTS = {
  mode: 'off',
  smallGoalUsd: 0.5,
  skipOrigins: ['cron', 'watcher'],
  autoApprove: 'never',
  memoryMb: 2048,
  diskMb: 8192,
  maxVerifySec: 1800,
  sameFamily: 'review',
  evidenceRetentionDays: 180,
} as const;

export interface GoalVerifierSettings {
  mode: 'off' | 'optional' | 'required';
  /** `'all'` when none is listed. */
  personalities: ReadonlySet<string> | 'all';
  smallGoalUsd: number;
  skipOrigins: ReadonlySet<string>;
  autoApprove: 'never' | 't0';
  /** Absent until configured; `resolveGoalVerifier` never invents an image. */
  image: string | undefined;
  images: { default: string | undefined; byDriver: Readonly<Record<string, string>> };
  memoryMb: number;
  diskMb: number;
  maxVerifySec: number;
  judge: { models: readonly string[]; sameFamily: 'review' | 'allow' };
  families: Readonly<Record<string, string>>;
  channelApprovers: Readonly<Record<string, readonly string[]>>;
  evidenceRetentionDays: number;
  limits: NonNullable<GoalVerifierConfig['limits']>;
}

/** `config.goals.verifier` with `GOAL_VERIFIER_DEFAULTS` filled in. */
export function resolveGoalVerifier(config: Pick<EthosConfig, 'goals'>): GoalVerifierSettings {
  const v = config.goals?.verifier;
  const d = GOAL_VERIFIER_DEFAULTS;
  return {
    mode: v?.mode ?? d.mode,
    personalities:
      v?.personalities && v.personalities.length > 0 ? new Set(v.personalities) : 'all',
    smallGoalUsd: v?.smallGoalUsd ?? d.smallGoalUsd,
    skipOrigins: new Set(v?.skipOrigins ?? d.skipOrigins),
    autoApprove: v?.autoApprove ?? d.autoApprove,
    image: v?.image,
    images: { default: v?.image, byDriver: v?.images ?? {} },
    memoryMb: v?.memoryMb ?? d.memoryMb,
    diskMb: v?.diskMb ?? d.diskMb,
    maxVerifySec: v?.maxVerifySec ?? d.maxVerifySec,
    judge: { models: v?.judge?.models ?? [], sameFamily: v?.judge?.sameFamily ?? d.sameFamily },
    families: v?.families ?? {},
    channelApprovers: v?.channelApprovers ?? {},
    evidenceRetentionDays: v?.evidenceRetentionDays ?? d.evidenceRetentionDays,
    limits: v?.limits ?? {},
  };
}

const PREFIX = 'goals.verifier.';
const SQL_DRIVER = /^[a-z][a-z0-9_]*$/;
const FAMILY = /^[a-z0-9][a-z0-9_-]*$/;
const ORIGIN = /^[A-Za-z0-9][\w.:-]*$/;
const ALIAS = /^[A-Za-z0-9][\w.-]*$/;
const PLATFORM = /^[a-z][a-z0-9_-]*$/;
/** Longest delay `setTimeout` honours is 2^31-1 ms. */
const MAX_TIMEOUT_SEC = Math.floor((2 ** 31 - 1) / 1000);
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function intIn(kv: Record<string, string>, key: string, min: number, max = MAX_SAFE) {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isSafeInteger(n) && n >= min && n <= max)) {
    bad(key, raw, `an integer from ${min} to ${max}`);
  }
  return n;
}

function image(kv: Record<string, string>, key: string): string | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  if (dockerImageRefError(raw) !== null) {
    bad(key, raw, 'a digest-pinned image: <image>@sha256:<64 hex digits>');
  }
  return raw.trim();
}

/** `goals.verifier.<group>.<name>` keys present in `kv`, as `[name, rawValue]`. */
function group(kv: Record<string, string>, name: string): Array<[string, string]> {
  const at = `${PREFIX}${name}.`;
  return Object.keys(kv)
    .filter((k) => k.startsWith(at))
    .map((k) => [k.slice(at.length), kv[k] as string]);
}

export function buildGoalVerifierConfig(
  kv: Record<string, string>,
): GoalVerifierConfig | undefined {
  if (!Object.keys(kv).some((k) => k.startsWith(PREFIX))) return undefined;
  const p = (k: string) => `${PREFIX}${k}`;
  const out: GoalVerifierConfig = {};

  const mode = kv[p('mode')];
  if (mode !== undefined) {
    if (mode !== 'off' && mode !== 'optional' && mode !== 'required') {
      bad(p('mode'), mode, "'off', 'optional' or 'required'");
    }
    out.mode = mode;
  }
  const rawPersonalities = kv[p('personalities')];
  if (rawPersonalities !== undefined) {
    const ids = splitList(rawPersonalities);
    for (const id of ids) {
      if (!SAFE_ID.test(id))
        bad(p('personalities'), id, 'a comma-separated list of personality ids');
    }
    out.personalities = ids;
  }
  const rawUsd = kv[p('smallGoalUsd')];
  if (rawUsd !== undefined) {
    const n = /^\d+(\.\d+)?$/.test(rawUsd) ? Number(rawUsd) : Number.NaN;
    if (!Number.isFinite(n)) bad(p('smallGoalUsd'), rawUsd, 'a non-negative number of US dollars');
    out.smallGoalUsd = n;
  }
  const rawOrigins = kv[p('skipOrigins')];
  if (rawOrigins !== undefined) {
    const origins = splitList(rawOrigins);
    for (const o of origins) {
      if (!ORIGIN.test(o)) bad(p('skipOrigins'), o, 'a comma-separated list of goal origins');
    }
    out.skipOrigins = origins;
  }
  const autoApprove = kv[p('autoApprove')];
  if (autoApprove !== undefined) {
    if (autoApprove !== 'never' && autoApprove !== 't0')
      bad(p('autoApprove'), autoApprove, "'never' or 't0'");
    out.autoApprove = autoApprove;
  }
  const img = image(kv, p('image'));
  if (img !== undefined) out.image = img;
  const images: Record<string, string> = {};
  for (const [driver] of group(kv, 'images')) {
    if (!SQL_DRIVER.test(driver))
      bad(p(`images.${driver}`), driver, 'a driver name such as postgres');
    const ref = image(kv, p(`images.${driver}`));
    if (ref !== undefined) images[driver] = ref;
  }
  if (Object.keys(images).length > 0) out.images = images;

  const memoryMb = intIn(kv, p('memoryMb'), 128);
  if (memoryMb !== undefined) out.memoryMb = memoryMb;
  const diskMb = intIn(kv, p('diskMb'), 0);
  if (diskMb !== undefined) out.diskMb = diskMb;
  const maxVerifySec = intIn(kv, p('maxVerifySec'), 10, 86_400);
  if (maxVerifySec !== undefined) out.maxVerifySec = maxVerifySec;
  const retention = intIn(kv, p('evidenceRetentionDays'), 1);
  if (retention !== undefined) out.evidenceRetentionDays = retention;

  const rawModels = kv[p('judge.models')];
  const sameFamily = kv[p('judge.sameFamily')];
  if (rawModels !== undefined || sameFamily !== undefined) {
    out.judge = {};
    if (rawModels !== undefined) {
      const models = splitList(rawModels);
      for (const m of models) {
        if (!ALIAS.test(m))
          bad(p('judge.models'), m, 'a comma-separated list of modelRegistry aliases');
      }
      out.judge.models = models;
    }
    if (sameFamily !== undefined) {
      if (sameFamily !== 'review' && sameFamily !== 'allow') {
        bad(p('judge.sameFamily'), sameFamily, "'review' or 'allow'");
      }
      out.judge.sameFamily = sameFamily;
    }
  }

  const families: Record<string, string> = {};
  for (const [alias, raw] of group(kv, 'families')) {
    if (!ALIAS.test(alias)) bad(p(`families.${alias}`), alias, 'a modelRegistry alias');
    const fam = raw.trim().toLowerCase();
    if (!FAMILY.test(fam)) bad(p(`families.${alias}`), raw, 'a model family name such as meta');
    families[alias] = fam;
  }
  if (Object.keys(families).length > 0) out.families = families;

  const approvers: Record<string, string[]> = {};
  for (const [platform, raw] of group(kv, 'channelApprovers')) {
    if (!PLATFORM.test(platform))
      bad(p(`channelApprovers.${platform}`), platform, 'a platform name such as slack');
    approvers[platform] = splitList(raw);
  }
  if (Object.keys(approvers).length > 0) out.channelApprovers = approvers;

  const limits: NonNullable<GoalVerifierConfig['limits']> = {};
  for (const key of ['listingBytes', 'fileBytes'] as const) {
    const n = intIn(kv, p(`limits.${key}`), 1);
    if (n !== undefined) limits[key] = n;
  }
  for (const key of ['utilityTimeoutSec', 'preludeTimeoutSec', 'cpTimeoutSec'] as const) {
    const n = intIn(kv, p(`limits.${key}`), 1, MAX_TIMEOUT_SEC);
    if (n !== undefined) limits[key] = n;
  }
  for (const [name] of group(kv, 'limits')) {
    if (!LIMIT_KEYS.has(name))
      bad(p(`limits.${name}`), name, `one of ${[...LIMIT_KEYS].join(', ')}`);
  }
  if (Object.keys(limits).length > 0) out.limits = limits;

  return out;
}

const LIMIT_KEYS: ReadonlySet<string> = new Set([
  'listingBytes',
  'fileBytes',
  'utilityTimeoutSec',
  'preludeTimeoutSec',
  'cpTimeoutSec',
]);

/** `goals.*`: `allowCheckCommands` plus the verifier block; `undefined` when neither is written. */
/**
 * `goals.verifier.<key>: <value>` (key may be dotted: images.<driver>, judge.models, limits.<name>) into `kv`;
 * false when `line` is not one. `(.*)`: an empty value is meaningful (`personalities:` = every personality).
 */
export function consumeGoalVerifierLine(line: string, kv: Record<string, string>): boolean {
  const m = line.match(/^goals\.verifier\.([\w.-]+):\s*(.*)$/);
  if (!m) return false;
  kv[`goals.verifier.${m[1]}`] = parseConfigScalar(m[2] ?? '');
  return true;
}

export function buildGoalsConfig(kv: Record<string, string>): EthosConfig['goals'] {
  const allow = kv['goals.allowCheckCommands'];
  const verifier = buildGoalVerifierConfig(kv);
  if (allow === undefined && verifier === undefined) return undefined;
  return {
    ...(allow !== undefined ? { allowCheckCommands: allow === 'true' } : {}),
    ...(verifier ? { verifier } : {}),
  };
}

const SCALAR_ORDER = [
  'mode',
  'personalities',
  'smallGoalUsd',
  'skipOrigins',
  'autoApprove',
  'image',
] as const;
const NUMBER_ORDER = ['memoryMb', 'diskMb', 'maxVerifySec', 'evidenceRetentionDays'] as const;

/** The `goals.verifier.*` lines of `config.yaml`, in a fixed order; the serializer's one call. */
export function goalVerifierLines(v: GoalVerifierConfig): string[] {
  const lines: string[] = [];
  const emit = (key: string, value: string | number | readonly string[]) =>
    lines.push(`${PREFIX}${key}: ${Array.isArray(value) ? value.join(',') : value}`);
  for (const k of SCALAR_ORDER) {
    const value = v[k];
    if (value !== undefined) emit(k, value);
  }
  for (const [driver, ref] of Object.entries(v.images ?? {})) emit(`images.${driver}`, ref);
  for (const k of NUMBER_ORDER) {
    const value = v[k];
    if (value !== undefined) emit(k, value);
  }
  if (v.judge?.models !== undefined) emit('judge.models', v.judge.models);
  if (v.judge?.sameFamily !== undefined) emit('judge.sameFamily', v.judge.sameFamily);
  for (const [alias, fam] of Object.entries(v.families ?? {})) emit(`families.${alias}`, fam);
  for (const [platform, ids] of Object.entries(v.channelApprovers ?? {})) {
    emit(`channelApprovers.${platform}`, ids);
  }
  for (const [name, n] of Object.entries(v.limits ?? {})) emit(`limits.${name}`, n);
  return lines;
}
