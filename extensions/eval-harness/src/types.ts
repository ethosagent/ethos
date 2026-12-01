import type { LLMProvider, ModelTierName, Storage } from '@ethosagent/types';

export interface EvalExpected {
  id: string;
  expected: string;
  match?: 'exact' | 'contains' | 'regex' | 'llm';
}

export interface EvalLoopRunOptions {
  dryRun?: boolean;
  dryRunMaxToolCalls?: number;
  temperature?: number;
}

export interface EvalTaskResult {
  taskId: string;
  score: number;
  toolNames: string[];
  costUsd: number | null;
  /** The assistant text the scorer saw (unredacted; consumers redact and truncate). */
  response: string;
  /** Set when the turn threw (the task scores 0) or the case-end release failed (recorded after scoring, so the score stands). */
  error: string | null;
  /** The scorer that produced `score` (`exact` | `contains` | `regex` | `llm`). */
  scorer: string;
}

export interface EvalRunOptions {
  concurrency: number;
  outputPath: string;
  defaultScorer: 'exact' | 'contains' | 'regex' | 'llm';
  llmProvider?: LLMProvider;
  /** Storage backend. Injected by the composition root; required — never
   *  falls back to raw disk. */
  storage: Storage;
  /** Force every task onto this tier (`/tier deep` for the whole run) — the
   *  always-deep arm of the escalation comparison. */
  tierOverride?: ModelTierName;
  /**
   * This run's id, put in every session key (`eval:<runId>:[<personalityId>:]<taskId>`), so two
   * runs of one case get two sessions and two sandbox workspaces (plan 08 Task 1.5). Absent →
   * the run-less `eval:[<personalityId>:]<taskId>` key.
   */
  runId?: string;
  /**
   * Called once per case after its turn drained and was scored, with its session key. Wiring
   * binds it to destroying the case's sandbox workspace (`evalCaseEndRelease`). A failure is
   * written to the case's record and never changes its score.
   */
  onCaseEnd?: (sessionKey: string) => Promise<void> | void;
  /** Forwarded verbatim into each `loop.run` call (dry-run replays, pinned temperature). */
  runOptions?: EvalLoopRunOptions;
  /** Called once per task after scoring (05 harness-evolution search loop). */
  onTaskResult?: (result: EvalTaskResult) => void;
}

export interface EvalStats {
  total: number;
  passed: number;
  failed: number;
  avgScore: number;
}
