// One variant check: surface first, then the injected loader checks (plan 05 B3). Shared by the
// climb loop (generation.ts) and by restore/promote (`checkVariantToday` in promotion.ts) so the
// order is written once.
//
// Enforcer, by guarantee (rule 12):
//   - surface check runs BEFORE variant checks ..... `checkVariant` below;
//       `__tests__/climb.test.ts` "invalid recorded with surface code, before variant checks run".

import { checkVariantSurface, type SurfaceInput, type SurfaceRefusal } from './surface';
import type { VariantCheckCode, VariantChecks } from './types';

type Files = Readonly<Record<string, string | null | undefined>>;

export interface CheckVariantInput {
  epochRoot: Files;
  child: Readonly<Record<string, string | null>>;
  hasSkillsDir: boolean;
  textChecks: SurfaceInput['textChecks'];
  checks: VariantChecks;
  personalityId: string;
}

export type CheckVariantResult =
  | { ok: true }
  | {
      ok: false;
      stage: 'surface' | 'check';
      code: SurfaceRefusal | VariantCheckCode;
      detail: string;
      /** The refusal quoted a secret or an injection pattern: its bytes must not be stored. */
      leaky: boolean;
    };

export async function checkVariant(input: CheckVariantInput): Promise<CheckVariantResult> {
  const surface = checkVariantSurface({
    epochRoot: input.epochRoot,
    child: input.child,
    liveHasSkillsDir: input.hasSkillsDir,
    textChecks: input.textChecks,
  });
  if (!surface.ok) {
    const leaky = surface.code === 'secret' || surface.code === 'injection_pattern';
    return { ok: false, stage: 'surface', code: surface.code, detail: surface.detail, leaky };
  }
  const verdict = await input.checks.validate({
    personalityId: input.personalityId,
    files: input.child,
  });
  if (!verdict.ok) {
    return { ok: false, stage: 'check', code: verdict.code, detail: verdict.detail, leaky: false };
  }
  return { ok: true };
}
