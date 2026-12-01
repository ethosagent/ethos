export { VariantBlobs } from './blobs';
export { type ContextParts, contextHash } from './context-hash';
export {
  type ClimbDeps,
  type ClimbOptions,
  type ClimbSummary,
  type GenerationOutcome,
  type GenerationOutcomeKind,
  type HeldoutResult,
  type LivePersonality,
  runClimb,
} from './generation';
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
  canonicalManifest,
  manifestDiff,
  sha256Hex,
  VariantOpError,
  variantIdOf,
} from './manifest';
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
  submitContender,
  submitRestore,
  type VariantInboxPort,
  type VariantSubmission,
} from './promotion';
export { insertRoot, planRoot, type RootPlan } from './root';
export { EVOLUTION_ARCHIVE_SCHEMA, EVOLUTION_ARCHIVE_VERSION } from './schema';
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
