import { describe, expect, it } from 'vitest';
import { reporterSetup } from './reporter-fixtures';

describe('Tell: cadence.report on_change (D19)', () => {
  it('composes once for a tick with facts and never for an empty tick', async () => {
    const s = await reporterSetup({ cadence: { report: 'on_change' } });
    s.at(0, '01:00');
    // The activation is a change: first tick reports.
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    expect(s.reports().map((r) => [r.kind, r.state])).toEqual([['fyi', 'sent']]);

    // An empty tick: no LLM call, no send, and no row at all.
    s.at(0, '02:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    expect(s.reports()).toHaveLength(1);

    // A tick with a new fact reports once; the same tick again reports nothing more.
    s.shipped('Opened PR 1');
    s.at(0, '03:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(2);
    expect(s.sent).toHaveLength(2);
    expect(s.reports()).toHaveLength(2);
  });

  it('a report whose facts equal the last sent one is stored skipped_empty and not sent', async () => {
    const s = await reporterSetup({ cadence: { report: 'on_change' } });
    s.at(0, '01:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(0, '02:00');
    s.shipped('Opened PR 1');
    s.at(0, '03:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toHaveLength(2);
    // The same line again in a later period: the report would read the same, so it is not sent.
    s.at(0, '03:30');
    s.shipped('Opened PR 1');
    s.at(0, '04:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(2);
    expect(s.sent).toHaveLength(2);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'sent', 'skipped_empty']);
    // New facts report again.
    s.at(0, '04:30');
    s.shipped('Opened PR 2');
    s.at(0, '05:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toHaveLength(3);
  });

  it('a daily report is never skipped for equal facts', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(1, '08:00');
    s.shipped('Opened PR 1');
    s.at(1, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'sent']);
  });

  it('a runner tick reports an active mission and a failing reporter does not abort the tick', async () => {
    const s = await reporterSetup({ cadence: { report: 'on_change' } });
    s.at(0, '01:00');
    const runner = s.runner({ reporter: s.reporter });
    const first = await runner.tick();
    expect(first.missions.map((m) => m.outcome)).toEqual(['shadow']);
    expect(s.turns).toHaveLength(1);

    const boom = s.runner({
      reporter: {
        plan: async () => {
          throw new Error('report broke');
        },
        run: async () => null,
      },
    });
    const second = await boom.tick();
    expect(second.missions.map((m) => m.outcome)).toEqual(['shadow']);
    expect(s.errors.map(String).join()).toContain('report broke');
  });
});
