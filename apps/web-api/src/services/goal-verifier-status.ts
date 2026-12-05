import type { GoalVerifierStatus } from '@ethosagent/web-contracts';
import type { GoalsBackend } from './goals.service';

// `goals.verifierStatus`: the read-only half of the verifier settings. It reports what wiring composed
// (`GoalVerification`, packages/wiring/src/goal-verification.ts) and invents nothing: docker comes from
// `dockerAvailable`, the disk-cap note from `diskCapNote()`, the panel from `judgeSlots`, and the warnings are
// `panelWarnings` as wiring raised them (the same list it logs), never derived again here. Pinned by
// __tests__/goal-verifier-status.test.ts and packages/wiring/src/__tests__/goal-verification.test.ts "panelWarnings".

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
  const sameFamily = c.settings.judge.sameFamily;
  const slots = c.judgeSlots.map((s) => ({
    alias: s.alias,
    family: s.family,
    role: s.role,
  }));
  return {
    composed: true,
    mode: c.mode,
    finishOnly: c.finishOnly,
    docker: goals?.dockerAvailable ? await goals.dockerAvailable() : null,
    diskCapNote: await c.diskCapNote(),
    judge: {
      sameFamily,
      slots,
      warnings: c.panelWarnings.map((w) => ({ code: w.code, message: w.message })),
    },
  };
}
