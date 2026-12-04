// Admission (plan 05 D10, Task E3): a valid, fully evaluated child is admitted iff it is better
// than its parent, strictly best on some train task nobody else solves as well, or elite of an
// empty (or beaten) quality-diversity cell. Pure; the reason string is what `status_reason` stores.
//
// Enforcers, by guarantee (rule 12):
//   - 'better' is alpha_child >= alpha_parent + max(0.02, 1/|train|) ... `admissionDelta`, `admit`;
//       `__tests__/admission.test.ts` "better (delta rule)".
//   - 'pareto:N' counts tasks where the child strictly beats every same-context peer ... `admit`;
//       "pareto:2 when strictly best on two tasks".
//   - 'cell:(x,y)' needs an empty cell or a strictly higher alpha than its elite ... `admit`;
//       "new cell admitted though worse", "cell elite replaced only when better".
//   - peers are same-context only (the caller passes `archive.eligible(pid, ctx)`); R11 in selection.test.ts.

const MIN_DELTA = 0.02;

export interface AdmissionPeer {
  alpha: number;
  /** taskId -> train score in the same context. */
  scores: ReadonlyMap<string, number>;
  toolBucket: number | null;
  promptBucket: number | null;
}

export interface AdmissionInput {
  childAlpha: number;
  parentAlpha: number;
  trainTasks: number;
  childScores: ReadonlyMap<string, number>;
  childCell: { toolBucket: number; promptBucket: number };
  /** Roots and admitted variants measured in this context, excluding the child. */
  peers: readonly AdmissionPeer[];
  /** false = the v0 greedy rule only ('better'). */
  openEnded: boolean;
}

export const admissionDelta = (trainTasks: number): number =>
  Math.max(MIN_DELTA, 1 / Math.max(1, trainTasks));

/** The admission reason (`'better' | 'pareto:N' | 'cell:(x,y)'`), or null when the child is rejected. */
export function admit(i: AdmissionInput): string | null {
  if (i.childAlpha >= i.parentAlpha + admissionDelta(i.trainTasks) - 1e-12) return 'better';
  if (!i.openEnded) return null;

  let novel = 0;
  for (const [task, score] of i.childScores) {
    let best = Number.NEGATIVE_INFINITY;
    for (const p of i.peers) {
      const s = p.scores.get(task);
      if (s !== undefined && s > best) best = s;
    }
    if (best !== Number.NEGATIVE_INFINITY && score > best) novel++;
  }
  if (novel > 0) return `pareto:${novel}`;

  const { toolBucket, promptBucket } = i.childCell;
  let elite: number | null = null;
  for (const p of i.peers) {
    if (p.toolBucket === toolBucket && p.promptBucket === promptBucket) {
      elite = elite === null ? p.alpha : Math.max(elite, p.alpha);
    }
  }
  if (elite === null || i.childAlpha > elite) return `cell:(${toolBucket},${promptBucket})`;
  return null;
}
