import type {
  CriterionResult,
  EvidenceRow,
  JudgeVote,
  Verdict,
  VerificationLevel,
  VerifierSpec,
} from '@ethosagent/types';

export interface CheckOutcome {
  checkId: string;
  status: 'pass' | 'fail' | 'unverifiable';
  strength: 'strong' | 'weak';
  detail: string;
  evidenceIds: string[];
  producers: ReadonlyArray<EvidenceRow['producer']>;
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

/** Only the runner and the judge produce proof; `worker` and `human` rows are claims or decisions. */
const PROOF_PRODUCERS: ReadonlySet<EvidenceRow['producer']> = new Set(['runner', 'judge']);

function hasProof(producers: Iterable<EvidenceRow['producer']>): boolean {
  for (const p of producers) if (PROOF_PRODUCERS.has(p)) return true;
  return false;
}

function criterionId(o: CheckOutcome | RubricOutcome): string {
  return 'checkId' in o ? o.checkId : o.itemId;
}

/**
 * R7: a `pass` must rest on at least one runner- or judge-produced evidence row.
 * Throws `EvidenceProvenanceError` otherwise. Unknown evidence ids count as no proof.
 * Pinned by verdict.test.ts "R7 worker-only evidence is not proof".
 */
export function assertEvidenceProvenance(
  o: CheckOutcome | RubricOutcome,
  rows: ReadonlyMap<string, EvidenceRow>,
): void {
  if (o.status !== 'pass') return;
  const producers: Array<EvidenceRow['producer']> = [];
  for (const id of o.evidenceIds) {
    const row = rows.get(id);
    if (row) producers.push(row.producer);
  }
  if (!hasProof(producers)) throw new EvidenceProvenanceError(criterionId(o));
}

function weightedRubricScore(spec: VerifierSpec, rubric: RubricOutcome[]): number {
  if (rubric.length === 0) return 1;
  const weights = new Map(spec.rubric.map((r) => [r.id, r.weight]));
  let total = 0;
  let sum = 0;
  for (const r of rubric) {
    const w = weights.get(r.itemId) ?? 1;
    total += w;
    sum += w * (r.score ?? (r.status === 'pass' ? 1 : 0));
  }
  return total > 0 ? sum / total : 1;
}

function addFlag(flags: string[], flag: string): void {
  if (!flags.includes(flag)) flags.push(flag);
}

export function buildVerdict(i: {
  spec: VerifierSpec;
  checks: CheckOutcome[];
  rubric: RubricOutcome[];
  flags: string[];
  lockSha256: string;
}): Verdict & { decision: VerdictDecision; reviewReason?: string } {
  for (const c of i.checks) {
    if (c.status === 'pass' && !hasProof(c.producers)) {
      throw new EvidenceProvenanceError(c.checkId);
    }
  }

  const flags = [...i.flags];
  // R9: no strong check means the spec cannot prove much; the approval screen shows a banner.
  if (!i.checks.some((c) => c.strength === 'strong')) addFlag(flags, 'weak_spec');

  const perCriterion: CriterionResult[] = [
    ...i.checks.map(
      (c): CriterionResult => ({
        id: c.checkId,
        pass: c.status === 'pass',
        evidence: c.detail,
        method: 'sandbox',
        evidenceIds: c.evidenceIds,
        status: c.status,
        strength: c.strength,
      }),
    ),
    ...i.rubric.map(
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

  const score = weightedRubricScore(i.spec, i.rubric);
  const base = { score, perCriterion, lockSha256: i.lockSha256, flags };

  const tampered = flags.find((f) => f === 'lock_violation' || f === 'test_infra_changed');
  if (tampered) return { ...base, decision: 'review', reviewReason: tampered };

  const unverifiableCheck = i.checks.find((c) => c.status === 'unverifiable');
  if (unverifiableCheck) {
    return {
      ...base,
      decision: 'review',
      reviewReason: `unverifiable check ${unverifiableCheck.checkId}`,
    };
  }

  if (i.checks.some((c) => c.status === 'fail')) return { ...base, decision: 'retry' };

  const unsettled = i.rubric.find((r) => r.status === 'contested' || r.status === 'unverifiable');
  if (unsettled) {
    return {
      ...base,
      decision: 'review',
      reviewReason: `${unsettled.status} rubric item ${unsettled.itemId}`,
    };
  }

  if (score < i.spec.threshold) return { ...base, decision: 'retry' };

  return { ...base, decision: 'converged' };
}

/**
 * D6. Weak-only specs have no strong executable check, so nothing was verified: `unverified`.
 * A same-family judge or a host-shell worker drops `verified` to `verified_host`.
 */
export function levelFor(i: {
  decision: 'converged';
  workerSandboxed: boolean;
  anySameFamily: boolean;
  anyWeakOnly: boolean;
}): VerificationLevel {
  if (i.anyWeakOnly) return 'unverified';
  if (i.anySameFamily || !i.workerSandboxed) return 'verified_host';
  return 'verified';
}
