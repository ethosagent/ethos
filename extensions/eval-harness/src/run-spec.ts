// The run contract other plans call through `runEvalSuite` (plan 02,
// "Interfaces offered to other plans"). Types only.

import type { SuiteScore } from './score';
import type { EvalSplit } from './suite/split';
import type { RunStatus } from './suite-runner';

export interface RunSpec {
  suites: string[];
  split: EvalSplit | 'all';
  sample?: { perPersonality: number; seed: string };
  attempts: number;
  budgetUsd: number;
  concurrency: number;
  modelOverride?: string;
  tierOverride?: 'fast' | 'deep';
  trigger: 'cli' | 'nightly' | 'weekly' | 'monthly' | 'api';
}

export interface RunSummary {
  runId: string;
  status: RunStatus;
  /**
   * The budget stopped the run (U9). `status` is then `budget_stopped`, or
   * `invalid` when under 80% of planned attempts ran. Absent on older rows.
   */
  stopReason?: 'budget_stopped';
  /** Key of the run's `RunFingerprint` (fingerprint.ts). */
  fingerprintKey: string;
  /** Per suite: one entry for the spec's split, or train, heldout and all for `split: 'all'`. */
  perSuite: SuiteScore[];
  spentUsd: number;
  infraErrorRate: number;
}
