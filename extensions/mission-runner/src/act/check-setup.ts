import { redactString } from '@ethosagent/safety-redact';
import { oneLine } from '../think/model-text';
import type { DiagnoseReads } from './diagnose-evidence';

// A failing check whose own setup failed before its tests ran: the check sandbox runs as a non-root user, so a
// drafted step that needs root (`playwright install --with-deps`, `sudo`, `apt-get`) fails there whatever the code
// does (live mission auth-flow-local, verify goal g_5fc84b9377b24b38: "su: Authentication failure"). Such a failure
// is the check's, not the code's: the diagnosis (`classifyFailure`, rule `CHECK_SETUP_RULE`) redrafts the checks
// instead of writing fix items or a fix-the-code retry. Pattern-based and narrow: only the refusals below, and
// never when the same output shows tests that ran and failed. Pinned by `__tests__/check-setup.test.ts`.

/** The diagnosis rule of a check whose own setup failed. */
export const CHECK_SETUP_RULE = 'check_setup_failed';
/** Redrafts an item gets for a check setup failure before the diagnosis blocks instead. */
export const CHECK_SETUP_REDRAFTS = 2;

/** Root-only setup refused in the non-root sandbox. */
const SETUP_FAILED: readonly RegExp[] = [
  /su: Authentication failure/i,
  /Switching to root user to install dependencies/i,
  /Failed to install browsers/i,
  /\bsudo: (?:a (?:terminal|password) is required|\S+ is not in the sudoers|unable to|not found|command not found)/i,
  /\bE: Could not open lock file/i,
  /\bE: Unable to acquire the dpkg frontend lock/i,
  /\bare you root\?/i,
];
/** Refusals of `playwright install --with-deps`, which goal-verifier's `dropRootOnlySetup` now rewrites. */
const LINT_CATCHES =
  /--with-deps|Switching to root user to install dependencies|Failed to install browsers|su: Authentication failure/i;
/** Tests that ran and failed (the same words as diagnose.ts `OUTPUT_SHOWS_FAILURES`): then the code is in question. */
const TESTS_FAILED =
  /\bfail(?:ed|ures?)?\b\W{0,3}[1-9]\d*|\b[1-9]\d*\s+(?:failed|failing)\b|\bnot ok\b/i;

/** What a check setup failure showed: the line that matched, and whether the drafted-check lint covers it. */
export interface CheckSetup {
  line: string;
  /** The refusal is one the drafted-check lint now prevents: a draft Ethos should have fixed (`ethos_bug`). */
  lintable: boolean;
}

/**
 * The first setup refusal in `texts` (failing-check gaps or output, already redacted), or undefined. A text whose
 * output (every line after the first, which is the check's own description) shows failed tests is skipped.
 */
export function checkSetupFailure(texts: readonly string[]): CheckSetup | undefined {
  for (const text of texts) {
    if (TESTS_FAILED.test(text.split('\n').slice(1).join('\n'))) continue;
    for (const pattern of SETUP_FAILED) {
      const m = pattern.exec(text);
      if (m === null) continue;
      const start = text.lastIndexOf('\n', m.index) + 1;
      const end = text.indexOf('\n', m.index);
      const line = text.slice(start, end < 0 ? undefined : end);
      return { line: oneLine(line, 200), lintable: LINT_CATCHES.test(text) };
    }
  }
  return undefined;
}

/**
 * The setup failure of goal `goalId`'s newest judged verdict: each failing check's gap and evidence, unclipped (a
 * stored diagnosis keeps only `GAP_MAX` of a gap, which cuts the output tail where the refusal is), redacted with
 * the mission's patterns. Read only.
 */
export function checkSetupOf(
  reads: Pick<DiagnoseReads, 'attempts'>,
  goalId: string,
  redactPatterns?: string[],
): CheckSetup | undefined {
  const verdict = [...(reads.attempts?.(goalId) ?? [])]
    .reverse()
    .find((a) => a.verdict !== null)?.verdict;
  const texts = (verdict?.perCriterion ?? [])
    .filter((c) => c.pass === false || c.status === 'fail')
    .flatMap((c) => [c.gap ?? '', c.evidence ?? ''])
    .map((t) => redactString(t, redactPatterns));
  return checkSetupFailure(texts);
}

/** The "## Checks" note a fresh goal gets after a check setup failure (`buildGoalBrief`); `line` is what failed. */
export const checkSetupNote = (line: string): string =>
  `The last checks failed in their own setup before any test ran (${line}). The check sandbox runs without root, and the Playwright image already has the browsers' system dependencies: draft the checks again without \`sudo\`, \`su\`, \`apt-get\` or \`playwright install --with-deps\` (\`npx playwright install chromium\` is enough), with at least one executable test check.`;
