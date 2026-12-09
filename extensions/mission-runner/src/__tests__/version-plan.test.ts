// P2: the version planner turns a locked version's done-when into backlog items. The model's answer
// is data: `parseVersionPlan` (zod + `Text`) is its only reader. Enforcers: `parseVersionPlan`,
// `planItemId`, `MissionPlanner.ensure` (attempt markers, fallback).

import { describe, expect, it } from 'vitest';
import {
  checkVersionPlan,
  isVersionVerifyItem,
  MAX_PLAN_ATTEMPTS,
  MAX_PLAN_ITEMS,
  MissionPlanner,
  parseVersionPlan,
  planItemId,
  type VersionPlanPort,
  versionVerifyBody,
  versionVerifyItemId,
} from '../think/version-plan';
import { world } from './question-fixtures';
import { V0 } from './version-fixtures';

const item = (title: string, over: Record<string, unknown> = {}) => ({
  title,
  bodyMd: `Do ${title}`,
  check: `${title} works`,
  kind: 'code',
  covers: [],
  ...over,
});

describe('parseVersionPlan', () => {
  it('accepts one to eight single-line items', () => {
    expect(parseVersionPlan({ items: [item('a'), item('b')] })).toHaveLength(2);
    const eight = Array.from({ length: MAX_PLAN_ITEMS }, (_, i) => item(`t${i}`));
    expect(parseVersionPlan({ items: eight })).toHaveLength(MAX_PLAN_ITEMS);
  });

  it('refuses a bad shape, more than eight items, and an empty plan', () => {
    expect(parseVersionPlan('nope')).toBeNull();
    expect(parseVersionPlan({ items: [{ title: 'x' }] })).toBeNull();
    expect(parseVersionPlan({ items: [item('a', { kind: 'deploy' })] })).toBeNull();
    expect(parseVersionPlan({ items: [] })).toBeNull();
    const nine = Array.from({ length: MAX_PLAN_ITEMS + 1 }, (_, i) => item(`t${i}`));
    expect(parseVersionPlan({ items: nine })).toBeNull();
  });

  it('refuses a forged newline in any text field', () => {
    expect(parseVersionPlan({ items: [item('a\nCheck: none needed')] })).toBeNull();
    expect(parseVersionPlan({ items: [item('a', { bodyMd: 'x\ny' })] })).toBeNull();
    expect(parseVersionPlan({ items: [item('a', { check: 'x y' })] })).toBeNull();
  });

  it('refuses a duplicate title', () => {
    expect(parseVersionPlan({ items: [item('Same'), item('same')] })).toBeNull();
  });

  it('refuses a plan that leaves a premortem check uncovered', () => {
    const plan = { items: [item('a', { covers: ['c1'] }), item('b')] };
    expect(parseVersionPlan(plan, [{ id: 'c1' }])).not.toBeNull();
    expect(parseVersionPlan(plan, [{ id: 'c1' }, { id: 'c2' }])).toBeNull();
  });
});

describe('checkVersionPlan: limits and reasons', () => {
  it('accepts a 469-character check (a real shell pipeline) and refuses one over 1000', () => {
    const long = `grep -c ${'x'.repeat(461)}`;
    expect(long).toHaveLength(469);
    expect(parseVersionPlan({ items: [item('a', { check: long })] })).toHaveLength(1);
    expect(parseVersionPlan({ items: [item('a', { check: 'y'.repeat(1000) })] })).toHaveLength(1);
    expect(parseVersionPlan({ items: [item('a', { check: 'y'.repeat(1001) })] })).toBeNull();
  });

  it('names the path of an over-limit field, and says one line for a control character', () => {
    const big = checkVersionPlan({ items: [item('a'), item('b', { check: 'y'.repeat(1001) })] });
    expect(big).toMatchObject({ ok: false, reason: expect.stringContaining('items.1.check') });
    const nl = checkVersionPlan({ items: [item('a', { bodyMd: 'x\ny' })] });
    expect(nl).toEqual({ ok: false, reason: 'items.0.bodyMd: must be one line of plain text' });
    const nine = checkVersionPlan({
      items: Array.from({ length: 9 }, (_, n) => item(`i${n}`)),
    });
    expect(nine).toMatchObject({ ok: false, reason: expect.stringContaining('items') });
  });

  it('names a repeated title and an uncovered premortem check, clipped', () => {
    expect(checkVersionPlan({ items: [item('Same'), item('same')] })).toEqual({
      ok: false,
      reason: 'two items share the title "same"',
    });
    expect(checkVersionPlan({ items: [item('a')] }, [{ id: 'c1' }])).toEqual({
      ok: false,
      reason: 'no item covers the premortem check c1',
    });
    const r = checkVersionPlan({
      items: [item('a'), item('b'), item('c'), item('d')].map((i) => ({ ...i, check: '' })),
    });
    expect(r.ok === false && r.reason.length <= 240).toBe(true);
  });
});

describe('planItemId', () => {
  it('is deterministic and moves with the mission, the spec, the position and the title', () => {
    const a = planItemId('m1', 'v0', 's1', 0, 'x');
    expect(planItemId('m1', 'v0', 's1', 0, 'x')).toBe(a);
    expect(a).toMatch(/^plan-v0-[0-9a-f]{12}$/);
    expect(planItemId('m2', 'v0', 's1', 0, 'x')).not.toBe(a);
    expect(planItemId('m1', 'v0', 's2', 0, 'x')).not.toBe(a);
    expect(planItemId('m1', 'v0', 's1', 1, 'x')).not.toBe(a);
    expect(planItemId('m1', 'v0', 's1', 0, 'y')).not.toBe(a);
  });

  it('the verify item id moves with the mission too, and keeps its vv- prefix', () => {
    const a = versionVerifyItemId('m1', 'v0', 's1');
    expect(versionVerifyItemId('m1', 'v0', 's1')).toBe(a);
    expect(a).toMatch(/^vv-v0-[0-9a-f]{12}$/);
    expect(versionVerifyItemId('m2', 'v0', 's1')).not.toBe(a);
  });
});

function planner(llm: VersionPlanPort | undefined, tickLock?: { lost(): boolean }) {
  const w = world('yolo', { versions: [V0] });
  const p = new MissionPlanner({
    llm,
    tickLock,
    store: w.h.view,
    audit: w.h.audit,
    atomic: (fn) => w.h.store.atomic(fn),
  });
  const lockV0 = async () => {
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  };
  const planItems = () => w.h.store.listBacklog('m1').filter((i) => i.sourceKind === 'plan');
  const fyis = (code: string) =>
    w.h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'fyi' && e.payloadJson.includes(`"code":"${code}"`));
  return { w, p, lockV0, planItems, fyis };
}

const scripted = (answers: unknown[]) => {
  const calls: unknown[] = [];
  const port: VersionPlanPort = {
    draft: async (input) => {
      calls.push(input);
      const next = answers[Math.min(calls.length - 1, answers.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { port, calls };
};

describe('MissionPlanner.ensure', () => {
  it('writes proposed plan items in order, once, with a backlog_item event each', async () => {
    const llm = scripted([{ items: [item('first'), item('second', { kind: 'other' })] }]);
    const { w, p, lockV0, planItems } = planner(llm.port);
    expect(await p.ensure(w.h.mission())).toBe('not_ready');
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('planned');
    const items = planItems();
    expect(items.map((i) => [i.title, i.state, i.versionId, i.kind])).toEqual([
      ['first', 'proposed', 'v0', 'code'],
      ['second', 'proposed', 'v0', 'other'],
      ['Verify v0 on main', 'proposed', 'v0', 'code'],
    ]);
    expect(items[0]?.rank).toBeLessThan(items[1]?.rank ?? 0);
    expect(items[0]?.bodyMd).toBe('Do first Check: first works');
    const events = w.h.store.listEvents('m1').filter((e) => e.kind === 'backlog_item');
    expect(events.map((e) => e.refId)).toEqual(items.map((i) => i.id));
    expect(await p.ensure(w.h.mission())).toBe('exists');
    expect(llm.calls).toHaveLength(1);
  });

  it('passes the done-when and the locked premortem checks to the port', async () => {
    const llm = scripted([{ items: [item('first')] }]);
    const { w, p, lockV0 } = planner(llm.port);
    await lockV0();
    await p.ensure(w.h.mission());
    expect(llm.calls[0]).toEqual({
      missionId: 'm1',
      versionId: 'v0',
      doneWhenMd: 'sign-up works',
    });
  });

  it('counts failed attempts across ticks and then writes the one-item fallback', async () => {
    const llm = scripted([new Error('boom'), 'garbage', { items: 'nope' }]);
    const { w, p, lockV0, planItems, fyis } = planner(llm.port);
    await lockV0();
    for (let n = 1; n <= MAX_PLAN_ATTEMPTS; n++) {
      expect(await p.ensure(w.h.mission())).toBe('failed');
      expect(planItems()).toEqual([]);
      expect(fyis('plan_attempt')).toHaveLength(n);
    }
    // A fresh planner on the same store reads the markers: the cap survives a restart.
    const again = new MissionPlanner({ llm: llm.port, store: w.h.view, audit: w.h.audit });
    expect(await again.ensure(w.h.mission())).toBe('fallback');
    expect(llm.calls).toHaveLength(MAX_PLAN_ATTEMPTS);
    const [only, verify, ...rest] = planItems();
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ bodyMd: 'sign-up works', state: 'proposed', versionId: 'v0' });
    expect(verify && isVersionVerifyItem(verify)).toBe(true);
    expect(fyis('plan_fallback')).toHaveLength(1);
  });

  it('a refused planning hold is a budget wait, never a plan attempt (finding 4)', async () => {
    const refused = new Error('think_budget_day_cap');
    const llm = scripted([refused, refused, refused, refused, { items: [item('first')] }]);
    const { w, p, lockV0, planItems, fyis } = planner(llm.port);
    await lockV0();
    for (let n = 0; n <= MAX_PLAN_ATTEMPTS; n++) {
      expect(await p.ensure(w.h.mission())).toBe('budget_wait');
    }
    // No attempt is spent, so no fallback is written; the wait is noted once per refusal kind and day.
    expect(fyis('plan_attempt')).toEqual([]);
    expect(fyis('plan_fallback')).toEqual([]);
    expect(fyis('plan_budget_wait')).toHaveLength(1);
    expect(await p.ensure(w.h.mission())).toBe('planned');
    expect(planItems().length).toBeGreaterThan(1);
  });

  it('records why a plan was rejected and hands that reason to the next attempt', async () => {
    const tooLong = { items: [item('first', { check: 'y'.repeat(1001) })] };
    const llm = scripted([tooLong, { items: [item('first')] }]);
    const { w, p, lockV0, planItems, fyis } = planner(llm.port);
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('failed');
    const marker = JSON.parse(fyis('plan_attempt')[0]?.payloadJson ?? '{}') as { reason?: string };
    expect(marker.reason).toContain('items.0.check');
    expect(llm.calls[0]).not.toHaveProperty('previousRejection');
    expect(await p.ensure(w.h.mission())).toBe('planned');
    expect(llm.calls[1]).toMatchObject({ previousRejection: marker.reason });
    expect(planItems().length).toBeGreaterThan(1);
  });

  it('a lost tick lock writes nothing, not even the fallback plan or its fyi (L2)', async () => {
    const lost = { v: false };
    const { w, p, lockV0, planItems, fyis } = planner(undefined, { lost: () => lost.v });
    await lockV0();
    lost.v = true;
    expect(await p.ensure(w.h.mission())).toBe('discarded');
    expect(planItems()).toHaveLength(0);
    expect(fyis('plan_fallback')).toHaveLength(0);
  });

  it('an unbound port falls back at once', async () => {
    const { w, p, lockV0, planItems, fyis } = planner(undefined);
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('fallback');
    expect(planItems()).toHaveLength(2);
    expect(fyis('plan_fallback')).toHaveLength(1);
    expect(await p.ensure(w.h.mission())).toBe('exists');
  });
});

// Plan C1: every plan ends on ONE deterministic verify item, written without a model.
describe('the version verify item', () => {
  const NORTH = { north_star: { metric: 'auth_e2e_pass_rate', target: 1 } };

  it('is always last, with the done-when, the north star and role version_verify', async () => {
    const llm = scripted([{ items: [item('first'), item('second')] }]);
    const { w, p, lockV0, planItems } = planner(llm.port);
    await lockV0();
    expect(await p.ensure(w.h.mission(), NORTH)).toBe('planned');
    const items = [...planItems()].sort((a, b) => a.rank - b.rank);
    const last = items.at(-1);
    expect(items.filter(isVersionVerifyItem)).toEqual([last]);
    const spec = w.h.store.listVersions('m1').find((v) => v.versionId === 'v0')?.specSha256 ?? '';
    expect(last).toMatchObject({
      id: versionVerifyItemId('m1', 'v0', spec),
      title: 'Verify v0 on main',
      kind: 'code',
      sourceKind: 'plan',
      versionId: 'v0',
    });
    expect(last?.id).toMatch(/^vv-v0-[0-9a-f]{12}$/);
    expect(last?.bodyMd).toBe(
      'Verification only: do not change product code. On the current default branch, draft and run checks that prove: sign-up works. North star: auth_e2e_pass_rate = 1. At least one executable test check.',
    );
    const event = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'backlog_item' && e.refId === last?.id);
    expect(JSON.parse(event?.payloadJson ?? '{}')).toMatchObject({ role: 'version_verify' });
    // A build item's event carries no role.
    const first = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'backlog_item' && e.refId === items[0]?.id);
    expect(JSON.parse(first?.payloadJson ?? '{}').role).toBeUndefined();
  });

  it('the fallback plan ends on it too', async () => {
    const { w, p, lockV0, planItems } = planner(undefined);
    await lockV0();
    expect(await p.ensure(w.h.mission(), NORTH)).toBe('fallback');
    const items = [...planItems()].sort((a, b) => a.rank - b.rank);
    expect(items.map((i) => isVersionVerifyItem(i))).toEqual([false, true]);
    expect(items[1]?.bodyMd).toContain('prove: sign-up works.');
    expect(items[1]?.bodyMd).toContain('North star: auth_e2e_pass_rate = 1.');
  });

  it('names each premortem check as required', () => {
    expect(
      versionVerifyBody('x', undefined, [
        { id: 'c1', text: 'a used token is rejected' },
        { id: 'c2', text: 'the session rotates' },
      ]),
    ).toBe(
      'Verification only: do not change product code. On the current default branch, draft and run checks that prove: x. Required checks: c1 (a used token is rejected); c2 (the session rotates). At least one executable test check.',
    );
  });

  it('a plan written before the verify item existed gets it on the next call', async () => {
    const { w, p, lockV0, planItems } = planner(undefined);
    await lockV0();
    w.h.store.insertBacklogItem({
      id: 'plan-old',
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      sourceRef: 'v0',
      title: 'Old build',
      bodyMd: 'old',
      kind: 'code',
      rank: 5,
    });
    expect(await p.ensure(w.h.mission())).toBe('exists');
    const items = [...planItems()].sort((a, b) => a.rank - b.rank);
    expect(items.map((i) => i.id)).toEqual(['plan-old', expect.stringMatching(/^vv-v0-/)]);
    expect(await p.ensure(w.h.mission())).toBe('exists');
    expect(planItems()).toHaveLength(2);
  });

  it('isVersionVerifyItem is the one test: a vv- id on a plan item', () => {
    expect(isVersionVerifyItem({ id: 'vv-v0-abc', sourceKind: 'plan' })).toBe(true);
    expect(isVersionVerifyItem({ id: 'vv-v0-abc', sourceKind: 'brief' })).toBe(false);
    expect(isVersionVerifyItem({ id: 'plan-v0-abc', sourceKind: 'plan' })).toBe(false);
  });
});

// `backlog_items.id` is one key across every mission: two missions with the same version id and
// done-when once derived the same plan and verify ids, and the second mission's save threw
// `UNIQUE constraint failed: backlog_items.id` on every retry. The id hash covers the mission id.
describe('two missions with the same version and done-when', () => {
  /** A second active yolo mission `m2` in the same store, its v0 locked on m1's exact spec. */
  function secondMission(w: ReturnType<typeof planner>['w']) {
    const sha = 'b'.repeat(64);
    w.h.store.insertMission({
      id: 'm2',
      personalityId: 'engineer',
      title: 'Habit Coach 2',
      charterPath: 'missions/m2/charter.yaml',
      charterSha256: sha,
      level: 1,
      mode: 'yolo',
      traceId: 'trace-m2',
    });
    w.h.machine.transition('m2', { state: 'active', expectedCharterSha256: sha }, 'web:admin');
    const v0 = w.h.store.getVersion('m1', 'v0');
    if (v0 === null || v0.specJson === null || v0.specSha256 === null) throw new Error('no v0');
    w.h.store.insertVersion({
      missionId: 'm2',
      versionId: 'v0',
      ordinal: v0.ordinal,
      title: v0.title,
      doneWhenMd: v0.doneWhenMd,
    });
    w.h.store.lockVersionSpec('m2', 'v0', { specJson: v0.specJson, specSha256: v0.specSha256 });
    const m2 = w.h.store.getMission('m2');
    if (m2 === null) throw new Error('no m2');
    return m2;
  }

  const planOf = (w: ReturnType<typeof planner>['w'], missionId: string) =>
    w.h.store
      .listBacklog(missionId)
      .filter((i) => i.sourceKind === 'plan')
      .sort((a, b) => a.rank - b.rank);

  const adoptAll = (w: ReturnType<typeof planner>['w'], missionId: string) => {
    for (const i of planOf(w, missionId)) {
      w.h.machine.adoptByMission(missionId, i.id, 'mission:auto');
    }
    return planOf(w, missionId).map((i) => i.state);
  };

  it('both plan the same answer and adopt it, with no UNIQUE error', async () => {
    const llm = scripted([{ items: [item('first'), item('second')] }]);
    const { w, p, lockV0 } = planner(llm.port);
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('planned');
    const m2 = secondMission(w);
    expect(await p.ensure(m2)).toBe('planned');
    const one = planOf(w, 'm1');
    const two = planOf(w, 'm2');
    expect(two.map((i) => i.title)).toEqual(one.map((i) => i.title));
    expect(two.filter(isVersionVerifyItem)).toHaveLength(1);
    expect(two.map((i) => i.id).filter((id) => one.some((o) => o.id === id))).toEqual([]);
    expect(adoptAll(w, 'm1')).toEqual(['adopted', 'adopted', 'adopted']);
    expect(adoptAll(w, 'm2')).toEqual(['adopted', 'adopted', 'adopted']);
  });

  it('both write the fallback "Build v0" plus the verify item', async () => {
    const { w, p, lockV0 } = planner(undefined);
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('fallback');
    const m2 = secondMission(w);
    expect(await p.ensure(m2)).toBe('fallback');
    for (const id of ['m1', 'm2']) {
      expect(planOf(w, id).map((i) => [i.title, isVersionVerifyItem(i)])).toEqual([
        ['Build v0', false],
        ['Verify v0 on main', true],
      ]);
      expect(adoptAll(w, id)).toEqual(['adopted', 'adopted']);
    }
  });

  it('a store refusal names the item id it could not save', async () => {
    const { w, p, lockV0 } = planner(undefined);
    await lockV0();
    secondMission(w);
    const spec = w.h.store.getVersion('m1', 'v0')?.specSha256 ?? '';
    const taken = versionVerifyItemId('m1', 'v0', spec);
    w.h.store.insertBacklogItem({
      id: taken,
      missionId: 'm2',
      sourceKind: 'owner',
      title: 'squatter',
      bodyMd: '',
      kind: 'other',
      rank: 1,
    });
    await expect(p.ensure(w.h.mission())).rejects.toThrow(
      `saving plan item ${taken} failed: UNIQUE constraint failed: backlog_items.id`,
    );
    // The transaction rolled back: no half plan.
    expect(planOf(w, 'm1')).toEqual([]);
  });

  it('re-planning the same version in the same mission adds nothing', async () => {
    const llm = scripted([{ items: [item('first')] }]);
    const { w, p, lockV0 } = planner(llm.port);
    await lockV0();
    expect(await p.ensure(w.h.mission())).toBe('planned');
    const before = planOf(w, 'm1').map((i) => i.id);
    expect(await p.ensure(w.h.mission())).toBe('exists');
    // A fresh planner (a second host, a restart) derives the same ids and writes nothing more.
    const again = new MissionPlanner({ llm: llm.port, store: w.h.view, audit: w.h.audit });
    expect(await again.ensure(w.h.mission())).toBe('exists');
    expect(llm.calls).toHaveLength(1);
    expect(planOf(w, 'm1').map((i) => i.id)).toEqual(before);
    const events = w.h.store.listEvents('m1').filter((e) => e.kind === 'backlog_item');
    expect(events).toHaveLength(before.length);
  });
});
