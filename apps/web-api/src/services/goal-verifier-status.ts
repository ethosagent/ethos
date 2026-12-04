import type { GoalVerifierStatus } from '@ethosagent/web-contracts';
import type { GoalsBackend } from './goals.service';

// `goals.verifierStatus`: the read-only half of the verifier settings. It reports what wiring composed
// (`LoopGoals.composed`, packages/wiring/src/goal-verification.ts) and invents nothing: docker comes from
// `dockerAvailable`, the disk-cap note from `diskCapNote()`, the panel from `judgeSlots`. The warnings are
// the ones wiring logs at compose time (`goal verifier: no cross-family judge ...`, `... family ... is unknown`),
// derived again here from the same slots so the browser can show them; pinned by
// __tests__/goal-verifier-status.test.ts.

type Slot = GoalVerifierStatus['judge']['slots'][number];
type Warning = GoalVerifierStatus['judge']['warnings'][number];

export function judgePanelWarnings(
  slots: readonly Slot[],
  sameFamily: 'review' | 'allow',
): Warning[] {
  const out: Warning[] = [];
  if (slots.some((s) => s.role === 'same' && s.family === 'unknown')) {
    out.push({
      code: 'worker_unknown',
      message:
        'The worker model family is unknown, so no judge can be proven cross-family. Set goals.verifier.families.<alias> to its family.',
    });
  }
  if (!slots.some((s) => s.role === 'cross')) {
    out.push(
      sameFamily === 'review'
        ? {
            code: 'single_provider_review',
            message:
              'No cross-family judge: single provider with sameFamily review, so rubric items go to a person.',
          }
        : {
            code: 'single_provider_allow',
            message:
              'No cross-family judge: the worker family judges alone and the goal level drops to verified_host.',
          },
    );
  }
  return out;
}

export async function readVerifierStatus(
  goals: GoalsBackend | undefined,
): Promise<GoalVerifierStatus> {
  const c = goals?.composed;
  if (!c) {
    return {
      composed: false,
      mode: null,
      finishOnly: false,
      docker: null,
      diskCapNote: null,
      judge: { sameFamily: null, slots: [], warnings: [] },
    };
  }
  const sameFamily = c.settings?.judge.sameFamily ?? 'review';
  const slots = (c.judgeSlots ?? []).map((s) => ({
    alias: s.alias,
    family: s.family,
    role: s.role,
  }));
  return {
    composed: true,
    mode: c.mode ?? null,
    finishOnly: c.finishOnly ?? false,
    docker: goals?.dockerAvailable ? await goals.dockerAvailable() : null,
    diskCapNote: (await c.diskCapNote?.()) ?? null,
    judge: { sameFamily, slots, warnings: judgePanelWarnings(slots, sameFamily) },
  };
}
