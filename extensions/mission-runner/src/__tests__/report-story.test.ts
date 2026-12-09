// Owner feedback from a live run: the first report said "Nothing was built or shipped, spend $0.00"
// while the mission had locked v0, ran a plan turn that cost money and had the plan rejected. Every
// report now says what happened, what the mission did, what went wrong and what it spent.
// Enforcers: `collectMissionFacts` (versions, thinking, planItems, blocked, observations, spend from
// the budget's settle events), `missionReportIsEmpty`, `renderMissionFacts` (the five sections).

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { blockedCopy } from '../tell/blocked';
import {
  collectMissionFacts,
  type MissionReportFacts,
  missionFactsKey,
  missionReportIsEmpty,
  parseMissionFacts,
  renderMissionFacts,
} from '../tell/facts';
import { OWNER } from './fixtures';
import { reporterSetup } from './reporter-fixtures';

let n = 0;
const ev = (
  kind: string,
  at: string,
  payload: Record<string, unknown>,
  over: { actor?: string; refId?: string | null } = {},
): MissionEvent =>
  ({
    id: `e${++n}`,
    missionId: 'm1',
    kind,
    at,
    actor: over.actor ?? 'system',
    refId: over.refId ?? null,
    payloadJson: JSON.stringify(payload),
  }) as unknown as MissionEvent;

const AUTO = { actor: 'mission:auto', refId: 'v0' };
const fyi = (at: string, payload: Record<string, unknown>, refId?: string) =>
  ev('fyi', at, payload, refId === undefined ? {} : { refId });
const block = (at: string, code: 'budget_exhausted' | 'no_progress', cleared: boolean) =>
  ev('blocked', at, { code, cleared, ...(cleared ? {} : blockedCopy(code, 'm1')) });

const SINCE = '2026-12-08T04:00:00.000Z';
const UNTIL = '2026-12-08T05:30:00.000Z';

function factsFor(events: MissionEvent[], backlog: Array<{ id: string; title: string }> = []) {
  const store = {
    getMission: () => ({ id: 'm1', title: 'Habit', state: 'active' }),
    listEvents: () => events,
    listActions: () => [],
    listBacklog: (_id: string, status?: string) => (status === undefined ? backlog : []),
  };
  const f = collectMissionFacts(store as never, 'm1', SINCE, UNTIL);
  if (f === null) throw new Error('no facts');
  return f;
}

const liveCase = () => [
  ev('version_scoped', '2026-12-08T05:00:10.000Z', { version_id: 'v0', by: 'activation' }, AUTO),
  ev('version_locked', '2026-12-08T05:00:11.000Z', { version_id: 'v0', by: 'activation' }, AUTO),
  fyi('2026-12-08T05:00:12.000Z', { code: 'budget_reserved', usd: 0.5 }),
  fyi(
    '2026-12-08T05:00:18.000Z',
    { code: 'plan_attempt', plan_attempt: 'abc', outcome: 'unparseable', version_id: 'v0' },
    'v0',
  ),
  fyi('2026-12-08T05:00:19.000Z', { code: 'budget_spent', spentUsd: 0.024, reservedUsd: 0.5 }),
];

describe('report facts: the live case', () => {
  it('a locked version, a rejected plan and think spend are all facts, with real spend', () => {
    const f = factsFor(liveCase());
    expect(f.versions).toEqual(['v0 locked automatically from your activation']);
    expect(f.thinking.join(' ')).toMatch(/plan for v0 was rejected/i);
    expect(f.observations.join(' ')).toMatch(/Planning v0 did not work/);
    expect(f.spendUsd).toBe(0.02);
    expect(missionReportIsEmpty(f)).toBe(false);
  });

  it('plan items written are listed by title, and counted in the thinking line', () => {
    const plan = { sourceKind: 'plan', sourceRef: 'v0' };
    const risk = { version_id: 'v1', risks: [{ id: 'r1', text: 'x', checkIds: [] }], checks: [] };
    const f = factsFor(
      [
        ev('backlog_item', '2026-12-08T05:01:00.000Z', plan, { refId: 'i1' }),
        ev('backlog_item', '2026-12-08T05:01:00.000Z', plan, { refId: 'i2' }),
        ev('premortem', '2026-12-08T05:00:30.000Z', risk, { refId: 'v1' }),
      ],
      [
        { id: 'i1', title: 'Add login' },
        { id: 'i2', title: 'Add tests' },
      ],
    );
    expect(f.thinking).toContain('planned v0: 2 items');
    expect(f.thinking).toContain('risk check for v1: 1 risk');
    expect(f.planItems).toEqual(['Add login', 'Add tests']);
  });

  it('spend is the budget settles, never action costs on top of them', () => {
    const store = {
      getMission: () => ({ id: 'm1', title: 'Habit', state: 'active' }),
      listEvents: () => [
        fyi('2026-12-08T05:00:19.000Z', { code: 'budget_spent', spentUsd: 1 }),
        fyi('2026-12-08T05:00:20.000Z', { code: 'budget_overspent', spentUsd: 0.5 }),
        fyi('2026-12-08T05:00:21.000Z', { code: 'budget_reserved', usd: 9 }),
      ],
      listActions: () => [
        { finishedAt: '2026-12-08T05:00:19.000Z', costUsd: 1, reservationId: 'r1' },
        { finishedAt: '2026-12-08T05:00:19.000Z', costUsd: 0.25, reservationId: null },
      ],
      listBacklog: () => [],
    };
    expect(collectMissionFacts(store as never, 'm1', SINCE, UNTIL)?.spendUsd).toBe(1.75);
  });
});

describe('report facts: blocked, failures and version moves', () => {
  it('an open blocked reason appears with its fix; a cleared one reads as resolved', () => {
    const f = factsFor([
      block('2026-12-08T05:02:00.000Z', 'budget_exhausted', false),
      block('2026-12-08T05:03:00.000Z', 'no_progress', false),
      block('2026-12-08T05:04:00.000Z', 'no_progress', true),
    ]);
    expect(f.blocked).toEqual([blockedCopy('budget_exhausted', 'm1')]);
    expect(f.observations.join(' ')).toContain('Resolved');
    expect(missionReportIsEmpty(f)).toBe(false);
  });

  it('a goal parked for its checks is told in Observations, with why', () => {
    const f = factsFor([
      fyi('2026-12-08T05:05:00.000Z', {
        code: 'goal_awaiting_approval',
        reason_code: 'no_draft',
        goal_id: 'g1',
      }),
      fyi('2026-12-08T05:05:30.000Z', {
        code: 'goal_awaiting_approval',
        reason_code: 'weak_spec',
        goal_id: 'g2',
      }),
    ]);
    const text = f.observations.join(' ');
    expect(text).toMatch(/g1.*no checks/i);
    expect(text).toMatch(/g2.*only weak checks/i);
    expect(missionReportIsEmpty(f)).toBe(false);
  });

  it('a goal that needs a review is told once with its reason', () => {
    const f = factsFor([
      fyi('2026-12-08T05:05:00.000Z', {
        code: 'goal_needs_review',
        goal_id: 'g1',
        reason: 'lock_violation: tests/a.test.ts changed',
      }),
    ]);
    expect(f.observations).toEqual([
      'Goal g1 needs a review: "lock_violation: tests/a.test.ts changed".',
    ]);
    expect(missionReportIsEmpty(f)).toBe(false);
  });

  it('land_blocked, a refused spend and a finished version are told', () => {
    const f = factsFor([
      fyi('2026-12-08T05:05:00.000Z', { code: 'land_blocked', title: 'Could not land Add login' }),
      fyi('2026-12-08T05:06:00.000Z', { code: 'budget_refused', refusal: 'day_cap', usd: 2 }),
      ev('version_achieved', '2026-12-08T05:07:00.000Z', { version_id: 'v0' }, { refId: 'v0' }),
    ]);
    expect(f.observations.join(' ')).toContain('Could not land Add login');
    const why = factsFor([
      fyi('2026-12-08T05:05:00.000Z', {
        code: 'land_blocked',
        title: 'Could not land Add login',
        reason_code: 'needs_person_accept',
        reason:
          "The goal is still in review: accept it in the goal's review on the Goals page of the web app, or run `ethos goals review g1 accept`",
      }),
    ]);
    // Each stall names the fix the owner can do; a done item cannot be retried, so none says so.
    expect(why.observations.join(' ')).toContain(
      "Could not land Add login: The goal is still in review: accept it in the goal's review on the Goals page of the web app, or run `ethos goals review g1 accept`.",
    );
    expect(why.observations.join(' ')).not.toContain('retry the item');
    expect(f.observations.join(' ')).toMatch(/spend of \$2.*refused/);
    expect(f.versions).toEqual(['v0 done']);
  });

  it('copy has no internal words', () => {
    const fallback = fyi('2026-12-08T05:08:00.000Z', { code: 'plan_fallback' }, 'v0');
    const f = factsFor([...liveCase(), fallback]);
    const all = [...f.versions, ...f.thinking, ...f.observations].join(' ');
    for (const word of ['tick', 'port', 'sha', 'fyi', 'premortem'])
      expect(new RegExp(`\\b${word}\\b`, 'i').test(all), word).toBe(false);
  });
});

// Live report (auth-flow-local, 05:26:12): a goal started, three tool calls were refused, the goal
// ended failed and a $1 hold settled, yet the report said "Starting the server is in progress",
// "nothing" under Observations and "$0.02" spend.
// Enforcers: `collectMissionFacts` (refused calls grouped per tool and reason, failed goals, no
// failed item under "Running now", spend by window).
describe('report facts: refused calls and failed goals', () => {
  const ITEM = { id: 'i1', title: 'Start the strict TypeScript server' };
  const blockedEv = (at: string, tool: string, code: string, gate = 'grant') =>
    ev(
      'tool_blocked',
      at,
      { tool, class: null, target: null, code, gate },
      { actor: 'mission:m1' },
    );
  const liveEvents = (endAt = '2026-12-08T05:20:30.000Z', spentAt = '2026-12-08T05:20:31.000Z') => [
    ev('goal', '2026-12-08T05:20:00.000Z', {
      code: 'goal_created',
      item_id: 'i1',
      title: ITEM.title,
      goal_id: 'g1',
    }),
    blockedEv('2026-12-08T05:20:10.000Z', 'read_file', 'host_fs'),
    blockedEv('2026-12-08T05:20:11.000Z', 'read_file', 'host_fs'),
    blockedEv('2026-12-08T05:20:12.000Z', 'search_files', 'host_fs'),
    ev('goal', endAt, {
      code: 'goal_ended',
      item_id: 'i1',
      goal_id: 'g1',
      status: 'failed',
      verification_level: null,
      item_state: 'failed',
    }),
    fyi(spentAt, { code: 'budget_spent', spentUsd: 1, reservedUsd: 1 }),
  ];
  const storeOf = (events: MissionEvent[], inGoal: Array<{ id: string; title: string }>) => ({
    getMission: () => ({ id: 'm1', title: 'Auth', state: 'active' }),
    listEvents: () => events,
    listActions: () => [],
    listBacklog: (_id: string, status?: string) =>
      status === undefined ? [ITEM] : status === 'in_goal' ? inGoal : [],
  });

  it('refused calls are one line per tool and reason, with a count, in plain words', () => {
    const f = collectMissionFacts(storeOf(liveEvents(), []) as never, 'm1', SINCE, UNTIL);
    const text = f?.observations.join('\n') ?? '';
    expect(text).toMatch(/2 calls to read_file were refused: .*sandbox/);
    expect(text).toMatch(/1 call to search_files was refused: .*sandbox/);
    expect(text).not.toMatch(/host_fs/);
  });

  it('a failed goal is an observation with the item title', () => {
    const f = collectMissionFacts(storeOf(liveEvents(), []) as never, 'm1', SINCE, UNTIL);
    expect(f?.observations.join('\n')).toContain(`The goal "${ITEM.title}" failed`);
    expect(missionReportIsEmpty(f as MissionReportFacts)).toBe(false);
  });

  it('a goal stopped by its cost cap says so and what happens next, in plain words', () => {
    const events = liveEvents().map((e) =>
      JSON.parse(e.payloadJson).code === 'goal_ended'
        ? ({
            ...e,
            payloadJson: JSON.stringify({
              ...JSON.parse(e.payloadJson),
              reason: 'budget_exceeded',
              error: "Stopped at the goal's cost cap: spent $1.32 of $1.00.",
            }),
          } as MissionEvent)
        : e,
    );
    const f = collectMissionFacts(storeOf(events, []) as never, 'm1', SINCE, UNTIL);
    const line = (f?.observations ?? []).find((o) => o.includes(ITEM.title)) ?? '';
    expect(line).toContain('hit its cost cap (spent $1.32 of $1.00)');
    // The limit that bound may be the day's (budget-stop-failed.test.ts): no single cap is named here.
    expect(line).toContain('starts again with a fresh goal once the budget allows');
    expect(line).not.toContain('usd_per_goal');
    expect(line).not.toMatch(/Aborted|failed/);
    expect(line.replace(/`[^`]*`/g, '')).not.toMatch(
      /\b(usd_per_goal|budget_exceeded|goal_ended)\b/,
    );
  });

  it('an item whose goal ended failed in the window is never running now', () => {
    // The backlog read still says in_goal (state at read time), the window says it ended.
    const f = collectMissionFacts(storeOf(liveEvents(), [ITEM]) as never, 'm1', SINCE, UNTIL);
    expect(f?.inProgress).toEqual([]);
    expect(renderMissionFacts(f as MissionReportFacts)).not.toContain('Running now');
  });

  it('a goal that ends after the window is told in the next report, and not lost', () => {
    const end = '2026-12-08T05:26:13.000Z';
    const events = liveEvents(end, '2026-12-08T05:26:14.000Z');
    const first = collectMissionFacts(
      storeOf(events, [ITEM]) as never,
      'm1',
      SINCE,
      end.replace('13', '12'),
    );
    expect(first?.inProgress).toEqual([ITEM.title]);
    expect(first?.observations.join(' ')).not.toContain('failed');
    expect(first?.spendUsd).toBe(0);
    // The next window starts where the first ended.
    const next = collectMissionFacts(
      storeOf(events, []) as never,
      'm1',
      end.replace('13', '12'),
      UNTIL,
    );
    expect(next?.observations.join(' ')).toContain(`The goal "${ITEM.title}" failed`);
    expect(next?.spendUsd).toBe(1);
  });

  it('spend counts the goal hold settled inside the window', () => {
    const f = collectMissionFacts(storeOf(liveEvents(), []) as never, 'm1', SINCE, UNTIL);
    expect(f?.spendUsd).toBe(1);
  });

  it('the new lines have no internal words', () => {
    const f = collectMissionFacts(storeOf(liveEvents(), []) as never, 'm1', SINCE, UNTIL);
    const all = (f?.observations ?? []).join(' ');
    for (const word of ['tick', 'port', 'sha', 'fyi', 'premortem', 'host_fs', 'gate'])
      expect(new RegExp(`\\b${word}\\b`, 'i').test(all), word).toBe(false);
  });
});

describe('report facts: keys, parsing and rendering', () => {
  it('a row stored before these fields parses, and the key moves with them', () => {
    const f = factsFor(liveCase());
    const old: Record<string, unknown> = { ...f };
    for (const k of ['versions', 'thinking', 'planItems', 'blocked', 'observations']) delete old[k];
    const parsed = parseMissionFacts(JSON.stringify(old));
    expect(parsed?.versions).toEqual([]);
    expect(parsed?.blocked).toEqual([]);
    expect(missionFactsKey(f)).not.toBe(missionFactsKey({ ...f, thinking: [] }));
    expect(missionFactsKey(f)).not.toBe(missionFactsKey({ ...f, observations: [] }));
  });

  it('the report turn text carries the five sections, with a line for an empty one', () => {
    const f: MissionReportFacts = { ...factsFor(liveCase()), shipped: [] };
    const text = renderMissionFacts(f);
    for (const h of ['What happened', 'What it did', 'Observations', 'Next', 'Spend'])
      expect(text, h).toContain(h);
    expect(text).toContain('v0 locked automatically from your activation');
    expect(text).toContain('$0.02');
    expect(text).toMatch(/never say nothing happened/i);
  });
});

describe('report window: an owner pause with a version lock is not suppressed', () => {
  it('reports the lock that came with the pause', async () => {
    const s = await reporterSetup({ cadence: { report: '08:30', timezone: 'UTC' } });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    s.at(0, '13:00');
    s.audit.append({
      missionId: 'm1',
      kind: 'version_locked',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: 'v0',
      payload: { version_id: 'v0', by: 'activation' },
    });
    s.at(0, '14:00');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'pausing' } },
      OWNER.id,
    );
    s.at(0, '14:05');
    await s.runner({ reporter: s.reporter }).tick();
    expect(s.reports().map((r) => r.state)).toEqual(['sent', 'sent']);
    expect(s.turns.at(-1)?.text).toContain('v0 locked automatically from your activation');
  });
});

describe('a retry is in the report', () => {
  const retry = (actor: string, reason: string) =>
    ev(
      'decision',
      '2026-12-08T05:10:00.000Z',
      { decision: 'retry', item_id: 'p1', title: 'Shorter form', reason },
      { actor, refId: 'p1' },
    );

  it('says the mission retried an item, with which retry it was', () => {
    const f = factsFor([retry('mission:auto', 'retry 1 of 2')]);
    expect(f.observations).toContain(
      'The mission retried "Shorter form" after its goal failed (retry 1 of 2).',
    );
    expect(missionReportIsEmpty(f)).toBe(false);
  });

  it('says you retried it when the owner did', () => {
    const f = factsFor([retry(OWNER.id, 'checked the log')]);
    expect(f.observations).toContain('You retried "Shorter form" after its goal failed.');
  });
});
