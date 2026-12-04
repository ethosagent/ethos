import type { EthosConfig } from '../config-types';
import { nearestConfigKey } from '../known-keys';
import type { DesktopConfig, ResolvedDesktopConfig } from '../section-types';
import { dockerImageRefError } from './execution';
import { isOneOf, parseBoundedFloat, parseBoundedInt, quotedList } from './utils';

/** Every `desktop.*` key the parser models, without the `desktop.` prefix. */
export const DESKTOP_KEYS = [
  'enabled',
  'native',
  'image',
  'variant',
  'resolution.width',
  'resolution.height',
  'network',
  'limits.memoryMb',
  'limits.cpus',
  'limits.shmMb',
  'limits.pids',
  'idleTimeoutMin',
  'maxStepsPerRun',
  'maxRunMinutes',
  'settle.pollMs',
  'settle.maxMs',
  'context.keepScreenshots',
  'context.ceiling',
  'takeover.waitMs',
  'recording.frames',
  'recording.video',
  'recording.retainDays',
] as const;

/** The `desktop.<field>: <value>` config line; group 1 is the field, group 2 the raw value. */
export const DESKTOP_LINE = /^desktop\.([A-Za-z][\w.]*):\s*(.+)$/;

const DESKTOP_NATIVE = ['auto', 'off'] as const;
const DESKTOP_VARIANTS = ['base', 'office'] as const;
const DESKTOP_NETWORKS = ['none', 'proxy'] as const;

/** Documented defaults (plan 08 §Config surfaces). `image` has none: it is required when enabled. */
export const DESKTOP_DEFAULTS: ResolvedDesktopConfig = {
  enabled: false,
  native: 'off',
  image: undefined,
  variant: 'base',
  resolution: { width: 1280, height: 800 },
  network: 'none',
  limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
  idleTimeoutMin: 20,
  maxStepsPerRun: 80,
  maxRunMinutes: 30,
  settle: { pollMs: 100, maxMs: 2000 },
  context: { keepScreenshots: 3, ceiling: 6 },
  takeover: { waitMs: 600_000 },
  recording: { frames: true, video: false, retainDays: 14 },
};

/** What a consumer sees once the defaults are applied to the parsed `desktop` block. */
export function resolveDesktop(d: DesktopConfig | undefined): ResolvedDesktopConfig {
  const f = DESKTOP_DEFAULTS;
  return {
    enabled: d?.enabled ?? f.enabled,
    native: d?.native ?? f.native,
    image: d?.image,
    variant: d?.variant ?? f.variant,
    resolution: {
      width: d?.resolution?.width ?? f.resolution.width,
      height: d?.resolution?.height ?? f.resolution.height,
    },
    network: d?.network ?? f.network,
    limits: {
      memoryMb: d?.limits?.memoryMb ?? f.limits.memoryMb,
      cpus: d?.limits?.cpus ?? f.limits.cpus,
      shmMb: d?.limits?.shmMb ?? f.limits.shmMb,
      pids: d?.limits?.pids ?? f.limits.pids,
    },
    idleTimeoutMin: d?.idleTimeoutMin ?? f.idleTimeoutMin,
    maxStepsPerRun: d?.maxStepsPerRun ?? f.maxStepsPerRun,
    maxRunMinutes: d?.maxRunMinutes ?? f.maxRunMinutes,
    settle: {
      pollMs: d?.settle?.pollMs ?? f.settle.pollMs,
      maxMs: d?.settle?.maxMs ?? f.settle.maxMs,
    },
    context: {
      keepScreenshots: d?.context?.keepScreenshots ?? f.context.keepScreenshots,
      ceiling: d?.context?.ceiling ?? f.context.ceiling,
    },
    takeover: { waitMs: d?.takeover?.waitMs ?? f.takeover.waitMs },
    recording: {
      frames: d?.recording?.frames ?? f.recording.frames,
      video: d?.recording?.video ?? f.recording.video,
      retainDays: d?.recording?.retainDays ?? f.recording.retainDays,
    },
  };
}

/**
 * The `desktop.*` block (plan 08 Task 3.1), from flat keys keyed by their dotted
 * sub-path. Every malformed value, every unknown key and every cross-key
 * violation is a parse ERROR, not a dropped value: an operator who wrote
 * `network: host` or an unpinned image stated an intent about a sandbox, and
 * silently substituting a default for it is the wrong failure mode. On any
 * error no `desktop` block is returned, so the feature stays off.
 *
 * Cross-key rules run on the EFFECTIVE values (defaults applied):
 * `keepScreenshots < ceiling`, `settle.pollMs <= settle.maxMs`, and a
 * digest-pinned `image` when `enabled`. The pin grammar is `dockerImageRefError`
 * (builders/execution.ts), the one check for docker image refs.
 *
 * Pinned by `__tests__/config-desktop.test.ts`.
 */
export function buildDesktop(kv: Record<string, string>): {
  desktop?: EthosConfig['desktop'];
  errors: string[];
} {
  const errors: string[] = [];
  const out: DesktopConfig = {};
  const keys = Object.keys(kv);
  if (keys.length === 0) return { errors };

  const known = new Set<string>(DESKTOP_KEYS);
  const candidates = DESKTOP_KEYS.map((k) => `desktop.${k}`);
  for (const key of keys) {
    if (known.has(key)) continue;
    const near = nearestConfigKey(`desktop.${key}`, candidates);
    errors.push(`desktop.${key}: unknown key${near ? ` — did you mean '${near}'?` : '.'}`);
  }

  const flag = (key: string): boolean | undefined => {
    const raw = kv[key];
    if (raw === undefined) return undefined;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    errors.push(`desktop.${key}: invalid value '${raw}' (expected true or false).`);
    return undefined;
  };
  const choice = <T extends string>(key: string, values: readonly T[]): T | undefined => {
    const raw = kv[key];
    if (raw === undefined) return undefined;
    if (isOneOf(values, raw)) return raw;
    errors.push(`desktop.${key}: invalid value '${raw}' (expected ${quotedList(values)}).`);
    return undefined;
  };
  const int = (key: string, min: number, max: number): number | undefined => {
    const raw = kv[key];
    if (raw === undefined) return undefined;
    const n = parseBoundedInt(raw, min, max);
    if (n === undefined) {
      errors.push(
        `desktop.${key}: invalid value '${raw}' (expected an integer between ${min} and ${max}).`,
      );
    }
    return n;
  };
  const float = (key: string, min: number, max: number): number | undefined => {
    const raw = kv[key];
    if (raw === undefined) return undefined;
    const n = parseBoundedFloat(raw, min, max);
    if (n === undefined) {
      errors.push(
        `desktop.${key}: invalid value '${raw}' (expected a number between ${min} and ${max}).`,
      );
    }
    return n;
  };
  const put = <K extends keyof DesktopConfig>(k: K, v: DesktopConfig[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  const group = <T extends object>(vals: T): T | undefined =>
    Object.values(vals).some((v) => v !== undefined)
      ? (Object.fromEntries(Object.entries(vals).filter(([, v]) => v !== undefined)) as T)
      : undefined;

  put('enabled', flag('enabled'));
  put('native', choice('native', DESKTOP_NATIVE));
  put('variant', choice('variant', DESKTOP_VARIANTS));
  put('network', choice('network', DESKTOP_NETWORKS));

  const rawImage = kv.image;
  if (rawImage !== undefined) {
    if (dockerImageRefError(rawImage) === null) out.image = rawImage.trim();
    else {
      errors.push(
        `desktop.image: must be digest-pinned as <image>@sha256:<64 hex digits> (got '${rawImage}'). ` +
          'Get the digest with `docker buildx imagetools inspect <image>`.',
      );
    }
  }

  put(
    'resolution',
    group({
      width: int('resolution.width', 640, 1920),
      height: int('resolution.height', 480, 1080),
    }),
  );
  put(
    'limits',
    group({
      memoryMb: int('limits.memoryMb', 256, 262_144),
      cpus: float('limits.cpus', 0.25, 128),
      shmMb: int('limits.shmMb', 64, 65_536),
      pids: int('limits.pids', 32, 65_536),
    }),
  );
  put('idleTimeoutMin', int('idleTimeoutMin', 1, 1440));
  put('maxStepsPerRun', int('maxStepsPerRun', 1, 1000));
  put('maxRunMinutes', int('maxRunMinutes', 1, 1440));
  put(
    'settle',
    group({ pollMs: int('settle.pollMs', 20, 1000), maxMs: int('settle.maxMs', 100, 10_000) }),
  );
  put(
    'context',
    group({
      keepScreenshots: int('context.keepScreenshots', 1, 50),
      ceiling: int('context.ceiling', 2, 100),
    }),
  );
  put('takeover', group({ waitMs: int('takeover.waitMs', 1000, 86_400_000) }));
  put(
    'recording',
    group({
      frames: flag('recording.frames'),
      video: flag('recording.video'),
      retainDays: int('recording.retainDays', 1, 3650),
    }),
  );

  const eff = resolveDesktop(out);
  if (eff.context.keepScreenshots >= eff.context.ceiling) {
    errors.push(
      `desktop.context.keepScreenshots: must be below desktop.context.ceiling (got ${eff.context.keepScreenshots} and ${eff.context.ceiling}).`,
    );
  }
  if (eff.settle.pollMs > eff.settle.maxMs) {
    errors.push(
      `desktop.settle.pollMs: must not exceed desktop.settle.maxMs (got ${eff.settle.pollMs} and ${eff.settle.maxMs}).`,
    );
  }
  if (eff.enabled && eff.image === undefined && kv.image === undefined) {
    errors.push(
      'desktop.image: required when desktop.enabled is true; set a digest-pinned <image>@sha256:<64 hex digits>.',
    );
  }

  if (errors.length > 0) return { errors };
  return { desktop: out, errors };
}
