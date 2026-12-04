// The held-out gate (plan 05 D12, Task E4): pure. A contender wins against live only when every
// clause holds; each failed clause is named in `reasons` so the UI can say why.
//
// Enforcers, by guarantee (rule 12):
//   - every clause ............ `wins`; one test per clause in `__tests__/heldout.test.ts`.
//   - a flagged score never wins (R9) ... clause 5 of `wins`; "R9 flagged score never wins".
//   - 'unverified' ............ clause 4: a verified share of 0 under a positive minimum reads
//       'unverified'; "minVerifiedShare 0.7 with no verifier never wins". With a minimum of 0 the
//       win is allowed and carries the note 'unverified held-out' (`UNVERIFIED_NOTE`), which
//       `submitContender` (promotion.ts) copies into the inbox digest.
//   - a non-finite mean, cost or verified share never wins ... first line of `wins`; "non_finite".
//   - quota (R8) .............. `heldoutAllowance`: at most `perRun` queries per run and
//       `maxPerVersion` per suite version; the counter's single owner is
//       `SQLiteEvolutionArchive.recordHeldoutQuery`; "R8 quota per suite version".

export const MIN_HELDOUT_N = 10;
export const UNVERIFIED_NOTE = 'unverified held-out';
export const NON_FINITE = 'non_finite';
export const UNVERIFIED_REASON = 'unverified';

/**
 * What to tell the operator when the ONLY failed clause is the verified-share floor and the held-out
 * tasks carry no verifier (reason 'unverified', share 0). Null otherwise. Pinned by heldout.test.ts
 * "unverifiedHint".
 */
export function unverifiedHint(reasons: readonly string[]): string | null {
  return reasons.length === 1 && reasons[0] === UNVERIFIED_REASON
    ? `held-out tasks are unverified; set evolution.heldout.minVerifiedShare: 0 to allow unverified promotions (digest will say '${UNVERIFIED_NOTE}')`
    : null;
}

export interface HeldoutEval {
  n: number;
  meanScore: number;
  passes: number;
  costUsd: number;
  verifiedShare: number;
  scores: ReadonlyArray<{ taskId: string; passed: boolean; flags: readonly string[] }>;
}

export interface HeldoutGateConfig {
  minDelta: number;
  minVerifiedShare: number;
  maxCostRatio: number;
  /** Default 10. */
  minN?: number;
}

export interface HeldoutVerdict {
  wins: boolean;
  /** Failed clauses; empty exactly when `wins`. */
  reasons: string[];
  /** Caveats on a win (`'unverified held-out'`). */
  notes: string[];
}

const costPerPass = (e: HeldoutEval): number => e.costUsd / Math.max(1, e.passes);

export function wins(c: HeldoutEval, live: HeldoutEval, cfg: HeldoutGateConfig): HeldoutVerdict {
  // A NaN or infinite mean or cost makes every comparison below false, so a poisoned evaluation
  // could read as a win; refuse it by name first (pinned: heldout.test.ts "non_finite").
  if (![c, live].every((e) => [e.meanScore, e.costUsd, e.verifiedShare].every(Number.isFinite))) {
    return { wins: false, reasons: [NON_FINITE], notes: [] };
  }
  const reasons: string[] = [];
  const notes: string[] = [];
  const minN = cfg.minN ?? MIN_HELDOUT_N;

  if (c.n === 0) reasons.push('no held-out tasks ran');
  else if (c.n < minN) reasons.push(`n ${c.n} < ${minN}`);

  const delta = c.meanScore - live.meanScore;
  if (delta < cfg.minDelta - 1e-12) {
    reasons.push(`delta ${delta.toFixed(3)} < minDelta ${cfg.minDelta}`);
  }

  const passedByChild = new Map(c.scores.map((s) => [s.taskId, s.passed]));
  let regressions = 0;
  for (const s of live.scores) if (s.passed && passedByChild.get(s.taskId) !== true) regressions++;
  const allowed = Math.max(1, Math.floor(0.1 * c.n));
  if (regressions > allowed) reasons.push(`regressions ${regressions} > ${allowed}`);

  if (c.verifiedShare < cfg.minVerifiedShare) {
    reasons.push(
      c.verifiedShare === 0
        ? UNVERIFIED_REASON
        : `verified share ${c.verifiedShare.toFixed(2)} < ${cfg.minVerifiedShare}`,
    );
  } else if (c.verifiedShare === 0) {
    notes.push(UNVERIFIED_NOTE);
  }

  const flags = [...new Set(c.scores.flatMap((s) => s.flags))];
  if (flags.length > 0) reasons.push(`flagged: ${flags.join(', ')}`);

  if (costPerPass(c) > cfg.maxCostRatio * costPerPass(live) + 1e-12) {
    reasons.push(
      `cost per pass ${costPerPass(c).toFixed(4)} > ${cfg.maxCostRatio} x live ${costPerPass(live).toFixed(4)}`,
    );
  }
  return { wins: reasons.length === 0, reasons, notes: reasons.length === 0 ? notes : [] };
}

/** How many more contender held-out evaluations this run may start (R8). */
export function heldoutAllowance(q: {
  perRun: number;
  usedThisRun: number;
  maxPerVersion: number;
  usedThisVersion: number;
}): number {
  return Math.max(0, Math.min(q.perRun - q.usedThisRun, q.maxPerVersion - q.usedThisVersion));
}
