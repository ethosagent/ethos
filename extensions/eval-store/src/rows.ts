export type EvalTrigger = 'cli' | 'nightly' | 'weekly' | 'monthly' | 'api';
export type EvalRunStatus = 'running' | 'completed' | 'budget_stopped' | 'invalid' | 'failed';
export type EvalSplit = 'train' | 'heldout';
export type AttemptSource = 'authored' | 'templated' | 'mined' | 'public';
export type AttemptOutcome =
  | 'pass'
  | 'fail'
  | 'timeout'
  | 'budget_exceeded'
  | 'infra_error'
  | 'agent_error';
export type EvalTaskStatus = 'active' | 'flaky' | 'saturated' | 'retired';

export interface RunDbRow {
  run_id: string;
  trigger: EvalTrigger;
  status: EvalRunStatus;
  spec_json: string;
  fingerprint_json: string;
  fingerprint_key: string;
  budget_usd: number;
  spent_usd: number;
  grader_cost_usd: number;
  planned_attempts: number;
  started_at: number;
  finished_at: number | null;
  summary_json: string | null;
}

export interface AttemptDbRow {
  attempt_id: string;
  run_id: string;
  suite_id: string;
  task_id: string;
  split: EvalSplit;
  source: AttemptSource | null;
  attempt: number;
  outcome: AttemptOutcome;
  score: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  latency_ms: number;
  tool_calls: number;
  infra_retries: number;
  escalations: number | null;
  seed: number;
  checker_detail: string;
  artefact_path: string | null;
  created_at: number;
}

export interface TaskStatusDbRow {
  task_id: string;
  status: EvalTaskStatus;
  reason: string;
  since: number;
  updated_at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInt(value: unknown): value is number {
  return isNumber(value) && Number.isInteger(value);
}

const TRIGGERS = new Set<EvalTrigger>(['cli', 'nightly', 'weekly', 'monthly', 'api']);
const RUN_STATUSES = new Set<EvalRunStatus>([
  'running',
  'completed',
  'budget_stopped',
  'invalid',
  'failed',
]);
const SOURCES = new Set<AttemptSource>(['authored', 'templated', 'mined', 'public']);
const SPLITS = new Set<EvalSplit>(['train', 'heldout']);
const OUTCOMES = new Set<AttemptOutcome>([
  'pass',
  'fail',
  'timeout',
  'budget_exceeded',
  'infra_error',
  'agent_error',
]);
const TASK_STATUSES = new Set<EvalTaskStatus>(['active', 'flaky', 'saturated', 'retired']);

function optionalInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return isInt(value) ? value : null;
}

function optionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return isString(value) ? value : null;
}

export function parseRunRow(row: unknown): RunDbRow | null {
  if (!isRecord(row)) return null;
  const trigger = row.trigger;
  const status = row.status;
  if (!isString(trigger) || !TRIGGERS.has(trigger as EvalTrigger)) return null;
  if (!isString(status) || !RUN_STATUSES.has(status as EvalRunStatus)) return null;
  if (
    !isString(row.run_id) ||
    !isString(row.spec_json) ||
    !isString(row.fingerprint_json) ||
    !isString(row.fingerprint_key) ||
    !isNumber(row.budget_usd) ||
    !isNumber(row.spent_usd) ||
    !isNumber(row.grader_cost_usd) ||
    !isInt(row.planned_attempts) ||
    !isInt(row.started_at)
  ) {
    return null;
  }
  const finished = optionalInt(row.finished_at);
  if (row.finished_at !== null && row.finished_at !== undefined && finished === null) return null;
  const summary = optionalString(row.summary_json);
  if (row.summary_json !== null && row.summary_json !== undefined && summary === null) return null;
  return {
    run_id: row.run_id,
    trigger: trigger as EvalTrigger,
    status: status as EvalRunStatus,
    spec_json: row.spec_json,
    fingerprint_json: row.fingerprint_json,
    fingerprint_key: row.fingerprint_key,
    budget_usd: row.budget_usd,
    spent_usd: row.spent_usd,
    grader_cost_usd: row.grader_cost_usd,
    planned_attempts: row.planned_attempts,
    started_at: row.started_at,
    finished_at: finished,
    summary_json: summary,
  };
}

export function parseAttemptRow(row: unknown): AttemptDbRow | null {
  if (!isRecord(row)) return null;
  const split = row.split;
  const outcome = row.outcome;
  if (!isString(split) || !SPLITS.has(split as EvalSplit)) return null;
  if (!isString(outcome) || !OUTCOMES.has(outcome as AttemptOutcome)) return null;
  if (
    !isString(row.attempt_id) ||
    !isString(row.run_id) ||
    !isString(row.suite_id) ||
    !isString(row.task_id) ||
    !isInt(row.attempt) ||
    !isNumber(row.score) ||
    !isInt(row.input_tokens) ||
    !isInt(row.output_tokens) ||
    !isNumber(row.cost_usd) ||
    !isInt(row.latency_ms) ||
    !isInt(row.tool_calls) ||
    !isInt(row.infra_retries) ||
    !isInt(row.seed) ||
    !isString(row.checker_detail) ||
    !isInt(row.created_at)
  ) {
    return null;
  }
  const source = row.source;
  if (
    source !== null &&
    source !== undefined &&
    (!isString(source) || !SOURCES.has(source as AttemptSource))
  )
    return null;
  const escalations = optionalInt(row.escalations);
  if (row.escalations !== null && row.escalations !== undefined && escalations === null)
    return null;
  const artefact = optionalString(row.artefact_path);
  if (row.artefact_path !== null && row.artefact_path !== undefined && artefact === null)
    return null;
  return {
    attempt_id: row.attempt_id,
    run_id: row.run_id,
    suite_id: row.suite_id,
    task_id: row.task_id,
    split: split as EvalSplit,
    source: isString(source) ? (source as AttemptSource) : null,
    attempt: row.attempt,
    outcome: outcome as AttemptOutcome,
    score: row.score,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cost_usd: row.cost_usd,
    latency_ms: row.latency_ms,
    tool_calls: row.tool_calls,
    infra_retries: row.infra_retries,
    escalations,
    seed: row.seed,
    checker_detail: row.checker_detail,
    artefact_path: artefact,
    created_at: row.created_at,
  };
}

export function parseTaskStatusRow(row: unknown): TaskStatusDbRow | null {
  if (!isRecord(row)) return null;
  const status = row.status;
  if (!isString(status) || !TASK_STATUSES.has(status as EvalTaskStatus)) return null;
  if (
    !isString(row.task_id) ||
    !isString(row.reason) ||
    !isInt(row.since) ||
    !isInt(row.updated_at)
  ) {
    return null;
  }
  return {
    task_id: row.task_id,
    status: status as EvalTaskStatus,
    reason: row.reason,
    since: row.since,
    updated_at: row.updated_at,
  };
}

export type AlertSeverity = 'soft' | 'hard';

export interface AlertDbRow {
  alert_id: string;
  run_id: string;
  baseline_run_id: string;
  suite_id: string;
  severity: AlertSeverity;
  delta: number;
  ci_low: number;
  ci_high: number;
  changed_json: string;
  created_at: number;
}

const SEVERITIES = new Set<AlertSeverity>(['soft', 'hard']);

export function parseAlertRow(row: unknown): AlertDbRow | null {
  if (!isRecord(row)) return null;
  const severity = row.severity;
  if (!isString(severity) || !SEVERITIES.has(severity as AlertSeverity)) return null;
  if (
    !isString(row.alert_id) ||
    !isString(row.run_id) ||
    !isString(row.baseline_run_id) ||
    !isString(row.suite_id) ||
    !isNumber(row.delta) ||
    !isNumber(row.ci_low) ||
    !isNumber(row.ci_high) ||
    !isString(row.changed_json) ||
    !isInt(row.created_at)
  ) {
    return null;
  }
  return {
    alert_id: row.alert_id,
    run_id: row.run_id,
    baseline_run_id: row.baseline_run_id,
    suite_id: row.suite_id,
    severity: severity as AlertSeverity,
    delta: row.delta,
    ci_low: row.ci_low,
    ci_high: row.ci_high,
    changed_json: row.changed_json,
    created_at: row.created_at,
  };
}
