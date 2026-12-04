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
  /** Default 0: the v0 "unverified held-out" posture (digest says so). 03 raises it to 0.7. */
  heldoutMinVerifiedShare?: number;
  heldoutMaxCostRatio?: number;
  maxHeldoutQueriesPerVersion?: number;
  /** The eval suite files the run reads; stored on the run row so `send` can find the suite again. */
  suite?: { tasksPath: string; expectedPath: string };
  signal?: AbortSignal;
}

/** The open-ended run (`runEvolution`): `ClimbOptions` plus the v1 knobs (D8, D11, D12, D17). */
export interface EvolutionOptions extends ClimbOptions {
  /** k parents (and children) per generation. Default 2. */
  childrenPerGeneration?: number;
  /** Smoke stage size; 0 skips the stage. Default 5. */
  smokeTasks?: number;
  /** Contenders evaluated on held-out per run. Default 2. */
  heldoutPerRun?: number;
  /** Admitted variants re-evaluated when the context changed. Default 3. */
  reanchorTop?: number;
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
  /** Failed clauses of `wins`; empty on a win. */
  reasons: string[];
  /** Caveats on a win, e.g. 'unverified held-out'. */
  notes: string[];
  /** Set when the only failed clause is the verified-share floor on unverified tasks (`unverifiedHint`). */
  hint?: string;
  candidateMean: number;
  liveMean: number;
  n: number;
}

export interface ClimbSummary {
  runId: string;
  /** The run's seed: `opts.seed`, else a random 32-bit value (stored on the run, so a run can be replayed). */
  seed: number;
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
  /** The first held-out verdict (best contender), for the v0 shape. */
  heldout: HeldoutResult | null;
  /** Every held-out verdict of the run, best train score first. */
  contenders: HeldoutResult[];
  /** Admitted variants re-evaluated at the start because the context changed (D17). */
  reanchored: string[];
}
