// `ethos goals checks draft <id>`: the operator's opt-in upgrade of an interrupted or clarification-parked goal
// (plan 03-verifier-first-goals D13). Runs the planning turn in the FOREGROUND, like `goals create`: it calls
// `GoalRunner.draftChecks` (which answers on the claim), awaits the `outcome` and `whenIdle()` and prints where the goal ended. Every refusal is mapped here, once.
//
// What this guarantees, and what enforces it (rule 12):
//   - it never locks or approves ......... the runner parks the goal (`GoalRunner.draftChecks`, never `autoLock`); this
//       file only prints; pinned by extensions/goal-runner __tests__/draft-checks.test.ts "never auto-locks".
//   - it reports only checks drafted by THIS run ... `GoalRunner.draftChecks` settles `no_checks_proposed` (and restores the
//       goal's prior status) when the planning turn saved no newer draft, so an `ok` that ended `awaiting_approval` always
//       holds a fresh draft; pinned by extensions/goal-runner draft-checks.test.ts and by
//       __tests__/goals-checks-draft-command.test.ts "checks draft with no new proposal does not show an older draft as just drafted".
//   - a refusal is an exit code, not a crash ... `draftRefusal`; pinned by __tests__/goals-checks-draft-command.test.ts
//       "checks draft exit codes" (wrong_status / locked / no_attempts_left exit 2; not_found and the NOT_CONFIGURED pair throw).
import { EthosError, type Goal } from '@ethosagent/types';
import type { DraftChecksOutcome, DraftChecksStart } from '@ethosagent/wiring';
import type { GoalChecksReader } from './goal-checks';

export interface DraftCliDeps {
  store: Pick<GoalChecksReader, 'get' | 'latestDraft'>;
  run?: {
    draftChecks?(goalId: string): Promise<DraftChecksStart>;
    whenIdle(): Promise<void>;
  };
  out: (line: string) => void;
  err: (line: string) => void;
}

const SENTENCE = {
  wrong_status: 'Only an interrupted or needs_clarification goal can have checks drafted.',
  locked: 'This goal already has locked checks; they are never redrafted.',
  no_attempts_left: 'No attempt is left to verify: the goal has used its attempts.',
} as const;

const notConfigured = (cause: string): EthosError =>
  new EthosError({
    code: 'NOT_CONFIGURED',
    cause,
    action:
      'Set goals.verifier.mode to optional or required, then run it from a host with goals enabled.',
  });

export async function runChecksDraft(
  goalId: string | undefined,
  json: boolean,
  d: DraftCliDeps,
): Promise<number> {
  if (!goalId || goalId.startsWith('--')) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'checks draft needs a goal id',
      action: 'Usage: ethos goals checks draft <id>',
    });
  }
  const run = d.run;
  if (!run || typeof run.draftChecks !== 'function') {
    throw notConfigured('Drafting checks is not available: this host composed no goal runner.');
  }
  const start = await run.draftChecks(goalId);
  if (!start.ok) {
    switch (start.reason) {
      case 'not_found':
        throw new EthosError({
          code: 'NOT_FOUND',
          cause: `no goal ${goalId}`,
          action: 'List goals with /goals in `ethos chat`, or check the id.',
        });
      case 'verifier_off':
      case 'unavailable':
        throw notConfigured(
          start.reason === 'verifier_off'
            ? 'The verifier is off for this goal (mode off, the finish-only kill switch, or an unlisted personality).'
            : 'Drafting checks is not available in this process (no planning turn, or it is shutting down).',
        );
      default:
        d.err(SENTENCE[start.reason]);
        return 2;
    }
  }
  const outcome: DraftChecksOutcome = await start.outcome;
  await run.whenIdle();
  const end: Goal | null = d.store.get(goalId);
  const proposed = outcome === 'parked' && end?.status === 'awaiting_approval';
  const draft = proposed ? d.store.latestDraft(goalId) : null;
  if (json) {
    d.out(
      JSON.stringify({
        ok: outcome !== 'no_checks_proposed',
        ...(outcome === 'no_checks_proposed' ? { reason: outcome } : {}),
        goal: { id: goalId, status: end?.status ?? null },
        draft: draft ? { rev: draft.rev, draftSha256: draft.draftSha256 } : null,
      }),
    );
    return proposed ? 0 : 1;
  }
  if (outcome === 'no_checks_proposed') {
    d.out(
      `No checks were proposed: the planning turn saved no new draft, so ${goalId} is back to ${end?.status ?? 'its previous status'}. Author checks in the web UI, or resume it unverified.`,
    );
    return 1;
  }
  if (!draft) {
    d.out(`Planning ended ${end?.status ?? 'unknown'}.`);
    return 1;
  }
  d.out(
    `Checks drafted for ${goalId} (rev ${draft.rev}, sha ${draft.draftSha256.slice(0, 8)}). Review: ethos goals checks ${goalId}`,
  );
  return 0;
}
