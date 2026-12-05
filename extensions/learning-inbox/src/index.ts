/**
 * `@ethosagent/learning-inbox` — one queue for every learned change
 * (plan `trust-before-reach.md` Part 4).
 *
 * What ships here:
 *   1. The candidate store (`store.ts`), its audit log (`audit.ts`) and the
 *      one-time drain of the four queues it replaces (`import-legacy.ts`).
 *   2. Frozen replay cases (`cases.ts`) — the past tasks a candidate is
 *      measured against, written once so replay does not depend on
 *      `sessions.db` retention.
 *   3. The replay isolation layer (`overlay-storage.ts`) — the `Storage` a
 *      replay arm reads through: one shadowed path, and every write refused.
 *      The loop it decorates is assembled by
 *      `packages/wiring/src/learning-replay.ts` (L-T3), which is where the
 *      Expression shadow's bytes are computed.
 *   4. The replay runner and scorer (`replay.ts`, L-T4): case selection, a
 *      dry-run baseline arm and candidate arm per case, per-assertion scores,
 *      and the budget stop. The arm's loop arrives through `createArm`, since
 *      building an `AgentLoop` is wiring's job.
 *   5. The promotion rule (`verdict.ts`, L-T4) — pure: scores in,
 *      `pass` / `regress` / `incomplete` out.
 *   6. Promotion and rollback (`promote.ts`, L-T5) — the one path that changes a
 *      live skill file or an Expression, with its snapshot and refusals.
 *
 *   7. The one auto resolver and the one non-human promotion path
 *      (`auto-promotion.ts`, L-T6): `resolveAutoPromotion` reads the auto
 *      knobs (the three, plus `experience.promotion` for lessons) in one order (L-D3), and `replayAndResolve` promotes only on
 *      a `pass` verdict, an `auto` answer, and a destination visible to the
 *      replayed personality alone (L-D11).
 *   8. The review inbox (`inbox.ts`, L-T8): `LearningInbox` — list, get,
 *      replay, approve, reject, rollback — the one service every human surface
 *      decides through. It owns the override rule (a non-`pass` approval needs
 *      a reason) and the `learning.*` `recordSafetyApproval` rows (X-D11).
 *   9. The self-amendment store (`amendment-store.ts`, `amendment-ops.ts`; plan
 *      personality-memory-boundary G2, D28): a personality's request to change
 *      its own `toolset.yaml`, under `learning/amendments/` — NOT a
 *      `LearningCandidate`, and in a directory no candidate path reads, so
 *      nothing automatic can promote one. Its callers (the filing intake and
 *      the apply service, plan steps 10b–11, not yet wired) belong in
 *      `packages/wiring`, which can take its lock.
 *
 * The seven learning paths submit here (L-T6); the composition that binds this
 * package to a real loop, registry and config is
 * `packages/wiring/src/learning-pipeline.ts`.
 *
 * Dependencies are `@ethosagent/types`, `@ethosagent/eval-harness` (the scorers
 * and `collectDryRunPlan`, used directly by `replay.ts`), and one predicate from
 * `@ethosagent/safety-groundtruth` (`isCheckLine`). Still injected rather than
 * imported: `liveSkillDir` (`@ethosagent/skill-evolver`),
 * `checkSkillFrontmatter` (`@ethosagent/skills`) and the Expression registry
 * (`@ethosagent/personalities`), all through `PromoteDeps`. Wiring composes
 * those packages with this one, so importing them here would be a dependency
 * cycle.
 */

export {
  type AmendmentOpsRefusal,
  applyOps,
  canonicalizeAmendmentOps,
  canonicalizeIdentityOps,
  canonicalizeOps,
  describeIdentityOpsRefusal,
  expectedAfterHash,
  IDENTITY_VALUE_LIMITS,
  type IdentityOpsRefusal,
  MAX_AMENDMENT_OPS,
  opsHash,
} from './amendment-ops';
export {
  type AmendmentFilter,
  type AmendmentTransition,
  type CreateAmendmentInput,
  type CreateAmendmentResult,
  checkPendingLimits,
  createAmendment,
  listAmendments,
  MAX_AMENDMENT_RATIONALE,
  MAX_PENDING_AMENDMENTS,
  newAmendmentId,
  type PendingLimitCheck,
  readAmendment,
  transitionAmendment,
} from './amendment-store';
export {
  appendAudit,
  type LearningAuditAction,
  type LearningAuditEntry,
  readAudit,
} from './audit';
export {
  type AutoPromotionDecision,
  type AutoPromotionKnob,
  type AutoPromotionKnobs,
  type AutoPromotionMode,
  autoPromotionDecision,
  explainAutoPromotion,
  LEARNING_AUTO_PROMOTE_CODE,
  type ReplayAndResolveDeps,
  type ReplayAndResolveResult,
  replayAndResolve,
  resolveAutoPromotion,
} from './auto-promotion';
export {
  type AssertionKind,
  CASE_CONTEXT_MESSAGES,
  CASE_FREEZE_BATCH,
  CASE_FREEZE_EVAL_MAX,
  CASE_PINNING_STATUSES,
  CASE_POOL_CAP,
  type CaptureCasesOptions,
  type CaptureCasesResult,
  type CaseAssertion,
  type CasePoolTrim,
  type CaseSource,
  captureCases,
  caseFromEvalTask,
  caseFromGoal,
  caseFromKanbanTask,
  caseFromSessionTurn,
  caseIdFor,
  type EvalCaseTask,
  enforceCasePoolCap,
  freezeCase,
  type GoalCaseTask,
  isExcludedSessionKey,
  type KanbanCaseTask,
  LEARNING_EXCLUDED_KEY_PREFIXES,
  type LearningCase,
  listCases,
  pinnedCaseIds,
  readCase,
  redactCaseText,
  SESSION_EXTRA_CRITERIA,
  type SessionCaseTurn,
} from './cases';
export {
  hasImportedLegacy,
  importLegacyQueues,
  type LegacyImportDeps,
  type LegacyImportResult,
  readTargetFile,
} from './import-legacy';
export {
  AWAITING_DECISION,
  type CurrentContent,
  type DecisionActor,
  LEARNING_AUDIT_CODES,
  type LearningCandidateDetail,
  type LearningDecision,
  LearningInbox,
  type LearningInboxDeps,
  type LearningInboxRefusal,
  type LearningInboxResult,
  type LearningObservability,
} from './inbox';
export { type OverlayShadow, OverlayStorage } from './overlay-storage';
export {
  amendmentAppliedPath,
  amendmentApplyLockPath,
  amendmentDir,
  amendmentPriorPath,
  amendmentProposalPath,
  amendmentsDir,
  auditPath,
  candidateDir,
  candidatePath,
  candidatesDir,
  casePath,
  casesDir,
  LEARNING_DIR,
  learningDir,
  legacyImportMarkerPath,
  playbookPath,
  playbooksDir,
  replayRunIdFromFilename,
  replayRunPath,
} from './paths';
export {
  type ApplyDeltaResult,
  applyLessonDelta,
  emptyPlaybook,
  invertLessonDelta,
  isValidLessonEntry,
  LESSON_MAX_CHARS,
  type LessonDelta,
  type LessonScope,
  lessonIdFor,
  type Playbook,
  PlaybookCorruptError,
  type PlaybookEntry,
  parseLessonDelta,
  parsePlaybook,
  serializePlaybook,
} from './playbook';
export {
  checkRollback,
  type ExpressionRevisions,
  type PromoteDeps,
  type PromoteOptions,
  type PromoteRefusal,
  type PromoteResult,
  type PromotionRecord,
  priorSnapshotPath,
  promote,
  promotionRecordPath,
  type RollbackCheck,
  type RollbackRefusal,
  type RollbackResult,
  readPromotionRecord,
  rollback,
  type SkillScope,
  type VariantRecord,
  type VariantRecordFile,
} from './promote';
export { lessonPromotionBytes } from './promote-lesson';
export {
  type AssertionResult,
  type CreateReplayArm,
  type CreateReplayArmInput,
  MAX_CRITERIA_PER_CASE,
  newReplayRunId,
  REPLAY_DRY_RUN_MAX_TOOL_CALLS,
  REPLAY_LIMITATIONS,
  type RegressionTopUp,
  type ReplayArm,
  type ReplayArmResult,
  type ReplayArmRuntime,
  type ReplayBaseRunOptions,
  type ReplayCandidateDeps,
  type ReplayCaseResult,
  type ReplayReport,
  type ReplayStopReason,
  type ReplayTurnOptions,
  type RunReplayInput,
  regressionShortfall,
  replayCandidate,
  runReplay,
  type SelectedCase,
  type SkippedCase,
  selectReplayCases,
} from './replay';
export {
  assertNever,
  type CandidateChange,
  type CandidateEvidence,
  type CandidateFilter,
  type CandidateKind,
  type CandidateOp,
  type CandidateOrigin,
  type CandidateStatus,
  type CandidateVerdict,
  type LearningCandidate,
  listCandidates,
  listReplayRunIds,
  newCandidateId,
  readCandidate,
  readReplayRun,
  type SubmitCandidateInput,
  sha256Hex,
  submitCandidate,
  updateCandidate,
  writeReplayRun,
} from './store';
export {
  compareVariantRel,
  parseVariantContent,
  serializeVariantContent,
  type VariantCandidateContent,
  type VariantFileChange,
  type VariantHeldout,
  variantBaseHash,
} from './variant-content';
export {
  type ArmOutcome,
  type CaseRole,
  computeVerdict,
  MAX_REPLAY_CASES,
  MAX_TARGET_CASES,
  MIN_REPLAY_CASES,
  type VerdictCase,
  type VerdictInput,
  type VerdictResult,
  type VerdictRules,
} from './verdict';
