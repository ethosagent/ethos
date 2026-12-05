// The RunSpecs the scheduled eval jobs run (plan 02 F2; D11, D15, D19), the
// R22 rule that the weekly run owns its day, and the spec of an operator-started
// run (`ethos eval suite run`, the web `evalSuite.start`). Pure: config and
// input in, a spec out. Pinned by `__tests__/eval-schedule.test.ts`.

import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import { nightlySeed, type RunSpec, SWEBENCH_VERIFIED } from '@ethosagent/eval-harness';
import { EthosError } from '@ethosagent/types';
import { isPublicSuiteId } from './eval-public-suites';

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

/** D5: a public suite has its own schedule and budget, so the nightly and weekly runs skip it. */
function scheduledSuites(suites: readonly string[]): string[] {
  return suites.filter((id) => !isPublicSuiteId(id));
}

/** The nightly stratified sample (D11): every configured suite, both splits, 1 attempt. */
export function nightlySpec(config: Pick<EthosConfig, 'evalSuite'>, today: Date): RunSpec {
  const s = resolveEvalSuite(config);
  return {
    suites: scheduledSuites(s.suites),
    split: 'all',
    attempts: 1,
    sample: {
      perPersonality: s.nightly.samplePerPersonality,
      seed: nightlySeed(localIsoDate(today)),
    },
    budgetUsd: s.nightly.budgetUsd,
    concurrency: s.maxConcurrency,
    trigger: 'nightly',
  };
}

/** The weekly full run (D11): every active task, `weekly.attempts` attempts, no sample. */
export function weeklySpec(config: Pick<EthosConfig, 'evalSuite'>): RunSpec {
  const s = resolveEvalSuite(config);
  return {
    suites: scheduledSuites(s.suites),
    split: 'all',
    attempts: s.weekly.attempts,
    budgetUsd: s.weekly.budgetUsd,
    concurrency: s.maxConcurrency,
    trigger: 'weekly',
  };
}

/** The fixed draw seed of the monthly public run: the same instances every month, so months compare. */
export const PUBLIC_MONTHLY_SEED = 'swebench-verified-monthly-v1';

/** The concurrency ceiling of a monthly public run (each attempt grades in a Docker container). */
const PUBLIC_MONTHLY_CONCURRENCY = 4;

/**
 * The monthly SWE-bench Verified run (plan 02b D11): one attempt, the fixed
 * sample (`sample: 0` means every imported instance, so no sample), the public
 * budget, `monthly` trigger. Pure; pinned by `__tests__/eval-schedule.test.ts`.
 */
export function publicMonthlySpec(config: Pick<EthosConfig, 'evalSuite'>): RunSpec {
  const s = resolveEvalSuite(config);
  const swe = s.public.swebenchVerified;
  return {
    suites: [SWEBENCH_VERIFIED.suiteId],
    split: 'all',
    attempts: 1,
    ...(swe.sample > 0
      ? { sample: { perPersonality: swe.sample, seed: PUBLIC_MONTHLY_SEED } }
      : {}),
    budgetUsd: swe.budgetUsd,
    concurrency: Math.min(PUBLIC_MONTHLY_CONCURRENCY, s.maxConcurrency),
    trigger: 'monthly',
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

/** The `sample` draw's seed for an operator-started run: fixed, so two runs with the same N draw the same tasks. */
export const AD_HOC_SAMPLE_SEED = 'ethos-eval-cli-v1';

/** D19: the local default concurrency, capped by `evalSuite.maxConcurrency`. */
const AD_HOC_CONCURRENCY = 4;

/** What an operator-started run uses for each option it is not given (D20). */
export interface AdHocSuiteDefaults {
  /** What `all` names: `evalSuite.suites` (U19). */
  suites: string[];
  split: RunSpec['split'];
  attempts: number;
  /** `evalSuite.nightly.budgetUsd`. */
  budgetUsd: number;
  /** `min(4, evalSuite.maxConcurrency)`. */
  concurrency: number;
  /** The runner's cap on any concurrency asked for (D19). */
  maxConcurrency: number;
  sampleSeed: string;
}

export function adHocSuiteDefaults(config: Pick<EthosConfig, 'evalSuite'>): AdHocSuiteDefaults {
  const s = resolveEvalSuite(config);
  return {
    suites: s.suites,
    split: 'all',
    attempts: 1,
    budgetUsd: s.nightly.budgetUsd,
    concurrency: Math.min(AD_HOC_CONCURRENCY, s.maxConcurrency),
    maxConcurrency: s.maxConcurrency,
    sampleSeed: AD_HOC_SAMPLE_SEED,
  };
}

/** An operator-started run: absent options take `adHocSuiteDefaults`. Values are validated by the caller's parser. */
export interface AdHocSuiteRunInput {
  /** Suite ids, or `all` (= `evalSuite.suites`). */
  suites: readonly string[] | 'all';
  split?: RunSpec['split'];
  /** Tasks per personality, drawn with `AD_HOC_SAMPLE_SEED`. */
  sample?: number;
  attempts?: number;
  budgetUsd?: number;
  concurrency?: number;
  modelOverride?: string;
  tierOverride?: RunSpec['tierOverride'];
  /** `cli` for `ethos eval suite run`, `api` for the web; neither raises an alert row (R17). */
  trigger: 'cli' | 'api';
}

/** The one spec builder behind `ethos eval suite run` and the web `evalSuite.start`. */
export function adHocSuiteSpec(
  config: Pick<EthosConfig, 'evalSuite'>,
  input: AdHocSuiteRunInput,
): RunSpec {
  const d = adHocSuiteDefaults(config);
  const suites = input.suites === 'all' ? d.suites : [...new Set(input.suites)];
  if (suites.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause:
        input.suites === 'all'
          ? 'evalSuite.suites is empty, so "all" names no suite'
          : 'the run names no suite',
      action: 'Name the suites to run.',
    });
  }
  return {
    suites,
    split: input.split ?? d.split,
    ...(input.sample !== undefined
      ? { sample: { perPersonality: input.sample, seed: d.sampleSeed } }
      : {}),
    attempts: input.attempts ?? d.attempts,
    budgetUsd: input.budgetUsd ?? d.budgetUsd,
    concurrency: input.concurrency ?? d.concurrency,
    ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
    ...(input.tierOverride !== undefined ? { tierOverride: input.tierOverride } : {}),
    trigger: input.trigger,
  };
}
