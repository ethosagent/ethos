// Row mappers: SELECTs alias snake_case columns to the contract's camelCase, so the
// only conversions left are the INTEGER booleans and the JSON id list.

import type {
  BacklogItem,
  Milestone,
  Mission,
  MissionAction,
  MissionEvent,
  MissionReport,
  MissionReservation,
  MissionVersion,
  MissionWakeup,
} from '@ethosagent/types';

const alias = (cols: Record<string, string>): string =>
  Object.entries(cols)
    .map(([col, name]) => (col === name ? col : `${col} AS ${name}`))
    .join(', ');

export const MISSION_COLS = alias({
  id: 'id',
  personality_id: 'personalityId',
  title: 'title',
  charter_path: 'charterPath',
  charter_sha256: 'charterSha256',
  grant_version: 'grantVersion',
  level: 'level',
  mode: 'mode',
  state: 'state',
  trace_id: 'traceId',
  paused_reason: 'pausedReason',
  paused_reason_code: 'pausedReasonCode',
  stop_reason: 'stopReason',
  stop_reason_code: 'stopReasonCode',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
});

export const VERSION_COLS = alias({
  mission_id: 'missionId',
  version_id: 'versionId',
  ordinal: 'ordinal',
  title: 'title',
  done_when_md: 'doneWhenMd',
  spec_json: 'specJson',
  spec_sha256: 'specSha256',
  premortem_event_id: 'premortemEventId',
  state: 'state',
  scope_decided_by: 'scopeDecidedBy',
  locked_at: 'lockedAt',
  achieved_at: 'achievedAt',
});

export const MILESTONE_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  version_id: 'versionId',
  ordinal: 'ordinal',
  scope_json: 'scopeJson',
  state: 'state',
  attempts: 'attempts',
  summary_md: 'summaryMd',
  validator_verdict_json: 'validatorVerdictJson',
  demo_evidence_ids: 'demoEvidenceIds',
  created_at: 'createdAt',
  closed_at: 'closedAt',
});

export const BACKLOG_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  version_id: 'versionId',
  milestone_id: 'milestoneId',
  source_kind: 'sourceKind',
  source_ref: 'sourceRef',
  title: 'title',
  body_md: 'bodyMd',
  kind: 'kind',
  rank: 'rank',
  state: 'state',
  decision_event_id: 'decisionEventId',
  goal_id: 'goalId',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
});

export const ACTION_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  goal_id: 'goalId',
  attempt_n: 'attemptN',
  tool_call_id: 'toolCallId',
  tool_name: 'toolName',
  action_class: 'actionClass',
  target: 'target',
  reversible: 'reversible',
  undo_recipe_json: 'undoRecipeJson',
  state: 'state',
  cost_usd: 'costUsd',
  parent_action_id: 'parentActionId',
  event_id: 'eventId',
  idempotency_key: 'idempotencyKey',
  result_json: 'resultJson',
  reconcile_attempts: 'reconcileAttempts',
  last_reconcile_at: 'lastReconcileAt',
  reservation_id: 'reservationId',
  holder_pid: 'holderPid',
  holder_token: 'holderToken',
  heartbeat_at: 'heartbeatAt',
  created_at: 'createdAt',
  finished_at: 'finishedAt',
});

export const EVENT_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  trace_id: 'traceId',
  parent_id: 'parentId',
  kind: 'kind',
  actor: 'actor',
  ref_store: 'refStore',
  ref_id: 'refId',
  payload_json: 'payloadJson',
  redacted: 'redacted',
  at: 'at',
});

export const WAKEUP_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  source: 'source',
  reason: 'reason',
  fire_at: 'fireAt',
  event_ref: 'eventRef',
  reservation_id: 'reservationId',
  state: 'state',
  created_by_event_id: 'createdByEventId',
  created_at: 'createdAt',
  fired_at: 'firedAt',
});

export const RESERVATION_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  day: 'day',
  reserved_usd: 'reservedUsd',
  holder: 'holder',
  holder_pid: 'holderPid',
  holder_token: 'holderToken',
  state: 'state',
  spent_usd: 'spentUsd',
  created_at: 'createdAt',
  expires_at: 'expiresAt',
});

export const REPORT_COLS = alias({
  id: 'id',
  mission_id: 'missionId',
  kind: 'kind',
  period_start: 'periodStart',
  period_end: 'periodEnd',
  facts_json: 'factsJson',
  facts_sha256: 'factsSha256',
  body_md: 'bodyMd',
  delivery_ref: 'deliveryRef',
  state: 'state',
  attempts: 'attempts',
  claimed_until: 'claimedUntil',
  claim_token: 'claimToken',
  owner_channel: 'ownerChannel',
  audience: 'audience',
  created_at: 'createdAt',
  sent_at: 'sentAt',
});

/** What a SELECT over the `*_COLS` lists returns: the contract row, with 0/1 flags and JSON text raw. */
type Raw<T, K extends keyof T, Over> = Omit<T, K> & Over;

export type MilestoneDbRow = Raw<Milestone, 'demoEvidenceIds', { demoEvidenceIds: string }>;
export type ActionDbRow = Raw<MissionAction, 'reversible', { reversible: number }>;
export type EventDbRow = Raw<MissionEvent, 'redacted', { redacted: number }>;

export const toMilestone = (r: MilestoneDbRow): Milestone => ({
  ...r,
  demoEvidenceIds: parseIds(r.demoEvidenceIds),
});
export const toAction = (r: ActionDbRow): MissionAction => ({
  ...r,
  reversible: r.reversible === 1,
});
export const toEvent = (r: EventDbRow): MissionEvent => ({ ...r, redacted: r.redacted === 1 });

function parseIds(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}
