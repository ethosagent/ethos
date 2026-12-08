import { z } from 'zod';

// ---------------------------------------------------------------------------
// Goals — convergence-loop execution
// ---------------------------------------------------------------------------

export const GoalStatusSchema = z.enum([
  'planning',
  'running',
  'judging',
  'retrying',
  'needs_clarification',
  'completed',
  'exhausted',
  'failed',
  'cancelled',
  'interrupted',
  'awaiting_approval',
  'needs_review',
]);
export type GoalStatusWire = z.infer<typeof GoalStatusSchema>;

// ---------------------------------------------------------------------------
// Verifier-first goals — wire mirrors of `@ethosagent/types` goal-verifier.ts.
// Wire-shape validation only; deep semantic checks (id uniqueness, limits,
// SELECT-only SQL, ...) live in goal-verifier's `validateCheckSpec`.
// ---------------------------------------------------------------------------

export const VerificationLevelSchema = z.enum([
  'verified',
  'verified_host',
  'human',
  'unverified',
  'legacy',
]);

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `${secrets:NAME}` — the only form a DSN or env value may take on the wire. */
const SecretRefSchema = z
  .templateLiteral(['${secrets:', z.string(), '}'])
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the literal syntax
  .refine((v) => /^\$\{secrets:[^}\s]+\}$/.test(v), 'must be a ${secrets:NAME} reference')
  // The template literal types the value as `${secrets:${string}}` (so the wire spec stays assignable
  // to the domain type without `as`); `.meta` restores the tight JSON Schema `pattern` it would drop.
  .meta({ pattern: '^\\$\\{secrets:[^}\\s]+\\}$' });

export const MatcherSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('equals'), value: z.string(), trim: z.boolean().optional() }),
  z.object({ op: z.literal('contains'), value: z.string() }),
  z.object({ op: z.literal('not_contains'), value: z.string() }),
  z.object({
    op: z.literal('regex'),
    pattern: z.string(),
    flags: z.enum(['i', 'm', 'im']).optional(),
  }),
  z.object({
    op: z.literal('json_equals'),
    path: z.string(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  }),
  z.object({
    op: z.literal('number'),
    cmp: z.enum(['==', '!=', '<', '<=', '>', '>=']),
    value: z.number(),
    path: z.string().optional(),
  }),
]);

const checkBase = {
  id: z.string(),
  description: z.string(),
  timeoutSec: z.number().optional(),
  baseline: z.enum(['fail_to_pass', 'pass_to_pass', 'any']).optional(),
};

export const ExecutableCheckSchema = z.discriminatedUnion('kind', [
  z.object({
    ...checkBase,
    kind: z.literal('test'),
    run: z.string(),
    lockFiles: z.array(z.string()),
    report: z.enum(['junit', 'exit_code']),
    network: z.enum(['none', 'egress']).optional(),
    minPassed: z.number().optional(),
    requiredTests: z.array(z.string()).optional(),
  }),
  z.object({
    ...checkBase,
    kind: z.literal('command'),
    run: z.string(),
    expectExit: z.number().optional(),
    stdout: MatcherSchema.optional(),
    stderr: MatcherSchema.optional(),
    network: z.enum(['none', 'egress']).optional(),
    env: z.record(z.string(), SecretRefSchema).optional(),
    workspace: z.enum(['snapshot', 'readonly']).optional(),
    lockFiles: z.array(z.string()).optional(),
  }),
  z.object({
    ...checkBase,
    kind: z.literal('http'),
    method: z.enum(['GET', 'HEAD', 'POST']),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    expectStatus: z.union([z.number(), z.array(z.number())]),
    body_match: MatcherSchema.optional(),
    allowPrivateNetwork: z.boolean().optional(),
  }),
  z.object({
    ...checkBase,
    kind: z.literal('sql'),
    driver: z.enum(['postgres', 'sqlite', 'clickhouse', 'mysql']),
    dsn: SecretRefSchema,
    query: z.string(),
    expect: MatcherSchema,
  }),
  z.object({
    ...checkBase,
    kind: z.literal('file'),
    path: z.string(),
    exists: z.boolean(),
    content: MatcherSchema.optional(),
    maxBytes: z.number().optional(),
  }),
]);

export const RubricItemSchema = z.object({
  id: z.string(),
  description: z.string(),
  weight: z.number(),
  evidence: z.array(
    z.union([
      z.enum(['diff', 'check_results', 'worker_summary']),
      z.templateLiteral(['files:', z.string()]).meta({ pattern: '^files:' }),
    ]),
  ),
});

export const VerifierSpecSchema = z.object({
  version: z.literal(1),
  checks: z.array(ExecutableCheckSchema),
  rubric: z.array(RubricItemSchema),
  threshold: z.number(),
});
export type VerifierSpecWire = z.infer<typeof VerifierSpecSchema>;

// What a creator may write at goal creation: `ethos goals create --checks` and `goal_create` accept a spec without
// `version` and `threshold`, so the web form does too. The server fills both (`validateCheckSpec` in
// `checkCreatorSpec`); there is no second client-side normaliser. Pinned by __tests__/goals-verifier-schema.test.ts.
export const CreatorSpecSchema = VerifierSpecSchema.extend({
  version: z.literal(1).optional(),
  threshold: z.number().optional(),
});
export type CreatorSpecWire = z.infer<typeof CreatorSpecSchema>;

export const ApprovalTierSchema = z.enum(['T0', 'T1', 'T2']);
export const GoalReviewViaSchema = z.enum(['web', 'cli', 'channel', 'creator', 'auto_t0']);

export const LockPayloadSchema = z.object({
  v: z.literal(1),
  goalId: z.string(),
  goalTextSha256: z.string(),
  spec: VerifierSpecSchema,
  lockedFiles: z.array(z.object({ path: z.string(), sha256: z.string(), bytes: z.number() })),
  baseline: z.object({ gitHead: z.string().nullable(), manifestSha256: z.string() }),
  sandbox: z.object({ image: z.string(), imagesByDriver: z.record(z.string(), z.string()) }),
  judge: z.object({ panel: z.array(z.object({ alias: z.string(), family: z.string() })) }),
  tier: ApprovalTierSchema,
});

export const GoalCheckDraftSchema = z.object({
  goalId: z.string(),
  rev: z.number().int().min(1),
  spec: VerifierSpecSchema,
  draftSha256: z.string().regex(SHA256_HEX),
  draftedBy: z.enum(['agent', 'creator', 'operator']),
  notes: z.string().nullable(),
  createdAt: z.number(),
});
export type GoalCheckDraftWire = z.infer<typeof GoalCheckDraftSchema>;

export const GoalCheckLockSchema = z.object({
  goalId: z.string(),
  payload: LockPayloadSchema,
  payloadSha256: z.string(),
  approvedBy: z.string(),
  approvedVia: GoalReviewViaSchema,
  tier: ApprovalTierSchema,
  approvedAt: z.number(),
});
export type GoalCheckLockWire = z.infer<typeof GoalCheckLockSchema>;

export const EvidenceRowSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  attemptN: z.number().int().nullable(),
  criterionId: z.string().nullable(),
  kind: z.enum([
    'check_stdout',
    'check_stderr',
    'junit',
    'diff',
    'manifest',
    'http_response',
    'sql_result',
    'judge_rationale',
    'worker_summary',
    'worker_artifact',
    'screenshot',
    'human_decision',
    'lock_payload',
    'baseline',
  ]),
  producer: z.enum(['runner', 'judge', 'worker', 'human']),
  contentSha256: z.string(),
  bytes: z.number().int(),
  mime: z.string(),
  redacted: z.boolean(),
  truncated: z.boolean(),
  createdAt: z.number(),
  purgedAt: z.number().nullable(),
});
export type EvidenceRowWire = z.infer<typeof EvidenceRowSchema>;

export const JudgeVoteSchema = z.object({
  alias: z.string(),
  family: z.string(),
  met: z.boolean().nullable(),
  score: z.number().nullable(),
  rationale: z.string(),
  evidenceIds: z.array(z.string()),
  error: z.string().optional(),
});

export const CriterionResultSchema = z.object({
  id: z.string(),
  pass: z.boolean().optional(),
  score: z.number().optional(),
  evidence: z.string(),
  gap: z.string().optional(),
  method: z.enum(['command', 'llm', 'substring', 'sandbox', 'panel', 'human']).optional(),
  evidenceIds: z.array(z.string()).optional(),
  status: z.enum(['pass', 'fail', 'contested', 'unverifiable']).optional(),
  strength: z.enum(['strong', 'weak']).optional(),
  judges: z.array(JudgeVoteSchema).optional(),
});

export const VerdictSchema = z.object({
  score: z.number(),
  perCriterion: z.array(CriterionResultSchema),
  verification: VerificationLevelSchema.optional(),
  lockSha256: z.string().optional(),
  flags: z.array(z.string()).optional(),
});

const MinutesStatsSchema = z.object({
  count: z.number().int(),
  p50: z.number().nullable(),
  p90: z.number().nullable(),
});

/** Aggregate verifier health (Task F2 `computeVerifierMetrics`). */
export const VerifierMetricsSchema = z.object({
  window: z.object({ since: z.string(), until: z.string() }),
  completed: z.number().int(),
  completedByLevel: z.record(
    z.union([VerificationLevelSchema, z.literal('pre_verifier')]),
    z.number(),
  ),
  falseDone: z.number().int(),
  falseDoneRate: z.number(),
  falseDoneRateByLevel: z.partialRecord(VerificationLevelSchema, z.number()),
  goalsWithExecutableCheck: z.number().int(),
  eligibleGoals: z.number().int(),
  executableCheckShare: z.number(),
  reviewMinutes: MinutesStatsSchema,
  approvalMinutes: MinutesStatsSchema,
  contestedRate: z.number(),
  weakSpecShare: z.number(),
  testInfraFlagRate: z.number(),
  lockViolations: z.number().int(),
  verifySpendUsd: z.number(),
});
export type VerifierMetricsWire = z.infer<typeof VerifierMetricsSchema>;

export const GoalAttemptSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  n: z.number().int(),
  sessionKey: z.string(),
  outputMd: z.string().nullable(),
  artifacts: z.unknown().nullable(),
  verdict: VerdictSchema.nullable(),
  strategyUsed: z.enum(['first', 'patch', 'pivot']),
  costUsd: z.number().nullable(),
  traceId: z.string().nullable(),
  startedAt: z.number(),
  completedAt: z.number().nullable(),
});
export type GoalAttemptWire = z.infer<typeof GoalAttemptSchema>;

export const GoalEventTypeSchema = z.enum([
  'run_start',
  'plan_start',
  'plan_ready',
  'attempt_start',
  'turn_text',
  'tool_start',
  'tool_end',
  'steer',
  'usage',
  'complete_attempt',
  'complete_rejected',
  'error',
  'done',
  'checks_drafted',
  'checks_locked',
  'verify_start',
  'verify_done',
  'review_requested',
  'review_decided',
  'lock_violation',
  'review_started',
]);

export const GoalEventSchema = z.object({
  id: z.number().int(),
  goalId: z.string(),
  seq: z.number().int(),
  eventType: GoalEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
});
export type GoalEventWire = z.infer<typeof GoalEventSchema>;

export const GoalSchema = z.object({
  id: z.string(),
  userId: z.string(),
  personalityId: z.string(),
  origin: z.string(),
  sourceSession: z.string().nullable(),
  title: z.string(),
  goalText: z.string(),
  acceptanceCriteria: z.unknown().nullable(),
  planMd: z.string().nullable(),
  status: GoalStatusSchema,
  maxAttempts: z.number().int(),
  maxCostUsd: z.number().nullable(),
  deadline: z.string().nullable(),
  outputMd: z.string().nullable(),
  outputPartial: z.string().nullable(),
  errorText: z.string().nullable(),
  startedAt: z.number(),
  completedAt: z.number().nullable(),
  resumeCount: z.number().int(),
  turnCount: z.number().int().nullable(),
  toolCount: z.number().int().nullable(),
  tokenCount: z.number().int().nullable(),
  costUsd: z.number().nullable(),
  maxToolCallsPerTurn: z.number().int().min(1).nullable().optional(),
  maxIdenticalToolCalls: z.number().int().min(1).nullable().optional(),
  allowDangerousToolCalls: z.boolean().nullable().optional(),
  maxRecoveryAttempts: z.number().int().min(0).nullable().optional(),
  verificationLevel: VerificationLevelSchema.nullable().optional(),
  /** The creator's verify flag; null/absent means decide by the size threshold. */
  verify: z.boolean().nullable().optional(),
});
export type GoalWire = z.infer<typeof GoalSchema>;

// ---------------------------------------------------------------------------
// Background jobs — detached spawn-and-continue delegation (Tasks surface)
//
// Wire-format mirror of `@ethosagent/types` BackgroundJob / BackgroundJobEvent.
// Epoch-ms timestamps pass through as numbers (the Tasks page formats them
// client-side); optional columns are surfaced as `null` rather than absent.
// The `tasks` RPC namespace lists jobs, reads one job with its ordered event
// trail, and requests cancellation.
// ---------------------------------------------------------------------------

// `blocked` — the run is parked on a human answer. Non-terminal, still holding
// its concurrency slot, and never swept stale. Mirrors `BackgroundJobStatus`.
export const BackgroundJobStatusSchema = z.enum([
  'queued',
  'running',
  'blocked',
  'done',
  'failed',
  'aborted',
  'stale',
  'expired',
]);
export type BackgroundJobStatusWire = z.infer<typeof BackgroundJobStatusSchema>;

export const BackgroundJobEventTypeSchema = z.enum([
  'queued',
  // A non-terminal run went back to `queued` to continue (payload: reason, attempt, interruptedTools).
  'requeued',
  'claimed',
  'running',
  'heartbeat',
  'spend',
  'cancel_requested',
  'tool_headline',
  'tool_end',
  'text',
  'blocked',
  'resumed',
  // One file a runner changed. Payload is an `ArtifactChange` — artifacts never
  // enter the AgentEvent stream, so this row IS the Diff tab's source.
  'artifact_change',
  // A batch of the runner subprocess's own stdout/stderr lines (I-LOG1).
  // Payload carries `lines` and an optional `dropped` count.
  'runner_log',
  // A steer was queued for the job (payload: steerId, chars, source).
  'steer',
  'done',
  'failed',
  'aborted',
  'stale',
  'expired',
  'recovered',
]);
export type BackgroundJobEventTypeWire = z.infer<typeof BackgroundJobEventTypeSchema>;

export const BackgroundJobEventSchema = z.object({
  id: z.number().int(),
  jobId: z.string(),
  seq: z.number().int(),
  eventType: BackgroundJobEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number(),
});
export type BackgroundJobEventWire = z.infer<typeof BackgroundJobEventSchema>;

export const BackgroundJobSummarySchema = z.object({
  id: z.string(),
  status: BackgroundJobStatusSchema,
  label: z.string().nullable(),
  personalityId: z.string().nullable(),
  spendUsd: z.number(),
  maxCostUsd: z.number().nullable(),
  depth: z.number().int(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  heartbeatAt: z.number().nullable(),
  owner: z.string(),
  rootSessionKey: z.string(),
  parentSessionKey: z.string(),
  /**
   * `JobRunner.name`. Null on rows written before the runner seam existed.
   *
   * On the SUMMARY (not just the detail) because `tasks.list` is what a
   * freshly-mounted chat page reads to rediscover the runs it was not
   * connected for, and a run card cannot draw its runner badge without it.
   */
  runner: z.string().nullable(),
  /** Automatic resumes so far (0 when never requeued). */
  resumeCount: z.number().int(),
  /** true when the row is stamped auto-resumable — `resume_affinity IS NOT NULL`. */
  resumeOnRestart: z.boolean(),
});
export type BackgroundJobSummaryWire = z.infer<typeof BackgroundJobSummarySchema>;

/**
 * One row of the run card's session detail grid (pi-delegation §4.2/D18). The
 * UI owns the 12 shared rows; these are whatever `JobRunner.describe(job)`
 * returned, so a second harness adds its vocabulary without a component change.
 *
 * `tone` is a claim about the value, not decoration: `safe` is a fact something
 * enforces, `warn` is a claim nothing does. Mirrors `DetailRow` in
 * `@ethosagent/types`.
 */
export const RunDetailRowSchema = z.object({
  label: z.string(),
  value: z.string(),
  tone: z.enum(['accent', 'safe', 'warn']).optional(),
});
export type RunDetailRowWire = z.infer<typeof RunDetailRowSchema>;

/**
 * What a runner can actually do. Surfaces hide affordances a runner does not
 * support rather than offering a button that throws. Mirrors
 * `RunnerCapabilities` in `@ethosagent/types`; `interactionKinds` and
 * `answerScopes` are open strings by design (D16).
 */
export const RunnerCapabilitiesSchema = z.object({
  interactionKinds: z.array(z.string()),
  answerScopes: z.array(z.enum(['once', 'run', 'always'])),
  takeover: z.enum(['pty', 'none']),
  resume: z.enum(['session', 'fork', 'none']),
  /** The executor may requeue this runner's interrupted runs itself; manual Resume needs it too. */
  autoResume: z.boolean().optional(),
  steer: z.boolean(),
  sandbox: z.enum(['process', 'external', 'none']),
  transport: z.string(),
});
export type RunnerCapabilitiesWire = z.infer<typeof RunnerCapabilitiesSchema>;

/** Mirror of `@ethosagent/types` `JobSteer`. `pending` = queued, `read` = the run took it, `unread` = the run ended first. */
export const JobSteerSchema = z.object({
  id: z.number().int(),
  jobId: z.string(),
  text: z.string(),
  state: z.enum(['pending', 'read', 'unread']),
  source: z.enum(['cli', 'gateway', 'web', 'tool']),
  requesterUserId: z.string().nullable(),
  createdAt: z.number(),
  readAt: z.number().nullable(),
});
export type JobSteerWire = z.infer<typeof JobSteerSchema>;

export const BackgroundJobDetailSchema = BackgroundJobSummarySchema.extend({
  prompt: z.string(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  events: z.array(BackgroundJobEventSchema),
  // --- Run-card detail grid (pi-delegation §4.2). Everything below feeds a row
  // the card renders; none of it is read by the Tasks list.
  childSessionKey: z.string(),
  originPlatform: z.string().nullable(),
  originChatId: z.string().nullable(),
  /** The pending question a `blocked` run is parked on — same id space as `clarify.request`. */
  blockedRequestId: z.string().nullable(),
  /** `runner.describe(job)` output. Empty when the runner is not resolved in this process. */
  detailRows: z.array(RunDetailRowSchema),
  /** Null when the runner that executed this row is not resolved in this process. */
  capabilities: RunnerCapabilitiesSchema.nullable(),
  /** Every steer sent to this job, oldest first. Empty when the store has no steer queue. */
  steers: z.array(JobSteerSchema),
});
export type BackgroundJobDetailWire = z.infer<typeof BackgroundJobDetailSchema>;

// ---------------------------------------------------------------------------
// Digest — weekly governed-learning report (read-only)
//
// The CLI / cron writes Markdown to `~/.ethos/digests/<ISO-week>.md`.
// `digest.latest` returns the newest file's body, its `<ISO-week>` label
// (filename minus `.md`), and the file mtime as an ISO-8601 string.
// ---------------------------------------------------------------------------

export const DigestLatestSchema = z.object({
  /** Filename minus `.md`, e.g. `2026-W07`. */
  label: z.string(),
  /** Full Markdown body of the digest file. */
  markdown: z.string(),
  /** File mtime as ISO-8601. */
  generatedAt: z.string(),
});
export type DigestLatest = z.infer<typeof DigestLatestSchema>;
