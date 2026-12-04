import type { EthosConfig } from '@ethosagent/config';
import type { GoalStore, GoalVerificationStore } from '@ethosagent/types';
import type { GatableLoop } from '../lib/non-interactive-approval';
import type { ReleasableRuntime } from '../lib/release-command-runtime';
import type { GoalsCommandDeps } from './goals';

// The loader `ethos goals` hands `runGoals` (apps/ethos/src/index.ts `case 'goals'`).
//
// It builds ONE agent loop with `createAgentLoop` and returns what wiring composed on it
// (`result.goals.review`, `.verification`, `.dockerAvailable`: `createGoalVerification`,
// packages/wiring/src/goal-verification.ts). It builds no review service, store or sandbox of its own.
//
// What this file guarantees, and what enforces it (rule 12):
//   - mode off is "not enabled", not a crash ....... no `review` on the result -> `load` returns null ->
//       `runGoals` throws NOT_CONFIGURED; pinned by __tests__/goals-loader.test.ts "returns null ...".
//   - the loop is gated non-interactively .......... `gate` (`gateNonInteractiveLoop`): the one-shot command has
//       no prompt to answer a flagged tool call; pinned by "gates the loop non-interactively".
//   - the loop it built is released exactly once ... `cleanup` -> `releaseCommandRuntime` (drain, then dispose);
//       pinned by "cleanup releases the loop it built, once".
//
//   - `ethos goals approve` starts nothing (P28) ...... `GoalReviewService.approveDraft` only records the decision
//       (lock row, review row, `review_decided`); a host's `GoalRunner.resumeApproved` sweep starts the goal. This
//       process is disposed after COMMAND_DRAIN_MS, so it must never own a run. Pinned by
//       packages/wiring/src/__tests__/goal-approval-sweep.test.ts; the command says whether a host will pick the
//       goal up (`hostRunning`, __tests__/goals-command.test.ts "P28").
//
// Limitations (no enforcer):
//   - `ethos goals` cannot see an `ethos serve` process (it holds no lock): `hostRunning` reads `gateway.lock`,
//     so the "no host running" note can be wrong while only `ethos serve` is up. The goal is still resumed there.
//   - `alreadyPassing` is not supplied: nothing runs the checks before attempt 1.

type GoalsLoop = GatableLoop &
  ReleasableRuntime & {
    goals: {
      store: Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents'>;
      review?: GoalsCommandDeps['review'];
      dockerAvailable?: GoalsCommandDeps['dockerAvailable'];
      verification?: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'>;
      composed?: { evidence: GoalsCommandDeps['evidence'] };
    };
  };

export interface GoalsLoaderDeps {
  loadConfig(): Promise<EthosConfig>;
  createLoop(config: EthosConfig): Promise<GoalsLoop>;
  gate(runtime: GoalsLoop, config: EthosConfig, why: string): () => void;
  release(runtime: GoalsLoop, opts: { label: string }): Promise<void>;
  /** A live `gateway.lock` holder: the host whose sweep starts an approved goal (P28). */
  hostRunning?: () => boolean;
  out(line: string): void;
  err(line: string): void;
}

export function createGoalsLoader(d: GoalsLoaderDeps): {
  load(): Promise<GoalsCommandDeps | null>;
  cleanup(): Promise<void>;
} {
  let built: GoalsLoop | null = null;
  return {
    async load() {
      const config = await d.loadConfig();
      const runtime = await d.createLoop(config);
      built = runtime;
      d.gate(runtime, config, '`ethos goals` has no prompt to answer it');
      const { store, review, verification, dockerAvailable } = runtime.goals;
      if (!review || !verification || !dockerAvailable) return null;
      return {
        store: {
          get: (id) => store.get(id),
          getAttempts: (id) => store.getAttempts(id),
          getEvents: (id) => store.getEvents(id),
          listEvidence: (id, o) => verification.listEvidence(id, o),
          latestDraft: (id) => verification.latestDraft(id),
          getLock: (id) => verification.getLock(id),
        },
        review,
        ...(runtime.goals.composed?.evidence ? { evidence: runtime.goals.composed.evidence } : {}),
        dockerAvailable,
        ...(d.hostRunning ? { hostRunning: d.hostRunning } : {}),
        out: d.out,
        err: d.err,
      };
    },
    async cleanup() {
      const runtime = built;
      built = null;
      if (runtime) await d.release(runtime, { label: 'goals agent loop' });
    },
  };
}
