import { z } from 'zod';

// ---------------------------------------------------------------------------
// Verifier-first goals (Task F4): the `goals.verifier.*` block of config.yaml on the wire, the
// read-only verifier status, and the evidence prune action.
//
// `GoalVerifierConfigSchema` is what `config.get` returns (absent keys read as the documented
// defaults); `GoalVerifierConfigPatchSchema` is the per-field merge `config.update` takes (null
// clears one key so its default applies again). Both mirror `GoalVerifierConfig`
// (packages/config/src/builders/goal-verifier.ts), the loader that fails closed on a bad value;
// the bounds below are copied from it. What enforces that the wire never admits a value the loader refuses:
// apps/web-api/src/__tests__/services/config-goal-verifier.test.ts "wire schema and loader agree at: ..."
// (every boundary, through the real writer and the loader) and ConfigService.update, which runs the loader's own
// `buildGoalVerifierConfig` over the merged keys before it writes (services/config/goal-verifier.ts).
// ---------------------------------------------------------------------------

const SAFE_ID = /^[a-z0-9][a-z0-9_-]*$/i;
const ORIGIN = /^[A-Za-z0-9][\w.:-]*$/;
const ALIAS = /^[A-Za-z0-9][\w.-]*$/;
const PLATFORM = /^[a-z][a-z0-9_-]*$/;
const SQL_DRIVER = /^[a-z][a-z0-9_]*$/;
const FAMILY = /^[a-z0-9][a-z0-9_-]*$/;
/** `dockerImageRefError` (packages/config): digest-pinned, no leading `-`, no whitespace. */
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
/** Longest delay `setTimeout` honours is 2^31-1 ms (the loader's `MAX_TIMEOUT_SEC`). */
const MAX_TIMEOUT_SEC = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Every `goals.verifier.*` key, with `<driver>` / `<alias>` / `<platform>` tails folded into their group. The
 * Settings test (apps/web .../verifier-settings.test.ts) gives each one a control; the loader is pinned to this
 * list by apps/web-api/src/__tests__/services/config-goal-verifier.test.ts "lists every loader key".
 */
export const GOAL_VERIFIER_KEYS = [
  'mode',
  'personalities',
  'smallGoalUsd',
  'skipOrigins',
  'autoApprove',
  'image',
  'images',
  'memoryMb',
  'diskMb',
  'maxVerifySec',
  'judge.models',
  'judge.sameFamily',
  'families',
  'channelApprovers',
  'evidenceRetentionDays',
  'limits.listingBytes',
  'limits.fileBytes',
  'limits.utilityTimeoutSec',
  'limits.preludeTimeoutSec',
  'limits.cpTimeoutSec',
] as const;

export const GoalVerifierModeSchema = z.enum(['off', 'optional', 'required']);

/** Why `goals.checks.draft` did not park the goal (the runner's `DraftChecksResult` refusals); the web button keys its sentences by it. */
export const DraftChecksReasonSchema = z.enum([
  'not_found',
  'wrong_status',
  'locked',
  'verifier_off',
  'no_attempts_left',
  'unavailable',
  'no_checks_proposed',
]);
export type DraftChecksReasonWire = z.infer<typeof DraftChecksReasonSchema>;

const optLimits = z
  .object({
    listingBytes: z.number().int().nullable().optional(),
    fileBytes: z.number().int().nullable().optional(),
    utilityTimeoutSec: z.number().int().nullable().optional(),
    preludeTimeoutSec: z.number().int().nullable().optional(),
    cpTimeoutSec: z.number().int().nullable().optional(),
  })
  .strict();

export const GoalVerifierConfigSchema = z
  .object({
    mode: GoalVerifierModeSchema,
    /** Empty = every personality (no terminal filter; `needsApproval`, extensions/goal-verifier). */
    personalities: z.array(z.string()),
    smallGoalUsd: z.number(),
    skipOrigins: z.array(z.string()),
    autoApprove: z.enum(['never', 't0']),
    /** The check sandbox image; '' when none is configured. */
    image: z.string(),
    images: z.record(z.string(), z.string()),
    memoryMb: z.number().int(),
    diskMb: z.number().int(),
    maxVerifySec: z.number().int(),
    judge: z
      .object({ models: z.array(z.string()), sameFamily: z.enum(['review', 'allow']) })
      .strict(),
    families: z.record(z.string(), z.string()),
    channelApprovers: z.record(z.string(), z.array(z.string())),
    evidenceRetentionDays: z.number().int(),
    /** null = the sandbox's built-in value. */
    limits: optLimits,
  })
  .strict();
export type GoalVerifierConfigView = z.infer<typeof GoalVerifierConfigSchema>;

/** What an absent `goals.verifier.*` key means (`GOAL_VERIFIER_DEFAULTS`, packages/config). */
export const GOAL_VERIFIER_CONFIG_DEFAULTS = {
  mode: 'off',
  smallGoalUsd: 0.5,
  skipOrigins: ['cron', 'watcher'],
  autoApprove: 'never',
  memoryMb: 2048,
  diskMb: 8192,
  maxVerifySec: 1800,
  evidenceRetentionDays: 180,
  judge: { sameFamily: 'review' },
} as const;

const int = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.number().int().min(min).max(max).nullable().optional();
const imageRef = z
  .string()
  .regex(IMAGE_REF, 'a digest-pinned image: <image>@sha256:<64 hex digits>');
/**
 * A dollar amount the loader's `^\d+(\.\d+)?$` reads back. The loader has no upper bound or precision limit, so
 * neither has the wire; the one thing it refuses is a number whose `String(n)` is exponent notation (JS switches at
 * 1e-7 and 1e21), because that is what the writer would serialize.
 */
const usd = z
  .number()
  .min(0)
  .refine((n) => /^\d+(\.\d+)?$/.test(String(n)), 'a plain decimal number (no exponent form)');
/**
 * One approver id: the loader splits the value on `,` and trims, so a comma, or whitespace at either end, would
 * change the list. Inner spaces are a legal id (`U 1`); a control character (newline, tab, NUL, DEL) is refused here,
 * as `assertWritableConfigLines` (packages/config/src/scalar.ts) would at write time. Pinned by
 * __tests__/goal-verifier-config.test.ts "a channel approver id".
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const approverId = z
  .string()
  .refine(
    (s) => s.length > 0 && s === s.trim() && !s.includes(',') && !CONTROL_CHAR.test(s),
    'an id without commas, edge whitespace or control characters',
  );
const idList = (re: RegExp) => z.array(z.string().regex(re)).nullable().optional();

/** Per-field merge; null clears one key so its default applies again. A record entry set to null is removed. */
export const GoalVerifierConfigPatchSchema = z
  .object({
    mode: GoalVerifierModeSchema.nullable().optional(),
    personalities: idList(SAFE_ID),
    smallGoalUsd: usd.nullable().optional(),
    skipOrigins: idList(ORIGIN),
    autoApprove: z.enum(['never', 't0']).nullable().optional(),
    image: imageRef.nullable().optional(),
    images: z.record(z.string().regex(SQL_DRIVER), imageRef.nullable()).optional(),
    memoryMb: int(128),
    diskMb: int(0),
    maxVerifySec: int(10, 86_400),
    judge: z
      .object({
        models: idList(ALIAS),
        sameFamily: z.enum(['review', 'allow']).nullable().optional(),
      })
      .strict()
      .optional(),
    families: z.record(z.string().regex(ALIAS), z.string().regex(FAMILY).nullable()).optional(),
    channelApprovers: z
      .record(z.string().regex(PLATFORM), z.array(approverId).nullable())
      .optional(),
    evidenceRetentionDays: int(1),
    limits: z
      .object({
        listingBytes: int(1),
        fileBytes: int(1),
        utilityTimeoutSec: int(1, MAX_TIMEOUT_SEC),
        preludeTimeoutSec: int(1, MAX_TIMEOUT_SEC),
        cpTimeoutSec: int(1, MAX_TIMEOUT_SEC),
      })
      .strict()
      .optional(),
  })
  .strict();
export type GoalVerifierConfigPatch = z.infer<typeof GoalVerifierConfigPatchSchema>;

/**
 * `goals.verifierStatus`: what is in force right now, read-only. `composed: false` = the verifier is off and
 * nothing is waiting (no sandbox, panel or disk probe exists to read).
 */
export const GoalVerifierStatusSchema = z
  .object({
    composed: z.boolean(),
    /** The mode in force (`off` with `finishOnly` = the kill switch for goals already locked). */
    mode: GoalVerifierModeSchema.nullable(),
    finishOnly: z.boolean(),
    /** Docker reachable now; null = not probed (nothing composed). */
    docker: z.boolean().nullable(),
    /** Set when the daemon cannot enforce a disk cap. */
    diskCapNote: z.string().nullable(),
    judge: z
      .object({
        sameFamily: z.enum(['review', 'allow']).nullable(),
        slots: z.array(
          z.object({ alias: z.string(), family: z.string(), role: z.enum(['cross', 'same']) }),
        ),
        warnings: z.array(z.object({ code: z.string(), message: z.string() })),
      })
      .strict(),
  })
  .strict();
export type GoalVerifierStatus = z.infer<typeof GoalVerifierStatusSchema>;

/** `goals.evidence.prune`: the web counterpart of `ethos goals evidence prune`; terminal goals only. */
export const GoalEvidencePruneInputSchema = z
  .object({
    olderThanDays: z.number().int().min(1).max(36_500),
    dryRun: z.boolean(),
  })
  .strict();
export const GoalEvidencePruneOutputSchema = z.object({
  dryRun: z.boolean(),
  /** Terminal goals considered. */
  goals: z.number().int(),
  olderThanDays: z.number().int(),
  purged: z.number().int(),
  keptShared: z.number().int(),
  blobsRemoved: z.number().int(),
  bytesFreed: z.number().int(),
});

export type GoalEvidencePruneOutput = z.infer<typeof GoalEvidencePruneOutputSchema>;
