import { GOAL_VERIFIER_DEFAULTS } from '@ethosagent/config';
import { readEvolution, setEvolution } from './evolution';
import type { ConfigGetResult } from './get-result';
import { passNum, passNumOrNull, pickEnum, splitList } from './parse';
import type { ConfigUpdateInput } from './update-input';

// `goals.verifier.*` read and write sides of ConfigService (verifier-first goals Task F4), kept out
// of `config.service.ts` (at its size baseline). Values are validated on write by
// `GoalVerifierConfigPatchSchema` (web-contracts) and on load by `buildGoalVerifierConfig`
// (packages/config/src/builders/goal-verifier.ts); defaults come from `GOAL_VERIFIER_DEFAULTS`.

const PREFIX = 'goals.verifier.';
const LIMIT_KEYS = [
  'listingBytes',
  'fileBytes',
  'utilityTimeoutSec',
  'preludeTimeoutSec',
  'cpTimeoutSec',
] as const;

/** `goals.verifier.<group>.<name>` entries present in `p`, as `[name, rawValue]`. */
function group(p: Record<string, string>, name: string): Array<[string, string]> {
  const at = `${PREFIX}${name}.`;
  return Object.keys(p)
    .filter((k) => k.startsWith(at))
    .map((k) => [k.slice(at.length), p[k] ?? '']);
}

export function readGoalVerifier(p: Record<string, string>): ConfigGetResult['goalVerifier'] {
  const d = GOAL_VERIFIER_DEFAULTS;
  const k = (name: string) => `${PREFIX}${name}`;
  const mode = pickEnum(p[k('mode')], ['off', 'optional', 'required'], d.mode);
  const records = (name: string) => Object.fromEntries(group(p, name));
  return {
    mode,
    personalities: splitList(p[k('personalities')]),
    smallGoalUsd: passNum(p, k('smallGoalUsd'), d.smallGoalUsd),
    skipOrigins:
      p[k('skipOrigins')] === undefined ? [...d.skipOrigins] : splitList(p[k('skipOrigins')]),
    autoApprove: pickEnum(p[k('autoApprove')], ['never', 't0'], d.autoApprove),
    image: p[k('image')] ?? '',
    images: records('images'),
    memoryMb: passNum(p, k('memoryMb'), d.memoryMb),
    diskMb: passNum(p, k('diskMb'), d.diskMb),
    maxVerifySec: passNum(p, k('maxVerifySec'), d.maxVerifySec),
    judge: {
      models: splitList(p[k('judge.models')]),
      sameFamily: pickEnum(p[k('judge.sameFamily')], ['review', 'allow'], d.sameFamily),
    },
    families: records('families'),
    channelApprovers: Object.fromEntries(
      group(p, 'channelApprovers').map(([platform, raw]) => [platform, splitList(raw)]),
    ),
    evidenceRetentionDays: passNum(p, k('evidenceRetentionDays'), d.evidenceRetentionDays),
    limits: Object.fromEntries(LIMIT_KEYS.map((n) => [n, passNumOrNull(p, k(`limits.${n}`))])),
  };
}

/** Per-field merge of a `goalVerifier` patch into the passthrough `set` (null clears one key). */
export function setGoalVerifier(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined) => void,
  g: NonNullable<ConfigUpdateInput['goalVerifier']>,
  raw: Record<string, string>,
): void {
  const k = (name: string) => `${PREFIX}${name}`;
  set(k('mode'), g.mode);
  setList(k('personalities'), g.personalities);
  set(k('smallGoalUsd'), g.smallGoalUsd);
  // `[]` is meaningful here (skip no origin), unlike the other lists where it clears the key.
  if (g.skipOrigins?.length === 0) raw[k('skipOrigins')] = '';
  else setList(k('skipOrigins'), g.skipOrigins);
  set(k('autoApprove'), g.autoApprove);
  set(k('image'), g.image);
  for (const [driver, ref] of Object.entries(g.images ?? {})) set(k(`images.${driver}`), ref);
  set(k('memoryMb'), g.memoryMb);
  set(k('diskMb'), g.diskMb);
  set(k('maxVerifySec'), g.maxVerifySec);
  setList(k('judge.models'), g.judge?.models);
  set(k('judge.sameFamily'), g.judge?.sameFamily);
  for (const [alias, fam] of Object.entries(g.families ?? {})) set(k(`families.${alias}`), fam);
  for (const [platform, ids] of Object.entries(g.channelApprovers ?? {})) {
    setList(k(`channelApprovers.${platform}`), ids);
  }
  set(k('evidenceRetentionDays'), g.evidenceRetentionDays);
  for (const n of LIMIT_KEYS) set(k(`limits.${n}`), g.limits?.[n]);
}

/** The `config.get` blocks that have their own read module (`config.service.ts` is at its size baseline). */
export function readSettingsBlocks(
  p: Record<string, string>,
): Pick<ConfigGetResult, 'evolution' | 'goalVerifier'> {
  return { evolution: readEvolution(p), goalVerifier: readGoalVerifier(p) };
}

/** The matching `config.update` side: `evolution` and `goalVerifier`, each only when the patch carries it. */
export function setSettingsBlocks(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined) => void,
  patch: Pick<ConfigUpdateInput, 'evolution' | 'goalVerifier'>,
  raw: Record<string, string>,
): void {
  if (patch.evolution) setEvolution(set, setList, patch.evolution);
  if (patch.goalVerifier) setGoalVerifier(set, setList, patch.goalVerifier, raw);
}
