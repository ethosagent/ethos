import { z } from 'zod';

// ---------------------------------------------------------------------------
// `evalSuite.{tasks,task}`: the task browser in Lab → Eval → Suites.
//
// Train tasks are shown in full. A held-out task is shown by identity and by its recent outcomes
// (scores) only: its prompt, turns, checker, fixture and solution never cross the RPC (plan D8, so
// nothing the user reads can leak into learning). The server builds the redacted shape
// (packages/wiring/src/eval-tasks.ts); the held-out schemas are `.strict()` and have no prompt
// field, so adding one is a type error. Pinned by `__tests__/eval-suite-tasks-contract.test.ts`
// and the redaction tests in packages/wiring and apps/web-api.
// ---------------------------------------------------------------------------

/** A suite dir name: no separators or dots, so it can never name a path. Same shape as the start input's. */
const SuiteSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i);

const TaskDifficulty = z.enum(['easy', 'medium', 'hard']);
const TaskSourceKind = z.enum(['authored', 'templated', 'mined', 'public']);

/** One run's result for one task: pass, fail, infra_error or budget_stopped. */
export const EvalTaskOutcomeSchema = z
  .object({
    runId: z.string(),
    outcome: z.enum(['pass', 'fail', 'infra_error', 'budget_stopped']),
  })
  .strict();
export type EvalTaskOutcome = z.infer<typeof EvalTaskOutcomeSchema>;

/** What a task row and a task detail share; safe for both splits. */
const identity = {
  taskId: z.string(),
  suiteId: z.string(),
  category: z.string(),
  difficulty: TaskDifficulty,
  sourceKind: TaskSourceKind,
  /** The last runs that attempted the task, newest first. */
  outcomes: z.array(EvalTaskOutcomeSchema),
};

export const EvalTaskTrainRowSchema = z
  .object({ ...identity, split: z.literal('train'), graderKind: z.string() })
  .strict();
export const EvalTaskHeldoutRowSchema = z
  .object({ ...identity, split: z.literal('heldout') })
  .strict();
export const EvalTaskRowSchema = z.discriminatedUnion('split', [
  EvalTaskTrainRowSchema,
  EvalTaskHeldoutRowSchema,
]);
export type EvalTaskRow = z.infer<typeof EvalTaskRowSchema>;

export const EvalSuiteTasksInputSchema = z
  .object({
    suiteId: SuiteSlug,
    split: z.enum(['train', 'heldout']).optional(),
    category: z.string().min(1).optional(),
    /** Substring of the task id, case-insensitive. */
    search: z.string().min(1).optional(),
  })
  .strict();

export const EvalSuiteTasksOutputSchema = z
  .object({
    suiteId: z.string(),
    /** The suite's counts before any filter, as `ethos eval suite list` prints them. */
    counts: z.object({ train: z.number().int(), heldout: z.number().int() }),
    tasks: z.array(EvalTaskRowSchema),
  })
  .strict();
export type EvalSuiteTasks = z.infer<typeof EvalSuiteTasksOutputSchema>;

export const EvalSuiteTaskInputSchema = z.object({ taskId: z.string().min(1) }).strict();

export const EvalTaskTrainDetailSchema = z
  .object({
    ...identity,
    split: z.literal('train'),
    prompt: z.string(),
    turns: z.array(z.string()),
    env: z
      .object({
        /** Image reference without its digest. */
        image: z.string(),
        /** `sha256:` plus the first 12 hex characters. */
        digest: z.string(),
        network: z.enum(['none', 'bridge']),
        memoryMb: z.number(),
        cpu: z.number(),
        timeoutSec: z.number(),
      })
      .strict(),
    budget: z.object({ maxCostUsd: z.number(), maxToolCalls: z.number() }).strict(),
    /** The checker's kind(s) and timeout; never its run string or scripts. */
    grader: z.object({ kind: z.string(), timeoutSec: z.number().nullable() }).strict(),
    /** Relative file names under `fixture/`, capped (names only, never contents). */
    fixtureFiles: z.array(z.string()),
    fixtureTruncated: z.boolean(),
    hasSolution: z.boolean(),
  })
  .strict();
export const EvalTaskHeldoutDetailSchema = z
  .object({ ...identity, split: z.literal('heldout') })
  .strict();
export const EvalSuiteTaskOutputSchema = z.discriminatedUnion('split', [
  EvalTaskTrainDetailSchema,
  EvalTaskHeldoutDetailSchema,
]);
export type EvalSuiteTask = z.infer<typeof EvalSuiteTaskOutputSchema>;
export type EvalTaskTrainDetail = z.infer<typeof EvalTaskTrainDetailSchema>;
