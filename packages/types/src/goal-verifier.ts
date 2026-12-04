// ---------------------------------------------------------------------------
// Verifier-first goals: how a terminal goal was verified
// ---------------------------------------------------------------------------

/**
 * The honest label on a terminal goal. Stamped by `GoalRunner.judgeAttempt`
 * (extensions/goal-runner/src/index.ts) on the `completed` and `exhausted`
 * transitions only; every other transition leaves it NULL.
 *
 * - `verified`      checks locked and run in a sandbox
 * - `verified_host` checks locked and run on the host
 * - `human`         a person accepted the result
 * - `unverified`    no acceptance criteria; only the implicit goal check judged it
 * - `legacy`        an acceptance spec authored before verifier-first goals
 */
export type VerificationLevel = 'verified' | 'verified_host' | 'human' | 'unverified' | 'legacy';
