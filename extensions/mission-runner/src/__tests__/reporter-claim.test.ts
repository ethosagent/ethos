// Review findings S1-S5 on Tell: report rows are claimed (lease + token) at plan time, a send
// re-checks its claim under the lock, a lost settle leaves no event and still counts an attempt, a
// disposed or hung send never blocks, and a mission that owes no report is not loaded each tick.

import { describe, expect, it, vi } from 'vitest';
import type { ReportLock } from '../tell/reporter';
import { MAX_REPORT_ATTEMPTS, MissionReporter } from '../tell/reporter';
import { OWNER } from './fixtures';
import { HOUR, reporterSetup } from './reporter-fixtures';

const MIN = 60_000;

/** A lock that is free for its first `held` calls and busy after. */
const flaky = (held: number): ReportLock => {
  let n = 0;
  return async (fn) => (++n <= held ? { held: true, value: fn() } : { held: false });
};

const reportEvents = (s: Awaited<ReturnType<typeof reporterSetup>>) =>
  s.view.listEvents('m1').filter((e) => e.kind === 'report');

describe('S1: a report row is claimed once', () => {
  it('two hosts on one db planning the same row: one turn, one send, one event', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = await reporterSetup({
      turn: () =>
        (async function* () {
          await gate;
          yield { type: 'done', text: 'body' };
        })(),
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const jobA = await s.reporter.plan(s.row(), s.charter);
    expect(jobA).not.toBeNull();
    const pA = s.reporter.run(jobA!);
    // Host B: its own reporter (own in-flight set), the same db.
    const sentB: string[] = [];
    const b = new MissionReporter({
      store: s.view,
      audit: s.audit,
      turn: {
        runTurn: () =>
          (async function* () {
            await gate;
            yield { type: 'done', text: 'body B' };
          })(),
      },
      notify: () => async (_t, text) => {
        sentB.push(text);
        return true;
      },
      now: () => new Date(s.clock.ms),
      timeZone: () => 'UTC',
      onError: () => {},
    });
    expect(await b.plan(s.row(), s.charter)).toBeNull();
    release();
    await pA;
    expect(s.sent.length + sentB.length).toBe(1);
    expect(reportEvents(s)).toHaveLength(1);
  });

  it('overlapping ticks in one process: a stale job for a sent row never sends', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    expect(job).not.toBeNull();
    // The next tick plans while the first job is still queued: the lease keeps the row out.
    expect(await s.reporter.plan(s.row(), s.charter)).toBeNull();
    await s.reporter.run(job!);
    expect(s.sent).toHaveLength(1);
    await s.reporter.run(job!);
    expect(s.sent).toHaveLength(1);
    expect(reportEvents(s)).toHaveLength(1);
  });

  it('a stale deliver job whose lease expired and was re-claimed never sends', async () => {
    const s = await reporterSetup({ notify: (_t, n) => Promise.resolve(n > 1) });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter); // body stored, first send failed: composed
    const stale = await s.reporter.plan(s.row(), s.charter);
    expect(stale?.kind).toBe('deliver');
    s.clock.ms += HOUR; // the stale job's lease has long expired
    const fresh = await s.reporter.plan(s.row(), s.charter);
    expect(fresh).not.toBeNull();
    await s.reporter.run(fresh!);
    await s.reporter.run(stale!);
    expect(s.sent).toHaveLength(2); // the failed first send and the fresh one
    expect(s.reports()[0]?.state).toBe('sent');
    expect(reportEvents(s)).toHaveLength(1);
  });
});

describe('S2: the audit event follows a real transition', () => {
  it('a lost settle leaves no event', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    let calls = 0;
    // Between the pre-send check and the settle, another host settles the row.
    const lock: ReportLock = async (fn) => {
      if (++calls === 3) s.view.settleReport(job!.row.id, { state: 'sent', deliveryRef: 'other' });
      return { held: true, value: fn() };
    };
    const done = await s.reporter.run(job!, { lock });
    expect(done).toBeNull();
    expect(reportEvents(s)).toHaveLength(0);
    expect(s.reports()[0]).toMatchObject({ state: 'sent', deliveryRef: 'other' });
  });
});

describe('S3: lost settles are counted and bounded', () => {
  it('sustained lock contention re-sends at most MAX_REPORT_ATTEMPTS times, never inside a lease', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '09:00');
    const first = await s.reporter.plan(s.row(), s.charter);
    // Turn settle and pre-send check get the lock; the outcome settle never does.
    await s.reporter.run(first!, { lock: flaky(2) });
    expect(s.sent).toHaveLength(1);
    expect(s.reports()[0]?.state).toBe('composed');
    for (let tick = 0; tick < 8; tick++) {
      // Inside the lease: not planned again, so not sent again.
      s.clock.ms += MIN;
      expect(await s.reporter.plan(s.row(), s.charter)).toBeNull();
      s.clock.ms += 20 * MIN;
      const job = await s.reporter.plan(s.row(), s.charter);
      if (job !== null) await s.reporter.run(job, { lock: flaky(1) });
    }
    expect(s.sent.length).toBeLessThanOrEqual(MAX_REPORT_ATTEMPTS);
    expect(s.sent).toHaveLength(MAX_REPORT_ATTEMPTS);
    expect(s.reports()[0]?.state).toBe('failed');
    expect(reportEvents(s).map((e) => JSON.parse(e.payloadJson).state)).toEqual(['failed']);
  });
});

describe('S4: dispose and hung sends', () => {
  it('dispose with a hung notify returns, and the lease keeps the row from a re-send', async () => {
    const s = await reporterSetup({ notify: () => new Promise<never>(() => undefined) });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    const dispose = new AbortController();
    setTimeout(() => dispose.abort(), 20);
    await expect(s.reporter.run(job!, { signal: dispose.signal })).resolves.toBeNull();
    expect(s.reports()[0]).toMatchObject({ state: 'composed' });
    s.clock.ms += MIN;
    expect(await s.reporter.plan(s.row(), s.charter)).toBeNull();
  });

  it('a send that outlives its timeout is a failed attempt', async () => {
    const s = await reporterSetup({
      notify: () => new Promise<never>(() => undefined),
      notifyTimeoutMs: 20,
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    await s.reporter.run(job!);
    expect(s.reports()[0]).toMatchObject({ state: 'composed', attempts: 1, claimToken: null });
    expect(String(s.errors.at(-1))).toContain('timed out');
  });

  it('the notify port gets the abort signal', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const s = await reporterSetup({
      notify: () => Promise.resolve(true),
    });
    const probe = new MissionReporter({
      store: s.view,
      audit: s.audit,
      turn: {
        runTurn: () =>
          (async function* () {
            yield { type: 'done', text: 'b' };
          })(),
      },
      notify: () => async (_t, _x, signal) => {
        seen.push(signal);
        return true;
      },
      now: () => new Date(s.clock.ms),
      timeZone: () => 'UTC',
      onError: () => {},
    });
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    await probe.maybeReport(s.row(), s.charter);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it('flushReports starts no job once the signal has aborted', async () => {
    const s = await reporterSetup();
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const run = vi.fn(async () => null);
    const runner = s.runner({ reporter: { plan: (m, c) => s.reporter.plan(m, c), run } });
    await runner.tick({ deferReports: true });
    const ctl = new AbortController();
    ctl.abort();
    await runner.flushReports({ signal: ctl.signal });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('S5: a mission that owes nothing is not loaded', () => {
  it('a stopped mission with nothing new skips charters.load; a new state change loads it', async () => {
    const s = await reporterSetup();
    s.at(0, '10:00');
    s.machine.transition('m1', { state: 'stopped' }, OWNER.id);
    const load = vi.fn((id: string) => s.service.load(id));
    const runner = s.runner({
      reporter: s.reporter,
      charters: { revalidate: (...a) => s.service.revalidate(...a), load },
    });
    s.at(0, '10:05');
    await runner.tick();
    expect(load).toHaveBeenCalledTimes(1); // the stop is owed one report
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
    for (const t of ['10:10', '10:20', '11:00']) {
      s.at(0, t);
      await runner.tick();
    }
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('final reports and the day', () => {
  it('a final report does not satisfy the day report: pause 07:00, resume 07:30, report 08:30', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    s.shipped('Opened PR 1');
    s.at(0, '07:00');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    s.at(0, '07:05');
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.reports().map((r) => [r.kind, r.state])).toEqual([['fyi', 'sent']]);
    s.at(0, '07:30');
    s.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: s.row().charterSha256 },
      OWNER.id,
    );
    s.shipped('Opened PR 2');
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.kind)).toEqual(['fyi', 'daily']);
    expect(s.sent).toHaveLength(2);
  });
});

describe('a turn finished after a stop', () => {
  it('drops its body; the final report covers the period', async () => {
    let stop: (() => void) | undefined;
    const s = await reporterSetup({
      turn: () =>
        (async function* () {
          stop?.();
          yield { type: 'done', text: 'daily body' };
        })(),
    });
    stop = () => {
      s.clock.ms += 5 * MIN;
      s.machine.transition('m1', { state: 'stopped' }, OWNER.id);
    };
    s.shipped('Opened PR 1');
    s.at(0, '08:31');
    const job = await s.reporter.plan(s.row(), s.charter);
    const done = await s.reporter.run(job!);
    stop = undefined;
    expect(done).toMatchObject({ state: 'failed' });
    expect(s.sent).toHaveLength(0);
    expect(reportEvents(s).map((e) => JSON.parse(e.payloadJson).reason)).toEqual([
      'superseded_by_final_report',
    ]);
    s.clock.ms += 5 * MIN;
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.sent).toHaveLength(1);
    expect(s.turns.at(-1)?.text).toContain('Opened PR 1');
    expect(s.turns.at(-1)?.text).toContain('now stopped');
  });
});
