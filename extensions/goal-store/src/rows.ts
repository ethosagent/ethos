// SQLite row shapes of the goal store and their mappers to the `@ethosagent/types` contracts.
//
// Split out of index.ts to hold the source-size gate; the code is unchanged.
import type {
  ApprovalTier,
  EvidenceKind,
  EvidenceRow,
  Goal,
  GoalAttempt,
  GoalCheckDraft,
  GoalCheckLock,
  GoalEvent,
  GoalEventType,
  GoalReviewVia,
  GoalStatus,
  LockPayload,
  VerificationLevel,
  VerifierSpec,
} from '@ethosagent/types';

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface GoalRow {
  id: string;
  user_id: string;
  personality_id: string;
  origin: string;
  source_session: string | null;
  title: string;
  goal_text: string;
  acceptance_criteria: string | null;
  status: string;
  max_attempts: number | null;
  max_cost_usd: number | null;
  deadline: string | null;
  output_md: string | null;
  output_partial: string | null;
  error_text: string | null;
  started_at: number;
  completed_at: number | null;
  resume_count: number;
  turn_count: number | null;
  tool_count: number | null;
  token_count: number | null;
  cost_usd: number | null;
  max_tool_calls_per_turn: number | null;
  allow_dangerous_tool_calls: number | null;
  max_recovery_attempts: number | null;
  max_identical_tool_calls: number | null;
  plan_md: string | null;
  verification_level: string | null;
  verified_sha: string | null;
  verify: number | null;
}

export interface GoalAttemptRow {
  id: string;
  goal_id: string;
  n: number;
  session_key: string;
  output_md: string | null;
  artifacts: string | null;
  verdict: string | null;
  strategy_used: string | null;
  cost_usd: number | null;
  trace_id: string | null;
  started_at: number;
  completed_at: number | null;
}

export interface GoalEventRow {
  id: number;
  goal_id: string;
  seq: number;
  event_type: string;
  payload: string;
  created_at: number;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

export function rowToGoal(r: GoalRow): Goal {
  return {
    id: r.id,
    userId: r.user_id,
    personalityId: r.personality_id,
    origin: r.origin,
    sourceSession: r.source_session,
    title: r.title,
    goalText: r.goal_text,
    acceptanceCriteria: r.acceptance_criteria ? JSON.parse(r.acceptance_criteria) : null,
    planMd: r.plan_md,
    status: r.status as GoalStatus,
    maxAttempts: r.max_attempts ?? 3,
    maxCostUsd: r.max_cost_usd,
    deadline: r.deadline,
    outputMd: r.output_md,
    outputPartial: r.output_partial,
    errorText: r.error_text,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    resumeCount: r.resume_count,
    turnCount: r.turn_count,
    toolCount: r.tool_count,
    tokenCount: r.token_count,
    costUsd: r.cost_usd,
    maxToolCallsPerTurn: r.max_tool_calls_per_turn ?? undefined,
    maxIdenticalToolCalls: r.max_identical_tool_calls ?? undefined,
    allowDangerousToolCalls: r.allow_dangerous_tool_calls === 1,
    maxRecoveryAttempts: r.max_recovery_attempts ?? undefined,
    verificationLevel: (r.verification_level as VerificationLevel | null) ?? null,
    verifiedSha: r.verified_sha ?? null,
    verify: r.verify === null || r.verify === undefined ? null : r.verify === 1,
  };
}

export interface DraftRow {
  goal_id: string;
  rev: number;
  spec_json: string;
  draft_sha256: string;
  drafted_by: string;
  notes: string | null;
  created_at: number;
}

export interface LockRow {
  goal_id: string;
  payload_json: string;
  payload_sha256: string;
  approved_by: string;
  approved_via: string;
  tier: string;
  approved_at: number;
}

export interface EvidenceDbRow {
  id: string;
  goal_id: string;
  attempt_n: number | null;
  criterion_id: string | null;
  kind: string;
  producer: string;
  content_sha256: string;
  bytes: number;
  mime: string;
  redacted: number;
  truncated: number;
  created_at: number;
  purged_at: number | null;
}

export interface ReviewRow {
  kind: string;
  note: string;
  decided_by: string;
  via: string;
  attempt_n: number | null;
  decided_at: number;
}

export function rowToDraft(r: DraftRow): GoalCheckDraft {
  return {
    goalId: r.goal_id,
    rev: r.rev,
    spec: JSON.parse(r.spec_json) as VerifierSpec,
    draftSha256: r.draft_sha256,
    draftedBy: r.drafted_by as GoalCheckDraft['draftedBy'],
    notes: r.notes,
    createdAt: r.created_at,
  };
}

export function rowToLock(r: LockRow): GoalCheckLock {
  return {
    goalId: r.goal_id,
    payload: JSON.parse(r.payload_json) as LockPayload,
    payloadSha256: r.payload_sha256,
    approvedBy: r.approved_by,
    approvedVia: r.approved_via as GoalReviewVia,
    tier: r.tier as ApprovalTier,
    approvedAt: r.approved_at,
  };
}

export function rowToEvidence(r: EvidenceDbRow): EvidenceRow {
  return {
    id: r.id,
    goalId: r.goal_id,
    attemptN: r.attempt_n,
    criterionId: r.criterion_id,
    kind: r.kind as EvidenceKind,
    producer: r.producer as EvidenceRow['producer'],
    contentSha256: r.content_sha256,
    bytes: r.bytes,
    mime: r.mime,
    redacted: r.redacted === 1,
    truncated: r.truncated === 1,
    createdAt: r.created_at,
    purgedAt: r.purged_at,
  };
}

export function rowToAttempt(r: GoalAttemptRow): GoalAttempt {
  return {
    id: r.id,
    goalId: r.goal_id,
    n: r.n,
    sessionKey: r.session_key,
    outputMd: r.output_md,
    artifacts: r.artifacts ? JSON.parse(r.artifacts) : null,
    verdict: r.verdict ? JSON.parse(r.verdict) : null,
    strategyUsed: (r.strategy_used ?? 'first') as GoalAttempt['strategyUsed'],
    costUsd: r.cost_usd,
    traceId: r.trace_id,
    startedAt: r.started_at,
    completedAt: r.completed_at,
  };
}

export function rowToEvent(r: GoalEventRow): GoalEvent {
  return {
    id: r.id,
    goalId: r.goal_id,
    seq: r.seq,
    eventType: r.event_type as GoalEventType,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    createdAt: r.created_at,
  };
}
