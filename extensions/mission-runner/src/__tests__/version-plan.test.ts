// P2: the version planner turns a locked version's done-when into backlog items. The model's answer
// is data: `parseVersionPlan` (zod + `Text`) is its only reader. Enforcers: `parseVersionPlan`,
// `planItemId`, `MissionPlanner.ensure` (attempt markers, fallback).

import { describe, expect, it } from 'vitest';
import {
  MAX_PLAN_ATTEMPTS,
  MAX_PLAN_ITEMS,
  MissionPlanner,
  parseVersionPlan,
  planItemId,
  type VersionPlanPort,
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

describe('planItemId', () => {
  it('is deterministic and moves with the spec, the position and the title', () => {
    const a = planItemId('v0', 's1', 0, 'x');
    expect(planItemId('v0', 's1', 0, 'x')).toBe(a);
    expect(a).toMatch(/^plan-v0-[0-9a-f]{12}$/);
    expect(planItemId('v0', 's2', 0, 'x')).not.toBe(a);
    expect(planItemId('v0', 's1', 1, 'x')).not.toBe(a);
    expect(planItemId('v0', 's1', 0, 'y')).not.toBe(a);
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
    const [only, ...rest] = planItems();
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ bodyMd: 'sign-up works', state: 'proposed', versionId: 'v0' });
    expect(fyis('plan_fallback')).toHaveLength(1);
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
    expect(planItems()).toHaveLength(1);
    expect(fyis('plan_fallback')).toHaveLength(1);
    expect(await p.ensure(w.h.mission())).toBe('exists');
  });
});
