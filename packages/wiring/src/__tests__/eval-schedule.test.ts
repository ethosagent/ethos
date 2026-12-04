import type { EthosConfig } from '@ethosagent/config';
import { nightlySeed } from '@ethosagent/eval-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { nightlySpec, nightlyYieldsToWeekly, weeklySpec } from '../eval-schedule';

// The RunSpecs the `eval-nightly` / `eval-weekly` system jobs run (plan 02 F2,
// D11, D15, D19), and the R22 rule that the weekly run owns its day.

function makeConfig(over: Partial<EthosConfig> = {}): EthosConfig {
  return { provider: 'anthropic', model: 'm', apiKey: 'sk', personality: 'researcher', ...over };
}

// Local-time dates: cron fires in the host's local time, so "today" is local too.
const SUNDAY = new Date(2026, 11, 6, 2, 0, 0); // 2026-12-06 is a Sunday
const MONDAY = new Date(2026, 11, 7, 2, 0, 0);

describe('nightlySpec', () => {
  it('builds the D11 nightly sample from the defaults', () => {
    expect(nightlySpec(makeConfig(), MONDAY)).toEqual({
      suites: ['engineer', 'researcher', 'reviewer'],
      split: 'all',
      attempts: 1,
      sample: {
        perPersonality: 40,
        seed: nightlySeed('2026-12-07'),
      },
      budgetUsd: 3,
      concurrency: 16,
      trigger: 'nightly',
    });
  });

  it('takes suites, sample size, budget and concurrency from evalSuite.*', () => {
    const spec = nightlySpec(
      makeConfig({
        evalSuite: {
          suites: ['engineer'],
          maxConcurrency: 4,
          nightly: { samplePerPersonality: 10, budgetUsd: 1.5 },
        },
      }),
      MONDAY,
    );
    expect(spec.suites).toEqual(['engineer']);
    expect(spec.sample?.perPersonality).toBe(10);
    expect(spec.budgetUsd).toBe(1.5);
    expect(spec.concurrency).toBe(4);
  });

  it('seeds deterministically per date, and differently on another date', () => {
    const a = nightlySpec(makeConfig(), MONDAY).sample?.seed;
    const again = nightlySpec(makeConfig(), new Date(2026, 11, 7, 23, 59)).sample?.seed;
    const other = nightlySpec(makeConfig(), SUNDAY).sample?.seed;
    expect(a).toBe(again);
    expect(a).not.toBe(other);
    expect(a).toBe(nightlySeed('2026-12-07'));
  });
});

describe('weeklySpec', () => {
  it('runs every active task with the weekly attempts and budget, unsampled', () => {
    expect(weeklySpec(makeConfig())).toEqual({
      suites: ['engineer', 'researcher', 'reviewer'],
      split: 'all',
      attempts: 2,
      budgetUsd: 40,
      concurrency: 16,
      trigger: 'weekly',
    });
    const spec = weeklySpec(
      makeConfig({ evalSuite: { maxConcurrency: 2, weekly: { attempts: 3, budgetUsd: 25 } } }),
    );
    expect([spec.attempts, spec.budgetUsd, spec.concurrency]).toEqual([3, 25, 2]);
    expect(spec.sample).toBeUndefined();
  });
});

describe('nightlyYieldsToWeekly (R22)', () => {
  it('yields on the weekly day when weekly is enabled', () => {
    const config = makeConfig({ evalSuite: { weekly: { enabled: true } } });
    expect(nightlyYieldsToWeekly(config, SUNDAY)).toBe(true);
    expect(nightlyYieldsToWeekly(config, MONDAY)).toBe(false);
  });

  it('never yields when weekly is disabled', () => {
    expect(nightlyYieldsToWeekly(makeConfig(), SUNDAY)).toBe(false);
    expect(
      nightlyYieldsToWeekly(makeConfig({ evalSuite: { weekly: { enabled: false } } }), SUNDAY),
    ).toBe(false);
  });

  it('reads the day-of-week field of the configured cron, 7 meaning Sunday too', () => {
    const on = (cron: string) => makeConfig({ evalSuite: { weekly: { enabled: true, cron } } });
    expect(nightlyYieldsToWeekly(on('0 2 * * 1'), MONDAY)).toBe(true);
    expect(nightlyYieldsToWeekly(on('0 2 * * 1'), SUNDAY)).toBe(false);
    expect(nightlyYieldsToWeekly(on('0 2 * * 7'), SUNDAY)).toBe(true);
  });

  it('does not yield when the day-of-week field is not a single 0–7 value', () => {
    const on = (cron: string) => makeConfig({ evalSuite: { weekly: { enabled: true, cron } } });
    for (const cron of ['0 2 * * *', '0 2 * * 0,3', '0 2 * * 0-2', '0 2 * * SUN', '0 2 * * 8']) {
      expect(nightlyYieldsToWeekly(on(cron), SUNDAY), cron).toBe(false);
    }
  });
});

// Cron fires in the host's local time (croner gets no timezone), so the seed
// date and the weekday are LOCAL, not UTC. `process.env.TZ` set at runtime is
// honoured by Node's `Date` (verified: the assertions below fail under UTC).
describe('local time, not UTC', () => {
  const saved = process.env.TZ;
  afterEach(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });

  // 2026-12-06T21:00Z is Sunday in UTC but already Monday 02:30 in Asia/Kolkata.
  const instant = new Date('2026-12-06T21:00:00Z');

  it('seeds from the local date', () => {
    process.env.TZ = 'Asia/Kolkata';
    expect(nightlySpec(makeConfig(), instant).sample?.seed).toBe(nightlySeed('2026-12-07'));
    process.env.TZ = 'UTC';
    expect(nightlySpec(makeConfig(), instant).sample?.seed).toBe(nightlySeed('2026-12-06'));
  });

  it('checks the weekday in local time', () => {
    const config = makeConfig({ evalSuite: { weekly: { enabled: true } } }); // weekly on Sunday
    process.env.TZ = 'Asia/Kolkata';
    expect(nightlyYieldsToWeekly(config, instant)).toBe(false);
    process.env.TZ = 'UTC';
    expect(nightlyYieldsToWeekly(config, instant)).toBe(true);
  });
});
