import { z } from 'zod';

// ---------------------------------------------------------------------------
// `evalSuite.*` in config.yaml, as `config.get` returns it and `config.update` accepts it (plan 02
// Task F6). `config.get` returns the block RESOLVED against `EVAL_SUITE_DEFAULTS`
// (packages/config/src/builders/eval-suite.ts, the one owner of the defaults), so the Settings form
// holds no default of its own. Bounds mirror `buildEvalSuiteConfig`, which refuses a bad value on
// load; `apps/web-api/src/__tests__/services/config-eval-suite.test.ts` pins the two together.
// ---------------------------------------------------------------------------

/** Where eval alerts are delivered. `platform` and `chatId` travel together or not at all. */
export const EvalAlertOriginSchema = z
  .object({ platform: z.string(), chatId: z.string(), botKey: z.string().nullable() })
  .strict();
export type EvalAlertOriginView = z.infer<typeof EvalAlertOriginSchema>;

export const EvalSuiteConfigSchema = z
  .object({
    suites: z.array(z.string()),
    /**
     * The suite ids the checklist offers, read-only (not part of the patch): the builder's default
     * ids plus any id already in config.yaml. There is no RPC that lists suites yet (plan 02 G1), so
     * this is the honest floor — an id the operator wrote by hand is never hidden from the list.
     */
    suiteOptions: z.array(z.string()),
    maxConcurrency: z.number().int(),
    nightly: z
      .object({
        enabled: z.boolean(),
        cron: z.string(),
        samplePerPersonality: z.number().int(),
        budgetUsd: z.number(),
      })
      .strict(),
    weekly: z
      .object({
        enabled: z.boolean(),
        cron: z.string(),
        attempts: z.number().int(),
        budgetUsd: z.number(),
      })
      .strict(),
    public: z
      .object({
        swebenchVerified: z
          .object({
            enabled: z.boolean(),
            cron: z.string(),
            budgetUsd: z.number(),
            registry: z.string(),
            graderWorkers: z.number().int(),
            allowDockerSocket: z.boolean(),
            sample: z.number().int(),
          })
          .strict(),
      })
      .strict(),
    alert: z.object({ origin: EvalAlertOriginSchema.nullable(), onClean: z.boolean() }).strict(),
    /**
     * Why the stored `alert.origin` does not load (a platform with no chat id), or null. The origin
     * then reads as null so Settings still opens; the strict loader the jobs and the gateway use
     * still refuses it. Saving a new origin, or None, replaces it.
     */
    originError: z.string().nullable(),
  })
  .strict();
export type EvalSuiteConfigView = z.infer<typeof EvalSuiteConfigSchema>;

/** The builder's `int()`: whole digits, a safe integer, 1 or more. */
const posInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().optional();
/** The builder's `usd()` reads `/^\d+(\.\d+)?$/`; a number that stringifies otherwise (1e21, 1e-7) would not load. */
const posUsd = z
  .number()
  .positive()
  .refine((n) => /^\d+(\.\d+)?$/.test(String(n)), 'a plain decimal amount of US dollars')
  .nullable()
  .optional();
const flag = z.boolean().nullable().optional();
/** Five whitespace-separated fields, the shape croner reads (`cron()` in the builder). */
const cron = z
  .string()
  .refine((s) => s.trim().split(/\s+/).length === 5, 'a five-field cron expression')
  .nullable()
  .optional();
/** `SAFE_ID` in the builder. */
const SuiteId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i);

/**
 * Per-field merge; null clears one key so its default applies again. `alert.origin` is all or
 * nothing: an object sets platform, chat id and (optionally) bot key together, `null` clears all
 * three. The server also clears any key whose value equals its default, so config.yaml does not pin
 * defaults.
 */
export const EvalSuiteConfigPatchSchema = z
  .object({
    suites: z.array(SuiteId).min(1).nullable().optional(),
    maxConcurrency: posInt,
    nightly: z
      .object({ enabled: flag, cron, samplePerPersonality: posInt, budgetUsd: posUsd })
      .strict()
      .optional(),
    weekly: z
      .object({ enabled: flag, cron, attempts: posInt, budgetUsd: posUsd })
      .strict()
      .optional(),
    public: z
      .object({
        swebenchVerified: z
          .object({
            enabled: flag,
            cron,
            budgetUsd: posUsd,
            registry: z.string().nullable().optional(),
            graderWorkers: posInt,
            allowDockerSocket: flag,
            sample: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    alert: z
      .object({
        origin: z
          .object({
            platform: z.string().min(1),
            chatId: z.string().min(1),
            botKey: z.string().nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
        onClean: flag,
      })
      .strict()
      .optional(),
  })
  .strict();
export type EvalSuiteConfigPatch = z.infer<typeof EvalSuiteConfigPatchSchema>;

// ---------------------------------------------------------------------------
// `evalSuite.{list,trend,getRun,compare}` (plan 02 Task G1): the read-only views over `evals.db`
// the Lab → Eval → Suites tab reads. The server builds every document with the @ethosagent/wiring
// views `ethos eval trend|compare` and `ethos status` use (packages/wiring/src/eval-views.ts), so the
// CLI and the web show the same numbers. Scores are fractions (0.8 = 80%), times are epoch ms. With
// no `evals.db` every route answers empty (no runs, null), and none creates the file.
// ---------------------------------------------------------------------------

const Ci95 = z.tuple([z.number(), z.number()]);
const EvalTriggerSchema = z.enum(['cli', 'nightly', 'weekly', 'monthly', 'api']);
const EvalRunStatusSchema = z.enum(['running', 'completed', 'budget_stopped', 'invalid', 'failed']);

/** A D11 regression alert (`eval_alerts`). `delta` is run − baseline; `changed` names D13 fields. */
export const EvalSuiteAlertSchema = z.object({
  alertId: z.string(),
  runId: z.string(),
  baselineRunId: z.string(),
  severity: z.enum(['soft', 'hard']),
  delta: z.number(),
  ci95: Ci95,
  changed: z.array(z.string()),
  createdAt: z.number(),
});
export type EvalSuiteAlert = z.infer<typeof EvalSuiteAlertSchema>;

/** D10 task status counts over the tasks the suite has run. */
export const EvalSuiteTaskCountsSchema = z.object({
  flaky: z.number().int(),
  saturated: z.number().int(),
  retired: z.number().int(),
});

/** U18: the suite's newest valid nightly or weekly run (ad hoc runs never count) and its alert. */
export const EvalSuiteScheduledRunSchema = z.object({
  runId: z.string(),
  trigger: EvalTriggerSchema,
  startedAt: z.number(),
  ageMs: z.number(),
  pass1: z.number(),
  ci95: Ci95,
  tasks: z.number(),
  flakyTasks: z.number(),
  alert: EvalSuiteAlertSchema.nullable(),
});

export const EvalSuiteSummarySchema = z.object({
  suiteId: z.string(),
  source: z.enum(['builtin', 'user', 'public']),
  personality: z.string().nullable(),
  version: z.string().nullable(),
  tasks: z.object({ train: z.number().int(), heldout: z.number().int() }),
  personalityInstalled: z.boolean(),
  /** Why the suite does not load, or null. */
  loadError: z.string().nullable(),
  /** Facts that do not stop the suite running (e.g. an ignored colliding directory). */
  notes: z.array(z.string()).optional(),
  /** Import state of a `public` suite (`ethos eval import`); absent for built-in and user suites. */
  public: z
    .object({
      imported: z.boolean(),
      revision: z.string(),
      instances: z.number().int(),
      importedAt: z.string().nullable(),
    })
    .optional(),
  latest: EvalSuiteScheduledRunSchema.nullable(),
  taskCounts: EvalSuiteTaskCountsSchema,
});
export type EvalSuiteSummary = z.infer<typeof EvalSuiteSummarySchema>;

export const EvalSuiteListOutputSchema = z.object({ suites: z.array(EvalSuiteSummarySchema) });

export const EvalSuiteTrendInputSchema = z.object({
  suiteId: z.string().min(1),
  /** The newest N valid runs; the server's default is the CLI's (10). */
  last: z.number().int().min(1).max(200).optional(),
});

export const EvalSuiteTrendRunSchema = z.object({
  runId: z.string(),
  trigger: EvalTriggerSchema,
  startedAt: z.number(),
  status: EvalRunStatusSchema,
  /** null when the run's stored summary is unreadable. */
  pass1: z.number().nullable(),
  ci95: Ci95.nullable(),
  tasks: z.number().nullable(),
  flakyTasks: z.number(),
  fingerprintKey: z.string(),
  /** D13 fields that differ from the previous valid run; a non-empty list is a config change. */
  changed: z.array(z.string()),
  alert: EvalSuiteAlertSchema.nullable(),
});
export type EvalSuiteTrendRun = z.infer<typeof EvalSuiteTrendRunSchema>;

/** `ethos eval trend <suite> --json` without the `ok`/`mode` envelope. Runs are newest first. */
export const EvalSuiteTrendOutputSchema = z.object({
  suiteId: z.string(),
  runs: z.array(EvalSuiteTrendRunSchema),
  latestAlert: EvalSuiteAlertSchema.nullable(),
  taskCounts: EvalSuiteTaskCountsSchema,
});
export type EvalSuiteTrend = z.infer<typeof EvalSuiteTrendOutputSchema>;

export const EvalSuiteGetRunInputSchema = z.object({ runId: z.string().min(1) });

/** One `perSuite` entry of a run's stored summary (`SuiteScore`, as far as it parses). */
export const EvalSuiteScoreSchema = z.object({
  suiteId: z.string(),
  split: z.string(),
  status: z.string(),
  tasks: z.number(),
  pass1: z.number(),
  ci95: Ci95,
  attempts: z.number().optional(),
  flakyTasks: z.number().optional(),
  costMedianUsd: z.number().optional(),
  costPerPassUsd: z.number().nullable().optional(),
  latencyP50Ms: z.number().optional(),
  latencyP90Ms: z.number().optional(),
  infraErrorRate: z.number().optional(),
  coverage: z.number().optional(),
});

export const EvalSuiteRunSchema = z.object({
  runId: z.string(),
  trigger: EvalTriggerSchema,
  status: EvalRunStatusSchema,
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  budgetUsd: z.number(),
  spentUsd: z.number(),
  plannedAttempts: z.number(),
  fingerprintKey: z.string(),
  infraErrorRate: z.number().nullable(),
  perSuite: z.array(EvalSuiteScoreSchema),
  alerts: z.array(EvalSuiteAlertSchema),
});

/** `run` is null for an unknown run id or when `evals.db` does not exist. */
export const EvalSuiteGetRunOutputSchema = z.object({ run: EvalSuiteRunSchema.nullable() });
export type EvalSuiteGetRunOutput = z.infer<typeof EvalSuiteGetRunOutputSchema>;

export const EvalSuiteCompareInputSchema = z.object({
  runA: z.string().min(1),
  runB: z.string().min(1),
});

/** `compareRuns`: run B − run A over the shared tasks (flaky and retired left out, D11). */
export const EvalSuiteComparisonSchema = z.object({
  suiteId: z.string(),
  paired: z.object({
    tasks: z.number(),
    delta: z.number(),
    ci95: Ci95,
    before: z.number(),
    now: z.number(),
  }),
  changed: z.array(z.string()),
});
export type EvalSuiteComparison = z.infer<typeof EvalSuiteComparisonSchema>;

/**
 * `ethos eval compare <runA> <runB> --json` without the `ok`/`mode` envelope. Where the CLI exits
 * with "No eval run", `suites` is null (an unknown run id, or no `evals.db`).
 */
export const EvalSuiteCompareOutputSchema = z.object({
  runA: z.string(),
  runB: z.string(),
  suites: z.array(EvalSuiteComparisonSchema).nullable(),
});
export type EvalSuiteCompare = z.infer<typeof EvalSuiteCompareOutputSchema>;

// ---------------------------------------------------------------------------
// `evalSuite.{runState,start,progress,cancel}` (plan 02 Task G1, T9b; U25): start, watch and cancel
// a suite run from the web, as `ethos eval suite run` does from a terminal. The run executes in the
// web-api process with trigger `api` (no alert row, R17), at most one web-started run at a time. The
// spec is built by wiring's `adHocSuiteSpec`, the CLI's builder, so an option left out takes the CLI
// default. Only scores reach the browser (D8): `result.run` is the `getRun` view.
// ---------------------------------------------------------------------------

/** A positive integer, as the CLI's `positiveInt` reads its flags. */
const runCount = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const EvalSplitSchema = z.enum(['train', 'heldout', 'all']);

/** `ethos eval suite run <suite…|all> --split --sample --attempts --budget --concurrency`, minus --keep-homes (D-g). */
export const EvalSuiteStartInputSchema = z
  .object({
    /** Suite ids, or `all` = `evalSuite.suites`. Mixing is impossible by shape (U19). */
    suites: z.union([z.literal('all'), z.array(SuiteId).min(1)]),
    split: EvalSplitSchema,
    /** Tasks per personality, drawn with the CLI's fixed seed. */
    sample: runCount.optional(),
    attempts: runCount.optional(),
    /** USD, positive and finite (the CLI's `--budget`). */
    budgetUsd: z.number().positive().finite().optional(),
    /** Capped by `evalSuite.maxConcurrency` in the runner (D19). */
    concurrency: runCount.optional(),
  })
  .strict();
export type EvalSuiteStartInput = z.infer<typeof EvalSuiteStartInputSchema>;

export const EvalSuiteStartOutputSchema = z.object({ runId: z.string() });

export const EvalSuiteRunIdInputSchema = z.object({ runId: z.string().min(1) });

/** U14: the suite's would-be verdict against its last valid weekly run. No alert row is written. */
export const EvalSuitePreviewSchema = z.object({
  suiteId: z.string(),
  baselineRunId: z.string().nullable(),
  paired: EvalSuiteComparisonSchema.shape.paired.nullable(),
  severity: z.enum(['soft', 'hard']).nullable(),
  changed: z.array(z.string()),
  /** `no weekly baseline yet` | `no regression` | `would alert (soft|hard)`, as the CLI prints it. */
  verdict: z.string(),
});
export type EvalSuitePreview = z.infer<typeof EvalSuitePreviewSchema>;

/**
 * `running` until the run settles; then `finished`, `cancelled` (a cancel was asked and the runner
 * recorded the aborted run — as `failed`, its status for a caller abort) or `error` (the run threw:
 * a refused spec, a store failure).
 */
export const EvalSuiteRunStateSchema = z.enum(['running', 'finished', 'cancelled', 'error']);

export const EvalSuiteProgressSchema = z.object({
  runId: z.string(),
  state: EvalSuiteRunStateSchema,
  cancelRequested: z.boolean(),
  /** The spec the run was started with, after defaults. */
  spec: z.object({
    suites: z.array(z.string()),
    split: EvalSplitSchema,
    attempts: z.number().int(),
    budgetUsd: z.number(),
    concurrency: z.number().int(),
    sample: z.number().int().nullable(),
  }),
  plannedAttempts: z.number().int(),
  completedAttempts: z.number().int(),
  /**
   * The size of the current public-suite grading round (the first batch, then each re-grade) once the pool is done (plan 02b D7: graded attempts
   * are recorded in one burst, so `completedAttempts` stalls until then); null before that and for
   * runs with no public suite. Set from wiring's `onGrading`. Optional: additive (plan 02b D12),
   * so a client still parses an older server's progress.
   */
  gradingAttempts: z.number().int().nullable().optional(),
  /** Agent plus grader cost so far (D15), USD. */
  spentUsd: z.number(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  /** Set once the run settled without throwing. `invalid` is the CLI's exit-2 rule. */
  result: z
    .object({
      run: EvalSuiteRunSchema.nullable(),
      invalid: z.boolean(),
      comparison: z.array(EvalSuitePreviewSchema),
    })
    .nullable(),
  /** Set when the run threw. */
  error: z.object({ cause: z.string(), action: z.string().nullable() }).nullable(),
});
export type EvalSuiteProgress = z.infer<typeof EvalSuiteProgressSchema>;

/** `progress` is null for a run this web-api process did not start (or no longer remembers). */
export const EvalSuiteProgressOutputSchema = z.object({
  progress: EvalSuiteProgressSchema.nullable(),
});

/** What the Run suite control needs before it can open: the CLI defaults, Docker, the active run. */
export const EvalSuiteRunStateOutputSchema = z.object({
  defaults: z.object({
    /** What `all` names (`evalSuite.suites`). */
    suites: z.array(z.string()),
    split: EvalSplitSchema,
    attempts: z.number().int(),
    budgetUsd: z.number(),
    concurrency: z.number().int(),
    maxConcurrency: z.number().int(),
    sampleSeed: z.string(),
  }),
  docker: z.object({
    available: z.boolean(),
    cause: z.string().nullable(),
    action: z.string().nullable(),
  }),
  /** The web-started run in flight, or null. */
  active: EvalSuiteProgressSchema.nullable(),
});
export type EvalSuiteRunState = z.infer<typeof EvalSuiteRunStateOutputSchema>;

// ---------------------------------------------------------------------------
// `evalSuite.{importPublic,importState}` (plan 02b S6): `ethos eval import <suite>` from the web.
// The import runs in the web-api process, one at a time, and its state is in memory (a restart
// loses it; the cache on disk stays authoritative through `list`). A failure carries the
// EthosError message, never a stack.
// ---------------------------------------------------------------------------

/** The public suite ids `importPublicSuite` knows (wiring's `PUBLIC_DATASETS`, pinned by eval-suite-import.service.test.ts). */
export const EvalPublicSuiteIdSchema = z.enum(['swebench-verified']);

export const EvalSuiteImportInputSchema = z
  .object({
    suiteId: EvalPublicSuiteIdSchema,
    /** Keep the first N dataset rows; absent = all. */
    limit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type EvalSuiteImportInput = z.infer<typeof EvalSuiteImportInputSchema>;

export const EvalSuiteImportStateSchema = z.object({
  state: z.enum(['idle', 'running', 'done', 'failed']),
  suiteId: EvalPublicSuiteIdSchema.optional(),
  limit: z.number().int().optional(),
  /** Rows written (`done`). */
  imported: z.number().int().optional(),
  /** Rows in the upstream file (`done`). */
  rows: z.number().int().optional(),
  /** `failed`: the error message and its action. */
  error: z.string().optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
});
export type EvalSuiteImportState = z.infer<typeof EvalSuiteImportStateSchema>;

export const EvalSuiteImportOutputSchema = z.object({ state: EvalSuiteImportStateSchema });
