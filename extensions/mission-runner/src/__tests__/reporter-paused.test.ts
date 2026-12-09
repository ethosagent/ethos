// Review S4/N7 and the digest_time default: reports for paused, stopped and ended missions; on_change
// rows are not the day's HH:MM report; a linked initiative's digest time stands in for cadence.report.

import { describe, expect, it } from 'vitest';
import { OWNER } from './fixtures';
import { reporterSetup } from './reporter-fixtures';

describe('Tell: paused, stopped and ended missions', () => {
  it('a pause is reported once on the next tick, outside the cadence', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    // The day's report is done; later in the day the owner pauses.
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toHaveLength(1);
    s.at(0, '14:00');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'charter_invalid', message: 'charter is bad' } },
      'system',
    );
    s.at(0, '14:05');
    const runner = s.runner({ reporter: s.reporter });
    await runner.tick();
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'sent']);
    expect(s.turns.at(-1)?.text).toContain('now paused');
    // Reported once: another tick finds nothing new.
    s.at(0, '14:30');
    await runner.tick();
    expect(s.reports()).toHaveLength(2);
  });

  it('an owner pause sends no final report, and is marked so it is not looked at again', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(0, '14:00');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    s.at(0, '14:05');
    const runner = s.runner({ reporter: s.reporter });
    await runner.tick();
    expect(s.turns).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'skipped_empty']);
    s.at(0, '14:30');
    await runner.tick();
    expect(s.reports()).toHaveLength(2);
  });

  it('an owner pause with something shipped in the period still reports it', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(0, '13:00');
    s.shipped('Opened PR 2');
    s.at(0, '14:00');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    s.at(0, '14:05');
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'sent']);
    expect(s.turns.at(-1)?.text).toContain('Opened PR 2');
  });

  it('a stop is reported on the next tick', async () => {
    const s = await reporterSetup();
    s.at(0, '10:00');
    s.machine.transition('m1', { state: 'stopped' }, OWNER.id);
    s.at(0, '10:05');
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]?.text).toContain('now stopped');
    expect(s.sent).toHaveLength(1);
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
  });

  it('a pending report of a paused mission is still delivered', async () => {
    const s = await reporterSetup({ notify: async (_t, n) => n > 1 });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['composed']);
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    s.at(0, '08:40');
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.sent[1]?.text).toBe(s.sent[0]?.text);
    expect(s.reports()[0]?.state).toBe('sent');
  });

  it('a tampered charter names no channel: the report goes to local only', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '09:00'); // after the mission row, so the pause counts as a move
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    // Rewrite the file behind the service's back: its SHA-256 no longer equals the row's.
    const path = s.row().charterPath;
    const text = (await s.storage.read(path)) ?? '';
    await s.storage.write(path, text.replace('telegram:42', 'telegram:999'));
    expect(await s.service.load('m1')).toBeNull();
    s.at(0, '10:00');
    await s.runner({ reporter: s.reporter }).tick();
    // The owner still hears about the pause, but nothing leaves the machine.
    expect(s.sent).toEqual([]);
    expect(s.reports().map((r) => [r.state, r.deliveryRef])).toEqual([['sent', 'local']]);
    expect(s.errors.map((e) => (e instanceof Error ? e.message : ''))).toEqual([
      expect.stringContaining('report_charter_unavailable: m1 (paused)'),
    ]);
  });
});

describe('Tell: report kinds and the default time', () => {
  it('an on_change row does not count as the day HH:MM report', async () => {
    const s = await reporterSetup({ cadence: { report: 'on_change' } });
    s.shipped('Opened PR 1');
    s.at(0, '07:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.kind)).toEqual(['fyi']);
    const daily = { ...s.charter, cadence: { report: '08:30', timezone: 'UTC' } };
    s.shipped('Opened PR 2');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), daily);
    expect(s.reports().map((r) => r.kind)).toEqual(['fyi', 'daily']);
  });

  it('uses the linked initiative digest time when cadence.report is absent', async () => {
    const asked: string[] = [];
    const s = await reporterSetup({
      defaultReportTime: async (id) => {
        asked.push(id);
        return '09:00';
      },
    });
    s.shipped('Opened PR 1');
    const noCadence = { ...s.charter, cadence: { timezone: 'UTC' } };
    s.at(0, '08:45');
    await s.reporter.maybeReport(s.row(), noCadence);
    expect(s.reports()).toHaveLength(0);
    s.at(0, '09:01');
    await s.reporter.maybeReport(s.row(), noCadence);
    expect(asked).toContain('m1');
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
  });

  it('with no cadence.report and no digest time there is no scheduled report', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '12:00');
    await s.reporter.maybeReport(s.row(), { ...s.charter, cadence: { timezone: 'UTC' } });
    expect(s.reports()).toHaveLength(0);
  });

  it('an unreadable charter reports to local only, and says so once per process', async () => {
    const s = await reporterSetup({
      channel: 'telegram:42',
      events: (n) =>
        n === 1 ? [{ type: 'error', error: 'model down' }] : [{ type: 'done', text: 'Stopped.' }],
    });
    s.shipped('Opened PR 1');
    s.at(0, '10:00');
    s.machine.transition('m1', { state: 'stopped' }, OWNER.id);
    // Tamper: the file no longer matches the row, so `load` returns null.
    await s.storage.writeAtomic('/home/.ethos/missions/m1/charter.yaml', 'id: m1\n# edited\n');
    const runner = s.runner({ reporter: s.reporter, charters: s.service });
    s.at(0, '10:05');
    await runner.tick(); // the first turn fails, so the row waits
    await runner.tick(); // the second composes and delivers
    expect(s.sent).toEqual([]); // nothing went to the external channel
    expect(s.reports().map((r) => [r.state, r.deliveryRef, r.ownerChannel])).toEqual([
      ['sent', 'local', 'local'],
    ]);
    const unavailable = s.errors.filter((e) => String(e).includes('report_charter_unavailable'));
    expect(unavailable).toHaveLength(1);
  });
});
