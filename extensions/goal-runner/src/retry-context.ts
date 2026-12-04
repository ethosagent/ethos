import type { AcceptanceSpec, CriterionResult, GoalAttempt, Verdict } from '@ethosagent/types';

/** A check the runner's sandbox ran and failed (verifier-first goals). */
function isSandboxFailure(cr: CriterionResult): boolean {
  return cr.method === 'sandbox' && cr.status === 'fail';
}

export type RetryStrategy = 'patch' | 'pivot' | 'clarify';

export function classifyFailure(attempts: GoalAttempt[], latestVerdict: Verdict): RetryStrategy {
  if (latestVerdict.score >= 0.6) return 'patch';

  if (attempts.length >= 2) {
    const prevAttempt = attempts[attempts.length - 2];
    const prevVerdict = prevAttempt?.verdict;
    if (prevVerdict && prevVerdict.score <= latestVerdict.score) return 'pivot';
  }

  return 'patch';
}

export function buildRetryContext(opts: {
  goalText: string;
  spec: AcceptanceSpec;
  attempts: GoalAttempt[];
  latestVerdict: Verdict;
  strategy: RetryStrategy;
  /** The planning phase's plan (`Goal.planMd`). Carried into every retry's
   *  first message so the retry works the plan, not just the gaps. */
  planMd?: string | null;
}): string {
  const parts: string[] = [];

  parts.push(`## Goal\n${opts.goalText}`);
  parts.push(`## Acceptance Criteria\nThreshold: ${opts.spec.threshold}`);
  for (const check of opts.spec.checks) {
    parts.push(`- [CHECK] ${check.description}`);
  }
  for (const rubric of opts.spec.rubric) {
    parts.push(`- [RUBRIC w=${rubric.weight}] ${rubric.description}`);
  }

  if (opts.planMd) {
    parts.push(`\n## Plan\n${opts.planMd}`);
  }

  // Verifier-first verdicts: the failing checks come first, with the runner's evidence. They ride in
  // this first user message, never the system prompt (static-first, prompt-prefix-stability.test.ts).
  const failing = opts.latestVerdict.perCriterion.filter(isSandboxFailure);
  if (failing.length > 0) {
    parts.push('\n## Failing checks');
    for (const cr of failing) {
      const ids = cr.evidenceIds?.length ? ` (evidence: ${cr.evidenceIds.join(', ')})` : '';
      parts.push(`- ${cr.gap ?? cr.evidence}${ids}`);
    }
  }
  const contested = opts.latestVerdict.perCriterion.filter((c) => c.status === 'contested');
  if (contested.length > 0) {
    parts.push(`\nJudges disagree on: ${contested.map((c) => c.id).join(', ')}`);
  }

  parts.push('\n## Gap Report');
  for (const cr of opts.latestVerdict.perCriterion) {
    if (isSandboxFailure(cr)) continue; // listed under Failing checks
    if (cr.pass === true || (cr.score !== undefined && cr.score >= opts.spec.threshold)) {
      parts.push(`- OK ${cr.evidence} — preserve this`);
    } else {
      parts.push(`- FAIL ${cr.gap ?? cr.evidence}`);
    }
  }

  parts.push('\n## Prior Attempts');
  for (const a of opts.attempts) {
    const v = a.verdict;
    const score = v ? v.score.toFixed(2) : '?';
    const failed = v
      ? v.perCriterion
          .filter(
            (c) => c.pass === false || (c.score !== undefined && c.score < opts.spec.threshold),
          )
          .map((c) => c.id)
          .join(', ')
      : '?';
    parts.push(`- Attempt ${a.n}: strategy=${a.strategyUsed}, score=${score}, failed=[${failed}]`);
  }

  parts.push(`\n## Strategy: ${opts.strategy.toUpperCase()}`);
  if (opts.strategy === 'patch') {
    parts.push(
      failing.length > 0
        ? // The score can be 1.0 (an empty rubric) while the only executable check failed: never say it nearly passed.
          'A locked check failed. Revise the prior output until every failing check above passes.'
        : 'High score with local gaps. Revise the prior output to fix the gaps listed above.',
    );
    const lastAttempt = opts.attempts[opts.attempts.length - 1];
    if (lastAttempt?.outputMd) {
      parts.push(`\n## Prior Output (revise this)\n${lastAttempt.outputMd}`);
    }
  } else if (opts.strategy === 'pivot') {
    parts.push(
      'Low score or repeated failure. Take a completely different approach. The following approach is banned:',
    );
    const lastAttempt = opts.attempts[opts.attempts.length - 1];
    if (lastAttempt) {
      parts.push(`- Attempt ${lastAttempt.n} (strategy: ${lastAttempt.strategyUsed})`);
    }
  }

  return parts.join('\n');
}

/** A verdict settled by the no-judge substring fallback (`method: 'substring'`,
 *  set in ./judge). Its score is 0 almost regardless of the work done, so it
 *  says nothing about progress. */
function usesSubstringFallback(verdict: Verdict): boolean {
  return verdict.perCriterion.some((c) => c.method === 'substring');
}

/**
 * Early exhaustion: two consecutive non-improvements. True when the two
 * attempts BEFORE `attemptN` both have a verdict scoring ≥ `verdict` (this
 * attempt's). `attempts` is read after this attempt's verdict was persisted, so
 * it includes the current attempt — excluded here by `n`, never compared with
 * itself. A substring-fallback verdict among the three never counts as a
 * plateau. Pinned by __tests__/plateau.test.ts.
 */
export function isPlateau(attempts: GoalAttempt[], attemptN: number, verdict: Verdict): boolean {
  if (usesSubstringFallback(verdict)) return false;
  const prior = attempts.filter((a) => a.n < attemptN).slice(-2);
  if (prior.length < 2) return false;
  return prior.every(
    (a) =>
      a.verdict !== null && !usesSubstringFallback(a.verdict) && a.verdict.score >= verdict.score,
  );
}
