import { z } from 'zod';

// ---------------------------------------------------------------------------
// Harness evolution — wire shapes for the `evolution` namespace (plan 05 Task F2, D20).
//
// Cookie + CSRF only: `evolution` is deliberately absent from SCOPE_MAP (apps/web-api
// middleware), so bearer keys get 403 (apps/web-api/src/__tests__/routes/evolution-rpc.test.ts).
//
// Errors use the oRPC envelope: NOT_FOUND 404 (unknown personality or variant), CONFLICT 409
// (built-in personality, evolution off, a send/restore refusal). A 409 carries
// `data: { code, reasons }` with `code` one of EVOLUTION_REFUSAL_CODES.
// ---------------------------------------------------------------------------

export const EVOLUTION_REFUSAL_CODES = [
  'not_found',
  'evolution_disabled',
  'not_opted_in',
  'built_in',
  'no_heldout_win',
  'already_sent',
  'already_live',
  'not_eligible',
  'live_drifted',
  'nothing_to_send',
  'surface',
  'stale',
  'no_suite',
  'ambiguous_variant',
  'unavailable',
  'locked',
  'live_edited',
  'no_parent',
  'config_invalid',
] as const;
export const EvolutionRefusalCodeSchema = z.enum(EVOLUTION_REFUSAL_CODES);
export type EvolutionRefusalCode = z.infer<typeof EvolutionRefusalCodeSchema>;

/**
 * The HTTP status of each refusal code, the one table the web API maps with (rpc/evolution.ts).
 * `Record<EvolutionRefusalCode, ...>` makes a code without a status a typecheck error.
 */
export const evolutionRefusalStatus: Record<EvolutionRefusalCode, 404 | 409> = {
  not_found: 404,
  no_parent: 404,
  evolution_disabled: 409,
  not_opted_in: 409,
  built_in: 409,
  no_heldout_win: 409,
  already_sent: 409,
  already_live: 409,
  not_eligible: 409,
  live_drifted: 409,
  nothing_to_send: 409,
  surface: 409,
  stale: 409,
  no_suite: 409,
  ambiguous_variant: 409,
  unavailable: 409,
  locked: 409,
  live_edited: 409,
  config_invalid: 409,
};

export const EvolutionVariantStatusSchema = z.enum([
  'root',
  'admitted',
  'rejected',
  'invalid',
  'deferred',
]);
export const EvolutionPromotionStateSchema = z.enum([
  'none',
  'pending',
  'promoted',
  'rejected',
  'rolled_back',
  'stale',
]);

const PersonalityIdInput = z.object({ personalityId: z.string().min(1) }).strict();

export const EvolutionRunSummarySchema = z
  .object({
    id: z.string(),
    epochRootId: z.string(),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    stopReason: z.enum(['generations', 'budget', 'patience', 'aborted', 'error']).nullable(),
    costUsd: z.number(),
  })
  .strict();

export const EvolutionStatusInputSchema = PersonalityIdInput;
export const EvolutionStatusOutputSchema = z
  .object({
    enabled: z.boolean(),
    liveVariantId: z.string().nullable(),
    runs: z.array(EvolutionRunSummarySchema),
    quota: z.object({ used: z.number().int(), max: z.number().int() }).strict(),
  })
  .strict();

export const EvolutionOpSchema = z.object({ kind: z.string(), rationale: z.string() }).strict();

export const EvolutionTreeNodeSchema = z
  .object({
    id: z.string(),
    parentId: z.string().nullable(),
    epoch: z.number().int(),
    depth: z.number().int(),
    status: EvolutionVariantStatusSchema,
    reason: z.string().nullable(),
    alphaTrain: z.number().nullable(),
    alphaHeldout: z.number().nullable(),
    children: z.array(z.string()),
    op: EvolutionOpSchema.nullable(),
    promotionState: EvolutionPromotionStateSchema,
    live: z.boolean(),
  })
  .strict();
export type EvolutionTreeNode = z.infer<typeof EvolutionTreeNodeSchema>;

export const EvolutionTreeInputSchema = z
  .object({ personalityId: z.string().min(1), epoch: z.number().int().min(0).optional() })
  .strict();
export const EvolutionTreeOutputSchema = z
  .object({ nodes: z.array(EvolutionTreeNodeSchema) })
  .strict();

export const EvolutionVariantRowSchema = z
  .object({
    id: z.string(),
    personalityId: z.string(),
    parentId: z.string().nullable(),
    epoch: z.number().int(),
    origin: z.enum(['live', 'mutation', 'restore']),
    status: EvolutionVariantStatusSchema,
    statusReason: z.string().nullable(),
    promotionState: EvolutionPromotionStateSchema,
    candidateId: z.string().nullable(),
    createdAt: z.string(),
    op: EvolutionOpSchema.nullable(),
    files: z.array(z.string()),
  })
  .strict();

export const EvolutionEvalSummarySchema = z
  .object({
    stage: z.enum(['smoke', 'full', 'reanchor', 'heldout']),
    suiteVersion: z.string(),
    n: z.number().int(),
    meanScore: z.number(),
    passes: z.number().int(),
    verifiedShare: z.number(),
    costUsd: z.number(),
    createdAt: z.string(),
  })
  .strict();

export const EvolutionVariantInputSchema = z.object({ variantId: z.string().min(1) }).strict();
export const EvolutionVariantOutputSchema = z
  .object({
    row: EvolutionVariantRowSchema,
    lineage: z.array(z.string()),
    latestTrain: EvolutionEvalSummarySchema.nullable(),
    latestHeldout: EvolutionEvalSummarySchema.nullable(),
    costUsd: z.number(),
    admittedFor: z.string().nullable(),
    descriptor: z
      .object({
        toolBucket: z.number().int().nullable(),
        promptBucket: z.number().int().nullable(),
        staticPromptBytes: z.number().int().nullable(),
      })
      .strict(),
  })
  .strict();

export const EvolutionDiffInputSchema = z
  .object({ a: z.string().min(1), b: z.string().min(1).optional() })
  .strict();
export const EvolutionDiffOutputSchema = z
  .object({
    a: z.string(),
    b: z.string(),
    files: z.array(
      z
        .object({ rel: z.string(), before: z.string().nullable(), after: z.string().nullable() })
        .strict(),
    ),
  })
  .strict();

export const EvolutionSendInputSchema = EvolutionVariantInputSchema;
export const EvolutionSendOutputSchema = z.object({ candidateId: z.string() }).strict();

export const EvolutionRestoreInputSchema = z
  .object({
    variantId: z.string().min(1),
    reason: z.string().trim().min(1).max(500),
    /** The tab's id: the inbox audit's `decidedBy`, as `learning.approve` takes it. */
    clientId: z.string().min(1),
  })
  .strict();
export const EvolutionRestoreOutputSchema = z
  .object({ candidateId: z.string(), approved: z.boolean() })
  .strict();

export const EvolutionPointSchema = z
  .object({ at: z.string(), value: z.number(), label: z.string().optional() })
  .strict();

export const EvolutionMetricsInputSchema = PersonalityIdInput;
export const EvolutionMetricsOutputSchema = z
  .object({
    bestHeldout: z.array(
      z.object({ at: z.string(), value: z.number(), live: z.number().nullable() }).strict(),
    ),
    costPerGeneration: z.array(EvolutionPointSchema),
    costMedian: z.number().nullable(),
    rollbackRate: z.number().nullable(),
    promoted: z.number().int(),
    rolledBack: z.number().int(),
    admissionRate: z.number().nullable(),
    dedupeRate: z.number().nullable(),
    quota: z.array(
      z
        .object({ suiteVersion: z.string(), used: z.number().int(), max: z.number().int() })
        .strict(),
    ),
    winShare: z
      .object({ better: z.number().int(), novelty: z.number().int(), wins: z.number().int() })
      .strict(),
  })
  .strict();

// ---------------------------------------------------------------------------
// `evolution.*` in config.yaml, as `config.get` returns it and `config.update` accepts it
// (plan 05 Task F4). Bounds mirror `buildEvolutionConfig` (packages/config/src/builders/
// evolution.ts), which is what refuses a bad value on load.
// ---------------------------------------------------------------------------

export const EvolutionConfigSchema = z
  .object({
    enabled: z.boolean(),
    personalities: z.array(z.string()),
    evalMode: z.enum(['dry', 'sandbox']),
    mutatorModel: z.string(),
    maxGenerations: z.number().int(),
    childrenPerGeneration: z.number().int(),
    smokeTasks: z.number().int(),
    maxTrainTasks: z.number().int(),
    maxCostUsdPerGeneration: z.number(),
    maxCostUsdPerRun: z.number(),
    patience: z.number().int(),
    heldout: z
      .object({
        perRun: z.number().int(),
        maxQueriesPerVersion: z.number().int(),
        minDelta: z.number(),
        minVerifiedShare: z.number(),
        maxCostRatio: z.number(),
      })
      .strict(),
  })
  .strict();
export type EvolutionConfigView = z.infer<typeof EvolutionConfigSchema>;

const posInt = z.number().int().min(1).nullable().optional();
const posNum = z.number().positive().nullable().optional();
const fraction = z.number().min(0).max(1).nullable().optional();

/** Per-field merge; null clears one key so its default applies again. */
export const EvolutionConfigPatchSchema = z
  .object({
    enabled: z.boolean().nullable().optional(),
    /** The whole list, read-modify-written by the personality editor switch; null or [] clears the key. */
    personalities: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i))
      .nullable()
      .optional(),
    evalMode: z.enum(['dry', 'sandbox']).nullable().optional(),
    mutatorModel: z.string().nullable().optional(),
    maxGenerations: posInt,
    childrenPerGeneration: posInt,
    smokeTasks: posInt,
    maxTrainTasks: posInt,
    maxCostUsdPerGeneration: posNum,
    maxCostUsdPerRun: posNum,
    patience: posInt,
    heldout: z
      .object({
        perRun: posInt,
        maxQueriesPerVersion: posInt,
        minDelta: fraction,
        minVerifiedShare: fraction,
        maxCostRatio: posNum,
      })
      .optional(),
  })
  .strict();
export type EvolutionConfigPatch = z.infer<typeof EvolutionConfigPatchSchema>;

/**
 * What an absent `evolution.*` key means, for the Settings form (a browser bundle cannot import
 * `@ethosagent/config`). Drift against `EVOLUTION_DEFAULTS` (packages/config) is pinned by
 * apps/web-api/src/__tests__/services/config-evolution.test.ts "defaults match the loader's".
 */
export const EVOLUTION_CONFIG_DEFAULTS = {
  enabled: false,
  evalMode: 'dry',
  mutatorModel: '',
  maxGenerations: 5,
  childrenPerGeneration: 2,
  smokeTasks: 5,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 3,
  heldout: {
    perRun: 2,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    minVerifiedShare: 0.7,
    maxCostRatio: 1.25,
  },
} as const;
