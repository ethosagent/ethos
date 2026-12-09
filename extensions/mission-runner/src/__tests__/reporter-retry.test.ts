// plan missions Task 1.8 (D19), review S2/N1/N5: retries re-render the stored facts in a fresh
// session, count attempts, and settle `failed` after MAX_REPORT_ATTEMPTS.

import { describe, expect, it } from 'vitest';
import { MAX_REPORT_ATTEMPTS } from '../tell/reporter';
import { reporterSetup } from './reporter-fixtures';

const fails = (n: number, body = 'Recovered.') =>
  n <= 2
    ? [
        { type: 'error', error: 'provider down', code: 'llm' },
        { type: 'done', text: '' },
      ]
    : [{ type: 'done', text: body }];

describe('Tell: report retries', () => {
  it('a retry re-renders the stored facts: same hash and period, fresh session per attempt', async () => {
    const s = await reporterSetup({ events: fails });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    const first = s.reports()[0];
    // New facts arrive between the attempts; the row must not pick them up.
    s.shipped('Opened PR 2');
    s.at(0, '09:10');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(0, '09:20');
    await s.reporter.maybeReport(s.row(), s.charter);
    const [row] = s.reports();
    expect(s.reports()).toHaveLength(1);
    expect(row).toMatchObject({
      state: 'sent',
      factsSha256: first?.factsSha256,
      periodEnd: first?.periodEnd,
    });
    expect(s.turns.map((t) => t.sessionKey)).toEqual([
      `mission:m1:report:${row?.id}:a1`,
      `mission:m1:report:${row?.id}:a2`,
      `mission:m1:report:${row?.id}:a3`,
    ]);
    expect(s.turns[2]?.text).toContain('Opened PR 1');
    expect(s.turns[2]?.text).not.toContain('Opened PR 2');
    // A body composed resets the count to the send's own first (claimed) attempt.
    expect(row?.attempts).toBe(1);
  });

  it(`${MAX_REPORT_ATTEMPTS} failed turns settle the row failed; no more turns, and the next day reports`, async () => {
    const s = await reporterSetup({ events: (n) => (n <= 3 ? fails(1) : fails(3, 'Day two.')) });
    s.shipped('Opened PR 1');
    for (const hhmm of ['08:31', '08:40', '08:50', '09:00', '09:10']) {
      s.at(0, hhmm);
      await s.reporter.maybeReport(s.row(), s.charter);
    }
    expect(s.turns).toHaveLength(MAX_REPORT_ATTEMPTS);
    expect(s.reports().map((r) => [r.state, r.attempts])).toEqual([['failed', 3]]);
    const events = s.store.listEvents('m1').filter((e) => e.kind === 'report');
    expect(JSON.parse(events.at(-1)?.payloadJson ?? '{}')).toMatchObject({ state: 'failed' });

    // The final row does not hide the next period, and that report covers the failed one's facts.
    s.shipped('Opened PR 2');
    s.at(1, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['failed', 'sent']);
    expect(s.turns.at(-1)?.text).toContain('Opened PR 1');
    expect(s.turns.at(-1)?.text).toContain('Opened PR 2');
  });

  it('a send that returns false three times settles the row failed', async () => {
    const s = await reporterSetup({ notify: async () => false });
    s.shipped('Opened PR 1');
    for (const hhmm of ['08:31', '08:40', '08:50', '09:00']) {
      s.at(0, hhmm);
      await s.reporter.maybeReport(s.row(), s.charter);
    }
    expect(s.sent).toHaveLength(MAX_REPORT_ATTEMPTS);
    expect(s.turns).toHaveLength(1);
    expect(s.reports().map((r) => [r.state, r.attempts])).toEqual([['failed', 3]]);
  });

  it('a tool_start fails the turn: an attempt, and no body stored', async () => {
    const s = await reporterSetup({
      events: () => [
        { type: 'tool_start', toolName: 'send_message' },
        { type: 'done', text: 'Sent it for you.' },
      ],
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toEqual([]);
    expect(s.reports().map((r) => [r.state, r.bodyMd, r.attempts])).toEqual([
      ['composed', null, 1],
    ]);
    expect(String(s.errors[0])).toContain('tool_start send_message');
  });

  it('a timed-out turn counts as a failed attempt', async () => {
    const s = await reporterSetup({
      turnTimeoutMs: 20,
      turn: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
      }),
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => [r.state, r.bodyMd, r.attempts])).toEqual([
      ['composed', null, 1],
    ]);
    expect(String(s.errors[0])).toContain('turn_timeout');
  });

  it('a disposal abort is not a failed attempt', async () => {
    const dispose = new AbortController();
    const s = await reporterSetup({
      turn: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            queueMicrotask(() => dispose.abort());
            return new Promise<never>(() => undefined);
          },
        }),
      }),
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    if (job === null) throw new Error('expected a job');
    await s.reporter.run(job, { signal: dispose.signal });
    expect(s.reports().map((r) => [r.state, r.attempts])).toEqual([['composed', 0]]);
  });

  it('a delivered report is sent at-least-once: a busy lock after the send leaves it composed to re-send', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    if (job === null) throw new Error('expected a job');
    // The lock is free for the body settle and the pre-send check, busy for the outcome settle.
    let calls = 0;
    await s.reporter.run(job, {
      lock: async (fn) => (++calls <= 2 ? { held: true, value: fn() } : { held: false }),
    });
    expect(s.sent).toHaveLength(1);
    expect(s.reports().map((r) => r.state)).toEqual(['composed']);
    // The lease still holds the row: the next tick does not re-send it.
    s.at(0, '08:32');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toHaveLength(1);
    // Past the lease it may be sent again.
    s.at(0, '08:50');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toHaveLength(2);
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
  });
});
