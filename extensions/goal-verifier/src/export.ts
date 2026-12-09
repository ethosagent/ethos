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
//   - a reopened goal is a negative ................. a `reopen` review (GoalReviewService.reopen: a person said the
//       goal was falsely done) exports `reopened: true`, eligibleFor ['replay'] only, and a failure signal at 0.9;
//       pinned by __tests__/export-round1.test.ts "I1: reopened goals".
//   - a failure signal needs a failed check ......... an exhausted goal is a failure only when some exported attempt
//       has a failed check or rubric item (not for gate-rejected or never-verified exhaustion); same file, "M1".
//   - literal http secrets are masked ............... header values that are not `${secrets:NAME}` become
//       `[REDACTED:header]`; every query value of every `scheme://` URL (http, https, wss, s3, postgres, any case)
//       in the executable (the http `url`, a `run` command of a command or test check, a sql string) becomes
//       `[REDACTED:query]`, keys, fragments and `${secrets:NAME}` refs kept (`maskUrlQueries` below, local to
//       the export: the kernel redactor is untouched); pinned by export-round1.test.ts "M2" (`it.each` over
//       http, HTTPS, wss, s3, postgres). Limitations (no enforcer; each leaks only what the kernel's V-ES-4
//       would also leak): a bare query parameter with no `=` (`?sk-live123`) is kept; a query string built
//       outside a URL (`curl --data-urlencode token=...`, a form-encoded http `body`) is not masked; the check
//       and rubric `description`s and `goalTextRedacted` go through `redactText` only, not `maskUrlQueries`;
//       non-URL text shaped like `x://...?k=v` (`C://x?y=z`, a regex argument) is masked too (fail-closed;
//       pinned by "C://x?y=z" in export-round1.test.ts), while a scheme glued to a word or underscore
//       (`x_s3://h?k=v`) is not matched, because the scheme must start at a word boundary. A scheme
//       longer than 32 characters (`URL_IN_TEXT` bounds it at `{0,31}` after the first letter, so the scan stays
//       linear) is not matched either, so its query is kept (fail-open; pinned by export-round1.test.ts "m7"). A
//       redacted `executable` no longer re-hashes to `lockSha256`: the hash names the lock, it does not
//       authenticate the export.
//   - only attempts verified under this lock ........ `verdict.lockSha256 === lock.payloadSha256`; same file, "M4".
//
// `level` is the stamped level: GoalRunner stamps an exhausted locked goal `unverified` (goal-runner index.ts,
// `judgeLocked` / `exhaustedLevel`), so consumers read `finalStatus` to tell it from a goal with no lock verdict.
//
// The two adapters structurally match the flywheel's `GoalCaseTask` and the `verifier` `OutcomeSignal` fragment
// (extensions/experience/src/types.ts `OutcomeSignal`, which adds sessionId, messageId and observedAt).
// goal-verifier does not depend at runtime on @ethosagent/experience (it is a devDependency, for a type test),
// so the fragment is declared here; the flywheel owns registration, this module only exports.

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
import { isExecutableCheckKind } from '@ethosagent/types';
import { checkStrength, isSecretRef } from './spec';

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
  /** True when a person reopened the goal (declared it falsely done). Absent otherwise. */
  reopened?: true;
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

/** A description is drafted from the goal text, so it can echo a secret or an email. */
const redactText = (s: string): string => redactPii(redactString(s));

// The scheme is bounded (RFC 3986 schemes in use are far shorter): an unbounded `[a-z0-9+.-]*` rescans a long
// run like `a-a-a-` from every word boundary, which is quadratic. Pinned by export-round1.test.ts "I-R1".
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s'"<>`]+/gi;

/**
 * Every query value of every `scheme://` URL in `s` (http, wss, s3, postgres, any case) becomes `[REDACTED:query]`; keys, the path and the fragment stay.
 * A value that is a `${secrets:NAME}` reference stays. The export is training and eval data, so a query value
 * carries no meaning worth the risk (`?sig=`, `?token=$API_KEY`).
 */
function maskUrlQueries(s: string): string {
  return s.replace(URL_IN_TEXT, (url) => {
    const q = url.indexOf('?');
    if (q < 0) return url;
    const h = url.indexOf('#', q);
    const end = h < 0 ? url.length : h;
    const masked = url
      .slice(q + 1, end)
      .split('&')
      .map((p) => {
        const eq = p.indexOf('=');
        if (eq < 0 || isSecretRef(p.slice(eq + 1))) return p;
        return `${p.slice(0, eq + 1)}[REDACTED:query]`;
      })
      .join('&');
    return `${url.slice(0, q + 1)}${masked}${url.slice(end)}`;
  });
}

/** True for a value of the `ExecutableCheck` shape: an object with string `id` and `description` and a known `kind`. */
function isExecutableCheck(v: unknown): v is ExecutableCheck {
  return (
    typeof v === 'object' &&
    v !== null &&
    'kind' in v &&
    isExecutableCheckKind(v.kind) &&
    'id' in v &&
    typeof v.id === 'string' &&
    'description' in v &&
    typeof v.description === 'string'
  );
}

function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
  }
  return v;
}

/**
 * Redaction keeps every string a string and every key, so the shape survives. A literal http header value is
 * masked whatever it looks like (the validator allows literals); a `${secrets:NAME}` reference is kept.
 */
function redactCheck(c: ExecutableCheck): ExecutableCheck {
  const out = mapStrings(redactJson({ ...c }), maskUrlQueries);
  // The mapping keeps every key and turns each string into a string, so this holds; checked, not cast.
  if (!isExecutableCheck(out)) throw new Error(`redaction changed the shape of check ${c.id}`);
  out.description = redactText(c.description);
  if (out.kind === 'http' && c.kind === 'http' && c.headers) {
    out.headers = Object.fromEntries(
      Object.entries(c.headers).map(([k, v]) => [k, isSecretRef(v) ? v : '[REDACTED:header]']),
    );
  }
  return out;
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
 * replay: every exported goal (locked and completed, exhausted or failed), and the only use of a reopened one.
 * eval: a verifier or human level, at least one strong check, no lock_violation.
 * weights: `verified` or `human`, no tamper flag (`test_infra_changed`, and also `lock_violation`, which the plan
 * lists for eval only: a goal whose lock was breached is no training label), no contested item in any attempt, and
 * at least one check with every check strong (a reward is never a judge-only score).
 */
function eligibility(
  r: Pick<VerifiedGoalRecord, 'level' | 'checks' | 'attempts'>,
  violated: boolean,
  reopened: boolean,
): VerifiedGoalRecord['eligibleFor'] {
  if (reopened) return ['replay'];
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
    // Split out of test_infra_changed (infra-flags.ts): still no training label.
    !flags.has('deps_changed') &&
    !flags.has('runner_config_changed') &&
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

  // The newest verdict's strength is the proven one (a fail_to_pass check that did not fail first is weak there,
  // verdict.ts `strengthOf`); a check no verdict judged keeps the spec's claim.
  const judged = new Map<string, 'strong' | 'weak'>();
  for (const a of store.getAttempts(goalId)) {
    if (a.verdict?.lockSha256 !== lock.payloadSha256) continue;
    for (const cr of a.verdict.perCriterion) if (cr.strength) judged.set(cr.id, cr.strength);
  }
  const checks = spec.checks.map((c) => ({
    id: c.id,
    kind: c.kind,
    description: redactText(c.description),
    strength: judged.get(c.id) ?? checkStrength(c),
    executable: redactCheck(c),
  }));

  const attempts: VerifiedGoalRecord['attempts'] = [];
  for (const a of store.getAttempts(goalId)) {
    if (!a.verdict || a.verdict.lockSha256 !== lock.payloadSha256) continue;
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

  const reopened = store.listReviews(goalId).some((r) => r.kind === 'reopen');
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
      description: redactText(r.description),
      weight: r.weight,
    })),
    attempts,
    ...(reopened ? { reopened: true as const } : {}),
    eligibleFor: eligibility({ level, checks, attempts }, violationsAt.size > 0, reopened),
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
 * Success for a completed goal a verifier or a person accepted; failure for a reopened goal (a person said it
 * was falsely done) and for an exhausted locked goal on which the verifier failed a check; null otherwise (an
 * unverified completion carries no verifier verdict, a failed goal no label, and an exhaustion with no failed
 * check, such as a gate rejection, was never a verifier "fail").
 */
export function verifierOutcomeSignal(r: VerifiedGoalRecord): VerifierOutcomeSignal | null {
  const evidence = `lock ${r.lockSha256.slice(0, 12)} tier ${r.tier} level ${r.level} status ${r.finalStatus}`;
  const failed = r.attempts.some(
    (a) =>
      Object.values(a.checkVector).includes('fail') || Object.values(a.rubric).includes('fail'),
  );
  if (r.reopened || (r.finalStatus === 'exhausted' && failed)) {
    return { source: 'verifier', polarity: 'failure', confidence: EXHAUSTED_CONFIDENCE, evidence };
  }
  const confidence = CONFIDENCE[r.level];
  if (r.finalStatus !== 'completed' || confidence === undefined) return null;
  return { source: 'verifier', polarity: 'success', confidence, evidence };
}
