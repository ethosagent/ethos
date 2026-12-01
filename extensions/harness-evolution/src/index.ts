export { type AdmissionInput, type AdmissionPeer, admissionDelta, admit } from './admission';
export { VariantBlobs } from './blobs';
export { type ContextParts, contextHash, contextHashes } from './context-hash';
export {
  type ClimbDeps,
  type ClimbOptions,
  type ClimbSummary,
  type EvolutionOptions,
  type GenerationOutcome,
  type GenerationOutcomeKind,
  type HeldoutResult,
  type LivePersonality,
  runClimb,
  runEvolution,
} from './generation';
export {
  type HeldoutEval,
  type HeldoutGateConfig,
  type HeldoutVerdict,
  heldoutAllowance,
  MIN_HELDOUT_N,
  UNVERIFIED_NOTE,
  wins,
} from './heldout';
export {
  type EvalRunnerFactory,
  type EvalRunnerLike,
  JsonlSplitSource,
  type JsonlSplitSourceOptions,
  type SourceExpected,
  type SourceTask,
  type SourceTaskResult,
} from './jsonl-split-source';
export {
  applyOp,
  manifestDiff,
  sha256Hex,
  VariantOpError,
  variantIdOf,
} from './manifest';
export {
  admissionRate,
  bestHeldoutSeries,
  computeMetrics,
  costPerGeneration,
  dedupeRate,
  type EvolutionMetrics,
  type GenerationMetricsRow,
  type HeldoutMetricsRow,
  type HeldoutPoint,
  type MetricsInput,
  promotionRollbackRate,
  quotaUsedBySuite,
  winShare,
} from './metrics';
export {
  type BuildMutatorInputArgs,
  buildMutatorInput,
  type Mutator,
  type MutatorFailure,
  type MutatorInput,
  MutatorInputError,
  type RecentOp,
  type TrainReport,
  type TrainTask,
  wrapUntrusted,
} from './mutator-input';
export {
  type CurrentEvalContext,
  checkVariantToday,
  type InboxStatus,
  type InboxVariantView,
  type PromotionDeps,
  reconcilePromotions,
  type SendRefusal,
  type SendResult,
  type Submitter,
  submitContender,
  submitRestore,
  type VariantInboxPort,
  type VariantSubmission,
} from './promotion';
export { insertRoot, planRoot, type RootPlan } from './root';
export { EVOLUTION_ARCHIVE_SCHEMA, EVOLUTION_ARCHIVE_VERSION } from './schema';
export { mulberry32, parentWeights, selectParents, smokeSubset } from './selection';
export {
  type ArchiveOptions,
  type EligibleVariant,
  EVOLUTION_DB_RELATIVE,
  SQLiteEvolutionArchive,
} from './store';
export {
  assertVariantPath,
  CONFIG_ALLOWLIST,
  checkVariantSurface,
  descriptorOf,
  SurfaceError,
  type SurfaceInput,
  type SurfaceRefusal,
  type SurfaceResult,
} from './surface';
export type * from './types';
