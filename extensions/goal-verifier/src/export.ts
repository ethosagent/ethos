// Verified-goal export (plan Task G1): one JSON-able record per locked goal, for replay, eval and
// training consumers (experience flywheel, eval suite, trace-to-weights).
//
// What this guarantees, and what enforces it (rule 12):
//   - it writes nothing ............................ the function calls `get`, `getLock`, `getAttempts`, `getEvents`
//       and `listEvidence` only; pinned by __tests__/export.test.ts "is read-only and deterministic apart from exportedAt".
//   - it is deterministic except `exportedAt` ....... every list keeps the store's order (attempts by n, evidence by
//       created_at then rowid); same test.
//   - only locked goals are exported ............... no lock, a `legacy` stamp, or a goal that is not completed,
//       exhausted or failed returns null; pinned by "legacy and unverified goals are not exported".
//   - `executable` is the LOCKED check ............. it comes from `lock.payload.spec`, never a draft; pinned by
//       "exports the locked spec, not a draft".
//   - no bytes, no resolved secrets ................ evidence is `{ id, kind, producer, sha256 }`; the check is
//       passed through `redactJson` (a `${secrets:NAME}` placeholder is not a token shape, so it stays); the goal text
//       through `redactString` + `redactPii`. This module never reads the evidence CAS or the secret store. Pinned by
//       "export carries hashes, never bytes", "redacts the goal text, and a literal token inside the executable"
//       and "sql DSN placeholders stay placeholders and nothing is resolved".
//   - eligibility is conservative ................... see `eligibility`; one test per rule.
//
// The two adapters structurally match the experience-flywheel's `GoalCaseTask` and the `verifier` `OutcomeSignal`
// fragment (plan/phases/experience-flywheel.md). Neither type exists in code yet, so they are declared here; the
// flywheel owns registration, this module only exports.

import { redactJson, redactPii, redactString } from '@ethosagent/safety-redact';
import type {
  CheckKind,
  EvidenceKind,
  EvidenceRow,
  ExecutableCheck,
  GoalEvent,
  GoalStatus,
  GoalStore,
  GoalVerificationStore,
  VerificationLevel,
} from '@ethosagent/types';
import { checkStrength } from './spec';

type CheckStatus = 'pass' | 'fail' | 'unverifiable';
type RubricStatus = 'pass' | 'fail' | 'contested' | 'unverifiable';

export interface VerifiedGoalRecord {
  schema: 'ethos.goal-verdict/v1';
  goalId: string;
  personalityId: string;
  goalTextRedacted: string;
  lockSha256: string;
  level: VerificationLevel;
  finalStatus: GoalStatus;
  tier: 'T0' | 'T1' | 'T2';
  checks: Array<{
    id: string;
    kind: CheckKind;
    description: string;
    strength: 'strong' | 'weak';
    executable: ExecutableCheck;
  }>;
  rubric: Array<{ id: string; description: string; weight: number }>;
  attempts: Array<{
    n: number;
    sessionKey: string;
    checkVector: Record<string, CheckStatus>;
    rubric: Record<string, RubricStatus>;
    flags: string[];
    evidence: Array<{ id: string; kind: EvidenceKind; producer: string; sha256: string }>;
  }>;
  eligibleFor: ReadonlyArray<'replay' | 'eval' | 'weights'>;
  exportedAt: string;
}

/** Flywheel `GoalCaseTask`. */
export interface GoalCaseTaskShape {
  id: string;
  goalText: string;
  checks: Array<{ description: string; command?: string }>;
  rubric: Array<{ description: string }>;
}

/** Flywheel `OutcomeSignal` fragment for the reserved `verifier` source. */
export interface VerifierOutcomeSignal {
  source: 'verifier';
  polarity: 'success' | 'failure';
  confidence: number;
  evidence: string;
}

const EXPORTABLE: ReadonlySet<GoalStatus> = new Set(['completed', 'exhausted', 'failed']);
const EVAL_LEVELS: ReadonlySet<VerificationLevel> = new Set(['verified', 'verified_host', 'human']);
const WEIGHT_LEVELS: ReadonlySet<VerificationLevel> = new Set(['verified', 'human']);

function checkStatus(c: { status?: string; pass?: boolean }): CheckStatus {
  if (c.status === 'pass' || c.status === 'fail') return c.status;
  if (c.status === undefined && c.pass !== undefined) return c.pass ? 'pass' : 'fail';
  return 'unverifiable';
}

function rubricStatus(s: string | undefined): RubricStatus {
  return s === 'pass' || s === 'fail' || s === 'contested' ? s : 'unverifiable';
}

/** Redaction keeps every string a string and every key, so the shape survives. */
function redactCheck(c: ExecutableCheck): ExecutableCheck {
  return redactJson({ ...c }) as unknown as ExecutableCheck;
}

function violationAttempts(events: readonly GoalEvent[]): Set<number | null> {
  const out = new Set<number | null>();
  for (const e of events) {
    if (e.eventType !== 'lock_violation') continue;
    out.add(typeof e.payload.attemptN === 'number' ? e.payload.attemptN : null);
  }
  return out;
}

/**
 * replay: every exported goal (locked and completed, exhausted or failed).
 * eval: a verifier or human level, at least one strong check, no lock_violation.
 * weights: `verified` or `human`, no tamper flag (`test_infra_changed`, and also `lock_violation`, which the plan
 * lists for eval only: a goal whose lock was breached is no training label), no contested item in any attempt, and
 * at least one check with every check strong (a reward is never a judge-only score).
 */
function eligibility(
  r: Pick<VerifiedGoalRecord, 'level' | 'checks' | 'attempts'>,
  violated: boolean,
): VerifiedGoalRecord['eligibleFor'] {
  const flags = new Set(r.attempts.flatMap((a) => a.flags));
  const lockViolation = violated || flags.has('lock_violation');
  const contested = r.attempts.some((a) => Object.values(a.rubric).includes('contested'));
  const anyStrong = r.checks.some((c) => c.strength === 'strong');
  const allStrong = r.checks.length > 0 && r.checks.every((c) => c.strength === 'strong');
  const out: Array<'replay' | 'eval' | 'weights'> = ['replay'];
  if (EVAL_LEVELS.has(r.level) && anyStrong && !lockViolation) out.push('eval');
  if (
    WEIGHT_LEVELS.has(r.level) &&
    allStrong &&
    !lockViolation &&
    !flags.has('test_infra_changed') &&
    !contested
  ) {
    out.push('weights');
  }
  return out;
}

/**
 * The record of a locked, finished goal; null for anything else (no lock, `legacy`, still running, cancelled).
 * A goal with no stamp (failed) is labelled `unverified`: it was never accepted by the verifier or a person.
 */
export function exportGoalVerdict(
  store: GoalStore & GoalVerificationStore,
  goalId: string,
): VerifiedGoalRecord | null {
  const goal = store.get(goalId);
  if (!goal || !EXPORTABLE.has(goal.status)) return null;
  const lock = store.getLock(goalId);
  if (!lock) return null;
  const level = goal.verificationLevel ?? 'unverified';
  if (level === 'legacy') return null;

  const { spec } = lock.payload;
  const events = store.getEvents(goalId);
  const violationsAt = violationAttempts(events);
  const evidence = store.listEvidence(goalId);
  const byAttempt = new Map<number, EvidenceRow[]>();
  for (const row of evidence) {
    if (row.attemptN === null) continue;
    byAttempt.set(row.attemptN, [...(byAttempt.get(row.attemptN) ?? []), row]);
  }

  const checks = spec.checks.map((c) => ({
    id: c.id,
    kind: c.kind,
    description: redactString(c.description),
    strength: checkStrength(c),
    executable: redactCheck(c),
  }));

  const attempts: VerifiedGoalRecord['attempts'] = [];
  for (const a of store.getAttempts(goalId)) {
    if (!a.verdict) continue;
    const byId = new Map(a.verdict.perCriterion.map((c) => [c.id, c]));
    const flags = [...(a.verdict.flags ?? [])];
    if (violationsAt.has(a.n) && !flags.includes('lock_violation')) flags.push('lock_violation');
    attempts.push({
      n: a.n,
      sessionKey: a.sessionKey,
      checkVector: Object.fromEntries(
        spec.checks.map((c) => {
          const cr = byId.get(c.id);
          return [c.id, cr ? checkStatus(cr) : 'unverifiable'];
        }),
      ),
      rubric: Object.fromEntries(
        spec.rubric.map((r) => [r.id, rubricStatus(byId.get(r.id)?.status)]),
      ),
      flags,
      evidence: (byAttempt.get(a.n) ?? []).map((e) => ({
        id: e.id,
        kind: e.kind,
        producer: e.producer,
        sha256: e.contentSha256,
      })),
    });
  }

  return {
    schema: 'ethos.goal-verdict/v1',
    goalId,
    personalityId: goal.personalityId,
    goalTextRedacted: redactPii(redactString(goal.goalText)),
    lockSha256: lock.payloadSha256,
    level,
    finalStatus: goal.status,
    tier: lock.tier,
    checks,
    rubric: spec.rubric.map((r) => ({
      id: r.id,
      description: redactString(r.description),
      weight: r.weight,
    })),
    attempts,
    eligibleFor: eligibility({ level, checks, attempts }, violationsAt.size > 0),
    exportedAt: new Date().toISOString(),
  };
}

/**
 * Descriptions only, plus the command for `command` and `test` checks. An `http` URL or header, a `sql` query
 * or DSN and a `file` path never leave: they can name internal hosts and secret references.
 */
export function toGoalCaseTask(r: VerifiedGoalRecord): GoalCaseTaskShape {
  return {
    id: r.goalId,
    goalText: r.goalTextRedacted,
    checks: r.checks.map((c) =>
      c.executable.kind === 'command' || c.executable.kind === 'test'
        ? { description: c.description, command: c.executable.run }
        : { description: c.description },
    ),
    rubric: r.rubric.map((x) => ({ description: x.description })),
  };
}

const CONFIDENCE: Partial<Record<VerificationLevel, number>> = {
  verified: 0.95,
  verified_host: 0.85,
  human: 0.9,
};
const EXHAUSTED_CONFIDENCE = 0.9;

/**
 * Success for a completed goal a verifier or a person accepted; failure for an exhausted locked goal; null
 * otherwise (an unverified completion carries no verifier verdict, and a failed goal no label).
 */
export function verifierOutcomeSignal(r: VerifiedGoalRecord): VerifierOutcomeSignal | null {
  const evidence = `lock ${r.lockSha256.slice(0, 12)} tier ${r.tier} level ${r.level} status ${r.finalStatus}`;
  if (r.finalStatus === 'exhausted') {
    return { source: 'verifier', polarity: 'failure', confidence: EXHAUSTED_CONFIDENCE, evidence };
  }
  const confidence = CONFIDENCE[r.level];
  if (r.finalStatus !== 'completed' || confidence === undefined) return null;
  return { source: 'verifier', polarity: 'success', confidence, evidence };
}
