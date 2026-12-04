import { type EthosConfig, resolveGoalVerifier } from '@ethosagent/config';
import type { GoalStore, GoalVerificationStore } from '@ethosagent/types';
import type { EvidencePruneCounts } from '../lib/goal-evidence-cli';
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
//   - no goal store face is "not enabled", not a crash ... neither `review` nor `history` on the result -> `load`
//       returns null -> `runGoals` throws NOT_CONFIGURED; pinned by __tests__/goals-loader.test.ts "returns null ...".
//   - mode off keeps evidence and reopen of past goals (P29) ... `history`; pinned by "mode off: past goals keep
//       evidence and reopen" in __tests__/goals-history-command.test.ts.
//   - `evidence prune` runs the evidence owner wiring composed ... `EvidenceStore.prune` through `LockedEvidenceStore`
//       (cross-process lock) from the same `evidence` the byte reads use; the default age is
//       `resolveGoalVerifier(config).evidenceRetentionDays`; pinned by "evidence prune uses ..." in
//       __tests__/goals-loader.test.ts.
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

/** The evidence owner as wiring composes it: bytes for `evidence <id> <sha>`, and `EvidenceStore.prune`. */
type LoopEvidence = GoalsCommandDeps['evidence'] & {
  prune?(i: {
    goalIds: readonly string[];
    olderThanMs: number;
    dryRun?: boolean;
  }): Promise<EvidencePruneCounts>;
};

type GoalsLoop = GatableLoop &
  ReleasableRuntime & {
    goals: {
      store: Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents'> &
        Partial<Pick<GoalStore, 'list'>>;
      /** Composed in every mode (wiring `LoopGoals.metrics`). */
      metrics?: GoalsCommandDeps['metrics'];
      review?: GoalsCommandDeps['review'];
      dockerAvailable?: GoalsCommandDeps['dockerAvailable'];
      verification?: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'>;
      composed?: { evidence: LoopEvidence };
      /** Mode off, nothing waiting: evidence and reopen of past goals (P29). */
      history?: {
        review: GoalsCommandDeps['review'];
        verification: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'>;
        evidence: LoopEvidence;
      };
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
      const { store, history } = runtime.goals;
      // P29: past goals keep their evidence and reopen whatever the mode; the history face carries no verifier,
      // so a decision on it is refused by its review service (packages/wiring/src/goal-history.ts).
      const full =
        runtime.goals.review && runtime.goals.verification && runtime.goals.dockerAvailable;
      const review = full ? runtime.goals.review : history?.review;
      const verification = full ? runtime.goals.verification : history?.verification;
      const dockerAvailable = full ? runtime.goals.dockerAvailable : async () => false;
      const evidence = full ? runtime.goals.composed?.evidence : history?.evidence;
      if (!review || !verification || !dockerAvailable) return null;
      const pruner = evidence?.prune?.bind(evidence);
      const list = store.list?.bind(store);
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
        ...(runtime.goals.metrics ? { metrics: runtime.goals.metrics } : {}),
        ...(evidence ? { evidence } : {}),
        ...(pruner && list
          ? {
              evidencePrune: {
                retentionDays: resolveGoalVerifier(config).evidenceRetentionDays,
                goals: () => list(),
                run: (i) => pruner(i),
              },
            }
          : {}),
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
