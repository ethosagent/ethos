import type { EthosConfig } from '../config-types';
import { bad, fraction, int, SAFE_ID, splitList } from './utils';

/**
 * Experience flywheel (plan experience-flywheel A6). Operator settings, not identity: never a
 * `PersonalityConfig` field. Read through `resolveExperience` (`EXPERIENCE_DEFAULTS` owns the
 * numbers). Config keys:
 *   experience.enabled: true
 *   experience.personalities: coder, sage
 *   experience.promotion: review
 *   experience.maxReflectionsPerRun: 3
 *   experience.reflectMaxTokens: 400
 *   experience.playbookMaxChars: 2000
 *   experience.minConfidence: 0.7
 *   experience.model: <alias>
 *
 * Off by default; a personality participates only when listed in `experience.personalities`.
 * Changing these keys takes effect on the next gateway restart, not the next turn (the claim the
 * web Settings page makes for them is `gateway-restart`). A bad value fails the config parse, the
 * same fail-closed behaviour as `evolution.*` and `learningReplay.*`.
 */
export interface ExperienceConfig {
  enabled?: boolean;
  personalities?: string[];
  promotion?: 'review' | 'auto';
  maxReflectionsPerRun?: number;
  reflectMaxTokens?: number;
  playbookMaxChars?: number;
  /** In [0, 1]; below 0.7 is raised to 0.7 by `resolveExperience`. The file keeps what was written. */
  minConfidence?: number;
  model?: string;
}

export const EXPERIENCE_DEFAULTS = {
  enabled: false,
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
  /** The effective value, already floored at 0.7. */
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

/** Parse-time notice (not an error) when a written `minConfidence` sits under the floor. */
export function experienceNotices(e: EthosConfig['experience']): string[] {
  if (e?.minConfidence === undefined || e.minConfidence >= MIN_CONFIDENCE_FLOOR) return [];
  return [
    `config.yaml: experience.minConfidence ${e.minConfidence} is below the ${MIN_CONFIDENCE_FLOOR} floor — ${MIN_CONFIDENCE_FLOOR} applies.`,
  ];
}

export function buildExperienceConfig(kv: Record<string, string>): EthosConfig['experience'] {
  if (!Object.keys(kv).some((k) => k.startsWith('experience.'))) return undefined;
  const p = (k: string) => `experience.${k}`;
  const set = <T>(name: string, v: T | undefined) => (v !== undefined ? { [name]: v } : {});

  const enabled = kv[p('enabled')];
  if (enabled !== undefined && enabled !== 'true' && enabled !== 'false') {
    bad(p('enabled'), enabled, 'true or false');
  }
  const promotion = kv[p('promotion')];
  if (promotion !== undefined && promotion !== 'review' && promotion !== 'auto') {
    bad(p('promotion'), promotion, 'review or auto');
  }
  const rawIds = kv[p('personalities')];
  const personalities = rawIds === undefined ? undefined : splitList(rawIds);
  for (const id of personalities ?? []) {
    if (!SAFE_ID.test(id)) bad(p('personalities'), id, 'a comma-separated list of personality ids');
  }

  return {
    ...set('enabled', enabled === undefined ? undefined : enabled === 'true'),
    ...set('personalities', personalities),
    ...set('promotion', promotion),
    ...set('maxReflectionsPerRun', int(kv, p('maxReflectionsPerRun'), 1)),
    ...set('reflectMaxTokens', int(kv, p('reflectMaxTokens'), 1)),
    ...set('playbookMaxChars', int(kv, p('playbookMaxChars'), 1)),
    // Range-checked, not clamped here: the file keeps what the operator wrote and
    // `resolveExperience` applies the floor, so a round trip never rewrites the line.
    ...set('minConfidence', fraction(kv, p('minConfidence'))),
    ...set('model', kv[p('model')]),
  };
}

const LINE_ORDER = [
  'enabled',
  'personalities',
  'promotion',
  'maxReflectionsPerRun',
  'reflectMaxTokens',
  'playbookMaxChars',
  'minConfidence',
  'model',
] as const;

/** The `experience.*` lines of `config.yaml`, in `LINE_ORDER`; the serializer's one call. */
export function experienceLines(e: NonNullable<EthosConfig['experience']>): string[] {
  return LINE_ORDER.flatMap((k) => {
    const v = e[k];
    return v === undefined ? [] : [`experience.${k}: ${Array.isArray(v) ? v.join(', ') : v}`];
  });
}
