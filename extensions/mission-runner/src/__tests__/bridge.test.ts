// Plan missions Task 2.5a: the L1 path of the act bridge (plan D4, D6).

import { afterEach, describe, expect, it } from 'vitest';
import { briefItemId, legacyBriefItemId } from '../act/bridge';
import { BUILTIN_CODING_AGENT } from '../act/posture';
import { brief, briefPort, CAPS, CHARTER, goalPort, hostSetup, tmpFile } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
const host = (...a: Parameters<typeof hostSetup>): Host => {
  const h = hostSetup(...a);
  hosts.push(h);
  return h;
};
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const decisionEvents = (h: Host) => h.store.listEvents('m1').filter((e) => e.kind === 'decision');

describe('adopt only when D4 three conditions hold', () => {
  it('adopts a recommended option that is in grant, in budget and in open scope', async () => {
    const b = briefPort([brief()]);
    const g = goalPort();
    const h = host({ briefs: b.port, goals: g.port });
    const out = await run(h);
    expect(out.adopted).toHaveLength(1);
    expect(b.decisions).toHaveLength(1);
    expect(b.decisions[0]?.d).toMatchObject({
      gate: 'gate2_adopt',
      verdict: 'adopt',
      target: 'EXP-1',
    });
    expect(h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    expect(g.calls).toHaveLength(1);
  });

  it('condition 1: an option naming a repo outside the grant waits for the owner and writes nothing', async () => {
    const b = briefPort([brief({ option: 'Open a PR against github:acme/other to add retries' })]);
    const g = goalPort();
    const h = host({ briefs: b.port, goals: g.port });
    const before = h.store.listEvents('m1').length;
    const out = await run(h);
    expect(out.waiting).toEqual(['EXP-1']);
    expect(b.decisions).toHaveLength(0);
    expect(h.store.listBacklog('m1')).toHaveLength(0);
    expect(h.store.listEvents('m1')).toHaveLength(before);
    expect(g.calls).toHaveLength(0);
  });

  // The check is the least a goal can start with (`goalHoldFloor`, $1 here): the start sizes the hold to
  // what is left, so a $3 cap with $2 left is adopted (finding 2), and less than $1 left waits.
  it('condition 2: a one-off cap, day or total left under the least start waits', async () => {
    for (const more of [{ oneOffMaxUsd: 0.5 }, { dayUsd: 0.5 }, { totalUsd: 0.5 }]) {
      const b = briefPort([brief()]);
      const g = goalPort();
      const caps = async () => ({ ...CAPS, globalDayUsd: 100, ...more });
      const h = host({ briefs: b.port, goals: g.port, over: { estimateUsd: () => 3, caps } });
      const out = await run(h);
      expect(out.waiting, JSON.stringify(more)).toEqual(['EXP-1']);
      expect(b.decisions).toHaveLength(0);
      expect(g.calls).toHaveLength(0);
    }
  });

  it('condition 2: money already spent today counts against the day', async () => {
    const b = briefPort([brief()]);
    const h = host({ briefs: b.port, goals: goalPort().port, over: { estimateUsd: () => 2 } });
    for (const id of ['r1', 'r2']) {
      h.store.reserveBudget({
        id,
        missionId: 'm1',
        reservedUsd: 4.75,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        caps: { dayUsd: 10, totalUsd: 20, oneOffMaxUsd: 5, globalDayUsd: 100 },
      });
    }
    expect((await run(h)).waiting).toEqual(['EXP-1']);
  });

  it('condition 3: a locked current version refuses new scope', async () => {
    const b = briefPort([brief()]);
    const g = goalPort();
    const h = host({ briefs: b.port, goals: g.port });
    h.store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'x',
    });
    h.store.setVersionState('m1', 'v0', 'locked');
    const out = await run(h);
    expect(out.waiting).toEqual(['EXP-1']);
    expect(g.calls).toHaveLength(0);
  });

  it('condition 3: a bug item is exempt from the scope lock', async () => {
    const b = briefPort([brief()]);
    const h = host({
      briefs: b.port,
      goals: goalPort().port,
      over: { isBug: () => true },
    });
    h.store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'x',
    });
    h.store.setVersionState('m1', 'v0', 'locked');
    expect((await run(h)).adopted).toHaveLength(1);
  });

  it('a recommendation that is not one of the options waits', async () => {
    const b = briefPort([brief({ recommendedOption: 'something else entirely' })]);
    const h = host({ briefs: b.port, goals: goalPort().port });
    expect((await run(h)).waiting).toEqual(['EXP-1']);
  });

  it('a brief that is not decidable or is partial is never decided', async () => {
    const b = briefPort([
      brief({ decidable: false }),
      brief({ id: 'brief-2', explorationId: 'EXP-2', partial: true }),
    ]);
    const h = host({ briefs: b.port, goals: goalPort().port });
    const out = await run(h);
    expect(out).toMatchObject({ adopted: [], waiting: [], rejected: [] });
    expect(b.decisions).toHaveLength(0);
  });

  it('a level 0 mission does nothing', async () => {
    const b = briefPort([brief()]);
    const g = goalPort();
    const h = host({ briefs: b.port, goals: g.port, level: 0 });
    expect((await run(h)).adopted).toHaveLength(0);
    expect(g.calls).toHaveLength(0);
  });
});

describe('decision attribution', () => {
  it('decision row decided_by = mission:<id>, and the mission event is by the same actor', async () => {
    const b = briefPort([brief()]);
    const h = host({ briefs: b.port, goals: goalPort().port });
    await run(h);
    expect(b.decisions[0]?.decidedBy).toBe('mission:m1');
    const item = h.store.listBacklog('m1')[0];
    const ev = decisionEvents(h).find((e) => e.id === item?.decisionEventId);
    expect(ev?.actor).toBe('mission:m1');
    expect(item?.sourceKind).toBe('brief');
  });

  it('under YOLO the decider is mission:auto', async () => {
    const b = briefPort([brief()]);
    const h = host({ briefs: b.port, goals: goalPort().port, mode: 'yolo' });
    await run(h);
    expect(b.decisions[0]?.decidedBy).toBe('mission:auto');
    expect(decisionEvents(h)[0]?.actor).toBe('mission:auto');
  });

  it('a yolo mission while constitution allowYolo is off decides as mission:<id> and waits', async () => {
    const b = briefPort([brief({ option: 'Open a PR against github:acme/other' })]);
    const h = host({
      briefs: b.port,
      goals: goalPort().port,
      mode: 'yolo',
      constitution: { missions: { enabled: true, allowYolo: false } },
    });
    expect((await run(h)).waiting).toEqual(['EXP-1']);
    expect(b.decisions).toHaveLength(0);
  });

  it('YOLO out of budget: the brief is parked as mission:auto with a logged reason, no item, no goal', async () => {
    const b = briefPort([brief()]);
    const g = goalPort();
    const caps = async () => ({ ...CAPS, globalDayUsd: 100, oneOffMaxUsd: 0.5 });
    const h = host({ briefs: b.port, goals: g.port, mode: 'yolo', over: { caps } });
    const out = await run(h);
    expect(out.rejected).toEqual([{ explorationId: 'EXP-1', code: 'budget_one_off_cap' }]);
    expect(b.decisions[0]).toMatchObject({ decidedBy: 'mission:auto', d: { verdict: 'park' } });
    expect(b.decisions[0]?.d.reason).toMatch(/budget_one_off_cap/);
    const ev = decisionEvents(h)[0];
    expect(ev?.actor).toBe('mission:auto');
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      decision: 'reject',
      code: 'budget_one_off_cap',
    });
    expect(h.store.listBacklog('m1')).toHaveLength(0);
    expect(g.calls).toHaveLength(0);
    // A second tick: the brief is no longer decidable, so nothing more is written.
    const events = h.store.listEvents('m1').length;
    await run(h);
    expect(h.store.listEvents('m1')).toHaveLength(events);
  });
});

describe('goal creation', () => {
  it('goal created with the mission workspace key, the owner userId and the origin tag', async () => {
    const g = goalPort();
    const h = host({ briefs: briefPort([brief()]).port, goals: g.port });
    await run(h);
    expect(g.calls[0]).toMatchObject({
      missionId: 'm1',
      origin: 'mission:m1',
      workspaceKey: 'mission:m1',
      userId: 'owner-user',
      maxCostUsd: 1,
    });
    const item = h.store.listBacklog('m1')[0];
    expect(g.calls[0]?.backlogItemId).toBe(item?.id);
    expect(item?.goalId).toBe('goal-1');
    expect(h.store.findBacklogByGoalId('goal-1')?.id).toBe(item?.id);
    const ev = h.store.listEvents('m1').find((e) => e.kind === 'goal');
    expect(ev).toMatchObject({
      refStore: 'goals',
      refId: 'goal-1',
      parentId: item?.decisionEventId,
    });
  });

  it('the goal text carries the mission context: the done earlier item, then the item brief', async () => {
    const g = goalPort();
    const h = host({ briefs: briefPort([]).port, goals: g.port });
    for (const [id, rank] of [
      ['p1', 1],
      ['p2', 2],
    ] as const) {
      h.store.insertBacklogItem({
        id,
        missionId: 'm1',
        sourceKind: 'plan',
        title: `Step ${rank}`,
        bodyMd: `Brief ${rank}.`,
        kind: 'other',
        rank,
      });
    }
    h.machine.decideIdea('m1', 'p1', 'adopt', 'web:admin');
    h.store.setBacklogState('p1', 'done');
    h.machine.decideIdea('m1', 'p2', 'adopt', 'web:admin');
    await run(h);
    const text = g.calls.find((c) => c.backlogItemId === 'p2')?.bodyMd ?? '';
    expect(text).toContain('## Mission context');
    expect(text).toContain('Position: item 2 of 2');
    expect(text).toContain('1. Step 1: Brief 1.');
    expect(text).toContain('Do not recreate or replace existing files');
    expect(text.endsWith('## Item\nBrief 2.')).toBe(true);
  });

  it('a code item runs on the charter coding agent, any other item on the native loop', async () => {
    const g = goalPort();
    const b = briefPort([
      brief({ option: 'Add retries in github:acme/app' }),
      brief({ id: 'brief-2', explorationId: 'EXP-2', option: 'Research competitor pricing' }),
    ]);
    const h = host({ briefs: b.port, goals: g.port });
    await run(h);
    const kinds = new Map(h.store.listBacklog('m1').map((i) => [i.title, i.kind]));
    expect(kinds.get('Add retries in github:acme/app')).toBe('code');
    expect(kinds.get('Research competitor pricing')).toBe('other');
    const runners = new Map(g.calls.map((c) => [c.title, c.runner]));
    expect(runners.get('Add retries in github:acme/app')).toEqual({ kind: 'acp', agent: 'claude' });
    expect(runners.get('Research competitor pricing')).toEqual({ kind: 'native' });
  });

  it('coding_agent: ethos runs a code item on the native loop, with no ACP runner registered', async () => {
    const g = goalPort();
    const b = briefPort([brief({ option: 'Add retries in github:acme/app' })]);
    const h = host({ briefs: b.port, goals: g.port, over: { codingAgents: { has: () => false } } });
    const charter = {
      ...CHARTER,
      workspace: { provider: 'e2b', coding_agent: BUILTIN_CODING_AGENT },
    };
    await h.bridge.run(h.mission(), charter);
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]?.runner).toEqual({ kind: 'native' });
  });

  it('an owner-adopted item becomes a goal too', async () => {
    const g = goalPort();
    const h = host({ briefs: briefPort([]).port, goals: g.port });
    h.store.insertBacklogItem({
      id: 'o1',
      missionId: 'm1',
      sourceKind: 'owner',
      title: 'Mirror the repo',
      bodyMd: 'x',
      kind: 'other',
      rank: 1,
    });
    h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
    await run(h);
    expect(g.calls.map((c) => c.backlogItemId)).toEqual(['o1']);
  });

  it('an unregistered coding agent gives the claim back and creates nothing', async () => {
    const g = goalPort();
    const b = briefPort([brief({ option: 'Add retries in github:acme/app' })]);
    const h = host({ briefs: b.port, goals: g.port, over: { codingAgents: { has: () => false } } });
    await run(h);
    expect(g.calls).toHaveLength(0);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
  });

  it('a refused create gives the claim back, logs it, and the next run retries', async () => {
    let fail = true;
    const inner = goalPort();
    const h = host({
      briefs: briefPort([brief()]).port,
      goals: {
        create: async (i) => {
          if (fail) throw new Error('goal store down');
          return inner.port.create(i);
        },
      },
    });
    await run(h);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
    expect(h.store.listEvents('m1').some((e) => e.payloadJson.includes('goal_create_failed'))).toBe(
      true,
    );
    fail = false;
    await run(h);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    expect(inner.calls).toHaveLength(1);
  });
});

describe('dedupe on backlogItemId', () => {
  it('a second run creates no second goal', async () => {
    const g = goalPort();
    const h = host({ briefs: briefPort([brief()]).port, goals: g.port });
    await run(h);
    await run(h);
    expect(g.calls).toHaveLength(1);
    expect(h.store.listBacklog('m1')).toHaveLength(1);
  });

  it('a concurrent double call creates one goal', async () => {
    const g = goalPort(20);
    const h = host({ briefs: briefPort([brief()]).port, goals: g.port });
    await Promise.all([run(h), run(h)]);
    expect(g.calls).toHaveLength(1);
    expect(h.store.listBacklog('m1')).toHaveLength(1);
    expect(h.store.listBacklog('m1')[0]?.goalId).toBe('goal-1');
  });

  it('two bridges on one db file reach the same item: one decision, one goal', async () => {
    const file = tmpFile();
    const b = briefPort([brief()]);
    const g = goalPort(20);
    const a = host({ file, briefs: b.port, goals: g.port, idPrefix: 'a' });
    const c = host({ file, briefs: b.port, goals: g.port, idPrefix: 'c' });
    await Promise.all([run(a), run(c)]);
    expect(b.decisions).toHaveLength(1);
    expect(g.calls).toHaveLength(1);
    expect(a.store.listBacklog('m1')).toHaveLength(1);
    expect(a.store.listBacklog('m1')[0]?.id).toBe(
      briefItemId('m1', 'EXP-1', 'Add a streak counter to the dashboard'),
    );
  });

  it('the item id hashes in the mission, so two missions sharing an exploration never collide (finding 9)', () => {
    const option = 'Add a streak counter to the dashboard';
    expect(briefItemId('m1', 'EXP-1', option)).toMatch(/^brief-EXP-1-[0-9a-f]{12}$/);
    expect(briefItemId('m1', 'EXP-1', option)).not.toBe(briefItemId('m2', 'EXP-1', option));
    expect(briefItemId('m1', 'EXP-1', `  ${option.toUpperCase()} `)).toBe(
      briefItemId('m1', 'EXP-1', option),
    );
  });

  it('a row written under the old id (no mission in the hash) is still found: no second item', async () => {
    const option = 'Add a streak counter to the dashboard';
    const b = briefPort([brief()]);
    const h = host({ briefs: b.port, goals: goalPort().port });
    h.store.insertBacklogItem({
      id: legacyBriefItemId('EXP-1', option),
      missionId: 'm1',
      sourceKind: 'brief',
      sourceRef: brief().id,
      title: option,
      bodyMd: option,
      kind: 'code',
      rank: 1,
    });
    await run(h);
    expect(h.store.listBacklog('m1').map((i) => i.id)).toEqual([
      legacyBriefItemId('EXP-1', option),
    ]);
  });

  it('a claim whose process died before linking is retried after the reclaim window', async () => {
    const g = goalPort();
    let now = Date.now();
    const h = host({ briefs: briefPort([]).port, goals: g.port, over: { now: () => now } });
    h.store.insertBacklogItem({
      id: 'o1',
      missionId: 'm1',
      sourceKind: 'owner',
      title: 'T',
      bodyMd: 'x',
      kind: 'other',
      rank: 1,
    });
    h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
    expect(
      h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: new Date(0).toISOString() }),
    ).not.toBeNull();
    await run(h);
    expect(g.calls).toHaveLength(0); // the claim is fresh: its owner may still be creating
    now += 10 * 60_000;
    await run(h);
    expect(g.calls).toHaveLength(1);
    expect(h.store.listBacklog('m1')[0]?.goalId).toBe('goal-1');
  });
});
