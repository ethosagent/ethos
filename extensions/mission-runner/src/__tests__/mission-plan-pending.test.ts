// `plan_pending`: a locked version with no plan items is "planning", not "no_item_source". Enforcers:
// `planningDetail` / `planPendingCopy` (tell/plan-pending.ts), `BlockedTracker.observe`, `noteBlocked`
// (refresh: a new rejection replaces the open words).

import { describe, expect, it } from 'vitest';
import { BlockedTracker } from '../tell/blocked';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

function planningRig(state = 'locked') {
  const h = hostSetup({
    level: 1,
    mode: 'yolo',
    briefs: briefPort([]).port,
    goals: goalPort().port,
  });
  const store = {
    ...h.view,
    listVersions: () =>
      [{ ordinal: 0, versionId: 'v0', state, specSha256: 'sha-1' }] as unknown as ReturnType<
        typeof h.view.listVersions
      >,
  };
  const tracker = new BlockedTracker({ store, audit: h.audit });
  const attempt = (reason?: string) =>
    h.audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: 'v0',
      payload: {
        code: 'plan_attempt',
        version_id: 'v0',
        plan_attempt: 'sha-1',
        outcome: 'unparseable',
        ...(reason === undefined ? {} : { reason }),
      },
    });
  const observe = () => tracker.observe(h.mission(), CHARTER, {});
  const events = () =>
    h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'blocked')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
  const opened = () => events().filter((p) => p.cleared === false);
  return { h, attempt, observe, events, opened };
}

describe('plan_pending', () => {
  it('shows plan_pending, not no_item_source, with the newest reason and attempt count', () => {
    const r = planningRig();
    r.attempt('items.0.check: too big: expected string to have <=300 characters');
    r.observe();
    r.observe();
    expect(r.opened().map((p) => p.code)).toEqual(['plan_pending']);
    expect(r.opened()[0]?.sentence).toBe(
      'Planning v0: attempt 1 of 3 was rejected (items.0.check: too big: expected string to have <=300 characters); trying again.',
    );
    expect(r.opened()[0]?.fix).toBe(
      "Nothing to do; after 3 rejected attempts a one-item plan is written from the version's done-when.",
    );
    // A second rejection replaces the open reason with the new count, once.
    r.attempt('items.1.title: too big');
    r.observe();
    r.observe();
    expect(r.opened().at(-1)?.sentence).toContain('attempt 2 of 3 was rejected (items.1.title');
    expect(r.opened().map((p) => p.code)).toEqual(['plan_pending', 'plan_pending']);
  });

  it('says only "Planning v0…" before any attempt, and clears once a plan item exists', () => {
    const r = planningRig('in_progress');
    r.observe();
    r.observe();
    expect(r.opened()[0]?.sentence).toBe('Planning v0…');
    r.h.store.insertBacklogItem({
      id: 'plan-v0-a',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      sourceRef: 'v0',
      title: 'a',
      bodyMd: '',
      kind: 'code',
      rank: 1,
    });
    r.observe();
    expect(r.events().at(-1)).toMatchObject({ code: 'plan_pending', cleared: true });
  });

  it.each([
    ['day_cap', /waiting for today's spending limit/, /^Nothing to do/],
    ['global_day_cap', /waiting for today's spending limit/, /^Nothing to do/],
    ['total_cap', /total budget is used up/, /^This is a stop/],
  ])(
    'a refused planning hold (%s) reads as a budget wait, not a rejected attempt (finding 4)',
    (refusal, sentence, fix) => {
      const r = planningRig();
      r.attempt('items.0.check: too big');
      r.h.audit.append({
        missionId: 'm1',
        kind: 'fyi',
        actor: 'system',
        refStore: 'missions',
        refId: `plan_budget:sha-1:${refusal}`,
        payload: { code: 'plan_budget_wait', version_id: 'v0', plan_budget_wait: 'sha-1', refusal },
      });
      r.observe();
      r.observe();
      const open = r.opened().at(-1);
      expect(open?.code).toBe('plan_pending');
      expect(open?.sentence).toMatch(sentence);
      expect(open?.sentence).not.toContain('rejected');
      expect(open?.fix).toMatch(fix);
    },
  );

  it('an unlocked version with an empty backlog is still no_item_source, not plan_pending', () => {
    const r = planningRig('scoped');
    r.observe();
    r.observe();
    const codes = r.opened().map((p) => p.code);
    expect(codes).toContain('no_item_source');
    expect(codes).not.toContain('plan_pending');
  });
});
