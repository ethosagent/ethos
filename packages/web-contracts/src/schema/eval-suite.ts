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
