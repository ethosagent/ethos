// The host side of P28: approval surfaces (CLI, web, slash, channel card) only RECORD a decision on a parked goal
// (`GoalReviewService`), and a long-lived host starts it. `startGoalResumeSweep` runs the host's sweep once at
// start-up and then on a timer; the sweep itself is `GoalRunner.resumeApproved` for the goals that host's loops own
// (extensions/goal-runner/src/index.ts), whose conditional UPDATE keeps two hosts from starting one goal twice.
//
// What this guarantees, and what enforces it (rule 12):
//   - one sweep at a time ......................... a tick is skipped while the previous sweep is running; pinned by
//       __tests__/goal-resume-sweep.test.ts "skips a tick while the previous sweep runs".
//   - a failing sweep never stops the timer ........ the error goes to `logger.warn`; pinned by "keeps ticking after
//       a failing sweep".
//   - the timer never keeps the process alive ...... `unref`; stop() clears it; pinned by "stop clears the timer".
//
// Limitation (no enforcer): which host starts a goal when two hosts run on one state dir (`ethos serve` and the
// gateway) is whichever sweeps first; both compose the same personalities and config.

import type { Logger } from '@ethosagent/types';

/** How often a host looks for approved goals nobody has started. Short: an approval should not feel lost. */
export const GOAL_RESUME_SWEEP_MS = 10_000;

export function startGoalResumeSweep(opts: {
  sweep: () => Promise<readonly string[]>;
  logger: Pick<Logger, 'warn' | 'info'>;
  intervalMs?: number;
}): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const started = await opts.sweep();
      if (started.length > 0) {
        opts.logger.info(`goal sweep: started approved goal(s) ${started.join(', ')}`);
      }
    } catch (err) {
      opts.logger.warn(`goal sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), opts.intervalMs ?? GOAL_RESUME_SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
