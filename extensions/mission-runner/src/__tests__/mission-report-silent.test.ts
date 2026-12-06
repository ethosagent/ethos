import { describe, expect, it } from 'vitest';
import { reporterSetup } from './reporter-fixtures';

describe('Tell: silence (D19)', () => {
  it('a no-change day sends nothing and makes no LLM call', async () => {
    const s = await reporterSetup();
    // Day 1: the activation is a state change, so the first report goes out.
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);

    // Day 2: nothing happened.
    s.at(1, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'skipped_empty']);
  });

  it('writes the day marker first, so later ticks of an empty day do nothing more', async () => {
    const s = await reporterSetup();
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(1, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(1, '09:15');
    await s.reporter.maybeReport(s.row(), s.charter);
    // ...even when something happens later the same day: the next report is the next day's.
    s.shipped('Opened PR 1');
    s.at(1, '23:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'skipped_empty']);
    expect(s.turns).toHaveLength(1);

    s.at(2, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(2);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'skipped_empty', 'sent']);
  });

  it('does nothing before the report time', async () => {
    const s = await reporterSetup();
    s.at(0, '08:29');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toEqual([]);
    expect(s.turns).toHaveLength(0);
  });

  it('reads the report time in the charter timezone', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'Asia/Kolkata' } });
    s.at(0, '02:59'); // 08:29 in Kolkata
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toEqual([]);
    s.at(0, '03:01');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toHaveLength(1);
  });

  it('a report without a cadence is never scheduled', async () => {
    const s = await reporterSetup({ cadence: {} });
    s.at(3, '12:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toEqual([]);
  });
});
