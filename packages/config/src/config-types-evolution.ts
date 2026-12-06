// Operator-settings blocks of `EthosConfig`, split from `config-types.ts` (pure move; re-exported there).

/**
 * Replay-gated learning (plan `trust-before-reach.md` L-D8). Operator
 * settings, not identity: `PersonalityConfig` is deliberately untouched,
 * because two deployments of the same personality can reasonably disagree
 * about how much a nightly replay may spend.
 *
 * Every field is optional and absent means "the default". The defaults are
 * `LEARNING_REPLAY_DEFAULTS`; read the block through `resolveLearningReplay`
 * rather than spelling `?? 8` at each use, so the four numbers have one
 * owner. Config keys:
 *   learningReplay.enabled: true
 *   learningReplay.maxCases: 8
 *   learningReplay.maxCostUsd: 0.50
 *   learningReplay.maxCandidatesPerRun: 5
 */
export interface LearningReplayConfig {
  /**
   * `false` stops replay running at all: the nightly `replay` step is a
   * no-op and candidates wait for a human. It does NOT re-open the ungated
   * auto-apply paths replay replaced (L-D1) — a candidate with no verdict is
   * never auto-promoted.
   */
  enabled?: boolean;
  /**
   * Cases replayed per candidate, at most 3 of them target cases (L-D6).
   * The floor of 3 is the verdict rule's, not this key's: below 3 no run can
   * reach verdict `pass`, so a smaller value is refused here rather than
   * quietly making every candidate `incomplete`.
   */
  maxCases?: number;
  /**
   * USD ceiling for one candidate's replay, summed from the replay loops'
   * `usage` events (L-D7). Exceeding it stops the run with verdict
   * `incomplete`, so the gate fails closed. Grader calls are not counted in
   * dollars (`llmJudgeScorer` reports no usage); they are bounded by count.
   */
  maxCostUsd?: number;
  /** Candidates one nightly `replay` step may run (L-D9). */
  maxCandidatesPerRun?: number;
}

/**
 * Harness evolution (plan 05). Operator settings, not identity: `PersonalityConfig` is
 * untouched. Opt-in: `enabled` defaults to false and only personalities listed in
 * `personalities` take part (built-ins are refused). Read the block through `resolveEvolution`
 * (`EVOLUTION_DEFAULTS` owns the numbers). Config keys:
 *   evolution.enabled: true
 *   evolution.personalities: coder, sage
 *   evolution.evalMode: dry
 *   evolution.mutatorModel: <alias or role>
 *   evolution.maxGenerations: 5
 *   evolution.childrenPerGeneration: 2
 *   evolution.smokeTasks: 5
 *   evolution.maxTrainTasks: 40
 *   evolution.maxCostUsdPerGeneration: 2
 *   evolution.maxCostUsdPerRun: 10
 *   evolution.patience: 3
 *   evolution.heldout.perRun: 2
 *   evolution.heldout.maxQueriesPerVersion: 20
 *   evolution.heldout.minDelta: 0.03
 *   evolution.heldout.minVerifiedShare: 0.7
 *   evolution.heldout.maxCostRatio: 1.25
 */
export interface EvolutionConfig {
  enabled?: boolean;
  personalities?: string[];
  evalMode?: 'dry' | 'sandbox';
  mutatorModel?: string;
  maxGenerations?: number;
  childrenPerGeneration?: number;
  smokeTasks?: number;
  maxTrainTasks?: number;
  maxCostUsdPerGeneration?: number;
  maxCostUsdPerRun?: number;
  patience?: number;
  heldout?: {
    perRun?: number;
    maxQueriesPerVersion?: number;
    minDelta?: number;
    minVerifiedShare?: number;
    maxCostRatio?: number;
  };
}

/**
 * The eval suite's scheduled runs (plan 02 F2, "Config surfaces"). Operator
 * settings, not identity. Every field is optional; the defaults are
 * `EVAL_SUITE_DEFAULTS` and readers go through `resolveEvalSuite`. Config keys:
 *   evalSuite.suites: engineer, researcher, reviewer
 *   evalSuite.maxConcurrency: 16
 *   evalSuite.nightly.enabled: false
 *   evalSuite.nightly.cron: 0 2 * * *
 *   evalSuite.nightly.samplePerPersonality: 40
 *   evalSuite.nightly.budgetUsd: 3
 *   evalSuite.weekly.enabled: false
 *   evalSuite.weekly.cron: 0 2 * * 0
 *   evalSuite.weekly.attempts: 2
 *   evalSuite.weekly.budgetUsd: 40
 *   evalSuite.public.swebenchVerified.enabled: false
 *   evalSuite.public.swebenchVerified.cron: 0 4 1 * *
 *   evalSuite.public.swebenchVerified.budgetUsd: 100              (effective sample = min(sample, floor(budgetUsd / 2)))
 *   evalSuite.public.swebenchVerified.registry: ""
 *   evalSuite.public.swebenchVerified.graderWorkers: 4
 *   evalSuite.public.swebenchVerified.allowDockerSocket: false   (true = grading may mount the Docker socket)
 *   evalSuite.public.swebenchVerified.sample: 50                  (0 = every imported instance)
 *   evalSuite.alert.origin.platform: telegram   (with chatId; absent → no channel)
 *   evalSuite.alert.origin.chatId: -100123
 *   evalSuite.alert.origin.botKey: ops          (optional)
 *   evalSuite.alert.onClean: false
 */
export interface EvalSuiteConfig {
  /** Suite ids the scheduled runs cover. */
  suites?: string[];
  /** Upper bound on a run's attempt concurrency (D15, D19). */
  maxConcurrency?: number;
  nightly?: { enabled?: boolean; cron?: string; samplePerPersonality?: number; budgetUsd?: number };
  weekly?: { enabled?: boolean; cron?: string; attempts?: number; budgetUsd?: number };
  public?: {
    swebenchVerified?: {
      enabled?: boolean;
      cron?: string;
      budgetUsd?: number;
      registry?: string;
      graderWorkers?: number;
      allowDockerSocket?: boolean;
      sample?: number;
    };
  };
  alert?: { origin?: EvalAlertOrigin; onClean?: boolean };
}

/** Where eval alerts are delivered (F3). Both `platform` and `chatId` are required. */
export interface EvalAlertOrigin {
  platform: string;
  chatId: string;
  botKey?: string;
}
