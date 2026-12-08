// A HOLD parks a live goal run as `interrupted` for its owner (a mission that was paused) without
// judging it, failing it or spending an attempt. `GoalRunner.resume` re-enters the SAME attempt, so a
// held goal continues where it stopped. Split out of index.ts to hold the source-size gate.
//
// What enforces it (rule 12):
//   - a hold ends the run `interrupted`, never judged or failed ... `GoalRunner.stoppedByShutdown` reads
//       `RunController.held`; pinned by __tests__/hold.test.ts "holds a live run".
//   - a `mission_not_actionable:*` tool refusal holds the run ........ `refusedByOwner`, called from
//       `GoalRunner.runAttemptLoop`; pinned by __tests__/hold.test.ts "parks on a mission_not_actionable refusal".
// Limitation (no enforcer): `GoalRunner.hold` reaches only runs of THIS runner. A run on another runner
// notices through its own refused tool calls (the second rule above).

/** Starts the `errorText` of a held goal: how a host tells a hold from a crash or a budget stop. */
export const HELD_PREFIX = 'Held: ';

export const heldText = (reason: string): string => `${HELD_PREFIX}${reason}`;

/**
 * True for a tool error that says the goal's OWNER cannot act now (the mission grant gate's
 * `mission_not_actionable:<code>`: paused, stopped, ended, ...). Retrying or judging the attempt cannot help.
 */
export const refusedByOwner = (error: string | undefined): boolean =>
  error?.includes('mission_not_actionable:') === true;

/**
 * One run's AbortController, carrying the lease that run holds in the store.
 * A lease is per RUN (`<runnerId>:<seq>`), so after cancel -> resume on the same
 * runner the cancelled run, still unwinding, fails every lease check the
 * resumed run passes. Pinned by __tests__/cancel-lease.test.ts.
 */
export class RunController extends AbortController {
  /** Why the owner held this run; set before the abort, so the unwinding run ends `interrupted`. */
  held: string | undefined;

  constructor(readonly lease: string) {
    super();
  }

  hold(reason: string): boolean {
    this.held ??= reason;
    this.abort();
    return true;
  }
}
