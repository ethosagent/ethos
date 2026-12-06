// Number and time formats for the Suites tab, matching what `ethos eval
// trend|compare` and `ethos status` print (apps/ethos/src/commands/eval-suite.ts),
// so a number reads the same in the terminal and the browser.

/** 0.8 → "80.0%". */
export function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

/** [0.7, 0.9] → "70.0–90.0%". */
export function ciText(ci: readonly [number, number]): string {
  return `${(ci[0] * 100).toFixed(1)}–${pct(ci[1])}`;
}

/** Points with a true minus sign: −0.12 → "−12.0". */
export function signedPts(x: number): string {
  return `${x < 0 ? '−' : '+'}${Math.abs(x * 100).toFixed(1)}`;
}

/** Milliseconds since → "3h ago". */
export function ageText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Epoch ms → "12-01 02:00" (UTC, as the CLI's trend prints it). */
export function runTimeLabel(ms: number): string {
  return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
}

/** 2.5 → "$2.50", as the run dialog and the progress panel show spend. */
export function usd(x: number): string {
  return `$${x.toFixed(2)}`;
}

/**
 * A public suite's attempts are graded in one batch after the agent pool is done (plan 02b D7), so
 * `completed` stalls below `planned` until it ends. `gradingAttempts` is wiring's `onGrading`.
 */
export function gradingText(gradingAttempts: number | null | undefined): string | null {
  if (gradingAttempts === null || gradingAttempts === undefined) return null;
  return `grading ${gradingAttempts} attempt${gradingAttempts === 1 ? '' : 's'}`;
}
