import type { EthosConfig } from '../config-types';
import { splitList } from './utils';

/**
 * `experience.*` (plan experience-flywheel A6, Config surfaces). Operator settings in
 * `~/.ethos/config.yaml`, never fields of `PersonalityConfig`. Off by default; a personality
 * participates only when listed in `experience.personalities`. One owner of the defaults:
 * readers go through `resolveExperience`, never `?? 3` at a call site.
 *
 * Changing these keys takes effect on the next gateway restart, not the next turn (the claim
 * the web Settings page makes for them is `gateway-restart`).
 */
export const EXPERIENCE_DEFAULTS = {
  enabled: false,
  personalities: [] as string[],
  promotion: 'review',
  maxReflectionsPerRun: 3,
  reflectMaxTokens: 400,
  playbookMaxChars: 2000,
  minConfidence: 0.7,
} as const;

/** The labeller's confidence floor: `experience.minConfidence` cannot be lowered below it. */
const MIN_CONFIDENCE_FLOOR = 0.7;

export interface ExperienceSettings {
  enabled: boolean;
  personalities: string[];
  promotion: 'review' | 'auto';
  maxReflectionsPerRun: number;
  reflectMaxTokens: number;
  playbookMaxChars: number;
  minConfidence: number;
  /** `modelOverride` for the reflector; absent = the nightly provider's model. */
  model?: string;
}

export function resolveExperience(config: Pick<EthosConfig, 'experience'>): ExperienceSettings {
  const e = config.experience;
  const d = EXPERIENCE_DEFAULTS;
  const model = e?.model?.trim();
  return {
    enabled: e?.enabled ?? d.enabled,
    personalities: e?.personalities ?? [],
    promotion: e?.promotion ?? d.promotion,
    maxReflectionsPerRun: e?.maxReflectionsPerRun ?? d.maxReflectionsPerRun,
    reflectMaxTokens: e?.reflectMaxTokens ?? d.reflectMaxTokens,
    playbookMaxChars: e?.playbookMaxChars ?? d.playbookMaxChars,
    minConfidence: Math.min(1, Math.max(MIN_CONFIDENCE_FLOOR, e?.minConfidence ?? d.minConfidence)),
    ...(model ? { model } : {}),
  };
}

/** True only when the block is enabled AND `personalityId` is listed. */
export function experienceEnabledFor(
  config: Pick<EthosConfig, 'experience'>,
  personalityId: string,
): boolean {
  const s = resolveExperience(config);
  return s.enabled && s.personalities.includes(personalityId);
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]*$/i;

function bad(key: string, raw: string, expected: string): never {
  throw new Error(`Invalid ${key} "${raw}". Expected ${expected}.`);
}

/** Whole-string validation (parseInt accepts "3 runs"), the same rule as `learningReplay.*`. */
function int(kv: Record<string, string>, key: string): number | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isSafeInteger(n) && n >= 1)) bad(key, raw, 'a positive integer');
  return n;
}

export function buildExperienceConfig(kv: Record<string, string>): EthosConfig['experience'] {
  if (!Object.keys(kv).some((k) => k.startsWith('experience.'))) return undefined;
  const p = (k: string) => `experience.${k}`;

  const enabled = kv[p('enabled')];
  if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') {
    bad(p('enabled'), enabled, 'true or false');
  }
  const promotion = kv[p('promotion')];
  if (promotion !== undefined && promotion !== 'review' && promotion !== 'auto') {
    bad(p('promotion'), promotion, 'review or auto');
  }
  const personalities =
    kv[p('personalities')] === undefined ? undefined : splitList(kv[p('personalities')]);
  for (const id of personalities ?? []) {
    if (!SAFE_ID.test(id)) bad(p('personalities'), id, 'a comma-separated list of personality ids');
  }
  // Validated, not clamped here: the file keeps what the operator wrote and `resolveExperience`
  // applies the floor, so a round trip never rewrites the line.
  const conf = kv[p('minConfidence')];
  const minConfidence =
    conf === undefined ? undefined : /^\d+(\.\d+)?$/.test(conf) ? Number(conf) : undefined;
  if (conf !== undefined && minConfidence === undefined) bad(p('minConfidence'), conf, 'a number');

  const set = <T>(name: string, v: T | undefined) => (v !== undefined ? { [name]: v } : {});
  return {
    ...(enabled !== undefined ? { enabled: enabled === 'true' } : {}),
    ...(personalities !== undefined ? { personalities } : {}),
    ...(promotion !== undefined ? { promotion } : {}),
    ...set('maxReflectionsPerRun', int(kv, p('maxReflectionsPerRun'))),
    ...set('reflectMaxTokens', int(kv, p('reflectMaxTokens'))),
    ...set('playbookMaxChars', int(kv, p('playbookMaxChars'))),
    ...set('minConfidence', minConfidence),
    ...(kv[p('model')] !== undefined ? { model: kv[p('model')] } : {}),
  };
}

/** The `experience.*` lines of `config.yaml`, in a fixed order; the serializer's one call. */
export function experienceLines(e: NonNullable<EthosConfig['experience']>): string[] {
  const { personalities, ...scalars } = e;
  const lines: string[] = [];
  if (scalars.enabled !== undefined) lines.push(`experience.enabled: ${scalars.enabled}`);
  if (personalities !== undefined)
    lines.push(`experience.personalities: ${personalities.join(', ')}`);
  for (const k of [
    'promotion',
    'maxReflectionsPerRun',
    'reflectMaxTokens',
    'playbookMaxChars',
    'minConfidence',
    'model',
  ] as const) {
    if (scalars[k] !== undefined) lines.push(`experience.${k}: ${scalars[k]}`);
  }
  return lines;
}
