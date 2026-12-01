// Public types of @ethosagent/harness-evolution (plan 05, "Interfaces offered").
//
// Pure declarations. The package imports no `@ethosagent/core`: the loop a
// `VariantLoopFactory` builds is typed by the caller (wiring and 02's runner pass
// `AgentLoop`), so this package stays inside its allowed dependency set
// (`@ethosagent/types`, `@ethosagent/sqlite`, `@ethosagent/personalities`).

/** The only paths a variant may name. Enforced at runtime by `assertVariantPath` (surface.ts). */
export type VariantRelPath = 'SOUL.md' | 'toolset.yaml' | 'config.yaml' | `skills/${string}.md`;

/** Content-addressed: variantId = sha256(canonicalJson(manifest)) (`variantIdOf`, manifest.ts). */
export interface VariantManifest {
  personalityId: string;
  /** relPath → blob hash, or null = the file is absent in this variant. Only mutable-surface paths. */
  files: Readonly<Record<VariantRelPath, string | null>>;
}

export interface MaterializedVariant {
  variantId: string;
  personalityId: string;
  /** Absolute live dir. */
  personalityDir: string;
  /** Absolute path → bytes (null = hidden). Exactly the OverlayShadow list (D7). */
  shadows: ReadonlyArray<{ path: string; content: string | null }>;
}

export interface VariantRunOptions {
  dryRun: boolean;
  dryRunMaxToolCalls?: number;
  temperature: number;
}

/**
 * Builds one isolated loop for a variant; the caller disposes it. `TLoop` is the agent loop
 * type (`AgentLoop` at every real call site); it is a parameter so this package does not
 * import `@ethosagent/core`.
 */
export type VariantLoopFactory<TLoop = unknown> = (variant: MaterializedVariant) => Promise<{
  loop: TLoop;
  runOptions: VariantRunOptions;
  dispose(): Promise<void>;
}>;

/** Why `VariantChecks.validate` refused a child (plan 05 B3; enforcer: wiring `createVariantChecks`). */
export type VariantCheckCode =
  | 'loader'
  | 'config_warning'
  | 'constitution'
  | 'skill_frontmatter'
  | 'skill_vet';

export type VariantCheckResult =
  | { ok: true }
  | { ok: false; code: VariantCheckCode; detail: string };

/**
 * The injected validation port (plan 05 "Interfaces"): does the child load as a valid personality?
 * Implemented in `packages/wiring/src/evolution.ts` (`createVariantChecks`); the engine never
 * imports the loader, the constitution or the skills package. generation.ts runs
 * `checkVariantSurface` BEFORE these checks, so `validate` sees only children that already passed
 * the surface check.
 */
export interface VariantChecks {
  validate(child: {
    personalityId: string;
    /** The child's full mutable-surface content: relPath → text, null = absent. */
    files: Readonly<Record<string, string | null>>;
  }): Promise<VariantCheckResult>;
}

/**
 * One change, from a closed set (D4). Skill `file` is the full manifest path
 * (`skills/<id>.md`), so it goes straight through `assertVariantPath`.
 */
export type MutationOp =
  | { kind: 'expression.rewrite'; text: string; rationale: string }
  | { kind: 'toolset.remove'; tools: string[]; rationale: string }
  | { kind: 'toolset.restore'; tools: string[]; rationale: string }
  | { kind: 'skill.rewrite'; file: string; content: string; rationale: string }
  | { kind: 'skill.create'; file: string; content: string; rationale: string }
  | { kind: 'skill.remove'; file: string; rationale: string }
  | {
      kind: 'config.set';
      key: ConfigAllowlistKey;
      value: string;
      rationale: string;
    };

export type ConfigAllowlistKey =
  | 'context_layering.mode'
  | 'context_layering.max_depth'
  | 'context_layering.cap_total_chars';

// ---------------------------------------------------------------------------
// Eval port (consumer-side copy of 02's shape; plan "Upstream assumptions")
// ---------------------------------------------------------------------------

export type EvalSplit = 'train' | 'heldout';

export interface EvalSuiteRef {
  suiteId: string;
  /** Content hash of the task set + scorer/verifier versions. Changes means scores are not comparable. */
  version: string;
  personalityId: string;
}

export interface EvalTaskRef {
  id: string;
  split: EvalSplit;
  prompt: string;
}

export interface EvalTaskScore {
  taskId: string;
  score: number;
  passed: boolean;
  method: string;
  verified: boolean;
  /** Train only. */
  feedback: string | null;
  response: string;
  toolCalls: string[];
  costUsd: number;
  error: string | null;
  flags: string[];
}

export interface EvalSuiteRunReport {
  suite: EvalSuiteRef;
  split: EvalSplit;
  scores: EvalTaskScore[];
  totalCostUsd: number;
  stoppedBy: 'complete' | 'budget' | 'error';
}

export interface EvalSuitePort<TLoop = unknown> {
  resolve(personalityId: string): Promise<EvalSuiteRef | null>;
  tasks(suite: EvalSuiteRef, split: EvalSplit): Promise<EvalTaskRef[]>;
  run(input: {
    suite: EvalSuiteRef;
    split: EvalSplit;
    taskIds?: readonly string[];
    loopFactory: VariantLoopFactory<TLoop>;
    variant: MaterializedVariant;
    maxCostUsd: number;
    concurrency: number;
    signal?: AbortSignal;
  }): Promise<EvalSuiteRunReport>;
}

// ---------------------------------------------------------------------------
// Archive rows (`learning/evolution/archive.db`, plan "Data model")
// ---------------------------------------------------------------------------

export type StopReason = 'generations' | 'budget' | 'patience' | 'aborted' | 'error';
export type VariantOrigin = 'live' | 'mutation' | 'restore';
export type VariantStatus = 'root' | 'admitted' | 'rejected' | 'invalid' | 'deferred';
export type PromotionState = 'none' | 'pending' | 'promoted' | 'rejected' | 'rolled_back' | 'stale';
export type EvalStage = 'smoke' | 'full' | 'reanchor' | 'heldout';

export interface RunRow {
  id: string;
  personalityId: string;
  epochRootId: string;
  contextHash: string;
  seed: number;
  /** JSON text of the run's `EvolutionConfig`. */
  configJson: string;
  startedAt: string;
  /** The eval suite files the run was given (absent when a test seam supplied the suite). */
  suite?: { tasksPath: string; expectedPath: string };
}

export interface GenerationRow {
  runId: string;
  n: number;
  parentIds: readonly string[];
  startedAt: string;
}

export interface GenerationTotals {
  children: number;
  admitted: number;
  costUsd: number;
  mutatorCostUsd: number;
  endedAt: string;
}

export interface VariantRow {
  id: string;
  personalityId: string;
  parentId: string | null;
  epoch: number;
  origin: VariantOrigin;
  manifest: VariantManifest['files'];
  /** NULL for roots. */
  op: MutationOp | null;
  status: VariantStatus;
  statusReason: string | null;
  toolBucket: number | null;
  promptBucket: number | null;
  staticPromptBytes: number | null;
  runId: string | null;
  generation: number | null;
  promotionState: PromotionState;
  candidateId: string | null;
  createdAt: string;
}

export interface EvaluationRow {
  id: string;
  variantId: string;
  contextHash: string;
  split: EvalSplit;
  stage: EvalStage;
  suiteVersion: string;
  n: number;
  meanScore: number;
  passes: number;
  verifiedShare: number;
  costUsd: number;
  stoppedBy: string;
  createdAt: string;
}

export interface TaskScoreRow {
  taskId: string;
  score: number;
  passed: boolean;
  verified: boolean;
  method: string;
  costUsd: number;
  flags: readonly string[];
  /** Train only; refused for held-out evaluations (R2). */
  feedback: string | null;
}

export interface HeldoutQueryRow {
  id: string;
  personalityId: string;
  suiteVersion: string;
  variantId: string;
  liveVariantId: string;
  evaluationId: string;
  wins: boolean;
  reasons: readonly string[];
  createdAt: string;
}

/** One row of `SQLiteEvolutionArchive.runs` (the web status view). */
export interface RunSummaryRow {
  id: string;
  epochRootId: string;
  startedAt: string;
  endedAt: string | null;
  stopReason: StopReason | null;
  costUsd: number;
}
