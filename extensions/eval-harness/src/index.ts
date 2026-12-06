export { type PublicDatasetDescriptor, SWEBENCH_VERIFIED } from './adapters/public-dataset';
export {
  buildSwebenchPrediction,
  checkerResultsFromRunReport,
  collectSwebenchPatch,
  type ExtractSwebenchWorkspaceOpts,
  extractSwebenchWorkspaceFromImage,
  formatPredictionsJsonl,
  type GradeSwebenchOpts,
  gradeSwebenchWithExec,
  materializeSwebenchVerified,
  parseSwebenchRunReport,
  SWEBENCH_ADAPTER_ID,
  SWEBENCH_CONTAINER_WORKDIR,
  SWEBENCH_HARNESS_COMMIT,
  SWEBENCH_HARNESS_RELEASE,
  SWEBENCH_NO_RESULTS_DETAIL,
  SWEBENCH_RUN_EVALUATION_LOG_DIR,
  SWEBENCH_TASK_BUDGET,
  SWEBENCH_VERIFIED_DATASET,
  type SwebenchGradeExec,
  type SwebenchPrediction,
  type SwebenchRunReport,
  type SwebenchWorkspaceDocker,
  swebenchPerInstanceLogDir,
  swebenchVerifiedAdapter,
} from './adapters/swebench';
export {
  countUnknownDifficulty,
  type Difficulty,
  difficultyOf,
  type EthosDatasetRow,
  ethosRowsFrom,
  harnessColumnsSchema,
  instanceImageName,
  promptFor,
  SWEBENCH_DEFAULT_IMAGE_NAMESPACE,
  SWEBENCH_INSTANCE_IMAGE_TAG,
  type UpstreamRow,
  upstreamRowsSchema,
  verifySha256,
} from './adapters/swebench-import';
export type {
  AttemptArtefact,
  PublicGradeExecResult,
  PublicGradeSandbox,
  PublicSuiteAdapter,
} from './adapters/types';
export {
  type AlertDecision,
  type AnalysisAlertRow,
  type AnalysisAttemptRow,
  type AnalysisReader,
  type AnalysisRunRow,
  type AnalysisStore,
  type AnalysisTaskStatus,
  type AnalysisTaskStatusRow,
  type AnalyzeDeps,
  analyzeRun,
  type CategoryMove,
  compareRuns,
  type PairedComparison,
  previewRegression,
  type RegressionPreview,
  type RunAnalysis,
  type RunComparison,
  type SplitScores,
  type SuiteAnalysis,
  suiteFingerprintChanges,
  type TaskStatusChange,
} from './analyze';
export {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  resolveRubricJudge,
  runChecker,
} from './checkers';
export { CHECKER_CPU_CAP, CHECKER_MEMORY_MB_CAP, ceilingOf } from './checkers/sandbox-run';
export {
  type ApproverCase,
  type ApproverLabel,
  type CalibrationDigest,
  type CalibrationSite,
  type CaseResult,
  type DecisionCalibrationInput,
  type DecisionCalibrationReport,
  type GatedVerdictStat,
  type InjectionCase,
  measureThreshold,
  type RouterCase,
  type RouterLabel,
  runDecisionCalibration,
  type ThresholdResult,
} from './decision-calibration';
export { APPROVER_SEED_CASES, INJECTION_SEED_CASES, ROUTER_SEED_CASES } from './decision-seeds';
export * from './desktop/index';
export {
  collectDryRunPlan,
  type ToolCallExpectation,
  toolCalledScorer,
} from './dry-run-plan';
export {
  canonicalJson,
  type EvalFingerprint,
  fingerprintKey,
  type RunFingerprint,
  SEED_POLICY,
  suiteFingerprintKey,
  taskSetHash,
} from './fingerprint';
export {
  type LearningCaseTask,
  learningCaseTask,
  learningTasks,
  type TrainingAttemptRow,
  trainingRows,
} from './learning-export';
export {
  aggregateByCategory,
  type CategoryStat,
  categoryOf,
  type EscalationRecord,
  type EscalationSummary,
  type RepairEvent,
  type RepairSummary,
  summarizeEscalations,
  summarizeRepairs,
} from './local-report';
export {
  ALERT_MESSAGE_MAX_CHARS,
  type AlertMessageInput,
  alertChangedFields,
  capChannelText,
  type PublishableAttempt,
  type PublishableReport,
  type PublishableReportOk,
  type PublishableReportRefused,
  type PublishableReportResult,
  type PublishableRun,
  type PublishableRunStatus,
  publishableReport,
  renderAlertMessage,
  renderCleanSummary,
  renderRunMarkdown,
  renderRunNotice,
  runIsValid,
} from './report';
export type { RunSpec, RunSummary } from './run-spec';
export { EvalRunner, parseExpectedJsonl } from './runner';
export {
  nightlySeed,
  type SampleCandidate,
  type SampleInput,
  type SampleResult,
  type SampleTaskStatus,
  sampleSize,
  sampleTasks,
} from './sampler';
export {
  type ScoredAttempt,
  type SuiteScore,
  type SuiteStatus,
  scoreSuite,
  suiteHealth,
  suiteStatus,
} from './score';
export {
  containsScorer,
  exactMatchScorer,
  llmJudgeScorer,
  regexScorer,
  type Scorer,
} from './scorers';
export { percentile } from './stats';
export {
  type LoadError,
  type LoadedBank,
  type LoadedTask,
  legacyJsonlSuite,
  loadSuite,
  type SuiteSource,
} from './suite/loader';
export {
  type EvalTask,
  EvalTaskSchema,
  parseEvalTaskDocument,
  parseSuiteManifestDocument,
  type SuiteManifest,
  SuiteManifestSchema,
} from './suite/schema';
export {
  checkSplitLock,
  type EvalSplit,
  mergeSplitLock,
  splitOf,
} from './suite/split';
export {
  type CheckerRunner,
  type CheckerRunResult,
  DEFAULT_GATE_CONCURRENCY,
  EVAL_CANARY_LINE,
  type GateInfraSummary,
  type GateVerdict,
  gateInfraSummary,
  type TaskGateResult,
  validateSuite,
} from './suite/validate';
export {
  createRunnerBackedCheckerRunner,
  PLACEHOLDER_DIGEST,
  type RunnerBackedCheckerRunnerDeps,
  workspaceGradedChecker,
} from './suite/validity-runner';
export {
  type AttemptOutcome,
  type AttemptRow,
  attemptSeedUint32,
  type EvalHome,
  type EvalLoopHandle,
  type EvalResultSink,
  type NewRunRow,
  type PersonalitySnapshot,
  type ResolvedAttempt,
  type ResolvedRunSpec,
  type RunFinish,
  type RunStatus,
  SuiteRunner,
  type SuiteRunnerDeps,
  type SuiteRunResult,
} from './suite-runner';
export type { BatchGrader, PendingGrade } from './suite-runner-batch';
export { parseSummaryScores, type SummaryScore, suiteHeadline } from './summary-view';
export type {
  EvalExpected,
  EvalLoopRunOptions,
  EvalRunOptions,
  EvalStats,
  EvalTaskResult,
} from './types';
