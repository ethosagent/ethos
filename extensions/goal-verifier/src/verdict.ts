import type {
  CheckStrength,
  CriterionResult,
  EvidenceRow,
  ExecutableCheck,
  JudgeVote,
  Verdict,
  VerificationLevel,
  VerifierSpec,
} from '@ethosagent/types';
import { weightedScore } from '@ethosagent/types';
import { checkStrength } from './spec';

export interface CheckOutcome {
  checkId: string;
  status: 'pass' | 'fail' | 'unverifiable';
  strength: CheckStrength;
  detail: string;
  evidenceIds: string[];
}

export interface RubricOutcome {
  itemId: string;
  status: 'pass' | 'fail' | 'contested' | 'unverifiable';
  score: number | null;
  votes: JudgeVote[];
  evidenceIds: string[];
  judgeFamily: 'cross' | 'same';
}

export type VerdictDecision = 'converged' | 'retry' | 'review';

export class EvidenceProvenanceError extends Error {
  readonly code = 'evidence_provenance';
  constructor(readonly criterionId: string) {
    super(`evidence_provenance: ${criterionId} passes on worker-produced evidence only`);
    this.name = 'EvidenceProvenanceError';
  }
}

export class OutcomeCoverageError extends Error {
  readonly code = 'outcome_coverage';
  constructor(
    readonly criterionId: string,
    why: 'unknown' | 'duplicate',
  ) {
    super(`outcome_coverage: ${why} outcome ${criterionId}`);
    this.name = 'OutcomeCoverageError';
  }
}

/** Flags that always send the verdict to a human (rule 1); a YOLO accept never waives them (`reviewFactsOf`, packages/wiring). */
export const TAMPER_FLAGS = ['lock_violation', 'test_infra_changed'] as const;

/**
 * Dependency and runner-config changes under an anchored lock (`infraFlags`, infra-flags.ts). Not tamper: a person
 * reviews them in standard mode (rule 1b below), and a YOLO mission's policy may accept them with the change
 * recorded as waived. Pinned by verdict.test.ts "INFRA_REVIEW_FLAGS".
 */
export const INFRA_REVIEW_FLAGS = ['deps_changed', 'runner_config_changed'] as const;

/**
 * Only the producer that settles the criterion is proof: the runner for a check, the judge for a
 * rubric item. `worker` and `human` rows are claims or decisions.
 */
const PROOF_PRODUCER = { check: 'runner', rubric: 'judge' } as const;

/**
 * R7: a check `pass` must cite a runner row, a rubric `pass` a judge row. Unknown ids are no proof.
 * Pinned by verdict.test.ts "R7 worker-only evidence is not proof".
 */
function assertProvenance(
  kind: keyof typeof PROOF_PRODUCER,
  id: string,
  status: string,
  evidenceIds: readonly string[],
  rows: ReadonlyMap<string, EvidenceRow>,
): void {
  if (status !== 'pass') return;
  const proven = evidenceIds.some((e) => {
    const row = rows.get(e);
    return row?.producer === PROOF_PRODUCER[kind];
  });
  if (!proven) throw new EvidenceProvenanceError(id);
}

/** Exactly one outcome per spec id. Unknown or duplicate ids throw; missing ids are returned. */
function matchOutcomes<T>(
  specIds: readonly string[],
  outcomes: readonly T[],
  idOf: (o: T) => string,
): { byId: Map<string, T>; missing: string[] } {
  const known = new Set(specIds);
  const byId = new Map<string, T>();
  for (const o of outcomes) {
    const id = idOf(o);
    if (!known.has(id)) throw new OutcomeCoverageError(id, 'unknown');
    if (byId.has(id)) throw new OutcomeCoverageError(id, 'duplicate');
    byId.set(id, o);
  }
  return { byId, missing: specIds.filter((id) => !byId.has(id)) };
}

const validScore = (s: number | null): boolean =>
  s === null || (Number.isFinite(s) && s >= 0 && s <= 1);

/**
 * `evidence` must be scoped to this goal and attempt. This function only checks the producer of the
 * rows it is given; the caller builds the map. Enforcer: `verify` in verifier.ts passes ONLY the rows
 * it created in that call (`ctx.rows`); pinned by verifier.test.ts "evidence map holds only this attempt".
 */
export function buildVerdict(i: {
  spec: VerifierSpec;
  checks: CheckOutcome[];
  rubric: RubricOutcome[];
  flags: string[];
  lockSha256: string;
  evidence: ReadonlyMap<string, EvidenceRow>;
  workerSandboxed: boolean;
  /**
   * Each check's strength for `weak_spec`, the level and `perCriterion`. Default `checkStrength` (the spec's claim);
   * `verifyLocked` passes the pre-change run's result so a fail_to_pass check that did not fail first is weak.
   */
  strengthOf?: (c: ExecutableCheck) => CheckStrength;
}): Verdict & { decision: VerdictDecision; reviewReason?: string } {
  const strengthOf = i.strengthOf ?? ((c: ExecutableCheck) => checkStrength(c));
  for (const c of i.checks)
    assertProvenance('check', c.checkId, c.status, c.evidenceIds, i.evidence);
  for (const r of i.rubric)
    assertProvenance('rubric', r.itemId, r.status, r.evidenceIds, i.evidence);

  const checkMatch = matchOutcomes(
    i.spec.checks.map((c) => c.id),
    i.checks,
    (c) => c.checkId,
  );
  const rubricMatch = matchOutcomes(
    i.spec.rubric.map((r) => r.id),
    i.rubric,
    (r) => r.itemId,
  );

  // A missing outcome is unverifiable; a non-finite or out-of-range score makes its item unverifiable.
  const strengthById = new Map(i.spec.checks.map((c) => [c.id, strengthOf(c)]));
  const checks: CheckOutcome[] = i.spec.checks.map(
    (c) =>
      checkMatch.byId.get(c.id) ?? {
        checkId: c.id,
        status: 'unverifiable',
        strength: strengthById.get(c.id) ?? 'weak',
        detail: 'missing outcome',
        evidenceIds: [],
      },
  );
  const rubric: RubricOutcome[] = i.spec.rubric.map((item) => {
    const r = rubricMatch.byId.get(item.id);
    if (!r) {
      return {
        itemId: item.id,
        status: 'unverifiable',
        score: null,
        votes: [],
        evidenceIds: [],
        judgeFamily: 'cross',
      };
    }
    return validScore(r.score) ? r : { ...r, status: 'unverifiable', score: null };
  });

  const flags = [...i.flags];
  // R9: no strong check in the locked spec; the approval screen shows a banner.
  const weakSpec = ![...strengthById.values()].includes('strong');
  if (weakSpec && !flags.includes('weak_spec')) flags.push('weak_spec');

  const score = weightedScore(
    i.spec.rubric.map((item, n) => {
      const r = rubric[n];
      return { weight: item.weight, score: r?.status === 'pass' ? (r.score ?? 1) : 0 };
    }),
    rubric.length === 0 ? 1 : 0,
  );

  const perCriterion: CriterionResult[] = [
    ...checks.map(
      (c): CriterionResult => ({
        id: c.checkId,
        pass: c.status === 'pass',
        evidence: c.detail,
        method: 'sandbox',
        evidenceIds: c.evidenceIds,
        status: c.status,
        strength: strengthById.get(c.checkId),
      }),
    ),
    ...rubric.map(
      (r): CriterionResult => ({
        id: r.itemId,
        pass: r.status === 'pass',
        score: r.score ?? undefined,
        evidence: r.votes.map((v) => `${v.alias}: ${v.rationale}`).join('\n'),
        method: 'panel',
        evidenceIds: r.evidenceIds,
        status: r.status,
        judges: r.votes,
      }),
    ),
  ];

  const out = (decision: VerdictDecision, reviewReason?: string) => ({
    score,
    perCriterion,
    lockSha256: i.lockSha256,
    flags,
    decision,
    ...(reviewReason === undefined ? {} : { reviewReason }),
    ...(decision === 'converged'
      ? {
          verification: levelFor({
            weakSpec,
            anySameFamily: rubric.some((r) => r.judgeFamily === 'same'),
            workerSandboxed: i.workerSandboxed,
          }),
        }
      : {}),
  });

  const tampered = TAMPER_FLAGS.find((f) => flags.includes(f));
  if (tampered) return out('review', tampered);
  // Rule 1b: same place in the order as the tamper flags, so a standard mission reviews exactly what it did before.
  const infraChanged = INFRA_REVIEW_FLAGS.find((f) => flags.includes(f));
  if (infraChanged) return out('review', infraChanged);

  const missingCheck = checkMatch.missing[0];
  if (missingCheck !== undefined) return out('review', `missing outcome ${missingCheck}`);
  const unverifiableCheck = checks.find((c) => c.status === 'unverifiable');
  if (unverifiableCheck) return out('review', `unverifiable check ${unverifiableCheck.checkId}`);

  if (checks.some((c) => c.status === 'fail')) return out('retry');

  const unsettled = rubric.find((r) => r.status === 'contested' || r.status === 'unverifiable');
  if (unsettled) {
    return out(
      'review',
      rubricMatch.missing.includes(unsettled.itemId)
        ? `missing outcome ${unsettled.itemId}`
        : `${unsettled.status} rubric item ${unsettled.itemId}`,
    );
  }

  if (!(score >= i.spec.threshold)) return out('retry');
  return out('converged');
}

/**
 * D6. A same-family judge or a host-shell worker drops `verified` to `verified_host`.
 * Weak-only converged maps to unverified (controller ruling P10; D6 table has no row for it).
 */
export function levelFor(i: {
  weakSpec: boolean;
  anySameFamily: boolean;
  workerSandboxed: boolean;
}): VerificationLevel {
  if (i.weakSpec) return 'unverified';
  if (i.anySameFamily || !i.workerSandboxed) return 'verified_host';
  return 'verified';
}
