import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { type EthosConfig, resolveGoalVerifier } from '@ethosagent/config';
import { EthosError, type GoalStore, type GoalVerificationStore } from '@ethosagent/types';
import type { EvidencePruneCounts } from '../lib/goal-evidence-cli';
import type { GatableLoop } from '../lib/non-interactive-approval';
import type { ReleasableRuntime } from '../lib/release-command-runtime';
import type { GoalsCommandDeps, GoalsRunFace } from './goals';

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
//       process is disposed after COMMAND_DRAIN_MS, so it must never own a run, except `goals create` (and
//       `checks draft`), which own theirs in the foreground and await `whenIdle` before `cleanup`; pinned by
//       __tests__/goals-loader.test.ts "the run face comes from the loop's executor, and cleanup runs after
//       whenIdle". Pinned by
//       packages/wiring/src/__tests__/goal-approval-sweep.test.ts; the command says whether a host will pick the
//       goal up (`hostRunning`, __tests__/goals-command.test.ts "P28").
//
// Limitations (no enforcer):
//   - `ethos goals` cannot see an `ethos serve` process (it holds no lock): `hostRunning` reads `gateway.lock`,
//     so the "no host running" note can be wrong while only `ethos serve` is up. The goal is still resumed there.
//   - `alreadyPassing` is not supplied: the only pre-work check run happens after the lock (`runBaselineChecks`).

/** The evidence owner as wiring composes it: bytes for `evidence <id> <sha>`, and `EvidenceStore.prune`. */
type LoopEvidence = GoalsCommandDeps['evidence'] & {
  prune?(i: { olderThanMs: number; dryRun?: boolean }): Promise<EvidencePruneCounts>;
};

type GoalsLoop = GatableLoop &
  ReleasableRuntime & {
    goals: {
      store: Pick<GoalStore, 'get' | 'getAttempts' | 'getEvents' | 'create'> &
        Partial<Pick<GoalStore, 'list'>>;
      /** The `GoalRunner` wiring composed (`LoopGoals.executor`): `create` starts a goal on it and awaits `whenIdle`. */
      executor?: Pick<GoalsRunFace, 'canExecute' | 'startGoal' | 'whenIdle' | 'draftChecks'>;
      /** Composed in every mode (wiring `LoopGoals.metrics`). */
      metrics?: GoalsCommandDeps['metrics'];
      review?: GoalsCommandDeps['review'];
      dockerAvailable?: GoalsCommandDeps['dockerAvailable'];
      verification?: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'>;
      composed?: {
        evidence: LoopEvidence;
        configuredDrivers(): ReadonlySet<string>;
        verifies(personalityId: string): boolean;
        creatorSkipReason?: GoalsRunFace['creatorSkipReason'];
      };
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

/**
 * `--checks` is a user-supplied path, so apps read it directly (as `commands/batch.ts` does). Opened non-blocking,
 * the descriptor itself must be a regular file (a FIFO, device or directory reports size 0 to `stat`, so a size
 * check alone would read it without bound), and at most `maxBytes + 1` bytes are read, so a file that grows after
 * the check is still bounded. Pinned by __tests__/goals-loader.test.ts "the --checks file reader".
 */
async function readCapped(path: string, maxBytes: number): Promise<string> {
  let fh: FileHandle;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`,
      action: 'Check the path given to --checks.',
    });
  }
  try {
    if (!(await fh.stat()).isFile()) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `${path} is not a regular file`,
        action: 'Give --checks a path to a JSON file.',
      });
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, null);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    if (got > maxBytes) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `${path} is larger than ${maxBytes / 1024} KiB`,
        action: 'Shorten the checks file; a spec has at most 20 checks and 10 rubric items.',
      });
    }
    return buf.toString('utf8', 0, got);
  } finally {
    await fh.close();
  }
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
      const { executor, composed } = runtime.goals;
      const draftChecks = executor?.draftChecks?.bind(executor);
      const runFace: GoalsRunFace | undefined = executor
        ? {
            personalityId: config.personality,
            configuredDrivers: composed?.configuredDrivers() ?? new Set<string>(),
            verifies: (id) => composed?.verifies(id) ?? false,
            creatorSkipReason: (g) => composed?.creatorSkipReason?.(g) ?? null,
            canExecute: () => executor.canExecute(),
            create: (input) => store.create(input),
            startGoal: (id) => executor.startGoal(id),
            whenIdle: () => executor.whenIdle(),
            ...(draftChecks ? { draftChecks } : {}),
            readFile: readCapped,
          }
        : undefined;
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
        ...(pruner
          ? {
              evidencePrune: {
                retentionDays: resolveGoalVerifier(config).evidenceRetentionDays,
                run: (i) => pruner(i),
              },
            }
          : {}),
        dockerAvailable,
        ...(runFace ? { run: runFace } : {}),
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
