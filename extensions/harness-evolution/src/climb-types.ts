// Public shapes of the climb loop (generation.ts re-exports them; index.ts exports them from there).

import type { VariantBlobs } from './blobs';
import type { ContextParts } from './context-hash';
import type { Mutator } from './mutator-input';
import type { SQLiteEvolutionArchive } from './store';
import type { SurfaceInput } from './surface';
import type { EvalSuitePort, StopReason, VariantChecks, VariantLoopFactory } from './types';

export interface LivePersonality {
  /** Absolute live dir. Read-only: nothing here is ever written. */
  dir: string;
  /** relPath → text, null = absent. Mutable-surface paths only. */
  files: Readonly<Record<string, string | null>>;
  hasSkillsDir: boolean;
}

export interface ClimbDeps<TLoop = unknown> {
  archive: SQLiteEvolutionArchive;
  blobs: VariantBlobs;
  suite: EvalSuitePort<TLoop>;
  loopFactory: VariantLoopFactory<TLoop>;
  mutator: Mutator;
  checks: VariantChecks;
  textChecks: SurfaceInput['textChecks'];
  /** The repo's secret redactor; applied to task text shown to the mutator. */
  redact: (text: string) => string;
  readLive(personalityId: string): Promise<LivePersonality>;
  context: ContextParts;
  /** `null` = another run holds the personality's lock. */
  acquireLock?: (personalityId: string) => Promise<{ release(): Promise<void> } | null>;
  /** Skill paths the skill lock forbids touching. */
  lockedSkills?: ReadonlySet<string>;
  /** Cumulative mutator spend in USD, read before and after each proposal. */
  mutatorCostUsd?: () => number;
  concurrency?: number;
  now?: () => string;
  newId?: () => string;
  onError?: (err: unknown) => void;
}

export interface ClimbOptions {
  personalityId: string;
  generations: number;
  maxCostUsdPerRun: number;
  maxCostUsdPerGeneration: number;
  maxTrainTasks: number;
  patience?: number;
  seed?: number;
  /** Held-out clause: minimum mean delta over live. Default 0.03. */
  heldoutMinDelta?: number;
  maxHeldoutQueriesPerVersion?: number;
  signal?: AbortSignal;
}

export type GenerationOutcomeKind =
  | 'admitted'
  | 'rejected'
  | 'invalid'
  | 'deferred'
  | 'dedupe'
  | 'no_proposal'
  | 'op_error';

export interface GenerationOutcome {
  n: number;
  parentId: string;
  childId: string | null;
  outcome: GenerationOutcomeKind;
  alpha: number | null;
  parentAlpha: number;
  reason: string | null;
}

export interface HeldoutResult {
  variantId: string;
  liveVariantId: string;
  wins: boolean;
  reasons: string[];
  candidateMean: number;
  liveMean: number;
  n: number;
}

export interface ClimbSummary {
  runId: string;
  personalityId: string;
  epoch: number;
  rootId: string;
  contextHash: string;
  suiteVersion: string;
  trainTasks: number;
  rootAlpha: number;
  bestId: string;
  bestAlpha: number;
  generations: GenerationOutcome[];
  stopReason: StopReason;
  costUsd: number;
  mutatorCostUsd: number;
  heldout: HeldoutResult | null;
}
