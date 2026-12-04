// The RunSpecs the scheduled eval jobs run (plan 02 F2; D11, D15, D19), and the
// R22 rule that the weekly run owns its day. Pure: config and a date in, a spec
// out. The `eval-nightly` / `eval-weekly` handlers in apps/ethos call these;
// pinned by `__tests__/eval-schedule.test.ts`.

import { createHash } from 'node:crypto';
import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import type { RunSpec } from '@ethosagent/eval-harness';

/**
 * `YYYY-MM-DD` of `date` in LOCAL time. Cron fires in the host's local time
 * (croner gets no timezone, `CronScheduler` in extensions/cron/src/index.ts),
 * so the date a 02:00 run belongs to is the local one, not the UTC one.
 */
function localIsoDate(date: Date): string {
  const y = String(date.getFullYear()).padStart(4, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** D11: `sampleSeed = sha256(ISO date)` — one draw per day, reproducible. */
export function evalSampleSeed(today: Date): string {
  return createHash('sha256').update(localIsoDate(today)).digest('hex');
}

/** The nightly stratified sample (D11): every configured suite, both splits, 1 attempt. */
export function nightlySpec(config: Pick<EthosConfig, 'evalSuite'>, today: Date): RunSpec {
  const s = resolveEvalSuite(config);
  return {
    suites: s.suites,
    split: 'all',
    attempts: 1,
    sample: { perPersonality: s.nightly.samplePerPersonality, seed: evalSampleSeed(today) },
    budgetUsd: s.nightly.budgetUsd,
    concurrency: s.maxConcurrency,
    trigger: 'nightly',
  };
}

/** The weekly full run (D11): every active task, `weekly.attempts` attempts, no sample. */
export function weeklySpec(config: Pick<EthosConfig, 'evalSuite'>): RunSpec {
  const s = resolveEvalSuite(config);
  return {
    suites: s.suites,
    split: 'all',
    attempts: s.weekly.attempts,
    budgetUsd: s.weekly.budgetUsd,
    concurrency: s.maxConcurrency,
    trigger: 'weekly',
  };
}

/**
 * R22: the nightly job skips the day the weekly run fires, because one cron
 * string cannot say "daily except Sunday" portably. Skips only when weekly is
 * enabled AND the weekly cron's day-of-week field (the 5th) is a single value
 * 0–7 (0 and 7 are Sunday) equal to `today`'s local weekday. Any other field —
 * `*`, a list, a range, a step, a name like `SUN` — never skips: the nightly
 * then runs on the weekly day too, which costs a nightly budget but loses no
 * data. A limitation, not a guess at what the operator meant.
 */
export function nightlyYieldsToWeekly(
  config: Pick<EthosConfig, 'evalSuite'>,
  today: Date,
): boolean {
  const { weekly } = resolveEvalSuite(config);
  if (!weekly.enabled) return false;
  const dow = weekly.cron.trim().split(/\s+/)[4];
  if (dow === undefined || !/^[0-7]$/.test(dow)) return false;
  return Number(dow) % 7 === today.getDay();
}
